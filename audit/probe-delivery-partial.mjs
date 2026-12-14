// A real second writer changes a selected file between two native Git publications.
import assert from 'node:assert/strict'
import processes from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'

const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-partial-'))
const workspace = path.join(root, 'project'),
  sub = path.join(workspace, 'folder'),
  oldFile = path.join(sub, 'prior.txt')
await mkdir(sub, { recursive: true })
const git = (args, input) =>
  processes
    .execFileSync(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=test@localhost',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: workspace, encoding: 'utf8', input, windowsHide: true },
    )
    .trim()
git(['init', '-q'])
git(['config', 'core.autocrlf', 'false'])
await writeFile(oldFile, 'original\n')
git(['add', '.'])
git(['commit', '-qm', 'Base'])
const home = path.join(root, 'state'),
  ws = await localWorkspace(workspace, { home, runtime: process.env.IH_AUDIT_GATEWAY })
const binding = await withResource(
  await ws.location('mixed', { propose: true }).writer(false),
  (log) => log.header().proposal,
)
const blob = git(['hash-object', '-w', '--no-filters', '--stdin'], 'proposed addition\n')
const tree = git(['mktree'], '100644 blob ' + blob + '\tadded.txt\n')
const tip = git(['commit-tree', tree, '-p', binding.base, '-m', 'Add and delete'])
git(
  ['update-ref', '--stdin'],
  'start\ncreate ' +
    binding.ref +
    ' ' +
    tip +
    '\ncreate ' +
    binding.ref.replace('/proposals/', '/bases/') +
    ' ' +
    binding.base +
    '\nprepare\ncommit\n',
)
const index = await readFile(path.join(workspace, '.git', 'index'))
const preview = await ws.deliveries.preview('mixed', { all: true })
assert(preview.canApply)
let edited = false
const originalSpawn = processes.spawn
processes.spawn = function (program, args, options) {
  if (!edited && options?.cwd === sub && args.includes('apply') && !args.includes('--check')) {
    // The add/modify batch already completed. The next Git command must check the actual deletion preimage.
    writeFileSync(oldFile, 'other editor after confirmation\n')
    edited = true
  }
  return originalSpawn.call(this, program, args, options)
}
syncBuiltinESMExports()
let result
try {
  result = await ws.deliveries.confirm('mixed', { all: true, confirm: preview.id })
} finally {
  processes.spawn = originalSpawn
  syncBuiltinESMExports()
}
assert(edited)
assert.equal(result.status, 'partial')
assert.notEqual(result.nativeExit, 0)
assert.deepEqual(
  result.observations.map((f) => [f.path, f.state]),
  [
    ['added.txt', 'matches-result'],
    ['folder/prior.txt', 'different'],
  ],
)
assert.equal(await readFile(path.join(workspace, 'added.txt'), 'utf8'), 'proposed addition\n')
assert.equal(await readFile(oldFile, 'utf8'), 'other editor after confirmation\n')
assert.deepEqual(await readFile(path.join(workspace, '.git', 'index')), index)
const cold = await localWorkspace(workspace, { home, runtime: process.env.IH_AUDIT_GATEWAY })
const retry = await cold.deliveries.confirm('mixed', { all: true, confirm: preview.id })
assert.equal(retry.replayed, true)
assert.deepEqual(retry.receipt, result.receipt)
assert.equal(
  (await cold.deliveries.original('mixed', preview.id, 'folder/prior.txt')).toString(),
  'original\n',
)
assert.equal(await readFile(oldFile, 'utf8'), 'other editor after confirmation\n')
console.log(
  JSON.stringify({
    status: result.status,
    nativeExit: result.nativeExit,
    observations: result.observations.map((o) => ({ path: o.path, state: o.state })),
    originalRecoverable: true,
    otherEditPreserved: true,
    retryReceiptIdentical: true,
    headUnchanged: git(['rev-parse', 'HEAD']) === binding.base,
    indexIdentical: true,
  }),
)
