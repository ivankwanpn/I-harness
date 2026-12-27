import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  createTeammateActorHost, createTeammatesLedger, createTeammatesService, createTeammatesSupervisor,
  localWorkspace, restoreInputModel, selectModel,
} from '@ih-neo/local-session'
import { startLocalModels } from '@ih-neo/test-support'
import { finishObservedIntent } from '../src/teammates-ledger.mjs'
import {
  BIRTH, CONFIG, ROOT_ACTOR, SESSION, createFixture, createWorld, spawnCommand, teammatesConfig,
} from './teammates-fixture.mjs'

it.each(['complete', 'shutdown', 'changed route', 'timeout', 'native checks'])('tracks follow-ups sent to a running child through %s', async mode => {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-teammates-followup-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const workspaceDir = path.join(directory, 'workspace')
  await mkdir(workspaceDir)
  const workspace = await localWorkspace(workspaceDir, { home: path.join(directory, 'home') })
  onTestFinished(() => workspace.close())

  const calls = []
  const reports = []
  const wakes = []
  const first = Promise.withResolvers()
  const changed = mode === 'changed route'
  const native = mode === 'native checks'
  const reopen = mode === 'shutdown' || changed || native
  const checkFrames = []
  const approvals = []
  if (native) await writeFile(path.join(workspaceDir, 'before.test.mjs'), [
    "import { test } from 'node:test'",
    "import { appendFileSync } from 'node:fs'",
    "test('restored', () => appendFileSync('runs.txt', 'once\\n'))",
  ].join('\n'))
  // The live test model holds its first turn in memory. After a restart the
  // core must restore each queued input using the route saved at admission.
  let binding = { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) }
  if (reopen) {
    const peer = await startLocalModels({
      handleTool({ body, result }) {
        if (native && result) return { text: 'done ' + result.id }
        const prompt = JSON.stringify(body.messages.at(-1).content)
        const id = /Check (second|third)/.exec(prompt)?.[1]
        calls.push(id)
        if (native) {
          const tool = body.tools.find(entry => entry.function.name === 'run_workspace_check')?.function
          checkFrames.push(tool?.description)
          if (tool) return { tool: tool.name, id, args: { checkId: tool.parameters.properties.checkId.enum[0] } }
        }
        return { text: 'done ' + id }
      },
    })
    onTestFinished(() => peer.close())
    onTestFinished(() => vi.unstubAllEnvs())
    vi.stubEnv('IH_CONFIG_DIR', directory)
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
    const client = await selectModel(workspace.load, { model: 'fixture' })
    binding = client.binding
    await client.dispose?.()
  }
  const heldModel = {
    binding,
    async generate(request, emit) {
      calls.push(request.inputId)
      if (native) checkFrames.push(request.tools.find(tool => tool.name === 'run_workspace_check')?.description)
      if (calls.length === 1) {
        if (reopen)
          request.signal.addEventListener('abort', () => first.reject(request.signal.reason), { once: true })
        await first.promise
      }
      emit('done ' + request.inputId)
      return { type: 'end' }
    },
  }
  const options = {
    workspace,
    root: { sessionId: SESSION, birth: BIRTH, memberId: SESSION },
    config: teammatesConfig({ limits: { ...CONFIG.limits, maxSummaryChars: 1024 } }),
    ledgerRoot: path.join(directory, 'ledger'),
    ...(native && { confirmNativeWorkspaceCheck(request) {
      approvals.push(request)
      return approvals.length === 1
    } }),
    // Match Desktop's restore path before core opens the queued inputs.
    modelFactory({ previousBinding }) {
      if (reopen && previousBinding !== undefined) {
        expect(previousBinding).toEqual(binding)
        return restoreInputModel(workspace.load, previousBinding, workspace.load.signal)
      }
      return heldModel
    },
    rootSink: {
      async deliverMessage(effect) {
        reports.push(JSON.parse(effect.body))
        return { inputId: 'reported-' + reports.length }
      },
      async startTurn(effect) {
        wakes.push(effect)
        return { turnId: 'root-' + wakes.length }
      },
    },
  }
  let service = await createTeammatesService(options)
  try {
    await service.rootTurnStarted('busy-lead')
    const { member } = await service.spawn({
      operationId: 'spawn-alpha', name: 'alpha', role: 'test_engineer',
      description: 'Independent checks', prompt: 'Check the first issue.',
    })
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 4000 })
    const ids = [calls[0], 'second', 'third']
    for (const messageId of ids.slice(1)) {
      await service.send({ target: 'alpha', messageId, message: 'Check ' + messageId })
    }
    const before = (await service.inspect()).state
    expect(before.messages.map(m => [m.status, m.delivery?.inputId, m.delivery?.turnId]))
      .toEqual(ids.map(id => ['acknowledged', id, id]))
    expect(calls).toEqual(ids.slice(0, 1))
    const expected = ids.map((id, i) => changed || (reopen && i === 0) ? null : 'done ' + id)
    if (mode === 'timeout') {
      // A host which lost a running turn may not replay or start queued work.
      expect(await service.shutdown({ deadlineMs: 100 })).toMatchObject({ timedOut: true, pendingTurns: [ids[0]] })
      const recovery = await createTeammatesService({
        ...options,
        modelFactory: () => { throw new Error('A quarantined child must not be reopened') },
      })
      try {
        expect(recovery.recovery).toMatchObject([{ memberId: member.id, action: 'quarantined' }])
        expect((await recovery.inspect()).state.receipts).toEqual([])
        expect(calls).toEqual(ids.slice(0, 1))
        expect(reports).toEqual([])
      } finally {
        await recovery.close()
      }
      return
    }
    let replacement
    if (reopen) {
      expect(await service.shutdown({ deadlineMs: 3000 })).toMatchObject({ timedOut: false, pendingTurns: [] })
      expect(calls).toEqual(ids.slice(0, 1))
      expect(reports).toEqual([])
      await service.close()
      if (native) await rename(path.join(workspaceDir, 'before.test.mjs'), path.join(workspaceDir, 'after.test.mjs'))
      if (changed) {
        replacement = await startLocalModels()
        onTestFinished(() => replacement.close())
        vi.stubEnv('IH_NEO_BASE_URL', replacement.baseUrl)
      }
      service = await createTeammatesService(options)
    } else first.resolve()
    await vi.waitFor(() => expect(reports).toHaveLength(ids.length), { timeout: native ? 12000 : 5000 })
    if (native) {
      expect(checkFrames).toEqual([
        expect.stringContaining('before.test.mjs'),
        expect.stringContaining('after.test.mjs'),
        expect.stringContaining('after.test.mjs'),
      ])
      expect(approvals.map(item => item.argv)).toEqual(Array(2).fill([process.execPath, '--test', './after.test.mjs']))
      expect(reports.slice(1).map(item => item.verification.checks[0].status)).toEqual(['passed', 'unrun'])
      expect(await readFile(path.join(workspaceDir, 'runs.txt'), 'utf8')).toBe('once\n')
    }
    expect(reports.slice(1).map(({ status, code, answer }) => ({ status, code, answer }))).toEqual(
      expected.slice(1).map(answer => changed
        ? { status: 'failed', code: 'MODEL_BINDING_CHANGED', answer: null }
        : { status: 'completed', code: undefined, answer }),
    )
    const { state } = await service.inspect()
    expect(state.receipts.map(r => [r.memberId, r.turnId, r.status])).toEqual(
      ids.map((id, i) => [member.id, id, reopen && i === 0 ? 'stopped' : changed ? 'failed' : 'completed']),
    )
    expect(state.members.find(m => m.id === member.id)).toMatchObject({ status: 'idle', wakeId: null })
    expect(wakes).toEqual([])
    await service.close()
    service = await createTeammatesService(options)
    expect((await service.inspect()).state.receipts).toEqual(state.receipts)
    expect(calls).toEqual(changed ? ids.slice(0, 1) : ids)
    expect(reports.map(report => report.answer)).toEqual(expected)
    if (changed) {
      const child = (await service.listAgents()).agents.find(agent => agent.id === member.id)
      expect(child.lastReceipt).toMatchObject({
        turnId: 'third', status: 'failed', failureCode: 'MODEL_BINDING_CHANGED',
      })
      // The lead can continue. Another request to the affected child must
      // fail on its original route without invoking the replacement.
      await service.rootTurnFinished({ turnId: 'busy-lead', status: 'completed', usage: null })
      expect((await service.rootTurnStarted('next-lead')).status).toBe('applied')
      await service.send({ target: 'alpha', messageId: 'fourth', message: 'Check fourth' })
      await vi.waitFor(() => expect(reports).toHaveLength(4), { timeout: 5000 })
      expect(reports[3]).toMatchObject({ status: 'failed', code: 'MODEL_BINDING_CHANGED', answer: null })
      expect((await service.listAgents()).root).toMatchObject({ status: 'running', activeTurnId: 'next-lead' })
      expect(replacement.calls).toEqual([])
      expect(calls).toEqual(ids.slice(0, 1))
      await service.close()
      const unexpected = Object.assign(new Error('Unrelated restore failure'), { code: 'RESTORE_IO_ERROR' })
    const factory = vi.fn(() => { throw unexpected })
    // Reopening settled history does not create a client. Once an actual
    // follow-up is durable, its restoration must still surface I/O failures.
    service = await createTeammatesService({ ...options, modelFactory: factory })
    expect(factory).not.toHaveBeenCalled()
    await service.close()
    const ledger = createTeammatesLedger(workspace.storage, options.ledgerRoot, {
      ...options.root, config: options.config,
    })
    const pending = await ledger.apply(ROOT_ACTOR, {
      type: 'send', target: { kind: 'id', id: member.id }, messageId: 'fifth', body: 'Check fifth',
      expectedRevision: (await ledger.read()).state.revision,
    })
    expect(pending.status).toBe('applied')
    await expect(createTeammatesService({ ...options, modelFactory: factory })).rejects.toBe(unexpected)
    expect(factory).toHaveBeenCalledTimes(1)
    expect(replacement.calls).toEqual([])
    }
  } finally {
    first.resolve()
    await service.close()
  }
}, 30000)

it.each(['intent', 'result', 'ambiguous', 'closing', 'claim', 'shared claim'])('reconciles a committed follow-up at the %s boundary', async phase => {
  const holdClaim = phase.endsWith('claim')
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-teammates-wake-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const project = path.join(directory, 'project')
  await mkdir(project)
  const workspace = await localWorkspace(project, { home: path.join(directory, 'home') })
  onTestFinished(() => workspace.close())
  const root = { sessionId: SESSION, birth: BIRTH }
  const config = teammatesConfig({ limits: { ...CONFIG.limits, maxSummaryChars: 1024 } })
  const ledgerRoot = path.join(directory, 'ledger')
  const ledger = createTeammatesLedger(workspace.storage, ledgerRoot, { ...root, config })
  const calls = []
  const modelFactory = vi.fn(() => ({
    binding: { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) },
    async generate(request, emit) {
      calls.push(request.inputId)
      emit('done ' + request.inputId)
      return { type: 'end' }
    },
  }))
  // Capture terminal facts separately so the child core can finish both
  // inputs before the previous supervisor records its next start.
  const facts = []
  const actor = createTeammateActorHost({
    workspace, root, config, modelFactory, reportFact: async fact => { facts.push(fact) },
  })
  const supervisor = createTeammatesSupervisor({
    storage: workspace.storage, root: ledgerRoot, ...root, config, host: actor.ports,
  })
  try {
    const spawned = await supervisor.dispatch(ROOT_ACTOR, spawnCommand({ role: 'test_engineer' }))
    const sent = await supervisor.dispatch(ROOT_ACTOR, {
      type: 'send', target: { kind: 'name', name: 'alpha' }, messageId: 'second',
      body: 'Second task', expectedRevision: spawned.revision,
    })
    await actor.waitForTurns()
    const first = await supervisor.report({ ...facts[0], expectedRevision: sent.revision }, { pump: false })
    const wake = first.effects.find(e => e.type === 'start-turn' && e.memberId === facts[0].memberId)
    expect(wake.pendingMessageIds).toEqual(['second'])
    const intent = await ledger.claimDispatch(wake, first.revision)
    const receipt = await actor.ports.startTurn(wake)
    await actor.waitForTurns()
    expect(facts.map(f => f.turnId)).toEqual([calls[0], 'second'])
    if (phase === 'result' || phase === 'closing' || holdClaim)
      await ledger.finishDispatch(intent.dispatchId, { kind: 'result', receipt })
    if (phase === 'ambiguous')
      await ledger.finishDispatch(intent.dispatchId, { kind: 'ambiguous', reason: 'Start could not be confirmed.' })
  } finally {
    await actor.close()
  }
  const reports = []
  const options = {
    workspace, root, config, ledgerRoot, modelFactory,
    rootSink: {
      async deliverMessage(effect) {
        reports.push(effect.body)
        return { inputId: effect.messageId, reportOnly: true }
      },
      async startTurn() { throw new Error('A report-only input must not wake the lead') },
    },
  }
  if (phase === 'closing' || holdClaim) {
    let resume
    const persisted = Promise.withResolvers()
    const release = Promise.withResolvers()
    // Hold the return from featureJournal.change after the durable append
    // and writer release. A competing supervisor can read the same intent.
    const storage = {
      ...workspace.storage,
      async openCommitLog(opts, mode) {
        const log = await workspace.storage.openCommitLog(opts, mode)
        if (!holdClaim || mode !== 'write' || opts.sessionId !== ledger.ids.dispatches) return log
        const wrapped = Object.create(log)
        wrapped.close = async () => {
          const row = log.records().at(-1).ops[0].patch?.value
          await log.close()
          if (row?.kind === 'intent' && row.effect.type === 'deliver-message' && row.effect.body === facts[1].summary) {
            persisted.resolve()
            await release.promise
          }
        }
        return wrapped
      },
    }
    const pending = await createTeammatesService({
      ...options, workspace: { ...workspace, storage },
      rootSink: { ...options.rootSink, deferRecovery: run => { resume = run } },
    })
    try {
      await pending.rootTurnStarted('busy')
      const replay = resume()
      if (holdClaim) await Promise.race([persisted.promise, replay.then(() => { throw new Error('Missed held claim') })])
      const closing = pending.shutdown({ deadlineMs: 1000 })
      if (phase === 'shared claim') {
        const competing = createTeammatesSupervisor({
          storage: workspace.storage, root: ledgerRoot, ...root, config,
          host: { ...actor.ports, ...options.rootSink },
        })
        await competing.execute()
      }
      release.resolve()
      await Promise.all([replay, closing])
      expect(reports).toEqual(holdClaim ? [facts[0].summary] : [])
      expect((await pending.inspect()).ambiguous).toEqual([])
    } finally {
      release.resolve()
      await pending.close()
    }
  }
  let service = await createTeammatesService(options)
  try {
    const waited = await service.waitAgent({ targets: ['alpha'], timeoutMs: 0 })
    if (phase === 'ambiguous') {
      expect(service.recovery).toMatchObject([{ action: 'quarantined', turnId: 'second' }])
      expect(waited).toMatchObject({
        timedOut: false, blocked: true,
        blockedAgents: [{ status: 'blocked', recovery: { code: 'dispatch-ambiguous', turnId: 'second' } }],
      })
      await service.close()
      service = await createTeammatesService(options)
      expect(service.recovery).toMatchObject([{ action: 'already-quarantined', turnId: 'second' }])
      expect((await service.inspect()).state.receipts.map(r => r.turnId)).toEqual([facts[0].turnId])
      expect((await service.waitAgent({ targets: ['alpha'], timeoutMs: 0 })).blocked).toBe(true)
      expect(modelFactory).toHaveBeenCalledTimes(1)
      expect(calls).toEqual([facts[0].turnId, 'second'])
      return
    }
    expect(waited).toMatchObject({
      timedOut: false, blocked: false,
      agents: [{ status: 'idle', lastReceipt: { turnId: 'second', status: 'completed' } }],
    })
    const { state, unresolved } = await service.inspect()
    expect(state.receipts.map(r => r.summary)).toEqual(facts.map(f => f.summary))
    expect(unresolved).toEqual([])
    if (phase !== 'closing' && !holdClaim) expect(modelFactory).toHaveBeenCalledTimes(1)
    await service.close()
    service = await createTeammatesService(options)
    expect((await service.inspect()).state.receipts).toEqual(state.receipts)
    expect(calls).toEqual([facts[0].turnId, 'second'])
    expect(reports).toEqual(facts.map(f => f.summary))
  } finally {
    await service.close()
  }
}, 30000)

it('rejects withdrawal by an observer and prevents stale fencing of a replacement claim', async () => {
  const f = await createFixture()
  const ledger = f.ledger()
  const first = await ledger.apply(ROOT_ACTOR, spawnCommand())
  const effect = first.effects[0]
  const local = await ledger.claimDispatch(effect, first.revision)
  const [observed] = await f.ledger().readDispatches()
  await expect(finishObservedIntent(ledger, observed, { kind: 'withdrawn' })).rejects.toThrow()
  await finishObservedIntent(ledger, local, { kind: 'withdrawn' })
  const replacement = await ledger.claimDispatch(effect, first.revision)
  expect(replacement.dispatchId).toBe(local.dispatchId)
  expect(await finishObservedIntent(ledger, observed, { kind: 'ambiguous', reason: 'stale' })).toBeNull()
  expect(await finishObservedIntent(ledger, local, { kind: 'withdrawn' })).toBeNull()
  expect((await ledger.readDispatches())[0].status).toBe('intent')
  await finishObservedIntent(ledger, replacement, { kind: 'ambiguous', reason: 'port failed' })
  expect(await finishObservedIntent(ledger, replacement, { kind: 'withdrawn' })).toBeNull()
  expect(await ledger.claimDispatch(effect, first.revision)).toBeNull()
  expect((await f.makeSupervisor().inspect()).ambiguous).toMatchObject([{ reason: 'port failed' }])
}, 15000)

it('keeps an entered port ambiguous on shutdown without a competing start or repeated delivery', async () => {
  const f = await createFixture()
  const controller = new AbortController()
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  f.world.deliverHook = async () => {
    entered.resolve()
    await release.promise
    throw new Error('Port result unknown')
  }
  const active = f.makeSupervisor({ signal: controller.signal }).dispatch(ROOT_ACTOR, spawnCommand())
  try {
    await entered.promise
    controller.abort()
    await f.makeSupervisor().execute()
    expect(f.calls('startTurn')).toEqual([])
  } finally {
    release.resolve()
    await active
  }
  const restarted = f.makeSupervisor()
  await restarted.execute()
  await restarted.execute()
  expect(f.calls('deliverMessage')).toHaveLength(1)
  expect((await restarted.inspect()).ambiguous).toMatchObject([{ reason: 'Port result unknown' }])
}, 15000)

it('replays a V1 custom host dispatch with equal input and turn ids and no separate-turn flag', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-teammates-legacy-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = await localWorkspace(root, { home: path.join(root, 'home') })
  onTestFinished(() => workspace.close())
  const { host } = createWorld()
  host.deliverMessage = async () => ({ inputId: 'input1', turnId: 'input1' })
  host.startTurn = vi.fn(async () => ({ turnId: 'input1' }))
  const open = () => createTeammatesSupervisor({
    storage: workspace.storage, root: path.join(root, 'ledger'), sessionId: SESSION, birth: BIRTH, config: CONFIG, host,
  })
  await open().dispatch(ROOT_ACTOR, spawnCommand())
  const replay = open()
  await replay.execute()
  const { dispatches } = await replay.inspect()
  expect(dispatches.find(d => d.effectType === 'start-turn').effect.pendingMessageIds).toEqual([])
  expect(host.startTurn).toHaveBeenCalledTimes(1)
}, 15000)

it.each([
  ['initial started', ['started'], true],
  ['second started', ['done', 'started'], true],
  ['first receipt pending', ['done', 'started'], true],
  ['first receipt pending with queued test', ['done', 'queued'], false],
  ['first receipt pending with scoped test', ['done', 'queued'], false],
  ['third started', ['done', 'done', 'started'], true],
  ['second queued', ['done', 'queued'], false],
  ['both queued', ['done', 'queued', 'queued'], false],
  ['both completed', ['done', 'done', 'done'], false],
  ['wrong third body', ['done', 'queued', 'queued'], true],
  ['missing origin', ['done', 'done'], true],
  ['wrong result body', ['done', 'done'], true],
  ['legacy queued', ['done', 'queued'], true],
])('checks child journal before opening a cold queue with %s', async (scenario, phases, blocked) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-team-cold-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const project = path.join(directory, 'project')
  await mkdir(project)
  const queuedTest = scenario.startsWith('first receipt pending with ')
  const requestedChecks = scenario === 'first receipt pending with queued test'
  if (queuedTest) await writeFile(path.join(project, 'queued.test.mjs'), "import test from 'node:test'\ntest('queued', () => {})")
  const workspace = await localWorkspace(project, { home: path.join(directory, 'home') })
  onTestFinished(() => workspace.close())
  const root = { sessionId: SESSION, birth: BIRTH }
  const config = teammatesConfig({ limits: { ...CONFIG.limits, maxSummaryChars: 1024 } })
  const ledgerRoot = path.join(directory, 'ledger')
  const ledger = createTeammatesLedger(workspace.storage, ledgerRoot, { ...root, config })
  let revision = 0
  async function apply(command, actor = { kind: 'host' }) {
    const result = await ledger.apply(actor, { ...command, expectedRevision: revision })
    expect(result.status).toBe('applied')
    revision = result.revision
    return result
  }
  const calls = [], offeredChecks = []
  const modelFactory = vi.fn(() => ({
    async generate({ inputId, tools }, emit) {
      calls.push(inputId)
      if (queuedTest) offeredChecks.push(tools?.find(t => t.name === 'run_workspace_check')?.description)
      emit('done ' + inputId)
      return { type: 'end' }
    },
  }))
  const actor = createTeammateActorHost({ workspace, root, config, modelFactory, reportFact: vi.fn() })
  const spawned = await apply(spawnCommand({ role: queuedTest ? 'test_engineer' : 'reviewer', brief: 'First task' }), ROOT_ACTOR)
  const launch = spawned.effects.find(e => e.type === 'launch-member')
  const { memberId, operationId } = launch
  const { sessionId } = await actor.ports.launchMember(launch)
  await actor.close()
  await apply({ type: 'member-launched', memberId, operationId, sessionId })
  const ids = [spawned.state.messages[0].id, 'second', 'third'].slice(0, phases.length)
  const bodies = ['First task', 'Second task', 'Third task']
  const log = await workspace.location(sessionId).writer(true)
  const record = neoTextFact => log.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })
  try {
    for (const [i, inputId] of ids.entries()) {
      if (i) await apply({ type: 'send', target: { kind: 'id', id: memberId }, body: bodies[i], messageId: inputId }, ROOT_ACTOR)
      const wrong = (scenario === 'wrong third body' && i === 2) || (scenario === 'wrong result body' && i === 1)
      await record({
        type: 'input/admitted', inputId, text: wrong ? 'Different task' : bodies[i],
        ...(requestedChecks && { approval: 'ask-all' }),
        ...(scenario === 'missing origin' && i === 1 ? {} : { origin: { kind: 'host', purpose: 'teammate' } }),
      })
      await apply({
        type: 'message-acked', memberId, messageId: inputId, inputId,
        ...(scenario === 'legacy queued' ? {} : { turnId: inputId, separateTurn: true }),
      })
      if (i === 0) {
        await record({ type: 'turn/start', inputId })
        if (phases.length > 1) await apply({ type: 'turn-started', memberId, turnId: inputId })
      }
    }
    for (const [i, inputId] of ids.entries()) {
      if (phases[i] === 'queued') break
      const start = i ? log.records().length : 2
      if (i) await record({ type: 'turn/start', inputId })
      if (phases[i] === 'done') await record({ type: 'turn/end', inputId, start, answer: 'answer ' + inputId })
    }
    if (phases.length > 1 && !scenario.startsWith('first receipt pending')) {
      const ended = await apply({ type: 'turn-completed', memberId, turnId: ids[0], summary: 'first done' })
      if (scenario === 'wrong result body') {
        const intent = await ledger.claimDispatch(ended.effects.find(e => e.type === 'start-turn' && e.memberId === memberId), revision)
        await ledger.finishDispatch(intent.dispatchId, { kind: 'result', receipt: { turnId: 'second' } })
      }
    }
  } finally {
    await log.close()
  }
  let resume
  const service = await createTeammatesService({
    workspace, root, config, ledgerRoot, modelFactory,
    ...(queuedTest && { confirmNativeWorkspaceCheck: () => false }),
    rootSink: {
      deferRecovery: run => { resume = run },
      deliverMessage: async effect => ({ inputId: effect.messageId, reportOnly: true }),
      startTurn: vi.fn(),
    },
  })
  try {
    await service.rootTurnStarted('busy')
    await resume()
    if (blocked) {
      expect(await service.waitAgent({ targets: ['alpha'], timeoutMs: 0 })).toMatchObject({
        timedOut: false, blocked: true, blockedAgents: [{ id: memberId, status: 'blocked' }],
      })
      expect(modelFactory).toHaveBeenCalledTimes(1)
      expect(calls).toEqual([])
      const { state } = await service.inspect()
      expect(state.receipts.map(r => r.turnId)).toEqual(ids.slice(0, scenario === 'third started' ? 2 : ids.length - 1 ? 1 : 0))
    } else {
      await vi.waitFor(async () => {
        const { state } = await service.inspect()
        expect(state.receipts.map(r => [r.turnId, r.status])).toEqual(ids.map(id => [id, 'completed']))
      }, { timeout: 5000 })
      expect(calls).toEqual(ids.filter((_, i) => phases[i] === 'queued'))
      if (queuedTest) expect(offeredChecks).toEqual([requestedChecks ? expect.stringContaining('queued.test.mjs') : undefined])
    }
  } finally {
    await service.close()
  }
}, 20000)
