import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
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

it('Desktop valid abandon RPC audits a real orphan without model calls on restart, delivers one host notice, and persists abandoned-unknown through real read/UI data', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-team-desktop-quarantine-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'task.txt'), 'hello\n')
  const packets = []
  const peer = await startLocalModels({
    usage: () => usage,
    async handleTool(packet) {
      const names = new Set(packet.offered ?? [])
      packets.push({ names: [...names], user: lastUserText(packet.body), result: packet.result })
      if (packet.result) return { text: 'Tool observed.' }
      if (names.has('subagent')) return { text: 'Root awake for operator notice.' }
      return { text: 'Root observed operator notice.' }
    },
  })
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
        { sessionId, birth, config },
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
  await vi.waitFor(() => expect(packets).toHaveLength(1), { timeout: 12000 })
  expect(packets[0].user).toContain('Operator disposition recorded')
  expect(packets[0].user).toContain('abandoned-unknown')
  expect(packets[0].user).toContain('side effects are unknown')
  expect(packets[0].user).toContain('Do not retry as if no side effects occurred')
  await vi.waitFor(async () => {
    const history = await readRootHistory()
    const noticeInputs = history.inputs.filter(
      (input) => input.origin?.kind === 'host' && input.origin.purpose === 'teammate',
    )
    expect(noticeInputs).toHaveLength(1)
    expect(noticeInputs[0]).toMatchObject({ status: 'completed' })
    expect(noticeInputs[0].text).toContain('Operator disposition recorded')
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
