// Local public checkout only. All edits go to an independent proposal; TypeScript and Vitest run on separate disposable copies.
import fs from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { hash } from 'node:crypto'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { openGitProposal } from '@ih-neo/git-workspace'
const [out, reference, commit, product] = process.argv.slice(2),
  repo = fileURLToPath(new URL('..', import.meta.url)),
  req = createRequire(path.join(repo, 'package.json'))
const run = promisify(execFile),
  dir = await fs.mkdtemp(path.join(await fs.realpath(out), 'dsh-refactor-')),
  work = path.join(dir, 'workspace'),
  home = path.join(dir, 'state'),
  hooks = path.join(dir, 'empty-hooks')
await fs.mkdir(work)
await fs.mkdir(hooks)
const runtime = product ? path.join(product, 'resources/gateway') : process.env.IH_AUDIT_GATEWAY,
  node = product ? path.join(product, 'resources/node/node.exe') : process.execPath
const cli = product ? path.join(product, 'resources/app/cli.mjs') : path.join(repo, 'apps/cli/src/cli.mjs')
const env = {
  ...process.env,
  IH_NEO_HOME: home,
  IH_NEO_RUNTIME: runtime,
  IH_CONFIG_DIR: path.join(dir, 'empty-config'),
}
const git = async (args, bytes = false) =>
  (
    await run('git', ['-c', 'core.hooksPath=' + hooks, ...args], {
      cwd: work,
      env,
      windowsHide: true,
      encoding: bytes ? 'buffer' : 'utf8',
      maxBuffer: 16e6,
    })
  ).stdout
await git(['init', '-q'])
await git(['config', 'core.autocrlf', 'false'])
await git(['fetch', '-q', '--no-tags', '--depth=1', reference, commit])
await git(['sparse-checkout', 'init', '--cone'])
await git(['sparse-checkout', 'set', 'packages/util/error', 'packages/util/atomic-write'])
await git(['checkout', '--detach', '-q', commit])
assert.equal((await git(['rev-parse', 'HEAD'])).trim(), commit)
const types = req.resolve('@types/node/package.json'),
  undici = createRequire(types).resolve('undici-types/package.json')
for (const [name, entry] of [
  ['@types/node', types],
  ['undici-types', undici],
]) {
  const dest = path.join(work, 'node_modules', name)
  await fs.mkdir(path.dirname(dest), { recursive: true })
  await fs.cp(await fs.realpath(path.dirname(entry)), dest, { recursive: true, errorOnExist: true })
}
const file = 'packages/util/error/src/index.ts',
  consumer = 'packages/util/atomic-write/src/index.ts',
  project = 'packages/util/atomic-write/tsconfig.json',
  symbol = 'HarnessError',
  newName = 'ProposedHarnessError'
const original = await git(['show', commit + ':' + file], true),
  lines = original.toString().split(/\r?\n/),
  line = lines.findIndex((l) => l.includes('class ' + symbol))
assert.ok(line >= 0)
const beforeIndex = hash('sha256', await fs.readFile(path.join(work, '.git/index'))),
  initialText = await fs.readFile(path.join(work, file))
await fs.writeFile(path.join(work, 'untracked-sentinel'), 'retain')
async function cmd(args) {
  const { stdout } = await run(node, [cli, ...args, '--workspace', work, '--session', 'dsh', '--json'], {
    env,
    windowsHide: true,
    timeout: 120000,
    maxBuffer: 4e6,
  })
  return JSON.parse(stdout)
}
const first = await cmd([
  'rename',
  'preview',
  '--new-proposal',
  '--file',
  file,
  '--line',
  String(line + 1),
  '--column',
  String(lines[line].indexOf(symbol) + 1),
  '--to',
  newName,
  '--tsconfig',
  project,
  '--operation-id',
  'original-dsh',
])
assert.equal(first.status, 'completed')
assert.equal(first.total, 3)
assert.equal(first.fileCount, 2)
assert.equal(first.revision, commit)
assert.equal(first.symbolKind, 'class')
assert.equal(first.exportedDeclaration, true)
assert.deepEqual(first.warningCodes, ['exported-name', 'runtime-name'])
assert.deepEqual(
  first.rows.map((e) => [e.path, e.line]),
  [
    [consumer, 18],
    [consumer, 220],
    [file, 13],
  ],
)
const receipt = await cmd(['rename', 'apply', '--job', first.id, '--confirm', first.digest])
assert.deepEqual(await cmd(['rename', 'status', '--job', first.id]), receipt)
assert.deepEqual(await cmd(['rename', 'apply', '--job', first.id, '--confirm', first.digest]), receipt)
const checked = await cmd(['typecheck', '--revision', receipt.revision, '--tsconfig', project])
assert.equal(checked.ok, true)
const testPaths = [
  'packages/util/error/tests/error.spec.ts',
  'packages/util/atomic-write/tests/atomic-write.spec.ts',
]
const tracked = (
  await git(['ls-tree', '-r', '--name-only', commit, 'packages/util/error', 'packages/util/atomic-write'])
)
  .trim()
  .split('\n')
  .filter((f) => f.endsWith('.ts') || f.endsWith('.json'))
const tsc = path.join(repo, 'node_modules/typescript/bin/tsc'),
  vitest = path.join(repo, 'node_modules/vitest/vitest.mjs')
const exportAlias = '\nexport { ' + newName + ' as HarnessError }\n'
const previousRuntimeName = 'this.name = new.target.name'
const retainedRuntimeName = 'this.name = new.target === ' + newName + " ? 'HarnessError' : new.target.name"
async function oracle(revision, tag, remove) {
  const at = path.join(dir, 'oracle-' + tag)
  await fs.mkdir(at)
  const sourceBlobs = {}
  for (const f of ['package.json', 'tsconfig.base.json', ...tracked]) {
    const dest = path.join(at, f)
    await fs.mkdir(path.dirname(dest), { recursive: true })
    let bytes = await git(['show', revision + ':' + f], true)
    // Change one compatibility decision on a disposable copy. Never mutate the recorded proposal or tests.
    if (f === file && remove) {
      const [before, after] =
        remove === 'export-alias' ? [exportAlias, ''] : [retainedRuntimeName, previousRuntimeName]
      const content = bytes.toString()
      assert.equal(content.split(before).length, 2)
      bytes = Buffer.from(content.replace(before, after))
    }
    sourceBlobs[f] = hash('sha1', Buffer.concat([Buffer.from('blob ' + bytes.length + '\0'), bytes]))
    await fs.writeFile(dest, bytes)
  }
  await fs.symlink(
    path.join(repo, 'node_modules'),
    path.join(at, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  const cfg = path.join(at, 'vitest.local.config.mjs')
  await fs.writeFile(
    cfg,
    'export default ' +
      JSON.stringify({
        root: at,
        resolve: { alias: { '@deepseek-ai/dsh-error': path.join(at, file) } },
        test: { include: testPaths, maxWorkers: 1, testTimeout: 15000 },
        cacheDir: path.join(at, '.vite-cache'),
      }),
  )
  await run(process.execPath, [tsc, '--build', project, '--pretty', 'false', '--force'], {
    cwd: at,
    env,
    windowsHide: true,
    maxBuffer: 2e6,
  })
  const output = path.join(at, 'tests.json')
  let exitCode = 0
  try {
    await run(process.execPath, [vitest, 'run', '--config', cfg, '--reporter=json', '--outputFile', output], {
      cwd: at,
      env,
      windowsHide: true,
      maxBuffer: 3e6,
      timeout: 120000,
    })
  } catch (e) {
    exitCode = e.code
    if (typeof exitCode !== 'number') throw e
  }
  const result = JSON.parse(await fs.readFile(output, 'utf8'))
  const cases = [],
    failedLoads = []
  for (const suite of result.testResults) {
    const relative = path.relative(at, suite.name).split(path.sep).join('/')
    assert.ok(testPaths.includes(relative))
    if (suite.status === 'failed' && !suite.assertionResults.length) failedLoads.push(relative)
    for (const item of suite.assertionResults) {
      cases.push({ id: JSON.stringify([relative, ...item.ancestorTitles, item.title]), status: item.status })
    }
  }
  cases.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length)
  await fs.writeFile(path.join(at, 'case-identities.json'), JSON.stringify(cases, null, 2))
  return {
    revision,
    ...(remove && { removedInScratch: remove }),
    sourceBlobs,
    caseStatusSha256: hash('sha256', JSON.stringify(cases)),
    failedCases: cases.filter((c) => c.status === 'failed').map((c) => JSON.parse(c.id)),
    failedLoads,
    tsc: true,
    exitCode,
    passed: result.numPassedTests,
    failed: result.numFailedTests,
    failedSuites: result.numFailedTestSuites,
    skipped: result.numPendingTests,
    selectedFiles: testPaths.length,
  }
}
const baseline = await oracle(commit, 'original')
assert.equal(baseline.exitCode, 0)
assert.ok(baseline.passed > 0)
const renamed = await oracle(receipt.revision, 'renamed')
assert.notEqual(renamed.exitCode, 0)
let compatible
await withResource(await localWorkspace(work, { home, runtime }), async (ws) => {
  const loc = ws.location('dsh'),
    binding = await withResource(await loc.read(), (r) => r.header().proposal),
    proposal = await openGitProposal(work, binding),
    source = (await git(['show', receipt.revision + ':' + file], true)).toString()
  const keyLine = source.split(/\r?\n/).findIndex((l) => l.includes('this.name = new.target.name'))
  assert.ok(keyLine >= 0)
  const version = (await git(['rev-parse', receipt.revision + ':' + file])).trim()
  const oldText = 'this.name = new.target.name',
    start = source.split(/\r?\n/)[keyLine].indexOf(oldText)
  const ls = source.split('\n'),
    last = ls.length
  const change = {
    revision: receipt.revision,
    files: [
      {
        path: file,
        version,
        edits: [
          {
            line: keyLine + 1,
            column: start + 1,
            endLine: keyLine + 1,
            endColumn: start + 1 + oldText.length,
            oldText,
            newText: retainedRuntimeName,
          },
          {
            line: last,
            column: ls.at(-1).length + 1,
            endLine: last,
            endColumn: ls.at(-1).length + 1,
            oldText: '',
            newText: exportAlias,
          },
        ],
      },
    ],
  }
  const signal = new AbortController().signal,
    preview = await proposal.previewTextEdits(change, signal)
  compatible = (
    await proposal.applyTextEdits(change, preview.digest, {
      sessionId: 'dsh',
      inputId: 'preserve-public-api',
      start: 1,
      request: 1,
      callId: 'compat',
      signal,
    })
  ).revision
})
const restored = await oracle(compatible, 'compatible')
assert.equal(restored.exitCode, 0)
assert.equal(restored.passed, baseline.passed)
assert.equal(restored.caseStatusSha256, baseline.caseStatusSha256)
const caseRows = async (tag) =>
  JSON.parse(await fs.readFile(path.join(dir, 'oracle-' + tag, 'case-identities.json'), 'utf8'))
assert.deepEqual(await caseRows('original'), await caseRows('compatible'))
const noAlias = await oracle(compatible, 'without-alias', 'export-alias')
const noRuntimeName = await oracle(compatible, 'without-runtime-name', 'runtime-name')
assert.notEqual(noAlias.exitCode, 0)
assert.deepEqual(noAlias.failedLoads, [testPaths[0]])
assert.notEqual(noRuntimeName.exitCode, 0)
assert.equal(noRuntimeName.failedLoads.length, 0)
assert.deepEqual(noRuntimeName.failedCases, [
  [testPaths[0], 'HarnessError', 'names a direct instance HarnessError'],
])
for (const f of testPaths)
  assert.ok(
    [renamed, restored, noAlias, noRuntimeName].every((r) => r.sourceBlobs[f] === baseline.sourceBlobs[f]),
  )
assert.equal((await git(['rev-parse', 'HEAD'])).trim(), commit)
assert.equal(hash('sha256', await fs.readFile(path.join(work, '.git/index'))), beforeIndex)
assert.ok(initialText.equals(await fs.readFile(path.join(work, file))))
assert.equal(await fs.readFile(path.join(work, 'untracked-sentinel'), 'utf8'), 'retain')
for (const f of testPaths)
  assert.ok(
    (await git(['show', commit + ':' + f], true)).equals(await git(['show', compatible + ':' + f], true)),
  )
const report = {
  mode: product ? 'portable' : 'dev',
  upstream: commit,
  selectedConfig: project,
  root: file,
  line: line + 1,
  newName,
  confirmedChanges: first.total,
  changedFiles: first.fileCount,
  scope: first.coverage,
  symbolKind: first.symbolKind,
  warningCodes: first.warningCodes,
  originalTests: testPaths,
  baseline,
  renamed,
  compatible: restored,
  sameOriginalTestIdsAndStatuses: true,
  compatibleWithoutAlias: noAlias,
  compatibleWithoutRuntimeName: noRuntimeName,
  renamedRevision: receipt.revision,
  compatibilityRevision: compatible,
  originalTestsUnmodified: true,
  headIndexAndWorkingFilesUnchanged: true,
  modelCalls: 0,
}
await fs.writeFile(path.join(dir, 'verified.json'), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report))
