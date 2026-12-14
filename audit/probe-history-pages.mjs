import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openTextSession } from '@ih-neo/core'
import { createDesktopHost } from '../apps/desktop/src/host.mjs'
import { commitLogJournal, openTextEventHistory, toolJournalHeader } from '@ih-neo/commit-log-journal'

const gateway = process.env.IH_AUDIT_GATEWAY
if (!gateway || !process.env.IH_LONG_GROWTH_EVIDENCE_DIR)
  throw Error('Use scripts/test-env.mjs and select IH_AUDIT_GATEWAY')
const fromGateway = createRequire(path.join(path.resolve(gateway), 'cli', 'package.json'))
const storage = await import(pathToFileURL(fromGateway.resolve('@i-harness/session-commit-log')).href)
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const elapsed = (start) => Math.round((performance.now() - start) * 100) / 100
const turns = 2048,
  pageSize = 24,
  sessionId = 'many-turns'
const directory = await mkdtemp(path.join(process.env.IH_LONG_GROWTH_EVIDENCE_DIR, 'neo-history-'))
const workspace = path.join(directory, 'workspace'),
  home = path.join(directory, 'state')
await mkdir(workspace)
const name = await realpath(workspace),
  key = process.platform === 'win32' ? name.toLowerCase() : name
const identity = await stat(name, { bigint: true }),
  root = path.join(home, 'sessions', sha(key))
await mkdir(root, { recursive: true })
const options = { root, sessionId }
const writer = await storage.createCommitLog(options, {
  header: {
    ...toolJournalHeader(sessionId),
    workspace: key,
    directoryId: sha(identity.dev + ':' + identity.ino),
  },
})
const model = {
  async generate(request, emit) {
    emit('Receipt ' + request.inputId + ' ' + 'Agent model output. 測試 code. '.repeat(32))
    return { type: 'end' }
  },
}
const writing = performance.now()
try {
  const session = await openTextSession(commitLogJournal(writer), model)
  try {
    for (let i = 1; i <= turns; i++) {
      const id = 'turn-' + i
      await session.submit(id, 'Request ' + i + ' ' + '程式碼與工具回合。'.repeat(15))
      assert.equal((await session.settled(id)).status, 'completed')
    }
  } finally {
    await session.close()
  }
} finally {
  await writer.close()
}
const writeMs = elapsed(writing)
const disk = path.join(root, sessionId, 'session.v' + storage.COMMIT_LOG_GENERATION + '.jsonl')
const initial = await readFile(disk),
  journalSha256 = sha(initial)
const cli = fileURLToPath(new URL('../apps/cli/src/cli.mjs', import.meta.url))
const env = {
  ...process.env,
  IH_NEO_RUNTIME: gateway,
  IH_NEO_HOME: home,
  IH_NEO_BASE_URL: '',
  IH_NEO_MODEL: '',
  IH_NEO_API_KEY: '',
}
function cold(args) {
  const start = performance.now()
  const child = spawnSync(
    process.execPath,
    [
      '--no-experimental-sqlite',
      cli,
      'history',
      '--workspace',
      workspace,
      '--session',
      sessionId,
      '--events',
      '--json',
      ...args,
    ],
    { env, windowsHide: true, timeout: 30000, maxBuffer: 64 * 1024 * 1024 },
  )
  const ms = elapsed(start)
  assert.ifError(child.error)
  assert.equal(child.status, 0, child.stderr.toString())
  return { ms, bytes: child.stdout.length, data: JSON.parse(child.stdout.toString('utf8')) }
}
const samples = []
for (let trial = 0; trial < 3; trial++) {
  const full = cold([]),
    recent = cold(['--limit', String(pageSize)])
  assert.equal(full.data.events.length, turns * 3)
  assert.deepEqual(recent.data.events, full.data.events.slice(-pageSize))
  samples.push({ fullMs: full.ms, fullBytes: full.bytes, pageMs: recent.ms, pageBytes: recent.bytes })
}

const loading = performance.now(),
  reader = await storage.openCommitLog(options, 'read')
let snapshot,
  nativeRecordReads = 0
try {
  snapshot = openTextEventHistory({
    sessionId,
    open: reader.open,
    header: () => reader.header(),
    records: () => {
      nativeRecordReads++
      return reader.records()
    },
  })
} finally {
  await reader.close()
}
const snapshotOpenMs = elapsed(loading)
const scrolling = performance.now()
let before,
  nextExpected = turns * 3,
  pages = 0
do {
  const page = snapshot.page({ limit: pageSize, before })
  for (let j = page.events.length - 1; j >= 0; j--) assert.equal(page.events[j].revision, nextExpected--)
  before = page.nextBefore
  pages++
} while (before)
const scrollMs = elapsed(scrolling)
assert.equal(nextExpected, 0)
assert.equal(nativeRecordReads, 1)
const began = Promise.withResolvers()
const desk = await createDesktopHost({ workspace, home, runtime: gateway }, (e) => {
  if (e.type === 'search/progress' && e.id === 'first') began.resolve()
})
let finder
try {
  const find = (id, query) =>
    desk.request('search/start', { dialog: 'performance', scope: 'workspace', id, query })
  const start = performance.now()
  let finished = false
  const slow = find('first', 'Receipt turn-1 Agent').finally(() => {
    finished = true
  })
  await Promise.race([
    began.promise,
    slow.then(() => {
      throw Error('Search finished before its read notice')
    }),
  ])
  const checking = performance.now()
  await desk.request('bootstrap')
  const foregroundMs = elapsed(checking),
    foregroundAnsweredDuringRead = !finished
  const first = await slow,
    firstMs = elapsed(start)
  assert.equal(first.hits[0].revision, 3)
  assert.equal(first.scanned, 1)
  const warmStart = performance.now(),
    warm = await find('last', 'receipt TURN-' + turns + ' agent'),
    warmMs = elapsed(warmStart)
  assert.equal(warm.hits[0].revision, turns * 3)
  assert.equal(warm.scanned, 0)
  assert.equal(warm.reused, 1)
  let group = await find('all', 'Receipt turn-'),
    pagesRead = 0,
    previous = turns * 3 + 1,
    total = 0
  for (;;) {
    pagesRead++
    for (const hit of group.hits) {
      assert(hit.revision < previous)
      previous = hit.revision
      total++
    }
    if (!group.next) break
    group = await desk.request('search/more', { dialog: 'performance', id: 'all', cursor: group.next })
  }
  assert.equal(total, turns)
  const located = await desk.request('history/window', {
    sessionId,
    anchor: first.hits[0].anchor,
    direction: 'around',
  })
  assert.equal(located.events.find((e) => e.revision === 3).fact.type, 'turn/end')
  finder = {
    firstMs,
    warmMs,
    foregroundMs,
    foregroundAnsweredDuringRead,
    firstRevision: first.hits[0].revision,
    lastRevision: warm.hits[0].revision,
    warmJournalsRead: warm.scanned,
    warmJournalsReused: warm.reused,
    pagesRead,
    hits: total,
    locatedWindowEvents: located.events.length,
  }
  assert(foregroundAnsweredDuringRead)
} finally {
  await desk.close()
}
assert.equal(sha(await readFile(disk)), journalSha256)
console.log(
  JSON.stringify({
    node: process.versions.node,
    turns,
    revisions: turns * 3,
    pageSize,
    journalBytes: initial.length,
    journalSha256,
    writeMs,
    samples,
    snapshotOpenMs,
    pages,
    scrollMs,
    nativeRecordReads,
    bytesPreserved: true,
    finder,
  }),
)
