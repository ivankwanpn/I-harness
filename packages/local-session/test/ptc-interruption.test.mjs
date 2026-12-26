import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import { commitLogJournal, openTextEventHistory } from '@ih-neo/commit-log-journal'
import { acknowledgeInterruptedTurn } from '@ih-neo/core'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createPtcRunCodeTool, loadPtcQuickJsRuntime, normalizePtcConfig } from '../src/ptc-host.mjs'
import { callReceipt, ptcDigest, scriptDigest } from '../src/ptc-call-evidence.mjs'
import { savedOutputTool } from '../src/saved-outputs.mjs'
import { recoveryFileKey, recoveryOperationKey } from '../src/tool-recovery.mjs'

async function interrupt(directory, stage) {
  const fixture = fileURLToPath(new URL('./fixtures/ptc-interruption.mjs', import.meta.url))
  const child = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', fixture, directory, stage], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  let stderr = ''
  child.stderr.on('data', data => { stderr += data })
  const exit = new Promise(resolve => child.once('close', resolve))
  let timer
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out at ' + stage)), 30000)
      child.once('message', msg => msg.boundary === stage ? resolve() : reject(new Error('Wrong boundary')))
      child.once('error', reject)
      child.once('exit', () => reject(new Error('Exited before ' + stage + ': ' + stderr)))
    })
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exit
  }
}

it.each(['approved', 'effect', 'recorded', 'committed', 'partial'])('recovers individual PTC calls at %s without replay', async stage => {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-ptc-interrupt-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const project = path.join(directory, 'project')
  await mkdir(project)
  await writeFile(path.join(project, 'a'), 'sample-a')
  await writeFile(path.join(project, 'b'), 'sample-b')
  await interrupt(directory, stage)
  const before = await readFile(path.join(directory, 'counts'), 'utf8')
  const counts = name => before.trim().split('\n').filter(item => item === name).length
  const content = () => readFile(path.join(project, 'result.txt'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  const changed = await content()
  async function recover() {
    const ws = await localWorkspace(project, { home: path.join(directory, 'home') })
    return withResource(ws, async () => withResource(await ws.location('ptc-crash').read(true), async log => {
      const history = openTextEventHistory(log)
      const facts = Array.from({ length: history.headRevision }, (_, i) => history.entryAt(i + 1).record.fact)
      const request = facts.findIndex(f => f.type === 'tool/request') + 1
      const journal = ws.ptcRuns(log.sessionId, log.records()[0].digest)
      const runs = await journal.list()
      const outer = facts.filter(f => f.type === 'tool/result').length
      const key = { inputId: 'work', start: facts[request - 1].start, request, callId: 'program' }
      const observation = await journal.recover(log, key)
      if (stage === 'effect') {
        for (const override of [{ inputId: 'other' }, { start: 1 }, { request: 2 }, { callId: 'forged' }])
          await expect(journal.recover(log, { ...key, ...override })).rejects.toMatchObject({ code: 'PTC_RUN_JOURNAL_INVALID' })
        await expect(ws.ptcRuns(log.sessionId, 'f'.repeat(64)).recover(log, key))
          .rejects.toMatchObject({ code: 'PTC_RUN_JOURNAL_INVALID' })
      }
      return { observation, outer, runs: runs.length }
    }))
  }
  const first = await recover()
  expect(await recover()).toEqual(first)
  const { observation, outer, runs } = first
  const reads = observation.calls.filter(c => c.effect === 'read' && c.outcome === 'success')
  const writes = observation.calls.filter(c => c.effect === 'write')
  expect(await readFile(path.join(directory, 'counts'), 'utf8')).toBe(before)
  expect(await content()).toBe(changed)
  const n = stage === 'approved' ? 0 : 1
  expect([counts('model'), counts('read'), counts('approved'), counts('received'), counts('started'), counts('effect')])
    .toEqual([1, 2, 1, n, n, n])
  expect(changed).toBe(n ? 'sample-a+sample-b' : null)
  expect(runs).toBe(['approved', 'effect'].includes(stage) ? 0 : 1)
  expect(outer).toBe(['committed', 'partial'].includes(stage) ? 1 : 0)
  expect(observation.status).toBe(outer ? 'committed' : runs ? 'recorded' : 'partial')
  expect(new Set(observation.calls.map(call => call.callId)).size).toBe(3)
  expect(reads.map(c => c.content).sort()).toEqual(['sample-a', 'sample-b'])
  for (const call of observation.calls) {
    if (!outer && call.outcome === 'success') expect(call.ref).toMatch(/^ptc-call\.[A-Za-z0-9_-]+$/)
    else expect(call).not.toHaveProperty('ref')
  }
  expect(writes).toHaveLength(1)
  const [write] = writes
  expect(write.fileKey).toMatch(/^[a-f0-9]{64}$/)
  expect(write.fileKey).toBe(recoveryFileKey('edit_workspace_file', { path: './result.txt' }))
  expect(write.fileKey).not.toBe(recoveryFileKey('edit_workspace_file', { path: 'unrelated.txt' }))
  expect(write.fileKey).not.toBe(recoveryFileKey('edit_source_workspace_file', { sourceId: 'other', path: 'result.txt' }))
  expect(JSON.stringify(write)).not.toContain('result.txt')
  expect(write).not.toHaveProperty('content')
  if (!runs) expect(write).toMatchObject({ status: 'unknown', outcome: 'unknown', change: 'unknown' })
  else if (stage === 'partial')
    expect(write).toMatchObject({ status: 'settled', outcome: 'failed', change: 'unknown', errorCode: 'COMMAND_FAILED', exitCode: 1 })
  else expect(write).toMatchObject({ status: 'settled', outcome: 'success', change: 'confirmed', fileVersion: expect.stringMatching(/^[a-f0-9]{64}$/) })
  console.info('R3 ' + JSON.stringify({ stage, model: counts('model'), reads: counts('read'), approved: counts('approved'),
    received: counts('received'), started: counts('started'), effects: counts('effect'), changed: changed !== null,
    runs, outer, restoredReads: reads.length, write: write.outcome, change: write.change, exit: write.exitCode,
    evidence: observation.status, matchedFileKey: !!write.fileKey, reopens: 2, extraCalls: 0 }))
}, 45000)

it('pages only a structural receipt from an interrupted program for a later authorized reader', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-ptc-reference-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const project = path.join(directory, 'project')
  await mkdir(project)
  const ws = await localWorkspace(project, { home: path.join(directory, 'home') })
  onTestFinished(() => ws.close())
  const key = { inputId: 'interrupted', start: 2, request: 3, callId: 'outer' }
  const code = 'await tools.read_file({path:"secret-path"})'
  const fileKey = recoveryFileKey('read_file', { path: 'secret-path' })
  async function seed(id) {
    const loc = ws.location(id)
    return withResource(await loc.writer(false), async log => {
      const calls = [{ id: key.callId, name: 'run_code', argumentsJson: JSON.stringify({ code }) }]
      // A malformed sibling has no valid program receipt of its own.
      if (id === 'other') calls.unshift({ id: 'invalid-sibling', name: 'run_code', argumentsJson: '{}' })
      for (const neoTextFact of [
        { type: 'input/admitted', inputId: key.inputId, text: 'Private task' },
        { type: 'turn/start', inputId: key.inputId },
        { type: 'tool/request', inputId: key.inputId, start: key.start, text: '', calls },
      ]) await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })
      const journal = ws.ptcRuns(id, log.records()[0].digest)
      await journal.recordCall({
        sessionId: id, ...key, scriptDigest: scriptDigest(code), descriptorDigest: ptcDigest([]),
        runId: 'run-sample', innerCallId: 'read-1', tool: 'read_file', effect: 'read', argsDigest: ptcDigest({ path: 'secret-path' }), fileKey,
      }, { status: 'settled', outcome: 'success', change: 'none', content: 'secret-output' })
      const { calls: [saved] } = await journal.recover(log, key)
      expect(saved.content).toBe('secret-output')
      expect(saved.fileKey).toBe(fileKey)
      expect(saved.ref).toMatch(/^ptc-call\.[A-Za-z0-9_-]+$/)
      const signal = new AbortController().signal
      const owner = { ...key, sessionId: id, signal, isActive: () => true }
      const reader = savedOutputTool(log, () => ({ status: 'started', start: key.start }), undefined, undefined, () => journal)
      reader.begin(owner)
      const ctx = { ...owner, nestedCall: true, turnSignal: signal, outerCallId: key.callId, callId: 'ptc:run:read' }
      expect((await reader.tool.execute({ kind: 'read', ref: saved.ref }, ctx)).errorCode).toBe('RECORDED_OUTPUT_UNAVAILABLE')
      reader.close()
      await acknowledgeInterruptedTurn(commitLogJournal(log), key.inputId, key.start)
      return saved.ref
    })
  }
  const ref = await seed('source')
  const foreign = await seed('other')
  expect(foreign).not.toBe(ref)
  await withResource(await ws.location('other').writer(true), async log => {
    const inputId = 'nested'
    const start = log.records().length + 1
    const request = start + 1
    for (const neoTextFact of [
      { type: 'input/admitted', inputId, text: 'Read a receipt.' },
      { type: 'turn/start', inputId },
      { type: 'tool/request', inputId, start, text: '',
        calls: [{ id: 'program', name: 'run_code', argumentsJson: '{"code":"return 1"}' }] },
    ]) await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })
    const journal = ws.ptcRuns('other', log.records()[0].digest)
    const grant = { sessionId: 'other', inputId, start, signal: new AbortController().signal, isActive: () => true }
    const ctx = { ...grant, request, nestedCall: true, callId: 'ptc:later:read', outerCallId: 'program',
      signal: new AbortController().signal, turnSignal: grant.signal }
    let withdraw = false
    const port = savedOutputTool(log, () => ({ status: 'started', start }), undefined, undefined, () => ({
      async recover(...args) {
        const saved = await journal.recover(...args)
        if (withdraw) port.retire(inputId, start)
        return saved
      },
    }))
    port.begin(grant)
    const read = context => port.tool.execute({ kind: 'read', ref: foreign, limit: 13 }, context)
    try {
      const receipt = await read(ctx)
      expect(receipt).toMatchObject({ inline: true })
      expect(JSON.parse(receipt.content)).toMatchObject({ source: 'ptc-call', nextOffset: 13 })
      expect((await read({ ...ctx, outerCallId: 'forged' })).errorCode).toBe('RECORDED_OUTPUT_UNAVAILABLE')
      withdraw = true
      expect((await read(ctx)).errorCode).toBe('RECORDED_OUTPUT_UNAVAILABLE')
    } finally { port.close() }
  })
  // No PTC runtime, authorization callback, or source tool exists on reopen.
  const loc = ws.location('source')
  const queries = [
    { kind: 'read', ref: foreign }, { kind: 'read', ref: ref + 'x' }, { kind: 'read', ref, inputId: 'wrong' },
    { kind: 'read', ref, offset: -1 }, { kind: 'find', ref, query: 'secret' },
  ]
  const results = []
  let text = ''
  const model = {
    async generate(request, emit) {
      const last = request.messages.at(-1)
      const call = (id, name, args) => ({ type: 'tools', calls: [{ id, name, argumentsJson: JSON.stringify(args) }] })
      if (last.role === 'user') return call('select', 'tool_search', { names: ['read_saved_output'] })
      if (last.callId !== 'select') results.push(last)
      if (queries.length) return call('bad-' + queries.length, 'read_saved_output', queries.shift())
      if (last.callId.startsWith('page-')) {
        const page = JSON.parse(last.content)
        text += page.text
        if (page.nextOffset === null) { emit('Done'); return { type: 'end' } }
      }
      return call('page-' + text.length, 'read_saved_output', { kind: 'read', ref, offset: text.length, limit: 37 })
    },
  }
  await withResource(await loc.writer(true), async log => withResource(await loc.execute(log, model), async actor => {
    await actor.submit('later', 'Inspect the receipt.', model, true)
    expect((await actor.session.settled('later')).status).toBe('completed')
  }))
  expect(JSON.stringify(results)).not.toContain('secret')
  expect(JSON.stringify(results)).not.toContain(fileKey)
  expect(JSON.parse(text)).toEqual({
    tool: 'read_file', callId: 'read-1', effect: 'read', status: 'settled', outcome: 'success', change: 'none',
  })
  expect(results.slice(0, 5).every(row => row.errorCode)).toBe(true)
  expect(results.filter(row => row.callId.startsWith('page-')).length).toBeGreaterThan(1)
}, 20000)

it.each(['TOOL_EFFECT_UNRESOLVED', 'TOOL_CANCELLED_BEFORE_DISPATCH', 'TOOL_UNAVAILABLE'])(
  'distinguishes a refusal before dispatch (%s) from an uncertain effect', errorCode => {
    expect(callReceipt({ effect: 'write' }, { errorCode, content: 'Not dispatched.' })).toEqual({
      status: 'not-started', outcome: 'denied', change: 'none', errorCode,
    })
  },
)

it('recovers host-only file identities and precise per-call outcomes after reopening', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-ptc-keys-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const project = path.join(directory, 'project')
  await mkdir(project)
  const ws = await localWorkspace(project, { home: path.join(directory, 'home') })
  onTestFinished(() => ws.close())
  const key = { inputId: 'first', start: 2, request: 3, callId: 'script' }
  const refused = ['TOOL_EFFECT_UNRESOLVED', 'TOOL_CANCELLED_BEFORE_DISPATCH', 'TOOL_UNAVAILABLE']
  const calls = [
    ...['update_goal', 'subagent', 'todo_write'].map(tool => ({ tool, args: {} })),
    { tool: 'run_local_command', args: { command: 'private-command', timeoutMs: 9000 }, errorCode: 'COMMAND_START_FAILED' },
    ...[...refused, 'COMMAND_FAILED', undefined].map((errorCode, i) => ({
      tool: 'create_workspace_file', args: { path: 'private-' + i, content: 'private-body' }, errorCode,
    })),
  ]
  const code = calls.map(c => 'try { await tools.' + c.tool + '(' + JSON.stringify(c.args) + ') } catch {}')
    .concat('inspect("done")').join('\n')
  const seed = async id => {
    const log = await ws.location(id).writer(false)
    for (const neoTextFact of [
      { type: 'input/admitted', inputId: key.inputId, text: 'Run the fixture' },
      { type: 'turn/start', inputId: key.inputId },
      { type: 'tool/request', inputId: key.inputId, start: key.start, text: '',
        calls: [{ id: key.callId, name: 'run_code', argumentsJson: JSON.stringify({ code }) }] },
    ]) await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })
    return log
  }
  const journal = log => ws.ptcRuns(log.sessionId, log.records()[0].digest)
  const recover = id => ws.location(id).read(true).then(log =>
    withResource(log, () => journal(log).recover(log, key)))
  const recorded = []
  let dispatched = 0
  const reply = await withResource(await seed('partial'), async log => {
    const { tool } = createPtcRunCodeTool({
      config: normalizePtcConfig({ mode: 'registry', limits: { maxCalls: calls.length },
        execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000 }),
      createRuntime: await loadPtcQuickJsRuntime(), tools: [], hasDeferred: false,
      bindings: [...new Set(calls.map(c => c.tool))].map(name => ({
        effect: ['subagent', 'run_local_command'].includes(name) ? 'execute' : 'write',
        definition: { name, description: 'Synthetic receiver', inputSchema: { type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string' },
            command: { type: 'string' }, timeoutMs: { type: 'integer' } }, additionalProperties: false } },
      })),
      async recordCall(operation, result) {
        if (!operation.phase) recorded.push([operation, result])
        await journal(log).recordCall(operation, result)
      },
    })
    return tool.execute({ code }, { ...key, sessionId: log.sessionId, signal: new AbortController().signal,
      async invokeNestedTool(call) {
        const expected = calls[dispatched++]
        expect(call.name).toBe(expected.tool)
        const { path } = expected.args
        if (expected.errorCode) return { errorCode: expected.errorCode, content: 'private-diagnostic' }
        return { content: JSON.stringify(path ? { path, totalBytes: 12, version: 'f'.repeat(64) } : { accepted: true }) }
      },
    })
  })
  expect(reply.errorCode, JSON.stringify(JSON.parse(reply.content).error)).toBeUndefined()
  const partial = await recover('partial')
  expect(partial.status).toBe('partial')
  expect(partial.calls).toHaveLength(calls.length)
  expect(JSON.stringify([partial, recorded])).not.toContain('private-')
  for (const [i, item] of partial.calls.entries()) {
    const c = calls[i]
    expect(item.tool).toBe(c.tool)
    if (c.args.path) {
      const expected = recoveryFileKey('read_file', { path: c.args.path })
      expect(item.fileKey).toBe(expected)
      expect(recorded[2 * i][0].fileKey).toBe(expected)
      expect(recorded[2 * i + 1][0].fileKey).toBe(expected)
    } else expect(item).not.toHaveProperty('fileKey')
    if (c.args.command) {
      const expected = recoveryOperationKey(c.tool, { command: c.args.command, run_in_background: true })
      expect(expected).toMatch(/^sha256:/)
      expect(item.operationKey).toBe(expected)
      expect(recorded[2 * i][0].operationKey).toBe(expected)
    }
    if (refused.includes(c.errorCode) || c.errorCode === 'COMMAND_START_FAILED') expect(item).toMatchObject({
      status: 'not-started', outcome: 'denied', change: 'none', errorCode: c.errorCode,
    })
    else if (c.errorCode) expect(item).toMatchObject({
      status: 'settled', outcome: 'failed', change: 'unknown', errorCode: c.errorCode,
    })
    else expect(item).toMatchObject({ status: 'settled', outcome: 'success' })
  }

  // Existing v1 partial entries lack a key. Never parse the program text to
  // fill it in. A verified full batch can supply the key from its own args.
  const [operation] = recorded.at(-2)
  const { fileKey, ...legacy } = operation
  const finish = log => log.append({ ops: [{ kind: 'meta', patch: { neoTextFact: {
    type: 'tool/result', ...key, content: reply.content,
  } } }] })
  await withResource(await seed('legacy'), async log => {
    await journal(log).recordCall({ ...legacy, sessionId: log.sessionId })
    expect((await journal(log).recover(log, key)).calls[0]).not.toHaveProperty('fileKey')
    await finish(log)
  })
  expect((await recover('legacy')).calls.at(-1).fileKey).toBe(fileKey)
  await withResource(await seed('whole'), finish)
  const whole = await recover('whole')
  expect(whole.calls.map(c => c.fileKey)).toEqual(partial.calls.map(c => c.fileKey))
  expect(whole.calls.map(c => c.operationKey)).toEqual(partial.calls.map(c => c.operationKey))
  expect(whole.calls.map(c => [c.status, c.errorCode])).toEqual(partial.calls.map(c => [c.status, c.errorCode]))
  expect(JSON.stringify(whole)).not.toContain('private-')
  await withResource(await seed('conflict'), async log => {
    const entry = { ...operation, sessionId: log.sessionId }
    await expect(journal(log).recordCall({ ...entry, fileKey: 'not-a-key' }))
      .rejects.toMatchObject({ code: 'PTC_RUN_JOURNAL_INVALID' })
    await journal(log).recordCall({ ...entry, fileKey: '0'.repeat(64) })
    await expect(journal(log).recordCall(entry, recorded.at(-1)[1]))
      .rejects.toMatchObject({ code: 'PTC_RUN_JOURNAL_CONFLICT' })
    await finish(log)
  })
  await expect(recover('conflict')).rejects.toMatchObject({ code: 'PTC_RUN_JOURNAL_CONFLICT' })
  expect(dispatched).toBe(calls.length)
  console.info('R3-client ' + JSON.stringify(partial.calls.map(({ tool, status, outcome, fileKey, errorCode }) =>
    ({ tool, status, outcome, matchedKey: !!fileKey, errorCode }))))
}, 30000)

it.each(['normal', 'intent failure', 'result failure', 'stop after intent'])(
  'checks admission and never repeats a recorded PTC program after %s', async fault => {
    const directory = await mkdtemp(path.join(tmpdir(), 'neo-ptc-guard-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const project = path.join(directory, 'project')
    await mkdir(project)
    const ws = await localWorkspace(project, { home: path.join(directory, 'home') })
    onTestFinished(() => ws.close())
    const sessionId = 'guard'
    const key = { inputId: 'input', start: 2, request: 3, callId: 'outer' }
    const code = 'await tools.fixture_write({id:"private-argument"}); return "done"'
    const log = await ws.location(sessionId).writer(false)
    onTestFinished(() => log.close())
    for (const neoTextFact of [
      { type: 'input/admitted', inputId: key.inputId, text: 'Fixture' },
      { type: 'turn/start', inputId: key.inputId },
      { type: 'tool/request', inputId: key.inputId, start: key.start, text: '',
        calls: [{ id: key.callId, name: 'run_code', argumentsJson: JSON.stringify({ code }) }] },
    ]) await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })
    const journal = ws.ptcRuns(sessionId, log.records()[0].digest)
    expect(await journal.recover(log, key)).toEqual({ status: 'unknown', runId: null, calls: [] })
    const controller = new AbortController()
    let delivered = 0
    const ctx = {
      ...key, sessionId, signal: controller.signal,
      async invokeNestedTool() {
        delivered++
        return { content: 'private-output' }
      },
    }
    const { tool } = createPtcRunCodeTool({
      config: normalizePtcConfig({ mode: 'registry', execution: { timeoutMs: 5000 }, maxTimeoutMs: 5000 }),
      createRuntime: await loadPtcQuickJsRuntime(), tools: [], hasDeferred: false,
      bindings: [{ effect: 'write', definition: {
        name: 'fixture_write', description: 'Simulate an operation.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      } }],
      recordRun: journal.append,
      async recordCall(operation, result) {
        if (operation.phase === 'prepare') return journal.recordCall(operation)
        if (fault === 'intent failure' && !result) return false
        if (fault === 'result failure' && result) throw new Error('Storage did not acknowledge the result')
        await journal.recordCall(operation, result)
        if (fault === 'stop after intent' && !result) controller.abort()
      },
    })
    const reply = await tool.execute({ code }, ctx)
    const count = fault === 'normal' || fault === 'result failure' ? 1 : 0
    expect(delivered).toBe(count)
    if (fault === 'result failure') expect(reply.outcomeUnknown).toBe(true)
    if (fault === 'intent failure') expect(reply.errorCode).toBe('PTC_RECORD_UNCONFIRMED')
    if (fault === 'stop after intent') await vi.waitFor(async () => {
      expect((await journal.recover(log, key)).calls[0]?.status).toBe('not-started')
    })
    const evidence = await journal.recover(log, key)
    expect(JSON.stringify(evidence)).not.toContain('private-')
    if (fault === 'result failure') expect(evidence.calls[0]).toMatchObject({ outcome: 'unknown', change: 'unknown' })
    if (fault === 'normal') expect(evidence.calls[0]).toMatchObject({ outcome: 'success', change: 'unknown' })
    for (const body of [code, code + ' ']) {
      const repeated = await tool.execute({ code: body }, { ...ctx, signal: new AbortController().signal })
      expect(repeated.errorCode).toBe('PTC_RECORD_UNCONFIRMED')
    }
    expect(delivered).toBe(count)
    expect(await journal.recover(log, key)).toEqual(evidence)
  }, 20000,
)
