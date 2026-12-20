import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '@ih-neo/test-support'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import {
  TEAMMATE_ACTOR_CAPABILITIES,
  createTeammatesLedger,
  localWorkspace,
  withResource,
} from '@ih-neo/local-session'

afterEach(() => vi.unstubAllEnvs())

const usage = { prompt_tokens: 24, completion_tokens: 6 }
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

it('Desktop close gracefully cancels a live child provider request within the bounded shutdown window and records a truthful terminal fact without starting root work', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-team-desktop-shutdown-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'task.txt'), 'hello\n')
  let releaseChild
  const childGate = new Promise((resolve) => {
    releaseChild = resolve
  })
  let childStartedResolve
  const childStarted = new Promise((resolve) => {
    childStartedResolve = resolve
  })
  let childRequests = 0
  const peer = await startLocalModels({
    usage: () => usage,
    async handleTool(packet) {
      const { offered, result, body } = packet
      const names = new Set(offered)
      const user = lastUserText(body)
      const isRoot = names.has('subagent') || names.has('get_goal')
      if (isRoot) {
        if (result?.id === 'call-spawn-slow-child') return { text: 'Spawned the slow teammate.' }
        if (result) return { text: 'Root observed the tool result.' }
        if (user.includes('Start the slow teammate for Desktop shutdown.')) {
          return {
            tool: 'subagent',
            args: {
              role: 'implementer',
              name: 'alpha',
              description: 'Hold a slow provider request',
              prompt: 'Hold the provider request until Desktop closes.',
            },
            id: 'call-spawn-slow-child',
          }
        }
        return { text: 'Root acknowledged.' }
      }
      childRequests++
      childStartedResolve()
      await childGate
      return { text: 'Late child provider response after graceful shutdown.' }
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  let host
  let probe
  let readerWs
  onTestFinished(async () => {
    releaseChild()
    if (host) await host.close().catch(() => {})
    await peer.close().catch(() => {})
    if (probe) await probe.close().catch(() => {})
    if (readerWs) await readerWs.close().catch(() => {})
    await rm(root, { recursive: true, force: true })
  })
  const notices = []
  host = await createDesktopHost(
    {
      workspace,
      home,
      openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
    },
    (notice) => notices.push(notice),
  )
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  await rpc('approval/native-full', {
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  expect(await rpc('teammates/mode', { enabled: true })).toEqual({ enabled: true, birth: opened.birth })
  const submitted = await rpc('submit', {
    inputId: 'human-team-shutdown-1',
    text: 'Start the slow teammate for Desktop shutdown.',
    mode: 'workspace',
    approval: 'full-access',
  })
  expect(submitted.inputId).toBe('human-team-shutdown-1')

  let timer
  try {
    await Promise.race([
      childStarted,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for child provider request.')), 15_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  expect(childRequests).toBe(1)

  // Verify durable preconditions independently before closing: pure member running, no receipt yet.
  probe = await localWorkspace(workspace, { home })
  const ledgerRoot = path.join(probe.root, '.teammates-service', opened.birth.slice(0, 16), 'ledger')
  readerWs = await localWorkspace(workspace, { home })
  const reader = createTeammatesLedger(readerWs.storage, ledgerRoot, {
    sessionId,
    birth: opened.birth,
    stateRoot: readerWs.stateRoot,
    config: {
      teamId: 'desktop-team:' + sessionId,
      rootId: sessionId,
      rootSessionId: sessionId,
      rootAuthorizedCapabilities: [...TEAMMATE_ACTOR_CAPABILITIES],
      availableCapabilities: [...TEAMMATE_ACTOR_CAPABILITIES],
    },
  })
  let before
  for (let attempt = 0; attempt < 400; attempt++) {
    const snapshot = await reader.read()
    const alpha = snapshot.state.members.find((member) => member.name === 'alpha')
    if (alpha?.status === 'running' && alpha.activeTurnId) {
      before = { state: snapshot.state, alpha }
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  expect(before).toBeTruthy()
  expect(before.state.receipts).toEqual([])
  expect(before.alpha.recovery).toBeNull()

  const startedAt = Date.now()
  await host.close()
  const elapsedMs = Date.now() - startedAt
  // Default Desktop teammate shutdown deadline is 3s; allow generous CI/cleanup headroom, never a hung model wait.
  expect(elapsedMs).toBeLessThan(12_000)
  releaseChild()

  const after = await reader.read()
  const alpha = after.state.members.find((member) => member.name === 'alpha')
  expect(alpha).toMatchObject({ id: before.alpha.id, status: 'idle', activeTurnId: null, recovery: null })
  const childReceipts = after.state.receipts.filter((item) => item.memberId === before.alpha.id)
  expect(childReceipts).toHaveLength(1)
  const receipt = childReceipts[0]
  expect(receipt).toMatchObject({ memberId: before.alpha.id, turnId: before.alpha.activeTurnId })
  expect(['stopped', 'interrupted']).toContain(receipt.status)
  expect(JSON.parse(receipt.summary).status).toMatch(/^(stopped|cancelled|interrupted)$/)
  const rootMember = after.state.members.find((member) => member.id === sessionId)
  expect(rootMember).toMatchObject({ status: 'idle', activeTurnId: null })
  const rootReceipt = after.state.receipts.find(
    (item) => item.memberId === sessionId && item.turnId === 'human-team-shutdown-1',
  )
  expect(rootReceipt).toMatchObject({ memberId: sessionId, turnId: 'human-team-shutdown-1' })
  expect(['completed', 'stopped', 'interrupted']).toContain(rootReceipt.status)
  expect(JSON.parse(rootReceipt.summary).status).toMatch(/^(completed|stopped|cancelled|interrupted)$/)
  const completions = after.state.messages.filter(
    (message) => message.kind === 'completion' && message.from === before.alpha.id,
  )
  expect(completions).toHaveLength(1)
  expect(completions[0]).toMatchObject({
    from: before.alpha.id,
    to: sessionId,
    kind: 'completion',
    status: 'pending',
    delivery: null,
    body: receipt.summary,
    completion: { outcome: receipt.status, summary: receipt.summary },
  })

  // Desktop rootSink must not receive a new teammate delivery or start a root paid turn during shutdown.
  const rootReader = await readerWs.location(sessionId).read(true)
  expect(rootReader).toBeTruthy()
  try {
    const history = openTextEventHistory(rootReader)
    expect(history.inputs.some((input) => input.inputId.startsWith('teammate:'))).toBe(false)
    expect(history.inputs.some((input) => input.inputId.startsWith('teammate-wake:'))).toBe(false)
  } finally {
    await rootReader.close().catch(() => {})
  }
  expect(notices.filter((notice) => notice.type === 'teammates/lifecycle-error')).toEqual([])
  await host.close()
  expect(childRequests).toBe(1)
}, 45_000)

it('reports stopped root terminal facts when cancel is immediately followed by close, including a queued host-origin wake input', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-team-desktop-close-race-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'task.txt'), 'hello\n')
  const notices = []
  let releaseChild
  const childGate = new Promise((resolve) => {
    releaseChild = resolve
  })
  let childStartedResolve
  const childStarted = new Promise((resolve) => {
    childStartedResolve = resolve
  })
  let rootHeldResolve
  const rootHeld = new Promise((resolve) => {
    rootHeldResolve = resolve
  })
  const heldResponse = new Promise(() => {})
  let childRequests = 0
  const peer = await startLocalModels({
    usage: () => usage,
    async handleTool(packet) {
      const { offered, result, body } = packet
      const names = new Set(offered)
      const user = lastUserText(body)
      const isRoot = names.has('subagent') || names.has('get_goal')
      if (isRoot) {
        if (result?.id === 'call-spawn-race-child') {
          rootHeldResolve()
          return heldResponse
        }
        if (!result && user.includes('Start a slow child then hold the root open.')) {
          return {
            tool: 'subagent',
            args: {
              role: 'implementer',
              name: 'racer',
              description: 'Complete while the root provider request is held',
              prompt: 'Return a quick completion while the root is held.',
            },
            id: 'call-spawn-race-child',
          }
        }
        // If the queued host-origin completion turn starts before close, hold it too.
        rootHeldResolve()
        return heldResponse
      }
      childRequests++
      childStartedResolve()
      await childGate
      return { text: 'race child done' }
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  let host
  let readerWs
  onTestFinished(async () => {
    releaseChild()
    if (host) await host.close().catch(() => {})
    await peer.close().catch(() => {})
    if (readerWs) await readerWs.close().catch(() => {})
    await rm(root, { recursive: true, force: true })
  })
  host = await createDesktopHost(
    { workspace, home, openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }) },
    (notice) => notices.push(notice),
  )
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  await rpc('approval/native-full', {
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  await rpc('teammates/mode', { enabled: true })
  await rpc('submit', {
    inputId: 'human-close-race',
    text: 'Start a slow child then hold the root open.',
    mode: 'workspace',
    approval: 'full-access',
  })
  await Promise.all([rootHeld, childStarted])
  expect(childRequests).toBe(1)

  readerWs = await localWorkspace(workspace, { home })
  const reader = createTeammatesLedger(
    readerWs.storage,
    path.join(readerWs.root, '.teammates-service', opened.birth.slice(0, 16), 'ledger'),
    {
      sessionId,
      birth: opened.birth,
      stateRoot: readerWs.stateRoot,
      config: {
        teamId: 'desktop-team:' + sessionId,
        rootId: sessionId,
        rootSessionId: sessionId,
        rootAuthorizedCapabilities: [...TEAMMATE_ACTOR_CAPABILITIES],
        availableCapabilities: [...TEAMMATE_ACTOR_CAPABILITIES],
      },
    },
  )
  let before
  for (let attempt = 0; attempt < 400; attempt++) {
    const snapshot = await reader.read()
    const rootMember = snapshot.state.members.find((member) => member.id === sessionId)
    const racer = snapshot.state.members.find((member) => member.name === 'racer')
    if (rootMember?.status === 'running' && rootMember.activeTurnId === 'human-close-race' && racer?.status === 'running') {
      before = snapshot
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  expect(before).toBeTruthy()

  // Let the child finish while the root provider response is still held.
  releaseChild()
  await vi.waitFor(async () => {
    const snapshot = await reader.read()
    const racer = snapshot.state.members.find((member) => member.name === 'racer')
    expect(racer?.status).toBe('idle')
    expect(snapshot.state.receipts.some((receipt) => receipt.memberId === racer.id)).toBe(true)
    const rootReader = await readerWs.location(sessionId).read(true)
    try {
      const history = openTextEventHistory(rootReader)
      expect(history.inputs.some((input) => input.origin?.kind === 'host' && input.origin.purpose === 'teammate')).toBe(true)
    } finally {
      await rootReader.close().catch(() => {})
    }
  }, { timeout: 10000 })
  const rootMemberBefore = (await reader.read()).state.members.find((member) => member.id === sessionId)
  expect(rootMemberBefore).toMatchObject({ status: 'running', activeTurnId: 'human-close-race' })

  // Cancel the active root input and immediately start host.close(); close must
  // keep observers/entries reachable until the actual terminal facts persist.
  const cancelPromise = host.request('cancel', { sessionId, inputId: 'human-close-race' }).catch((error) => ({
    error,
  }))
  const startedAt = Date.now()
  const closing = host.close()
  const [cancelOutcome] = await Promise.all([cancelPromise, closing])
  expect(Date.now() - startedAt).toBeLessThan(12_000)
  expect(cancelOutcome.error).toBeUndefined()
  expect(['stopped', 'interrupted']).toContain(cancelOutcome.status)

  const reopenWs = await localWorkspace(workspace, { home })
  try {
    const ledger = createTeammatesLedger(
      reopenWs.storage,
      path.join(reopenWs.root, '.teammates-service', opened.birth.slice(0, 16), 'ledger'),
      {
        sessionId,
        birth: opened.birth,
        stateRoot: reopenWs.stateRoot,
        config: {
          teamId: 'desktop-team:' + sessionId,
          rootId: sessionId,
          rootSessionId: sessionId,
          rootAuthorizedCapabilities: [...TEAMMATE_ACTOR_CAPABILITIES],
          availableCapabilities: [...TEAMMATE_ACTOR_CAPABILITIES],
        },
      },
    )
    const after = await ledger.read()
    const rootMember = after.state.members.find((member) => member.id === sessionId)
    expect(rootMember).toMatchObject({ status: 'idle', activeTurnId: null, recovery: null })
    const rootReceipts = after.state.receipts.filter((receipt) => receipt.memberId === sessionId)
    expect(rootReceipts.length).toBeGreaterThanOrEqual(1)
    for (const receipt of rootReceipts) {
      expect(['stopped', 'interrupted']).toContain(receipt.status)
      expect(JSON.parse(receipt.summary).status).toMatch(/^(stopped|cancelled|interrupted)$/)
    }
    expect(rootReceipts.find((receipt) => receipt.turnId === 'human-close-race')).toMatchObject({
      status: expect.stringMatching(/^(stopped|interrupted)$/),
    })
    const rootReader = await reopenWs.location(sessionId).read(true)
    let rootInputs
    try {
      rootInputs = openTextEventHistory(rootReader).inputs
    } finally {
      await rootReader.close().catch(() => {})
    }
    expect(rootInputs.find((input) => input.inputId === 'human-close-race')?.status).toMatch(/^(stopped|interrupted)$/)
    expect(rootInputs.some((input) => ['queued', 'started'].includes(input.status))).toBe(false)
    const wakeInput = rootInputs.find((input) => input.origin?.kind === 'host' && input.origin.purpose === 'teammate')
    expect(wakeInput).toBeTruthy()
    expect(['cancelled', 'stopped', 'interrupted']).toContain(wakeInput.status)
    if (wakeInput.status === 'cancelled') {
      // A queued-but-never-started wake has no fabricated pure turn or receipt.
      expect(rootReceipts.some((receipt) => receipt.turnId === wakeInput.inputId)).toBe(false)
    } else {
      expect(rootReceipts.find((receipt) => receipt.turnId === wakeInput.inputId)).toMatchObject({
        status: expect.stringMatching(/^(stopped|interrupted)$/),
      })
    }
    const childReceipt = after.state.receipts.find((receipt) => receipt.turnId !== sessionId && receipt.memberId !== sessionId)
    expect(childReceipt).toMatchObject({ status: 'completed' })
    expect(notices.filter((notice) => notice.type === 'teammates/lifecycle-error')).toEqual([])
  } finally {
    await reopenWs.close().catch(() => {})
  }
}, 45_000)

// Stopping the lead's read-only wait must not stop the reviewer or consume
// a completion that arrives later. Both paths use the desktop request handler.
it.each([false, true])('cancels a live wait and retains the later report once without restarting the lead (PTC %s)', async (program) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-team-wait-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  const probe = await localWorkspace(workspace, { home })
  const child = Promise.withResolvers()
  const reports = []
  let rootCalls = 0, childCalls = 0, requests = 0, waiting = false
  const peer = await startLocalModels({
    usage: () => usage,
    async handleTool({ offered, result, body }) {
      if (!offered.includes('subagent') && !offered.includes('run_code')) {
        childCalls++
        await child.promise
        return { text: 'Independent review finished.' }
      }
      rootCalls++
      if (rootCalls > 2) {
        reports.push(lastUserText(body))
        return { text: 'Received the review.' }
      }
      const wait = result?.id === 'start-review'
      const tool = wait ? 'wait_agent' : 'subagent'
      const args = wait ? { targets: ['peer'] } : {
        role: 'reviewer', name: 'peer', description: 'Check the work', prompt: 'Review it.',
      }
      return {
        id: wait ? 'wait-review' : 'start-review',
        tool: program ? 'run_code' : tool,
        args: program ? { code: 'inspect(await tools.' + tool + '(' + JSON.stringify(args) + '))' } : args,
      }
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  let host
  onTestFinished(async () => {
    child.resolve()
    await host?.close()
    await peer.close()
    await probe.close()
    await rm(root, { recursive: true, force: true })
  })
  const storage = {
    ...probe.storage,
    async openCommitLog(options, mode) {
      const log = await probe.storage.openCommitLog(options, mode)
      if (requests === 2 && mode === 'read' && path.basename(options.root) === 'ledger') waiting = true
      return log
    },
  }
  host = await createDesktopHost({
    workspace, home, storage, openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
  }, (n) => { if (n.record?.fact.type === 'tool/request') requests++ })
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const rpc = (kind, args = {}) => host.request(kind, { sessionId, ...args })
  const opened = await rpc('open')
  await rpc('approval/native-full', {
    birth: opened.birth, selectionVersion: opened.selectionVersion, policy: 'full-access',
  })
  await rpc('teammates/mode', { enabled: true })
  if (program) await rpc('ptc/mode', { enabled: true })
  const inputId = 'lead-wait'
  await rpc('submit', { inputId, text: 'Ask for a review.', mode: 'workspace', approval: 'full-access' })
  await vi.waitFor(() => {
    expect(childCalls).toBe(1)
    expect(waiting).toBe(true)
  }, { timeout: 15000 })

  const stopping = rpc('cancel', { inputId })
  let timer
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Stop waited for the 30 second tool deadline.')), 5000)
    })
    expect(await Promise.race([stopping, deadline])).toMatchObject({ status: 'stopped' })
  } finally {
    clearTimeout(timer)
  }
  expect(rootCalls).toBe(2)
  const history = async () => withResource(await probe.location(sessionId).read(), (log) => openTextEventHistory(log))
  const first = await history()
  const facts = Array.from({ length: first.headRevision }, (_, i) => first.entryAt(i + 1).record.fact)
  const result = facts.find((f) => f.type === 'tool/result' && f.callId === 'wait-review')
  expect(result.errorCode).toBe(program ? 'PTC_RUN_CANCELLED' : 'TEAMMATE_ABORTED')
  if (program) expect(JSON.parse(result.content).calls).toMatchObject([{ tool: 'wait_agent', started: true }])
  expect(facts.at(-1).type).toBe('turn/stopped')
  const ledger = createTeammatesLedger(probe.storage, path.join(probe.root, '.teammates-service', opened.birth.slice(0, 16), 'ledger'), {
    sessionId, birth: opened.birth, stateRoot: probe.stateRoot,
    config: {
      teamId: 'desktop-team:' + sessionId, rootId: sessionId, rootSessionId: sessionId,
      rootAuthorizedCapabilities: [...TEAMMATE_ACTOR_CAPABILITIES], availableCapabilities: [...TEAMMATE_ACTOR_CAPABILITIES],
    },
  })
  child.resolve()
  await vi.waitFor(async () => {
    const entries = (await history()).inputs
    expect(entries).toHaveLength(2)
    expect(entries[1].origin).toMatchObject({ kind: 'host', purpose: 'teammate' })
    expect(JSON.parse(entries[1].text).answer).toBe('Independent review finished.')
    const { state } = await ledger.read()
    const deliveries = state.messages.filter((message) => message.kind === 'completion' && message.to === sessionId)
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0].status).toBe('acknowledged')
  }, { timeout: 15000 })
  expect((await history()).inputs.map((input) => input.status)).toEqual(['stopped', 'cancelled'])
  const { state } = await ledger.read()
  expect(state.members.find(m => m.id === sessionId)).toMatchObject({ status: 'idle', activeTurnId: null, wakeId: null })
  expect(state.receipts.filter(r => r.memberId === sessionId).map(r => r.status)).toEqual(['stopped'])
  expect((await ledger.readDispatches()).filter(entry => entry.status === 'ambiguous')).toEqual([])
  expect(reports).toEqual([])
  expect(rootCalls).toBe(2)
  expect(childCalls).toBe(1)
  const reloaded = await rpc('open')
  expect(reloaded.events.filter(({ fact }) => fact.type === 'turn/start')).toHaveLength(1)
  expect(reloaded.events.filter(({ fact }) => fact.type === 'input/admitted' && fact.origin?.kind === 'host')).toHaveLength(1)
  expect(rootCalls).toBe(2)
}, 45000)
