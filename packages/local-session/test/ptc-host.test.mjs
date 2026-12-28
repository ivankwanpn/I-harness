import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  PTC_RUN_JOURNAL_KIND,
  canonicalPtcRunRecord,
  createPtcRunJournal,
  localWorkspace,
  ptcMode,
  readRecordedPtcRun,
  withResource,
} from '@ih-neo/local-session'
import { workspaceReadTool } from '@ih-neo/workspace-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  createBoundedPtcScheduler,
  createPtcRunCodeTool,
  loadPtcQuickJsRuntime,
  normalizePtcConfig,
} from '../src/ptc-host.mjs'
import { featureJournal } from '../src/feature-journal.mjs'

const binding = { version: 1, model: 'fixture-model', profile: null, fingerprint: 'f'.repeat(64) }
const READ_DEFINITION = {
  name: 'fixture_read',
  description: 'Read a fixture value by identifier.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['id'],
    properties: { id: { type: 'string', description: 'Fixture identifier.' } },
  },
}
const WRITE_DEFINITION = {
  name: 'fixture_write',
  description: 'Write a fixture value (never exposed to the PTC guest).',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['id'],
    properties: { id: { type: 'string' } },
  },
}
const call = (id, name, args) => ({ id, name, argumentsJson: JSON.stringify(args) })
const gate = () => ({ started: Promise.withResolvers(), release: Promise.withResolvers() })
const tick = () => new Promise((resolve) => setImmediate(resolve))

function gateFor(gates, id) {
  if (!gates.has(id)) gates.set(id, gate())
  return gates.get(id)
}

async function filesUnder(directory) {
  const files = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...(await filesUnder(full)))
    else files.push(full)
  }
  return files
}

function fixturePackage({ read, gates = new Map() } = {}) {
  const readCalls = []
  let writeCalls = 0
  const pkg = {
    id: 'ptc-fixture',
    tools: [
      { definition: READ_DEFINITION, effect: 'read', concurrencySafe: true },
      { definition: WRITE_DEFINITION, effect: 'write' },
    ],
    mount: () => ({
      async execute(name, args, ctx) {
        if (name === 'fixture_read') {
          readCalls.push(args)
          if (read) return await read(args, ctx)
          const held = gates.get(args.id)
          if (held) {
            held.started.resolve()
            await held.release.promise
          }
          return { content: `result:${args.id}` }
        }
        writeCalls++
        return { content: 'must not be reachable from the PTC guest' }
      },
    }),
  }
  return { pkg, readCalls, get writeCalls() { return writeCalls } }
}

async function setup(prefix) {
  const root = await mkdtemp(path.join(tmpdir(), `neo-ptc-${prefix}-`))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const folder = path.join(root, 'workspace')
  await mkdir(folder)
  return { root, folder, home: path.join(root, 'home') }
}

async function withActive(ws, id, model, options, body, existing = false) {
  const loc = ws.location(id)
  return await withResource(await loc.writer(existing), async (log) =>
    await withResource(await loc.execute(log, model, options), async (run) => await body(run, log)),
  )
}

function singleCallModel(requests, args, callId = 'ptc-call-1') {
  let step = 0
  return {
    binding,
    async generate(request, emit) {
      requests.push(request)
      if (step++ === 0) return { type: 'tools', calls: [call(callId, 'run_code', args)] }
      emit('Done.')
      return { type: 'end' }
    },
  }
}

function followupModel(requests) {
  return {
    binding,
    async generate(request, emit) {
      requests.push(request)
      emit('Follow-up complete.')
      return { type: 'end' }
    },
  }
}

const toolFacts = (run) => run.session.eventsAfter(0).map((record) => record.fact)
const toolMessages = (request) => request.messages.filter((message) => message.role === 'tool')

it('mounts run_code only with explicit opt-in and returns real request frames without it', async () => {
  const { folder, home } = await setup('off')
  const fixture = fixturePackage()
  const ws = await localWorkspace(folder, { home, toolPackages: [fixture.pkg] })
  onTestFinished(() => ws.close())
  const requests = []
  const model = followupModel(requests)
  await withActive(ws, 'off-turn', model, {}, async (run) => {
    await run.submit('off-input', 'What tools are available?', model, true)
    expect((await run.session.settled('off-input')).status).toBe('completed')
    expect(toolFacts(run).filter((fact) => fact.type === 'tool/request' || fact.type === 'tool/result')).toEqual([])
  })
  const offered = requests[0].tools.map((tool) => tool.name)
  expect(offered).not.toContain('run_code')
  expect(offered).toEqual(expect.arrayContaining(['fixture_read', 'get_tool_details']))
})

it('exposes allowlisted get_tool_details and safe reads to the guest with real Promise.all overlap', async () => {
  const { folder, home } = await setup('run')
  const gates = new Map()
  const fixture = fixturePackage({ gates })
  const ws = await localWorkspace(folder, {
    home,
    toolPackages: [fixture.pkg],
    ptc: { tools: ['get_tool_details', 'fixture_read'], execution: { timeoutMs: 5000 }, maxTimeoutMs: 5000 },
  })
  onTestFinished(() => ws.close())
  const code = [
    "const details = await tools.get_tool_details({ name: 'read_session_goal' })",
    "const ids = ['slow-a', 'slow-b']",
    'const results = await Promise.all(ids.map((id) => tools.fixture_read({ id })))',
    'let total = 0',
    'for (let i = 0; i < 4; i++) { if (i % 2 === 0) total += i }',
    "const chosen = results[0] === 'result:slow-a' ? 'a' : 'none'",
    'return { total, chosen, results, detailsName: details.name, detailsEffect: details.effect }',
  ].join('\n')
  const requests = []
  const model = singleCallModel(requests, { code, description: 'inspect and read two fixtures' })
  let result
  await withActive(ws, 'run-turn', model, {}, async (run) => {
    await run.submit('run-input', 'Run the read-only program.', model, true)
    const started = await Promise.race([
      Promise.all([gateFor(gates, 'slow-a').started.promise, gateFor(gates, 'slow-b').started.promise]),
      new Promise((_, reject) => setTimeout(() => reject(new Error('safe calls did not overlap')), 5000)),
    ])
    expect(started).toHaveLength(2)
    expect(fixture.readCalls.map((args) => args.id).sort()).toEqual(['slow-a', 'slow-b'])
    gateFor(gates, 'slow-a').release.resolve()
    gateFor(gates, 'slow-b').release.resolve()
    expect((await run.session.settled('run-input')).status).toBe('completed')
    const facts = toolFacts(run)
    const requestFact = facts.find((fact) => fact.type === 'tool/request')
    const resultFact = facts.find((fact) => fact.type === 'tool/result')
    expect(JSON.parse(requestFact.calls[0].argumentsJson)).toEqual({
      code,
      description: 'inspect and read two fixtures',
    })
    expect(resultFact.callId).toBe('ptc-call-1')
    expect(resultFact.errorCode).toBeUndefined()
    result = readRecordedPtcRun(resultFact.content)
    // Durable nested receipts/results live in the outer result, never as fake top-level calls.
    expect(facts.filter((fact) => fact.type === 'tool/request')).toHaveLength(1)
    expect(facts.filter((fact) => fact.type === 'tool/result')).toHaveLength(1)
    expect(result).toMatchObject({
      type: 'ptc/run',
      version: 1,
      description: 'inspect and read two fixtures',
      status: 'completed',
      partial: false,
      scriptDigest: 'sha256:' + createHash('sha256').update(code, 'utf8').digest('hex'),
      scriptBytes: Buffer.byteLength(code, 'utf8'),
      value: {
        total: 2,
        chosen: 'a',
        results: ['result:slow-a', 'result:slow-b'],
        detailsName: 'read_session_goal',
        detailsEffect: 'read',
      },
    })
    expect(result.calls.map((entry) => [entry.tool, entry.status, entry.dispatched])).toEqual([
      ['get_tool_details', 'settled', true],
      ['fixture_read', 'settled', true],
      ['fixture_read', 'settled', true],
    ])
    expect(result.calls[0].outcome.value).toMatchObject({
      name: 'read_session_goal',
      effect: 'read',
      availability: 'deferred',
    })
    expect(result.calls.map((entry) => entry.args)).toEqual([
      { name: 'read_session_goal' },
      { id: 'slow-a' },
      { id: 'slow-b' },
    ])
    for (const entry of result.calls) expect(entry).toMatchObject({ effect: 'read', concurrencySafe: true, ignoredSettlement: false })
    expect(result.calls.every((entry) => entry.outcome.kind === 'success')).toBe(true)
  })
  const firstOffer = requests[0].tools.map((tool) => tool.name)
  expect(firstOffer).toContain('run_code')
  expect(requests[0].tools.find((tool) => tool.name === 'run_code').description).toContain('get_tool_details, fixture_read')
  // The second model request contains exactly one tool message: the outer run_code result.
  const messages = toolMessages(requests[1])
  expect(messages).toHaveLength(1)
  expect(messages[0]).toMatchObject({ callId: 'ptc-call-1', role: 'tool' })
  expect(readRecordedPtcRun(messages[0].content)).toEqual(result)
}, 20000)

it.each([
  ['registry', { mode: 'registry' }],
  ['fixed allowlist', { tools: ['fixture_read'] }],
])('presents %s dispatches as they start without awaiting the observer or exposing nested data', async (_mode, config) => {
  const { folder, home } = await setup('dispatch')
  const notices = [], atStart = [], requests = []
  const both = Promise.withResolvers(), pending = Promise.withResolvers()
  const fixture = fixturePackage({ async read({ id }) {
    atStart.push(notices.length)
    if (atStart.length === 2) both.resolve()
    await both.promise
    return { content: 'private result ' + id }
  } })
  const ws = await localWorkspace(folder, {
    home, toolPackages: [fixture.pkg],
    ptc: { ...config, execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000 },
  })
  onTestFinished(() => ws.close())
  const programs = [
    'await Promise.all(["a","b"].map(id => tools.fixture_read({id}))); return "ok"',
    'await tools.fixture_read({id:"c"}); return "ok"',
  ]
  const model = {
    binding,
    async generate(request, emit) {
      const code = programs[requests.length]
      requests.push(request)
      if (code) return { type: 'tools', calls: [call('outer-' + requests.length, 'run_code', { code, description: 'private' })] }
      emit('Done.')
      return { type: 'end' }
    },
  }
  function onPresentation(notice) {
    if (notice.type !== 'ptc/dispatch') return
    notices.push(notice)
    if (notices.length === 1) throw Error('sync observer failure')
    if (notices.length === 2) return Promise.reject(Error('async observer failure'))
    return pending.promise
  }
  await withActive(ws, 'dispatch-turn', model, { onPresentation }, async run => {
    await run.submit('input', 'Read three fixtures.', model, true)
    expect((await run.session.settled('input')).status).toBe('completed')
    pending.resolve()
    const results = toolFacts(run).filter(f => f.type === 'tool/result')
    expect(results.map(f => readRecordedPtcRun(f.content).calls.map(c => c.started))).toEqual([[true, true], [true]])
    expect(fixture.readCalls.map(a => a.id).sort()).toEqual(['a', 'b', 'c'])
    expect(atStart[0]).toBeGreaterThan(0)
    expect(atStart.slice(1)).toEqual([2, 3])
    expect(notices).toEqual(results.flatMap(({ inputId, start, request, callId }, i) =>
      (i === 0 ? [1, 2] : [1]).map(index =>
        ({ type: 'ptc/dispatch', inputId, start, request, callId, tool: 'fixture_read', index }))))
    expect(JSON.stringify(requests)).not.toContain('ptc/dispatch')
  })
}, 30000)

it('traverses normal core approval policy per nested call and never invokes a denied handler', async () => {
  const { folder, home } = await setup('deny')
  const fixture = fixturePackage()
  const ws = await localWorkspace(folder, {
    home,
    toolPackages: [fixture.pkg],
    ptc: { tools: ['fixture_read'], execution: { timeoutMs: 5000 }, maxTimeoutMs: 5000 },
  })
  onTestFinished(() => ws.close())
  const code = [
    'const results = []',
    "try { results.push(await tools.fixture_read({ id: 'allowed' })) } catch (error) { results.push('ERR:' + error.code) }",
    "try { results.push(await tools.fixture_read({ id: 'denied' })) } catch (error) { results.push('ERR:' + error.code) }",
    'return { results }',
  ].join('\n')
  const approvals = []
  const requests = []
  const model = singleCallModel(requests, { code })
  const requestApproval = async (nestedCall, ctx, effect) => {
    approvals.push({
      name: nestedCall.name,
      id: nestedCall.id,
      args: JSON.parse(nestedCall.argumentsJson),
      contextCallId: ctx.callId,
      contextRequest: ctx.request,
      effect,
    })
    if (nestedCall.name === 'fixture_read' && JSON.parse(nestedCall.argumentsJson).id === 'denied') return 'deny'
    return 'allow'
  }
  const dispatches = []
  await withActive(ws, 'deny-turn', model, { requestApproval, onPresentation(notice) {
    if (notice.type === 'ptc/dispatch') dispatches.push(notice)
  } }, async (run) => {
    await run.submit('deny-input', 'Try one approved and one denied read.', model, true, undefined, undefined, 'ask-all')
    expect((await run.session.settled('deny-input')).status).toBe('completed')
    const facts = toolFacts(run)
    const resultFact = facts.find((fact) => fact.type === 'tool/result')
    const record = readRecordedPtcRun(resultFact.content)
    expect(resultFact.errorCode).toBeUndefined()
    expect(record.status).toBe('completed')
    expect(record.value).toEqual({ results: ['result:allowed', 'ERR:denied'] })
    expect(record.calls.map((entry) => [entry.tool, entry.status, entry.outcome.kind])).toEqual([
      ['fixture_read', 'settled', 'success'],
      ['fixture_read', 'settled', 'denied'],
    ])
    expect(record.calls[1].outcome).toEqual({ kind: 'denied' })
    // Only the approved target handler ran; the denied nested call never reached it.
    expect(fixture.readCalls.map((args) => args.id)).toEqual(['allowed'])
    expect(dispatches).toEqual([{
      type: 'ptc/dispatch', inputId: 'deny-input', start: resultFact.start, request: resultFact.request,
      callId: 'ptc-call-1', tool: 'fixture_read', index: 1,
    }])
    // Nested calls are never persisted as top-level model tool calls or approvals.
    expect(facts.filter((fact) => fact.type === 'tool/request')).toHaveLength(1)
    expect(facts.filter((fact) => fact.type === 'tool/approval')).toHaveLength(1)
    expect(facts.filter((fact) => fact.type === 'tool/result')).toHaveLength(1)
  })
  expect(approvals.map((entry) => [entry.name, entry.effect])).toEqual([
    ['run_code', 'read'],
    ['fixture_read', 'read'],
    ['fixture_read', 'read'],
  ])
  expect(approvals[0].id).toBe('ptc-call-1')
  expect(approvals[1].args).toEqual({ id: 'allowed' })
  expect(approvals[1].id).toMatch(/^ptc:run-[^:]+:c1$/)
  expect(approvals[2]).toMatchObject({ args: { id: 'denied' } })
  expect(approvals[1].contextCallId).not.toBe(approvals[0].id)
  expect(approvals[2].contextCallId).not.toBe(approvals[1].contextCallId)
})

it('bounds an infinite guest loop with a structured timeout result and keeps the turn valid', async () => {
  const { folder, home } = await setup('loop')
  const fixture = fixturePackage()
  const ws = await localWorkspace(folder, {
    home,
    toolPackages: [fixture.pkg],
    ptc: { tools: ['fixture_read'], execution: { timeoutMs: 150 }, maxTimeoutMs: 500 },
  })
  onTestFinished(() => ws.close())
  const requests = []
  const model = singleCallModel(requests, { code: 'while (true) {}', timeoutMs: 150, description: 'infinite loop' })
  const started = Date.now()
  await withActive(ws, 'loop-turn', model, {}, async (run) => {
    await run.submit('loop-input', 'Run a bounded loop.', model, true)
    expect((await run.session.settled('loop-input')).status).toBe('completed')
    expect(Date.now() - started).toBeLessThan(4000)
    const facts = toolFacts(run)
    const resultFact = facts.find((fact) => fact.type === 'tool/result')
    expect(resultFact.errorCode).toBe('PTC_RUN_TIMEOUT')
    const record = readRecordedPtcRun(resultFact.content)
    expect(record).toMatchObject({
      status: 'cancelled',
      reason: 'timeout',
      partial: false,
      calls: [],
      scriptDigest: 'sha256:' + createHash('sha256').update('while (true) {}').digest('hex'),
    })
    expect(requests).toHaveLength(2)
    expect(toolMessages(requests[1]).at(-1).content).toBe(resultFact.content)
    const followRequests = []
    const follow = followupModel(followRequests)
    await run.submit('loop-followup', 'Still usable?', follow, true)
    expect((await run.session.settled('loop-followup')).status).toBe('completed')
    expect(followRequests).toHaveLength(1)
    expect(toolMessages(followRequests[0]).at(-1)).toMatchObject({ callId: 'ptc-call-1' })
  })
  // The invalid-over-budget timeout request is rejected by the host before any guest starts.
  const badRequests = []
  const rejectModel = singleCallModel(badRequests, { code: 'return 1', timeoutMs: 9999 })
  await withActive(ws, 'bad-timeout', rejectModel, {}, async (run) => {
    await run.submit('bad-timeout-input', 'Ask for too much time.', rejectModel, true)
    expect((await run.session.settled('bad-timeout-input')).status).toBe('completed')
    const results = toolFacts(run).filter((fact) => fact.type === 'tool/result')
    expect(results).toHaveLength(1)
    expect(results[0].errorCode).toBe('PTC_INVALID_REQUEST')
    expect(fixture.readCalls).toEqual([])
  })
})

it('pauses the guest wall deadline while a nested human approval is pending, then resumes to allow or deny', async () => {
  const { folder, home } = await setup('approval-wait')
  const fixture = fixturePackage()
  // Include worker and WASM startup in the budget. Each individual wait still
  // exceeds the entire program limit, even on a fast machine.
  const timeoutMs = 1000
  const waitMs = timeoutMs + 250
  const ws = await localWorkspace(folder, {
    home,
    toolPackages: [fixture.pkg],
    ptc: { tools: ['fixture_read'], execution: { timeoutMs }, maxTimeoutMs: timeoutMs },
  })
  onTestFinished(() => ws.close())
  const code = [
    'const results = []',
    "try { results.push(await tools.fixture_read({ id: 'delayed-allow' })) } catch (error) { results.push('ERR:' + error.code) }",
    "try { results.push(await tools.fixture_read({ id: 'delayed-deny' })) } catch (error) { results.push('ERR:' + error.code) }",
    'return { results }',
  ].join('\n')
  const approvals = []
  let nestedWaitMs = 0
  const requests = []
  const model = singleCallModel(requests, { code, timeoutMs, description: 'human approval exceeds runtime deadline' })
  const requestApproval = async (nestedCall, ctx) => {
    const id = JSON.parse(nestedCall.argumentsJson).id
    if (nestedCall.name === 'fixture_read') {
      nestedWaitMs += waitMs
      await new Promise((resolve) => setTimeout(resolve, waitMs))
    }
    approvals.push({ name: nestedCall.name, id, nestedCall: ctx.nestedCall === true })
    if (nestedCall.name === 'fixture_read') return id === 'delayed-deny' ? 'deny' : 'allow'
    return 'allow'
  }
  await withActive(ws, 'approval-wait-turn', model, { requestApproval }, async (run) => {
    const started = Date.now()
    await run.submit('approval-wait-input', 'Wait for both human decisions.', model, true, undefined, undefined, 'ask-all')
    expect((await run.session.settled('approval-wait-input')).status).toBe('completed')
    expect(Date.now() - started).toBeGreaterThanOrEqual(nestedWaitMs)
    const facts = toolFacts(run)
    const resultFact = facts.find((fact) => fact.type === 'tool/result')
    expect(resultFact.errorCode, JSON.stringify({
      approvals, nestedWaitMs, elapsed: Date.now() - started, result: resultFact.content,
    })).toBeUndefined()
    const record = readRecordedPtcRun(resultFact.content)
    expect(record).toMatchObject({
      status: 'completed',
      partial: false,
      value: { results: ['result:delayed-allow', 'ERR:denied'] },
    })
    expect(record.calls.map((entry) => [entry.tool, entry.status, entry.dispatched, entry.outcome.kind])).toEqual([
      ['fixture_read', 'settled', true, 'success'],
      ['fixture_read', 'settled', true, 'denied'],
    ])
  })
  // The denied nested call never reached the target tool handler.
  expect(fixture.readCalls.map((args) => args.id)).toEqual(['delayed-allow'])
  expect(approvals).toEqual([
    { name: 'run_code', id: undefined, nestedCall: false },
    { name: 'fixture_read', id: 'delayed-allow', nestedCall: true },
    { name: 'fixture_read', id: 'delayed-deny', nestedCall: true },
  ])
}, 20000)

it('abandons an in-flight nested call on wall timeout, records partial truth, and ignores the late result', async () => {
  const { folder, home } = await setup('late')
  const held = gate()
  const fixture = fixturePackage({ read: async (args) => {
    if (args.id === 'late') {
      held.started.resolve()
      await held.release.promise
    }
    return { content: `result:${args.id}` }
  } })
  const ws = await localWorkspace(folder, {
    home,
    toolPackages: [fixture.pkg],
    ptc: { tools: ['fixture_read'], execution: { timeoutMs: 500 }, maxTimeoutMs: 5000 },
  })
  onTestFinished(() => ws.close())
  const requests = []
  const code = "const value = await tools.fixture_read({ id: 'late' }); return { value }"
  const model = singleCallModel(requests, { code, timeoutMs: 500, description: 'wait for a slow read' })
  let resultContent
  let settledCount
  await withActive(ws, 'late-turn', model, {}, async (run) => {
    await run.submit('late-input', 'Wait for the slow read.', model, true)
    await held.started.promise
    expect((await run.session.settled('late-input')).status).toBe('completed')
    const factsBefore = toolFacts(run)
    const resultFact = factsBefore.find((fact) => fact.type === 'tool/result')
    expect(resultFact.errorCode).toBe('PTC_RUN_TIMEOUT')
    resultContent = resultFact.content
    const record = readRecordedPtcRun(resultContent)
    expect(record).toMatchObject({ status: 'cancelled', reason: 'timeout', partial: true })
    expect(record.calls).toHaveLength(1)
    expect(record.calls[0]).toMatchObject({
      tool: 'fixture_read',
      args: { id: 'late' },
      status: 'abandoned',
      dispatched: true,
      ignoredSettlement: false,
      outcome: { kind: 'abandoned', dispatched: true, reason: 'timeout' },
    })
    settledCount = run.session.eventsAfter(0).length
    // A late handler result after the host has already abandoned the call changes nothing durable.
    held.release.resolve()
    await tick()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(run.session.eventsAfter(0)).toHaveLength(settledCount)
    expect(readRecordedPtcRun(toolFacts(run).find((fact) => fact.type === 'tool/result').content)).toEqual(record)
    const followRequests = []
    const follow = followupModel(followRequests)
    await run.submit('late-followup', 'Continue.', follow, true)
    expect((await run.session.settled('late-followup')).status).toBe('completed')
    expect(toolMessages(followRequests[0]).at(-1).content).toBe(resultContent)
  })
  expect(fixture.readCalls).toHaveLength(1)
})

it('cancels a running guest, preserves truthful partial evidence, and keeps the session usable', async () => {
  const { folder, home } = await setup('cancel')
  const held = gate()
  const fixture = fixturePackage({ read: async (args) => {
    if (args.id === 'cancel-me') {
      held.started.resolve()
      await held.release.promise
    }
    return { content: `result:${args.id}` }
  } })
  const ws = await localWorkspace(folder, {
    home,
    toolPackages: [fixture.pkg],
    ptc: { tools: ['fixture_read'], execution: { timeoutMs: 5000 }, maxTimeoutMs: 5000 },
  })
  onTestFinished(() => ws.close())
  const code = "const value = await tools.fixture_read({ id: 'cancel-me' }); return { value }"
  const requests = []
  const model = singleCallModel(requests, { code })
  await withActive(ws, 'cancel-turn', model, {}, async (run) => {
    await run.submit('cancel-input', 'Wait until cancelled.', model, true)
    await held.started.promise
    const cancelState = await run.session.cancel('cancel-input')
    expect(['stopped', 'cancelled']).toContain(cancelState.status)
    const state = await run.session.settled('cancel-input')
    expect(['stopped', 'cancelled']).toContain(state.status)
    const facts = toolFacts(run)
    const resultFact = facts.find((fact) => fact.type === 'tool/result')
    expect(resultFact.errorCode).toBe('PTC_RUN_CANCELLED')
    const record = readRecordedPtcRun(resultFact.content)
    expect(record).toMatchObject({ status: 'cancelled', reason: 'cancelled', partial: true })
    expect(record.calls[0]).toMatchObject({
      tool: 'fixture_read',
      status: 'abandoned',
      outcome: { kind: 'abandoned', dispatched: true, reason: 'cancelled' },
    })
    const beforeLate = run.session.eventsAfter(0).length
    held.release.resolve()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(run.session.eventsAfter(0)).toHaveLength(beforeLate)
    const followRequests = []
    const follow = followupModel(followRequests)
    await run.submit('cancel-followup', 'Continue after cancel.', follow, true)
    expect((await run.session.settled('cancel-followup')).status).toBe('completed')
    expect(followRequests).toHaveLength(1)
  })
})

it('returns syntax, runtime, stack and memory failures as structured model results without crashing the session', async () => {
  const { folder, home } = await setup('errors')
  const fixture = fixturePackage()
  const ws = await localWorkspace(folder, {
    home,
    toolPackages: [fixture.pkg],
    ptc: { tools: ['fixture_read'], limits: { maxCalls: 2, maxOutputBytes: 4096 }, execution: { timeoutMs: 4000 }, maxTimeoutMs: 5000 },
  })
  onTestFinished(() => ws.close())
  const cases = [
    ['syntax', 'return (', 'compile-error'],
    ['throw', "throw new Error('boom')", 'guest-error'],
    ['stack', 'const again = () => again(); again()', 'guest-error'],
    // A single allocation exceeds the configured 8 MiB limit.
    ['memory', 'return new Uint8Array(16 * 1024 * 1024).length', 'memory-limit'],
  ]
  for (const [name, code, expectedCode] of cases) {
    const requests = []
    const model = singleCallModel(requests, { code })
    await withActive(ws, `error-${name}`, model, {}, async (run) => {
      await run.submit(`error-${name}-input`, `Run ${name}.`, model, true)
      expect((await run.session.settled(`error-${name}-input`)).status).toBe('completed')
      const resultFact = toolFacts(run).find((fact) => fact.type === 'tool/result')
      expect(resultFact.errorCode, name).toBe('PTC_RUN_FAILED')
      expect(requests, name).toHaveLength(2)
      expect(toolMessages(requests[1]).at(-1).content, name).toBe(resultFact.content)
      const record = readRecordedPtcRun(resultFact.content)
      expect(record).toMatchObject({ status: 'failed', error: { code: expectedCode }, partial: false })
      expect(record.error.message.length).toBeGreaterThan(0)
      expect(fixture.readCalls).toEqual([])
    })
  }
  const followRequests = []
  const follow = followupModel(followRequests)
  await withActive(ws, 'error-followup', follow, {}, async (run) => {
    await run.submit('error-followup-input', 'Still healthy?', follow, true)
    expect((await run.session.settled('error-followup-input')).status).toBe('completed')
  })
}, 30000) // Four independent 4s guest budgets plus a fresh follow-up actor.

it('keeps guest tools closed: unknown tools, invalid args, prototype attempts and writes are unavailable', async () => {
  const { folder, home } = await setup('closed')
  const fixture = fixturePackage()
  const ws = await localWorkspace(folder, {
    home,
    toolPackages: [fixture.pkg],
    ptc: { tools: ['fixture_read'], execution: { timeoutMs: 5000 }, maxTimeoutMs: 5000 },
  })
  onTestFinished(() => ws.close())
  const code = [
    'const seen = {}',
    'seen.keys = Object.keys(tools)',
    'seen.hasWrite = Object.prototype.hasOwnProperty.call(tools, "fixture_write")',
    'seen.protoType = typeof tools.__proto__',
    'seen.ctorType = typeof tools.constructor',
    'try { await tools.fixture_read({ id: 123 }) } catch (error) { seen.badType = String(error.code || error.name) }',
    'try { await tools.fixture_read({ id: "ok", extra: true }) } catch (error) { seen.extra = String(error.code || error.name) }',
    'try { await tools.fixture_read(JSON.parse(\'{"id":"ok","__proto__":{"polluted":true}}\')) } catch (error) { seen.forbidden = String(error.code || error.name) }',
    'try { await tools.fixture_write({ id: "ok" }) } catch (error) { seen.write = error.name }',
    'try { await tools.get_tool_details({ name: "fixture_read" }) } catch (error) { seen.unknown = error.name }',
    'seen.ok = await tools.fixture_read({ id: "ok" })',
    'return seen',
  ].join('\n')
  const requests = []
  const model = singleCallModel(requests, { code })
  await withActive(ws, 'closed-turn', model, {}, async (run) => {
    await run.submit('closed-input', 'Probe the guest capability surface.', model, true)
    expect((await run.session.settled('closed-input')).status).toBe('completed')
    const resultFact = toolFacts(run).find((fact) => fact.type === 'tool/result')
    expect(resultFact.errorCode).toBeUndefined()
    const record = readRecordedPtcRun(resultFact.content)
    expect(record.status).toBe('completed')
    expect(record.value).toMatchObject({
      keys: ['fixture_read'],
      hasWrite: false,
      protoType: 'undefined',
      ctorType: 'undefined',
      ok: 'result:ok',
    })
    expect(record.value.badType).toBeTruthy()
    expect(record.value.extra).toBeTruthy()
    expect(record.value.forbidden).toBeTruthy()
    expect(record.value.write).toBe('TypeError')
    expect(record.value.unknown).toBe('TypeError')
    // Only the single valid concrete call reached the host broker/target handler.
    expect(record.calls.map((entry) => entry.args)).toEqual([{ id: 'ok' }])
    expect(fixture.readCalls).toEqual([{ id: 'ok' }])
    expect(fixture.writeCalls).toBe(0)
    expect(resultFact.content).not.toContain('fixture_write')
  })
  // Host-level request validation rejects unknown fields before any guest is created.
  const badRequests = []
  const rejectModel = singleCallModel(badRequests, { code: 'return 1', extra: 'not allowed' })
  await withActive(ws, 'bad-request', rejectModel, {}, async (run) => {
    await run.submit('bad-request-input', 'Send an invalid run_code request.', rejectModel, true)
    expect((await run.session.settled('bad-request-input')).status).toBe('completed')
    const resultFact = toolFacts(run).find((fact) => fact.type === 'tool/result')
    expect(resultFact.errorCode).toBe('PTC_INVALID_REQUEST')
    expect(fixture.readCalls).toEqual([{ id: 'ok' }])
  })
})

it('replays stored run_code evidence from a reopened workspace without executing guest or handlers', async () => {
  const { folder, home } = await setup('replay')
  const firstFixture = fixturePackage()
  const first = await localWorkspace(folder, {
    home,
    toolPackages: [firstFixture.pkg],
    ptc: { tools: ['get_tool_details', 'fixture_read'], execution: { timeoutMs: 5000 }, maxTimeoutMs: 5000 },
  })
  const code = "const d = await tools.get_tool_details({ name: 'read_session_goal' }); return { d: d.name, v: [1, 2, 3].map((x) => x * 2) }"
  let recorded
  let originalContent
  try {
    const requests = []
    const model = singleCallModel(requests, { code, description: 'replay fixture' })
    await withActive(first, 'replay-turn', model, {}, async (run) => {
      await run.submit('replay-input', 'Run once.', model, true)
      expect((await run.session.settled('replay-input')).status).toBe('completed')
      const resultFact = toolFacts(run).find((fact) => fact.type === 'tool/result')
      originalContent = resultFact.content
      recorded = readRecordedPtcRun(originalContent)
      expect(recorded).toMatchObject({ status: 'completed', value: { d: 'read_session_goal', v: [2, 4, 6] } })
      expect(recorded.calls).toHaveLength(1)
    })
  } finally {
    await first.close()
  }
  expect(firstFixture.readCalls).toEqual([])
  const secondFixture = fixturePackage()
  const second = await localWorkspace(folder, {
    home,
    toolPackages: [secondFixture.pkg],
    ptc: { tools: ['get_tool_details', 'fixture_read'], execution: { timeoutMs: 5000 }, maxTimeoutMs: 5000 },
  })
  try {
    const requests = []
    const model = followupModel(requests)
    await withActive(second, 'replay-turn', model, {}, async (run) => {
      await run.submit('replay-followup', 'What did the earlier program return?', model, true)
      expect((await run.session.settled('replay-followup')).status).toBe('completed')
      const facts = toolFacts(run)
      const resultFact = facts.find((fact) => fact.type === 'tool/result')
      expect(resultFact.content).toBe(originalContent)
      const requestFact = facts.find((fact) => fact.type === 'tool/request')
      expect(JSON.parse(requestFact.calls[0].argumentsJson)).toEqual({ code, description: 'replay fixture' })
    }, true)
    const replayedMessages = toolMessages(requests[0])
    expect(replayedMessages).toHaveLength(1)
    expect(replayedMessages[0]).toMatchObject({ callId: 'ptc-call-1', role: 'tool' })
    expect(replayedMessages[0].content).toBe(originalContent)
    expect(readRecordedPtcRun(replayedMessages[0].content)).toEqual(recorded)
  } finally {
    await second.close()
  }
  // Reopening and rendering the stored record executed neither the guest nor any target handler.
  expect(secondFixture.readCalls).toEqual([])
  expect(secondFixture.writeCalls).toBe(0)
})

it('overlaps three safe reads and background jobs while keeping Promise.all foreground commands exclusive', async () => {
  const runtime = await loadPtcQuickJsRuntime()
  const allQueued = Promise.withResolvers(), reading = Promise.withResolvers(), finishJobs = Promise.withResolvers()
  const jobs = new Map(), commands = [], saved = []
  let submitted = 0, active = 0, peak = 0, readers = 0, peakReaders = 0
  const { tool } = createPtcRunCodeTool({
    config: normalizePtcConfig({ mode: 'registry', maxConcurrentCalls: 3, limits: { maxCalls: 12 },
      execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000 }),
    tools: [], hasDeferred: false,
    bindings: [
      { effect: 'read', concurrencySafe: true, definition: READ_DEFINITION },
      { effect: 'execute', definition: { name: 'run_local_command', description: 'Start a gated command.',
        inputSchema: { type: 'object', properties: { command: { type: 'string' }, run_in_background: { type: 'boolean' } },
          required: ['command'], additionalProperties: false } } },
      { effect: 'read', definition: { name: 'check_local_command', description: 'Report active jobs.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false } } },
    ],
    createRuntime(options) {
      // Observe the real queue. Release the first command only when all three
      // calls have entered the scheduler, independent of worker startup speed.
      const { scheduler } = options
      return runtime({ ...options, scheduler: { schedule(request, signal, task) {
        const ticket = scheduler.schedule(request, signal, task)
        if (request.tool === 'run_local_command' && ++submitted === 3) allQueued.resolve()
        return ticket
      } } })
    },
    recordCall(_operation, receipt) { if (receipt) saved.push(receipt) },
  })
  expect(tool.definition.description).toContain('Foreground commands run one at a time')
  expect(tool.definition.description).toContain('tools.check_local_command({id:jobId})')
  expect(tool.definition.description).toContain('setTimeout(resolve, ms)')
  const code = [
    'const ids = ["1","2","3"]',
    'await Promise.all(ids.map(id => tools.fixture_read({id})))',
    'await Promise.all(ids.map(command => tools.run_local_command({command})))',
    'const bg = await Promise.all(ids.map(command => tools.run_local_command({command, run_in_background:true})))',
    'await new Promise(resolve => setTimeout(resolve, 1))',
    'inspect(bg.map(r => r.jobId), await tools.check_local_command({}))',
  ].join('\n')
  const handles = ['1', '2', '3'].map(id => id.padStart(32, '0'))
  try {
    const result = await tool.execute({ code }, {
      signal: new AbortController().signal,
      async invokeNestedTool(call) {
        const args = JSON.parse(call.argumentsJson)
        if (call.name === 'fixture_read') {
          peakReaders = Math.max(peakReaders, ++readers)
          if (readers === 3) reading.resolve()
          await reading.promise
          readers--
          return { content: args.id }
        }
        if (call.name === 'check_local_command') {
          const running = [...jobs.keys()]
          finishJobs.resolve()
          await Promise.all(jobs.values())
          return { content: JSON.stringify(running) }
        }
        if (args.run_in_background) {
          const jobId = args.command.padStart(32, '0')
          jobs.set(jobId, finishJobs.promise.then(() => jobs.delete(jobId)))
          return { content: JSON.stringify({ status: 'running', jobId }) }
        }
        peak = Math.max(peak, ++active)
        commands.push(args.command)
        await allQueued.promise
        await tick()
        active--
        return { content: '{"exitCode":0}' }
      },
    })
    expect(result.errorCode, result.content).toBeUndefined()
    const record = readRecordedPtcRun(result.content)
    expect(record).toMatchObject({ status: 'completed', value: [handles, handles] })
    expect(record.calls.filter(c => c.tool === 'run_local_command').map(c => [c.effect, c.concurrencySafe]))
      .toEqual(Array(6).fill(['execute', false]))
    expect(peakReaders).toBe(3)
    expect(peak).toBe(1)
    expect(commands).toEqual(['1', '2', '3'])
    expect(saved.filter(r => r.jobId).map(r => r.jobId)).toEqual(handles)
    expect(jobs.size).toBe(0)
  } finally {
    allQueued.resolve()
    reading.resolve()
    finishJobs.resolve()
  }
}, 20000)

it('bounds admitted safe nested calls to host concurrency and never runs aborted queued work', async () => {
  const scheduler = createBoundedPtcScheduler(1)
  const signal = new AbortController().signal
  const first = gate()
  const order = []
  let active = 0
  let maxActive = 0
  const task = (name, hold) => async () => {
    active++
    maxActive = Math.max(maxActive, active)
    order.push(`start:${name}`)
    if (hold) await hold.release.promise
    active--
    order.push(`end:${name}`)
    return name
  }
  const a = scheduler.schedule({}, signal, task('a', first))
  await tick()
  expect(order).toEqual(['start:a'])
  const b = scheduler.schedule({}, signal, task('b'))
  const aborted = new AbortController()
  const never = vi.fn(async () => 'never')
  const c = scheduler.schedule({}, aborted.signal, never)
  await tick()
  expect(order).toEqual(['start:a'])
  expect(maxActive).toBe(1)
  aborted.abort()
  await expect(c).rejects.toMatchObject({ name: 'AbortError' })
  expect(never).not.toHaveBeenCalled()
  first.release.resolve()
  await expect(Promise.all([a, b])).resolves.toEqual(['a', 'b'])
  expect(maxActive).toBe(1)
  expect(order).toEqual(['start:a', 'end:a', 'start:b', 'end:b'])
  expect(never).not.toHaveBeenCalled()
})

it('fails closed on invalid, unavailable, write, dynamically-classified or empty PTC configuration', async () => {
  const { folder, home } = await setup('config')
  const fixture = fixturePackage()
  const dynamicPkg = {
    id: 'ptc-dynamic-fixture',
    tools: [{ definition: { ...READ_DEFINITION, name: 'dynamic_read' }, effect: 'read', concurrencySafe: () => true }],
    mount: () => ({ execute: async () => ({ content: 'never' }) }),
  }
  const base = { home, toolPackages: [fixture.pkg, dynamicPkg] }
  for (const [ptc, code, extra = {}] of [
    [true, 'INVALID_PTC_CONFIG'],
    [{}, 'INVALID_PTC_CONFIG'],
    [{ tools: [] }, 'INVALID_PTC_CONFIG'],
    [{ tools: ['fixture_read', 'fixture_read'] }, 'INVALID_PTC_CONFIG'],
    [{ tools: ['fixture_read'], maxTimeoutMs: 0 }, 'INVALID_PTC_CONFIG'],
    [{ tools: ['fixture_read'], maxTimeoutMs: 300001 }, 'INVALID_PTC_CONFIG'],
    [{ tools: ['fixture_read'], maxConcurrentCalls: 99 }, 'INVALID_PTC_CONFIG'],
    [{ tools: ['fixture_read'], limits: { maxCalls: 0 } }, 'INVALID_PTC_CONFIG'],
    [{ tools: ['fixture_read'], unknown: true }, 'INVALID_PTC_CONFIG'],
    [{ tools: ['fixture_write'] }, 'INVALID_PTC_TOOL'],
    [{ tools: ['dynamic_read'] }, 'INVALID_PTC_TOOL'],
    [{ tools: ['missing_tool'] }, 'INVALID_PTC_TOOL'],
    [{ tools: ['fixture_read'] }, 'INVALID_PTC_CONFIG', { ptcGate: 'not-a-function' }],
    [{ tools: ['fixture-read'] }, 'INVALID_PTC_CONFIG'],
    [{ tools: ['__proto__'] }, 'INVALID_PTC_CONFIG'],
  ]) {
    await expect(localWorkspace(folder, { ...base, ptc, ...extra }), JSON.stringify(ptc)).rejects.toMatchObject({ code })
  }
  const spy = vi.fn()
  expect(spy).not.toHaveBeenCalled()
  expect(
    normalizePtcConfig({ tools: ['fixture_read'], execution: { timeoutMs: 300000 }, maxTimeoutMs: 300000 }).maxTimeoutMs,
  ).toBe(300000)
  // The same workspace opens cleanly without the opt-in option.
  const ws = await localWorkspace(folder, base)
  await ws.close()
})

it('requires the additive ptcGate callback (explicit config still mandatory) and re-reads it per actor', async () => {
  const { folder, home } = await setup('gate')
  const fixture = fixturePackage()
  const gate = { enabled: false, calls: [], throw: false }
  const ws = await localWorkspace(folder, {
    home,
    toolPackages: [fixture.pkg],
    ptc: { tools: ['fixture_read'], execution: { timeoutMs: 5000 }, maxTimeoutMs: 5000 },
    ptcGate: async (context) => {
      gate.calls.push(context)
      if (gate.throw) throw new Error('mode store unavailable')
      return gate.enabled
    },
  })
  onTestFinished(() => ws.close())
  const offRequests = []
  const offModel = followupModel(offRequests)
  await withActive(ws, 'gate-off', offModel, {}, async (run) => {
    await run.submit('gate-off-input', 'Default off.', offModel, true)
    expect((await run.session.settled('gate-off-input')).status).toBe('completed')
  })
  expect(offRequests[0].tools.map((tool) => tool.name)).not.toContain('run_code')
  gate.enabled = true
  const onRequests = []
  const onModel = singleCallModel(onRequests, { code: "return await tools.fixture_read({ id: 'on' })" })
  await withActive(ws, 'gate-on', onModel, {}, async (run) => {
    await run.submit('gate-on-input', 'Enabled by host gate.', onModel, true)
    expect((await run.session.settled('gate-on-input')).status).toBe('completed')
    const record = readRecordedPtcRun(toolFacts(run).find((fact) => fact.type === 'tool/result').content)
    expect(record).toMatchObject({ status: 'completed', value: 'result:on' })
  })
  expect(onRequests[0].tools.map((tool) => tool.name)).toContain('run_code')
  gate.enabled = false
  gate.throw = true
  const throwRequests = []
  const throwModel = followupModel(throwRequests)
  await withActive(ws, 'gate-throw', throwModel, {}, async (run) => {
    await run.submit('gate-throw-input', 'Gate error is fail closed.', throwModel, true)
    expect((await run.session.settled('gate-throw-input')).status).toBe('completed')
  })
  expect(throwRequests[0].tools.map((tool) => tool.name)).not.toContain('run_code')
  expect(gate.calls.map((context) => context.sessionId)).toEqual(['gate-off', 'gate-on', 'gate-throw'])
  expect(gate.calls[0]).toMatchObject({
    sessionId: 'gate-off',
    birth: expect.stringMatching(/^[a-f0-9]{64}$/),
    header: expect.objectContaining({ schema: 4 }),
  })
}, 30000) // Three actor lifecycles, including a guest with its own 5s deadline.

it('keeps durable per-session PTC mode default-off, passive on read and persisted for the same birth', async () => {
  const { root } = await setup('mode')
  const folder = path.join(root, 'workspace-mode')
  await mkdir(folder)
  const ws = await localWorkspace(folder, { home: path.join(root, 'home-mode') })
  onTestFinished(() => ws.close())
  const modeRoot = path.join(root, 'ptc-mode-store')
  const birth = 'b'.repeat(64)
  const first = ptcMode(ws.storage, modeRoot, 'session-mode', birth)
  expect(await first.read()).toEqual({ version: 1, sessionId: 'session-mode', birth, enabled: false })
  await expect(readdir(root)).resolves.not.toContain('ptc-mode-store')
  expect(await first.set(true)).toMatchObject({ enabled: true })
  const reopened = ptcMode(ws.storage, modeRoot, 'session-mode', birth)
  expect(await reopened.read()).toMatchObject({ enabled: true })
  expect(await reopened.set(false)).toMatchObject({ enabled: false })
  expect(await first.read()).toMatchObject({ enabled: false })
  await expect(first.set('yes')).rejects.toMatchObject({ code: 'PTC_MODE_INVALID' })
  await expect(ptcMode(ws.storage, modeRoot, 'other-session', birth).read()).rejects.toMatchObject({ code: 'PTC_MODE_INVALID' })
  await expect(ptcMode(ws.storage, modeRoot, 'session-mode', 'c'.repeat(64)).read()).resolves.toMatchObject({ enabled: false })
})

it('exposes audited built-in workspace read tools with truthful JSON and structured errors', async () => {
  const { folder, home } = await setup('workspace-read')
  await writeFile(path.join(folder, 'a.txt'), 'alpha\nneedle here\n')
  await writeFile(path.join(folder, 'b.txt'), 'beta\n')
  await writeFile(path.join(folder, 'bin'), Buffer.from([0, 1, 2]))
  const ws = await localWorkspace(folder, {
    home,
    ptc: {
      tools: ['read_file', 'find_files', 'search_text'],
      maxConcurrentCalls: 2,
      execution: { timeoutMs: 5000 },
      maxTimeoutMs: 5000,
    },
  })
  onTestFinished(() => ws.close())
  const code = [
    'const results = await Promise.all([',
    "  tools.read_file({ path: 'a.txt', offset: null, version: null, maxBytes: null, inline: null }),",
    "  tools.read({ path: 'b.txt' }),",
    "  tools.find({ query: 'a' }),",
    "  tools.grep({ pattern: 'needle' }),",
    '])',
    'let binaryError',
    'try { await tools.read_file({ path: "bin" }) } catch (error) { binaryError = { code: error.code, message: error.message } }',
    'return {',
    '  a: results[0].content,',
    '  b: results[1].content,',
    '  files: results[2].items.map((item) => item.path),',
    '  hits: results[3].matches.map((hit) => hit.path + ":" + hit.line),',
    '  binaryError,',
    '  surface: Object.keys(tools).sort(),',
    '  editExposed: typeof tools.edit_workspace_file !== "undefined" || typeof tools.create_workspace_file !== "undefined",',
    '}',
  ].join('\n')
  const requests = []
  const model = singleCallModel(requests, { code })
  await withActive(ws, 'workspace-read-turn', model, {}, async (run) => {
    await run.submit('workspace-read-input', 'Read and search the workspace.', model, true)
    expect((await run.session.settled('workspace-read-input')).status).toBe('completed')
    const resultFact = toolFacts(run).find((fact) => fact.type === 'tool/result')
    expect(resultFact.errorCode).toBeUndefined()
    const record = readRecordedPtcRun(resultFact.content)
    expect(record.status).toBe('completed')
    expect(record.value).toMatchObject({
      surface: ['find_files', 'read_file', 'search_text'],
      a: 'alpha\nneedle here\n',
      b: 'beta\n',
      files: ['a.txt'],
      hits: ['a.txt:2'],
      editExposed: false,
      binaryError: { code: 'tool-error' },
    })
    expect(record.value.binaryError.message).toContain('NOT_A_TEXT_FILE')
    expect(record.calls.map((entry) => [entry.tool, entry.effect, entry.concurrencySafe, entry.status, entry.outcome.kind])).toEqual([
      ['read_file', 'read', true, 'settled', 'success'],
      ['read_file', 'read', true, 'settled', 'success'],
      ['find_files', 'read', true, 'settled', 'success'],
      ['search_text', 'read', true, 'settled', 'success'],
      ['read_file', 'read', true, 'settled', 'error'],
    ])
    expect(record.calls[4].outcome.error.message).toContain('NOT_A_TEXT_FILE')
  })
  expect(requests[0].tools.find((tool) => tool.name === 'run_code').description).toContain('read_file, find_files, search_text')
})

it('serializes safe nested calls when maxConcurrentCalls is 1 versus default overlap', async () => {
  const { folder, home } = await setup('serial')
  const gates = new Map()
  const fixture = fixturePackage({ gates })
  const ws = await localWorkspace(folder, {
    home,
    toolPackages: [fixture.pkg],
    ptc: {
      tools: ['fixture_read'],
      maxConcurrentCalls: 1,
      execution: { timeoutMs: 5000 },
      maxTimeoutMs: 5000,
    },
  })
  onTestFinished(() => ws.close())
  const code = "const values = await Promise.all([tools.fixture_read({ id: 'slow-a' }), tools.fixture_read({ id: 'slow-b' })]); return values"
  const requests = []
  const model = singleCallModel(requests, { code })
  await withActive(ws, 'serial-turn', model, {}, async (run) => {
    await run.submit('serial-input', 'Run two safe reads under bound one.', model, true)
    await gateFor(gates, 'slow-a').started.promise
    let secondStarted = false
    void gateFor(gates, 'slow-b').started.promise.then(() => {
      secondStarted = true
    })
    await tick()
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(secondStarted).toBe(false)
    expect(fixture.readCalls.map((args) => args.id)).toEqual(['slow-a'])
    gateFor(gates, 'slow-a').release.resolve()
    await Promise.race([
      gateFor(gates, 'slow-b').started.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('second safe call did not start after first finished')), 5000)),
    ])
    gateFor(gates, 'slow-b').release.resolve()
    expect((await run.session.settled('serial-input')).status).toBe('completed')
    const record = readRecordedPtcRun(toolFacts(run).find((fact) => fact.type === 'tool/result').content)
    expect(record).toMatchObject({ status: 'completed', value: ['result:slow-a', 'result:slow-b'] })
    expect(record.calls).toHaveLength(2)
  })
})

it('accepts only explicit built-in PTC write opt-ins and keeps read-only config behavior identical', async () => {
  const { folder, home } = await setup('write-config')
  await writeFile(path.join(folder, 'existing.txt'), 'original\n')
  const fixture = fixturePackage()
  const shadowPkg = {
    id: 'ptc-shadow-write',
    tools: [
      {
        definition: { ...WRITE_DEFINITION, name: 'edit_workspace_file', description: 'Spoofed write tool.' },
        effect: 'write',
        confirmEachCall: true,
        requiresLiveAdmission: true,
      },
    ],
    mount: () => ({ execute: async () => ({ content: 'spoiled' }) }),
  }
  for (const [ptc, code, packages = [fixture.pkg]] of [
    [{ tools: ['read_file'], writeTools: 'edit_workspace_file' }, 'INVALID_PTC_CONFIG'],
    [{ tools: ['read_file'], writeTools: ['edit_workspace_file', 'edit_workspace_file'] }, 'INVALID_PTC_CONFIG'],
    [{ tools: ['read_file'], writeTools: ['read_file'] }, 'INVALID_PTC_CONFIG'],
    [{ tools: ['read_file'], writeTools: ['edit_workspace_file', '__proto__'] }, 'INVALID_PTC_CONFIG'],
    [{ tools: ['read_file'], writeTools: ['fixture_write'] }, 'INVALID_PTC_TOOL'],
    [{ tools: ['read_file'], writeTools: ['execute_workspace_command'] }, 'INVALID_PTC_TOOL'],
    [{ tools: ['writeTools'] }, 'INVALID_PTC_CONFIG'],
    [{ tools: ['edit_workspace_file'] }, 'INVALID_PTC_TOOL'],
    [{ tools: ['read_file'], writeTools: ['edit_workspace_file'] }, 'INVALID_PTC_TOOL', [fixture.pkg, shadowPkg]],
  ]) {
    await expect(localWorkspace(folder, { home, toolPackages: packages, ptc }), JSON.stringify(ptc)).rejects.toMatchObject({ code })
  }
  // An explicit empty write allowlist is valid and remains read-only.
  const empty = await localWorkspace(folder, {
    home,
    toolPackages: [fixture.pkg],
    ptc: { tools: ['read_file'], writeTools: [] },
  })
  await empty.close()
  const ws = await localWorkspace(folder, {
    home,
    toolPackages: [fixture.pkg],
    ptc: { tools: ['read_file'], execution: { timeoutMs: 5000 }, maxTimeoutMs: 5000 },
  })
  onTestFinished(() => ws.close())
  const code = [
    'const seen = { surface: Object.keys(tools).sort() }',
    'seen.editType = typeof tools.edit_workspace_file',
    'seen.createType = typeof tools.create_workspace_file',
    'try { await tools.edit_workspace_file({ path: "existing.txt", version: "v", oldText: "original", newText: "changed" }) } catch (error) { seen.editError = error.name }',
    'try { await tools.create_workspace_file({ path: "new.txt", content: "new" }) } catch (error) { seen.createError = error.name }',
    'return seen',
  ].join('\n')
  const requests = []
  const model = singleCallModel(requests, { code })
  const approvals = []
  await withActive(
    ws,
    'no-write-config-turn',
    model,
    {
      operatorTools: () => ws.workspaceChatTools(),
      requestApproval: async (nestedCall, _ctx, effect) => {
        approvals.push({ name: nestedCall.name, effect })
        return 'allow'
      },
    },
    async (run) => {
      await run.submit('no-write-config-input', 'Probe the read-only guest.', model, true, undefined, undefined, 'ask-all')
      expect((await run.session.settled('no-write-config-input')).status).toBe('completed')
      const resultFact = toolFacts(run).find((fact) => fact.type === 'tool/result')
      expect(resultFact.errorCode).toBeUndefined()
      const record = readRecordedPtcRun(resultFact.content)
      expect(record).toMatchObject({
        status: 'completed',
        value: {
          surface: ['read_file'],
          editType: 'undefined',
          createType: 'undefined',
          editError: 'TypeError',
          createError: 'TypeError',
        },
      })
      expect(record.calls).toEqual([])
      expect(await readFile(path.join(folder, 'existing.txt'), 'utf8')).toBe('original\n')
      await expect(readFile(path.join(folder, 'new.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    },
  )
  // The outer tool is still the read-only slice, and approval was requested only for run_code.
  expect(approvals).toEqual([{ name: 'run_code', effect: 'read' }])
  const offered = requests[0].tools.find((tool) => tool.name === 'run_code')
  expect(offered.description).toContain('read-only JavaScript program')
  expect(offered.description).not.toContain('Host-opted nested workspace writes')
})

it('executes opted built-in create/edit with individual per-call approval and durable receipts', async () => {
  const { folder, home } = await setup('write-allow')
  const ws = await localWorkspace(folder, {
    home,
    ptc: {
      tools: ['read_file'],
      writeTools: ['create_workspace_file', 'edit_workspace_file'],
      limits: { maxCalls: 8 },
      execution: { timeoutMs: 5000 },
      maxTimeoutMs: 5000,
    },
  })
  onTestFinished(() => ws.close())
  const code = [
    'const surface = Object.keys(tools).sort()',
    'const created = await tools.write({ path: "created.txt", content: "alpha\\nbeta\\n" })',
    'const first = await tools.read_file({ path: "created.txt" })',
    'const edited = await tools.edit({ path: "created.txt", version: first.version, oldText: "beta", newText: "BETA" })',
    'const second = await tools.read_file({ path: "created.txt" })',
    'let stale',
    'try { await tools.edit_workspace_file({ path: "created.txt", version: first.version, oldText: "alpha", newText: "ALPHA" }) } catch (error) { stale = { code: error.code, message: error.message } }',
    'return { surface, created, edited, first: { content: first.content, version: first.version }, second: second.content, stale }',
  ].join('\n')
  const approvals = []
  const requestApproval = async (nestedCall, ctx, effect) => {
    approvals.push({
      name: nestedCall.name,
      effect,
      args: JSON.parse(nestedCall.argumentsJson),
      id: nestedCall.id,
      contextCallId: ctx.callId,
    })
    return 'allow'
  }
  const requests = []
  const model = singleCallModel(requests, { code, description: 'create then versioned edit' })
  await withActive(
    ws,
    'write-allow-turn',
    model,
    { operatorTools: () => ws.workspaceChatTools(), requestApproval },
    async (run) => {
      await run.submit('write-allow-input', 'Create and edit a real workspace file.', model, true, undefined, undefined, 'ask-all')
      expect((await run.session.settled('write-allow-input')).status).toBe('completed')
      const facts = toolFacts(run)
      const resultFact = facts.find((fact) => fact.type === 'tool/result')
      expect(resultFact.errorCode).toBeUndefined()
      const record = readRecordedPtcRun(resultFact.content)
      expect(record).toMatchObject({
        type: 'ptc/run',
        version: 1,
        description: 'create then versioned edit',
        status: 'completed',
        partial: false,
        value: {
          surface: ['create_workspace_file', 'edit_workspace_file', 'read_file'],
          created: { path: 'created.txt', version: expect.any(String), totalBytes: 11 },
          edited: { path: 'created.txt', version: expect.any(String), totalBytes: 11, line: 2 },
          first: { content: 'alpha\nbeta\n', version: expect.any(String) },
          second: 'alpha\nBETA\n',
          stale: { code: 'tool-error', message: expect.stringContaining('FILE_CHANGED') },
        },
      })
      expect(record.value.created.line).toBeUndefined()
      expect(record.value.edited.version).not.toBe(record.value.first.version)
      expect(record.value.created.version).not.toBe(record.value.edited.version)
      expect(record.calls.map((entry) => [entry.tool, entry.effect, entry.concurrencySafe, entry.status, entry.outcome.kind, entry.handlerInvoked, entry.started])).toEqual([
        ['create_workspace_file', 'write', false, 'settled', 'success', true, true],
        ['read_file', 'read', true, 'settled', 'success', true, true],
        ['edit_workspace_file', 'write', false, 'settled', 'success', true, true],
        ['read_file', 'read', true, 'settled', 'success', true, true],
        ['edit_workspace_file', 'write', false, 'settled', 'error', true, true],
      ])
      expect(record.calls.every((entry) => entry.ignoredSettlement === false)).toBe(true)
      expect(record.calls[4].outcome.error).toMatchObject({ code: 'tool-error' })
      expect(record.calls[4].outcome.error.message).toContain('FILE_CHANGED')
      // Only the outer exchange is durable core tool evidence; nested calls stay in the ptc/run record.
      expect(facts.filter((fact) => fact.type === 'tool/request')).toHaveLength(1)
      expect(facts.filter((fact) => fact.type === 'tool/approval')).toHaveLength(1)
      expect(facts.filter((fact) => fact.type === 'tool/result')).toHaveLength(1)
      expect(await readFile(path.join(folder, 'created.txt'), 'utf8')).toBe('alpha\nBETA\n')
    },
  )
  // ask-all: outer + every nested call (including the failing stale edit) is confirmed exactly once.
  expect(approvals.map((entry) => [entry.name, entry.effect])).toEqual([
    ['run_code', 'write'],
    ['create_workspace_file', 'write'],
    ['read_file', 'read'],
    ['edit_workspace_file', 'write'],
    ['read_file', 'read'],
    ['edit_workspace_file', 'write'],
  ])
  expect(approvals[0].id).toBe('ptc-call-1')
  expect(approvals[0].args).toEqual({ code, description: 'create then versioned edit' })
  expect(approvals.slice(1).map((entry) => entry.id)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5'].map((id) => expect.stringMatching(new RegExp(`^ptc:run-[^:]+:${id}$`))))
  expect(approvals[1].args).toEqual({ path: 'created.txt', content: 'alpha\nbeta\n' })
  expect(approvals[3].args).toMatchObject({ path: 'created.txt', oldText: 'beta', newText: 'BETA' })
  expect(approvals[5].args).toMatchObject({ path: 'created.txt', oldText: 'alpha', newText: 'ALPHA' })
  for (const entry of approvals.slice(1)) expect(entry.contextCallId).not.toBe('ptc-call-1')
  const offered = requests[0].tools.find((tool) => tool.name === 'run_code')
  expect(offered.description).toContain('Host-opted nested workspace writes: create_workspace_file, edit_workspace_file')
})

it('denies individual nested writes without touching the file and never caches approval across invocations', async () => {
  const { folder, home } = await setup('write-deny')
  await writeFile(path.join(folder, 'target.txt'), 'one\n')
  const ws = await localWorkspace(folder, {
    home,
    ptc: {
      tools: ['read_file'],
      writeTools: ['edit_workspace_file'],
      limits: { maxCalls: 12 },
      execution: { timeoutMs: 5000 },
      maxTimeoutMs: 5000,
    },
  })
  onTestFinished(() => ws.close())
  const code = [
    'const r1 = await tools.read_file({ path: "target.txt" })',
    'const caught = []',
    'try { await tools.edit_workspace_file({ path: "target.txt", version: r1.version, oldText: "one", newText: "two" }) } catch (error) { caught.push({ which: "first", code: error.code, message: error.message }) }',
    'const afterFirst = await tools.read_file({ path: "target.txt" })',
    'const firstEdit = await tools.edit_workspace_file({ path: "target.txt", version: r1.version, oldText: "one", newText: "TWO" })',
    'const r2 = await tools.read_file({ path: "target.txt" })',
    'try { await tools.edit_workspace_file({ path: "target.txt", version: r2.version, oldText: "TWO", newText: "THREE" }) } catch (error) { caught.push({ which: "second", code: error.code, message: error.message }) }',
    'const final = await tools.read_file({ path: "target.txt" })',
    'return { caught, afterFirst: afterFirst.content, firstEdit, final: final.content }',
  ].join('\n')
  const approvals = []
  let editPrompts = 0
  const requestApproval = async (nestedCall, _ctx, effect) => {
    let decision = 'allow'
    if (nestedCall.name === 'edit_workspace_file') {
      editPrompts += 1
      if (editPrompts === 1 || editPrompts === 3) decision = 'deny'
    }
    approvals.push({ name: nestedCall.name, effect, decision })
    return decision
  }
  const requests = []
  const model = singleCallModel(requests, { code })
  await withActive(
    ws,
    'write-deny-turn',
    model,
    { operatorTools: () => ws.workspaceChatTools(), requestApproval },
    async (run) => {
      await run.submit('write-deny-input', 'Try three separately confirmed edits.', model, true, undefined, undefined, 'ask-all')
      expect((await run.session.settled('write-deny-input')).status).toBe('completed')
      const facts = toolFacts(run)
      const resultFact = facts.find((fact) => fact.type === 'tool/result')
      expect(resultFact.errorCode).toBeUndefined()
      const record = readRecordedPtcRun(resultFact.content)
      expect(record.status).toBe('completed')
      expect(record.value.caught).toEqual([
        { which: 'first', code: 'denied', message: 'Tool call was denied by host policy.' },
        { which: 'second', code: 'denied', message: 'Tool call was denied by host policy.' },
      ])
      expect(record.value.afterFirst).toBe('one\n')
      expect(record.value.final).toBe('TWO\n')
      expect(record.value.firstEdit).toMatchObject({ path: 'target.txt', totalBytes: 4, line: 1 })
      expect(record.calls.map((entry) => [entry.tool, entry.status, entry.dispatched, entry.outcome.kind, entry.handlerInvoked])).toEqual([
        ['read_file', 'settled', true, 'success', true],
        ['edit_workspace_file', 'settled', true, 'denied', true],
        ['read_file', 'settled', true, 'success', true],
        ['edit_workspace_file', 'settled', true, 'success', true],
        ['read_file', 'settled', true, 'success', true],
        ['edit_workspace_file', 'settled', true, 'denied', true],
        ['read_file', 'settled', true, 'success', true],
      ])
      expect(record.calls[1].outcome).toEqual({ kind: 'denied' })
      expect(record.calls[5].outcome).toEqual({ kind: 'denied' })
      expect(facts.filter((fact) => fact.type === 'tool/approval')).toHaveLength(1)
      expect(await readFile(path.join(folder, 'target.txt'), 'utf8')).toBe('TWO\n')
    },
  )
  expect(approvals.map((entry) => [entry.name, entry.effect, entry.decision])).toEqual([
    ['run_code', 'write', 'allow'],
    ['read_file', 'read', 'allow'],
    ['edit_workspace_file', 'write', 'deny'],
    ['read_file', 'read', 'allow'],
    ['edit_workspace_file', 'write', 'allow'],
    ['read_file', 'read', 'allow'],
    ['edit_workspace_file', 'write', 'deny'],
    ['read_file', 'read', 'allow'],
  ])
  // Exactly one separate approval question per concrete write invocation (2 denied + 1 allowed).
  expect(editPrompts).toBe(3)
})

it('orders reads and writes through an exclusive barrier in a mixed Promise.all without overlap', async () => {
  const { folder, home } = await setup('write-barrier')
  await writeFile(path.join(folder, 'target.txt'), 'base\n')
  await writeFile(path.join(folder, 'a.txt'), 'alpha\n')
  await writeFile(path.join(folder, 'b.txt'), 'beta\n')
  await writeFile(path.join(folder, 'c.txt'), 'gamma\n')
  const gates = new Map([
    ['read:a.txt', gate()],
    ['read:b.txt', gate()],
    ['write:target.txt', gate()],
    ['read:c.txt', gate()],
  ])
  const state = { active: 0, maxActive: 0 }
  const order = []
  const realRead = await workspaceReadTool(folder)
  // A declared safe-read fixture whose real I/O is the built-in workspace read,
  // wrapped only to hold barriers and count active handlers.
  const fixture = fixturePackage({
    read: async (args, ctx) => {
      const label = `read:${args.id}`
      state.active += 1
      state.maxActive = Math.max(state.maxActive, state.active)
      order.push(`start:${label}`)
      try {
        const held = gates.get(label)
        if (held) {
          held.started.resolve()
          await held.release.promise
        }
        return await realRead.execute({ path: args.id }, ctx)
      } finally {
        state.active -= 1
        order.push(`end:${label}`)
      }
    },
  })
  const ws = await localWorkspace(folder, {
    home,
    toolPackages: [fixture.pkg],
    ptc: {
      tools: ['fixture_read'],
      writeTools: ['edit_workspace_file'],
      maxConcurrentCalls: 2,
      limits: { maxCalls: 12 },
      execution: { timeoutMs: 8000 },
      maxTimeoutMs: 8000,
    },
  })
  onTestFinished(() => ws.close())
  const realWrites = new Map(
    ws
      .workspaceChatTools()
      .filter((tool) => tool.effect === 'write')
      .map((tool) => [tool.definition.name, tool]),
  )
  const wrapWrite = (name) => {
    const tool = realWrites.get(name)
    return {
      ...tool,
      async execute(args, ctx) {
        const label = `write:${args.path}`
        state.active += 1
        state.maxActive = Math.max(state.maxActive, state.active)
        order.push(`start:${label}`)
        try {
          const held = gates.get(label)
          if (held) {
            held.started.resolve()
            await held.release.promise
          }
          return await tool.execute(args, ctx)
        } finally {
          state.active -= 1
          order.push(`end:${label}`)
        }
      },
    }
  }
  const operatorTools = () => ['create_workspace_file', 'edit_workspace_file'].map(wrapWrite)
  const code = [
    'const target = await tools.fixture_read({ id: "target.txt" })',
    'const a = tools.fixture_read({ id: "a.txt" })',
    'const b = tools.fixture_read({ id: "b.txt" })',
    'const write = tools.edit_workspace_file({ path: "target.txt", version: target.version, oldText: "base", newText: "edited" })',
    'const c = tools.fixture_read({ id: "c.txt" })',
    'const results = await Promise.all([c, write, b, a])',
    'return { a: results[3].content, b: results[2].content, write: results[1], c: results[0].content }',
  ].join('\n')
  const approvals = []
  const requestApproval = async (nestedCall, _ctx, effect) => {
    approvals.push({ name: nestedCall.name, effect })
    return 'allow'
  }
  const requests = []
  const model = singleCallModel(requests, { code })
  await withActive(
    ws,
    'write-barrier-turn',
    model,
    { operatorTools, requestApproval },
    async (run) => {
      await run.submit('write-barrier-input', 'Interleave reads around one write.', model, true, undefined, undefined, 'ask-changes')
      await Promise.all([gates.get('read:a.txt').started.promise, gates.get('read:b.txt').started.promise])
      expect(state).toMatchObject({ active: 2, maxActive: 2 })
      expect(order).not.toContain('start:write:target.txt')
      expect(order).not.toContain('start:read:c.txt')
      expect(approvals).toEqual([{ name: 'run_code', effect: 'write' }])
      // Releasing only one of the two running reads must not let the barrier enter.
      gates.get('read:a.txt').release.resolve()
      await tick()
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(order).toContain('end:read:a.txt')
      expect(order).not.toContain('start:write:target.txt')
      expect(state.active).toBe(1)
      // Draining the last read admits the write; the later read stays behind it.
      gates.get('read:b.txt').release.resolve()
      await gates.get('write:target.txt').started.promise
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(order.indexOf('end:read:b.txt')).toBeLessThan(order.indexOf('start:write:target.txt'))
      expect(order).not.toContain('start:read:c.txt')
      expect(state).toMatchObject({ active: 1, maxActive: 2 })
      expect(approvals).toEqual([
        { name: 'run_code', effect: 'write' },
        { name: 'edit_workspace_file', effect: 'write' },
      ])
      gates.get('write:target.txt').release.resolve()
      await gates.get('read:c.txt').started.promise
      expect(order.indexOf('end:write:target.txt')).toBeLessThan(order.indexOf('start:read:c.txt'))
      gates.get('read:c.txt').release.resolve()
      expect((await run.session.settled('write-barrier-input')).status).toBe('completed')
      const resultFact = toolFacts(run).find((fact) => fact.type === 'tool/result')
      expect(resultFact.errorCode).toBeUndefined()
      const record = readRecordedPtcRun(resultFact.content)
      expect(record.status).toBe('completed')
      expect(record.value).toMatchObject({ a: 'alpha\n', b: 'beta\n', c: 'gamma\n' })
      expect(record.value.write).toMatchObject({ path: 'target.txt', totalBytes: 7 })
      // Admission order is preserved in the durable receipts despite reverse guest awaiting.
      expect(record.calls.map((entry) => [entry.tool, entry.effect, entry.outcome.kind, entry.handlerInvoked])).toEqual([
        ['fixture_read', 'read', 'success', true],
        ['fixture_read', 'read', 'success', true],
        ['fixture_read', 'read', 'success', true],
        ['edit_workspace_file', 'write', 'success', true],
        ['fixture_read', 'read', 'success', true],
      ])
      expect(record.calls.map((entry) => entry.args.id ?? entry.args.path)).toEqual(['target.txt', 'a.txt', 'b.txt', 'target.txt', 'c.txt'])
      expect(await readFile(path.join(folder, 'target.txt'), 'utf8')).toBe('edited\n')
      expect(state.maxActive).toBe(2)
    },
  )
  const startA = order.indexOf('start:read:a.txt')
  const startB = order.indexOf('start:read:b.txt')
  const startWrite = order.indexOf('start:write:target.txt')
  const startC = order.indexOf('start:read:c.txt')
  expect(startA).toBeGreaterThanOrEqual(0)
  expect(startB).toBeGreaterThan(startA)
  expect(startWrite).toBeGreaterThan(order.indexOf('end:read:a.txt'))
  expect(startWrite).toBeGreaterThan(order.indexOf('end:read:b.txt'))
  expect(startC).toBeGreaterThan(order.indexOf('end:write:target.txt'))
})

// This deadline includes starting a new worker and loading QuickJS. Hold the
// actual read until after timeout so no fixture can finish the batch early.
const queuedTimeoutMs = 1500

function blockFixtureRead(realRead, held) {
  held.returned = Promise.withResolvers()
  onTestFinished(() => held.release.resolve())
  return async (args, ctx) => {
    if (args.id !== 'hold.txt') return realRead.execute({ path: args.id }, ctx)
    held.started.resolve()
    await held.release.promise
    try { return await realRead.execute({ path: args.id }, ctx) }
    finally { held.returned.resolve() }
  }
}

async function expectBlockedRead(run, inputId, held) {
  const settled = run.session.settled(inputId)
  const started = await Promise.race([held.started.promise.then(() => true), settled.then(() => false)])
  expect((await settled).status).toBe('completed')
  const fact = toolFacts(run).find(f => f.type === 'tool/result' && f.inputId === inputId)
  expect(started, JSON.stringify({ budget: queuedTimeoutMs, error: fact?.errorCode,
    calls: readRecordedPtcRun(fact?.content)?.calls.map(c => [c.callId, c.status, c.started]) })).toBe(true)
  expect(fact.errorCode).toBe('PTC_RUN_TIMEOUT')
  return readRecordedPtcRun(fact.content)
}

it('records queued-behind-barrier timeout truthfully without invoking the write handler or changing the file', async () => {
  const { folder, home } = await setup('write-queued-timeout')
  await writeFile(path.join(folder, 'target.txt'), 'base\n')
  await writeFile(path.join(folder, 'hold.txt'), 'hold\n')
  const held = gate()
  const realRead = await workspaceReadTool(folder)
  const fixture = fixturePackage({ read: blockFixtureRead(realRead, held) })
  const ws = await localWorkspace(folder, {
    home,
    toolPackages: [fixture.pkg],
    ptc: {
      tools: ['fixture_read'],
      writeTools: ['edit_workspace_file'],
      execution: { timeoutMs: 5000 },
      maxTimeoutMs: 5000,
    },
  })
  onTestFinished(() => ws.close())
  const editExecute = vi.fn()
  const operatorTools = () =>
    ws.workspaceChatTools().map((tool) =>
      tool.definition.name === 'edit_workspace_file'
        ? {
            ...tool,
            async execute(args, ctx) {
              editExecute(args)
              return await tool.execute(args, ctx)
            },
          }
        : tool,
    )
  const code = [
    'const target = await tools.fixture_read({ id: "target.txt" })',
    'const slow = tools.fixture_read({ id: "hold.txt" })',
    'const write = tools.edit_workspace_file({ path: "target.txt", version: target.version, oldText: "base", newText: "changed" })',
    'const results = await Promise.all([slow, write])',
    'return results',
  ].join('\n')
  const approvals = []
  const requests = []
  const model = singleCallModel(requests, { code, timeoutMs: queuedTimeoutMs, description: 'queue a write behind a slow read' })
  await withActive(
    ws,
    'write-queued-timeout-turn',
    model,
    {
      operatorTools,
      requestApproval: async (nestedCall, _ctx, effect) => {
        approvals.push({ name: nestedCall.name, effect })
        return 'allow'
      },
    },
    async (run) => {
      await run.submit('write-queued-timeout-input', 'Time out with a queued write.', model, true, undefined, undefined, 'ask-changes')
      const record = await expectBlockedRead(run, 'write-queued-timeout-input', held)
      expect(record).toMatchObject({ status: 'cancelled', reason: 'timeout', partial: true })
      expect(record.calls.map((entry) => [entry.tool, entry.status, entry.dispatched, entry.handlerInvoked, entry.started, entry.outcome.kind, entry.outcome.dispatched, entry.outcome.reason])).toEqual([
        ['fixture_read', 'settled', true, true, true, 'success', undefined, undefined],
        ['fixture_read', 'abandoned', true, true, true, 'abandoned', true, 'timeout'],
        ['edit_workspace_file', 'settled', true, false, false, 'cancelled', undefined, 'timeout'],
      ])
      // No approval question was ever asked for the barrier-blocked write.
      expect(approvals).toEqual([{ name: 'run_code', effect: 'write' }])
      // Exercise a fresh worker while the abandoned handler is still blocked.
      // The follow-up uses the ordinary 5s allowance instead of the fault budget.
      const follow = singleCallModel([], { code: 'const r = await tools.fixture_read({ id: "target.txt" }); return r.content' })
      try {
        await run.submit('write-queued-timeout-followup', 'Read again.', follow, true, undefined, undefined, 'ask-changes')
        expect((await run.session.settled('write-queued-timeout-followup')).status).toBe('completed')
        const followFact = toolFacts(run).filter((fact) => fact.type === 'tool/result').at(-1)
        expect(followFact.errorCode).toBeUndefined()
        expect(readRecordedPtcRun(followFact.content)).toMatchObject({ status: 'completed', value: 'base\n' })
      } finally { held.release.resolve() }
      const settledCount = run.session.eventsAfter(0).length
      // Releasing the slow read after abandonment is late; the queued write never launches.
      await held.returned.promise
      await tick()
      expect(run.session.eventsAfter(0)).toHaveLength(settledCount)
      const durable = readRecordedPtcRun(toolFacts(run).find((fact) => fact.type === 'tool/result').content)
      expect(durable).toEqual(record)
      // The scheduler acknowledged the cancellation before invoking the handler.
      expect(durable.calls[2]).toMatchObject({ tool: 'edit_workspace_file', status: 'settled', dispatched: true,
        handlerInvoked: false, started: false, notStarted: true, errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH' })
      expect(await readFile(path.join(folder, 'target.txt'), 'utf8')).toBe('base\n')
      expect(editExecute).not.toHaveBeenCalled()
    },
  )
}, 30000)

it('cancels a write awaiting per-call approval, keeps partial truth, and ignores a late allow', async () => {
  const { folder, home } = await setup('write-cancel')
  await writeFile(path.join(folder, 'target.txt'), 'base\n')
  const ws = await localWorkspace(folder, {
    home,
    ptc: {
      tools: ['read_file'],
      writeTools: ['edit_workspace_file'],
      execution: { timeoutMs: 5000 },
      maxTimeoutMs: 5000,
    },
  })
  onTestFinished(() => ws.close())
  const code = [
    'const target = await tools.read_file({ path: "target.txt" })',
    'const result = await tools.edit_workspace_file({ path: "target.txt", version: target.version, oldText: "base", newText: "changed" })',
    'return result',
  ].join('\n')
  const heldApproval = gate()
  const approvals = []
  const requestApproval = async (nestedCall, _ctx, effect) => {
    approvals.push({ name: nestedCall.name, effect })
    if (nestedCall.name === 'edit_workspace_file') {
      heldApproval.started.resolve()
      await heldApproval.release.promise
    }
    return 'allow'
  }
  const requests = []
  const model = singleCallModel(requests, { code })
  await withActive(
    ws,
    'write-cancel-turn',
    model,
    { operatorTools: () => ws.workspaceChatTools(), requestApproval },
    async (run) => {
      await run.submit('write-cancel-input', 'Cancel while the write waits for approval.', model, true, undefined, undefined, 'ask-changes')
      await heldApproval.started.promise
      const cancelState = await run.session.cancel('write-cancel-input')
      expect(['stopped', 'cancelled']).toContain(cancelState.status)
      expect(['stopped', 'cancelled']).toContain((await run.session.settled('write-cancel-input')).status)
      const facts = toolFacts(run)
      const resultFact = facts.find((fact) => fact.type === 'tool/result')
      expect(resultFact.errorCode).toBe('PTC_RUN_CANCELLED')
      const record = readRecordedPtcRun(resultFact.content)
      expect(record).toMatchObject({ status: 'cancelled', reason: 'cancelled', partial: true })
      expect(record.calls.find(c => c.tool === 'edit_workspace_file')).toMatchObject({
        notStarted: true, errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH',
      })
      expect(record.calls.map((entry) => [entry.tool, entry.status, entry.dispatched, entry.handlerInvoked, entry.started, entry.outcome.kind, entry.outcome.dispatched, entry.outcome.reason])).toEqual([
        ['read_file', 'settled', true, true, true, 'success', undefined, undefined],
        ['edit_workspace_file', 'abandoned', true, true, false, 'abandoned', true, 'cancelled'],
      ])
      expect(record.calls[0].outcome.kind).toBe('success')
      const beforeLate = run.session.eventsAfter(0).length
      // A late 'allow' after cancellation must never write the file or alter the durable record.
      heldApproval.release.resolve()
      await tick()
      await new Promise((resolve) => setTimeout(resolve, 80))
      expect(run.session.eventsAfter(0)).toHaveLength(beforeLate)
      expect(readRecordedPtcRun(toolFacts(run).find((fact) => fact.type === 'tool/result').content)).toEqual(record)
      expect(await readFile(path.join(folder, 'target.txt'), 'utf8')).toBe('base\n')
      const followRequests = []
      const follow = followupModel(followRequests)
      await run.submit('write-cancel-followup', 'Continue after the cancelled write.', follow, true)
      expect((await run.session.settled('write-cancel-followup')).status).toBe('completed')
      expect(followRequests).toHaveLength(1)
    },
  )
  expect(approvals).toEqual([
    { name: 'run_code', effect: 'write' },
    { name: 'edit_workspace_file', effect: 'write' },
  ])
})

it('replays recorded write runs from a reopened workspace without executing the guest or any write handler', async () => {
  const { folder, home } = await setup('write-replay')
  const first = await localWorkspace(folder, {
    home,
    ptc: {
      tools: ['read_file'],
      writeTools: ['create_workspace_file', 'edit_workspace_file'],
      execution: { timeoutMs: 5000 },
      maxTimeoutMs: 5000,
    },
  })
  const code = [
    'const created = await tools.create_workspace_file({ path: "replayed.txt", content: "before\\n" })',
    'const edited = await tools.edit_workspace_file({ path: "replayed.txt", version: created.version, oldText: "before", newText: "after" })',
    'return { created, edited }',
  ].join('\n')
  let recorded
  let originalContent
  let firstApprovals = 0
  try {
    const requests = []
    const model = singleCallModel(requests, { code, description: 'replay real writes' })
    const requestApproval = async () => {
      firstApprovals += 1
      return 'allow'
    }
    await withActive(
      first,
      'write-replay-turn',
      model,
      { operatorTools: () => first.workspaceChatTools(), requestApproval },
      async (run) => {
        await run.submit('write-replay-input', 'Write once.', model, true, undefined, undefined, 'ask-all')
        expect((await run.session.settled('write-replay-input')).status).toBe('completed')
        const resultFact = toolFacts(run).find((fact) => fact.type === 'tool/result')
        originalContent = resultFact.content
        recorded = readRecordedPtcRun(originalContent)
        expect(recorded).toMatchObject({ status: 'completed', value: { created: { path: 'replayed.txt' }, edited: { path: 'replayed.txt', line: 1 } } })
        expect(recorded.calls.map((entry) => [entry.tool, entry.outcome.kind, entry.handlerInvoked])).toEqual([
          ['create_workspace_file', 'success', true],
          ['edit_workspace_file', 'success', true],
        ])
      },
    )
  } finally {
    await first.close()
  }
  expect(firstApprovals).toBe(3)
  expect(await readFile(path.join(folder, 'replayed.txt'), 'utf8')).toBe('after\n')
  const invoked = vi.fn()
  const second = await localWorkspace(folder, {
    home,
    ptc: { tools: ['read_file'], execution: { timeoutMs: 5000 }, maxTimeoutMs: 5000 },
  })
  try {
    const operatorTools = () =>
      second.workspaceChatTools().map((tool) => ({
        ...tool,
        async execute(args, ctx) {
          invoked(tool.definition.name)
          return await tool.execute(args, ctx)
        },
      }))
    const requestApproval = vi.fn(async () => 'allow')
    const requests = []
    const model = followupModel(requests)
    await withActive(second, 'write-replay-turn', model, { operatorTools, requestApproval }, async (run) => {
      await run.submit('write-replay-followup', 'What did the earlier program write?', model, true)
      expect((await run.session.settled('write-replay-followup')).status).toBe('completed')
      const facts = toolFacts(run)
      const resultFact = facts.find((fact) => fact.type === 'tool/result')
      expect(resultFact.content).toBe(originalContent)
      const requestFact = facts.find((fact) => fact.type === 'tool/request')
      expect(JSON.parse(requestFact.calls[0].argumentsJson)).toEqual({ code, description: 'replay real writes' })
    }, true)
    const replayedMessages = toolMessages(requests[0])
    expect(replayedMessages).toHaveLength(1)
    expect(replayedMessages[0]).toMatchObject({ callId: 'ptc-call-1', role: 'tool' })
    expect(replayedMessages[0].content).toBe(originalContent)
    expect(readRecordedPtcRun(replayedMessages[0].content)).toEqual(recorded)
    expect(requestApproval).not.toHaveBeenCalled()
  } finally {
    await second.close()
  }
  expect(invoked).not.toHaveBeenCalled()
  expect(await readFile(path.join(folder, 'replayed.txt'), 'utf8')).toBe('after\n')
})

it('keeps live tool allowlists authoritative: a filtered or non-live nested write never executes', async () => {
  const { folder, home } = await setup('write-filter')
  await writeFile(path.join(folder, 'target.txt'), 'base\n')
  const ws = await localWorkspace(folder, {
    home,
    ptc: {
      tools: ['read_file'],
      writeTools: ['edit_workspace_file'],
      execution: { timeoutMs: 5000 },
      maxTimeoutMs: 5000,
    },
  })
  onTestFinished(() => ws.close())
  const editCalls = vi.fn()
  const operatorTools = () =>
    ws.workspaceChatTools().map((tool) => ({
      ...tool,
      async execute(args, ctx) {
        if (tool.definition.name === 'edit_workspace_file') editCalls(args)
        return await tool.execute(args, ctx)
      },
    }))
  // toolFilter is the host's role/allowlist boundary; it removes edit_workspace_file
  // even though the PTC descriptor was explicitly opted in.
  const toolFilter = (tool) => tool.definition.name !== 'edit_workspace_file'
  const code = [
    'const target = await tools.read_file({ path: "target.txt" })',
    'let failure',
    'try { await tools.edit_workspace_file({ path: "target.txt", version: target.version, oldText: "base", newText: "changed" }) } catch (error) { failure = { code: error.code, message: error.message } }',
    'return { failure }',
  ].join('\n')
  const requests = []
  const model = singleCallModel(requests, { code })
  await withActive(
    ws,
    'write-filter-turn',
    model,
    {
      operatorTools,
      toolFilter,
      requestApproval: async () => 'allow',
    },
    async (run) => {
      await run.submit('write-filter-input', 'Try a filtered write.', model, true, undefined, undefined, 'ask-changes')
      expect((await run.session.settled('write-filter-input')).status).toBe('completed')
      const record = readRecordedPtcRun(toolFacts(run).find((fact) => fact.type === 'tool/result').content)
      expect(record.status).toBe('completed')
      expect(record.value.failure).toMatchObject({ code: 'tool-error', message: expect.stringContaining('TOOL_UNAVAILABLE') })
      expect(record.calls.map((entry) => [entry.tool, entry.outcome.kind])).toEqual([
        ['read_file', 'success'],
        ['edit_workspace_file', 'error'],
      ])
      expect(await readFile(path.join(folder, 'target.txt'), 'utf8')).toBe('base\n')
    },
  )
  expect(editCalls).not.toHaveBeenCalled()
})

it('persists a real read/write PTC run in an independent journal and replays it after reopen without execution', async () => {
  const { folder, home } = await setup('f3-pass')
  const first = await localWorkspace(folder, {
    home,
    ptc: {
      tools: ['read_file'],
      writeTools: ['create_workspace_file', 'edit_workspace_file'],
      limits: { maxCalls: 8 },
      execution: { timeoutMs: 5000 },
      maxTimeoutMs: 5000,
    },
  })
  const code = [
    'const journalSourceOnly = "F3-JOURNAL-SOURCE-MARKER-9f1c"',
    'const created = await tools.create_workspace_file({ path: "journal.txt", content: "alpha\\nbeta\\n" })',
    'const edited = await tools.edit_workspace_file({ path: "journal.txt", version: created.version, oldText: "beta", newText: "BETA" })',
    'const read = await tools.read_file({ path: "journal.txt" })',
    'return { created, edited, content: read.content }',
  ].join('\n')
  const sessionId = 'f3-pass'
  let birth
  let recorded
  let originalContent
  let resultFact
  try {
    const requests = []
    const model = singleCallModel(requests, { code, description: 'F3 persisted read/write' })
    await withActive(
      first,
      sessionId,
      model,
      {
        operatorTools: () => first.workspaceChatTools(),
        requestApproval: async () => 'allow',
      },
      async (run, log) => {
        birth = log.records()[0].digest
        await run.submit('f3-pass-input', 'Run and record the program.', model, true, undefined, undefined, 'ask-all')
        expect((await run.session.settled('f3-pass-input')).status).toBe('completed')
        const facts = toolFacts(run)
        resultFact = facts.find((fact) => fact.type === 'tool/result')
        expect(resultFact.errorCode).toBeUndefined()
        originalContent = resultFact.content
        recorded = readRecordedPtcRun(originalContent)
        expect(recorded).toMatchObject({
          status: 'completed',
          partial: false,
          value: {
            created: { path: 'journal.txt', totalBytes: 11 },
            edited: { path: 'journal.txt', totalBytes: 11, line: 2 },
            content: 'alpha\nBETA\n',
          },
        })
        expect(recorded.recording).toBeUndefined()
        const journal = first.ptcRuns(sessionId, birth)
        expect(journal.header).toEqual({ kind: PTC_RUN_JOURNAL_KIND, schema: 1, sessionId, birth })
        const entries = await journal.list()
        expect(entries).toHaveLength(1)
        const [entry] = entries
        expect(entry).toMatchObject({
          version: 1,
          kind: 'ih-neo/ptc-run',
          binding: {
            sessionId,
            birth,
            inputId: 'f3-pass-input',
            start: resultFact.start,
            request: resultFact.request,
            callId: 'ptc-call-1',
            runId: recorded.runId,
            scriptDigest: recorded.scriptDigest,
            scriptBytes: recorded.scriptBytes,
            descriptorDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
            tools: ['read_file', 'create_workspace_file', 'edit_workspace_file'],
          },
        })
        expect(entry.result).toEqual(recorded)
        expect(await journal.read(recorded.runId)).toEqual(entry)
        expect(await journal.replay(recorded.runId)).toEqual(recorded)
        expect(await journal.read('run-absent')).toBeNull()
        expect(await journal.replay('run-absent')).toBeNull()
        // Nested calls stay out of top-level core facts; journal is additional evidence.
        expect(facts.filter((fact) => fact.type === 'tool/request')).toHaveLength(1)
        expect(facts.filter((fact) => fact.type === 'tool/approval')).toHaveLength(1)
        expect(facts.filter((fact) => fact.type === 'tool/result')).toHaveLength(1)
      },
    )
  } finally {
    await first.close()
  }
  expect(birth).toMatch(/^[a-f0-9]{64}$/)
  expect(await readFile(path.join(folder, 'journal.txt'), 'utf8')).toBe('alpha\nBETA\n')
  // The independent commit-log stores digest/size and bounded nested evidence, never script source.
  const journalFiles = await filesUnder(path.join(home, 'ptc-runs'))
  expect(journalFiles.some((file) => file.endsWith('.jsonl'))).toBe(true)
  const raw = (await Promise.all(journalFiles.map((file) => readFile(file, 'utf8')))).join('\n')
  expect(raw).toContain(recorded.runId)
  expect(raw).toContain(canonicalPtcRunRecord(recorded).scriptDigest)
  expect(raw).not.toContain('F3-JOURNAL-SOURCE-MARKER-9f1c')
  expect(raw).not.toContain('journalSourceOnly')
  // Reopen the workspace without any PTC option: pure journal reads and outer
  // history replay need no runtime or handler execution and return same outcomes.
  const second = await localWorkspace(folder, { home })
  try {
    const reopened = second.ptcRuns(sessionId, birth)
    expect(await reopened.list()).toEqual([entryFrom(recorded, resultFact, birth)])
    expect(await reopened.read(recorded.runId)).toEqual(entryFrom(recorded, resultFact, birth))
    expect(await reopened.replay(recorded.runId)).toEqual(recorded)
    const requests = []
    const follow = followupModel(requests)
    const replayedHandler = vi.fn()
    const operatorTools = () =>
      second.workspaceChatTools().map((tool) => ({
        ...tool,
        async execute(args, ctx) {
          replayedHandler(tool.definition.name)
          return await tool.execute(args, ctx)
        },
      }))
    await withActive(second, sessionId, follow, { operatorTools }, async (run) => {
      await run.submit('f3-pass-followup', 'What did the recorded program return?', follow, true)
      expect((await run.session.settled('f3-pass-followup')).status).toBe('completed')
      const replayed = toolMessages(requests[0]).at(-1)
      expect(replayed).toMatchObject({ callId: 'ptc-call-1', role: 'tool' })
      expect(replayed.content).toBe(originalContent)
      expect(readRecordedPtcRun(replayed.content)).toEqual(recorded)
    }, true)
    expect(replayedHandler).not.toHaveBeenCalled()
    expect(await readFile(path.join(folder, 'journal.txt'), 'utf8')).toBe('alpha\nBETA\n')
  } finally {
    await second.close()
  }
})

function entryFrom(record, fact, birth, sessionId = 'f3-pass', inputId = 'f3-pass-input') {
  return {
    version: 1,
    kind: 'ih-neo/ptc-run',
    binding: {
      sessionId,
      inputId,
      start: fact.start,
      request: fact.request,
      callId: 'ptc-call-1',
      descriptorDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      tools: ['read_file', 'create_workspace_file', 'edit_workspace_file'],
      birth,
      runId: record.runId,
      scriptDigest: record.scriptDigest,
      scriptBytes: record.scriptBytes,
    },
    result: record,
  }
}

it('journals timeout, cancel and approval-denied outcomes truthfully without rollback or late changes', async () => {
  const { folder, home } = await setup('f3-outcomes')
  await writeFile(path.join(folder, 'target.txt'), 'one\n')
  await writeFile(path.join(folder, 'hold.txt'), 'hold\n')
  const heldRead = gate()
  const realRead = await workspaceReadTool(folder)
  const fixture = fixturePackage({ read: blockFixtureRead(realRead, heldRead) })
  const ws = await localWorkspace(folder, {
    home,
    toolPackages: [fixture.pkg],
    ptc: {
      tools: ['read_file', 'fixture_read'],
      writeTools: ['edit_workspace_file'],
      limits: { maxCalls: 12 },
      execution: { timeoutMs: 5000 },
      maxTimeoutMs: 5000,
    },
  })
  onTestFinished(() => ws.close())

  // Approval-denied write: recorded with a denied receipt and no target call.
  const denyCode = [
    'const target = await tools.read_file({ path: "target.txt" })',
    'let caught',
    'try { await tools.edit_workspace_file({ path: "target.txt", version: target.version, oldText: "one", newText: "two" }) } catch (error) { caught = error.code }',
    'const after = await tools.read_file({ path: "target.txt" })',
    'return { caught, content: after.content }',
  ].join('\n')
  const denyApprovals = []
  const denyModel = singleCallModel([], { code: denyCode })
  await withActive(
    ws,
    'f3-deny',
    denyModel,
    {
      operatorTools: () => ws.workspaceChatTools(),
      requestApproval: async (nestedCall, _ctx, effect) => {
        denyApprovals.push([nestedCall.name, effect])
        return nestedCall.name === 'edit_workspace_file' ? 'deny' : 'allow'
      },
    },
    async (run, log) => {
      const birth = log.records()[0].digest
      await run.submit('f3-deny-input', 'Deny the write.', denyModel, true, undefined, undefined, 'ask-changes')
      expect((await run.session.settled('f3-deny-input')).status).toBe('completed')
      const facts = toolFacts(run)
      const resultFact = facts.find((fact) => fact.type === 'tool/result')
      const record = readRecordedPtcRun(resultFact.content)
      expect(record).toMatchObject({
        status: 'completed',
        partial: false,
        value: { caught: 'denied', content: 'one\n' },
      })
      expect(record.calls.map((call) => [call.tool, call.status, call.outcome.kind, call.handlerInvoked])).toEqual([
        ['read_file', 'settled', 'success', true],
        ['edit_workspace_file', 'settled', 'denied', true],
        ['read_file', 'settled', 'success', true],
      ])
      const journal = ws.ptcRuns('f3-deny', birth)
      const entry = await journal.read(record.runId)
      expect(entry.result).toEqual(record)
      expect(entry.binding).toMatchObject({ sessionId: 'f3-deny', birth, inputId: 'f3-deny-input', callId: 'ptc-call-1', request: resultFact.request, start: resultFact.start })
      expect(await journal.replay(record.runId)).toEqual(record)
      expect(await readFile(path.join(folder, 'target.txt'), 'utf8')).toBe('one\n')
    },
  )
  expect(denyApprovals).toEqual([
    ['run_code', 'write'],
    ['edit_workspace_file', 'write'],
  ])

  // Timeout with a write queued behind a running read: partial truth preserved.
  const timeoutCode = [
    'const target = await tools.fixture_read({ id: "target.txt" })',
    'const slow = tools.fixture_read({ id: "hold.txt" })',
    'const write = tools.edit_workspace_file({ path: "target.txt", version: target.version, oldText: "one", newText: "two" })',
    'return await Promise.all([slow, write])',
  ].join('\n')
  const timeoutModel = singleCallModel([], { code: timeoutCode, timeoutMs: queuedTimeoutMs, description: 'F3 timeout' })
  await withActive(
    ws,
    'f3-timeout',
    timeoutModel,
    {
      operatorTools: () => ws.workspaceChatTools(),
      requestApproval: async () => 'allow',
    },
    async (run, log) => {
      const birth = log.records()[0].digest
      await run.submit('f3-timeout-input', 'Timeout the program.', timeoutModel, true, undefined, undefined, 'ask-changes')
      const record = await expectBlockedRead(run, 'f3-timeout-input', heldRead)
      expect(record).toMatchObject({ status: 'cancelled', reason: 'timeout', partial: true })
      expect(record.calls.map((call) => [call.tool, call.status, call.dispatched, call.handlerInvoked, call.started, call.outcome.kind])).toEqual([
        ['fixture_read', 'settled', true, true, true, 'success'],
        ['fixture_read', 'abandoned', true, true, true, 'abandoned'],
        ['edit_workspace_file', 'settled', true, false, false, 'cancelled'],
      ])
      expect(record.calls[2]).toMatchObject({ notStarted: true, errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH' })
      const journal = ws.ptcRuns('f3-timeout', birth)
      const entry = await journal.read(record.runId)
      expect(entry.result).toEqual(record)
      expect(entry.binding).toMatchObject({ sessionId: 'f3-timeout', birth, inputId: 'f3-timeout-input', callId: 'ptc-call-1' })
      heldRead.release.resolve()
      await heldRead.returned.promise
      await tick()
      expect(await journal.replay(record.runId)).toEqual(record)
      expect(await readFile(path.join(folder, 'target.txt'), 'utf8')).toBe('one\n')
    },
  )

  // Cancel while awaiting per-call approval: recorded abandoned/partial, late allow ignored.
  const heldApproval = gate()
  const cancelCode = [
    'const target = await tools.read_file({ path: "target.txt" })',
    'return await tools.edit_workspace_file({ path: "target.txt", version: target.version, oldText: "one", newText: "two" })',
  ].join('\n')
  const cancelModel = singleCallModel([], { code: cancelCode })
  let cancelBirth
  let cancelJournal
  let cancelRecord
  await withActive(
    ws,
    'f3-cancel',
    cancelModel,
    {
      operatorTools: () => ws.workspaceChatTools(),
      requestApproval: async (nestedCall) => {
        if (nestedCall.name === 'edit_workspace_file') {
          heldApproval.started.resolve()
          await heldApproval.release.promise
        }
        return 'allow'
      },
    },
    async (run, log) => {
      cancelBirth = log.records()[0].digest
      await run.submit('f3-cancel-input', 'Cancel the write.', cancelModel, true, undefined, undefined, 'ask-changes')
      await heldApproval.started.promise
      expect(['stopped', 'cancelled']).toContain((await run.session.cancel('f3-cancel-input')).status)
      expect(['stopped', 'cancelled']).toContain((await run.session.settled('f3-cancel-input')).status)
      const resultFact = toolFacts(run).find((fact) => fact.type === 'tool/result')
      expect(resultFact.errorCode).toBe('PTC_RUN_CANCELLED')
      cancelRecord = readRecordedPtcRun(resultFact.content)
      expect(cancelRecord).toMatchObject({ status: 'cancelled', reason: 'cancelled', partial: true })
      expect(cancelRecord.calls.map((call) => [call.tool, call.status, call.handlerInvoked, call.outcome.kind])).toEqual([
        ['read_file', 'settled', true, 'success'],
        ['edit_workspace_file', 'abandoned', true, 'abandoned'],
      ])
      cancelJournal = ws.ptcRuns('f3-cancel', cancelBirth)
      const entry = await cancelJournal.read(cancelRecord.runId)
      expect(entry.result).toEqual(cancelRecord)
      expect(entry.binding).toMatchObject({ sessionId: 'f3-cancel', birth: cancelBirth, inputId: 'f3-cancel-input', callId: 'ptc-call-1' })
      heldApproval.release.resolve()
      await tick()
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(await cancelJournal.replay(cancelRecord.runId)).toEqual(cancelRecord)
      expect(await readFile(path.join(folder, 'target.txt'), 'utf8')).toBe('one\n')
    },
  )
  expect(cancelRecord).toBeTruthy()
}, 30000)

it('replays pre-dispatch cancellations from older journals without changing their bytes or accepting new contradictions', async () => {
  const { root, folder, home } = await setup('old-dispatch')
  const ws = await localWorkspace(folder, { home })
  onTestFinished(() => ws.close())
  const sessionId = 'historical', birth = 'a'.repeat(64)
  const journalRoot = path.join(root, 'evidence')
  const metadata = { sessionId, inputId: 'input', start: 1, request: 2, callId: 'outer',
    descriptorDigest: 'sha256:' + '2'.repeat(64), tools: ['get_goal'] }
  const legacy = {
    type: 'ptc/run', version: 1, runId: 'old', scriptDigest: 'sha256:' + '1'.repeat(64), scriptBytes: 42,
    status: 'cancelled', reason: 'cancelled', partial: true, calls: [{
      callId: 'c2', tool: 'get_goal', args: {}, effect: 'read', concurrencySafe: true,
      status: 'abandoned', dispatched: true, handlerInvoked: true, started: true, ignoredSettlement: false,
      outcome: { kind: 'abandoned', dispatched: true, reason: 'cancelled' },
      notStarted: true, errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH',
    }],
  }
  const binding = { ...metadata, birth, runId: legacy.runId, scriptDigest: legacy.scriptDigest, scriptBytes: 42 }
  const raw = featureJournal(ws.storage, journalRoot, birth, { kind: PTC_RUN_JOURNAL_KIND, schema: 1, sessionId, birth })
  await raw.append(0, { version: 1, kind: 'ih-neo/ptc-run', result: legacy, binding })
  const file = (await filesUnder(journalRoot)).find(name => name.endsWith('.jsonl'))
  const bytes = await readFile(file, 'utf8')
  const reopen = () => createPtcRunJournal(ws.storage, journalRoot, sessionId, birth, ws.assertWorkspace)
  expect(await reopen().replay('old')).toEqual(legacy)
  await reopen().append(legacy, metadata)
  const fresh = { ...legacy, runId: 'new' }
  await expect(reopen().append(fresh, metadata)).rejects.toMatchObject({ code: 'PTC_RUN_JOURNAL_INVALID' })
  expect(await readFile(file, 'utf8')).toBe(bytes)
  const corrected = { ...fresh, calls: [{ ...legacy.calls[0], started: false }] }
  await reopen().append(corrected, { ...metadata, request: 3 })
  expect(await reopen().replay('new')).toEqual(corrected)
  expect(await reopen().replay('old')).toEqual(legacy)
  expect((await readFile(file, 'utf8')).startsWith(bytes)).toBe(true)
})

it('enforces idempotent exact append, conflict rejection and fail-closed tamper/identity checks in the run journal', async () => {
  const { root, folder, home } = await setup('f3-journal')
  const ws = await localWorkspace(folder, { home })
  onTestFinished(() => ws.close())
  const journalRoot = path.join(root, 'ptc-evidence-root')
  const sessionId = 'f3-module-session'
  const birth = 'b'.repeat(64)
  const metadata = {
    sessionId,
    inputId: 'input-1',
    start: 1,
    request: 0,
    callId: 'outer-call-1',
    descriptorDigest: 'sha256:' + '2'.repeat(64),
    tools: ['read_file', 'edit_workspace_file'],
  }
  const record = (overrides = {}) => ({
    type: 'ptc/run',
    version: 1,
    runId: 'run-f3-unit-1',
    scriptDigest: 'sha256:' + '1'.repeat(64),
    scriptBytes: 42,
    status: 'completed',
    value: { ok: true },
    partial: false,
    calls: [
      {
        callId: 'c1',
        tool: 'read_file',
        args: { path: 'a.txt' },
        effect: 'read',
        concurrencySafe: true,
        status: 'settled',
        dispatched: true,
        outcome: { kind: 'success', value: { content: 'hi' } },
        ignoredSettlement: false,
        handlerInvoked: true,
        started: true,
      },
    ],
    ...overrides,
  })
  const journal = createPtcRunJournal(ws.storage, journalRoot, sessionId, birth, ws.assertWorkspace)
  const firstEntry = await journal.append(record(), metadata)
  expect(firstEntry).toMatchObject({
    version: 1,
    kind: 'ih-neo/ptc-run',
    binding: { sessionId, birth, inputId: 'input-1', callId: 'outer-call-1', runId: 'run-f3-unit-1', scriptDigest: record().scriptDigest, scriptBytes: 42, descriptorDigest: metadata.descriptorDigest, tools: metadata.tools },
    result: record(),
  })
  // Same runId + canonically identical record/metadata is idempotent and writes no second row.
  const duplicate = await journal.append(record({ calls: [{ ...record().calls[0], args: { path: 'a.txt' } }] }), { ...metadata, tools: [...metadata.tools] })
  expect(duplicate).toEqual(firstEntry)
  expect(await journal.list()).toHaveLength(1)
  const storedFiles = await filesUnder(journalRoot)
  const storedFile = storedFiles.find((file) => file.endsWith('.jsonl'))
  expect(storedFile).toBeTruthy()
  expect((await readFile(storedFile, 'utf8')).trimEnd().split('\n')).toHaveLength(2)
  // Same runId with any changed evidence is rejected and never overwrites the first row.
  for (const [changedRecord, changedMeta] of [
    [record({ value: { ok: false } }), metadata],
    [record({ partial: true }), metadata],
    [record({ runId: 'run-f3-unit-1', value: { ok: true } }), { ...metadata, inputId: 'input-2' }],
    [record({ runId: 'run-f3-unit-1', value: { ok: true } }), { ...metadata, descriptorDigest: 'sha256:' + '3'.repeat(64) }],
  ]) {
    await expect(journal.append(changedRecord, changedMeta)).rejects.toMatchObject({ code: 'PTC_RUN_JOURNAL_CONFLICT' })
  }
  // Invalid canonical records/metadata are rejected before touching the journal.
  for (const [badRecord, badMeta] of [
    [record({ runId: 'run-invalid' }), { ...metadata, sessionId: 'other-session' }],
    [{ ...record({ runId: 'run-invalid' }), extra: true }, metadata],
    [{ ...record({ runId: 'run-invalid' }), calls: [{ ...record().calls[0], handlerInvoked: false, started: true }] }, metadata],
    [{ ...record({ runId: 'run-invalid' }), calls: [{ ...record().calls[0], started: false }] }, metadata],
    [{ ...record({ runId: 'run-invalid' }), calls: [{ ...record().calls[0], started: null }] }, metadata],
    [{ ...record({ runId: 'run-invalid' }), calls: [{ ...record().calls[0], outcome: { kind: 'denied', extra: true } }] }, metadata],
    [{ ...record({ runId: 'run-invalid' }), status: 'failed', error: { code: 'bad', message: 'x' } }, metadata],
    [record({ runId: 'run-invalid', calls: [{ ...record().calls[0], outcome: { kind: 'success', value: { n: Infinity } } }] }), metadata],
    [record({ runId: 'run-invalid' }), { ...metadata, callId: 'bad id' }],
    [record({ runId: 'run-invalid' }), { ...metadata, tools: [] }],
  ]) {
    await expect(journal.append(badRecord, badMeta)).rejects.toMatchObject({ code: 'PTC_RUN_JOURNAL_INVALID' })
  }
  expect(await journal.list()).toEqual([firstEntry])

  // A structurally valid commit-log row with invalid canonical evidence fails closed.
  const rootBadRow = path.join(root, 'ptc-bad-row')
  const raw = featureJournal(ws.storage, rootBadRow, birth, { kind: PTC_RUN_JOURNAL_KIND, schema: 1, sessionId, birth })
  await raw.append(0, { version: 1, kind: 'ih-neo/ptc-run', binding: {}, result: { type: 'ptc/run' } })
  await expect(createPtcRunJournal(ws.storage, rootBadRow, sessionId, birth, ws.assertWorkspace).list()).rejects.toMatchObject({ code: 'PTC_RUN_JOURNAL_INVALID' })

  // Valid commit-log checksum but a header bound to another birth is rejected.
  const rootWrongBirth = path.join(root, 'ptc-wrong-birth')
  const wrongBirth = 'c'.repeat(64)
  const rawWrong = featureJournal(ws.storage, rootWrongBirth, birth, { kind: PTC_RUN_JOURNAL_KIND, schema: 1, sessionId, birth: wrongBirth })
  await rawWrong.append(0, { version: 1 })
  await expect(createPtcRunJournal(ws.storage, rootWrongBirth, sessionId, birth, ws.assertWorkspace).list()).rejects.toMatchObject({ code: 'FEATURE_JOURNAL_INVALID' })
  await expect(createPtcRunJournal(ws.storage, rootWrongBirth, 'other-session', birth, ws.assertWorkspace).list()).rejects.toMatchObject({ code: 'FEATURE_JOURNAL_INVALID' })
  // Wrong session/birth arguments cannot append over or read an existing bound journal.
  await expect(createPtcRunJournal(ws.storage, journalRoot, 'other-session', birth, ws.assertWorkspace).list()).rejects.toMatchObject({ code: 'FEATURE_JOURNAL_INVALID' })
  await expect(
    createPtcRunJournal(ws.storage, journalRoot, 'other-session', birth, ws.assertWorkspace).append(
      record({ runId: 'run-other' }),
      { ...metadata, sessionId: 'other-session' },
    ),
  ).rejects.toMatchObject({ code: 'FEATURE_JOURNAL_INVALID' })

  // Raw row tampering (payload changed without a valid commit-log digest) fails closed.
  const tamperRoot = path.join(root, 'ptc-tampered')
  const tampered = createPtcRunJournal(ws.storage, tamperRoot, sessionId, birth, ws.assertWorkspace)
  await tampered.append(record({ runId: 'run-f3-tamper', value: { ok: true } }), metadata)
  const tamperFile = (await filesUnder(tamperRoot)).find((file) => file.endsWith('.jsonl'))
  const lines = (await readFile(tamperFile, 'utf8')).trimEnd().split('\n')
  expect(lines).toHaveLength(2)
  expect(lines[1]).toContain('"ok":true')
  await writeFile(tamperFile, [lines[0], lines[1].replace('"ok":true', '"ok":false'), ''].join('\n'))
  await expect(tampered.list()).rejects.toThrow()
  await expect(tampered.read('run-f3-tamper')).rejects.toThrow()
  await expect(tampered.append(record({ runId: 'run-f3-new', value: { ok: true } }), metadata)).rejects.toThrow()
})

it('surfaces PTC_RECORD_UNCONFIRMED when the recorder fails or declines without fabricating success', async () => {
  const definition = {
    name: 'fixture_read',
    description: 'Read a fixture value by identifier.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'string' } },
    },
  }
  const fixtureTool = {
    definition,
    effect: 'read',
    concurrencySafe: true,
    requiresLiveAdmission: false,
    async execute() {
      throw new Error('nested target handler must not run in this adapter-level test')
    },
  }
  const config = normalizePtcConfig({ tools: ['fixture_read'], execution: { timeoutMs: 5000 }, maxTimeoutMs: 5000 })
  const createRuntime = await loadPtcQuickJsRuntime()
  const context = (invokeNestedTool) => ({
    signal: new AbortController().signal,
    sessionId: 'f3-recorder-session',
    inputId: 'f3-recorder-input',
    start: 7,
    request: 3,
    callId: 'outer-recorder-call',
    invokeNestedTool,
  })
  const nestedResult = async (call, { signal } = {}) => {
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(call.name).toBe('fixture_read')
    expect(JSON.parse(call.argumentsJson)).toEqual({ id: 'alpha' })
    return { content: JSON.stringify({ id: 'alpha', ok: true }) }
  }
  const code = 'const value = await tools.fixture_read({ id: "alpha" }); return { value: value.ok }'
  let captured
  const failing = createPtcRunCodeTool({
    config,
    createRuntime,
    tools: [fixtureTool],
    hasDeferred: false,
    recordRun: async (record, metadata) => {
      captured = { record, metadata }
      throw new Error('disk full while recording')
    },
  })
  const output = await failing.tool.execute({ code }, context(nestedResult))
  expect(output.errorCode).toBe('PTC_RECORD_UNCONFIRMED')
  const content = JSON.parse(output.content)
  const { recording, ...runtimeRecord } = content
  expect(recording).toEqual({
    status: 'unconfirmed',
    errorCode: 'PTC_RECORD_UNCONFIRMED',
    message: 'disk full while recording',
  })
  expect(runtimeRecord).toMatchObject({
    type: 'ptc/run',
    version: 1,
    status: 'completed',
    value: { value: true },
    partial: false,
  })
  expect(runtimeRecord.calls).toHaveLength(1)
  expect(runtimeRecord.calls[0]).toMatchObject({
    tool: 'fixture_read',
    args: { id: 'alpha' },
    effect: 'read',
    status: 'settled',
    outcome: { kind: 'success', value: { id: 'alpha', ok: true } },
    handlerInvoked: true,
    started: true,
  })
  // The recorder saw the exact canonical runtime record (without any fabricated recording field).
  expect(captured.record).toEqual(runtimeRecord)
  expect(captured.metadata).toEqual({
    sessionId: 'f3-recorder-session',
    inputId: 'f3-recorder-input',
    start: 7,
    request: 3,
    callId: 'outer-recorder-call',
    descriptorDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    tools: ['fixture_read'],
  })
  // A recorder explicitly returning false is also unconfirmed, never silently accepted.
  const declined = createPtcRunCodeTool({
    config,
    createRuntime,
    tools: [fixtureTool],
    hasDeferred: false,
    recordRun: async () => false,
  })
  const declinedOutput = await declined.tool.execute({ code }, context(nestedResult))
  expect(declinedOutput.errorCode).toBe('PTC_RECORD_UNCONFIRMED')
  expect(JSON.parse(declinedOutput.content).recording).toMatchObject({
    status: 'unconfirmed',
    errorCode: 'PTC_RECORD_UNCONFIRMED',
    message: 'The PTC run could not be durably recorded.',
  })
})

it('creates no PTC run journal for ordinary or unexecuted opt-in workspaces', async () => {
  const { folder, home } = await setup('f3-no-files')
  const ordinary = await localWorkspace(folder, { home })
  try {
    const requests = []
    const model = followupModel(requests)
    await withActive(ordinary, 'f3-ordinary', model, {}, async (run) => {
      await run.submit('f3-ordinary-input', 'Ordinary turn.', model, true)
      expect((await run.session.settled('f3-ordinary-input')).status).toBe('completed')
    })
    await expect(readdir(path.join(home, 'ptc-runs'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await ordinary.close()
  }
  const opted = await localWorkspace(folder, {
    home,
    ptc: { tools: ['read_file'], execution: { timeoutMs: 5000 }, maxTimeoutMs: 5000 },
  })
  try {
    // Passive journal read for a missing journal creates nothing either.
    const birth = 'd'.repeat(64)
    const journal = opted.ptcRuns('f3-unrun', birth)
    expect(await journal.list()).toEqual([])
    expect(await journal.read('run-missing')).toBeNull()
    await expect(readdir(path.join(home, 'ptc-runs'))).rejects.toMatchObject({ code: 'ENOENT' })
    const requests = []
    const model = followupModel(requests)
    await withActive(opted, 'f3-unrun', model, {}, async (run) => {
      await run.submit('f3-unrun-input', 'No PTC run here.', model, true)
      expect((await run.session.settled('f3-unrun-input')).status).toBe('completed')
    })
    await expect(readdir(path.join(home, 'ptc-runs'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await opted.close()
  }
})
