import { expect, it } from 'vitest'
import { displayRecord, programActivity, programDetail, programVariant } from '../src/records.mjs'

const call = (tool, args = {}, value = {}) => ({ tool, args, outcome: { kind: 'success', value } })
const project = (calls, overrides) => programActivity(JSON.stringify({
  type: 'ptc/run', version: 1, registry: true, status: 'completed', calls, ...overrides,
}))
const read = call('read_file', { path: 'src/ledger.ts' })
const running = call('run_local_command', {}, { status: 'running' })
const failed = call('run_command', {}, { exitCode: 1 })
const denied = { tool: 'edit_file', outcome: { kind: 'denied' } }
const unknown = { tool: 'edit_file', outcomeUnknown: true, outcome: { kind: 'error' } }
const disabled = { tool: 'get_goal', started: true, notStarted: true, outcome: { kind: 'abandoned' } }
const cancelled = { tool: 'read_file', outcome: { kind: 'cancelled' } }

it('counts the first three distinct tools across the complete ledger, including hidden calls and later repeats', () => {
  const reads = Array(20).fill(read)
  const search = call('search_text', { pattern: 'balance' })
  const result = project([...reads, search, denied, call('web_fetch'), search, ...reads])
  expect(result.groups).toEqual([
    { tool: 'read_file', count: 40 },
    { tool: 'search_text', count: 2 },
    { tool: 'edit_file', count: 1 },
  ])
  expect(result.total - result.groups.reduce((sum, group) => sum + group.count, 0)).toBe(1)
  expect(result).toMatchObject({ total: 44, issues: 1, state: 'partial' })
  expect(result.rows).toHaveLength(40)
  expect(result.rows.every(row => row.tool === 'read_file' && row.state === 'success')).toBe(true)
  expect(result.rows.slice(19, 21).map(row => row.index)).toEqual([20, 25])
  expect(project([...reads, running, ...reads])).toMatchObject({ total: 41, issues: 0, state: 'running' })
  expect(project([...reads, {}, ...reads])).toBeUndefined()
})

it.each([
  ['success', [read], 0],
  ['running', [read, running], 0],
  ['partial', [running, failed], 1],
  ['partial', [read, unknown], 1],
  ['incomplete', [denied, disabled], 2],
  ['incomplete', [failed, cancelled, denied], 3],
  ['unknown', [failed, denied, unknown], 3],
  ['unknown', [unknown], 1],
  ['denied', [denied, denied], 2],
  ['disabled', [disabled], 1],
  ['failed', [failed, call('run_command', {}, { signal: 'SIGTERM' })], 2],
  ['cancelled', [cancelled], 1],
])('summarizes child state %s without losing individual outcomes', (state, calls, issues) => {
  const result = project(calls)
  expect(result).toMatchObject({ state, issues, total: calls.length })
  expect(result.rows).toHaveLength(calls.length)
})

it('keeps the stopped wait classification separate from the outer error text', () => {
  const wait = { tool: 'wait_agent', started: true, outcome: { kind: 'abandoned' } }
  const result = project([wait, wait], { status: 'cancelled', reason: 'timeout' })
  expect(result).toMatchObject({ state: 'timed-out', issues: 2, text: 'timeout', excerpt: false })
  expect(result.groups).toEqual([{ tool: 'wait_agent', count: 2 }])
  expect(result.rows.map(row => row.state)).toEqual(['timed-out', 'timed-out'])
})

it.each([
  ['failed', { status: 'completed', exitCode: null }],
  ['failed', { status: 'completed' }],
  ['failed', { status: 'failed', exitCode: 0 }],
  ['failed', { status: 'spawn-failed' }],
  ['failed', { exitCode: 0, signal: 'SIGKILL' }],
  ['timed-out', { status: 'timed-out', exitCode: null, signal: 'SIGTERM' }],
  ['timed-out', { timedOut: true, exitCode: 0 }],
  ['cancelled', { status: 'cancelled-before-spawn', exitCode: null }],
  ['cancelled', { status: 'cancelled', signal: 'SIGTERM' }],
  ['unknown', { status: 'cleanup-unconfirmed', cancelled: true }],
  ['unknown', { status: 'outcome-unknown', timedOut: true }],
  ['unknown', { status: 'completed', exitCode: 0, cleanupConfirmed: false }],
  ['running', { status: 'running', exitCode: null }],
  ['success', { status: 'completed', exitCode: 0 }],
  ['success', { exitCode: 0 }],
])('reports %s for a structured command receipt %j in the header and detail', (state, receipt) => {
  const result = project([call('run_command', {}, receipt), call('run_local_command', {}, receipt)])
  expect(result.rows.map(row => row.state)).toEqual([state, state])
  expect(result.state).toBe(state)
  expect(result.issues).toBe(['success', 'running'].includes(state) ? 0 : 2)
  expect(project([call('read_file', {}, receipt)]).state).toBe('success')
})

it.each([
  ['COMMAND_TIMEOUT', 'timed-out'], ['TOOL_TIMEOUT', 'timed-out'],
  ['COMMAND_CANCELLED', 'cancelled'], ['TOOL_CANCELLED', 'cancelled'],
  ['COMMAND_CLEANUP_UNCONFIRMED', 'unknown'], ['TOOL_TIMEOUT_OUTCOME_UNKNOWN', 'unknown'],
  ['TOOL_CANCELLED_BEFORE_DISPATCH', 'disabled'], ['COMMAND_FAILED', 'failed'],
])('uses the command error code %s, never free-form diagnostics', (errorCode, state) => {
  const entry = { tool: 'run_command', errorCode, outcome: { kind: 'error', error: { message: 'COMMAND_TIMEOUT' } } }
  expect(project([entry]).state).toBe(state)
  expect(project([call('run_command', {}, { exitCode: 0, errorCode })]).state).toBe(state)
  expect(project([{ ...entry, notStarted: true }]).state).toBe('disabled')
  expect(project([{ ...entry, outcomeUnknown: true }]).state).toBe('unknown')
  expect(project([{ ...entry, errorCode: undefined }]).state).toBe('failed')
})

it('does not fabricate activity from program output, an empty run or an invalid record', () => {
  const value = JSON.stringify({ calls: [read] })
  expect(project([], { value })).toEqual({ rows: [], total: 0, issues: 0, text: value, excerpt: false })
  expect(project([read], { registry: false })).toBeUndefined()
  expect(project([read], { version: 2 })).toBeUndefined()
  expect(project([read], { status: 'running' })).toBeUndefined()
  expect(programActivity('{')).toBeUndefined()
  expect(project([read], { value: 'x'.repeat(4097) })).toMatchObject({ text: 'x'.repeat(4096) + '…', excerpt: true })
})

it('retains the same one-line description when only the registry result remains in a history window', () => {
  const description = '\n  Check   ' + 'x'.repeat(180) + '\r\nprivate'
  const request = displayRecord({
    revision: 2,
    fact: { type: 'tool/request', calls: [{
      id: 'outer', name: 'run_code', argumentsJson: JSON.stringify({ code: 'x'.repeat(5000), description }),
    }] },
  }).fact.calls[0]
  const expected = 'Check ' + 'x'.repeat(153) + '…'
  expect(request.summary).toBe(expected)
  const value = { description: 'not the request' }
  expect(project([read], { description, value }).description).toBe(expected)
  expect(project([], { description: '  Check\t totals\nprivate' }).description).toBe('Check totals')
  for (const invalid of [undefined, null, ' \n ', { description: 'private' }]) {
    expect(project([read], { description: invalid, value, command: 'private' })).not.toHaveProperty('description')
  }
})

it('never promotes a command to the run_code description, while direct commands retain their summary', () => {
  const call = (name, description) => ({ name, argumentsJson: JSON.stringify({ description, command: 'node --test' }) })
  const request = displayRecord({ revision: 2, fact: { type: 'tool/request', calls: [
    call('run_code'), call('run_code', '  '), call('run_code', false), call('run_command'),
  ] } })
  expect(request.fact.calls.map(entry => entry.summary)).toEqual([undefined, undefined, undefined, 'node --test'])
})

it('groups only matching output operations and counts variants hidden in the middle of a long run', () => {
  const tool = 'read_saved_output'
  const find = call(tool, { kind: 'find', query: 'ledger' })
  const list = call(tool, { kind: 'list' })
  const plain = call(tool, { kind: 'read', ref: 'private' })
  const result = project([find, list, plain, find, plain, call(tool, { kind: 'unverified' })])
  expect(result.groups).toEqual([
    { tool, variant: 'find', count: 2 }, { tool, variant: 'list', count: 1 }, { tool, count: 3 },
  ])
  expect(result.rows[0]).toMatchObject({ tool, variant: 'find', detail: 'ledger' })
  expect(result.rows[1]).toMatchObject({ tool, variant: 'list' })
  expect(result.rows[2]).not.toHaveProperty('variant')
  expect(result.rows[5]).not.toHaveProperty('variant')
  const finds = Array(20).fill(find)
  expect(project([...finds, list, ...finds]).groups).toEqual([
    { tool, variant: 'find', count: 40 }, { tool, variant: 'list', count: 1 },
  ])
})

it('passes only known goal actions and never substitutes labels from unrelated arguments', () => {
  const tool = 'update_goal'
  const actions = ['complete', 'blocked', 'clear', 'edit', 'replace', 'pause', 'resume']
  const result = project(actions.map(action => call(tool, { action, objective: 'private' })))
  expect(result.rows.map(row => row.variant)).toEqual(actions)
  expect(result.groups).toEqual(actions.slice(0, 3).map(variant => ({ tool, variant, count: 1 })))
  expect(JSON.stringify(result)).not.toContain('private')
  for (const args of [null, [], 'pause', { action: 'delete' }, { action: 'PAUSE' },
    Object.create({ action: 'complete' }), { kind: 'list' }]) expect(programVariant(tool, args)).toBeUndefined()
  expect(programVariant('read_saved_output', { kind: 'read', action: 'complete' })).toBeUndefined()
  expect(programVariant('unknown', { kind: 'find', action: 'edit' })).toBeUndefined()
})

it('requires host verification for a fixed tool set and never infers activities from the return value', () => {
  const record = { type: 'ptc/run', version: 1, status: 'completed', calls: [read], value: { calls: [denied] } }
  const body = JSON.stringify(record)
  expect(programActivity(body)).toBeUndefined()
  expect(programActivity(body, () => undefined)).toBeUndefined()
  expect(programActivity(body, () => [])).toBeUndefined()
  expect(programActivity(JSON.stringify({ ...record, registry: false }), () => [read])).toBeUndefined()
  expect(programActivity(body, () => [read]).groups).toEqual([{ tool: 'read_file', count: 1 }])
  expect(programActivity(JSON.stringify({ ...record, registry: true }), () => { throw Error('unexpected') }))
    .toMatchObject({ total: 1 })
})

it('reads only the declared target field, including the search pattern for both source types', () => {
  const args = { pattern: '  ledger.*  ', path: 'file.ts', query: 'files', title: 'task', name: 'method',
    command: 'node --test\nsecond line', role: 'reviewer', taskId: 'task-2', content: 'private' }
  const cases = [
    ['search_text', 'ledger.*'], ['search_source_text', 'ledger.*'],
    ['read_file', 'file.ts'], ['edit_source_workspace_file', 'file.ts'],
    ['workspace_definition', 'file.ts'], ['workspace_calls', 'file.ts'],
    ['find_files', 'files'], ['find_source_files', 'files'],
    ['run_command', 'node --test'], ['run_local_command', 'node --test'],
    ['subagent', 'reviewer'], ['team_task_get', 'task-2'], ['team_task_update', 'task-2'],
    ['team_task_create', 'task'], ['get_tool_details', 'method'],
  ]
  const result = project(cases.map(([tool]) => call(tool, args, { output: 'private' })))
  expect(result.rows.map(row => row.detail)).toEqual(cases.map(([, expected]) => expected))
  expect(JSON.stringify(result)).not.toContain('private')
  expect(programDetail('search_text', { query: 'private', path: 'private' })).toBeUndefined()
  expect(programDetail('read_file', { path: {}, command: 'private' })).toBeUndefined()
  expect(programDetail('read_file', Object.create({ path: 'private' }))).toBeUndefined()
})

it('keeps unverified fields and private tool arguments out of details and groups', () => {
  const args = { title: 'private', query: 'private', command: 'private', path: 'private', pattern: 'private',
    role: 'private', name: 'private', taskId: 'private', text: 'private', body: 'private', prompt: 'private',
    message: 'private', content: 'private', objective: 'private', url: 'https://private.invalid' }
  const tools = ['cua_control', 'cua_observe', 'unlisted', '__proto__', 'constructor',
    'create_goal', 'update_goal', 'get_goal', 'send_message', 'web_fetch', 'read_official_docs']
  const result = project(tools.map(tool => call(tool, args, { output: 'private' })))
  expect(result.rows.every(row => !Object.hasOwn(row, 'detail'))).toBe(true)
  expect(JSON.stringify(result)).not.toContain('private')
  expect(programDetail('subagent', { prompt: 'private', description: 'private' })).toBeUndefined()
  expect(programDetail('team_task_create', { details: 'private' })).toBeUndefined()
})

it('bounds one-line targets without splitting a surrogate pair or pulling in subsequent lines', () => {
  const brief = pattern => programDetail('search_text', { pattern })
  expect(brief('a'.repeat(160))).toBe('a'.repeat(160))
  expect(brief('a'.repeat(161))).toBe('a'.repeat(159) + '…')
  expect(brief('a'.repeat(158) + '🙂b')).toBe('a'.repeat(158) + '…')
  expect(brief('  abc\r\nprivate')).toBe('abc')
  expect(brief('abc\rprivate')).toBe('abc')
  expect(brief('  \nprivate')).toBeUndefined()
})
