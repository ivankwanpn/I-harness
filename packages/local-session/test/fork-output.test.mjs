import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { enumerateCommittedOutputs, toolContextJournalHeader } from '@ih-neo/commit-log-journal'
import { renderToolContent } from '@ih-neo/contracts'
import { createRecordedOutputIndex, recordedOutputRef } from '@ih-neo/history-context'
import { forkBirth, newForkRequest } from '@ih-neo/session-fork'
import { captureForkHistory, readForkHistory, readForkOutputRecords } from '../src/fork-history.mjs'
import { withResource } from '../src/resource.mjs'
import * as neoCommitLog from '@ih-neo/session-commit-log'

const scope = 'synthetic-fork-output-scope'
const sourceId = 'source'
const hash = (s) => createHash('sha256').update(s).digest('hex')
const context = '{ "toolNotice": { "example": true } }'
const projectedContext = JSON.stringify(JSON.parse(context))
const originals = [
  { content: 'fixture-original 🌐\r\n'.repeat(4096) },
  { content: '  wrapped text\r\n  ', modelContext: context },
  { content: '{"result":"value","ordered":1}', modelContext: context },
  {
    content: '{\r\n  "ordered": 2, "result": "value"\r\n}\t',
    modelContext: context,
    errorCode: 'FIXTURE_ERROR',
  },
  { content: '{"modelContext":{"toolOwned":true},"result":"raw"}', modelContext: context },
  { content: '{"result":1,"result":2}', modelContext: context },
  { content: '{"2":0,"1":0}', modelContext: context },
]
const imageData =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR7cAAAAASUVORK5CYII='
const imageBytes = Buffer.from(imageData, 'base64')
const image = {
  sha256: hash(imageBytes),
  mediaType: 'image/png',
  bytes: imageBytes.length,
  width: 1,
  height: 1,
}
const imagePayload = { mediaType: image.mediaType, dataBase64: imageData }
const append = (log, neoTextFact) => log.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })
const anchor = (r) => `${r.seq - 1}.${r.digest}`

async function turn(log, inputId, outputs, options = {}) {
  const admitted = await append(log, {
    type: 'input/admitted',
    inputId,
    text: 'Input ' + inputId,
    ...options.admission,
  })
  const startFact = await append(log, { type: 'turn/start', inputId })
  const start = startFact.seq - 1
  const calls = outputs.map((_, i) => ({ id: 'call-' + i, name: 'fixture_tool', argumentsJson: '{}' }))
  const request = await append(log, { type: 'tool/request', inputId, start, text: '', calls })
  const results = []
  for (const [index, output] of outputs.entries()) {
    results.push(
      await append(log, {
        type: 'tool/result',
        inputId,
        start,
        request: request.seq - 1,
        callId: calls[index].id,
        ...output,
      }),
    )
  }
  const end = await append(
    log,
    options.fail
      ? { type: 'turn/failed', inputId, start, code: 'FIXTURE_FAILED' }
      : { type: 'turn/end', inputId, start, answer: 'Answer ' + inputId },
  )
  return { admitted, start, request, results, end }
}

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-fork-original-output-'))
  t.onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true })
  })
  const storage = neoCommitLog
  const root = path.join(directory, 'sessions')
  await mkdir(root)
  const create = (sessionId, header = {}) =>
    storage.createCommitLog(
      { root, sessionId },
      {
        header: { ...toolContextJournalHeader(sessionId), ...header },
      },
    )
  const open = (sessionId) => storage.openCommitLog({ root, sessionId }, 'read')
  const writer = (sessionId) => storage.openCommitLog({ root, sessionId }, 'write')
  const remove = (sessionId) =>
    unlink(path.join(root, sessionId, `session.v${storage.COMMIT_LOG_GENERATION}.jsonl`))
  const capture = async (log, cut, boundary = 'through', sourceInputId) => {
    const op = newForkRequest(log.sessionId, anchor(cut), boundary, { sourceInputId })
    const snapshot = await captureForkHistory(log, op.operation, () => imagePayload)
    return { ...op, snapshot, header: forkBirth(scope, op.operation, op.proof, snapshot) }
  }
  return { storage, create, open, writer, remove, capture }
}

function readOutputs(log, signal) {
  return readForkOutputRecords(log.header(), log.records()[0].digest, signal)
}

it('keeps committed tool-result images as validated reference-only history across a fork snapshot', async (t) => {
  const f = await fixture(t)
  const { born } = await withResource(await f.create(sourceId), async (log) => {
    const result = await turn(log, 'pictured', [{ content: 'captured', images: [image] }])
    return { born: await f.capture(log, result.end) }
  })
  const encoded = JSON.parse(born.snapshot.content)
  const tool = encoded.turns[0].messages.find((message) => message.role === 'tool')
  expect(tool).toEqual({
    role: 'tool',
    callId: 'call-0',
    content: 'captured',
    images: [image],
    imageDelivery: 'reference',
  })
  const history = readForkHistory(born.header)
  expect(history.turns[0].messages.find((message) => message.role === 'tool')).toEqual(tool)
})

it(
  'preserves exact native outputs and old model bytes across a cold fork and a nested fork with deleted sources',
  async (t) => {
    const f = await fixture(t)
    const { born, sourceBirth, first, native } = await withResource(await f.create(sourceId), async (log) => {
      const first = await turn(log, 'selected', originals)
      await turn(log, 'failed', [{ content: 'excluded failed output' }], { fail: true })
      const draft = await turn(log, 'draft', [{ content: 'excluded following output' }], {
        admission: { images: [image] },
      })
      const born = await f.capture(log, draft.admitted, 'before', 'draft')
      expect((await f.capture(log, first.end, 'through', 'selected')).snapshot.sourceBirth).toBe(
        born.snapshot.sourceBirth,
      )
      const native = await enumerateCommittedOutputs(log, { throughAnchor: anchor(first.end) })
      return { born, sourceBirth: log.records()[0].digest, first, native }
    })
    const encoded = JSON.parse(born.snapshot.content)
    expect(encoded.version).toBe(1)
    expect(encoded.turns.map((r) => r.inputId)).toEqual(['selected'])
    const payloads = encoded.turns[0].outputs.records
    expect(payloads.map((r) => r.encoding)).toEqual([
      'message',
      'wrapped-result',
      'merged-object',
      'literal',
      'wrapped-result',
      'literal',
      'literal',
    ])
    expect(payloads.map((r) => r.raw)).toEqual([
      undefined,
      undefined,
      undefined,
      originals[3].content,
      undefined,
      originals[5].content,
      originals[6].content,
    ])
    const legacySize = Buffer.byteLength(
      JSON.stringify({
        ...encoded,
        outputEvidence: undefined,
        turns: encoded.turns.map(({ outputs, ...view }) => view),
      }),
    )
    expect(Buffer.byteLength(born.snapshot.content) - legacySize).toBe(2164)
    const expectedModel = originals.map((o) => renderToolContent(o.content, o.modelContext))
    expect(encoded.turns[0].messages.filter((m) => m.role === 'tool').map((m) => m.content)).toEqual(
      expectedModel,
    )
    expect(readForkHistory(born.header)).toMatchObject({
      draft: { content: 'Input draft', images: [image] },
      draftImages: [imagePayload],
    })
    const selectedId = born.operation.targetSessionId
    await (await f.create(selectedId, born.header)).close()
    await f.remove(sourceId)
    await expect(f.open(sourceId)).rejects.toBeInstanceOf(f.storage.CommitLogNotFoundError)
    const ref = recordedOutputRef(sourceBirth, anchor(first.results[0]))
    const nativeIndex = await createRecordedOutputIndex({
      sessionId: sourceId,
      birth: sourceBirth,
      headAnchor: native.headAnchor,
      records: native.rows,
    })
    const query = { kind: 'read', ref, offset: 35000, limit: 64 }
    const nativePage = await nativeIndex.page(query)
    nativeIndex.dispose()
    expect(nativePage).toMatchObject({ kind: 'read', offset: 35000 })
    const cold = await withResource(await f.open(selectedId), async (log) => {
      expect(
        readForkHistory(log.header())
          .turns[0].messages.filter((m) => m.role === 'tool')
          .map((m) => m.content),
      ).toEqual(expectedModel)
      const rows = readOutputs(log)
      expect(rows).toBe(readOutputs(log))
      const index = await createRecordedOutputIndex({
        sessionId: selectedId,
        birth: log.records()[0].digest,
        headAnchor: anchor(log.records().at(-1)),
        records: rows,
      })
      const forkPage = await index.page(query)
      const literalWithContext = await index.page({
        kind: 'read',
        ref: recordedOutputRef(sourceBirth, anchor(first.results[3])),
      })
      index.dispose()
      expect(forkPage).toEqual({
        ...nativePage,
        record: { ...nativePage.record, provenance: 'inherited-original' },
      })
      expect(literalWithContext).toMatchObject({ kind: 'read', text: originals[3].content })
      expect(literalWithContext.record).not.toHaveProperty('modelContext')
      expect(JSON.stringify(literalWithContext)).not.toContain('toolNotice')
      return rows
    })
    expect(cold.map((row) => row.content)).toEqual(originals.map((o) => o.content))
    expect(cold.map((row) => row.modelContext)).toEqual(
      originals.map((o) => o.modelContext && projectedContext),
    )
    expect(cold.map((row) => renderToolContent(row.content, row.modelContext))).toEqual(expectedModel)
    expect(JSON.parse(JSON.stringify(cold[1]))).not.toHaveProperty('modelContext')
    expect(cold).toEqual(
      first.results.map((r, i) => ({
        provenance: 'inherited-original',
        sourceSessionId: sourceId,
        sourceBirth,
        inputId: 'selected',
        start: first.start,
        request: first.request.seq - 1,
        revision: r.seq - 1,
        requestAnchor: anchor(first.request),
        resultAnchor: anchor(r),
        callId: 'call-' + i,
        tool: 'fixture_tool',
        content: originals[i].content,
        ...(originals[i].errorCode && { errorCode: originals[i].errorCode }),
      })),
    )

    const { next, childBirth, own } = await withResource(await f.writer(selectedId), async (log) => {
      const own = await turn(log, 'branch-turn', [{ content: 'branch native output' }])
      const next = await f.capture(log, own.end, 'through', 'branch-turn')
      return { next, childBirth: log.records()[0].digest, own }
    })
    const nextId = next.operation.targetSessionId
    await (await f.create(nextId, next.header)).close()
    await f.remove(selectedId)
    const coldNested = await withResource(await f.open(nextId), readOutputs)
    expect(coldNested.slice(0, cold.length)).toEqual(cold)
    expect(coldNested.slice(0, cold.length).map((row) => row.modelContext)).toEqual(
      cold.map((row) => row.modelContext),
    )
    expect(coldNested.at(-1)).toMatchObject({
      provenance: 'inherited-original',
      sourceSessionId: selectedId,
      sourceBirth: childBirth,
      requestAnchor: anchor(own.request),
      resultAnchor: anchor(own.results[0]),
      content: 'branch native output',
    })
    expect(JSON.parse(next.snapshot.content).turns[0].outputs).toEqual(encoded.turns[0].outputs)
  },
)

  it(
  'carries legacy model views into a mixed nested fork without following their live source',
  async (t) => {
    const f = await fixture(t)
    const text = '{ "result": "historical value" }'
    const candidate = await withResource(await f.create(sourceId), async (log) => {
      const completed = await turn(log, 'older', [{ content: text, modelContext: context }])
      return f.capture(log, completed.end)
    })
    const legacy = JSON.parse(candidate.snapshot.content)
    delete legacy.outputEvidence
    for (const inherited of legacy.turns) delete inherited.outputs
    const legacyHeader = forkBirth(scope, candidate.operation, candidate.proof, {
      ...candidate.snapshot,
      content: JSON.stringify(legacy),
    })
    const legacyId = candidate.operation.targetSessionId
    const { old, target } = await withResource(await f.create(legacyId, legacyHeader), async (log) => {
      const [old] = readOutputs(log)
      const own = await turn(log, 'current', [{ content: 'new', modelContext: context }])
      const target = await f.capture(log, own.end)
      return { old, target }
    })
    expect(old).toMatchObject({
      provenance: 'inherited-view',
      sourceSessionId: sourceId,
      content: renderToolContent(text, context),
    })
    expect(old).not.toHaveProperty('sourceBirth')
    expect(old).not.toHaveProperty('resultAnchor')
    expect(old).not.toHaveProperty('modelContext')
    await (await f.create(target.operation.targetSessionId, target.header)).close()
    await f.remove(legacyId)
    const rows = await withResource(await f.open(target.operation.targetSessionId), async (log) => {
      const records = readOutputs(log)
      const index = await createRecordedOutputIndex({
        sessionId: log.sessionId,
        birth: log.records()[0].digest,
        headAnchor: anchor(log.records().at(-1)),
        records,
      })
      const listed = await index.page({ kind: 'list' })
      index.dispose()
      expect(listed.rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ inputId: 'older', ref: expect.stringMatching(/^rov1\./), exact: false }),
          expect.objectContaining({ inputId: 'current', ref: expect.stringMatching(/^ro1\./), exact: true }),
        ]),
      )
      return records
    })
    expect(rows).toEqual([
      old,
      expect.objectContaining({
        provenance: 'inherited-original',
        sourceSessionId: legacyId,
        content: 'new',
      }),
    ])
  },
)

it(
  'rejects malformed output evidence even in a hash-bound snapshot and admits no output past the cut',
  async (t) => {
    const f = await fixture(t)
    const { born, following } = await withResource(await f.create(sourceId), async (log) => {
      const first = await turn(log, 'selected', [
        { content: 'selected callback', modelContext: context },
        { content: 'same batch' },
      ])
      const following = await turn(log, 'following', [{ content: 'later output' }])
      return { born: await f.capture(log, first.end), following }
    })
    const forkScope = hash('fixture native target birth')
    expect(readForkOutputRecords(born.header, forkScope)).toHaveLength(2)
    expect(() =>
      readForkOutputRecords({ ...born.header, forkContent: born.snapshot.content + ' ' }, forkScope),
    ).toThrow(expect.objectContaining({ code: 'FORK_SNAPSHOT_INVALID' }))
    for (const corrupt of [
      (data) => {
        data.turns[0].outputs.sourceBirth = '3'.repeat(64)
      },
      (data) => {
        data.turns[0].outputs.records[0].resultAnchor = anchor(following.results[0])
      },
      (data) => {
        data.turns[0].outputs.records[0].contentJsonSha256 = '1'.repeat(64)
      },
      (data) => {
        delete data.turns[0].outputs.records[1].encoding
      },
      (data) => {
        data.turns[0].outputs.records[1].requestAnchor =
          data.turns[0].outputs.records[0].requestAnchor.replace(/[a-f0-9]{64}$/, '1'.repeat(64))
      },
      (data) => {
        data.turns[0].messages.find((m) => m.role === 'tool').callId = 'wrong-call'
      },
      (data) => {
        delete data.turns[0].outputs
      },
    ]) {
      const data = JSON.parse(born.snapshot.content)
      corrupt(data)
      const header = forkBirth(scope, born.operation, born.proof, {
        ...born.snapshot,
        content: JSON.stringify(data),
      })
      expect(() => readForkOutputRecords(header, forkScope)).toThrow(
        expect.objectContaining({ code: 'FORK_SNAPSHOT_INVALID' }),
      )
    }
    const controller = new AbortController()
    controller.abort(Error('Stop reading fork'))
    expect(() => readForkOutputRecords(born.header, forkScope, controller.signal)).toThrow(
      'Stop reading fork',
    )
  },
)
