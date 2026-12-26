import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '@ih-neo/test-support'
import {
  TEAMMATE_ACTOR_CAPABILITIES,
  createTeammateActorHost,
  createTeammatesLedger,
  createTeammatesSupervisor,
  localWorkspace,
  withResource,
} from '@ih-neo/local-session'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'

const binding = { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) }
const usage = { prompt_tokens: 24, completion_tokens: 6 }
const lastUserText = (body) => {
  const messages = body?.messages ?? body?.input ?? []
  const user = [...messages].reverse().find((m) => m.role === 'user' || m.type === 'user')
  const content = user?.content
  return typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((block) => (typeof block === 'string' ? block : block?.text ?? '')).join('\n')
      : ''
}

it.each([false, true])('Desktop valid abandon RPC audits a real orphan, delivers one notice to the last lead and stays quiet on restart (named lead %s)', async named => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-team-desktop-quarantine-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'task.txt'), 'hello\n')
  const packets = []
  const startPeer = route => startLocalModels({
    usage: () => usage,
    async handleTool(packet) {
      const names = new Set(packet.offered ?? [])
      packets.push({ route, model: packet.body.model, names: [...names], user: lastUserText(packet.body), result: packet.result })
      if (packet.result) return { text: 'Tool observed.' }
      if (names.has('subagent')) return { text: 'Root awake for operator notice.' }
      return { text: 'Root observed operator notice.' }
    },
  })
  const peer = await startPeer('default')
  const secondary = named ? await startPeer('secondary') : undefined
  const selection = { profile: 'secondary', model: 'lead-b' }
  if (secondary) {
    const settings = path.join(root, 'config')
    await mkdir(settings)
    vi.stubEnv('IH_CONFIG_DIR', settings)
    vi.stubEnv('NEO_TEST_QUARANTINE_KEY', 'synthetic')
    await writeFile(path.join(settings, 'settings.json'), JSON.stringify({
      llm: { providers: { secondary: {
        protocol: 'openai-completions', apiKeyEnv: 'NEO_TEST_QUARANTINE_KEY', baseURL: secondary.baseUrl,
        models: [{ id: selection.model, name: selection.model }],
      } } },
    }))
  }
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  let host
  let oldActorHost
  let oldWs
  onTestFinished(async () => {
    waiters[0]?.resolve({ type: 'end' })
    await host?.close().catch(() => {})
    await oldActorHost?.close().catch(() => {})
    await oldWs?.close().catch(() => {})
    await peer.close()
    await secondary?.close()
    await rm(root, { recursive: true, force: true })
    vi.unstubAllEnvs()
  })

  // Obtain a real Desktop workspace session/birth, then close that initial host.
  const hostOptions = {
    workspace,
    home,
    openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
  }
  const initial = await createDesktopHost(hostOptions, () => {})
  const { sessionId } = await initial.request('create', { mode: 'workspace' })
  const openedInitial = await initial.request('open', { sessionId })
  const birth = openedInitial.birth
  expect(birth).toMatch(/^[a-f0-9]{64}$/)
  await initial.close()

  const config = {
    teamId: 'desktop-team:' + sessionId,
    rootId: sessionId,
    rootSessionId: sessionId,
    rootAuthorizedCapabilities: [...TEAMMATE_ACTOR_CAPABILITIES],
    availableCapabilities: [...TEAMMATE_ACTOR_CAPABILITIES],
  }
  const oldCalls = { generate: [] }
  const waiters = []
  const facts = []
  oldWs = await localWorkspace(workspace, { home })
  const ledgerRoot = path.join(oldWs.root, '.teammates-service', birth.slice(0, 16), 'ledger')
  const actorRoot = path.join(oldWs.root, '.teammates-service', birth.slice(0, 16), 'actors')
  oldActorHost = createTeammateActorHost({
    workspace: oldWs,
    root: { sessionId, birth },
    config,
    actorRoot,
    modelFactory: ({ name, role }) => ({
      binding,
      generate(request, emit) {
        oldCalls.generate.push({ name, role, inputId: request.inputId })
        return new Promise((resolve) => {
          waiters.push({ resolve, emit: (text) => emit?.(text) })
          request.signal.addEventListener('abort', () => resolve({ type: 'aborted', reason: 'aborted' }), { once: true })
        })
      },
    }),
    reportFact: async (fact) => {
      facts.push(JSON.parse(JSON.stringify(fact)))
      return { status: 'applied' }
    },
  })
  const oldPorts = {
    launchMember: (effect) => oldActorHost.ports.launchMember(effect),
    deliverMessage: (effect) => oldActorHost.ports.deliverMessage(effect),
    startTurn: (effect) => oldActorHost.ports.startTurn(effect),
    interruptTurn: (effect) => oldActorHost.ports.interruptTurn(effect),
  }
  const oldSupervisor = createTeammatesSupervisor({
    storage: oldWs.storage,
    root: ledgerRoot,
    sessionId,
    birth,
    config,
    host: oldPorts,
  })
  const spawned = await oldSupervisor.dispatch(
    { kind: 'member', id: sessionId },
    {
      type: 'spawn',
      expectedRevision: 0,
      operationId: 'spawn-desktop-orphan-1',
      name: 'orphan',
      role: 'implementer',
      description: 'Real orphan child running while host disappears',
      brief: 'Keep working while the host disappears.',
      kind: 'fresh',
    },
  )
  expect(spawned.status).toBe('applied')
  await vi.waitFor(() => {
    expect(oldCalls.generate).toHaveLength(1)
    expect(waiters).toHaveLength(1)
  }, { timeout: 10000 })
  const beforeQuarantine = await oldSupervisor.replay()
  const orphan = beforeQuarantine.state.members.find((member) => member.name === 'orphan')
  const turnId = orphan.activeTurnId
  expect(turnId).toBeTruthy()
  const quarantined = await oldSupervisor.report({
    type: 'recover-quarantine',
    memberId: orphan.id,
    code: 'orphan-running',
    expectedRevision: beforeQuarantine.revision,
  })
  expect(quarantined.status).toBe('applied')

  const readLedger = async () => {
    const readerWs = await localWorkspace(workspace, { home })
    try {
      const ledger = createTeammatesLedger(
        readerWs.storage,
        path.join(readerWs.root, '.teammates-service', birth.slice(0, 16), 'ledger'),
        { sessionId, birth, config, stateRoot: readerWs.stateRoot },
      )
      return await ledger.read()
    } finally {
      await readerWs.close().catch(() => {})
    }
  }
  const readRootHistory = async () => {
    const readerWs = await localWorkspace(workspace, { home })
    try {
      const reader = await readerWs.location(sessionId).read()
      return await withResource(reader, (log) => openTextEventHistory(log))
    } finally {
      await readerWs.close().catch(() => {})
    }
  }

  const notices = []
  host = await createDesktopHost(hostOptions, (notice) => notices.push(notice))
  const opened = await host.request('open', { sessionId })
  expect(opened.birth).toBe(birth)
  await host.request('approval/native-full', {
    sessionId,
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  // Passive durable read while Team mode is OFF shows the real quarantined orphan.
  const readOff = await host.request('teammates/quarantine/read', { sessionId })
  expect(readOff).toMatchObject({ supported: true, abandonedAgents: [] })
  expect(readOff.blockedAgents).toEqual([
    expect.objectContaining({
      id: orphan.id,
      name: 'orphan',
      status: 'blocked',
      blocked: true,
      recovery: { code: 'orphan-running', turnId },
    }),
  ])
  expect(packets).toHaveLength(0)
  if (named) {
    // Keep the empty open-view snapshot. A lead can finish and release its
    // writer before Team has ever created a service for this session.
    expect((await readRootHistory()).inputs).toHaveLength(0)
    expect(await host.request('teammates/mode/read', { sessionId })).toMatchObject({ enabled: false })
    const inputId = 'named-lead'
    await host.request('submit', {
      sessionId, inputId, text: 'Acknowledge the assignment.', mode: 'workspace', approval: 'full-access', selection,
    })
    await vi.waitFor(() => expect(notices.some(n => n.record?.fact.type === 'turn/end' &&
      n.record.fact.inputId === inputId)).toBe(true), { timeout: 12000 })
    expect(await host.request('teammates/mode/read', { sessionId })).toMatchObject({ enabled: false, busy: false })
    expect(packets).toMatchObject([{ route: 'secondary', model: selection.model }])
    expect(packets[0].names).not.toContain('subagent')
  }
  const beforeNotice = packets.length
  const enabled = await host.request('teammates/mode', { sessionId, enabled: true })
  expect(enabled).toMatchObject({ enabled: true, birth })
  const readOn = await host.request('teammates/quarantine/read', { sessionId })
  expect(readOn.blockedAgents).toEqual([
    expect.objectContaining({ id: orphan.id, status: 'blocked', recovery: { code: 'orphan-running', turnId } }),
  ])

  const abandoned = await host.request('teammates/quarantine/abandon', {
    sessionId,
    memberId: orphan.id,
    turnId,
    code: 'orphan-running',
    reason: '  desktop operator confirmed abandoned  ',
  })
  expect(abandoned.status).toBe('applied')
  expect(abandoned.member).toMatchObject({
    id: orphan.id,
    name: 'orphan',
    status: 'abandoned-unknown',
    blocked: false,
    recovery: { code: 'orphan-running', turnId },
    disposition: {
      outcome: 'abandoned-unknown',
      code: 'orphan-running',
      turnId,
      operatorId: 'desktop-window',
      reason: 'desktop operator confirmed abandoned',
    },
    lastReceipt: null,
    lateTerminalFact: null,
  })
  // Host notice wakes the idle root once through the real Desktop model route.
  await vi.waitFor(() => expect(packets).toHaveLength(beforeNotice + 1), { timeout: 12000 })
  const notice = packets[beforeNotice]
  expect(notice).toMatchObject(named ? { route: 'secondary', model: selection.model } : { route: 'default', model: 'fixture' })
  expect(notice.user).toContain('Operator disposition recorded')
  expect(notice.user).toContain('abandoned-unknown')
  expect(notice.user).toContain('side effects are unknown')
  expect(notice.user).toContain('Do not retry as if no side effects occurred')
  await vi.waitFor(async () => {
    const history = await readRootHistory()
    const noticeInputs = history.inputs.filter(
      (input) => input.origin?.kind === 'host' && input.origin.purpose === 'teammate',
    )
    expect(noticeInputs).toHaveLength(1)
    expect(noticeInputs[0]).toMatchObject({ status: 'completed' })
    expect(noticeInputs[0].text).toContain('Operator disposition recorded')
    if (named) {
      const lead = history.inputs.find(i => i.inputId === 'named-lead')
      expect(lead).toMatchObject({ status: 'completed', binding: selection })
      expect(noticeInputs[0].binding).toEqual(lead.binding)
    }
  }, { timeout: 12000 })

  const afterAction = await host.request('teammates/quarantine/read', { sessionId })
  expect(afterAction).toMatchObject({ supported: true, blockedAgents: [] })
  expect(afterAction.abandonedAgents).toEqual([
    expect.objectContaining({
      id: orphan.id,
      name: 'orphan',
      status: 'abandoned-unknown',
      blocked: false,
      recovery: { code: 'orphan-running', turnId },
      disposition: expect.objectContaining({
        outcome: 'abandoned-unknown',
        operatorId: 'desktop-window',
        reason: 'desktop operator confirmed abandoned',
      }),
    }),
  ])
  await vi.waitFor(async () => {
    const current = await readLedger()
    expect(current.state.receipts.filter((receipt) => receipt.memberId === sessionId)).toHaveLength(1)
  }, { timeout: 6000 })
  const ledgerAfterAction = await readLedger()
  const noticeMessages = ledgerAfterAction.state.messages.filter((message) => message.kind === 'operator-disposition')
  expect(noticeMessages).toHaveLength(1)
  expect(noticeMessages[0]).toMatchObject({ to: sessionId, from: orphan.id, notice: { operatorId: 'desktop-window', reason: 'desktop operator confirmed abandoned' } })
  expect(ledgerAfterAction.state.receipts.filter((receipt) => receipt.memberId === orphan.id)).toEqual([])
  expect(ledgerAfterAction.state.receipts.filter((receipt) => receipt.memberId === sessionId)).toHaveLength(1)
  expect(ledgerAfterAction.state.messages.some((message) => message.kind === 'completion')).toBe(false)
  expect(notices.filter((notice) => notice.type === 'teammates/quarantine/changed')).toHaveLength(1)

  // Restart host on the same workspace/home. No new model call occurs on open/read.
  await host.close()
  host = undefined
  const packetsAtRestart = packets.length
  host = await createDesktopHost(hostOptions, (notice) => notices.push(notice))
  const reopened = await host.request('open', { sessionId })
  expect(reopened.birth).toBe(birth)
  const persisted = await host.request('teammates/quarantine/read', { sessionId })
  expect(persisted.abandonedAgents).toEqual([
    expect.objectContaining({
      id: orphan.id,
      status: 'abandoned-unknown',
      blocked: false,
      disposition: expect.objectContaining({
        outcome: 'abandoned-unknown',
        operatorId: 'desktop-window',
        reason: 'desktop operator confirmed abandoned',
      }),
      lateTerminalFact: null,
    }),
  ])
  expect(packets).toHaveLength(packetsAtRestart)

  // The old orphan really commits a terminal later; Desktop restart audits it
  // only when the same-birth service is reopened for the identical disposition
  // retry. Rehydrate must not open any actor/model or append a receipt/notice.
  waiters[0].emit('late actual answer')
  waiters[0].resolve({ type: 'end' })
  await vi.waitFor(() => expect(facts.length).toBe(1), { timeout: 12000 })
  const duplicate = await host.request('teammates/quarantine/abandon', {
    sessionId,
    memberId: orphan.id,
    turnId,
    code: 'orphan-running',
    reason: 'desktop operator confirmed abandoned',
  })
  expect(duplicate.status).toBe('duplicate')
  expect(packets).toHaveLength(packetsAtRestart)
  await vi.waitFor(async () => {
    const audit = await host.request('teammates/quarantine/read', { sessionId })
    expect(audit.abandonedAgents).toEqual([
      expect.objectContaining({
        id: orphan.id,
        status: 'abandoned-unknown',
        blocked: false,
        disposition: expect.objectContaining({
          outcome: 'abandoned-unknown',
          operatorId: 'desktop-window',
          reason: 'desktop operator confirmed abandoned',
        }),
        lateTerminalFact: { turnId, status: 'completed', summary: facts[0].summary },
        lastReceipt: null,
      }),
    ])
  }, { timeout: 12000 })
  const ledgerFinal = await readLedger()
  expect(ledgerFinal.state.receipts.filter((receipt) => receipt.memberId === orphan.id)).toEqual([])
  expect(ledgerFinal.state.receipts.filter((receipt) => receipt.memberId === sessionId)).toHaveLength(1)
  expect(ledgerFinal.state.messages.filter((message) => message.kind === 'operator-disposition')).toHaveLength(1)
  expect(ledgerFinal.state.messages.some((message) => message.kind === 'completion')).toBe(false)
  expect(ledgerFinal.state.members.find((member) => member.id === orphan.id)).toMatchObject({
    status: 'running',
    activeTurnId: turnId,
    recovery: { code: 'orphan-running', turnId },
    disposition: { outcome: 'abandoned-unknown', operatorId: 'desktop-window', reason: 'desktop operator confirmed abandoned' },
    lateTerminalFact: { turnId, status: 'completed', summary: facts[0].summary },
  })
  expect(packets).toHaveLength(packetsAtRestart)
}, 45000)

it('Desktop records abandoned-unknown durably with no model configured, leaves the failed notice wake ambiguous, and never retries or fabricates receipts', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-team-desktop-quarantine-nomodel-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'task.txt'), 'hello\n')
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubEnv('IH_NEO_MODEL', '')
  vi.stubEnv('IH_NEO_BASE_URL', '')
  vi.stubEnv('IH_NEO_PROTOCOL', '')
  vi.stubEnv('IH_NEO_API_KEY', '')
  vi.stubEnv('IH_CONFIG_DIR', path.join(root, 'config'))
  let host
  let oldActorHost
  let oldWs
  let finishOldTurn
  onTestFinished(async () => {
    finishOldTurn?.()
    await host?.close().catch(() => {})
    await oldActorHost?.close().catch(() => {})
    await oldWs?.close().catch(() => {})
    await rm(root, { recursive: true, force: true })
    vi.unstubAllEnvs()
  })

  // Real Desktop workspace session/birth, then close that initial host.
  const hostOptions = {
    workspace,
    home,
    openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
  }
  const initial = await createDesktopHost(hostOptions, () => {})
  const { sessionId } = await initial.request('create', { mode: 'workspace' })
  const openedInitial = await initial.request('open', { sessionId })
  const birth = openedInitial.birth
  expect(birth).toMatch(/^[a-f0-9]{64}$/)
  await initial.close()

  const config = {
    teamId: 'desktop-team:' + sessionId,
    rootId: sessionId,
    rootSessionId: sessionId,
    rootAuthorizedCapabilities: [...TEAMMATE_ACTOR_CAPABILITIES],
    availableCapabilities: [...TEAMMATE_ACTOR_CAPABILITIES],
  }
  // Seed a real orphan: the old child turn starts and waits forever, then the
  // old host vanishes leaving the pure running member quarantined.
  let oldGenerate
  const generated = new Promise((resolve) => { oldGenerate = resolve })
  oldWs = await localWorkspace(workspace, { home })
  const ledgerRoot = path.join(oldWs.root, '.teammates-service', birth.slice(0, 16), 'ledger')
  const actorRoot = path.join(oldWs.root, '.teammates-service', birth.slice(0, 16), 'actors')
  oldActorHost = createTeammateActorHost({
    workspace: oldWs,
    root: { sessionId, birth },
    config,
    actorRoot,
    modelFactory: ({ name, role }) => ({
      binding,
      generate(request) {
        oldGenerate({ name, role, inputId: request.inputId })
        return new Promise((resolve) => {
          finishOldTurn = () => resolve({ type: 'end' })
          request.signal.addEventListener('abort', () => resolve({ type: 'aborted', reason: 'aborted' }), { once: true })
        })
      },
    }),
    reportFact: async () => ({ status: 'applied' }),
  })
  const oldSupervisor = createTeammatesSupervisor({
    storage: oldWs.storage,
    root: ledgerRoot,
    sessionId,
    birth,
    config,
    host: {
      launchMember: (effect) => oldActorHost.ports.launchMember(effect),
      deliverMessage: (effect) => oldActorHost.ports.deliverMessage(effect),
      startTurn: (effect) => oldActorHost.ports.startTurn(effect),
      interruptTurn: (effect) => oldActorHost.ports.interruptTurn(effect),
    },
  })
  const spawned = await oldSupervisor.dispatch(
    { kind: 'member', id: sessionId },
    {
      type: 'spawn',
      expectedRevision: 0,
      operationId: 'spawn-desktop-orphan-nomodel-1',
      name: 'orphan-nomodel',
      role: 'implementer',
      description: 'Real orphan child when no model is configured',
      brief: 'Keep working while the host disappears.',
      kind: 'fresh',
    },
  )
  expect(spawned.status).toBe('applied')
  await oldGenerate
  await vi.waitFor(async () => {
    const replayed = await oldSupervisor.replay()
    expect(replayed.state.members.find((member) => member.name === 'orphan-nomodel')?.activeTurnId).toBeTruthy()
  }, { timeout: 10000 })
  const beforeQuarantine = await oldSupervisor.replay()
  const orphan = beforeQuarantine.state.members.find((member) => member.name === 'orphan-nomodel')
  const turnId = orphan.activeTurnId
  const quarantined = await oldSupervisor.report({
    type: 'recover-quarantine',
    memberId: orphan.id,
    code: 'orphan-running',
    expectedRevision: beforeQuarantine.revision,
  })
  expect(quarantined.status).toBe('applied')

  const readLedger = async () => {
    const readerWs = await localWorkspace(workspace, { home })
    try {
      const ledger = createTeammatesLedger(
        readerWs.storage,
        path.join(readerWs.root, '.teammates-service', birth.slice(0, 16), 'ledger'),
        { sessionId, birth, config, stateRoot: readerWs.stateRoot },
      )
      return { ...(await ledger.read()), dispatches: await ledger.readDispatches() }
    } finally {
      await readerWs.close().catch(() => {})
    }
  }

  host = await createDesktopHost(hostOptions, () => {})
  const opened = await host.request('open', { sessionId })
  expect(opened.birth).toBe(birth)
  const readOff = await host.request('teammates/quarantine/read', { sessionId })
  expect(readOff.blockedAgents).toEqual([
    expect.objectContaining({ id: orphan.id, name: 'orphan-nomodel', status: 'blocked', recovery: { code: 'orphan-running', turnId } }),
  ])
  expect(readOff.abandonedAgents).toEqual([])
  const enabled = await host.request('teammates/mode', { sessionId, enabled: true })
  expect(enabled).toMatchObject({ enabled: true, birth })

  const reason = 'no-model operator confirmed abandoned'
  const abandoned = await host.request('teammates/quarantine/abandon', {
    sessionId,
    memberId: orphan.id,
    turnId,
    code: 'orphan-running',
    reason: `  ${reason}  `,
  })
  // The disposition is durable even though the optional notice wake cannot
  // select a model. Its failed delivery is recorded as a truthful ambiguous
  // effect, not fabricated as delivered and not allowed to undo disposition.
  expect(abandoned.status).toBe('applied')
  expect(abandoned.member).toMatchObject({
    id: orphan.id,
    name: 'orphan-nomodel',
    status: 'abandoned-unknown',
    blocked: false,
    recovery: { code: 'orphan-running', turnId },
    disposition: {
      outcome: 'abandoned-unknown',
      code: 'orphan-running',
      turnId,
      operatorId: 'desktop-window',
      reason,
    },
    lastReceipt: null,
    lateTerminalFact: null,
  })
  expect(abandoned.execution.ambiguous).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        effectType: 'deliver-message',
        reason: expect.stringMatching(/MODEL_NOT_CONFIGURED|請先在工作台選擇模型/),
      }),
      expect.objectContaining({
        effectType: 'start-turn',
        reason: expect.stringContaining('根會話目前沒有可對應的實際回合'),
      }),
    ]),
  )
  expect(abandoned.execution.ambiguous).toHaveLength(2)
  expect(abandoned.execution.executed).toEqual([])

  const ledgerAfterAction = await readLedger()
  expect(ledgerAfterAction.state.members.find((member) => member.id === orphan.id)).toMatchObject({
    status: 'running',
    activeTurnId: turnId,
    recovery: { code: 'orphan-running', turnId },
    disposition: { outcome: 'abandoned-unknown', operatorId: 'desktop-window', reason },
    lateTerminalFact: null,
  })
  const noticeMessages = ledgerAfterAction.state.messages.filter((message) => message.kind === 'operator-disposition')
  expect(noticeMessages).toHaveLength(1)
  expect(noticeMessages[0]).toMatchObject({
    to: sessionId,
    from: orphan.id,
    status: 'pending',
    notice: { outcome: 'abandoned-unknown', code: 'orphan-running', turnId, operatorId: 'desktop-window', reason },
  })
  expect(ledgerAfterAction.state.messages.some((message) => message.kind === 'completion')).toBe(false)
  expect(ledgerAfterAction.state.receipts.filter((receipt) => receipt.memberId === orphan.id)).toEqual([])
  const ambiguousDeliveries = ledgerAfterAction.dispatches.filter(
    (entry) => entry.status === 'ambiguous' && entry.effectType === 'deliver-message',
  )
  expect(ambiguousDeliveries).toHaveLength(1)
  expect(ambiguousDeliveries[0].reason).toMatch(/MODEL_NOT_CONFIGURED|請先在工作台選擇模型/)
  expect(ledgerAfterAction.dispatches.filter((entry) => entry.status === 'ambiguous')).toHaveLength(2)
  expect(ledgerAfterAction.dispatches.filter((entry) => entry.status === 'intent')).toEqual([])
  const dispatchedAfterAction = ledgerAfterAction.dispatches.length

  // The durable read used by the UI exposes the recorded disposition.
  const afterAction = await host.request('teammates/quarantine/read', { sessionId })
  expect(afterAction).toMatchObject({ supported: true, blockedAgents: [] })
  expect(afterAction.abandonedAgents).toEqual([
    expect.objectContaining({
      id: orphan.id,
      name: 'orphan-nomodel',
      status: 'abandoned-unknown',
      blocked: false,
      recovery: { code: 'orphan-running', turnId },
      disposition: expect.objectContaining({
        outcome: 'abandoned-unknown',
        operatorId: 'desktop-window',
        reason,
      }),
      lastReceipt: null,
      lateTerminalFact: null,
    }),
  ])

  // Exact operator retry is an idempotent duplicate: it adds no event, notice,
  // receipt or new dispatch attempt for the already-ambiguous notice wake.
  const duplicate = await host.request('teammates/quarantine/abandon', {
    sessionId,
    memberId: orphan.id,
    turnId,
    code: 'orphan-running',
    reason,
  })
  expect(duplicate.status).toBe('duplicate')
  const ledgerAfterDuplicate = await readLedger()
  expect(ledgerAfterDuplicate.dispatches).toHaveLength(dispatchedAfterAction)
  expect(ledgerAfterDuplicate.dispatches.filter((entry) => entry.status === 'ambiguous')).toHaveLength(2)
  expect(ledgerAfterDuplicate.state.messages.filter((message) => message.kind === 'operator-disposition')).toHaveLength(1)
  expect(ledgerAfterDuplicate.state.receipts.filter((receipt) => receipt.memberId === orphan.id)).toEqual([])

  // Restart on the same workspace/home without a model: no new dispatch, no
  // auto-retry of the failed notice wake, no receipt or second notice, and the
  // abandoned-unknown disposition with its warning data is still readable.
  await host.close()
  host = undefined
  host = await createDesktopHost(hostOptions, () => {})
  const reopened = await host.request('open', { sessionId })
  expect(reopened.birth).toBe(birth)
  const persisted = await host.request('teammates/quarantine/read', { sessionId })
  expect(persisted).toMatchObject({ supported: true, blockedAgents: [] })
  expect(persisted.abandonedAgents).toEqual([
    expect.objectContaining({
      id: orphan.id,
      name: 'orphan-nomodel',
      status: 'abandoned-unknown',
      blocked: false,
      recovery: { code: 'orphan-running', turnId },
      disposition: expect.objectContaining({
        outcome: 'abandoned-unknown',
        code: 'orphan-running',
        operatorId: 'desktop-window',
        reason,
      }),
      lastReceipt: null,
      lateTerminalFact: null,
    }),
  ])
  const ledgerFinal = await readLedger()
  expect(ledgerFinal.dispatches).toHaveLength(dispatchedAfterAction)
  expect(ledgerFinal.dispatches.filter((entry) => entry.status === 'ambiguous')).toHaveLength(2)
  expect(ledgerFinal.dispatches.filter((entry) => entry.status === 'intent')).toEqual([])
  expect(ledgerFinal.state.messages.filter((message) => message.kind === 'operator-disposition')).toHaveLength(1)
  expect(ledgerFinal.state.messages.some((message) => message.kind === 'completion')).toBe(false)
  expect(ledgerFinal.state.receipts.filter((receipt) => receipt.memberId === orphan.id)).toEqual([])
}, 45000)
