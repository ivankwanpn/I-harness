import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import { locateCommittedToolResult, toolContextJournalHeader } from '@ih-neo/commit-log-journal'

const installed = join(
  process.env.ProgramFiles || 'C:/Program Files',
  'I-harness Desktop',
  'resources',
  'gateway',
)
const runtime =
  process.env.IH_NEO_RUNTIME ??
  (process.platform === 'win32' && existsSync(installed) ? installed : undefined)
const entry =
  process.env.IH_NEO_COMMIT_LOG_ENTRY ??
  (runtime && createRequire(join(runtime, 'package.json')).resolve('@i-harness/session-commit-log'))
const storage = entry && (await import(pathToFileURL(entry).href))

const sessionId = 'original-parent'
const inputId = 'parent-input'
const callId = 'selected-call'
const toolName = 'inspect_record'
const call = (id = callId, name = toolName) => ({ id, name, argumentsJson: '{}' })
const requestFact = (start, calls = [call()]) => ({ type: 'tool/request', inputId, start, text: '', calls })
const resultFact = (start, request, changes = {}) => ({
  type: 'tool/result',
  inputId,
  start,
  request,
  callId,
  content: '{"receipt":"fixture"}',
  ...changes,
})

async function native(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'neo-tool-result-'))
  const location = { root, sessionId: options.sessionId ?? sessionId }
  let writer, reader
  onTestFinished(async () => {
    try {
      await reader?.close()
      await writer?.close()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  writer = await storage.createCommitLog(location, {
    header: {
      ...toolContextJournalHeader(location.sessionId),
      fixtureBirth: options.birthLabel ?? 'original',
    },
  })
  const append = (fact) => writer.append({ ops: [{ kind: 'meta', patch: { neoTextFact: fact } }] })
  const anchor = ({ seq, digest }) => seq - 1 + '.' + digest
  async function turn(calls) {
    await append({ type: 'input/admitted', inputId, text: 'native fixture' })
    const start = (await append({ type: 'turn/start', inputId })).seq - 1
    const opening = await append(requestFact(start, calls))
    const reference = {
      sessionId: location.sessionId,
      birth: writer.records()[0].digest,
      inputId,
      start,
      request: opening.seq - 1,
      callId,
      toolName,
    }
    return { reference, requestAnchor: anchor(opening) }
  }
  async function read() {
    await writer.close()
    writer = undefined
    reader = await storage.openCommitLog(location, 'read')
    return reader
  }
  return { turn, append, anchor, read }
}

describe.skipIf(!storage)('committed tool results on fresh native journals', () => {
  it('returns the exact native anchors, stored content and error code through interleaved facts', async () => {
    const f = await native()
    const { reference, requestAnchor } = await f.turn([call('sibling'), call()])
    const { start, request } = reference
    await f.append({ type: 'input/admitted', inputId: 'queued-next', text: 'interleaved control' })
    await f.append(resultFact(start, request, { callId: 'sibling', content: 'another call' }))
    await f.append(resultFact(start, request, { inputId: 'other-owner', content: 'other input' }))
    await f.append(resultFact(start + 1, request, { content: 'other turn' }))
    await f.append(resultFact(start, request + 1, { content: 'other request' }))
    const content = '{"receipt":"exact error payload"}'
    const found = await f.append(
      resultFact(start, request, { content, errorCode: 'FILE_NOT_FOUND', modelContext: '{"fixture":true}' }),
    )
    await f.append({ type: 'turn/failed', inputId, start, code: 'STOPPED_BY_FIXTURE' })
    // Equivocal late data belongs outside the window and must never be consulted.
    await f.append(resultFact(start, request, { content: 'late copy' }))
    const log = await f.read()
    const raw = log.records()
    const reader = {
      open: log.open,
      sessionId: log.sessionId,
      header: () => log.header(),
      records: () =>
        new Proxy(raw, {
          get(target, key, receiver) {
            if (key === '1' || key === String(raw.length - 1) || key === Symbol.iterator)
              throw new Error('Read outside the indexed lookup window')
            return Reflect.get(target, key, receiver)
          },
        }),
    }
    expect(locateCommittedToolResult(reader, reference)).toStrictEqual({
      requestAnchor,
      resultAnchor: f.anchor(found),
      content,
      errorCode: 'FILE_NOT_FOUND',
    })
  })

  it('rejects stale session birth, mismatched ownership, and missing or mistyped point records', async () => {
    const f = await native()
    const { reference, requestAnchor } = await f.turn()
    const { start, request } = reference
    const result = await f.append(resultFact(start, request))
    const log = await f.read()
    expect(locateCommittedToolResult(log, reference)).toStrictEqual({
      requestAnchor,
      resultAnchor: f.anchor(result),
      content: '{"receipt":"fixture"}',
    })
    for (const change of [
      { sessionId: 'other-parent' },
      { birth: 'f'.repeat(64) },
      { birth: '0.' + reference.birth },
      { inputId: 'other-input' },
      { start: 1 },
      { request: request + 1 },
      { callId: 'missing' },
      { toolName: 'other_tool' },
      { request: Number.MAX_SAFE_INTEGER },
    ])
      expect(locateCommittedToolResult(log, { ...reference, ...change })).toBeUndefined()

    const recreated = await native({ birthLabel: 'replacement' })
    const replacement = await recreated.turn()
    await recreated.append(resultFact(replacement.reference.start, replacement.reference.request))
    const newer = await recreated.read()
    expect(locateCommittedToolResult(newer, reference)).toBeUndefined()
    expect(locateCommittedToolResult(newer, replacement.reference)).toBeDefined()
    await log.close()
    expect(locateCommittedToolResult(log, reference)).toBeUndefined()
  })

  it.each(['pending', 'next request', 'end', 'failure', 'stop', 'interruption'])(
    'ignores a missing result or one committed after the same-turn boundary (%s)',
    async (boundary) => {
      const f = await native()
      const { reference } = await f.turn()
      const { start, request } = reference
      await f.append(resultFact(start, request, { inputId: 'unrelated-input' }))
      const close = {
        'next request': requestFact(start),
        end: { type: 'turn/end', inputId, start, answer: 'done' },
        failure: { type: 'turn/failed', inputId, start, code: 'FAILED' },
        stop: { type: 'turn/stopped', inputId, start },
        interruption: { type: 'turn/interrupted', inputId, start },
      }[boundary]
      if (close) {
        await f.append(close)
        await f.append(resultFact(start, request))
      }
      expect(locateCommittedToolResult(await f.read(), reference)).toBeUndefined()
    },
  )

  it.each(['result', 'call'])('rejects a duplicate %s in the requested batch', async (duplicate) => {
    const f = await native()
    const { reference } = await f.turn(duplicate === 'call' ? [call(), call(callId, 'other_tool')] : [call()])
    await f.append(resultFact(reference.start, reference.request))
    if (duplicate === 'result') await f.append(resultFact(reference.start, reference.request))
    expect(locateCommittedToolResult(await f.read(), reference)).toBeUndefined()
  })

  it('locates the two results independently when the same turn reuses a call ID', async () => {
    const f = await native()
    const { reference, requestAnchor } = await f.turn()
    const { start, request } = reference
    const first = await f.append(resultFact(start, request, { content: 'first result' }))
    const next = await f.append(requestFact(start))
    const second = await f.append(resultFact(start, next.seq - 1, { content: 'second result' }))
    const log = await f.read()
    expect(locateCommittedToolResult(log, reference)).toStrictEqual({
      requestAnchor,
      resultAnchor: f.anchor(first),
      content: 'first result',
    })
    expect(locateCommittedToolResult(log, { ...reference, request: next.seq - 1 })).toStrictEqual({
      requestAnchor: f.anchor(next),
      resultAnchor: f.anchor(second),
      content: 'second result',
    })
  })
})
