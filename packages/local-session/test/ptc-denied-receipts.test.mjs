import { expect, it, onTestFinished, vi } from 'vitest'
import { openTextSession } from '@ih-neo/core'
import { turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { completedContext } from '../src/completed-inputs.mjs'
import { createPtcRunCodeTool, loadPtcQuickJsRuntime, normalizePtcConfig } from '../src/ptc-host.mjs'
import { callIndex, callReceipt, PTC_CALL, recoverCalls } from '../src/ptc-call-evidence.mjs'
import { canonicalPtcRunRecord, recoverCommittedProgram } from '../src/ptc-runs.mjs'
import { programReceipts } from '../src/ptc-receipts.mjs'

const origin = { kind: 'human' }
const admissionAdvice = 'Check the original receipt and authorization. Do not retry automatically.'
const config = normalizePtcConfig({ mode: 'registry', execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000 })
const tool = (name, effect, execute = async () => ({ content: 'ok' })) => ({
  effect, execute: vi.fn(execute),
  definition: { name, description: name, inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
})
const script = [
  'const caught = []',
  'try { await tools.mutate({}) } catch (e) { caught.push([e.code, e.toolCode]) }',
  'try { await tools.observe({}) } catch (e) { caught.push([e.code, e.toolCode]) }',
  'try { await tools.independent({}) } catch (e) { caught.push([e.code, e.toolCode]) }',
  'inspect(caught)',
].join('\n')

// Real QuickJS, broker, core and evidence projection. Both journals and all
// target operations stay in memory, so a fixture can count actual dispatches.
async function run({ code = script, ask, effectRecovery, mutation, cancel, extraTools = [], storedResult, attestTodo, authorizeEffect, onPresentation } = {}) {
  const sessionId = 'test', birth = 'b'.repeat(64)
  const mutate = tool('mutate', 'write', mutation), observe = tool('observe', 'read')
  mutate.definition.inputSchema.properties.path = { type: 'string' }
  const independent = tool('independent', 'write')
  const outer = { id: 'outer', name: 'run_code', argumentsJson: JSON.stringify({ code }) }
  const journal = [], requests = []
  const snapshot = { entries: [], calls: callIndex(sessionId, birth) }
  const createRuntime = await loadPtcQuickJsRuntime()
  const ready = Promise.withResolvers(), late = Promise.withResolvers()
  const session = await openTextSession({
    sessionId, supportsToolFacts: true, supportsTurnOrigin: true, read: async () => [],
    subscribe: () => () => {},
    async append(after, fact) {
      if (after !== journal.length) throw Error('Unexpected append')
      const record = { revision: after + 1, fact }
      journal.push(record)
      return record
    },
  }, {
    async generate(request) {
      requests.push(request)
      return requests.length === 1 ? { type: 'tools', calls: [outer] } : { type: 'end' }
    },
  }, {
    tools: [mutate, observe, independent, ...extraTools], nestedToolCalls: true, effectRecovery, completedContext, authorizeEffect,
    yieldToSteering: { waits: [] }, separateApprovalSignal: true,
    requestApproval: async call => {
      if (call.name !== 'mutate') return 'allow'
      if (cancel) { ready.resolve(); return late.promise }
      return ask ? ask() : 'allow'
    },
    toolEntry: bindings => createPtcRunCodeTool({
      config, createRuntime, bindings, tools: [], hasDeferred: false, onPresentation,
      recordCall(operation, result) {
        if (!operation.phase) snapshot.calls.add({ ...operation, version: 1, kind: PTC_CALL, birth,
          ...(attestTodo && { sessionLocalWrite: true }),
          ...(result && { result: storedResult ?? result }) })
      },
      recordRun(record, binding) {
        snapshot.entries.push({ result: canonicalPtcRunRecord(record), binding })
      },
    }).tool,
  })
  onTestFinished(() => session.close())
  await session.submit('run', 'Exercise the tools', { origin, approval: 'ask-changes' })
  if (cancel) {
    await ready.promise
    if (cancel === 'stop') await session.cancel('run')
    else await Promise.all([session.steer('s', 'Wait', { origin }), session.cancelSteer('s')])
    late.resolve('allow')
  }
  const status = (await session.settled('run')).status
  const fact = journal.find(entry => entry.fact.type === 'tool/result').fact
  const log = {
    open: true, sessionId, header: () => turnOriginJournalHeader(sessionId),
    records: () => [
      { seq: 1, digest: birth, entries: [], ops: [{ kind: 'header' }] },
      ...journal.map(({ revision, fact: neoTextFact }) => ({
        seq: revision + 1, digest: revision.toString().padStart(64, '0'), entries: [], ops: [{ kind: 'meta', patch: { neoTextFact } }],
      })),
    ],
  }
  const recovered = recoverCalls(log, sessionId, birth, fact, snapshot, canonicalPtcRunRecord)
  const committed = (expectedBirth = birth) => recoverCommittedProgram(log, sessionId, expectedBirth, fact)
  const partial = (entries = []) => recoverCalls({ ...log, records: () => log.records().slice(0, fact.request + 1) },
    sessionId, birth, fact, { calls: snapshot.calls, entries }, canonicalPtcRunRecord).calls
  const model = requests[1]?.messages.find(m => m.role === 'tool')
  return {
    status, fact, partial, recorded: () => partial(snapshot.entries), committed, requests: requests.length,
    targets: [mutate, observe, independent].map(t => t.execute.mock.calls.length),
    record: JSON.parse(fact.content), model: model && JSON.parse(model.content), saved: recovered.calls,
    projected: programReceipts(outer, fact).map(item => item.result),
  }
}

it.each([
  ['expired', () => { throw Object.assign(Error(), { code: 'APPROVAL_CLOSED' }) }, 'TOOL_APPROVAL_UNAVAILABLE'],
  ['declined', () => 'deny', 'TOOL_APPROVAL_DENIED'],
  ['missing decision', () => undefined, 'TOOL_APPROVAL_UNAVAILABLE'],
])('preserves the exact %s approval refusal without trapping follow-up work', async (_name, ask, errorCode) => {
  const notices = []
  const result = await run({ ask, onPresentation: n => notices.push([n.index, n.tool]) })
  expect(result.targets).toEqual([0, 1, 1])
  expect(notices).toEqual([[1, 'observe'], [2, 'independent']])
  expect(result.fact.errorCode).toBeUndefined()
  expect(result.fact.content).not.toContain(admissionAdvice)
  expect(result.model.value).toEqual([[errorCode === 'TOOL_APPROVAL_DENIED' ? 'denied' : 'tool-error', errorCode]])
  expect(result.saved[0]).toMatchObject({ status: 'not-started', change: 'none', outcome: 'denied', errorCode })
  expect(result.record.calls[0]).toMatchObject({ dispatched: true, handlerInvoked: true, started: false, notStarted: true })
  for (const row of [result.model.calls[0], result.projected[0]]) {
    expect(row).toMatchObject({ errorCode, notStarted: true })
    expect(row.outcomeUnknown).toBeUndefined()
  }
})

it('keeps the first receipt when ownership is lost before the second target dispatch', async () => {
  const checked = []
  const notices = []
  const result = await run({
    code: 'await tools.mutate({}); await tools.observe({})',
    onPresentation: n => notices.push([n.index, n.tool]),
    authorizeEffect(_id, kind, name) {
      checked.push(name ?? kind)
      return name !== 'observe'
    },
  })
  expect(checked).toEqual(['model', 'run_code', 'mutate', 'observe'])
  expect(notices).toEqual([[1, 'mutate']])
  expect(result.requests).toBe(1)
  expect(result.targets).toEqual([1, 0, 0])
  expect(result.status).toBe('stopped')
  expect(result.record).toMatchObject({ status: 'cancelled', partial: true, calls: [
    { tool: 'mutate', handlerInvoked: true, started: true, outcome: { kind: 'success' } },
    { tool: 'observe', dispatched: true, handlerInvoked: true, started: false, notStarted: true,
      errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH', outcome: { kind: 'abandoned', reason: 'cancelled' } },
  ] })
  expect(result.projected[1]).toMatchObject({ errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH', notStarted: true })
  for (const calls of [result.saved, result.recorded(), result.committed().calls]) {
    expect(calls.map(step => step.status)).toEqual(['settled', 'not-started'])
    expect(calls[0].outcome).toBe('success')
    expect(calls[1].errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
  }
})

it.each(['stop', 'withdraw'])('does not dispatch a late grant after %s during nested approval', async cancel => {
  const result = await run({ cancel })
  expect(result.targets).toEqual([0, 0, 0])
  expect(result.status).toBe(cancel === 'stop' ? 'stopped' : 'completed')
  expect(result.fact.content).not.toContain(admissionAdvice)
  expect(result.record.calls[0]).toMatchObject({ handlerInvoked: true, started: false, notStarted: true })
  expect(result.saved[0]).toMatchObject({ status: 'not-started', change: 'none', errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH' })
  expect(result.projected[0]).toMatchObject({ errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH', notStarted: true })
})

it('keeps an approval audit failure visible even if the program catches it', async () => {
  const result = await run({ ask: () => { throw Object.assign(Error('private'), { code: 'AUDIT_FAILED' }) } })
  expect(result.targets).toEqual([0, 0, 0])
  expect(result.fact.errorCode).toBe('AUDIT_FAILED')
  expect(result.fact.content).not.toContain('private')
  expect(result.model.value).toEqual([
    ['tool-error', 'AUDIT_FAILED'],
    ['tool-error', 'TOOL_CANCELLED_BEFORE_DISPATCH'],
    ['tool-error', 'TOOL_CANCELLED_BEFORE_DISPATCH'],
  ])
  expect(result.saved.map(c => c.status)).toEqual(['not-started', 'not-started', 'not-started'])
})

it('distinguishes a pending host failure from a later cancellation without losing a prior success', async () => {
  const notices = []
  const ask = vi.fn(() => { throw Object.assign(Error('private exception'), { code: 'private/code' }) })
  const result = await run({
    code: [
      'await tools.independent({})',
      'try { await tools.mutate({ path: "private/first" }) } catch {}',
      'await tools.mutate({ path: "private/next" })',
    ].join('\n'),
    ask, onPresentation: n => notices.push([n.index, n.tool]),
  })
  expect(ask).toHaveBeenCalledOnce()
  expect(result.targets).toEqual([0, 0, 1])
  expect(notices).toEqual([[1, 'independent']])
  expect(result.fact.errorCode).toBe('TOOL_FAILED')
  expect(result.fact.content).not.toMatch(/private exception|private\/code/)
  expect(JSON.stringify(result.model)).not.toContain('private')
  expect(result.model.recovery).toMatchObject({ succeeded: 1, notStarted: 2, uncertain: 0, failed: 0 })
  expect(result.record.calls[0]).toMatchObject({ started: true, outcome: { kind: 'success', value: 'ok' } })
  const cancelled = 'TOOL_CANCELLED_BEFORE_DISPATCH'
  const skipped = 'Not started: cancelled because an earlier call in this batch failed.'
  expect(result.model.calls).toEqual([
    { tool: 'independent', status: 'success' },
    { tool: 'mutate', status: 'error', errorCode: 'TOOL_FAILED', notStarted: true,
      error: { code: 'tool-error', message: `TOOL_FAILED: Not started: host failure before dispatch. ${admissionAdvice}` } },
    { tool: 'mutate', status: 'error', errorCode: cancelled, notStarted: true,
      error: { code: 'tool-error', message: `${cancelled}: ${skipped} ${admissionAdvice}` } },
  ])
  for (const index of [1, 2]) {
    const { errorCode, error } = result.model.calls[index]
    expect(result.record.calls[index]).toMatchObject({
      handlerInvoked: true, started: false, notStarted: true, errorCode, outcome: { kind: 'error', error },
    })
    expect(result.projected[index]).toMatchObject({ errorCode, notStarted: true })
  }
  for (const calls of [result.partial(), result.recorded(), result.saved, result.committed().calls]) {
    expect(calls).toMatchObject([
      { tool: 'independent', status: 'settled', outcome: 'success' },
      { status: 'not-started', change: 'none', errorCode: 'TOOL_FAILED' },
      { status: 'not-started', change: 'none', errorCode: cancelled },
    ])
  }
})

it('checks overlapping effects while allowing inspection and unrelated work in the same program', async () => {
  let unknown = false
  const result = await run({
    code: script.replace('inspect(caught)', 'try { await tools.mutate({}) } catch (e) { caught.push([e.code, e.toolCode]) }; inspect(caught)'),
    mutation: async () => { throw Error('lost result') },
    effectRecovery: {
      check: (_, name) => unknown && name === 'mutate' ? 'Verify the original result.' : undefined,
      observe: (_, name, args, effect, output) => {
        if (name === 'mutate' && output.outcomeUnknown) unknown = true
        return !!output.outcomeUnknown
      },
    },
  })
  expect(result.targets).toEqual([1, 1, 1])
  expect(result.fact.errorCode).toBe('TOOL_EXECUTION_OUTCOME_UNKNOWN')
  expect(result.projected[0]).toMatchObject({ errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true })
  expect(result.record.calls[0]).toMatchObject({ handlerInvoked: true, started: true, outcomeUnknown: true })
  expect(result.record.calls[0]).not.toHaveProperty('notStarted')
  expect(result.model.value).toEqual([['tool-error', 'TOOL_EXECUTION_OUTCOME_UNKNOWN'], ['tool-error', 'TOOL_EFFECT_UNRESOLVED']])
  expect(result.model.calls[0]).toMatchObject({ errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true })
  expect(result.model.calls[0]).not.toHaveProperty('notStarted')
  expect(result.model.calls[3]).toMatchObject({ status: 'error', errorCode: 'TOOL_EFFECT_UNRESOLVED', notStarted: true })
  expect(result.saved[3]).toMatchObject({ status: 'not-started', change: 'none', errorCode: 'TOOL_EFFECT_UNRESOLVED' })
  expect(result.committed().calls.map(c => c.status)).toEqual(['unknown', 'settled', 'settled', 'not-started'])
  expect(() => result.committed('different-birth')).toThrow(expect.objectContaining({ code: 'PTC_RUN_JOURNAL_INVALID' }))
  expect(result.fact.content).not.toContain('denied by host policy')
})

it.each([
  ['without dispatch evidence', null],
  ['after dispatch', true],
])('keeps an invoker rejection %s uncertain and guards the next write', async (_phase, started) => {
  const calls = [], receipts = []
  const { tool: program } = createPtcRunCodeTool({
    config, createRuntime: await loadPtcQuickJsRuntime(), tools: [], hasDeferred: false,
    bindings: [tool('mutate', 'write'), tool('observe', 'read'), tool('independent', 'write')],
    recordCall(_op, receipt) { if (receipt) receipts.push(receipt) },
  })
  const result = await program.execute({ code: script }, {
    signal: new AbortController().signal,
    async invokeNestedTool(call, { onDispatch }) {
      calls.push(call.name)
      if (started) {
        onDispatch('pending')
        onDispatch('started')
      }
      if (call.name === 'mutate') throw Object.assign(Error('not started'), { ptcPolicyDenied: true })
      return { content: 'observed' }
    },
  })
  expect(calls).toEqual(['mutate', 'observe'])
  expect(result.errorCode).toBe('TOOL_EXECUTION_OUTCOME_UNKNOWN')
  expect(result.outcomeUnknown).toBe(true)
  expect(result.content).not.toContain(admissionAdvice)
  const record = JSON.parse(result.content)
  expect(record.value[0]).toEqual(['tool-error', 'TOOL_EXECUTION_OUTCOME_UNKNOWN'])
  expect(record.calls[0]).toMatchObject({ handlerInvoked: true, started, outcomeUnknown: true })
  expect(record.calls[0]).not.toHaveProperty('notStarted')
  expect(record.calls[1]).toMatchObject({ handlerInvoked: true, started: true })
  expect(record.calls[2]).toMatchObject({ handlerInvoked: true, started: false, notStarted: true })
  const { registry, ...journal } = record
  expect(canonicalPtcRunRecord(journal)).toEqual(journal)
  expect(receipts[0].status).toBe('unknown')
  expect(receipts[2]).toMatchObject({ status: 'not-started', change: 'none', errorCode: 'TOOL_EFFECT_UNRESOLVED' })
})

it('does not let a denial-shaped diagnostic override an explicit unknown effect', () => {
  const request = { effect: 'execute', tool: 'run_command' }
  const output = { errorCode: 'COMMAND_SPAWN_FAILED', content: '{"status":"spawn-failed"}' }
  expect(callReceipt(request, output).status).toBe('not-started')
  expect(callReceipt(request, { ...output, outcomeUnknown: true }).status).toBe('unknown')
})

it('never projects an unconfirmed legacy read as a known non-start from its error code', async () => {
  const { tool: program } = createPtcRunCodeTool({
    config, createRuntime: await loadPtcQuickJsRuntime(), tools: [], hasDeferred: false,
    bindings: [tool('observe', 'read')],
  })
  const code = 'await tools.observe({})'
  const output = await program.execute({ code }, {
    signal: new AbortController().signal,
    async invokeNestedTool() {
      return { content: 'No receipt', errorCode: 'TOOL_UNAVAILABLE', outcomeUnknown: true }
    },
  })
  const [step] = JSON.parse(output.content).calls
  expect(step).toMatchObject({ handlerInvoked: true, started: null })
  expect(step).not.toHaveProperty('notStarted')
  const call = { id: 'outer', name: 'run_code', argumentsJson: JSON.stringify({ code }) }
  const [{ result }] = programReceipts(call, { ...output, callId: call.id })
  expect(result).toMatchObject({ errorCode: 'TOOL_UNAVAILABLE', outcomeUnknown: true })
  expect(result).not.toHaveProperty('notStarted')
})

it('retains a confirmed spawn failure even after dispatch to the command wrapper and lets the model respond', async () => {
  const command = tool('run_command', 'execute', async () => ({
    errorCode: 'COMMAND_SPAWN_FAILED', content: '{"status":"spawn-failed"}',
  }))
  const result = await run({ code: 'await tools.run_command({})', extraTools: [command] })
  expect(command.execute).toHaveBeenCalledOnce()
  expect(result.status).toBe('completed')
  expect(result.requests).toBe(2)
  expect(result.fact.errorCode).toBe('PTC_RUN_FAILED')
  expect(result.record.calls[0]).toMatchObject({
    handlerInvoked: true, dispatched: true, started: false, notStarted: true, errorCode: 'COMMAND_SPAWN_FAILED',
  })
  expect(result.model.calls[0]).toMatchObject({ status: 'error', notStarted: true, errorCode: 'COMMAND_SPAWN_FAILED' })
  expect(result.committed().calls[0]).toMatchObject({ status: 'not-started', change: 'none' })
})

it.each(['todo_write', 'update_todos'])('trusts only the issuing host for the historical %s scope', async name => {
  for (const attestTodo of [false, true]) {
    const todo = tool(name, 'write', async () => ({ content: '{"sessionLocalWrite":true}' }))
    const result = await run({ code: 'inspect(await tools.' + name + '({}))', extraTools: [todo], attestTodo })
    expect(result.model.value.sessionLocalWrite).toBe(true) // An untrusted guest value can claim anything.
    for (const [row] of [result.partial(), result.recorded(), result.saved]) {
      expect(row.sessionLocalWrite).toBe(attestTodo ? true : undefined)
      expect(row.outcome).toBe('success')
    }
    // Losing the side journal also loses its attestation. No privilege is
    // inferred from the original program, result or current tool name.
    expect(result.committed().calls[0]).not.toHaveProperty('sessionLocalWrite')
    expect(result.model.calls[0]).not.toHaveProperty('sessionLocalWrite')
    expect(result.record.calls[0]).not.toHaveProperty('sessionLocalWrite')
    expect(todo.execute).toHaveBeenCalledOnce()
  }
}, 15000)

it('rejects a mis-scoped or retroactively added todo attestation', () => {
  const digest = 'sha256:' + 'a'.repeat(64)
  const intent = { kind: PTC_CALL, version: 1, sessionId: 's', birth: 'b', inputId: 'i', start: 2, request: 3,
    callId: 'outer', scriptDigest: digest, descriptorDigest: digest, argsDigest: digest, runId: 'r', innerCallId: 'c',
    tool: 'todo_write', effect: 'write' }
  const index = callIndex('s', 'b')
  for (const change of [{ effect: 'read' }, { tool: 'team_task_update' }, { sessionLocalWrite: false }]) {
    expect(() => index.add({ ...intent, sessionLocalWrite: true, ...change }))
      .toThrow(expect.objectContaining({ code: 'PTC_RUN_JOURNAL_INVALID' }))
  }
  index.add(intent)
  expect(() => index.add({ ...intent, sessionLocalWrite: true,
    result: { status: 'settled', outcome: 'success', change: 'unknown' } }))
    .toThrow(expect.objectContaining({ code: 'PTC_RUN_JOURNAL_CONFLICT' }))
})

it.each([
  ['run_command', { status: 'completed', exitCode: null, signal: 'SIGTERM' }, 'error', 'failed'],
  ['run_local_command', { status: 'running', exitCode: null, jobId: 'c'.repeat(32) }, 'running', 'unknown'],
])('does not turn a pending or signalled %s into a confirmed exit', async (name, value, status, outcome) => {
  for (const legacy of [false, true]) {
    const command = tool(name, 'execute', async () => ({ content: JSON.stringify(value) }))
    const result = await run({
      code: 'await tools.' + name + '({}); inspect({exitCode: 0})',
      extraTools: [command],
      storedResult: legacy ? { status: 'settled', outcome: 'success', change: 'unknown' } : undefined,
    })
    expect(result.fact.errorCode).toBeUndefined()
    expect(result.model.calls[0].status).toBe(status)
    expect(result.saved[0]).toMatchObject({ outcome, change: 'unknown' })
    expect(result.committed().calls[0]).toMatchObject({ outcome, change: 'unknown' })
    const [partial] = result.partial()
    expect(partial.outcome).toBe(legacy ? 'unknown' : outcome)
    if (value.jobId) {
      expect(result.saved[0].jobId).toBe(value.jobId)
      expect(partial.jobId).toBe(legacy ? undefined : value.jobId)
    }
    expect(command.execute).toHaveBeenCalledOnce()
  }
}, 15000)

it.each([
  [{ status: 'completed', exitCode: 0, signal: null }, 'success'],
  [{ exitCode: 0 }, 'success'],
  [{ exitCode: 0, timedOut: true }, 'failed'],
  [{ exitCode: 0, cancelled: true }, 'failed'],
  [{ exitCode: 0, signal: 'SIGTERM' }, 'failed'],
  [{ exitCode: null }, 'failed'],
  [{ status: 'running', jobId: 'invalid' }, 'failed'],
])('requires a clean command exit for success (%j)', (value, expected) => {
  const receipt = callReceipt({ tool: 'run_command', effect: 'execute' }, { content: JSON.stringify(value) })
  expect(receipt.outcome).toBe(expected)
})

it('does not spend the active program budget waiting for a durable approval refusal', async () => {
  const delivered = vi.fn(async () => ({ errorCode: 'TOOL_APPROVAL_DENIED', content: 'Not approved.' }))
  const saved = []
  const { tool: program } = createPtcRunCodeTool({
    config, createRuntime: await loadPtcQuickJsRuntime(), tools: [], hasDeferred: false,
    bindings: [tool('mutate', 'write')],
    async recordCall(operation, result) {
      if (operation.phase === 'prepare') return
      saved.push(result?.status ?? 'intent')
      if (result) await new Promise(resolve => setTimeout(resolve, 1300))
    },
  })
  const output = await program.execute({
    code: 'try { await tools.mutate({}) } catch (e) { inspect(e.toolCode) }', timeoutMs: 1000,
  }, { signal: new AbortController().signal, invokeNestedTool: delivered })
  expect(saved).toEqual(['intent', 'not-started'])
  expect(delivered).toHaveBeenCalledOnce()
  expect(output.errorCode).toBeUndefined()
  expect(JSON.parse(output.content)).toMatchObject({ status: 'completed', value: 'TOOL_APPROVAL_DENIED' })
}, 10000)
