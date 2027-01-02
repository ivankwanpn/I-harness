import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { createTeammatesService, createTeammatesTools, localWorkspace, withResource } from '@ih-neo/local-session'
import { createWorkspaceCheckRunner } from '@ih-neo/workspace-checks'
import { workspaceFileReader } from '@ih-neo/workspace-tools'
import { programReceipts } from '../src/ptc-receipts.mjs'
import { CONFIG, SESSION } from './teammates-fixture.mjs'

const binding = { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) }
const call = (name, args) => ({
  type: 'tools', calls: [{ id: name, name, argumentsJson: JSON.stringify(args) }],
})
const end = emit => { emit('Done'); return { type: 'end' } }

it('accepts a Chinese two-file goal from committed parallel PTC reads in the first admitted round', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'neo-goal-read-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dir = path.join(base, 'work')
  await mkdir(dir)
  const names = ['timeline.mjs', 'timeline.test.mjs']
  const read = await workspaceFileReader(dir)
  const versions = []
  for (const [index, name] of names.entries()) {
    await writeFile(path.join(dir, name), String(index).repeat(index ? 1403 : 1320))
    versions.push((await read({ path: name }, new AbortController().signal)).version)
  }
  const ws = await localWorkspace(dir, { home: path.join(base, 'home'),
    ptc: { mode: 'registry', execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000 } })
  onTestFinished(() => ws.close())
  const loc = ws.location(SESSION, { workspaceEdits: true })
  await withResource(await loc.writer(false), async log => {
    const birth = log.records()[0].digest
    const store = await ws.goalV3(SESSION, birth)
    const objective = '用 get_goal、list_agents 及唯讀檔案核對同一 Goal、不同回合、timeline.mjs 和 timeline.test.mjs 版本未變，' +
      '記錄可見的輪次與用量。對照完成後結案並回讀狀態。僅限此會話及工作區；不改檔、不啟動命令或子代理，不進行故障注入。'
    const dispatches = []
    let actor, held = true
    const host = {
      captureAnchor: ({ inputId }) => actor.session.input(inputId)?.origin?.kind === 'human' ? { anchor: {} } : null,
      captureControlAnchor: () => ({ anchor: {} }),
      async submit(dispatch) {
        dispatches.push(dispatch.inputId)
        await actor.submit(dispatch.inputId, dispatch.text)
      },
      turn: id => actor.session.input(id) ?? { status: 'absent' },
      pendingHuman: () => held, idle: () => true, cancel: () => {},
    }
    const batch = mode => {
      const calls = names.map((path, i) => ({
        path, ...(mode === 'inline' && { inline: true }), ...(mode === 'pinned' && { version: versions[i], offset: 0 }),
      }))
      return 'return (await Promise.all(' + JSON.stringify(calls) + '.map(p => tools.read_file(p)))).map(p => p.version)'
    }
    const establish = [
      'return await tools.create_goal(' + JSON.stringify({ objective, max_goal_rounds: 2 }) + ')',
      batch('plain'),
    ]
    const plans = []
    const model = { binding, async generate(request, emit) {
      if (request.inputId === 'baseline') return establish.length ? call('run_code', { code: establish.shift() }) : end(emit)
      const code = plans[dispatches.indexOf(request.inputId)]?.shift()
      return code && (await store.read()).status === 'active' ? call('run_code', { code }) : end(emit)
    } }
    const coordinator = await ws.goalV3Coordinator(SESSION, birth, { host })
    actor = await loc.execute(log, model, { goalV3Coordinator: coordinator, requestApproval: async () => 'allow' })
    try {
      // Capture the baseline in a real human turn, then admit round one
      // under a new revision, as on a user-initiated continuation.
      await actor.session.submit('baseline', objective, {
        origin: { kind: 'human' }, approval: 'ask-all', allowLiveTools: true,
      })
      expect((await actor.session.settled('baseline')).status).toBe('completed')
      const created = await store.read()
      expect(created).toMatchObject({ status: 'active', roundsStarted: 0, ref: { revision: 1 } })
      const goalId = created.ref.id
      const complete = 'return await tools.update_goal(' +
        JSON.stringify({ goal_id: goalId, revision: 2, action: 'complete' }) + ')'
      plans.push([batch('plain'), complete, batch('inline'), complete], [batch('pinned'), complete])
      await store.apply({ type: 'resume', commandId: 'resume', actor: 'user', expected: created.ref })
      held = false
      expect(await coordinator.armFromControl({
        sessionId: SESSION, action: 'resume', commandId: 'resume', goalId, revision: 2,
      })).toBe(true)
      await coordinator.wake()
      for (let round = 0; round < dispatches.length && round < 2; round++) {
        expect((await actor.session.settled(dispatches[round])).status).toBe('completed')
        await coordinator.wake()
      }
      const history = openTextEventHistory(log)
      const baseline = [], reads = [], attempts = []
      for (const { fact } of history.page().events) {
        if (fact.type !== 'tool/result') continue
        const original = history.entryAt(fact.request).record.fact.calls.find(c => c.id === fact.callId)
        for (const { call, result } of programReceipts(original, fact) ?? []) {
          if (call.name === 'update_goal') attempts.push(fact.content.includes('no confirmed read receipt') ? 'missing-read' :
            result.errorCode ?? 'completed')
          if (call.name !== 'read_file') continue
          const page = JSON.parse(result.content)
          expect(names).toContain(page.path)
          expect(page.version).toBe(versions[names.indexOf(page.path)])
          expect(Buffer.byteLength(page.content)).toBe(page.totalBytes)
          if (fact.inputId === 'baseline') baseline.push(page.path)
          else reads.push(page.path)
        }
      }
      const goal = await store.read()
      if (process.env.IH_AUDIT_GATEWAY) console.info('Goal local PTC', JSON.stringify({
        dispatches: dispatches.length, baseline, reads, attempts, status: goal.status, roundsClosed: goal.roundsClosed,
      }))
      expect(attempts).toEqual(['completed'])
      expect(baseline.toSorted()).toEqual(names.toSorted())
      expect(reads.toSorted()).toEqual(names.toSorted())
      expect(dispatches).toHaveLength(1)
      expect(goal).toMatchObject({ status: 'complete', maxGoalRounds: 2, roundsStarted: 1, roundsClosed: 1 })
      const proof = goal.completion.evidence.map(item => JSON.parse(item))
      expect(proof.map(item => item.version).toSorted()).toEqual(versions.toSorted())
      const input = ref => history.entryAt(Number(ref.anchor.split('.')[0])).record.fact.inputId
      for (const item of proof) {
        expect(input(item.baseline)).toBe('baseline')
        expect(input(item.read)).toBe(dispatches[0])
      }
    } finally {
      await coordinator.close()
      await actor.close()
    }
  })
}, 30000)

it('uses two original child turns after the lead closes, including one delivered offline, with no redispatch', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'neo-goal-teammate-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dir = path.join(base, 'work')
  const marker = path.join(base, 'count.txt')
  await mkdir(dir)
  await writeFile(path.join(dir, 'invoice.txt'), 'old')
  await writeFile(path.join(dir, 'check.mjs'), [
    "import { appendFileSync, readFileSync } from 'node:fs'",
    "appendFileSync(process.argv[2], 'started\\n')",
    "if (readFileSync('invoice.txt', 'utf8') !== 'fixed') process.exit(1)",
    "appendFileSync(process.argv[2], 'checked\\n')",
  ].join('\n'))
  const ws = await localWorkspace(dir, { home: path.join(base, 'home') })
  onTestFinished(() => ws.close())
  const loc = ws.location(SESSION, { workspaceEdits: true })
  const birth = await withResource(await loc.writer(false), log => log.records()[0].digest)
  const store = await ws.goalV3(SESSION, birth)
  const control = { sessionId: SESSION, birth, activation: () => 'disarmed',
    canArm: () => true, arm: async () => true, wake: async () => {} }
  const counts = { lead: 0, child: 0, assignments: 0, accepted: 0, commandApproval: 0, deliveries: 0 }
  const release = Promise.withResolvers()
  const bothDelivered = Promise.withResolvers()
  const runner = createWorkspaceCheckRunner({
    workspace: dir, checks: [{ id: 'invoice', title: 'Check invoice', argv: ['node', 'check.mjs', marker] }],
    approve: () => { counts.commandApproval++; return true },
  })
  const service = await createTeammatesService({
    workspace: ws, root: { sessionId: SESSION, birth },
    config: { ...CONFIG, limits: { ...CONFIG.limits, maxSummaryChars: 1024 } },
    ledgerRoot: path.join(base, 'ledger'),
    workspaceChecks: { runner, roles: ['test_engineer'] },
    approveTool: async () => 'allow',
    rootSink: {
      async deliverMessage(effect) {
        if (++counts.deliveries === 2) bothDelivered.resolve()
        return { inputId: effect.messageId }
      },
      async startTurn(effect) { return { turnId: effect.wakeId } },
    },
    modelFactory: ({ role }) => {
      counts.accepted++
      let step = 0
      return {
        binding,
        async generate(request, emit) {
          counts.child++
          if (role === 'test_engineer') await release.promise
          if (++step === 1) return call('read_file', { path: 'invoice.txt' })
          if (step === 2) return role === 'implementer'
            ? call('edit_workspace_file', { path: 'invoice.txt', version: JSON.parse(request.messages.at(-1).content).version,
                oldText: 'old', newText: 'fixed' })
            : call('run_workspace_check', { checkId: 'invoice' })
          return end(emit)
        },
      }
    },
  })
  onTestFinished(async () => { release.resolve(); await service.close() })
  const team = createTeammatesTools(service)
  const lead = async (id, text, generate) => withResource(await loc.writer(true), async log => {
    let step = 0
    const client = { binding, async generate(request, emit) {
      counts.lead++
      return generate(++step, request, emit)
    } }
    await withResource(await loc.execute(log, client, {
      goalV3Coordinator: control, operatorTools: () => team, requestApproval: async () => 'allow',
    }), async actor => {
      await actor.session.submit(id, text, { origin: { kind: 'human' }, approval: 'ask-all', allowLiveTools: true })
      expect((await actor.session.settled(id)).status).toBe('completed')
    })
    return openTextEventHistory(log)
  })
  const objective = 'Fix invoice.txt and run run_workspace_check with checkId=invoice'
  const first = await lead('start', objective, (step, _request, emit) => {
    if (step === 1) return call('create_goal', { objective: 'Finish validation.' })
    if (step === 3) return call('wait_agent', { targets: ['author'], timeoutMs: 8000 })
    if (step === 2 || step === 4) {
      counts.assignments++
      const author = step === 2
      return call('subagent', { role: author ? 'implementer' : 'test_engineer',
        name: author ? 'author' : 'tester', description: 'invoice', prompt: 'Process invoice.txt.' })
    }
    return end(emit)
  })
  expect(first.inputs).toHaveLength(1)
  const accepted = first.page().events.filter(({ fact }) =>
    fact.type === 'tool/result' && fact.callId === 'subagent' && JSON.parse(fact.content).accepted)
  expect(accepted).toHaveLength(2)
  expect(await readFile(path.join(dir, 'invoice.txt'), 'utf8')).toBe('fixed')
  expect(counts.deliveries).toBe(1)
  release.resolve()
  const { agents } = await service.waitAgent({ targets: ['tester'], timeoutMs: 8000 })
  expect(agents[0].lastReceipt?.status).toBe('completed')
  await bothDelivered.promise
  const { state } = await service.inspect()
  expect(state.receipts).toHaveLength(2)
  expect(await readFile(marker, 'utf8')).toBe('started\nchecked\n')
  for (const command of [{ type: 'pause' }, { type: 'edit', maxGoalRounds: 10, budgetTokens: 250 }, { type: 'resume' }]) {
    await store.apply({ ...command, commandId: command.type, actor: 'user', expected: (await store.read()).ref })
  }
  const ref = (await store.read()).ref
  expect(ref.revision).toBe(4)
  const prior = { ...counts }
  const after = await lead('finish', 'Verify the receipts and finish.', (step, _request, emit) =>
    step === 1 ? call('update_goal', { goal_id: ref.id, revision: ref.revision, action: 'complete' }) : end(emit))
  const results = after.page().events.filter(event => event.fact.type === 'tool/result')
  expect(results.at(-1).fact.errorCode, results.at(-1).fact.content).toBeUndefined()
  const goal = await store.read()
  expect(goal).toMatchObject({ status: 'complete', roundsStarted: 0, completion: { actor: 'model' } })
  for (const { memberId, turnId } of state.receipts) {
    const activity = await ws.passiveTeammateActivity(SESSION, birth, memberId, undefined, turnId)
    expect(activity.integration).toEqual({ turnId, goalId: ref.id, revision: 5 })
    if (memberId === agents[0].id) expect(activity.verification.checks).toMatchObject([{ id: 'invoice', status: 'passed' }])
  }
  expect(counts).toEqual({ ...prior, lead: prior.lead + 2 })
  expect(counts).toEqual({ lead: 7, child: 6, assignments: 2, accepted: 2, commandApproval: 1, deliveries: 2 })
  const markers = (await readFile(marker, 'utf8')).trimEnd().split('\n')
  expect(markers).toEqual(['started', 'checked'])
  if (process.env.IH_AUDIT_GATEWAY) console.info('R12 local fixtures', JSON.stringify({
    ...counts, acceptedAssignments: accepted.length, childTurns: state.receipts.length,
    processStarts: markers.filter(value => value === 'started').length,
    checks: markers.filter(value => value === 'checked').length,
    goalRounds: goal.roundsStarted, redispatch: counts.assignments - prior.assignments,
  }))
}, 30000)

it('recovers a real timed-out PTC send after a cold open, without retrying or rewriting the abandoned receipt', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'neo-goal-lost-reply-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dir = path.join(base, 'work'), home = path.join(base, 'home')
  await mkdir(dir)
  await writeFile(path.join(dir, 'report.txt'), 'Reviewed')
  const objective = 'Read report.txt'
  const sent = [], reads = []
  let birth, memberId, ref, original
  const lead = async (workspace, inputId, tools, plan) => {
    const loc = workspace.location(SESSION, { workspaceEdits: true })
    const control = { sessionId: SESSION, birth, activation: () => 'disarmed',
      canArm: () => true, arm: async () => true, wake: async () => {} }
    const model = { binding, async generate(_request, emit) { return plan.shift() ?? end(emit) } }
    return withResource(await loc.writer(true), async log => {
      await withResource(await loc.execute(log, model, {
        goalV3Coordinator: control, operatorTools: () => tools, requestApproval: async () => 'allow',
      }), async actor => {
        if (inputId === 'finish') {
          // Only after checking the child receipt, acknowledge the held claim
          // as interrupted on the cold writer. This does not confirm the send.
          expect(actor.session.unconfirmedTurn).toBe('assign')
          const interrupted = await actor.session.acknowledgeInterruption('assign', original.start, { deferQueue: true })
          expect(interrupted).toMatchObject({ inputId: 'assign', start: original.start, status: 'interrupted' })
        }
        await actor.session.submit(inputId, objective, { origin: { kind: 'human' }, approval: 'ask-all', allowLiveTools: true })
        if (inputId === 'assign') {
          await expect(actor.session.settled(inputId)).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN', inputId })
          expect(actor.session.unconfirmedTurn).toBe(inputId)
          return
        }
        expect((await actor.session.settled(inputId)).status).toBe('completed')
      })
      return openTextEventHistory(log)
    })
  }
  const results = history => history.page().events.filter(({ fact }) => fact.type === 'tool/result').map(e => e.fact)
  const ptc = { mode: 'registry', execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000 }
  await withResource(await localWorkspace(dir, { home, ptc }), async ws => {
    const loc = ws.location(SESSION, { workspaceEdits: true })
    birth = await withResource(await loc.writer(false), log => log.records()[0].digest)
    const release = Promise.withResolvers()
    const service = await createTeammatesService({
      workspace: ws, root: { sessionId: SESSION, birth }, config: CONFIG, ledgerRoot: path.join(base, 'ledger'),
      approveTool: async () => 'allow',
      rootSink: {
        async deliverMessage(effect) { return { inputId: effect.messageId } },
        async startTurn(effect) { return { turnId: effect.wakeId } },
      },
      modelFactory: () => ({ binding, async generate(request, emit) {
        if (request.inputId.startsWith('teammate-message-') && !reads.includes(request.inputId)) {
          reads.push(request.inputId)
          return request.tools?.some(t => t.name === 'run_code')
            ? call('run_code', { code: 'return await tools.read_file({path:"report.txt"})' })
            : call('read_file', { path: 'report.txt' })
        }
        return end(emit)
      } }),
    })
    try {
      const { member } = await service.spawn({ role: 'reviewer', name: 'reader', description: 'Review',
        prompt: 'Stand by.', operationId: 'spawn-reader' })
      memberId = member.id
      const wait = () => service.waitAgent({ targets: ['reader'], timeoutMs: 8000 })
      expect((await wait()).agents[0].lastReceipt.status).toBe('completed')
      // Let the actual tool dispatch and derive the id. Only hold its response
      // to the broker past the PTC deadline; never inject a success into replay.
      const tools = createTeammatesTools(service).map(tool => tool.definition.name !== 'send_message' ? tool : {
        ...tool, async execute(args, ctx) {
          const result = await tool.execute(args, ctx)
          sent.push(JSON.parse(result.content).messageId)
          await release.promise
          return result
        },
      })
      const first = await lead(ws, 'assign', tools, [
        call('run_code', { code: 'return await tools.create_goal({objective:"Read report.txt"})' }),
        call('run_code', { timeoutMs: 2000, code: 'await tools.list_agents({});' +
          'return await tools.send_message({target:"reader",message:"Read report.txt"})' }),
      ])
      release.resolve()
      expect(sent).toHaveLength(1)
      original = results(first).at(-1)
      expect(first.inputs).toMatchObject([{ inputId: 'assign', status: 'started', start: original.start, approval: 'ask-all' }])
      expect(original).toMatchObject({ inputId: 'assign', errorCode: expect.stringMatching(/_OUTCOME_UNKNOWN$/) })
      const program = JSON.parse(original.content)
      expect(program).toMatchObject({ status: 'cancelled', reason: 'timeout' })
      expect(program.calls[1]).toMatchObject({ tool: 'send_message', status: 'abandoned', started: true, outcomeUnknown: true })
      expect(program.calls[1]).toMatchObject({ dispatched: true, handlerInvoked: true, outcome: { kind: 'abandoned' } })
      expect((await wait()).agents[0].lastReceipt).toMatchObject({ status: 'completed', turnId: sent[0] })
      const active = await (await ws.goalV3(SESSION, birth)).read()
      expect(active.status).toBe('active')
      ref = active.ref
    } finally {
      release.resolve()
      await service.close()
    }
  })
  await withResource(await localWorkspace(dir, { home }), async cold => {
    const after = await lead(cold, 'finish', [], [call('update_goal', { goal_id: ref.id, revision: ref.revision, action: 'complete' })])
    const facts = results(after)
    expect(facts.map(fact => fact.callId)).toEqual(['run_code', 'run_code', 'update_goal'])
    expect(facts[1]).toEqual(original)
    expect(facts.at(-1).errorCode, facts.at(-1).content).toBeUndefined()
    const goal = await (await cold.goalV3(SESSION, birth)).read()
    expect(goal.status).toBe('complete')
    expect(goal.completion.evidence.map(e => JSON.parse(e))).toMatchObject([
      { kind: 'file', memberId, turnId: sent[0], assignment: expect.any(String) },
    ])
    expect(reads).toEqual(sent)
    expect(sent).toHaveLength(1)
  })
}, 30000)

it('requires the outer program to commit before using its write as completion evidence', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'neo-goal-ptc-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dir = path.join(base, 'work')
  await mkdir(dir)
  const ws = await localWorkspace(dir, { home: path.join(base, 'home'),
    ptc: { mode: 'registry', execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000 } })
  onTestFinished(() => ws.close())
  const loc = ws.location(SESSION, { workspaceEdits: true })
  const birth = await withResource(await loc.writer(false), log => log.records()[0].digest)
  const store = await ws.goalV3(SESSION, birth)
  const objective = 'Deliver report.md'
  await store.apply({ actor: 'user', type: 'create', commandId: 'A', expected: null, objective })
  const complete = 'return await tools.update_goal({goal_id:"A",revision:1,action:"complete"})'
  const programs = [
    'await tools.create_workspace_file({path:"report.md",content:"Verified content"});' + complete,
    'return await tools.read_file({path:"report.md"})',
    complete,
  ]
  const statuses = []
  let requests = 0, writes = 0
  const model = { binding, async generate(_request, emit) {
    statuses.push((await store.read()).status)
    const code = programs[requests++]
    return code ? call('run_code', { code }) : end(emit)
  } }
  const control = { sessionId: SESSION, birth, activation: () => 'disarmed',
    canArm: () => true, arm: async () => true, wake: async () => {} }
  await withResource(await loc.writer(true), async log => {
    await withResource(await loc.execute(log, model, {
      goalV3Coordinator: control, operatorTools: () => ws.workspaceChatTools(),
      requestApproval: async tool => { if (tool.name === 'create_workspace_file') writes++; return 'allow' },
    }), async actor => {
      await actor.session.submit('report', objective, { origin: { kind: 'human' }, approval: 'ask-all', allowLiveTools: true })
      expect((await actor.session.settled('report')).status).toBe('completed')
    })
    const outer = openTextEventHistory(log).page().events.filter(({ fact }) => fact.type === 'tool/result')
    expect(outer).toHaveLength(3)
    expect(outer[0].fact.content).toContain('GOAL_TOOL_VERIFICATION_REQUIRED')
    expect(outer[2].fact.errorCode, outer[2].fact.content).toBeUndefined()
  })
  expect(requests).toBe(4)
  expect(writes).toBe(1)
  expect(statuses).toEqual(['active', 'active', 'active', 'complete'])
  expect(await readFile(path.join(dir, 'report.md'), 'utf8')).toBe('Verified content')
  expect(JSON.parse((await store.read()).completion.evidence[0])).toMatchObject({ kind: 'file', index: 1 })
  if (process.env.IH_AUDIT_GATEWAY) console.info('R12 local PTC', JSON.stringify({ requests, writes, statuses }))
}, 30000)
