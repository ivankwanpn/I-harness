import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { openTextSession } from '@ih-neo/core'
import { completedContext } from '../src/completed-inputs.mjs'
import { createPtcRunCodeTool, loadPtcQuickJsRuntime, normalizePtcConfig } from '../src/ptc-host.mjs'
import { programMemory } from '../src/ptc-registry.mjs'
import { evidencePreview } from '../src/repeated-evidence.mjs'
import { localToolBatchPolicy } from '../src/tool-repetition.mjs'

const verifyEffect = {
  nextAction: 'verify_effect', retrySameRequest: false,
  message: 'Check the original result and current state before any further action.',
}

it('keeps verification ahead of ordinary advice even for a repeated unconfirmed failure', () => {
  const call = { id: 'current', name: 'probe', argumentsJson: '{}' }
  for (const result of [
    { errorCode: 'TOOL_CANCELLED_OUTCOME_UNKNOWN', content: '{}' },
    { errorCode: 'COMMAND_CLEANUP_UNCONFIRMED', content: '{}' },
    { errorCode: 'FILE_CHANGED', outcomeUnknown: true, content: '{}' },
  ]) {
    const project = previous => JSON.parse(completedContext.toolResultText(call, result, previous)).guidance
    expect(project()).toEqual(verifyEffect)
    expect(project({ call: { ...call, id: 'earlier' }, result })).toEqual({
      ...verifyEffect, repeatedFailure: true, reminder: 'The outcome is still unknown. Check the original receipt and current state. Do not repeat the operation.',
    })
  }
})

it.each([[11, true], [12, undefined]])(
  'counts the 12 records before a result consistently with %i intervening admissions',
  async (gap, repeated) => {
    const records = [], seen = []
    const journal = {
      sessionId: 'replay-gap', supportsToolFacts: true,
      read: async () => structuredClone(records),
      subscribe: () => () => {},
      async append(after, fact) {
        expect(after).toBe(records.length)
        const record = { revision: after + 1, fact: structuredClone(fact) }
        records.push(record)
        return record
      },
    }
    const calls = ['a', 'b'].map(id => ({ id, name: 'probe', argumentsJson: '{}' }))
    const model = {
      async generate({ messages }, emit) {
        if (!seen.length) { seen.push('start'); return { type: 'tools', calls } }
        if (seen.length === 1) seen.push(messages)
        emit('Done')
        return { type: 'end' }
      },
    }
    const options = {
      completedContext,
      tools: [{
        effect: 'read',
        definition: { name: 'probe', description: 'Check', inputSchema: { type: 'object' } },
        async execute(_, ctx) {
          if (ctx.callId === 'b') {
            for (let i = 0; i < gap; i++) await session.submit('gap-' + i, 'Later')
          }
          return { content: '{}', errorCode: 'FILE_NOT_FOUND', modelContext: '{"live":true}' }
        },
      }],
    }
    const session = await openTextSession(journal, model, options)
    try {
      await session.submit('check', 'Read')
      expect((await session.settled('check')).status).toBe('completed')
    } finally { await session.close() }
    const indices = records.flatMap((r, i) => r.fact.type === 'tool/result' ? [i] : [])
    expect(indices).toHaveLength(2)
    expect(indices[1] - indices[0] - 1).toBe(gap)
    const marks = messages => messages.filter(m => m.role === 'tool')
      .map(m => JSON.parse(m.content).guidance.repeatedFailure)
    const cold = await openTextSession(journal, model, options)
    try {
      expect(marks(cold.snapshot().messages)).toEqual([undefined, repeated])
      expect(marks(seen[1])).toEqual([undefined, repeated])
    } finally { await cold.close() }
  },
)

it('distinguishes a live re-projection from a second failed call and restores the same guidance cold', async () => {
  const records = [], requests = [], executed = []
  // Without stored result context, live notices project a second copy of the receipt.
  const journal = {
    sessionId: 'tool-guidance', supportsToolFacts: true,
    read: async () => structuredClone(records),
    subscribe: () => () => {},
    async append(after, fact) {
      if (after !== records.length) throw Error('Unexpected journal revision')
      const record = { revision: after + 1, fact: structuredClone(fact) }
      records.push(record)
      return record
    },
  }
  const call = (id, path) => ({ id, name: 'probe', argumentsJson: JSON.stringify({ path }) })
  const batches = [
    [call('first', 'a'), call('shared', 'a')],
    // The same ID in another request is a distinct call, as is a sibling in one request.
    [call('shared', 'a'), call('changed', 'b'), call('timeout', 'pending')],
  ]
  const model = {
    async generate({ messages }, emit) {
      const calls = batches[requests.length]
      requests.push(messages)
      if (calls) return { type: 'tools', calls }
      emit('Done')
      return { type: 'end' }
    },
  }
  const notice = 'Check the original receipt.'
  const options = {
    completedContext,
    effectRecovery: { check: () => undefined, observe: () => true, notice },
    tools: [{
      effect: 'read',
      definition: { name: 'probe', description: 'Read a synthetic receipt', inputSchema: { type: 'object' } },
      async execute({ path }) {
        executed.push(path)
        if (path === 'pending') return {
          content: '{"status":"pending"}', errorCode: 'TOOL_TIMEOUT_OUTCOME_UNKNOWN', outcomeUnknown: true,
        }
        return { content: '{}', errorCode: 'FILE_NOT_FOUND', modelContext: '{"live":true}' }
      },
    }],
  }
  const session = await openTextSession(journal, model, options)
  try {
    await session.submit('check', 'Inspect the receipts.')
    expect((await session.settled('check')).status).toBe('completed')
  } finally { await session.close() }
  const results = messages => messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content))
  const live = results(requests.at(-1))
  expect(live[0].modelContext).toEqual({ live: true })
  expect(live.map(r => r.guidance.repeatedFailure)).toEqual([undefined, true, true, undefined, undefined])
  expect(live.at(-1)).toEqual({
    status: 'pending', errorCode: 'TOOL_TIMEOUT_OUTCOME_UNKNOWN', guidance: verifyEffect, modelContext: { recovery: notice },
  })
  const original = records.find(r => r.fact.type === 'tool/result' && r.fact.callId === 'timeout').fact
  expect(original.content).toBe('{"status":"pending"}')
  expect(original.outcomeUnknown).toBeUndefined()
  const cold = await openTextSession(journal, model, options)
  try {
    expect(results(cold.snapshot().messages)).toEqual(live.map(({ modelContext, ...body }) => body))
    expect(requests).toHaveLength(3)
    expect(executed).toEqual(['a', 'a', 'a', 'b', 'pending'])
  } finally { await cold.close() }
})

function repeated(batch, count = 5, automatic = true) {
  const policy = localToolBatchPolicy(automatic)
  const notices = []
  for (let request = 1; request <= count; request++) {
    const planned = policy.prepare({ request, results: batch(request) })
    expect(planned.commit()).toBe(true)
    if (planned.notice) notices.push({ ...JSON.parse(planned.notice), stop: planned.stopCode })
    else expect(planned.stopCode).toBeUndefined()
  }
  return notices
}

const running = { id: 'worker', status: 'running', activeTurnId: 'work' }
const waiting = { timedOut: true, agents: [running], messages: [], revision: 3 }
const wait = (args = {}, result = waiting) => ({
  name: 'wait_agent', effect: 'read', argumentsJson: JSON.stringify(args), content: JSON.stringify(result),
})

it('allows blocking waits on a live teammate but keeps the guard for polling and errors', () => {
  for (const args of [{ targets: ['worker'] }, { timeoutMs: 30000 }])
    expect(repeated(() => [wait(args)], 8)).toEqual([])
  for (const sample of [
    wait({ timeoutMs: 0 }),
    wait({}, { ...waiting, agents: [{ id: 'worker', status: 'idle' }] }),
    wait({}, { ...waiting, agents: [{ ...running, activeTurnId: null }] }),
    wait({}, { ...waiting, agents: [{ ...running, isRoot: true }] }),
    wait({}, { ...waiting, timedOut: false }),
    { ...wait(), errorCode: 'TEAMMATE_ABORTED' },
    { ...wait(), content: 'no result' },
  ]) expect(repeated(() => [sample]).at(-1)).toMatchObject({ count: 5, stop: 'TOOL_REPEAT_NO_PROGRESS' })
  expect(repeated(i => [i === 3 ? wait() : wait({ timeoutMs: 0 })])).toEqual([])
})

it('resets the streak only when the blocking wait is committed', () => {
  const policy = localToolBatchPolicy(true)
  const poll = request => policy.prepare({ request, results: [wait({ timeoutMs: 0 })] })
  expect(poll(1).commit()).toBe(true)
  expect(poll(2).commit()).toBe(true)
  const abandoned = policy.prepare({ request: 3, results: [wait()] })
  const third = poll(4)
  expect(JSON.parse(third.notice)).toMatchObject({ count: 3 })
  expect(third.commit()).toBe(true)
  expect(abandoned.commit()).toBe(false)
})

const code = 'inspect(await tools.fixture_read({}))'
const read = {
  callId: 'c1', tool: 'fixture_read', args: {}, effect: 'read', status: 'settled',
  dispatched: true, handlerInvoked: true, started: true, ignoredSettlement: false,
  outcome: { kind: 'success', value: 'stable' },
}
function program(id, calls = [read], patch = {}) {
  return {
    name: 'run_code', effect: 'read', argumentsJson: JSON.stringify({ code }),
    content: JSON.stringify({
      type: 'ptc/run', version: 1, registry: true, runId: 'r' + id, status: 'completed', partial: false,
      scriptBytes: Buffer.byteLength(code), scriptDigest: 'sha256:' + createHash('sha256').update(code).digest('hex'),
      calls, value: 'stable', ...patch,
    }),
  }
}

it('only reminds across real registry run IDs and keeps the original receipts intact', async () => {
  const memory = await programMemory(() => 1)
  const { tool } = createPtcRunCodeTool({
    config: normalizePtcConfig({ mode: 'registry', execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000 }),
    createRuntime: await loadPtcQuickJsRuntime(), memory, tools: [],
    bindings: [{ effect: 'read', definition: {
      name: 'fixture_read', description: 'Read a fixture', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    } }],
  })
  const batch = [], calls = [], signal = new AbortController().signal
  try {
    for (let request = 1; request <= 8; request++) {
      const output = await tool.execute({ code }, {
        signal, inputId: 'human', start: 1, request,
        async invokeNestedTool(call) { calls.push(call.name); return { content: 'stable' } },
      })
      expect(output.errorCode).toBeUndefined()
      batch.push([{ name: 'run_code', effect: tool.effect, argumentsJson: JSON.stringify({ code }), content: output.content }])
    }
  } finally {
    await memory.close()
  }
  expect(calls).toEqual(Array(8).fill('fixture_read'))
  expect(new Set(batch.map(([r]) => JSON.parse(r.content).runId)).size).toBe(8)
  const raw = structuredClone(batch)
  for (const automatic of [true, false]) {
    const notices = repeated(i => batch[i - 1], 8, automatic)
    expect(batch).toEqual(raw)
    expect(notices.map(n => n.count)).toEqual([3, 5, 8])
    for (const n of notices) {
      expect(n).toMatchObject({ level: 'remind', readOnly: true, tools: ['run_code'], stop: undefined })
      expect(n.message).not.toContain('stop this goal')
      expect(n.message).not.toContain('stable')
    }
  }
}, 20000)

it('compares every inner result and the inspected value, including later siblings in the same batch', () => {
  const changed = i => ({ ...read, outcome: { kind: 'success', value: i } })
  expect(repeated(i => [program(i, [read, { ...changed(i), callId: 'c2' }])])).toEqual([])
  expect(repeated(i => [program(i, [read], { value: i })])).toEqual([])
  expect(repeated(i => [program(i), program(i + 10, [changed(i)])])).toEqual([])
})

it('never normalizes runs with effects, unconfirmed receipts, waiting or incorrect script evidence', () => {
  for (const patch of [
    { registry: false }, { partial: true }, { status: 'failed' }, { outcomeUnknown: true }, { recording: { status: 'unconfirmed' } },
    { scriptDigest: 'sha256:' + '0'.repeat(64) }, { calls: [] },
  ]) expect(repeated(i => [program(i, [read], patch)])).toEqual([])
  for (const patch of [
    { effect: 'write' }, { effect: 'execute' }, { started: false }, { outcomeUnknown: true },
    { outcome: { kind: 'abandoned' } }, { outcome: { kind: 'denied' } },
    { tool: 'wait_agent', outcome: { kind: 'success', value: waiting } },
    { tool: 'read_job' }, { tool: 'ask_user_questions' },
  ]) expect(repeated(i => [program(i, [read, { ...read, ...patch, callId: 'c2' }])])).toEqual([])
})

const saved = (offset, revision = 9, sourceSessionId = 's') => ({
  kind: 'read', sessionId: 's', birth: 'b', offset, fieldSha256: 'field', text: 'x'.repeat(100),
  record: { request: 1, revision, sourceSessionId, sourceBirth: 'b', ref: 'stable' },
})
function varying(i, name, value, args = {}, failure) {
  const source = `// sample ${i}\n` + code
  const step = { ...read, tool: name, args, outcome: { kind: 'success', value } }
  if (failure) Object.assign(step, { errorCode: failure, outcome: { kind: 'error', error: { code: 'tool-error' } } })
  return { ...program(i, [step], { scriptBytes: Buffer.byteLength(source),
    scriptDigest: 'sha256:' + createHash('sha256').update(source).digest('hex') }), argumentsJson: JSON.stringify({ code: source }) }
}

it('warns on verified overlapping nested evidence across distinct programs without stopping', () => {
  const run = i => [varying(i, 'read_saved_output', { ...saved(i), headAnchor: i }, { offset: i })]
  const notices = repeated(run, 10)
  expect(notices.map(n => n.count)).toEqual([3, 5, 8])
  expect(notices[0]).toMatchObject({ level: 'remind', stop: undefined, tools: ['read_saved_output'] })
  expect(notices[0].message).toContain('previous lookup')
  const policy = localToolBatchPolicy(true)
  const stage = request => policy.prepare({ request, results: run(request) })
  stage(1).commit()
  const abandoned = stage(2)
  const committed = stage(3)
  expect(committed.notice).toBeUndefined()
  committed.commit()
  expect(abandoned.commit()).toBe(false)
  expect(stage(4).notice).toBeTruthy()
  policy.reset()
  expect(stage(5).notice).toBeUndefined()
})

it('separates pages, revisions, sources, changed snapshots and effective work', () => {
  for (const page of [i => saved(i * 100), i => saved(0, i), i => saved(0, 1, String(i))])
    expect(repeated(i => [varying(i, 'read_saved_output', page(i))])).toEqual([])
  for (const name of ['get_goal', 'team_task_list', 'list_agents', 'read_git_changes']) {
    expect(repeated(i => [varying(i, name, { revision: i })])).toEqual([])
    expect(repeated(i => [varying(i, name, { revision: 1 })])[0].tools).toEqual([name])
  }
  const file = (i, version, offset = 0) => varying(i, 'read_file', { version, path: 'a', bytesRead: 100, offset })
  expect(repeated(i => [file(i, 'v1')])[0].level).toBe('remind')
  expect(repeated(i => [file(i, String(i))])).toEqual([])
  expect(repeated(i => [file(i, 'v1', 100 * i)])).toEqual([])
  expect(repeated(i => [i === 3 ? { ...file(i, 'v1'), effect: 'execute' } : file(i, 'v1')])).toEqual([])
  expect(repeated(i => [varying(i, 'check_local_command', { status: 'running' })])).toEqual([])
  expect(repeated(i => [varying(i, 'read_history', null, { previous: true }, 'HISTORY_REF_UNAVAILABLE')])[0].message)
    .toContain('unavailable history')
})

it('counts UTF-8 file bytes without a transport bytesRead field; never conflates different history revisions', () => {
  const file = offset => varying(offset, 'read_file', { path: 'docs/a', version: 'v', offset, content: '檔'.repeat(10) })
  expect(repeated(i => [file(i)])[0].tools).toEqual(['read_file'])
  expect(repeated(i => [file(i * 30)])).toEqual([])
  expect(repeated(i => [varying(i, 'read_history', null, { revision: i }, 'HISTORY_REF_UNAVAILABLE')])).toEqual([])
})

const receipt = (name, value, args = {}) => ({
  name, effect: 'read', argumentsJson: JSON.stringify(args), content: JSON.stringify(value),
})
const page = { path: 'private/name', version: 'private-version', offset: 0, totalBytes: 90,
  content: '檔'.repeat(10), nextOffset: 30 }
const single = (file, args = {}) => receipt('read_file', file,
  { path: file.path, offset: file.offset, version: file.version, ...args })
const many = (files, extra = {}) => receipt('read_files', { files, ...extra }, { paths: files.map(f => f?.path) })
const lookup = headAnchor => receipt('read_saved_output', { ...saved(2), text: '😀'.repeat(50), headAnchor },
  { kind: 'read', ref: 'stable', offset: 2 })

// Isolate evidence coverage from the independent identical-batch policy.
function observe(...batches) {
  let state
  const notices = []
  for (const [index, results] of batches.entries()) {
    const preview = evidencePreview(state, { request: index + 1, results })
    state = preview.next
    if (preview.notice) notices.push(preview.notice)
  }
  return { state, notices }
}

it('shares UTF-8 ranges across direct and nested file readers without counting duplicate rows', () => {
  const other = { ...page, path: 'other' }, sourceId = 'private-source'
  const result = observe(
    [many([page, other, { path: other.path, duplicateOf: 1 }], { sourceId })],
    [single({ ...page, offset: 3, nextOffset: 33 }, { sourceId }), single({ ...other, sourceId })],
    [varying(3, 'read_files', { files: [other, page, { path: page.path, duplicateOf: 1 }], sourceId },
      { paths: [other.path, page.path, page.path] })],
  )
  expect(result.notices).toEqual([expect.objectContaining({ evidence: true, tools: ['read_files'],
    firstRequest: 1, request: 3, count: 3, batchSize: 2 })])
  expect(result.state.pages).toHaveLength(6)
  expect(JSON.stringify(result)).not.toMatch(/private-|private\/name|檔/)
})

it('does not cover continuations, reads spanning two pages, changed versions, sources or paths', () => {
  const first = [many([page])], next = [single({ ...page, offset: page.nextOffset, nextOffset: 60 })]
  for (const changed of [next, [single({ ...page, offset: 6, nextOffset: 36 })],
    [many([{ ...page, version: 'new' }])], [many([page], { sourceId: 'other' })],
    [single({ ...page, source: 'proposal' })], [single({ ...page, path: 'other' })]])
    expect(observe(first, first, changed).notices).toEqual([])
  expect(observe(first, next, first, next).notices[0]).toMatchObject({ request: 4, firstRequest: 2 })
  const both = single({ ...page, content: page.content.repeat(2), nextOffset: 60 })
  expect(observe(first, next, first, [both]).notices).toEqual([])
  expect(observe(first, [single({ ...page, version: 'new' })], first, first).notices).toEqual([])
})

it('keeps valid siblings without treating partial or malformed batches as fully covered', () => {
  const broken = [null, { path: 'missing', errorCode: 'FILE_NOT_FOUND' }, { ...page, path: 'empty', content: '', bytesRead: 30 },
    { path: 'other', duplicateOf: 0 }, { path: page.path, duplicateOf: 1 },
    { path: page.path, duplicateOf: 0, content: 'untrusted' }]
  for (const sample of [many([page], { partial: true }), ...broken.map(row => many([page, row])),
    receipt('read_files', { files: [page] }, { paths: [page.path, 'missing'] })]) {
    const { state, notices } = observe([sample], [sample], [sample])
    expect(notices).toEqual([])
    expect(state.pages.map(p => [p.start, p.end])).toEqual([[0, 30], [0, 30], [0, 30]])
  }
})

it('retains saved pages and snapshots across navigation without counting it', () => {
  const stable = [lookup(1), receipt('get_goal', { revision: 3 })]
  const browse = kind => [receipt('read_saved_output', { kind, rows: [] }, { kind })]
  const opaque = receipt('other_reader', { effect: 'write', files: [page] })
  const result = observe(stable, browse('list'), stable, browse('find'), [opaque], stable)
  expect(result.notices).toEqual([expect.objectContaining({ firstRequest: 1, request: 6, count: 3,
    tools: ['read_saved_output', 'get_goal'] })])
  expect(result.state.pages.find(p => p.name === 'read_saved_output')).toMatchObject({ start: 2, end: 102 })
  expect(JSON.stringify(result)).not.toMatch(/stable|😀/)
  for (const unknown of [opaque, many([]), receipt('read_files', { files: 'unrecognised' }),
    { ...lookup(1), argumentsJson: JSON.stringify({ kind: 'list' }) }])
    expect(observe(stable, stable, [...stable, unknown]).notices).toEqual([])
})

it('drops mixed evidence and its uncommitted preview when the user steers', () => {
  const policy = localToolBatchPolicy(true)
  const stage = request => policy.prepare({ request, results: [many([page]), lookup(request)] })
  expect(stage(1).commit()).toBe(true)
  expect(stage(2).commit()).toBe(true)
  const pending = stage(3)
  expect(JSON.parse(pending.notice)).toMatchObject({ evidence: true, count: 3, tools: ['read_files', 'read_saved_output'] })
  policy.reset()
  expect(pending.commit()).toBe(false)
  expect(stage(4).notice).toBeUndefined()
})

it('only hints about the frequently revisited part of mixed batches, even for automatic goals', () => {
  for (const extra of [i => many([{ ...page, version: String(i) }]),
    i => receipt('read_saved_output', { kind: 'find', rows: [i] }, { kind: 'find', query: String(i) })]) {
    const notices = repeated(i => [lookup(i), extra(i)], 12)
    expect(notices).toEqual([expect.objectContaining({ level: 'remind', evidence: true, readOnly: true, stop: undefined,
      tools: ['read_saved_output'], request: 8, firstRequest: 1, count: 8, message: expect.stringContaining('Other reads may be new') })])
  }
})

it('tracks one range across batches of fresh evidence without calling the whole sequence repetitive', () => {
  const notices = repeated(i => i % 2 ? [lookup(i)] : [many([{ ...page, path: String(i) }])], 15)
  expect(notices).toEqual([expect.objectContaining({ tools: ['read_saved_output'], firstRequest: 1,
    request: 15, count: 8, message: expect.stringContaining('only the overlapping part') })])
})

it('drops coverage at host failures and unconfirmed or non-read effects, including nested calls', () => {
  const stable = [lookup(1)], data = many([page], { effect: 'read' })
  const inner = { ...read, tool: 'read_files', args: { paths: [page.path] },
    outcome: { kind: 'success', value: JSON.parse(data.content) } }
  for (const barrier of [{ ...data, errorCode: 'FILE_CHANGED' }, { ...data, outcomeUnknown: true },
    { ...data, effect: 'unclassified' }, { ...data, effect: 'write' }, program(3, [{ ...inner, effect: 'execute' }]),
    { ...program(3, [inner], { status: 'failed' }), errorCode: 'PTC_RUN_FAILED' }])
    expect(observe(stable, stable, [...stable, barrier], stable, stable).notices).toEqual([])
})

it('forgets pages evicted from the bounded evidence window', () => {
  const batches = Array.from({ length: 97 }, (_, i) => [many([{ ...page, path: String(i) }])])
  const result = observe(...batches, batches.at(-1), batches[0])
  expect(result.state.pages).toHaveLength(96)
  expect(result.notices).toEqual([])
})

it('discards conflicting versions of one file in the same native batch', () => {
  const v2 = single({ ...page, version: 'v2' })
  for (const mixed of [[single(page), v2], [v2, many([page])]]) {
    const result = observe(mixed, [single(page)], [single(page)])
    expect(result.notices).toEqual([])
    expect(result.state.pages).toHaveLength(2)
  }
})

it('recognizes a broad rescan of immutable outputs without treating a changed batch as stalled', () => {
  const scan = (n, offset = 0, birth = 'b') => Array.from({ length: n }, (_, i) => {
    const output = saved(offset)
    output.record = { ...output.record, ref: 'ref-' + i, sourceBirth: birth }
    return receipt('read_saved_output', output, { kind: 'read', ref: output.record.ref, offset })
  })
  const first = scan(12), wider = scan(18, 3)
  const browse = [receipt('read_saved_output', { kind: 'list', rows: [] }, { kind: 'list' })]
  const mixed = [...wider, many([{ ...page, version: 'fresh' }])]
  const batch = [first, browse, mixed, browse, scan(21, 4)]
  const results = observe(...batch)
  expect(results.notices).toHaveLength(1)
  expect(results.notices[0]).toMatchObject({ evidence: true, request: 3, level: 'remind',
    tools: ['read_saved_output'], message: expect.stringContaining('Other reads may be new') })
  expect(JSON.stringify(results)).not.toContain('ref-')
  for (const second of [scan(12, 100), scan(12, 0, 'other'), scan(28), Array(12).fill(first[0])])
    expect(observe(first, browse, second).notices).toEqual([])
  const p = localToolBatchPolicy(true)
  p.prepare({ request: 1, results: first }).commit()
  p.reset()
  expect(p.prepare({ request: 2, results: mixed }).notice).toBeUndefined()
})

it('keeps immutable overlap advisory across successive scans, not across steering or changed source', () => {
  // Synthetic growing history. Commands are inert barrier receipts, not host actions.
  const exercise = mode => {
    const policy = localToolBatchPolicy(false), alerts = []
    let visited = 0
    for (let request = 1; request <= 167; request++) {
      if (request === 70 || request === 117 || request === 141) policy.reset()
      const scan = request % 3 === 0 && request <= 165
      const rows = scan ? Array.from({ length: request === 165 ? 8 : 18 }, (_, i) => {
        visited++
        const value = saved(mode === 'new page' ? request * 100 : 0)
        value.record.ref = 'ref-' + (i === 0 || mode === 'new source' ? request + '-' + i : i)
        return receipt('read_saved_output', value, { kind: 'read', ref: value.record.ref })
      }) : [request % 3 === 1
        ? receipt('read_saved_output', { kind: 'list', rows: [] }, { kind: 'list' })
        : { ...receipt('edit_workspace_file', { version: String(request) }), effect: 'write' }]
      if (scan) rows.push(many([{ ...page, version: 'work-' + request }]))
      const assessment = policy.prepare({ request, results: rows })
      expect(assessment.commit()).toBe(true)
      expect(assessment.stopCode).toBeUndefined()
      if (assessment.notice) alerts.push(JSON.parse(assessment.notice))
    }
    expect(visited).toBe(980)
    return alerts
  }
  const alerts = exercise('overlap')
  expect(alerts.map(a => a.request)).toEqual([6, 75, 120, 144])
  for (const a of alerts) expect(a).toMatchObject({ evidence: true, level: 'remind', tools: ['read_saved_output'] })
  expect(exercise('new source')).toEqual([])
  expect(exercise('new page')).toEqual([])
})
