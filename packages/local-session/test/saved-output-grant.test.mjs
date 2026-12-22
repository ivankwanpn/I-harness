import { createHash } from 'node:crypto'
import { it, expect, vi } from 'vitest'
import { toolContextJournalHeader } from '@ih-neo/commit-log-journal'
import { webResultRef } from '../src/ptc-web-results.mjs'
import { publishedOutputRef, savedOutputTool } from '../src/saved-outputs.mjs'

it('requires the actual turn signal and releases observation on retirement without closing the journal', async () => {
  const read = vi.fn(() => {
    throw Error('unexpected read')
  })
  const log = { open: true, sessionId: 'source', records: read, close: vi.fn() }
  const caller = new AbortController(),
    foreign = new AbortController()
  const state = { status: 'started', start: 3 },
    port = savedOutputTool(log, () => state),
    grant = {
      sessionId: 'source',
      inputId: 'question',
      start: 3,
      signal: caller.signal,
      isActive: () => true,
    }
  const ctx = {
    sessionId: 'source',
    inputId: 'question',
    start: 3,
    signal: caller.signal,
    request: 5,
    callId: 'reader',
  }
  const refused = async (context) =>
    expect(await port.tool.execute({ kind: 'list' }, context)).toMatchObject({
      errorCode: 'RECORDED_OUTPUT_UNAVAILABLE',
    })
  await refused(ctx)
  port.begin(grant)
  await refused({ ...ctx, signal: foreign.signal })
  await refused({ ...ctx, inputId: 'another' })
  await refused({ ...ctx, sessionId: 'another' })
  await refused({ ...ctx, start: 2 })
  await refused({ ...ctx, nestedCall: true, turnSignal: foreign.signal })
  port.retire('question', 3)
  await refused(ctx)
  port.begin({ ...grant, isActive: () => false })
  await refused(ctx)
  port.close()
  await refused(ctx)
  expect(read).not.toHaveBeenCalled()
  expect(log.close).not.toHaveBeenCalled()
  expect(caller.signal.aborted).toBe(false)
})

function liveJournal() {
  const sessionId = 'synthetic-saved-output'
  const header = toolContextJournalHeader(sessionId)
  const records = []
  function append(op) {
    const revision = records.length
    const digest = createHash('sha256').update(JSON.stringify([revision, op])).digest('hex')
    records.push({ seq: revision + 1, digest, entries: [], ops: [op] })
    return revision
  }
  const commit = neoTextFact => append({ kind: 'meta', patch: { neoTextFact } })
  append({ kind: 'header', value: header })
  const inputId = 'active'
  commit({ type: 'input/admitted', inputId, text: 'Inspect recorded results' })
  const start = commit({ type: 'turn/start', inputId })
  const controller = new AbortController()
  const owner = { sessionId, inputId, start, signal: controller.signal }
  const log = { open: true, sessionId, header: () => header, records: () => records }
  const port = savedOutputTool(log, () => ({ status: 'started', start }))
  port.begin({ ...owner, isActive: () => true })
  function request(tools, args = {}) {
    const calls = Object.entries(tools).map(([id, name]) => ({ id, name, argumentsJson: JSON.stringify(args) }))
    const request = commit({ type: 'tool/request', inputId, start, text: '', calls })
    return { ...owner, request, callId: calls.at(-1).id }
  }
  function result(ctx, callId, content, errorCode) {
    const revision = commit({
      type: 'tool/result', inputId, start, request: ctx.request, callId, content,
      ...(errorCode && { errorCode }),
    })
    return publishedOutputRef(log, revision, 'read_file', content)
  }
  const read = (ctx, args) => port.tool.execute(args, ctx)
  async function page(ctx, args) {
    const reply = await read(ctx, args)
    expect(reply.errorCode).toBeUndefined()
    return JSON.parse(reply.content)
  }
  return { request, result, read, page, controller, port }
}

it('refreshes prior committed batches for native and nested readers while keeping old cursors pinned', async () => {
  const f = liveJournal()
  try {
    const batch = f.request({ ok: 'read_file', missing: 'read_file' })
    const first = f.result(batch, 'ok', 'MARK-first')
    const failed = f.result(batch, 'missing', 'MARK-missing', 'FILE_NOT_FOUND')
    expect(first).toMatch(/^ro1\.[a-f0-9]{64}$/)
    const early = f.request({ sibling: 'read_file', reader: 'read_saved_output' })
    const sibling = f.result(early, 'sibling', 'MARK-sibling')
    const list = { kind: 'list', tool: 'read_file', inputId: 'active' }
    const find = { ...list, kind: 'find', query: 'MARK-' }
    const prior = await f.page(early, { ...list, limit: 1 })
    expect(prior.rows.map(r => r.ref)).toEqual([first])
    expect(prior.nextCursor).toBeTruthy()
    expect((await f.page(early, find)).rows.map(r => r.ref)).toEqual([first, failed])
    expect(await f.page(early, { kind: 'read', ref: failed })).toMatchObject({
      text: 'MARK-missing', record: { errorCode: 'FILE_NOT_FOUND' },
    })
    expect((await f.read(early, { kind: 'read', ref: sibling })).errorCode).toBe('RECORDED_OUTPUT_UNAVAILABLE')

    f.result(early, 'reader', JSON.stringify(prior))
    const outer = f.request({ program: 'run_code' })
    const later = {
      ...outer, nestedCall: true, outerCallId: outer.callId, callId: 'ptc:run:lookup',
      turnSignal: outer.signal, signal: new AbortController().signal,
    }
    expect((await f.page(later, list)).rows.map(r => r.ref)).toEqual([first, failed, sibling])
    expect((await f.page(later, find)).rows.map(r => r.ref)).toEqual([first, failed, sibling])
    expect((await f.page(later, { kind: 'read', ref: sibling })).text).toBe('MARK-sibling')
    const resumed = await f.page(later, { ...list, cursor: prior.nextCursor })
    expect(resumed.headAnchor).toBe(prior.headAnchor)
    expect(resumed.rows.map(r => r.ref)).toEqual([failed])
    expect(resumed.nextCursor).toBeNull()
    expect((await f.page(later, list)).rows.map(r => r.ref)).toEqual([first, failed, sibling])
    f.controller.abort()
    expect((await f.read(later, { kind: 'read', ref: sibling })).errorCode).toBe('RECORDED_OUTPUT_UNAVAILABLE')
  } finally {
    f.port.close()
  }
})

it('requires a real reader call or its PTC host at the requested revision', async () => {
  const f = liveJournal()
  try {
    const origin = f.request({ source: 'read_file' })
    const ref = f.result(origin, 'source', 'prior batch')
    const ctx = f.request({ other: 'read_file', read: 'read_saved_output' })
    const args = { kind: 'read', ref }
    for (const fields of [
      { request: ctx.start }, { request: ctx.request - 1 }, { request: ctx.request + 1 },
      { request: String(ctx.request) }, { callId: 'not-in-request' }, { callId: 'other' },
      { nestedCall: true, outerCallId: 'read', turnSignal: ctx.signal },
    ]) {
      const result = await f.read({ ...ctx, ...fields }, args)
      expect(result.errorCode, JSON.stringify(fields)).toBe('RECORDED_OUTPUT_UNAVAILABLE')
      expect(result.content).not.toContain('prior batch')
    }
    expect((await f.page(ctx, args)).text).toBe('prior batch')
  } finally {
    f.port.close()
  }
})

it('checks the caller of committed web references, including a cached page', async () => {
  const f = liveJournal()
  try {
    const code = 'await tools.web_fetch({url:"https://example.test/"})'
    const source = f.request({ program: 'run_code' }, { code })
    const step = {
      tool: 'web_fetch', effect: 'read', callId: 'fetch-1', status: 'settled', dispatched: true,
      handlerInvoked: true, started: true, ignoredSettlement: false, args: { url: 'https://example.test/' },
      outcome: { kind: 'success', value: { url: 'https://example.test/', content: 'example text',
        trust: 'untrusted-web-content', truncated: false } },
    }
    const runId = 'program-1'
    const ref = webResultRef(source.request, runId, step)
    expect(ref).toMatch(/^ptc-web\./)
    f.result(source, 'program', JSON.stringify({
      type: 'ptc/run', version: 1, status: 'completed', registry: true, runId, calls: [step],
      scriptDigest: 'sha256:' + createHash('sha256').update(code).digest('hex'), scriptBytes: Buffer.byteLength(code),
    }))
    const reader = f.request({ other: 'read_file', reader: 'read_saved_output' })
    const args = { kind: 'read', ref }
    expect((await f.read({ ...reader, callId: 'unknown' }, args)).errorCode).toBe('RECORDED_OUTPUT_UNAVAILABLE')
    expect((await f.page(reader, args)).text).toBe('example text')
    for (const changes of [{ request: 1000 }, { callId: 'other' }, { callId: 'unknown' }])
      expect((await f.read({ ...reader, ...changes }, args)).errorCode).toBe('RECORDED_OUTPUT_UNAVAILABLE')
  } finally {
    f.port.close()
  }
})

it('does not expose same-batch or future results through a known ref or a newer cursor', async () => {
  const f = liveJournal()
  try {
    const early = f.request({ sibling: 'read_file', reader: 'read_saved_output' })
    const sibling = f.result(early, 'sibling', 'restricted-one')
    f.result(early, 'reader', '{"kind":"list","rows":[]}')
    const batch = f.request({ next: 'read_file' })
    const future = f.result(batch, 'next', 'restricted-two')
    const later = f.request({ reader2: 'read_saved_output' })
    const list = { kind: 'list', tool: 'read_file' }
    const { nextCursor } = await f.page(later, { ...list, limit: 1 })
    expect(nextCursor).toBeTruthy()
    expect((await f.page(early, list)).rows).toEqual([])
    expect((await f.page(early, { kind: 'find', query: 'restricted-' })).rows).toEqual([])
    for (const ref of [sibling, future])
      expect((await f.read(early, { kind: 'read', ref })).errorCode).toBe('RECORDED_OUTPUT_UNAVAILABLE')
    expect((await f.read(early, { ...list, cursor: nextCursor })).errorCode).toBe('RECORDED_OUTPUT_CURSOR_INVALID')
    const signal = AbortSignal.abort(new Error('cancelled request'))
    await expect(f.read({ ...later, signal }, list)).rejects.toBe(signal.reason)
  } finally {
    f.port.close()
  }
})
