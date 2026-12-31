import { expect, it, vi, onTestFinished, afterEach } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '@ih-neo/test-support'
import { createTeammatesLedger, localWorkspace, withResource } from '@ih-neo/local-session'
import * as sessions from '@ih-neo/local-session'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'

afterEach(() => vi.unstubAllEnvs())

const usage = { prompt_tokens: 24, completion_tokens: 6 }
const offeredBy = (offered) => new Set(offered)
function lastUserText(body) {
  const messages = body?.messages ?? body?.input ?? []
  const user = [...messages].reverse().find((m) => m.role === 'user' || m.type === 'user')
  const content = user?.content
  return typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((block) => (typeof block === 'string' ? block : block?.text ?? '')).join('\n')
      : ''
}

async function fixture(scenario = 'full', hostConfig = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-team-desktop-'))
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'task.txt'), 'hello\n')
  const home = path.join(root, 'state')
  const packets = []
  const boardResults = []
  let rootSpawnsBeta = false
  let rootSawReview = false
  let rootSawAlphaCompletion = false
  let idleWakeSeen = false
  let childReads = 0
  const childGate = Promise.withResolvers()
  const peer = await startLocalModels({
    usage: () => usage,
    async handleTool(packet) {
      const { offered, body } = packet
      // Inline delivery can put a host notice after the tool's output.
      const reply = !packet.result && body.messages?.findLast(m => m.role === 'tool' && m.tool_call_id === 'board-program')
      const result = packet.result ?? (reply ? { id: reply.tool_call_id, content: reply.content } : undefined)
      const names = offeredBy(offered)
      const user = lastUserText(body)
      packets.push({
        ...(scenario === 'independent' && { body: JSON.stringify(body) }),
        offered,
        result,
        user,
        model: body?.model,
        effort: body?.reasoning_effort ?? body?.reasoning?.effort,
        maxOutputTokens: body?.max_tokens ?? body?.max_completion_tokens ?? null,
      })
      if (scenario === 'independent') {
        if (!names.has('run_code'))
          return { text: user === 'FIRST_CONTEXT' ? 'first-only-answer' : 'next-only-answer' }
        if (result || user !== 'Check task contexts') return { text: 'Received.' }
        return { tool: 'run_code', id: 'board-program', args: { code: [
          "const target = 'reader'",
          "await tools.subagent({ role:'reviewer', name:target, description:'Review', prompt:'FIRST_CONTEXT' })",
          'await tools.wait_agent({ targets:[target] })',
          "await tools.send_message({ target, message:'NEXT_CONTEXT', newTask:true })",
          'await tools.wait_agent({ targets:[target] })',
          "await tools.send_message({ target, message:'FOLLOW_CONTEXT' })",
          'return await tools.wait_agent({ targets:[target] })',
        ].join('\n') } }
      }
      if (scenario === 'board-review' && names.has('run_code')) {
        if (result || !user.includes('Have reviewer inspect')) return { text: 'Board root acknowledged.' }
        return {
          tool: 'run_code', id: 'board-program', args: {
            code: [
              "const agent = await tools.subagent({role:'reviewer',name:'boardchecker',",
              "  description:'Check shared board read tools',prompt:'List and inspect the shared task board.'})",
              "const report = await tools.wait_agent({targets:['boardchecker']})",
              user.includes("Status only") ? "inspect(report.timedOut)" : "inspect(report)",
            ].join('\n'),
          },
        }
      }
      if (scenario === 'child-reads' && user.includes('Check the root tool limit.')) {
        if (result?.id === 'root-read-2') return { text: 'Root checks finished.' }
        return { tool: 'read_file', args: { path: 'task.txt' }, id: result ? 'root-read-2' : 'root-read-1' }
      }
      const isRoot = names.has('subagent') || names.has('get_goal')
      if (isRoot) {
        if (!names.has('subagent')) return { text: 'Plain root response.' }
        if (scenario === 'board-review') {
          if (result?.id === 'call-spawn-boardchecker') {
            return { tool: 'wait_agent', args: { targets: ['boardchecker'] }, id: 'call-wait-boardchecker' }
          }
          if (result?.id === 'call-wait-boardchecker') return { text: 'Waiting for board reviewer.' }
          if (result) return { text: 'Board root acknowledged.' }
          return {
            tool: 'subagent',
            args: {
              role: 'reviewer',
              name: 'boardchecker',
              description: 'Check shared board read tools',
              prompt: 'List and inspect the shared task board.',
            },
            id: 'call-spawn-boardchecker',
          }
        }
        if (scenario === 'child-reads') {
          if (!result && user.includes('Delegate three reads.')) {
            return {
              tool: 'subagent',
              args: {
                role: 'implementer',
                name: 'reader',
                description: 'Check task.txt',
                prompt: 'Read task.txt three times.',
              },
              id: 'call-spawn-reader',
            }
          }
          return { text: 'Acknowledged.' }
        }
        if (scenario === 'idle-wake') {
          if (result?.id === 'call-spawn-gamma') return { text: 'Delegated; ending root turn.' }
          if (result) return { text: 'Root observed tool result.' }
          if (user.includes('Delegate and finish now.')) {
            return {
              tool: 'subagent',
              args: {
                role: 'implementer',
                name: 'gamma',
                description: 'Edit the fixture after the root is idle',
                prompt: 'Edit task.txt by replacing hello with world.',
              },
              id: 'call-spawn-gamma',
            }
          }
          if (user.includes('edited task.txt')) {
            idleWakeSeen = true
            return { text: 'Idle root processed gamma completion.' }
          }
          return { text: 'Idle root acknowledged.' }
        }
        if (result?.id === 'call-spawn-alpha') {
          return { tool: 'wait_agent', args: { targets: ['alpha'], timeoutMs: 8000 }, id: 'call-wait-alpha' }
        }
        const firstSeen = result?.id === 'call-wait-alpha' && result.content.includes('edited task.txt')
        if (result?.id === 'call-spawn-beta') {
          return { tool: 'wait_agent', args: { targets: ['beta'], timeoutMs: 8000 }, id: 'call-wait-beta' }
        }
        const reviewSeen = result?.id === 'call-wait-beta' && result.content.includes('findings: task.txt approved')
        if (result && !firstSeen && !reviewSeen) return { text: 'Root observed tool result.' }
        if (!result && user.includes('Coordinate the fixture edit and review.')) {
          return {
            tool: 'subagent',
            args: {
              role: 'implementer',
              name: 'alpha',
              description: 'Edit the fixture file',
              prompt: 'Edit task.txt by replacing hello with world.',
            },
            id: 'call-spawn-alpha',
          }
        }
        if (firstSeen || user.includes('edited task.txt')) {
          rootSawAlphaCompletion = true
          rootSpawnsBeta = true
          return {
            tool: 'subagent',
            args: {
              role: 'reviewer',
              name: 'beta',
              description: 'Review the fixture change',
              prompt: 'Review the changed task.txt and report findings.',
            },
            id: 'call-spawn-beta',
          }
        }
        if (reviewSeen || user.includes('findings: task.txt approved')) {
          rootSawReview = true
          return { text: 'Review findings received. Team workflow complete.' }
        }
        return { text: 'Team root acknowledged.' }
      }
      if (scenario === 'board-review') {
        if (!result) return { tool: 'team_task_list', args: {}, id: 'board-list' }
        boardResults.push({ id: result.id, errorCode: result.errorCode ?? null, content: result.content })
        if (result.id === 'board-list')
          return { tool: 'team_task_create', args: { title: 'Reviewer board task' }, id: 'board-create' }
        if (result.id === 'board-create') {
          const created = JSON.parse(result.content)
          return { tool: 'team_task_get', args: { taskId: created.task.id }, id: 'board-get' }
        }
        if (result.id === 'board-get') {
          const got = JSON.parse(result.content)
          return { text: `BOARD_REVIEW_OK ${got.task.id}` }
        }
        return { text: 'BOARD_REVIEW_OK' }
      }
      if (scenario === 'child-reads') {
        if (childReads === 3) return { text: 'Checked three reads.' }
        return { tool: 'read_file', args: { path: 'task.txt' }, id: `child-read-${++childReads}` }
      }
      if (names.has('edit_workspace_file')) {
        if (scenario === 'idle-wake') await childGate.promise
        if (!result) return { tool: 'read_file', args: { path: 'task.txt' }, id: 'alpha-read' }
        if (result.id === 'alpha-read') {
          const read = JSON.parse(result.content)
          return {
            tool: 'edit_workspace_file',
            args: { path: 'task.txt', version: read.version, oldText: 'hello', newText: 'world' },
            id: 'alpha-edit',
          }
        }
        if (result.id === 'alpha-edit') return { text: 'edited task.txt' }
        return { text: 'edited task.txt' }
      }
      // Reviewer child: no write tools are offered; attempt an invented edit and then report findings.
      if (!result) {
        return {
          tool: 'edit_workspace_file',
          args: { path: 'task.txt', version: 'forged', oldText: 'world', newText: 'hacked' },
          id: 'beta-forbidden-edit',
        }
      }
      if (result.id === 'beta-forbidden-edit') return { text: 'findings: task.txt approved' }
      return { text: 'findings: task.txt approved' }
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  const config = path.join(root, 'config')
  await mkdir(config)
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('NEO_TEAM_MODE_TEST', 'synthetic')
  await writeFile(path.join(config, 'settings.json'), JSON.stringify({
    llm: { providers: { local: {
      protocol: 'openai-completions', apiKeyEnv: 'NEO_TEAM_MODE_TEST', baseURL: peer.baseUrl,
      models: ['shared', 'review'].map((id) => ({ id, name: id })),
    } } },
  }))
  const notices = []
  const open = () =>
    createDesktopHost(
      {
        workspace,
        home,
        openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
        ...hostConfig,
      },
      (notice) => notices.push(notice),
    )
  let host = await open()
  onTestFinished(async () => {
    await host.close().catch(() => {})
    await peer.close()
    await rm(root, { recursive: true, force: true })
  })
  return {
    root,
    workspace,
    home,
    peer,
    packets,
    notices,
    get host() {
      return host
    },
    async reopen() {
      await host.close()
      host = await open()
      return host
    },
    rootFlags: () => ({ rootSpawnsBeta, rootSawReview, rootSawAlphaCompletion }),
    idleWakeSeen: () => idleWakeSeen,
    boardResults,
    releaseChild: () => childGate.resolve(),
  }
}

async function rootSession(f, sessionId) {
  const ws = await localWorkspace(f.workspace, { home: f.home })
  try {
    const reader = await ws.location(sessionId).read()
    return await withResource(reader, (log) => openTextEventHistory(log))
  } finally {
    await ws.close().catch(() => {})
  }
}

async function rootTeamLedger(f, sessionId, birth) {
  const ws = await localWorkspace(f.workspace, { home: f.home })
  try {
    const ledger = createTeammatesLedger(
      ws.storage,
      path.join(ws.root, '.teammates-service', birth.slice(0, 16), 'ledger'),
      {
        sessionId,
        birth,
        stateRoot: ws.stateRoot,
        config: {
          teamId: 'desktop-team:' + sessionId,
          rootId: sessionId,
          rootSessionId: sessionId,
          rootAuthorizedCapabilities: ['read', 'search', 'edit'],
          availableCapabilities: ['read', 'search', 'edit'],
        },
      },
    )
    return await ledger.read()
  } finally {
    await ws.close().catch(() => {})
  }
}

it('enables durable Team mode by human RPC and runs the real root -> implementer edit -> completion -> reviewer -> findings workflow without duplicates on reopen', async () => {
  const f = await fixture()
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => f.host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  const select = (model, reasoningEffort) => ({ profile: 'local', model, reasoningEffort })
  await f.host.request('settings/save-role-model', { role: null, revision: 0, selection: select('shared', 'high') })
  await f.host.request('settings/save-role-model', { role: 'reviewer', revision: 1, selection: select('review', 'low') })
  const full = await rpc('approval/native-full', {
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  expect(full).toMatchObject({ policy: 'full-access' })
  const enabled = await rpc('teammates/mode', { enabled: true })
  expect(enabled).toEqual({ enabled: true, birth: opened.birth })
  const submitted = await rpc('submit', {
    inputId: 'human-team-1',
    text: 'Coordinate the fixture edit and review.',
    mode: 'workspace',
    approval: 'full-access',
  })
  expect(submitted.inputId).toBe('human-team-1')

  await vi.waitFor(() => {
    expect(f.rootFlags()).toEqual({ rootSpawnsBeta: true, rootSawReview: true, rootSawAlphaCompletion: true })
  }, { timeout: 20000 })
  expect(await readFile(path.join(f.workspace, 'task.txt'), 'utf8')).toBe('world\n')

  // Both results were seen through wait_agent during the original turn.
  // Keep both durable deliveries but do not send either back to the model.
  await vi.waitFor(async () => {
    const ledger = await rootTeamLedger(f, sessionId, opened.birth)
    expect(ledger.state.members.find((member) => member.id === sessionId)).toMatchObject({
      status: 'idle',
      activeTurnId: null,
    })
    expect(ledger.state.receipts.filter((receipt) => receipt.memberId === sessionId)).toHaveLength(1)
    const inputs = (await rootSession(f, sessionId)).inputs
    expect(inputs.filter(row => row.origin?.kind === 'host').map(row => row.status))
      .toEqual(['cancelled', 'cancelled'])
  }, { timeout: 20000 })
  const rootLedger = await rootTeamLedger(f, sessionId, opened.birth)
  const rootReceipts = rootLedger.state.receipts.filter((receipt) => receipt.memberId === sessionId)
  expect(rootReceipts).toHaveLength(1)
  expect(rootReceipts[0].status).toBe('completed')
  expect(JSON.parse(rootReceipts[0].summary).answer).toBe('Review findings received. Team workflow complete.')
  for (const receipt of rootReceipts) {
    const summary = JSON.parse(receipt.summary)
    expect(summary.usage).toMatchObject({
      knownInputTokens: expect.any(Number),
      outputTokens: expect.any(Number),
      totalTokens: expect.any(Number),
    })
  }
  expect(rootReceipts[0].turnId).toBe('human-team-1')
  const rootEvents = rootLedger.events.map((event) => event.command)
  for (const type of ['turn-started', 'turn-completed'])
    expect(rootEvents.filter((command) => command.memberId === sessionId && command.type === type)).toHaveLength(1)
  expect(f.notices.filter((notice) => notice.type === 'teammates/lifecycle-error')).toEqual([])

  const rootPackets = f.packets.filter((packet) => packet.offered.includes('subagent'))
  expect(rootPackets).toHaveLength(5)
  for (const packet of rootPackets) {
    expect(packet.offered).toEqual(
      expect.arrayContaining(['subagent', 'list_agents', 'send_message', 'wait_agent', 'interrupt_agent']),
    )
  }
  const implementerPackets = f.packets.filter(
    (packet) => packet.offered.includes('edit_workspace_file') && !packet.offered.includes('subagent'),
  )
  expect(implementerPackets.length).toBeGreaterThanOrEqual(2)
  const reviewerPackets = f.packets.filter(
    (packet) =>
      packet.offered.includes('read_file') &&
      !packet.offered.includes('edit_workspace_file') &&
      !packet.offered.includes('subagent'),
  )
  expect(reviewerPackets.length).toBeGreaterThanOrEqual(2)
  expect(implementerPackets.every((p) => p.model === 'shared' && p.effort === 'high')).toBe(true)
  expect(reviewerPackets.every((p) => p.model === 'review' && p.effort === 'low')).toBe(true)
  expect(f.packets.filter((p) => p.offered.includes('subagent')).every((p) => p.model === 'fixture')).toBe(true)
  const activity = await rpc('teammates/quarantine/read')
  expect(activity.agents.find((a) => a.role === 'reviewer').selection).toEqual(select('review', 'low'))
  expect(activity.agents.find((a) => a.role === 'implementer').selection).toEqual(select('shared', 'high'))

  const snapshot = await rootSession(f, sessionId)
  const teammateInputs = snapshot.inputs.filter((input) => input.origin?.kind === 'host' && input.origin.purpose === 'teammate')
  expect(teammateInputs.length).toBe(2)
  expect(teammateInputs.every((input) => input.origin.kind === 'host')).toBe(true)
  expect(teammateInputs.map((input) => input.text).join('\n')).toContain('edited task.txt')
  expect(teammateInputs.map((input) => input.text).join('\n')).toContain('findings: task.txt approved')
  expect(snapshot.inputs.find((input) => input.inputId === 'human-team-1')?.origin).toEqual({ kind: 'human' })

  // Quiescent restart: same durable ledger/bindings/mode, no duplicate completion input and no extra model turn.
  const beforeTexts = snapshot.inputs.map((input) => input.inputId)
  const beforePackets = f.packets.length
  const ledgerBeforeReopen = await rootTeamLedger(f, sessionId, opened.birth)
  const reopened = await f.reopen()
  const view = await reopened.request('open', { sessionId })
  expect(view).toMatchObject({ sessionId })
  await new Promise((resolve) => setTimeout(resolve, 300))
  const after = await rootSession(f, sessionId)
  expect(after.inputs.map((input) => input.inputId)).toEqual(beforeTexts)
  expect(f.packets.length).toBe(beforePackets)
  expect((await readFile(path.join(f.workspace, 'task.txt'), 'utf8'))).toBe('world\n')
  const ledgerAfterReopen = await rootTeamLedger(f, sessionId, opened.birth)
  expect(ledgerAfterReopen.state.receipts).toEqual(ledgerBeforeReopen.state.receipts)
  expect(ledgerAfterReopen.events).toEqual(ledgerBeforeReopen.events)
  expect(ledgerAfterReopen.state.members.find((member) => member.id === sessionId)).toMatchObject({
    status: 'idle',
    activeTurnId: null,
  })
}, 45000)

it('wakes an idle root for host-origin teammate completion and returns it to idle with a truthful second turn receipt', async () => {
  const f = await fixture('idle-wake')
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => f.host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  await rpc('approval/native-full', {
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  await rpc('teammates/mode', { enabled: true })
  await rpc('submit', {
    inputId: 'human-idle-1',
    text: 'Delegate and finish now.',
    mode: 'workspace',
    approval: 'full-access',
  })
  // Root finishes its human turn before the child is allowed to complete.
  await vi.waitFor(async () => {
    const snapshot = await rootSession(f, sessionId)
    expect(snapshot.inputs.find((input) => input.inputId === 'human-idle-1')?.status).toBe('completed')
  }, { timeout: 10000 })
  await vi.waitFor(async () => {
    const ledger = await rootTeamLedger(f, sessionId, opened.birth)
    const root = ledger.state.members.find((member) => member.id === sessionId)
    expect(root).toMatchObject({ status: 'idle', activeTurnId: null })
    const receipts = ledger.state.receipts.filter((receipt) => receipt.memberId === sessionId)
    expect(receipts).toHaveLength(1)
    expect(JSON.parse(receipts[0].summary)).toMatchObject({
      status: 'completed',
      answer: 'Delegated; ending root turn.',
    })
  }, { timeout: 10000 })

  f.releaseChild()
  await vi.waitFor(() => expect(f.idleWakeSeen()).toBe(true), { timeout: 10000 })
  await vi.waitFor(async () => {
    const ledger = await rootTeamLedger(f, sessionId, opened.birth)
    const root = ledger.state.members.find((member) => member.id === sessionId)
    expect(root).toMatchObject({ status: 'idle', activeTurnId: null })
    const receipts = ledger.state.receipts.filter((receipt) => receipt.memberId === sessionId)
    expect(receipts).toHaveLength(2)
    expect(JSON.parse(receipts[1].summary)).toMatchObject({
      status: 'completed',
      answer: 'Idle root processed gamma completion.',
    })
  }, { timeout: 10000 })
  const ledger = await rootTeamLedger(f, sessionId, opened.birth)
  const rootReceipts = ledger.state.receipts.filter((receipt) => receipt.memberId === sessionId)
  expect(rootReceipts.map((receipt) => receipt.turnId)).toEqual([
    'human-idle-1',
    expect.stringMatching(/^teammate:/),
  ])
  const rootEvents = ledger.events.map((event) => event.command)
  expect(rootEvents.filter((command) => command.memberId === sessionId && command.type === 'turn-started')).toHaveLength(2)
  expect(rootEvents.filter((command) => command.memberId === sessionId && command.type === 'turn-completed')).toHaveLength(2)
  expect(f.notices.filter((notice) => notice.type === 'teammates/lifecycle-error')).toEqual([])
  expect(await readFile(path.join(f.workspace, 'task.txt'), 'utf8')).toBe('world\n')
}, 30000)

it('reconciles a lazily created service with a persisted pure-running root turn that already completed in the real session', async () => {
  const f = await fixture('full')
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => f.host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  await rpc('approval/native-full', {
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  await rpc('submit', {
    inputId: 'human-pre-team',
    text: 'Completed before Team mode was enabled.',
    mode: 'workspace',
    approval: 'full-access',
  })
  await vi.waitFor(async () => {
    const snapshot = await rootSession(f, sessionId)
    expect(snapshot.inputs.find((input) => input.inputId === 'human-pre-team')?.status).toBe('completed')
  }, { timeout: 10000 })

  // Simulate a pre-fix/restarted ledger whose pure root still says running for
  // the real input that the root session journal shows already completed.
  const ws = await localWorkspace(f.workspace, { home: f.home })
  try {
    const ledger = createTeammatesLedger(
      ws.storage,
      path.join(ws.root, '.teammates-service', opened.birth.slice(0, 16), 'ledger'),
      {
        sessionId,
        birth: opened.birth,
        stateRoot: ws.stateRoot,
        config: {
          teamId: 'desktop-team:' + sessionId,
          rootId: sessionId,
          rootSessionId: sessionId,
          rootAuthorizedCapabilities: ['read', 'search', 'edit'],
          availableCapabilities: ['read', 'search', 'edit'],
        },
      },
    )
    const before = await ledger.read()
    const applied = await ledger.apply(
      { kind: 'host' },
      {
        type: 'turn-started',
        memberId: sessionId,
        turnId: 'human-pre-team',
        expectedRevision: before.state.revision,
      },
    )
    expect(applied.status).toBe('applied')
  } finally {
    await ws.close().catch(() => {})
  }

  await rpc('teammates/mode', { enabled: true })
  await rpc('submit', {
    inputId: 'human-after-reconcile',
    text: 'After lazy service reconciliation.',
    mode: 'workspace',
    approval: 'full-access',
  })
  await vi.waitFor(async () => {
    const ledger = await rootTeamLedger(f, sessionId, opened.birth)
    const root = ledger.state.members.find((member) => member.id === sessionId)
    expect(root).toMatchObject({ status: 'idle', activeTurnId: null })
    expect(ledger.state.receipts.filter((receipt) => receipt.memberId === sessionId)).toHaveLength(2)
  }, { timeout: 12000 })
  const ledger = await rootTeamLedger(f, sessionId, opened.birth)
  const rootReceipts = ledger.state.receipts.filter((receipt) => receipt.memberId === sessionId)
  expect(rootReceipts.map((receipt) => [receipt.turnId, receipt.status])).toEqual([
    ['human-pre-team', 'completed'],
    ['human-after-reconcile', 'completed'],
  ])
  expect(JSON.parse(rootReceipts[0].summary)).toMatchObject({
    status: 'completed',
    answer: 'Plain root response.',
    usage: {
      knownInputTokens: expect.any(Number),
      outputTokens: expect.any(Number),
      totalTokens: expect.any(Number),
    },
  })
  expect(JSON.parse(rootReceipts[1].summary)).toMatchObject({
    status: 'completed',
    answer: 'Team root acknowledged.',
  })
  expect(f.notices.filter((notice) => notice.type === 'teammates/lifecycle-error')).toEqual([])
}, 30000)

it('defaults Team mode off, mounts the five tools only while human-enabled, and restores plain behavior when disabled', async () => {
  const f = await fixture()
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => f.host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  await rpc('approval/native-full', {
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  await rpc('submit', {
    inputId: 'human-off-1',
    text: 'Plain turn before enabling team mode.',
    mode: 'workspace',
    approval: 'full-access',
  })
  await vi.waitFor(() => expect(f.packets.length).toBe(1), { timeout: 10000 })
  expect(f.packets[0].offered).not.toContain('subagent')
  expect(f.packets[0].offered).not.toContain('list_agents')
  await vi.waitFor(async () => {
    const snapshot = await rootSession(f, sessionId)
    expect(snapshot.inputs.find((input) => input.inputId === 'human-off-1')?.status).toBe('completed')
    // A durable terminal frame can land just before the actor publishes idle.
    expect((await rpc('teammates/mode/read')).busy).toBe(false)
  }, { timeout: 10000 })

  expect(await rpc('teammates/mode', { enabled: true })).toEqual({ enabled: true, birth: opened.birth })
  await rpc('submit', {
    inputId: 'human-on-1',
    text: 'Plain root turn after enabling team mode.',
    mode: 'workspace',
    approval: 'full-access',
  })
  await vi.waitFor(() => expect(f.packets.length).toBe(2), { timeout: 10000 })
  expect(f.packets[1].offered).toEqual(
    expect.arrayContaining(['subagent', 'list_agents', 'send_message', 'wait_agent', 'interrupt_agent']),
  )
  await vi.waitFor(async () => {
    const snapshot = await rootSession(f, sessionId)
    expect(snapshot.inputs.find((input) => input.inputId === 'human-on-1')?.status).toBe('completed')
    expect((await rpc('teammates/mode/read')).busy).toBe(false)
  }, { timeout: 10000 })
  // Lazy service creation after the earlier off-mode turn must not fabricate a
  // receipt for that completed historical input; only the actual enabled root
  // turn is tracked and returns the pure root to idle.
  await vi.waitFor(async () => {
    const ledger = await rootTeamLedger(f, sessionId, opened.birth)
    const root = ledger.state.members.find((member) => member.id === sessionId)
    expect(root).toMatchObject({ status: 'idle', activeTurnId: null })
    expect(ledger.state.receipts.filter((receipt) => receipt.memberId === sessionId)).toHaveLength(1)
  }, { timeout: 10000 })
  const humanOnly = await rootTeamLedger(f, sessionId, opened.birth)
  const humanReceipt = humanOnly.state.receipts.filter((receipt) => receipt.memberId === sessionId)[0]
  expect(humanReceipt).toMatchObject({ turnId: 'human-on-1', status: 'completed' })
  expect(JSON.parse(humanReceipt.summary)).toMatchObject({
    status: 'completed',
    answer: 'Team root acknowledged.',
    usage: {
      knownInputTokens: expect.any(Number),
      outputTokens: expect.any(Number),
      totalTokens: expect.any(Number),
    },
  })
  expect(
    humanOnly.events.filter(
      (event) => event.command.memberId === sessionId && event.command.type === 'turn-started',
    ),
  ).toHaveLength(1)
  expect(
    humanOnly.events.filter(
      (event) => event.command.memberId === sessionId && event.command.type === 'turn-completed',
    ),
  ).toHaveLength(1)

  expect(await rpc('teammates/mode', { enabled: false })).toEqual({ enabled: false, birth: opened.birth })
  await rpc('submit', {
    inputId: 'human-off-2',
    text: 'Plain turn after disabling team mode.',
    mode: 'workspace',
    approval: 'full-access',
  })
  await vi.waitFor(() => expect(f.packets.length).toBe(3), { timeout: 10000 })
  expect(f.packets[2].offered).not.toContain('subagent')
  expect(f.packets[2].offered).not.toContain('wait_agent')
  await vi.waitFor(async () => {
    const snapshot = await rootSession(f, sessionId)
    expect(snapshot.inputs.find((input) => input.inputId === 'human-off-2')?.status).toBe('completed')
  }, { timeout: 10000 })
  // With Team mode off there is no live root observer: the plain turn adds no
  // ledger events or receipts and cannot resurrect the old service.
  const afterOff = await rootTeamLedger(f, sessionId, opened.birth)
  expect(afterOff.events).toEqual(humanOnly.events)
  expect(afterOff.state.receipts).toEqual(humanOnly.state.receipts)
}, 30000)

it.each([2, undefined])('keeps Desktop maxToolCalls=%s specific to root turns', async (maxToolCalls) => {
  const f = await fixture('child-reads', maxToolCalls ? { maxToolCalls } : {})
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => f.host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  await rpc('approval/native-full', {
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  await rpc('teammates/mode', { enabled: true })
  const submit = (inputId, text) => rpc('submit', { inputId, text, mode: 'workspace', approval: 'full-access' })
  await submit('human-root-limit', 'Check the root tool limit.')
  await vi.waitFor(async () => {
    const history = await rootSession(f, sessionId)
    expect(history.inputs[0].status).toBe('completed')
  }, { timeout: 12000 })
  const afterTwo = f.packets.find(packet => packet.result?.id === 'root-read-2')
  if (maxToolCalls) expect(afterTwo.offered).toEqual([])
  else expect(afterTwo.offered).toContain('read_file')

  await submit('human-child-reads', 'Delegate three reads.')
  await vi.waitFor(async () => {
    const ledger = await rootTeamLedger(f, sessionId, opened.birth)
    const child = ledger.state.members.find(member => member.name === 'reader')
    const receipt = ledger.state.receipts.find(item => item.memberId === child?.id)
    expect(receipt).toMatchObject({ status: 'completed' })
    expect(JSON.parse(receipt.summary).answer).toBe('Checked three reads.')
    expect(ledger.state.members.find(member => member.id === sessionId)).toMatchObject({ status: 'idle', activeTurnId: null })
    expect(ledger.state.receipts.find(item => item.turnId === 'human-child-reads')?.status).toBe('completed')
  }, { timeout: 12000 })
  const reads = f.packets.filter(packet => packet.result?.id.startsWith('child-read-'))
  expect(reads).toHaveLength(3)
  for (const packet of reads) {
    expect(packet.offered).toContain('read_file')
    expect(JSON.parse(packet.result.content).content).toBe('hello\n')
  }
  expect(f.notices.filter(notice => notice.type === 'teammates/lifecycle-error')).toEqual([])
}, 30000)

// Use the service's normal wait deadline and verify that the model actually
// received a completed wait, including when it inspected only the timeout flag.
function boardReport(f, program) {
  const id = program ? 'board-program' : 'call-wait-boardchecker'
  const delivered = f.packets.find(p => p.result?.id === id)
  const data = JSON.parse(delivered.result.content)
  const report = program ? data.value : data
  expect(program === 'status-only' ? report : report.timedOut).toBe(false)
  if (program === 'status-only') expect(delivered.result.content).not.toContain('BOARD_REVIEW_OK')
  return report
}

it('starts independent work through desktop PTC without copying the first child task or expanding its rights', async () => {
  const f = await fixture('independent')
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => f.host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  await rpc('approval/native-full', { birth: opened.birth, selectionVersion: opened.selectionVersion, policy: 'full-access' })
  await rpc('teammates/mode', { enabled: true })
  await rpc('ptc/mode', { enabled: true })
  await rpc('submit', { inputId: 'independent-input', text: 'Check task contexts', mode: 'workspace', approval: 'full-access' })
  await vi.waitFor(() => expect(f.notices.some(n => n.record?.fact.type === 'turn/end' &&
    n.record.fact.inputId === 'independent-input')).toBe(true), { timeout: 30000 })
  const children = f.packets.filter(p => !p.offered.includes('run_code'))
  expect(children.map(p => p.user)).toEqual(['FIRST_CONTEXT', 'NEXT_CONTEXT', 'FOLLOW_CONTEXT'])
  expect(children[1].body).not.toContain('FIRST_CONTEXT')
  expect(children[1].body).not.toContain('first-only-answer')
  expect(children[2].body).not.toContain('FIRST_CONTEXT')
  expect(children[2].body).toContain('NEXT_CONTEXT')
  expect(children[2].body).toContain('next-only-answer')
  expect(children.every(p => !p.offered.includes('edit_workspace_file'))).toBe(true)
}, 40000)

// A committed wait can reach the lead before the mailbox dispatcher gets
// to the host. Let the lead finish and release its writer in that interval.
it.each([false, true, 'status-only'])('checks a late board completion after the lead finishes (program entry %s)', async program => {
  const makeService = sessions.createTeammatesService
  const held = Promise.withResolvers()
  let pending
  const spy = vi.spyOn(sessions, 'createTeammatesService').mockImplementation(options => makeService({
    ...options,
    rootSink: {
      ...options.rootSink,
      async deliverMessage(effect) {
        pending = effect
        await held.promise
        return options.rootSink.deliverMessage(effect)
      },
    },
  }))
  onTestFinished(() => { held.resolve(); spy.mockRestore() })
  const f = await fixture('board-review')
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => f.host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  await rpc('approval/native-full', { birth: opened.birth, selectionVersion: opened.selectionVersion, policy: 'full-access' })
  await rpc('teammates/mode', { enabled: true })
  if (program) await rpc('ptc/mode', { enabled: true })
  await rpc('submit', { inputId: 'late-board',
    text: 'Have reviewer inspect the shared board.' + (program === 'status-only' ? ' Status only' : ''),
    mode: 'workspace', approval: 'full-access' })
  const facts = () => f.notices.map(n => n.record?.fact).filter(Boolean)
  let before
  try {
    await vi.waitFor(() => {
      expect(pending?.kind).toBe('completion')
      expect(facts().some(f => f.type === 'turn/end' && f.inputId === 'late-board')).toBe(true)
    }, { timeout: 40000 })
    const transcript = await rootSession(f, sessionId)
    expect(transcript.inputs.map(i => i.status)).toEqual(['completed'])
    const report = boardReport(f, program)
    if (program !== 'status-only') expect(report.agents[0].lastReceipt.summary).toBe(pending.body)
    before = f.packets.length
    expect(before).toBe(program ? 6 : 7)
  } finally { held.resolve() }
  const id = 'teammate:' + pending.messageId
  await vi.waitFor(() => expect(facts().some(f => f.inputId === id &&
    ['turn/end', 'input/cancelled'].includes(f.type))).toBe(true), { timeout: 10000 })
  const after = await rootSession(f, sessionId)
  const wakes = after.inputs.filter(i => i.origin?.purpose === 'teammate')
  const extra = program === 'status-only' ? 1 : 0
  console.info('board-late ' + JSON.stringify({ program, before, calls: f.packets.length, extra: f.packets.length - before,
    status: wakes.map(i => i.status), facts: facts().map(f => f.type),
    presentations: f.notices.filter(n => n.type === 'model/presentation').map(n => [
      n.reading.step, n.reading.status, n.reading.inputMeter?.outcome, n.reading.inputMeter?.attempts,
    ]) }))
  expect(wakes).toMatchObject([{ inputId: id, text: pending.body, status: extra ? 'completed' : 'cancelled' }])
  expect(f.packets).toHaveLength(before + extra)
  expect(facts().filter(f => f.type === 'input/admitted' && f.inputId === id)).toHaveLength(1)
  expect(facts().filter(f => f.type === 'input/cancelled' && f.inputId === id)).toHaveLength(1 - extra)
  expect(facts().filter(f => f.type === 'turn/start' && f.inputId === id)).toHaveLength(extra)
  expect(f.notices.filter(n => n.type === 'teammates/lifecycle-error')).toEqual([])
}, 60000)

it.each([false, true, 'status-only'])('a reviewer child can list, create and check shared tasks (program entry %s)', async (program) => {
  const f = await fixture('board-review')
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => f.host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  await rpc('approval/native-full', {
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  await rpc('teammates/mode', { enabled: true })
  if (program) await rpc('ptc/mode', { enabled: true })
  await rpc('submit', {
    inputId: 'human-board-approval',
    text: 'Have reviewer inspect the shared board.' + (program === 'status-only' ? ' Status only' : ''),
    mode: 'workspace',
    approval: 'full-access',
  })
  // Both terminal facts are published after commit. Wait for those notices
  // before opening any readers. The Team ledger settles on a separate queue.
  await vi.waitFor(() => {
    const facts = f.notices.map(n => n.record?.fact).filter(Boolean)
    expect(facts.some(f => f.inputId === 'human-board-approval' && f.type === 'turn/end')).toBe(true)
    expect(facts.some(f => f.inputId?.startsWith('teammate:') &&
      ['turn/end', 'input/cancelled'].includes(f.type))).toBe(true)
  }, { timeout: 40000 })
  boardReport(f, program)
  await vi.waitFor(async () => {
    const ledger = await rootTeamLedger(f, sessionId, opened.birth)
    const child = ledger.state.members.find((member) => member.name === 'boardchecker')
    const receipt = ledger.state.receipts.find((item) => item.memberId === child?.id)
    expect(receipt).toMatchObject({ status: 'completed' })
    expect(JSON.parse(receipt.summary).answer).toMatch(/^BOARD_REVIEW_OK task-/)
    expect(f.boardResults).toHaveLength(3)
    const rootMember = ledger.state.members.find((member) => member.id === sessionId)
    expect(rootMember).toMatchObject({ status: 'idle', activeTurnId: null })
  }, { timeout: 12000, interval: 250 })
  const transcript = await rootSession(f, sessionId)
  const wakes = transcript.inputs.filter(i => i.origin?.kind === 'host')
  const inline = f.notices.some(({ record }) =>
    record?.fact.type === 'steer/applied' && record.fact.steerIds.includes(wakes[0]?.inputId))
  const late = program === 'status-only' && !inline
  expect(wakes.map(i => i.status)).toEqual([late ? 'completed' : 'cancelled'])
  const humanPackets = f.packets.filter(p => p.offered.includes('subagent') || p.offered.includes('run_code'))
  expect(humanPackets).toHaveLength(program && !late ? 2 : 3)
  if (program === 'status-only') {
    expect(humanPackets.filter(p => p.user.includes('BOARD_REVIEW_OK'))).toHaveLength(1)
    expect(humanPackets.at(-1).user).toBe(wakes[0].text)
  } else expect(inline).toBe(false)
  if (program) {
    const programs = f.packets.filter(p => p.result?.id === 'board-program')
    expect(programs).toHaveLength(1)
    expect(programs[0].offered).toEqual(['run_code'])
    expect(JSON.parse(programs[0].result.content).calls).toEqual([
      { tool:'subagent', status:'success' }, { tool:'wait_agent', status:'success' },
    ])
    const reviewers = f.packets.filter(p => p.result?.id === 'board-list')
    expect(reviewers).toHaveLength(1)
    expect(reviewers[0].offered).not.toContain('edit_workspace_file')
  }
  expect(f.boardResults.map((entry) => entry.id)).toEqual(['board-list', 'board-create', 'board-get'])
  for (const entry of f.boardResults) {
    expect(entry.errorCode).not.toBe('TOOL_APPROVAL_DENIED')
    expect(entry.content).not.toContain('TOOL_APPROVAL_DENIED')
  }
  expect(JSON.parse(f.boardResults[0].content)).toMatchObject({ tasks: [] })
  const created = JSON.parse(f.boardResults[1].content)
  expect(created).toMatchObject({ kind: 'applied', task: { title: 'Reviewer board task' } })
  expect(JSON.parse(f.boardResults[2].content)).toMatchObject({ task: { id: created.task.id, title: 'Reviewer board task' } })
  const roster = await rpc('teammates/quarantine/read')
  const member = roster.agents.find((item) => item.name === 'boardchecker')
  const locator = { birth: opened.birth, memberId: member.id }
  const calls = f.packets.length
  const activity = await rpc('teammates/activity', locator)
  expect(activity).toMatchObject({ ...locator, total: 3, turns: 1 })
  expect(activity.usage).toMatchObject({
    knownInputTokens: 96, outputTokens: 24, knownTotalTokens: 120, complete: true,
    cacheReadTokens: null, cacheMissTokens: null, estimatedCosts: null,
    turns: [expect.objectContaining({ number: 1, attempts: 4, knownTotalTokens: 120 })],
  })
  const readUsage = () => rpc('teammates/usage', {birth:opened.birth})
  const totals = await readUsage()
  expect(totals.usage.byAgent).toHaveLength(2)
  expect(totals.usage.byAgent.find(item => !item.isRoot)).toMatchObject({
    memberId: member.id, knownTotalTokens: 120, attempts: 4, turns: 1,
  })
  expect(totals.usage.knownTotalTokens).toBe(calls * 30)
  expect(totals.usage.complete).toBe(true)
  expect(await readUsage()).toEqual(totals)
  expect(JSON.stringify(totals)).not.toMatch(/Reviewer board task|instructions|prompt|argumentsJson|BOARD_REVIEW_OK|teammates-/)
  await expect(rpc('teammates/usage', locator)).rejects.toHaveProperty('code', 'AGENT_RECORD_UNAVAILABLE')
  await expect(rpc('teammates/usage', {birth:'a'.repeat(64)})).rejects.toHaveProperty('code', 'VIEW_REPLACED')
  expect(activity.calls).toEqual(['team_task_list', 'team_task_create', 'team_task_get']
    .map((name) => ({ name, state: 'completed' })))
  expect(f.packets).toHaveLength(calls)
  expect(JSON.stringify(activity)).not.toMatch(/Reviewer board task|instructions|prompt|argumentsJson|BOARD_REVIEW_OK/)
  for (const invalid of [{ memberId: sessionId }, { memberId: 'absent' }, { path: 'other' }]) {
    await expect(rpc('teammates/activity', { ...locator, ...invalid }))
      .rejects.toMatchObject({ code: 'AGENT_RECORD_UNAVAILABLE' })
  }
  await expect(rpc('teammates/activity', { ...locator, birth: '1'.repeat(64) }))
    .rejects.toMatchObject({ code: 'VIEW_REPLACED' })
  expect(f.notices.filter((notice) => notice.type === 'teammates/lifecycle-error')).toEqual([])
}, 60000)

it('passes Desktop config.maxOutputTokens to child model requests while preserving the existing root route', async () => {
  const f = await fixture('idle-wake', { maxOutputTokens: 321 })
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => f.host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  await rpc('approval/native-full', {
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  await rpc('teammates/mode', { enabled: true })
  await rpc('submit', {
    inputId: 'human-max-output',
    text: 'Delegate and finish now.',
    mode: 'workspace',
    approval: 'full-access',
  })
  await vi.waitFor(() => {
    expect(f.packets.some((packet) => !packet.offered.includes('subagent') && packet.offered.includes('read_file'))).toBe(true)
  }, { timeout: 10000 })
  f.releaseChild()
  await vi.waitFor(() => expect(f.idleWakeSeen()).toBe(true), { timeout: 10000 })
  const rootPacket = f.packets.find((packet) => packet.offered.includes('subagent') && packet.user.includes('Delegate and finish now.'))
  const childPacket = f.packets.find((packet) => !packet.offered.includes('subagent') && packet.offered.includes('read_file'))
  expect(rootPacket.maxOutputTokens).toBe(321)
  expect(childPacket.maxOutputTokens).toBe(321)
}, 30000)

it('reads durable quarantine state while Team mode is off and rejects spoofed or root disposition payloads before effects', async () => {
  const f = await fixture('full')
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => f.host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  await rpc('approval/native-full', {
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  const read = await rpc('teammates/quarantine/read')
  expect(read).toMatchObject({ supported: true, blockedAgents: [], abandonedAgents: [] })
  expect(read.agents.find((agent) => agent.id === sessionId)).toMatchObject({ status: 'idle', blocked: false })
  await expect(rpc('teammates/quarantine/read', { operatorId: 'forged' })).rejects.toMatchObject({
    code: 'TEAMMATE_QUARANTINE_PAYLOAD_INVALID',
  })
  const valid = {
    memberId: '~tm-fake-member',
    turnId: 'turn-fake',
    code: 'orphan-running',
    reason: 'valid reason',
  }
  for (const spoof of [
    { ...valid, actor: { kind: 'host' } },
    { ...valid, operatorId: 'forged' },
    { ...valid, outcome: 'completed' },
    { ...valid, receipt: { status: 'completed' } },
    { ...valid, usage: { totalTokens: 0 } },
  ])
    await expect(rpc('teammates/quarantine/abandon', spoof)).rejects.toMatchObject({
      code: 'TEAMMATE_QUARANTINE_PAYLOAD_INVALID',
    })
  await expect(
    rpc('teammates/quarantine/abandon', { ...valid, memberId: sessionId }),
  ).rejects.toMatchObject({ code: 'TEAMMATE_QUARANTINE_REJECTED' })
  await expect(
    rpc('teammates/quarantine/abandon', { ...valid, memberId: '~tm-unknown' }),
  ).rejects.toMatchObject({ code: 'TEAMMATE_QUARANTINE_REJECTED' })
  expect(f.packets).toHaveLength(0)
  expect(await rpc('teammates/quarantine/read')).toMatchObject({
    supported: true,
    blockedAgents: [],
    abandonedAgents: [],
  })
  expect(f.notices.filter((notice) => notice.type === 'teammates/quarantine/changed')).toEqual([])
}, 30000)
