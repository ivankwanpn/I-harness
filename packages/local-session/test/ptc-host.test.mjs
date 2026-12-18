import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { localWorkspace, ptcMode, readRecordedPtcRun, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createBoundedPtcScheduler } from '../src/ptc-host.mjs'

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
  await withActive(ws, 'deny-turn', model, { requestApproval }, async (run) => {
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

it('returns syntax, runtime and stack failures as structured model results without crashing the session', async () => {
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
    ['memory', 'const buffers = []; while (true) { buffers.push(new Uint8Array(1024 * 1024)); }', 'memory-limit'],
  ]
  for (const [name, code, expectedCode] of cases) {
    const requests = []
    const model = singleCallModel(requests, { code })
    await withActive(ws, `error-${name}`, model, {}, async (run) => {
      await run.submit(`error-${name}-input`, `Run ${name}.`, model, true)
      expect((await run.session.settled(`error-${name}-input`)).status).toBe('completed')
      const resultFact = toolFacts(run).find((fact) => fact.type === 'tool/result')
      expect(resultFact.errorCode).toBe('PTC_RUN_FAILED')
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
})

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
})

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
    "  tools.read_file({ path: 'a.txt' }),",
    "  tools.read_file({ path: 'b.txt' }),",
    "  tools.find_files({ query: 'a' }),",
    "  tools.search_text({ pattern: 'needle' }),",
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
