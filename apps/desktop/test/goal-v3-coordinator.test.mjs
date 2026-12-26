import { expect, it, vi, afterEach } from 'vitest'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { sideSessionId } from '../src/side-session.mjs'
import { startLocalModels } from '@ih-neo/test-support'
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

function suggestsGoal(packet) {
  return (packet.body.messages ?? []).filter(m => m.role === 'system' || m.role === 'developer')
    .some(m => /proactively call (?:tools\.)?create_goal/.test(JSON.stringify(m.content)))
}

it.each(['workspace', 'prior'])('keeps just one active goal when %s control arrives first', async first => {
  const f = await fixture(() => ({ text: 'Inspected.' }))
  const host = await f.open()
  try {
    const { sessionId } = await host.request('create', { mode: 'workspace' })
    const rpc = (kind, data) => host.request(kind, { sessionId, ...data })
    const { birth } = await rpc('open')
    const command = { type: 'create', expected: null, objective: 'Inspect the report' }
    const workspace = () => rpc('goal-v3/control', { birth, command: { ...command, commandId: 'current' } })
    const prior = () => rpc('goal/edit', { command: { ...command, commandId: 'previous', actor: 'user' } })
    if (first === 'workspace') {
      const { ref } = await workspace()
      await expect(prior()).rejects.toMatchObject({ code: 'GOAL_V3_GOAL_EXISTS' })
      expect((await rpc('goal-v3/read')).ref).toEqual(ref)
      expect(await rpc('goal/read')).toBeNull()
    } else {
      const { ref } = await prior()
      const paused = await rpc('goal/edit', {
        command: { type: 'pause', actor: 'user', commandId: 'pause', expected: ref },
      })
      await expect(workspace()).rejects.toMatchObject({ code: 'GOAL_V3_GOAL_EXISTS' })
      expect((await rpc('goal-v3/read')).goal).toBeNull()
      expect((await rpc('goal/read')).ref).toEqual(paused.ref)
      await rpc('submit', { inputId: 'different', text: 'Inspect, fix and verify the report.', mode: 'workspace' })
      await f.wait(n => n.record?.fact.type === 'turn/end' && n.record.fact.inputId === 'different')
      expect(f.packets).toHaveLength(1)
      expect(suggestsGoal(f.packets[0])).toBe(false)
      expect((await rpc('goal/read')).status).toBe('paused')
    }
    expect(f.packets).toHaveLength(first === 'workspace' ? 0 : 1)
  } finally {
    await host.close()
    await f.close()
  }
}, 30000)

it.each([false, true])('gives the model initiative on a fresh main request only, with PTC %s', async ptc => {
  const f = await fixture(() => ({ text: 'No tool was called.' }))
  const host = await f.open()
  try {
    const { sessionId } = await host.request('create', { mode: 'workspace' })
    const { birth } = await host.request('open', { sessionId })
    await host.request('ptc/mode', { sessionId, enabled: ptc })
    const send = async (id, inputId, text) => {
      const count = f.packets.length
      await host.request('submit', { sessionId: id, mode: 'workspace', inputId, text })
      await f.wait(n => n.sessionId === id && n.record?.fact.type === 'turn/end' && n.record.fact.inputId === inputId)
      expect(f.packets).toHaveLength(count + 1)
      return f.packets.at(-1)
    }
    const task = 'Review these modules, fix their behavior, then verify and deliver the changes.'
    const lead = await send(sessionId, 'lead', task)
    expect(lead.offered).toContain(ptc ? 'run_code' : 'create_goal')
    expect(suggestsGoal(lead)).toBe(true)
    expect(suggestsGoal(await send(sessionId, 'progress', '目前進度？'))).toBe(false)
    expect(suggestsGoal(await send(sessionId, 'hold', 'Stop.'))).toBe(false)
    expect(suggestsGoal(await send(sessionId, 'continue', '繼續'))).toBe(false)
    const side = sideSessionId(birth)
    await host.request('side/open', { sessionId: side, parentId: sessionId, parentBirth: birth, draft: true })
    expect(suggestsGoal(await send(side, 'followup', task))).toBe(false)
    expect((await host.request('goal-v3/read', { sessionId })).goal).toBeNull()
    expect(f.notices.some(n => n.record?.fact.type === 'tool/request')).toBe(false)
  } finally {
    await host.close()
    await f.close()
  }
}, 30000)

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
    expect(f.packets.map(suggestsGoal)).toEqual([true, false, false, false])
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
    expect(suggestsGoal(autoPacket)).toBe(false)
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

it.each([[400, false], [null, false], [400, true]])('pauses, guards edits and resumes a v3 goal (budget %s, first round fully metered %s)', async (budgetTokens, metered) => {
  const created = {}
  let secondStepStarted = false
  const started = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const foreground = Promise.withResolvers()
  const f = await fixture(async (packet) => {
    const { result, user } = packet
    if (!result && user.includes('Hold the foreground for pause')) {
      await foreground.promise
      return { text: 'Paused.' }
    }
    if (!result && /Goal round 1 of 2/.test(user)) return { tool: 'get_goal', args: {}, id: 'call-get' }
    if (result?.id === 'call-get') {
      secondStepStarted = true
      started.resolve()
      await gate.promise
      return { text: 'Round text after gate.' }
    }
    if (!result && /Goal round 2 of 2/.test(user)) return { text: 'Round two finished.' }
    if (!result && user.includes('Create pausable goal')) {
      return {
        tool: 'create_goal',
        args: { objective: 'Pausable objective', max_goal_rounds: 2 },
        id: 'call-create',
      }
    }
    if (result?.id === 'call-create') {
      const value = JSON.parse(result.content)
      created.id = value.goal?.id
      return { text: 'Goal created.' }
    }
    return { text: 'Unexpected request' }
  })
  let host = await f.open()
  const rpc = (kind, params = {}) => host.request(kind, { sessionId: 'main', ...params })
  try {
    await rpc('submit', {
      inputId: 'human-create',
      text: 'Create pausable goal.',
      mode: 'workspace',
    })
    await f.wait(
      (n) =>
        n.type === 'committed' &&
        n.record?.fact?.type === 'turn/end' &&
        n.record.fact.inputId === 'human-create',
    )
    await started.promise
    await rpc('open')
    let read = await rpc('goal-v3/read')
    expect(read).toMatchObject({
      supported: true,
      activation: 'armed',
      goal: {
        id: created.id,
        revision: 1,
        status: 'active',
        objective: 'Pausable objective',
        maxGoalRounds: 2,
        roundsStarted: 1,
        roundsClosed: 0,
        openRound: 1,
      },
      coordinator: { present: true, state: 'armed', armed: true },
    })
    // Legacy goal surface stays separate and empty.
    expect(await rpc('goal/read')).toBeNull()
    if (metered) {
      // Give the same second request time to report usage. A queued human input
      // occupies the foreground before the coordinator can admit another round.
      await rpc('submit', { inputId: 'hold', text: 'Hold the foreground for pause.', mode: 'workspace' })
      gate.resolve()
      await f.wait(n => n.record?.fact.type === 'turn/start' && n.record.fact.inputId === 'hold')
      await vi.waitFor(async () => {
        expect((await rpc('goal-v3/read')).goal).toMatchObject({
          roundsStarted: 1, roundsClosed: 1, openRound: null, usedTokens: 2 * usage.total_tokens,
        })
      }, { timeout: 10000 })
    }
    const paused = await rpc('goal-v3/control', {
      command: { type: 'pause', commandId: 'ui-pause-1', expected: read.ref },
    })
    gate.resolve()
    if (metered) {
      foreground.resolve()
      await f.wait(n => n.record?.fact.type === 'turn/end' && n.record.fact.inputId === 'hold')
    }
    expect(paused).toMatchObject({
      activation: 'disarmed',
      goal: {
        id: created.id,
        revision: 2,
        status: 'paused',
        roundsStarted: 1,
        roundsClosed: 1,
        openRound: null,
      },
      coordinator: { present: true, state: 'paused', armed: false },
    })
    expect(paused.goal.usedTokens).toBeGreaterThan(0)
    expect(await readSession(f)).toMatchObject({
      state: {
        goal: {
          status: 'paused',
          ref: { id: created.id, revision: 2 },
          roundsStarted: 1,
          roundsClosed: 1,
          openRound: null,
        },
      },
    })
    const ws = await localWorkspace(f.workspace, { home: f.home })
    try {
      const session = await readSession(f)
      const port = await ws.goalV3('main', session.birth)
      expect(await port.lookup('ui-pause-1')).toMatchObject({ type: 'pause', actor: 'user' })
    } finally {
      await ws.close().catch(() => {})
    }
    // Stale expected revision is rejected without mutating the durable goal.
    await expect(
      rpc('goal-v3/control', {
        command: {
          type: 'edit',
          commandId: 'ui-edit-stale',
          expected: { sessionId: 'main', id: created.id, revision: 1 },
          objective: 'Stale edit',
        },
      }),
    ).rejects.toMatchObject({ code: 'GOAL_V3_STALE_GOAL' })
    const edited = await rpc('goal-v3/control', {
      command: {
        type: 'edit',
        commandId: 'ui-edit-1',
        expected: paused.ref,
        objective: 'Edited objective',
        maxGoalRounds: 2,
        budgetTokens,
      },
    })
    expect(edited.goal).toMatchObject({
      id: created.id,
      revision: 3,
      status: 'paused',
      objective: 'Edited objective',
      maxGoalRounds: 2,
      budgetTokens,
    })
    const duplicate = await rpc('goal-v3/control', {
      command: {
        type: 'edit',
        commandId: 'ui-edit-1',
        expected: paused.ref,
        objective: 'Edited objective',
        maxGoalRounds: 2,
        budgetTokens,
      },
    })
    expect(duplicate.goal).toMatchObject({ revision: 3, objective: 'Edited objective' })
    await expect(
      rpc('goal-v3/control', {
        command: {
          type: 'edit',
          commandId: 'ui-edit-1',
          expected: paused.ref,
          objective: 'Same command id, different content',
        },
      }),
    ).rejects.toMatchObject({ code: 'GOAL_V3_COMMAND_CONFLICT' })
    await expect(
      rpc('goal-v3/control', {
        command: {
          type: 'resume',
          commandId: 'ui-model-actor',
          actor: 'model',
          expected: edited.ref,
        },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_GOAL_V3_CONTROL' })
    // Explicit human Resume/Continue arms the real coordinator with the verified foreground route.
    const priorRequests = f.packets.length
    const resumed = await rpc('goal-v3/control', {
      command: { type: 'resume', commandId: 'ui-resume-1', expected: edited.ref },
      start: {
        selection: { profile: null, model: 'fixture' },
        mode: 'workspace',
        approval: 'scoped',
      },
    })
    expect(resumed).toMatchObject({
      activation: 'armed',
      goal: {
        id: created.id,
        revision: 4,
        status: 'active',
        objective: 'Edited objective',
        maxGoalRounds: 2,
        budgetTokens,
      },
      coordinator: { present: true, armed: true },
    })
    if (budgetTokens !== null && !metered) {
      // Cancellation happened after dispatch but before the second usage receipt.
      // Keep the instruction armed while the budget cannot be verified.
      const pending = await rpc('goal-v3/read')
      expect(pending).toMatchObject({
        activation: 'armed', coordinator: { armed: true, hint: 'usage-pending' },
        goal: { status: 'active', roundsStarted: 1, roundsClosed: 1, openRound: null },
      })
      const session = await readSession(f)
      expect(session.state.usagePending).toBe(true)
      expect(pending).toMatchObject({ usagePending: true, usage: { complete: false, pending: 1 } })
      const historical = await rpc('goal-v3/read', { goalId: pending.ref.id, birth: pending.birth })
      expect(historical.usage).toEqual(pending.usage)
      await expect(rpc('goal-v3/read', { goalId: pending.ref.id, birth: 'unrelated' }))
        .rejects.toMatchObject({ code: 'VIEW_REPLACED' })
      expect(session.inputs.filter(input => input.origin?.kind === 'goal')).toHaveLength(1)
      expect(f.packets).toHaveLength(priorRequests)
      return
    }
    await vi.waitFor(
      async () => {
        const session = await readSession(f)
        const second = session.inputs.find(
          (input) => input.origin?.kind === 'goal' && input.origin.round === 2,
        )
        expect(second?.origin).toEqual({
          kind: 'goal',
          goalId: created.id,
          revision: 4,
          round: 2,
        })
        expect(session.state.goal).toMatchObject({
          status: 'blocked',
          ref: { id: created.id, revision: 5 },
          roundsStarted: 2,
          roundsClosed: 2,
          openRound: null,
          blockedReason: { code: 'round-limit' },
        })
        expect(session.state.goal.usedTokens).toBeGreaterThan(0)
        if (metered) expect(session.state.goal.usedTokens).toBe(3 * usage.total_tokens)
      },
      { timeout: 15000 },
    )
    read = await rpc('goal-v3/read')
    expect(f.packets).toHaveLength(priorRequests + 1)
    expect(read).toMatchObject({
      activation: 'disarmed',
      goal: { status: 'blocked', revision: 5, blockedReason: { code: 'round-limit' } },
    })
  } finally {
    gate.resolve()
    foreground.resolve()
    await host.close()
    await f.close()
  }
}, 40000)

it('saves a human-created v3 goal active-disarmed, never arms on read or restart, and dispatches only after explicit Continue with a verified route', async () => {
  const f = await fixture(async (packet) => {
    const { user } = packet
    if (/Goal round 1 of 1/.test(user)) return { text: 'Completed one round.' }
    return { text: 'No goal work requested.' }
  })
  let host = await f.open()
  const rpc = (kind, params = {}) => host.request(kind, { sessionId: 'main', ...params })
  try {
    // Establish a real schema-4 ordinary workspace session first.
    await rpc('submit', {
      inputId: 'human-prepare',
      text: 'Prepare workspace.',
      mode: 'workspace',
    })
    await f.wait(
      (n) =>
        n.type === 'committed' &&
        n.record?.fact?.type === 'turn/end' &&
        n.record.fact.inputId === 'human-prepare',
    )
    await rpc('open')
    const baseline = f.packets.length
    const created = await rpc('goal-v3/control', {
      command: {
        type: 'create',
        commandId: 'ui-create-1',
        expected: null,
        objective: 'Saved human goal',
        maxGoalRounds: 2,
        budgetTokens: 500,
      },
    })
    expect(created).toMatchObject({
      supported: true,
      activation: 'disarmed',
      goal: {
        id: 'ui-create-1',
        revision: 1,
        status: 'active',
        objective: 'Saved human goal',
        maxGoalRounds: 2,
        budgetTokens: 500,
        roundsStarted: 0,
        openRound: null,
      },
      coordinator: { armed: false },
    })
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(f.packets).toHaveLength(baseline)
    const duplicate = await rpc('goal-v3/control', {
      command: {
        type: 'create',
        commandId: 'ui-create-1',
        expected: null,
        objective: 'Saved human goal',
        maxGoalRounds: 2,
        budgetTokens: 500,
      },
    })
    expect(duplicate.goal).toMatchObject({ revision: 1, objective: 'Saved human goal' })
    const edited = await rpc('goal-v3/control', {
      command: {
        type: 'edit',
        commandId: 'ui-edit-1',
        expected: created.ref,
        objective: 'Edited saved goal',
        maxGoalRounds: 1,
        budgetTokens: 300,
      },
    })
    expect(edited.goal).toMatchObject({
      revision: 2,
      status: 'active',
      objective: 'Edited saved goal',
      maxGoalRounds: 1,
      budgetTokens: 300,
    })
    await expect(
      rpc('goal-v3/control', {
        command: {
          type: 'edit',
          commandId: 'ui-edit-stale-2',
          expected: created.ref,
          objective: 'Should not apply',
        },
      }),
    ).rejects.toMatchObject({ code: 'GOAL_V3_STALE_GOAL' })
    await expect(
      rpc('goal-v3/control', {
        command: {
          type: 'edit',
          commandId: 'ui-model-actor',
          actor: 'model',
          expected: edited.ref,
          objective: 'Should not apply',
        },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_GOAL_V3_CONTROL' })
    expect(await rpc('goal/read')).toBeNull()

    // Restart: read reports active-disarmed and sends no paid model request.
    await host.close()
    host = await f.open()
    const rpc2 = (kind, params = {}) => host.request(kind, { sessionId: 'main', ...params })
    await rpc2('open')
    const afterRestart = await rpc2('goal-v3/read')
    expect(afterRestart).toMatchObject({
      supported: true,
      activation: 'disarmed',
      goal: {
        id: 'ui-create-1',
        revision: 2,
        status: 'active',
        objective: 'Edited saved goal',
        roundsStarted: 0,
        openRound: null,
      },
      coordinator: { present: false, state: 'active-disarmed', armed: false },
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(f.packets).toHaveLength(baseline)
    const resumed = await rpc2('goal-v3/control', {
      command: { type: 'resume', commandId: 'ui-resume-1', expected: edited.ref },
      start: {
        selection: { profile: null, model: 'fixture' },
        mode: 'workspace',
        approval: 'scoped',
      },
    })
    expect(resumed).toMatchObject({
      activation: 'armed',
      goal: {
        id: 'ui-create-1',
        revision: 3,
        status: 'active',
        objective: 'Edited saved goal',
        maxGoalRounds: 1,
      },
      coordinator: { present: true, armed: true },
    })
    await vi.waitFor(
      async () => {
        const session = await readSession(f)
        const round = session.inputs.find((input) => input.origin?.kind === 'goal')
        expect(round?.origin).toEqual({
          kind: 'goal',
          goalId: 'ui-create-1',
          revision: 3,
          round: 1,
        })
        expect(session.state.goal).toMatchObject({
          status: 'blocked',
          ref: { id: 'ui-create-1', revision: 4 },
          roundsStarted: 1,
          roundsClosed: 1,
          openRound: null,
          blockedReason: { code: 'round-limit' },
        })
        expect(session.state.goal.usedTokens).toBeGreaterThan(0)
      },
      { timeout: 15000 },
    )
  } finally {
    await host.close()
    await f.close()
  }
}, 40000)

it.each(['progress','late','no-view','paused','confirmed'])('R10/R11: a model reading the latest version cannot upgrade a %s message into a resume', async mode => {
  let current, answer
  const f = await fixture(async ({user, result}) => {
    if (!current || user.startsWith('Goal round') || user.includes('Goal round 1 of')) return {text: 'Done.'}
    if (!result) return {tool: 'get_goal', args: {}, id: 'inspect'}
    if (result.id === 'inspect') {
      const {goal} = JSON.parse(result.content)
      return {tool: 'update_goal', id: 'attempt-resume', args: { action: 'resume', goal_id: goal.id, revision: goal.revision }}
    }
    answer = result
    return {text: 'Status delivered.'}
  })
  const host = await f.open()
  const rpc = (op, payload) => host.request(op, { sessionId: 'main', ...payload })
  const end = id => f.wait(n => n.record?.fact.type === 'turn/end' && n.record.fact.inputId === id)
  try {
    await rpc('submit', {inputId:'init', mode:'workspace', text:'Prepare.'})
    await end('init')
    const {birth} = await rpc('open')
    current = await rpc('goal-v3/control', { birth, command: { type:'create', expected:null,
      commandId:'pending', objective:'Complete the authorized work', maxGoalRounds:1 } })
    const atSend = current.ref
    if (mode === 'late' || mode === 'paused') {
      const type = mode === 'late' ? 'edit' : 'pause'
      current = await rpc('goal-v3/control', {birth, command: { type, expected:current.ref, commandId:'changed',
        ...(type === 'edit' && {objective:'A different task'}) } })
    }
    const input = {inputId:'follow', mode:'workspace', attemptBirth: birth,
      ...(mode !== 'no-view' && {goalAtSend: mode === 'paused' ? current.ref : atSend}),
      text:mode === 'progress' ? '先不要繼續，告訴我進度' : '繼續'}
    await rpc('submit', input)
    await end('follow')
    await rpc('submit', input)
    if (mode === 'confirmed') await f.wait(n => n.record?.fact.type === 'turn/end' && n.record.fact.inputId.startsWith('goal-v3-round:'))
    const next = await rpc('goal-v3/read')
    const rounds = f.notices.filter(n => n.record?.fact.type === 'input/admitted' && n.record.fact.origin?.kind === 'goal')
    console.log('R11 goal chat', {mode, changed: next.ref.revision !== current.ref.revision, rounds: rounds.length,
      requests: f.packets.length - 1, toolResults: f.notices.filter(n => n.record?.fact.type === 'tool/result').length,
      armed: f.notices.filter(n => n.event === 'goal-v3/armed').length, answered: !!answer})
    expect(answer).toBeTruthy()
    expect(f.notices.filter(n => n.event === 'goal-v3/armed')).toHaveLength(mode === 'confirmed' ? 1 : 0)
    expect(rounds).toHaveLength(mode === 'confirmed' ? 1 : 0)
    expect(f.packets).toHaveLength(mode === 'confirmed' ? 5 : 4)
    if (mode !== 'confirmed') {
      expect(next.ref).toEqual(current.ref)
      expect(next.activation).toBe('disarmed')
    }
  } finally {
    await host.close()
    await f.close()
  }
}, 30000)

it('R11: human redirection during an automatic round is answered without a new old-plan admission', async () => {
  const waiting = Promise.withResolvers(), release = Promise.withResolvers()
  const instruction = '先不要繼續，告訴我進度'
  let reported = 0
  const f = await fixture(async ({ user, result }) => {
    if (user === 'Start this goal.' && !result)
      return {tool:'create_goal', args:{ objective:'Review the supplied invoice', max_goal_rounds:2 },id:'new-goal'}
    if (result?.id === 'new-goal') return {text:'Started.'}
    if (user.includes('Goal round 1 of')) {
      waiting.resolve()
      await release.promise
      return {tool:'create_workspace_file',args:{path:'unwanted.txt',content:'obsolete'},id:'old-action'}
    }
    if (user === instruction && !result) {
      reported++
      return {tool:'create_workspace_file',args:{path:'still-unwanted.txt',content:'obsolete'},id:'after-direction'}
    }
    return {text:'Progress reported.'}
  })
  const host = await f.open()
  const rpc = (op, params) => host.request(op, {sessionId:'main', ...params})
  try {
    await rpc('submit', {inputId:'lead', text:'Start this goal.', mode:'workspace'})
    await vi.waitFor(() => expect(f.packets).toHaveLength(3), {timeout: 12000})
    await waiting.promise
    const {birth,live} = await rpc('open')
    const steer = {attemptBirth:birth, ifStartedAt:live.start, steerId:'redirect', text:instruction}
    await rpc('steer', steer)
    await rpc('steer', steer)
    release.resolve()
    await f.wait(n => n.record?.fact.type === 'turn/end' && n.record.fact.inputId === live.inputId)
    await vi.waitFor(async () => expect((await rpc('goal-v3/read')).goal.roundsClosed).toBeGreaterThan(0), {timeout: 12000})
    await vi.waitFor(async () => {
      const current = await rpc('goal-v3/read')
      expect(current.activation === 'disarmed' || current.goal.roundsStarted > 1).toBe(true)
    }, {timeout: 7000})
    const view = await rpc('goal-v3/read')
    const calls = f.notices.flatMap(n => n.record?.fact.type === 'tool/result' &&
      ['old-action','after-direction'].includes(n.record.fact.callId)
      ? [n.record.fact.errorCode] : [])
    console.log('Steering a Goal', {status:view.goal.status, activation:view.activation,
      admitted:view.goal.roundsStarted, requests:f.packets.length, reported, calls})
    // Steering preempts the parked provider before it emits the stale
    // call. Only the subsequent status-only request reaches the tool gate.
    expect(calls).toEqual(['TOOL_EFFECT_UNRESOLVED'])
    const facts = f.notices.flatMap(n => n.record?.fact.inputId === live.inputId ? [n.record.fact] : [])
    expect(facts.flatMap(x => x.calls?.map(c => c.id) ?? [])).toEqual(['after-direction'])
    expect(facts.filter(x => x.type === 'steer/applied').map(x => x.steerIds)).toEqual([['redirect']])
    expect(facts.filter(x => x.type === 'turn/end').map(x => x.answer)).toEqual(['Progress reported.'])
    expect(await readdir(f.workspace)).toEqual([])
    expect(reported).toBe(1)
    expect(view.activation).toBe('disarmed')
    expect(view.goal.roundsStarted).toBe(1)
    expect(f.packets).toHaveLength(5)
    expect((await readSession(f,live.inputId)).input.origin.kind).toBe('goal')
  } finally {
    release.resolve()
    await host.close()
    await f.close()
  }
}, 35000)

it.each(['先不要繼續，告訴我進度','What is the current status?'])('R11: a queued status request supersedes the open Goal plan (%s)', async text => {
  const release = Promise.withResolvers()
  let reports = 0
  const f = await fixture(async ({user,result}) => {
    if (user === 'Start and check.' && !result)
      return {tool:'create_goal',id:'new-goal',args:{objective:'Review invoice',max_goal_rounds:2}}
    if (result?.id === 'new-goal') return {text:'Ready.'}
    if (user.includes('Goal round 1 of')) {
      await release.promise
      return {text:'First receipt.'}
    }
    if (user === text) reports++
    return {text:'Progress.'}
  })
  const host = await f.open()
  const rpc = (kind, params) => host.request(kind, {sessionId:'main',...params})
  try {
    await rpc('submit',{inputId:'lead',mode:'workspace',text:'Start and check.'})
    await vi.waitFor(() => expect(f.packets).toHaveLength(3),{timeout:12000})
    const {birth} = await rpc('open')
    const status = {inputId:'status', mode:'workspace', text, attemptBirth:birth,
      goalAtSend:(await rpc('goal-v3/read')).ref}
    expect((await rpc('submit',status)).status).toBe('queued')
    await rpc('submit',status)
    release.resolve()
    await f.wait(n => n.record?.fact.type==='turn/end' && n.record.fact.inputId==='status')
    await vi.waitFor(async () => {
      const v = await rpc('goal-v3/read')
      expect(v.goal.roundsClosed).toBeGreaterThanOrEqual(1)
      expect(!v.coordinator.armed || v.goal.roundsStarted > 1).toBe(true)
    }, {timeout:8000})
    const v = await rpc('goal-v3/read')
    console.log('R11 queued', {reports, admitted:v.goal.roundsStarted, requests:f.packets.length})
    expect(v.goal.roundsStarted).toBe(1)
    expect(v.activation).toBe('disarmed')
    expect(reports).toBe(1)
    expect(f.packets).toHaveLength(4)
  } finally { release.resolve(); await host.close(); await f.close() }
},30000)
