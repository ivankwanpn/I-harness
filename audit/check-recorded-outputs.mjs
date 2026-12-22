import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { json, sha } from './active-turn-fixture.mjs'
import {
  completedWireWitness,
  marker,
  recorded,
  recordedOutputsFixture,
  rootSession,
} from './recorded-outputs-fixture.mjs'

const help =
  'node audit/check-recorded-outputs.mjs (--runtime GATEWAY | --portable DIR) --out QA_DIR --expect gap|green|same-turn [--legacy-portable DIR] [--model-output] [--completed-wire [--baseline-report FILE]]'
const { values } = parseArgs({
  options: {
    runtime: { type: 'string' },
    portable: { type: 'string' },
    out: { type: 'string' },
    expect: { type: 'string', default: 'green' },
    'legacy-portable': { type: 'string' },
    'model-output': { type: 'boolean' },
    'completed-wire': { type: 'boolean' },
    'baseline-report': { type: 'string' },
    help: { type: 'boolean' },
  },
})
if (values.help) {
  console.log(help)
  process.exit(0)
}
assert.ok(values.out && Boolean(values.runtime) !== Boolean(values.portable), help)
assert.ok(['gap', 'green', 'same-turn'].includes(values.expect), help)
if (values.expect === 'same-turn')
  assert.ok(!values['completed-wire'] && !values['legacy-portable'] && !values['baseline-report'], help)
assert.ok(
  values.expect === 'green' || !values['model-output'],
  '--model-output requires the candidate feature',
)
assert.ok(!values['baseline-report'] || (values.expect === 'green' && values['completed-wire']), help)
assert.ok(
  !values['completed-wire'] || values.expect === 'gap' || values['model-output'],
  'the candidate wire comparison requires --model-output',
)
const repo = fileURLToPath(new URL('../', import.meta.url))
const artifact = await fs.realpath(values.portable ?? values.runtime)
const parent = await fs.realpath(values.out)
for (const source of [repo, artifact]) {
  const relative = path.relative(source, parent)
  assert.ok(
    relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative),
    '--out must be outside the checkout and artifact',
  )
}
const portableProgram = (directory) => ({
  node: path.join(directory, 'resources', 'node', process.platform === 'win32' ? 'node.exe' : 'node'),
  cli: path.join(directory, 'resources', 'app', 'cli.mjs'),
  runtime: path.join(directory, 'resources', 'gateway'),
})
const program = values.portable
  ? portableProgram(artifact)
  : { node: process.execPath, cli: path.join(repo, 'apps', 'cli', 'src', 'cli.mjs'), runtime: artifact }
await Promise.all(Object.values(program).map((name) => fs.access(name)))
const portable =
  values.portable && JSON.parse(await fs.readFile(path.join(artifact, 'portable-receipt.json'), 'utf8'))
if (values.expect === 'gap')
  assert.equal(
    portable?.source.commit,
    '264656d7fe19a652c1012319f82a81251b89a852',
    'the gap comparison uses the frozen 264656d7 portable',
  )
const root = await fs.mkdtemp(
  path.join(parent, `neo-recorded-outputs-${values['completed-wire'] ? 'wire-' : ''}${values.expect}-`),
)
const report = {
  root,
  expected: values.expect,
  program,
  source: portable?.source,
  artifact,
  payloadSha256: portable?.payloadSha256,
  cliSha256: sha(await fs.readFile(program.cli)),
  invocation: process.argv,
}
const fixture = values['completed-wire']
  ? undefined
  : await recordedOutputsFixture(root, program, Boolean(values.portable))

const outputs = (label, operation, args = [], session = rootSession) =>
  fixture.cli(label, ['outputs', operation, ...args], { session })

async function page(label, kind, args, session = rootSession) {
  const out = await outputs(label, kind, args, session)
  assert.equal(out.code, 0, out.stderr || out.stdout)
  assert.equal(out.data.kind, kind)
  if (out.data.sessionId !== undefined) {
    assert.equal(out.data.sessionId, session)
    assert.match(out.data.birth, /^[a-f0-9]{64}$/)
    assert.match(out.data.headAnchor, /^\d+\.[a-f0-9]{64}$/)
  }
  return out.data
}

function exactRecord(row, expected, birth, provenance, source = rootSession) {
  assert.ok(row)
  assert.match(row.ref, /^ro1\.[a-f0-9]{64}$/)
  assert.equal(row.provenance, provenance)
  assert.equal(row.exact, true)
  assert.equal(row.sourceSessionId, source)
  assert.equal(row.sourceBirth, birth)
  assert.equal(row.resultAnchor, expected.resultAnchor)
  assert.equal(row.requestAnchor, expected.requestAnchor)
  assert.equal(row.revision, expected.revision)
  assert.equal(row.request, expected.request)
  assert.equal(row.tool, expected.tool)
  assert.equal(row.callId, expected.callId)
  assert.equal(row.inputId, expected.inputId)
  assert.equal(row.errorCode ?? undefined, expected.errorCode)
  assert.equal(row.status, expected.errorCode ? 'error' : 'recorded')
  assert.equal(row.totalUnits, expected.content.length)
  assert.equal(row.content, undefined)
}

function checkText(read, ref, original, offset, limit) {
  assert.equal(read.record.ref, ref)
  assert.equal(read.offsetUnit, 'utf16')
  assert.equal(read.offset, offset)
  assert.equal(read.totalUnits, original.length)
  assert.equal(read.fieldBytes, Buffer.byteLength(original))
  assert.equal(read.fieldSha256, sha(original))
  assert.equal(read.pageBytes, Buffer.byteLength(read.text))
  assert.ok(read.text.length <= limit)
  assert.equal(read.text, original.slice(offset, offset + read.text.length))
  assert.equal(
    read.nextOffset,
    offset + read.text.length < original.length ? offset + read.text.length : null,
  )
}

function offsets(text) {
  return [...text.matchAll(new RegExp(marker, 'g'))].map((hit) => hit.index)
}

function checkHits(rows, expectedByRef) {
  const expected = []
  for (const [ref, text] of expectedByRef)
    for (const offset of offsets(text)) expected.push(`${ref}/${offset}`)
  assert.deepEqual(rows.map(({ ref, offset }) => `${ref}/${offset}`).sort(), expected.sort())
  for (const row of rows) {
    const original = expectedByRef.get(row.ref)
    assert.equal(row.snippet, original.slice(row.snippetOffset, row.snippetOffset + row.snippet.length))
    assert.equal(row.line, original.slice(0, row.offset).split('\n').length)
  }
}

function nonPublic(out) {
  assert.ok(Number.isInteger(out.code))
  const body = out.data
  if (body) {
    assert.deepEqual(body, { kind: 'unavailable', reason: 'unavailable' })
  } else {
    assert.notEqual(out.code, 0)
    assert.match(out.stderr, /^RECORDED_OUTPUT_UNAVAILABLE\b/)
  }
  return { code: out.code, body, stderr: out.stderr }
}

async function readWhole(label, ref, original) {
  let offset = 0
  let joined = ''
  let pages = 0
  do {
    const next = await page(`${label}-${pages}`, 'read', [
      '--ref',
      ref,
      '--offset',
      String(offset),
      '--limit',
      '4096',
    ])
    checkText(next, ref, original, offset, 4096)
    assert.ok(next.text.length > 0)
    joined += next.text
    pages++
    offset = next.nextOffset
  } while (offset !== null && pages <= 32)
  assert.equal(offset, null)
  assert.equal(joined, original)
  return pages
}

async function expectedGap(graph) {
  const recall = await fixture.oldRecall(graph)
  const active = await fixture.withHeldWriter(rootSession, async () => {
    const gap = await outputs('baseline-operator-find', 'find', ['--query', marker])
    assert.equal(gap.code, 1)
    assert.match(gap.stderr, /^INVALID_COMMAND\b/)
    const history = await fixture.cli('baseline-native-history', ['history', '--events', '--limit', '128'])
    assert.equal(history.code, 0, history.stderr)
    const old = history.data.events.find(({ revision }) => revision === graph.large.revision)
    assert.equal(old.fact.content, graph.large.content)
    const evidence = await fixture.cli('baseline-context-evidence', [
      'context',
      'evidence',
      '--input-id',
      graph.large.inputId,
      '--start',
      String(graph.original.start),
      '--step',
      String(graph.original.start),
      '--request',
      String(graph.large.request),
      '--call-id',
      graph.large.callId,
    ])
    assert.equal(evidence.code, 0, evidence.stderr)
    assert.deepEqual(evidence.data, { kind: 'unavailable', reason: 'receipt-unavailable' })
    return {
      outputs: 'INVALID_COMMAND',
      contextEvidence: evidence.data.reason,
      nativeHistoryBytes: Buffer.byteLength(old.fact.content),
    }
  })
  const rootArchive = await fixture.archiveSession(rootSession, 'root-original-generation')
  const childArchive = await fixture.archiveSession(graph.child.id, 'child-original-generation')
  const nested = await fixture.oldRecall(graph, graph.nested.id)
  assert.equal(sha(await fs.readFile(rootArchive.file)), rootArchive.sha256)
  assert.equal(sha(await fs.readFile(childArchive.file)), childArchive.sha256)
  return { active, legacyRecall: recall.answer, legacyNestedRecall: nested.answer, rootArchive, childArchive }
}

async function modelRecall(graph, ref) {
  let hit, liveRef, sameTurn, historyCut
  const beforeBatch = async (callId) => {
    const log = await fixture.readNative(rootSession)
    const request = recorded(log, callId).request
    const previous = log.facts.find(({ revision }) => revision === request - 1)
    return `${previous.revision}.${previous.digest}`
  }
  const op = (tool, id, args) => ({ tool, id, args })
  await fixture.ask(
    'model-saved-output',
    [
      ({ offered, body }) => {
        assert.ok(offered.includes('tool_search'))
        assert.ok(!offered.includes('read_saved_output'))
        assert.ok(!JSON.stringify(body).includes(marker))
        return op('tool_search', 'discover-saved-output', { names: ['read_saved_output'] })
      },
      ({ offered, result }) => {
        assert.equal(result.id, 'discover-saved-output')
        assert.ok(offered.includes('read_saved_output'))
        assert.ok(JSON.parse(result.content).items.some(({ name }) => name === 'read_saved_output'))
        return op('read_saved_output', 'model-output-find', { kind: 'find', ref, query: marker, limit: 2 })
      },
      async ({ result }) => {
        assert.equal(result.id, 'model-output-find')
        const found = JSON.parse(result.content)
        assert.equal(found.kind, 'find')
        historyCut = await beforeBatch(result.id)
        assert.equal(found.headAnchor, historyCut, 'the current request batch must be excluded')
        checkHits(found.rows, new Map([[ref, graph.large.content]]))
        hit = found.rows[1]
        return op('read_saved_output', 'model-output-read', {
          kind: 'read',
          ref: hit.ref,
          offset: hit.offset,
          limit: 64,
        })
      },
      async ({ result }) => {
        assert.equal(result.id, 'model-output-read')
        const read = JSON.parse(result.content)
        assert.equal(read.kind, 'read')
        assert.equal(read.headAnchor, await beforeBatch(result.id))
        assert.notEqual(read.headAnchor, historyCut)
        checkText(read, ref, graph.large.content, hit.offset, 64)
        assert.ok(read.text.startsWith(marker))
        return op('read_file', 'same-turn-live-origin', { path: 'other.txt' })
      },
      async ({ result }) => {
        assert.equal(result.id, 'same-turn-live-origin')
        const log = await fixture.readNative(rootSession)
        sameTurn = recorded(log, 'same-turn-live-origin')
        // Derive the same reference as the operator view from this committed result.
        liveRef = 'ro1.' + sha(JSON.stringify([log.birth, sameTurn.resultAnchor]))
        return op('read_saved_output', 'try-same-turn-ref', { kind: 'read', ref: liveRef })
      },
      async ({ result }) => {
        assert.equal(result.id, 'try-same-turn-ref')
        const read = JSON.parse(result.content)
        assert.equal(read.headAnchor, await beforeBatch(result.id))
        checkText(read, liveRef, sameTurn.content, 0, 2048)
        assert.equal(read.record.resultAnchor, sameTurn.resultAnchor)
        assert.ok(read.text.includes('Workspace-local, separate original.'))
        return { text: 'Recovered both the previous turn and a committed batch from this turn.' }
      },
    ],
    { historyBytes: 2 },
  )
  await fixture.inspect('same-turn-ref-after-completion', async () => {
    const later = await page('same-turn-now-operator-readable', 'read', ['--ref', liveRef])
    checkText(later, liveRef, sameTurn.content, 0, 2048)
    assert.equal(later.record.resultAnchor, sameTurn.resultAnchor)
  })
  return {
    ref,
    offset: hit.offset,
    historyCut,
    currentTurnRef: liveRef,
    priorBatchReadableInSameTurn: true,
    readableAfterCommit: true,
  }
}

async function expectedGreen(graph) {
  const bundledRoot = path.resolve(program.runtime, '..', '..')
  const adjacentRelease = path.join(path.dirname(bundledRoot), '264656d7')
  const legacyArtifact = await fs.realpath(values['legacy-portable'] ?? adjacentRelease).catch((error) => {
    if (!values['legacy-portable'] && error.code === 'ENOENT') {
      throw new Error(
        'Use --legacy-portable to locate the released comparator when it is not adjacent to the input bundle.',
        { cause: error },
      )
    }
    throw error
  })
  const legacyReceipt = JSON.parse(
    await fs.readFile(path.join(legacyArtifact, 'portable-receipt.json'), 'utf8'),
  )
  assert.equal(legacyReceipt.source.commit, '264656d7fe19a652c1012319f82a81251b89a852')
  const legacyChild = await fixture.fork(
    'legacy-child',
    rootSession,
    graph.changed.inputId,
    undefined,
    portableProgram(legacyArtifact),
  )
  const legacyLog = await fixture.readNative(legacyChild.id)
  const legacyTurn = JSON.parse(legacyLog.header.forkContent).turns.find(
    ({ inputId }) => inputId === graph.large.inputId,
  )
  const legacyText = legacyTurn.messages.find(({ callId }) => callId === graph.large.callId).content
  const nativeCopies = []
  for (const fork of [graph.child, graph.nested]) {
    const log = await fixture.readNative(fork.id)
    const archived = JSON.parse(log.header.forkContent).turns.find(
      ({ inputId, sourceSessionId }) => inputId === graph.large.inputId && sourceSessionId === rootSession,
    )
    assert.equal(archived.outputs.sourceBirth, graph.parentBirth)
    const refs = archived.outputs.records.map(({ requestAnchor, resultAnchor }) => ({
      requestAnchor,
      resultAnchor,
    }))
    assert.deepEqual(
      refs,
      [graph.large, graph.error, graph.duplicate].map(({ requestAnchor, resultAnchor }) => ({
        requestAnchor,
        resultAnchor,
      })),
    )
    nativeCopies.push({
      sessionId: fork.id,
      birth: log.birth,
      sourceBirth: archived.outputs.sourceBirth,
      refs,
    })
  }
  const unknown = await fixture.createUnknown()
  const cancelled = await fixture.createCancelled()
  const sharedReadLeases = await fixture.initializeReadLeases([
    rootSession,
    unknown.session,
    cancelled.session,
    graph.unrelated,
    graph.child.id,
    graph.nested.id,
    legacyChild.id,
  ])
  const failed = recorded(await fixture.readNative(rootSession), 'committed-before-failure')
  const expected = [graph.large, graph.error, graph.duplicate, failed]
  const active = await fixture.withHeldWriter(rootSession, async () => {
    const listed = await page('root-list', 'list', ['--limit', '100'])
    assert.equal(listed.nextCursor, null)
    const rows = new Map()
    for (const output of expected) {
      const row = listed.rows.find(({ resultAnchor }) => resultAnchor === output.resultAnchor)
      exactRecord(row, output, graph.parentBirth, 'native')
      rows.set(output.callId, row)
    }
    const ref = rows.get(graph.large.callId).ref
    const duplicateRef = rows.get(graph.duplicate.callId).ref
    assert.notEqual(ref, duplicateRef)
    const hits = await page('root-find-initial', 'find', [
      '--query',
      marker,
      '--tool',
      'read_file',
      '--limit',
      '100',
    ])
    assert.equal(hits.nextCursor, null)
    checkHits(
      hits.rows,
      new Map([
        [ref, graph.large.content],
        [duplicateRef, graph.duplicate.content],
      ]),
    )
    const first = await page('root-cursor-initial', 'find', [
      '--query',
      marker,
      '--tool',
      'read_file',
      '--limit',
      '1',
    ])
    assert.equal(first.rows.length, 1)
    assert.deepEqual(first.rows[0], hits.rows[0])
    assert.match(first.nextCursor, /^roc1\./)
    for (const [i, hit] of hits.rows.entries()) {
      const expected = hit.ref === ref ? graph.large : graph.duplicate
      exactRecord(hit, expected, graph.parentBirth, 'native')
      const read = await page(`find-read-${i}`, 'read', [
        '--ref',
        hit.ref,
        '--offset',
        String(hit.offset),
        '--limit',
        '96',
      ])
      checkText(read, hit.ref, expected.content, hit.offset, 96)
      assert.ok(read.text.startsWith(marker))
    }
    const line = await page('root-line-1', 'read', ['--ref', ref, '--line', '1', '--limit', '31'])
    checkText(line, ref, graph.large.content, 0, 31)
    const pages = await readWhole('root-entire-original', ref, graph.large.content)
    const exported = await fixture.cli(
      'root-raw-entire-original',
      ['outputs', 'read', '--ref', ref, '--raw', '--all', '--limit', '97'],
      { plain: true },
    )
    assert.equal(exported.code, 0, exported.stderr)
    assert.deepEqual(Buffer.from(exported.stdout, 'utf8'), Buffer.from(graph.large.content, 'utf8'))
    assert.equal(exported.stderr, '')
    const error = await page('root-native-error', 'read', ['--ref', rows.get(graph.error.callId).ref])
    checkText(error, rows.get(graph.error.callId).ref, graph.error.content, 0, 2048)
    assert.equal(error.record.errorCode, 'FILE_NOT_FOUND')
    for (const [name, value] of [
      ['unknown', unknown],
      ['cancelled', cancelled],
    ]) {
      const log = await fixture.readNative(value.session)
      const listed = await page(name + '-outputs', 'list', [], value.session)
      const row = listed.rows.find(({ resultAnchor }) => resultAnchor === value.output.resultAnchor)
      exactRecord(row, value.output, log.birth, 'native', value.session)
      const read = await page(name + '-read', 'read', ['--ref', row.ref], value.session)
      checkText(read, row.ref, value.output.content, 0, 2048)
    }
    const unrelated = nonPublic(
      await outputs('unrelated-dereference', 'read', ['--ref', ref], graph.unrelated),
    )
    const nonexistent = nonPublic(
      await outputs('well-formed-missing-ref', 'read', ['--ref', 'ro1.' + '0'.repeat(64)]),
    )
    assert.deepEqual(
      unrelated,
      nonexistent,
      'wrong-session and missing refs must have the same public failure',
    )
    return {
      ref,
      duplicateRef,
      pages,
      hits: hits.rows,
      cursor: first.nextCursor,
      anchoredHead: first.headAnchor,
      publicUnavailable: unrelated,
    }
  })
  const appended = await fixture.appendMatchingOutput()
  const append = await fixture.inspect('cold-find-after-append', async () => {
    const restored = []
    let token = active.cursor
    while (token !== null && restored.length < 8) {
      const next = await page(`frozen-after-append-${restored.length}`, 'find', [
        '--query',
        marker,
        '--tool',
        'read_file',
        '--limit',
        '1',
        '--cursor',
        token,
      ])
      assert.equal(next.headAnchor, active.anchoredHead)
      assert.equal(next.rows.length, 1)
      restored.push(...next.rows)
      assert.notEqual(next.nextCursor, token)
      token = next.nextCursor
    }
    assert.equal(token, null)
    assert.deepEqual(restored, active.hits.slice(1), 'cold cursor must continue the old anchored prefix')
    const latest = await page('cold-new-find-after-append', 'find', [
      '--query',
      marker,
      '--tool',
      'read_file',
      '--limit',
      '100',
    ])
    if (active.anchoredHead !== undefined) assert.notEqual(latest.headAnchor, active.anchoredHead)
    const newMatch = latest.rows.find(({ resultAnchor }) => resultAnchor === appended.resultAnchor)
    exactRecord(newMatch, appended, graph.parentBirth, 'native')
    assert.ok(!restored.some(({ ref }) => ref === newMatch.ref))
    checkHits(
      latest.rows,
      new Map([
        [active.ref, graph.large.content],
        [active.duplicateRef, graph.duplicate.content],
        [newMatch.ref, appended.content],
      ]),
    )
    return {
      archivedPrefixHits: active.hits.length,
      resumed: restored.length,
      currentHits: latest.rows.length,
      appendedRef: newMatch.ref,
    }
  })

  const model = values['model-output'] ? await modelRecall(graph, active.ref) : undefined
  const originalArchive = await fixture.archiveSession(rootSession, 'root-original-generation')
  const childAfterRemoval = await fixture.inspect('child-after-root-removal', async () => {
    const listing = await page('child-cold-list', 'list', ['--ref', active.ref], graph.child.id)
    assert.equal(listing.rows.length, 1)
    exactRecord(listing.rows[0], graph.large, graph.parentBirth, 'inherited-original')
    const hit = await page(
      'child-cold-find',
      'find',
      ['--ref', active.ref, '--query', marker],
      graph.child.id,
    )
    checkHits(hit.rows, new Map([[active.ref, graph.large.content]]))
    const read = await page(
      'child-cold-read',
      'read',
      ['--ref', active.ref, '--offset', String(offsets(graph.large.content)[1]), '--limit', '81'],
      graph.child.id,
    )
    checkText(read, active.ref, graph.large.content, offsets(graph.large.content)[1], 81)
    return { ref: read.record.ref, birth: graph.child.birth, sourceBirth: read.record.sourceBirth }
  })
  const immediateArchive = await fixture.archiveSession(graph.child.id, 'child-original-generation')
  await fixture.ask(
    'replacement-root-birth',
    [() => ({ text: 'This is a different native conversation generation.' })],
    { proposal: false },
  )
  const replacement = await fixture.readNative(rootSession)
  assert.notEqual(replacement.birth, graph.parentBirth)
  const nestedAfterRemoval = await fixture.inspect('nested-after-both-removals', async () => {
    const listing = await page('nested-cold-list', 'list', ['--ref', active.ref], graph.nested.id)
    assert.equal(listing.rows.length, 1)
    exactRecord(listing.rows[0], graph.large, graph.parentBirth, 'inherited-original')
    const hit = await page(
      'nested-cold-find',
      'find',
      ['--ref', active.ref, '--query', marker],
      graph.nested.id,
    )
    checkHits(hit.rows, new Map([[active.ref, graph.large.content]]))
    const read = await page(
      'nested-cold-read',
      'read',
      ['--ref', active.ref, '--offset', String(hit.rows[0].offset), '--limit', '81'],
      graph.nested.id,
    )
    checkText(read, active.ref, graph.large.content, hit.rows[0].offset, 81)
    assert.deepEqual(
      nonPublic(await outputs('replacement-rejects-original-ref', 'read', ['--ref', active.ref])),
      active.publicUnavailable,
    )

    const legacyList = await page('legacy-cold-list', 'list', ['--limit', '100'], legacyChild.id)
    const legacy = legacyList.rows.find((row) => row.callId === graph.large.callId)
    assert.ok(legacy)
    assert.equal(legacy.provenance, 'inherited-view')
    assert.equal(legacy.exact, false)
    assert.match(legacy.ref, /^rov1\.[a-f0-9]{64}$/)
    assert.equal(legacy.resultAnchor, undefined)
    assert.equal(legacy.requestAnchor, undefined)
    assert.notEqual(legacy.ref, active.ref)
    assert.deepEqual(
      nonPublic(await outputs('legacy-rejects-native-ref', 'read', ['--ref', active.ref], legacyChild.id)),
      active.publicUnavailable,
    )
    const legacyRead = await page(
      'legacy-cold-read',
      'read',
      ['--ref', legacy.ref, '--limit', '96'],
      legacyChild.id,
    )
    checkText(legacyRead, legacy.ref, legacyText, 0, 96)
    assert.equal(legacyRead.record.exact, false)
    return {
      ref: read.record.ref,
      birth: graph.nested.birth,
      sourceBirth: read.record.sourceBirth,
      legacy: {
        ref: legacy.ref,
        provenance: legacy.provenance,
        exact: legacy.exact,
        portable: legacyArtifact,
      },
    }
  })
  assert.equal(sha(await fs.readFile(originalArchive.file)), originalArchive.sha256)
  assert.equal(sha(await fs.readFile(immediateArchive.file)), immediateArchive.sha256)
  assert.equal(active.ref, childAfterRemoval.ref)
  assert.equal(active.ref, nestedAfterRemoval.ref)
  return {
    active,
    append,
    model,
    nativeCopies,
    sharedReadLeases,
    childAfterRemoval,
    nestedAfterRemoval,
    originalArchive,
    immediateArchive,
    replacementBirth: replacement.birth,
    failed: failed.revision,
    unknown: {
      revision: unknown.output.revision,
      setupDispatches: unknown.setupDispatches,
      wire: unknown.wire,
    },
    cancelled: cancelled.output.revision,
    operatorDispatches: 0,
  }
}

function compareCompletedWire(old, candidate) {
  assert.equal(old.passed, true, 'baseline wire run failed')
  assert.equal(old.expected, 'gap')
  assert.deepEqual(
    candidate.map(({ targetKiB }) => targetKiB),
    old.wire.map(({ targetKiB }) => targetKiB),
  )
  return candidate.map((current, i) => {
    const previous = old.wire[i]
    assert.equal(current.originalBytes, previous.originalBytes)
    assert.equal(
      current.originalSha256,
      previous.originalSha256,
      'the producer returned different original bytes',
    )
    const compare = (key) => {
      const before = previous[key],
        after = current[key]
      assert.equal(after.first.systemSha256, before.first.systemSha256, `${key} changed the system prompt`)
      assert.equal(
        after.first.toolsSha256,
        before.first.toolsSha256,
        `${key} changed the initial tool schemas`,
      )
      if (key === 'explicit' || current.targetKiB === 4) {
        assert.equal(after.first.sha256, before.first.sha256, `${key} changed a control body`)
      } else assert.ok(after.first.bytes < before.first.bytes, `${key} did not reduce the first new input`)
      return {
        baselineFirstBytes: before.first.bytes,
        candidateFirstBytes: after.first.bytes,
        baselineTotalBytes: before.total,
        candidateTotalBytes: after.total,
        baselineRequests: before.requests.length,
        candidateRequests: after.requests.length,
        firstBodyIdentical: before.first.sha256 === after.first.sha256,
      }
    }
    return {
      targetKiB: current.targetKiB,
      originalBytes: current.originalBytes,
      root: compare('root'),
      fork: compare('fork'),
      explicit: compare('explicit'),
    }
  })
}

try {
  if (values['completed-wire']) {
    report.wire = await completedWireWitness(
      root,
      program,
      Boolean(values.portable),
      values.expect === 'green',
    )
    if (values['baseline-report']) {
      const before = JSON.parse(await fs.readFile(values['baseline-report'], 'utf8'))
      report.comparison = compareCompletedWire(before, report.wire)
    }
  } else {
    const graph = await fixture.seed()
    await fs.writeFile(path.join(root, 'native-graph.json'), json(graph))
    report.graph = {
      ...graph,
      large: { ...graph.large, content: undefined },
      duplicate: { ...graph.duplicate, content: undefined },
      error: { ...graph.error, content: undefined },
    }
    if (values.expect === 'same-turn') {
      // A focused model/CLI check does not require the historical fork comparator.
      const listed = await page('prior-outputs', 'list', ['--limit', '100'])
      const row = listed.rows.find(item => item.resultAnchor === graph.large.resultAnchor)
      exactRecord(row, graph.large, graph.parentBirth, 'native')
      report.qualification = await modelRecall(graph, row.ref)
    } else report.qualification = await (values.expect === 'gap' ? expectedGap : expectedGreen)(graph)
  }
  report.passed = true
} catch (error) {
  report.error = error.stack
  report.passed = false
} finally {
  if (fixture) {
    await fixture.peer.close()
    const interruptedWire = await fs
      .readFile(path.join(root, 'interrupted-wire', 'wire.json'), 'utf8')
      .then(JSON.parse, (error) => {
        if (error.code !== 'ENOENT') throw error
      })
    report.loopbackDispatchesForSetupAndModelWitness =
      fixture.peer.captures.length + (interruptedWire?.captures.length ?? 0)
  }
  const resultFile = path.join(root, 'result.json')
  await fs.writeFile(resultFile, json(report))
  console.log(json({ resultFile, passed: report.passed, error: report.error }))
  if (!report.passed) process.exitCode = 1
}
