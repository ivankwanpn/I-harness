import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { digest, json, makeFixture, observeReads, ownerId } from './session-relations-fixture.mjs'

const usage =
  'node audit/check-session-relations.mjs (--runtime GATEWAY | --portable DIR) --out QA_DIR [--expect gap|green]'
const { values } = parseArgs({
  options: {
    runtime: { type: 'string' },
    portable: { type: 'string' },
    out: { type: 'string' },
    expect: { type: 'string', default: 'green' },
    help: { type: 'boolean' },
  },
})
if (values.help) {
  console.log(usage)
  process.exit(0)
}
assert.ok(values.out && Boolean(values.runtime) !== Boolean(values.portable), usage)
assert.ok(['gap', 'green'].includes(values.expect), usage)
const repo = fileURLToPath(new URL('../', import.meta.url))
const artifact = await fs.realpath(values.portable ?? values.runtime)
const parent = await fs.realpath(values.out)
for (const directory of [repo, artifact]) {
  const relative = path.relative(directory, parent)
  assert.ok(
    relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative),
    '--out must be outside the checkout and product artifact',
  )
}
const program = values.portable
  ? {
      node: path.join(artifact, 'resources', 'node', process.platform === 'win32' ? 'node.exe' : 'node'),
      cli: path.join(artifact, 'resources', 'app', 'cli.mjs'),
      runtime: path.join(artifact, 'resources', 'gateway'),
      portable: true,
    }
  : { node: process.execPath, cli: path.join(repo, 'apps', 'cli', 'src', 'cli.mjs'), runtime: artifact }
await Promise.all([program.node, program.cli, program.runtime].map((name) => fs.access(name)))
const portableReceipt =
  values.portable &&
  (await fs.readFile(path.join(artifact, 'portable-receipt.json'), 'utf8').then(JSON.parse, (error) => {
    if (error.code !== 'ENOENT') throw error
  }))
if (values.expect === 'gap')
  assert.equal(
    portableReceipt?.source?.commit,
    'a8ce6a4e80a09383fac63028043ab3c53db66121',
    'the gap comparison requires the installed a8ce6a4e portable receipt',
  )
const dir = await fs.mkdtemp(path.join(parent, `neo-session-relations-${values.expect}-`))
const report = {
  expected: values.expect,
  program,
  artifact,
  source: portableReceipt?.source,
  payloadSha256: portableReceipt?.payloadSha256,
  cliSha256: digest(await fs.readFile(program.cli)),
  command: [process.execPath, ...process.argv.slice(1)],
}
const fixture = await makeFixture(dir, program)

function rowId(row) {
  if (row.kind === 'fork') return row.sessionId
  assert.equal(row.kind, 'review')
  return row.jobId
}

function assertFork(row, edge, side = 'child') {
  assert.equal(row.kind, 'fork')
  assert.equal(row.sessionId, side === 'source' ? edge.parent : edge.id)
  assert.equal(row.birth, side === 'source' ? edge.parentBirth : edge.birth)
  assert.equal(row.sourceAnchor, edge.cut)
  assert.equal(row.boundary, edge.boundary)
  assert.equal(row.sourceInputId, edge.input)
}

function assertReview(row, job) {
  assert.equal(row.kind, 'review')
  assert.equal(row.jobId, job.id)
  assert.equal(row.status, job.status)
  assert.equal(row.trigger, job.trigger)
  assert.equal(
    row.relatedInputId,
    undefined,
    'an operator review has no native parent tool call to correlate',
  )
  assert.equal(row.sessionId, undefined, 'a review is a job, not a navigable conversation')
}

function assertNoCapability(result) {
  for (const proof of fixture.secret)
    assert.ok(
      !result.stdout.includes(proof) && !result.stderr.includes(proof),
      'leaked a private ticket proof',
    )
  function check(value) {
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      assert.ok(
        !/^(proof|ownerVerifier|forkContent|sourceTicket|ticket|capability|writer)$/i.test(key),
        `unexpected private response field ${key}`,
      )
      check(child)
    }
  }
  check(result.value)
}

async function relations(label, id, args = [], options = {}) {
  const out = await fixture.cli(label, ['relations', ...args], { ...options, id })
  assertNoCapability(out)
  return out
}

async function page(label, session, args, { work, limit } = {}) {
  const out = await relations(label, session.id, args, { work })
  const value = out.value
  assert.equal(value.sessionId, session.id)
  assert.equal(value.birth, session.birth)
  assert.equal(value.incomplete, false)
  assert.ok(Array.isArray(value.rows))
  assert.ok(Number.isSafeInteger(value.total) && value.total >= value.rows.length)
  assert.ok(
    value.nextCursor === null || (typeof value.nextCursor === 'string' && value.nextCursor.length > 0),
  )
  if (limit !== undefined) assert.ok(value.rows.length <= limit)
  return { value, pid: out.pid }
}

async function checkGap(graph) {
  const help = await fixture.cli('installed-help', ['--help'])
  assert.match(help.stdout, /^ih-neo fork\b/m)
  assert.match(help.stdout, /^ih-neo history\b/m)
  assert.doesNotMatch(help.stdout, /^ih-neo relations\b/m)
  const search = await fixture.searchHistory()
  return observeReads(fixture, 'installed-gap', async () => {
    const a = await relations('installed-root-relations', graph.root.id, [], { allowFailure: true })
    const b = await relations('installed-child-relations', graph.child.id, [], { allowFailure: true })
    for (const out of [a, b]) {
      assert.equal(out.code, 1)
      assert.match(out.stderr, /^INVALID_COMMAND\b/)
      assert.equal(out.value, undefined)
    }
    const history = (await fixture.cli('installed-child-history', ['history'], { id: graph.child.id })).value
    assert.equal(history.sessionId, graph.child.id)
    assert.doesNotMatch(JSON.stringify(history), new RegExp(graph.sibling.id))
    assert.doesNotMatch(JSON.stringify(history), new RegExp(graph.grandchild.id))
    return {
      helpListsFork: true,
      supportedSearchInput: search,
      rootRelations: 'INVALID_COMMAND',
      childRelations: 'INVALID_COMMAND',
      childHistoryAvailable: true,
      unchanged: true,
      queryDispatches: 0,
    }
  })
}

async function checkGreen(graph) {
  const {
    root,
    child,
    sibling,
    grandchild,
    foreignChild,
    rootReviews,
    childReview,
    foreignReview,
    otherJobs,
  } = graph
  const main = await fixture.withHeldWriter('held-unrelated-owner', ownerId, (held) =>
    observeReads(
      fixture,
      'relations',
      async () => {
        const first = await page('root-page-1', root, ['--limit', '1'], { limit: 1 })
        assert.equal(first.value.source, null)
        assert.equal(first.value.total, 4)
        const cursors = new Set()
        const pids = [first.pid]
        const rows = [...first.value.rows]
        let cursor = first.value.nextCursor
        while (cursor !== null) {
          assert.ok(!cursors.has(cursor) && cursors.size < 4, 'cursor failed to advance')
          cursors.add(cursor)
          const part = await page(
            'root-page-' + (cursors.size + 1),
            root,
            ['--limit', '1', '--cursor', cursor],
            { limit: 1 },
          )
          assert.equal(part.value.source, null)
          assert.equal(part.value.total, first.value.total)
          assert.equal(part.value.rows.length, 1)
          rows.push(...part.value.rows)
          pids.push(part.pid)
          cursor = part.value.nextCursor
        }
        assert.equal(pids.length, 4)
        const restored = await page('root-restart', root, ['--limit', '1', '--birth', root.birth], {
          limit: 1,
        })
        assert.deepEqual(restored.value, first.value)
        const rootPage = (await page('root-complete-page', root, [])).value
        assert.deepEqual(rows, rootPage.rows)
        assert.deepEqual(
          rows.map(rowId).sort(),
          [child.id, sibling.id, ...rootReviews.map(({ id }) => id)].sort(),
        )
        for (const edge of [child, sibling])
          assertFork(
            rows.find((row) => rowId(row) === edge.id),
            edge,
          )
        for (const review of rootReviews)
          assertReview(
            rows.find((row) => rowId(row) === review.id),
            review,
          )

        const childRow = rootPage.rows.find((row) => rowId(row) === child.id)
        const childPage = (
          await page('child-restart', { id: childRow.sessionId, birth: childRow.birth }, [
            '--birth',
            childRow.birth,
          ])
        ).value
        assertFork(childPage.source, child, 'source')
        assert.equal(childPage.total, 2)
        assert.deepEqual(childPage.rows.map(rowId).sort(), [grandchild.id, childReview.id].sort())
        assertFork(
          childPage.rows.find((row) => rowId(row) === grandchild.id),
          grandchild,
        )
        assertReview(
          childPage.rows.find((row) => rowId(row) === childReview.id),
          childReview,
        )
        const grandchildRow = childPage.rows.find((row) => rowId(row) === grandchild.id)
        const grandchildPage = (
          await page('grandchild-from-child', { id: grandchildRow.sessionId, birth: grandchildRow.birth }, [
            '--birth',
            grandchildRow.birth,
          ])
        ).value
        assertFork(grandchildPage.source, grandchild, 'source')
        assert.deepEqual(grandchildPage.rows, [])
        const siblingPage = (await page('sibling-from-root', sibling, [])).value
        assertFork(siblingPage.source, sibling, 'source')
        assert.deepEqual(siblingPage.rows, [])
        for (const leaf of [grandchildPage, siblingPage]) {
          assert.equal(leaf.total, 0)
          assert.equal(leaf.nextCursor, null)
        }
        const inherited = (
          await fixture.cli('follow-grandchild-history', ['history'], { id: grandchildRow.sessionId })
        ).value
        assert.equal(inherited.sessionId, grandchild.id)
        assert.equal(inherited.inheritedTurns, 2)
        assert.ok(JSON.stringify(inherited.messages).includes('spring-ledger-442'))
        assert.ok(JSON.stringify(inherited.messages).includes('belonging only to the first child'))
        assert.ok(!JSON.stringify(inherited.messages).includes('outside the first cut'))

        const otherRoot = { id: root.id, birth: foreignChild.parentBirth }
        assert.notEqual(otherRoot.birth, root.birth)
        const foreignPage = (await page('foreign-with-same-id', otherRoot, [], { work: fixture.foreign }))
          .value
        assert.equal(foreignPage.source, null)
        assert.equal(foreignPage.total, 2)
        assert.deepEqual(foreignPage.rows.map(rowId).sort(), [foreignChild.id, foreignReview.id].sort())
        assertFork(
          foreignPage.rows.find((row) => rowId(row) === foreignChild.id),
          foreignChild,
        )
        assertReview(
          foreignPage.rows.find((row) => rowId(row) === foreignReview.id),
          foreignReview,
        )

        const wrongBirth = await relations('foreign-with-local-birth', root.id, ['--birth', root.birth], {
          work: fixture.foreign,
          allowFailure: true,
        })
        const wrongPage = await relations(
          'child-with-root-cursor',
          child.id,
          ['--cursor', first.value.nextCursor],
          { allowFailure: true },
        )
        for (const [out, code] of [
          [wrongBirth, 'RELATION_UNAVAILABLE'],
          [wrongPage, 'STALE_RELATIONS_CURSOR'],
        ]) {
          assert.notEqual(out.code, 0, 'wrong generation or cursor must be refused')
          assert.ok(out.stderr.startsWith(code), out.stderr)
          assert.equal(out.value, undefined, 'a refused lookup exposed relation rows')
        }
        const review = await relations('root-selected-review', root.id, [
          '--birth',
          root.birth,
          '--review',
          rootReviews[0].id,
        ])
        assert.equal(review.value.jobId, rootReviews[0].id)
        assert.equal(review.value.status, rootReviews[0].status)
        assert.equal(review.value.result, rootReviews[0].text)
        assert.equal(review.value.relatedInputId, undefined)
        for (const [i, job] of [childReview, foreignReview, ...otherJobs].entries()) {
          const out = await relations(
            'unrelated-review-' + i,
            root.id,
            ['--birth', root.birth, '--review', job.id],
            { allowFailure: true },
          )
          assert.notEqual(out.code, 0, 'an unrelated job must not be correlated as a review')
          assert.match(out.stderr, /^RELATION_UNAVAILABLE\b/)
          assert.equal(out.value, undefined)
        }
        return {
          held,
          pageProcesses: pids,
          root: rootPage,
          child: childPage,
          grandchild: grandchildPage,
          sibling: siblingPage,
          foreign: foreignPage,
          selectedReview: review.value,
          unchanged: true,
          queryDispatches: 0,
        }
      },
      { heldLock: held.writerLock },
    ),
  )
  const selectedWriter = await fixture.withHeldWriter('held-selected-child', child.id, (held) =>
    observeReads(
      fixture,
      'selected-writer-read',
      async () => {
        const { value } = await page('child-while-own-writer-held', child, ['--birth', child.birth])
        assert.deepEqual(value, main.child)
        return { ...held, unchanged: true, queryDispatches: 0 }
      },
      { heldLock: held.writerLock },
    ),
  )
  return { ...main, selectedWriter }
}

try {
  report.graph = await fixture.seed()
  await fs.writeFile(path.join(dir, 'native-graph.json'), json(report.graph))
  report.qualification = await (values.expect === 'gap' ? checkGap : checkGreen)(report.graph)
  report.passed = true
} catch (error) {
  report.passed = false
  report.error = error.stack
} finally {
  await fixture.peer.close()
  report.providerRequests = fixture.peer.calls.length
  const resultFile = path.join(dir, 'result.json')
  await fs.writeFile(resultFile, json(report))
  console.log(json({ resultFile, expected: report.expected, passed: report.passed, error: report.error }))
  if (!report.passed) process.exitCode = 1
}
