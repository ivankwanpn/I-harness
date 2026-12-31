import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { createPtcRunCodeTool, loadPtcQuickJsRuntime, normalizePtcConfig } from '../src/ptc-host.mjs'
import { programMemory } from '../src/ptc-registry.mjs'
import { localToolBatchPolicy } from '../src/tool-repetition.mjs'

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
