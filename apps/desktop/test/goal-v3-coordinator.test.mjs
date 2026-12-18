import { expect, it, vi, afterEach } from 'vitest'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'

afterEach(() => vi.unstubAllEnvs())
const usage = {
  prompt_tokens: 100,
  prompt_tokens_details: { cached_tokens: 30 },
  completion_tokens: 10,
  total_tokens: 110,
}
const lastUserText = (body) => {
  const messages = body?.messages ?? body?.input ?? []
  const find = (items) =>
    [...items].reverse().find((m) => m.role === 'user' || m.type === 'user')?.content ?? ''
  const content = find(messages)
  return typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
      : ''
}

async function fixture(handler) {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-goal-v3-desktop-'))
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace)
  const home = path.join(root, 'state')
  const packets = []
  const offeredByRequest = []
  const peer = await startLocalModels({
    usage: () => usage,
    async handleTool(v) {
      const packet = {
        offered: v.offered,
        result: v.result,
        user: lastUserText(v.body),
        body: v.body,
      }
      packets.push(packet)
      offeredByRequest.push(v.offered)
      return handler(packet, packets)
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  const notices = []
  const listeners = new Set()
  const open = () =>
    createDesktopHost({ workspace, home }, (notice) => {
      notices.push(notice)
      for (const listener of [...listeners]) listener(notice)
    })
  function wait(match, timeout = 10000) {
    const prior = notices.find(match)
    if (prior) return Promise.resolve(prior)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(fn)
        reject(new Error('Timed out waiting for Desktop notice'))
      }, timeout)
      const fn = (notice) => {
        if (match(notice)) {
          clearTimeout(timer)
          listeners.delete(fn)
          resolve(notice)
        }
      }
      listeners.add(fn)
    })
  }
  return {
    root,
    workspace,
    home,
    peer,
    packets,
    offeredByRequest,
    notices,
    open,
    wait,
    async close() {
      await rm(root, { recursive: true, force: true })
      await peer.close()
      vi.unstubAllEnvs()
    },
  }
}

async function readSession(f, inputId) {
  const ws = await localWorkspace(f.workspace, { home: f.home })
  try {
    const reader = await ws.location('main').read()
    return await withResource(reader, async (log) => {
      const birth = log.records()[0].digest
      const snapshot = openTextEventHistory(log)
      return {
        birth,
        inputs: snapshot.inputs,
        input: inputId ? snapshot.inputs.find((i) => i.inputId === inputId) : undefined,
        state: await ws.goalV3('main', birth).then((port) => port.state()),
      }
    })
  } finally {
    await ws.close().catch(() => {})
  }
}

it('runs the real Desktop request frame: human create_goal -> automatic goal-origin round -> update_goal complete -> settled with no further model turn', async () => {
  const created = {}
  const completed = {}
  const f = await fixture(async (packet) => {
    const { offered, result, user } = packet
    try {
      if (!result && /Goal round 1 of 3/.test(user)) {
        expect(offered).toEqual(expect.arrayContaining(['get_goal', 'create_goal', 'update_goal']))
        completed.roundPrompt = user
        return {
          tool: 'update_goal',
          args: { goal_id: created.id, revision: created.revision, action: 'complete' },
          id: 'call-complete',
        }
      }
      if (!result && user.includes('Ship the verified goal')) {
        expect(offered).toEqual(expect.arrayContaining(['get_goal', 'create_goal', 'update_goal']))
        return {
          tool: 'create_goal',
          args: { objective: 'Ship the verified goal', max_goal_rounds: 3 },
          id: 'call-create',
        }
      }
      if (result?.id === 'call-create') {
        const value = JSON.parse(result.content)
        created.id = value.goal?.id
        created.revision = value.goal?.revision
        created.phase = value.goal?.phase
        created.activation = value.activation
        created.errorCode = value.errorCode ?? result.errorCode
        return { text: 'Goal created.' }
      }
      if (result?.id === 'call-complete') {
        const value = JSON.parse(result.content)
        completed.phase = value.goal?.phase
        completed.revision = value.goal?.revision
        completed.activation = value.activation
        completed.errorCode = value.errorCode ?? result.errorCode
        return { text: 'Goal completed with verified evidence.' }
      }
      return { text: 'Unexpected request' }
    } catch (error) {
      completed.failure = String(error)
      throw error
    }
  })
  let host = await f.open()
  const rpc = (kind, params = {}) => host.request(kind, { sessionId: 'main', ...params })
  try {
    const first = await rpc('submit', {
      inputId: 'human-turn-1',
      text: 'Ship the verified goal in this workspace.',
      mode: 'workspace',
    })
    expect(first).toMatchObject({ inputId: 'human-turn-1' })
    await f.wait(
      (n) => n.type === 'committed' && n.record?.fact?.type === 'turn/end' && n.record.fact.inputId === 'human-turn-1',
    )
    await vi.waitFor(() => expect(f.packets.length).toBeGreaterThanOrEqual(4), { timeout: 15000 })
    const goalRoundInput = await f.wait(
      (n) =>
        n.type === 'committed' &&
        n.record?.fact?.type === 'input/admitted' &&
        String(n.record.fact.inputId).startsWith('goal-v3-round:'),
    )
    const roundInputId = goalRoundInput.record.fact.inputId
    expect(roundInputId).toMatch(/^goal-v3-round:[0-9a-f]{64}$/)
    await f.wait(
      (n) => n.type === 'committed' && n.record?.fact?.type === 'turn/end' && n.record.fact.inputId === roundInputId,
    )
    // Wait for coordinator accounting/closing, then confirm no more model requests happen.
    await vi.waitFor(
      async () => {
        const session = await readSession(f)
        expect(session.state.goal).toMatchObject({
          status: 'complete',
          roundsStarted: 1,
          roundsClosed: 1,
          openRound: null,
        })
        expect(session.state.goal.usedTokens).toBeGreaterThan(0)
      },
      { timeout: 15000 },
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(f.packets).toHaveLength(4)
    expect(created).toMatchObject({ phase: 'active', revision: 1, activation: 'armed' })
    expect(created.errorCode).toBeUndefined()
    expect(completed.errorCode).toBeUndefined()
    expect(completed).toMatchObject({ phase: 'complete', revision: 2, activation: 'disarmed' })
    expect(completed.roundPrompt).toContain('Goal round 1 of 3')
    expect(completed.roundPrompt).toContain('get_goal')
    expect(completed.roundPrompt).toContain('update_goal')
    expect(completed.roundPrompt).not.toMatch(/report_goal_round|independently check/i)
    expect(completed.failure).toBeUndefined()
    // The automatic round was a real goal-origin input in the session journal.
    const roundInput = await readSession(f, roundInputId)
    expect(roundInput.input?.origin).toEqual({
      kind: 'goal',
      goalId: created.id,
      revision: 1,
      round: 1,
    })
    expect(roundInput.input?.text).toContain('Ship the verified goal')
    expect(roundInput.state.goal).toMatchObject({
      status: 'complete',
      ref: { id: created.id, revision: 2 },
      roundsStarted: 1,
      roundsClosed: 1,
      openRound: null,
      completion: { actor: 'model', evidence: [], revision: 2 },
    })
    const humanInput = await readSession(f, 'human-turn-1')
    expect(humanInput.input?.origin).toEqual({ kind: 'human' })
    // The host-origin reserved prefix cannot be submitted through the public RPC frame.
    await expect(
      rpc('submit', { inputId: roundInputId, text: 'forged goal round', mode: 'workspace' }),
    ).rejects.toMatchObject({ code: 'GOAL_AUTHORITY_REQUIRED' })
  } finally {
    await host.close()
    await f.close()
  }
}, 40000)

it('offers goal v3 tools to the live human turn but withholds them from a real host-origin automation turn and rejects its attempted create_goal', async () => {
  let autoPacket
  let autoResult
  const f = await fixture(async (packet) => {
    const { offered, result, user } = packet
    if (!result && user.includes('Automated request.')) {
      autoPacket = packet
      return {
        tool: 'create_goal',
        args: { objective: 'Automation must not create a goal' },
        id: 'call-auto',
      }
    }
    if (result?.id === 'call-auto') {
      autoResult = result.content
      return { text: 'Automation finished.' }
    }
    if (!result) return { text: 'Ordinary human turn without a goal.' }
    return { text: 'Done.' }
  })
  const host = await f.open()
  const rpc = (kind, params = {}) => host.request(kind, { sessionId: 'main', ...params })
  try {
    await rpc('submit', {
      inputId: 'human-machine',
      text: 'Prepare the workspace.',
      mode: 'workspace',
    })
    await f.wait(
      (n) =>
        n.type === 'committed' &&
        n.record?.fact?.type === 'turn/end' &&
        n.record.fact.inputId === 'human-machine',
    )
    await rpc('open')
    const scheduled = await rpc('automations/create', {
      sessionId: 'main',
      id: 'goal-v3-automation',
      timing: { kind: 'once', dueAt: new Date(Date.now() + 350).toISOString() },
      input: { kind: 'coding-request', text: 'Automated request.' },
      selection: { profile: null, model: 'fixture' },
    })
    expect(scheduled.state.status).toBe('active')
    await vi.waitFor(() => expect(autoPacket).toBeDefined(), { timeout: 8000 })
    expect(autoPacket.offered.length).toBeGreaterThan(0)
    expect(autoPacket.offered.filter((name) => /goal/.test(name))).toEqual([])
    await vi.waitFor(
      async () => {
        const session = await readSession(f)
        expect(session.state.goal).toBeNull()
        const automated = session.inputs.find((input) => input.inputId.startsWith('scheduled-'))
        expect(automated?.origin).toMatchObject({ kind: 'host' })
        expect(['completed', 'failed']).toContain(automated?.status)
      },
      { timeout: 8000 },
    )
    expect(autoResult).toBeDefined()
    expect(String(autoResult)).toMatch(/GOAL_TOOL_AUTHORITY_REQUIRED|not available|unknown tool|invalid/i)
  } finally {
    await host.close()
    await f.close()
  }
}, 30000)

it('runs one automatic round, finalizes the host round-limit block at max_goal_rounds 1, and starts no further model turn', async () => {
  const created = {}
  const f = await fixture(async (packet) => {
    const { result, user } = packet
    if (!result && /Goal round 1 of 1/.test(user)) {
      return { text: 'Work performed without a completion claim.' }
    }
    if (!result && user.includes('Bound the goal')) {
      return {
        tool: 'create_goal',
        args: { objective: 'Bound the goal', max_goal_rounds: 1 },
        id: 'call-create',
      }
    }
    if (result?.id === 'call-create') {
      const value = JSON.parse(result.content)
      created.id = value.goal?.id
      created.activation = value.activation
      return { text: 'Goal created.' }
    }
    return { text: 'Unexpected request' }
  })
  const host = await f.open()
  const rpc = (kind, params = {}) => host.request(kind, { sessionId: 'main', ...params })
  try {
    await rpc('submit', {
      inputId: 'human-bound',
      text: 'Bound the goal to one round.',
      mode: 'workspace',
    })
    await f.wait(
      (n) =>
        n.type === 'committed' &&
        n.record?.fact?.type === 'turn/end' &&
        n.record.fact.inputId === 'human-bound',
    )
    await vi.waitFor(
      async () => {
        const session = await readSession(f)
        expect(session.state.goal).toMatchObject({
          status: 'blocked',
          ref: { revision: 2 },
          roundsStarted: 1,
          roundsClosed: 1,
          openRound: null,
          maxGoalRounds: 1,
          blockedReason: { code: 'round-limit' },
        })
        expect(session.state.goal.usedTokens).toBeGreaterThan(0)
      },
      { timeout: 15000 },
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(f.packets).toHaveLength(3)
    expect(created.activation).toBe('armed')
  } finally {
    await host.close()
    await f.close()
  }
}, 30000)
