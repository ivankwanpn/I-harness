import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { newProposalBinding, openGitProposal, stagedWorkspaceDiff } from '@ih-neo/git-workspace'

const race = vi.hoisted(() => ({}))
vi.mock('node:fs/promises', async (get) => {
  const native = await get()
  return {
    ...native,
    async rename(from, to) {
      await race.beforeRename?.(from)
      return native.rename(from, to)
    },
  }
})

let root, proposal, binding, base
const original = '\uFEFFexport function sum(a,b) {\r\n  return a - b\r\n}\r\n'
const git = (args, input) =>
  execFileSync(
    'git',
    [
      '--no-optional-locks',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.autocrlf=false',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@localhost',
      ...args,
    ],
    { cwd: root, input, encoding: 'utf8', windowsHide: true },
  )
const ctx = () => ({
  sessionId: 's',
  inputId: 'i',
  start: 2,
  request: 3,
  callId: randomUUID(),
  signal: new AbortController().signal,
})
it('previews the actual dirty worktree merge and applies only the selected paths while preserving HEAD and index bytes', async () => {
  git(['config', 'core.autocrlf', 'false'])
  const target = path.join(root, 'src', 'math.mjs')
  const current = original + '\r\n// locally owned tail\r\n'
  await fs.writeFile(target, current)
  const f = await body('read_file', { path: 'src/math.mjs' })
  const first = await body('edit_file', {
    path: f.path,
    revision: f.revision,
    version: f.version,
    oldText: 'a - b',
    newText: 'a + b',
  })
  await body('create_file', { path: '新目錄/說明.txt', revision: first.revision, content: '提案\n' })
  const index = await fs.readFile(path.join(root, '.git/index'))
  const review = await proposal.review({})
  const plan = await proposal.prepareDelivery({ version: review.version, all: true })
  try {
    expect(plan.summary.canApply).toBe(true)
    expect(plan.summary.files.find((row) => row.path === f.path)).toMatchObject({
      state: 'ready',
      merged: true,
    })
    expect(await plan.diff(f.path)).toContain('a + b')
    expect(await fs.readFile(target, 'utf8')).toBe(current)
    const receipt = await plan.publish(async (originals) => {
      expect(originals.find((row) => row.path === f.path).bytes.toString('utf8')).toBe(current)
    })
    expect(receipt.status).toBe('applied')
    expect(await fs.readFile(target, 'utf8')).toBe(current.replace('a - b', 'a + b'))
    expect(await fs.readFile(path.join(root, '新目錄', '說明.txt'), 'utf8')).toBe('提案\n')
    expect(await fs.readFile(path.join(root, '.git/index'))).toEqual(index)
    expect(git(['rev-parse', 'HEAD']).trim()).toBe(base)
  } finally {
    await plan.close()
  }
}, 30000)
it('reviews the exact indexed blob with a Unicode name and keeps a subsequent index change out of an old report', async () => {
  const name = '稅 額.txt',
    file = path.join(root, name)
  await fs.writeFile(file, 'First indexed revision\n')
  git(['add', '--', name])
  await fs.writeFile(file, 'Different working bytes\n')
  const before = digest(await fs.readFile(path.join(root, '.git/index')))
  const summary = await stagedWorkspaceDiff(root, {})
  expect(summary.files).toContainEqual({ path: name, status: 'A' })
  const detail = await stagedWorkspaceDiff(root, { path: name, version: summary.version })
  expect(detail.diff).toContain('+First indexed revision')
  expect(detail.diff).not.toContain('Different working bytes')
  expect(digest(await fs.readFile(path.join(root, '.git/index')))).toBe(before)
  git(['add', '--', name])
  await expect(stagedWorkspaceDiff(root, { path: name, version: summary.version })).rejects.toMatchObject({
    code: 'REVIEW_CHANGED',
  })
  expect((await proposal.review({})).files).toEqual([])
}, 30000)
it('streams every regular filename in a proposal tree larger than the buffered Git output budget', async () => {
  const blob = git(['hash-object', '-w', '--stdin'], 'tree fixture').trim()
  const names = Array.from(
    { length: 24000 },
    (_, i) => '資料-' + String(i).padStart(5, '0') + '-' + 'x'.repeat(125) + '.ts',
  )
  const input = names.map((name) => '100644 blob ' + blob + '\t' + name + '\0').join('')
  expect(Buffer.byteLength(input)).toBeGreaterThan(4 * 1024 * 1024)
  const tree = git(['mktree', '-z'], input).trim()
  const revision = git(['commit-tree', tree, '-p', base, '-m', 'Name stream fixture']).trim()
  const snapshot = await openGitProposal(root, { ...binding, base: revision })
  const signal = new AbortController().signal
  const listed = await snapshot.fileNames(signal)
  expect(listed.revision).toBe(revision)
  expect(listed.files.size).toBe(names.length)
  expect(listed.files.has(names.at(-1))).toBe(true)
  expect(listed.skippedNames).toBe(0)
  expect(await snapshot.fileNames(signal, revision)).toBeUndefined()
  expect(git(['rev-parse', 'HEAD']).trim()).toBe(base)
}, 20000)
const invoke = (name, args) =>
  proposal
    .tools(true)
    .find((t) => t.definition.name === name)
    .execute(args, ctx())
const body = async (name, args) => {
  const r = await invoke(name, args)
  expect(r.errorCode, r.content).toBeUndefined()
  return JSON.parse(r.content)
}
const digest = (b) => createHash('sha256').update(b).digest('hex')
it('deletes a selected empty file without removing its original parent directory or another tracked file', async () => {
  const dir = path.join(root, 'existing-folder'),
    name = 'existing-folder/empty.txt'
  await fs.mkdir(dir)
  await fs.writeFile(path.join(root, name), '')
  git(['add', name])
  git(['commit', '-qm', 'Directory fixture'])
  const birth = await newProposalBinding(root)
  const empty = git(['mktree'], '').trim(),
    tip = git(['commit-tree', empty, '-p', birth.base, '-m', 'Remove files']).trim()
  git(
    ['update-ref', '--stdin'],
    'start\ncreate ' +
      birth.ref +
      ' ' +
      tip +
      '\ncreate ' +
      birth.ref.replace('/proposals/', '/bases/') +
      ' ' +
      birth.base +
      '\nprepare\ncommit\n',
  )
  const view = await openGitProposal(root, birth),
    { version } = await view.review({})
  const originalDirectory = await fs.stat(dir, { bigint: true }),
    index = await fs.readFile(path.join(root, '.git/index'))
  const plan = await view.prepareDelivery({ paths: [name], version })
  try {
    expect(
      (
        await plan.publish(async (originals) => {
          expect(originals[0].bytes).toHaveLength(0)
        })
      ).status,
    ).toBe('applied')
  } finally {
    await plan.close()
  }
  expect(await fs.readdir(dir)).toEqual([])
  expect((await fs.stat(dir, { bigint: true })).ino).toBe(originalDirectory.ino)
  expect(await fs.readFile(path.join(root, 'src/math.mjs'), 'utf8')).toBe('uncommitted private work')
  expect(await fs.readFile(path.join(root, '.git/index'))).toEqual(index)
}, 30000)
it('requires a new preview for a selected index change but permits independent staging between preview and confirm', async () => {
  git(['config', 'core.autocrlf', 'false'])
  await fs.writeFile(path.join(root, 'src/math.mjs'), original)
  const f = await body('read_file', { path: 'src/math.mjs' })
  await body('edit_file', {
    path: f.path,
    revision: f.revision,
    version: f.version,
    oldText: 'a - b',
    newText: 'a + b',
  })
  const { version } = await proposal.review({})
  const first = await proposal.prepareDelivery({ all: true, version })
  try {
    const oid = git(['hash-object', '-w', '--stdin'], 'separate staged bytes').trim()
    git(['update-index', '--cacheinfo', '100755,' + oid + ',src/math.mjs'])
    await expect(first.publish(async () => {})).rejects.toMatchObject({ code: 'DELIVERY_TARGET_CHANGED' })
  } finally {
    await first.close()
  }
  const next = await proposal.prepareDelivery({ all: true, version })
  try {
    await fs.writeFile(path.join(root, 'notes.txt'), 'independent staging after preview')
    git(['add', 'notes.txt'])
    const frozen = await fs.readFile(path.join(root, '.git/index'))
    expect((await next.publish(async () => {})).status).toBe('applied')
    expect(await fs.readFile(path.join(root, '.git/index'))).toEqual(frozen)
    expect(git(['show', ':src/math.mjs'])).toBe('separate staged bytes')
  } finally {
    await next.close()
  }
}, 30000)
it('blocks overlapping edits and an unrelated addition as a group, and permits an explicit clean subset', async () => {
  const f = await body('read_file', { path: 'src/math.mjs' })
  const edit = await body('edit_file', {
    path: f.path,
    revision: f.revision,
    version: f.version,
    oldText: 'a - b',
    newText: 'a + b',
  })
  await body('create_file', { path: 'chosen.txt', revision: edit.revision, content: 'from proposal' })
  const review = await proposal.review({})
  const all = await proposal.prepareDelivery({ all: true, version: review.version })
  try {
    expect(all.summary.canApply).toBe(false)
    expect(all.summary.files.find((row) => row.path === f.path)).toMatchObject({
      state: 'conflict',
      code: 'DELIVERY_MERGE_CONFLICT',
    })
    await expect(
      all.publish(() => {
        throw Error('Must not be issued')
      }),
    ).rejects.toMatchObject({ code: 'DELIVERY_NOT_READY' })
    await expect(fs.access(path.join(root, 'chosen.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await all.close()
  }
  const selected = await proposal.prepareDelivery({ paths: ['chosen.txt'], version: review.version })
  try {
    await expect(
      selected.publish(async () => {
        throw Error('Receipt unavailable')
      }),
    ).rejects.toThrow('Receipt unavailable')
    await expect(fs.access(path.join(root, 'chosen.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    const result = await selected.publish(async () => {
      await fs.writeFile(path.join(root, 'chosen.txt'), 'new local owner')
    })
    expect(result.status).toBe('not-applied')
    expect(result.code).toBe('DELIVERY_TARGET_CHANGED')
    expect(await fs.readFile(path.join(root, 'chosen.txt'), 'utf8')).toBe('new local owner')
    expect(await fs.readFile(path.join(root, 'src/math.mjs'), 'utf8')).toBe('uncommitted private work')
  } finally {
    await selected.close()
  }
}, 30000)
it('preserves physical CRLF and declines paths with custom checkout conversions or filesystem metadata', async () => {
  git(['config', 'core.autocrlf', 'false'])
  const name = 'line.txt'
  await fs.writeFile(path.join(root, name), 'first\nsecond\nthird\n')
  git(['add', name])
  git(['commit', '-qm', 'Line shape'])
  const fresh = await openGitProposal(root, await newProposalBinding(root))
  const tool = async (name, args) =>
    JSON.parse(
      (
        await fresh
          .tools(true)
          .find((t) => t.definition.name === name)
          .execute(args, ctx())
      ).content,
    )
  const f = await tool('read_file', { path: name })
  await tool('edit_file', {
    path: name,
    revision: f.revision,
    version: f.version,
    oldText: 'second',
    newText: 'changed',
  })
  await fs.writeFile(path.join(root, name), 'first\r\nsecond\r\nthird\r\n')
  const { version } = await fresh.review({})
  await fs.writeFile(path.join(root, '.gitattributes'), 'line.txt filter=custom\n')
  const blocked = await fresh.prepareDelivery({ all: true, version })
  try {
    expect(blocked.summary.files[0]).toMatchObject({
      state: 'conflict',
      code: 'DELIVERY_CONVERSION_UNSUPPORTED',
    })
  } finally {
    await blocked.close()
  }
  await fs.writeFile(path.join(root, '.gitattributes'), 'line.txt text eol=crlf\n')
  const verified = await fresh.prepareDelivery({ all: true, version })
  try {
    expect((await verified.publish(async () => {})).status).toBe('applied')
  } finally {
    await verified.close()
  }
  expect(await fs.readFile(path.join(root, name), 'utf8')).toBe('first\r\nchanged\r\nthird\r\n')
  await fs.writeFile(path.join(root, name), 'first\r\nsecond\r\nthird\r\n')
  if (process.platform === 'win32')
    await fs.writeFile(path.join(root, name) + ':review-note', 'owned metadata')
  else await fs.chmod(path.join(root, name), 0o600)
  const protectedFile = await fresh.prepareDelivery({ all: true, version })
  try {
    expect(protectedFile.summary.files[0]).toMatchObject({
      state: 'conflict',
      code: 'DELIVERY_FILE_METADATA',
    })
  } finally {
    await protectedFile.close()
  }
  if (process.platform === 'win32')
    expect(await fs.readFile(path.join(root, name) + ':review-note', 'utf8')).toBe('owned metadata')
}, 30000)
it('refuses a directory link in a selected path and checks the selected proposal and index before publishing', async () => {
  const name = 'nested/file.txt'
  const outer = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-delivery-neighbor-'))
  try {
    const created = await body('create_file', { path: name, revision: base, content: 'new' })
    await fs.symlink(outer, path.join(root, 'nested'), process.platform === 'win32' ? 'junction' : 'dir')
    const { version } = await proposal.review({})
    const blocked = await proposal.prepareDelivery({ all: true, version })
    try {
      expect(blocked.summary.canApply).toBe(false)
    } finally {
      await blocked.close()
    }
    expect(await fs.readdir(outer)).toEqual([])
    await fs.unlink(path.join(root, 'nested'))
    const plan = await proposal.prepareDelivery({ paths: [name], version })
    try {
      await body('create_file', { path: 'different.txt', revision: created.revision, content: 'later' })
      await expect(plan.publish(async () => {})).rejects.toMatchObject({ code: 'DELIVERY_TARGET_CHANGED' })
      await expect(fs.access(path.join(root, 'nested'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await plan.close()
    }
  } finally {
    await fs.rmdir(outer)
  }
}, 30000)
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-git-proposal-'))
  git(['init', '-q'])
  await fs.mkdir(path.join(root, 'src'))
  await fs.writeFile(path.join(root, 'src', 'math.mjs'), original)
  await fs.writeFile(path.join(root, 'notes.txt'), 'base')
  git(['add', '.'])
  git(['update-index', '--chmod=+x', 'src/math.mjs'])
  git(['commit', '-qm', 'Base'])
  base = git(['rev-parse', 'HEAD']).trim()
  await fs.writeFile(path.join(root, 'notes.txt'), 'staged work')
  git(['add', 'notes.txt'])
  await fs.writeFile(path.join(root, 'src', 'math.mjs'), 'uncommitted private work')
  await fs.writeFile(path.join(root, 'untracked'), 'local')
  binding = await newProposalBinding(root)
  proposal = await openGitProposal(root, binding)
})

it('compares displaced bytes at publication even after Git verified the full patch', async () => {
  const target = path.join(root, 'src', 'math.mjs')
  const reviewed = original + '\r\n// external note\r\nconst amount = 100\r\n'
  const current = reviewed.replace('100', '200')
  await fs.writeFile(target, reviewed)
  const file = await body('read_file', { path: 'src/math.mjs' })
  await body('edit_file', {
    path: file.path, revision: file.revision, version: file.version,
    oldText: 'a - b', newText: 'a + b',
  })
  const { version } = await proposal.review({})
  const plan = await proposal.prepareDelivery({ all: true, version })
  const index = await fs.readFile(path.join(root, '.git/index'))
  const issued = vi.fn(async (originals) => {
    // Neither the returned preview nor the consumer's backup buffer may
    // replace the closure's private copy of the selected files.
    plan.summary.files[0].path = 'untracked'
    originals[0].bytes.fill(0)
    race.beforeRename = async (from) => {
      if (from === target) await fs.writeFile(target, current)
    }
  })
  try {
    const result = await plan.publish(issued)
    expect(issued).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      status: 'not-applied', code: 'DELIVERY_TARGET_CHANGED', contextPreserved: true,
      conflict: { path: file.path, diff: expect.stringContaining('+const amount = 200') },
    })
    expect(result.conflict.diff).not.toContain('external note')
    expect(await fs.readFile(target, 'utf8')).toBe(current)
    expect(await fs.readFile(path.join(root, 'untracked'), 'utf8')).toBe('local')
    expect(await fs.readdir(path.dirname(target))).toEqual(['math.mjs'])
    expect(await fs.readFile(path.join(root, '.git/index'))).toEqual(index)
    expect(git(['rev-parse', 'HEAD']).trim()).toBe(base)
  } finally {
    delete race.beforeRename
    await plan.close()
  }
}, 30000)
afterEach(async () => {
  if (
    path.dirname(root) !== path.resolve(os.tmpdir()) ||
    !path.basename(root).startsWith('neo-git-proposal-')
  )
    throw Error('Unexpected test directory')
  await fs.rm(root, { recursive: true, force: true })
})
it('publishes a real commit with the original executable mode and exact bytes, leaving the index, HEAD, worktree and untracked data intact', async () => {
  const status = git(['status', '--porcelain=v1']),
    index = digest(await fs.readFile(path.join(root, '.git', 'index')))
  const listed = await body('list_directory', {})
  expect(listed.revision).toBe(base)
  expect(listed.entries.map((e) => e.name)).toEqual(['notes.txt', 'src'])
  expect((await body('list_directory', { path: 'src' })).entries).toEqual([
    { name: 'math.mjs', kind: 'file' },
  ])
  const f = await body('read_file', { path: 'src/math.mjs' })
  expect(f.content).toBe(original)
  const edit = await body('edit_file', {
    path: f.path,
    revision: f.revision,
    version: f.version,
    oldText: 'a - b',
    newText: 'a + b',
  })
  expect(git(['show', edit.revision + ':src/math.mjs'])).toBe(original.replace('a - b', 'a + b'))
  expect(git(['ls-tree', edit.revision, 'src/math.mjs'])).toMatch(/^100755 blob /)
  expect(git(['log', '-1', '--format=%B', edit.revision])).toContain(edit.operation)
  const created = await body('create_file', {
    path: 'tests/case.mjs',
    revision: edit.revision,
    content: 'export const expected=5\n',
  })
  expect(git(['show', binding.ref + ':tests/case.mjs'])).toBe('export const expected=5\n')
  expect(git(['rev-parse', created.revision + '^']).trim()).toBe(edit.revision)
  expect((await proposal.diff()).diff).toContain('+  return a + b')
  expect(git(['status', '--porcelain=v1'])).toBe(status)
  expect(git(['rev-parse', 'HEAD']).trim()).toBe(base)
  expect(digest(await fs.readFile(path.join(root, '.git', 'index')))).toBe(index)
  expect(await fs.readFile(path.join(root, 'src', 'math.mjs'), 'utf8')).toBe('uncommitted private work')
  expect(await fs.readFile(path.join(root, 'untracked'), 'utf8')).toBe('local')
  const reopened = await openGitProposal(root, binding)
  expect((await reopened.status()).revision).toBe(created.revision)
  expect(reopened.tools(false).map((t) => t.definition.name)).toEqual(['read_file', 'list_directory'])
})
it('rejects changed revisions, ambiguous spans, replacing a directory and mismatching blob identities', async () => {
  const f = await body('read_file', { path: 'src/math.mjs' }),
    args = { path: f.path, revision: base, version: f.version }
  expect(
    (
      await invoke('edit_file', {
        ...args,
        version: '0'.repeat(f.version.length),
        oldText: 'a',
        newText: 'z',
      })
    ).errorCode,
  ).toBe('STALE_PROPOSAL')
  expect((await invoke('edit_file', { ...args, oldText: 'a', newText: 'z' })).errorCode).toBe(
    'AMBIGUOUS_EDIT',
  )
  expect((await invoke('edit_file', { ...args, oldText: 'absent', newText: 'replacement' })).errorCode).toBe(
    'EDIT_NOT_FOUND',
  )
  expect((await invoke('create_file', { path: 'src', revision: base, content: 'new' })).errorCode).toBe(
    'FILE_EXISTS',
  )
  expect(
    (await invoke('create_file', { path: 'src/math.mjs/child', revision: base, content: 'new' })).errorCode,
  ).toBe('PATH_CONFLICT')
  expect(
    (await invoke('create_file', { path: 'SRC/math2.mjs', revision: base, content: 'new' })).errorCode,
  ).toBe('PATH_CASE_CONFLICT')
  for (const p of ['../parent', '/absolute', '.git/config', 'nested/.git/config']) {
    expect((await invoke('create_file', { path: p, revision: base, content: 'new' })).errorCode).toBe(
      'INVALID_GIT_ARGUMENTS',
    )
  }
  const made = await body('create_file', { path: 'new', revision: base, content: 'new' })
  expect((await invoke('edit_file', { ...args, oldText: 'a - b', newText: 'b + a' })).errorCode).toBe(
    'STALE_PROPOSAL',
  )
  expect((await invoke('list_directory', { revision: base })).errorCode).toBe('STALE_PROPOSAL')
  expect((await proposal.status()).revision).toBe(made.revision)
})
it('opens a recorded blob on its own advancing proposal and refuses a detached commit with identical bytes', async () => {
  const f = await body('read_file', { path: 'src/math.mjs' })
  await body('edit_file', {
    path: f.path,
    version: f.version,
    revision: f.revision,
    oldText: 'a - b',
    newText: 'a + b',
  })
  const at = { path: f.path, version: f.version, revision: f.revision }
  await expect(proposal.readFilePage(at, ctx().signal)).rejects.toHaveProperty('code', 'STALE_PROPOSAL')
  expect((await proposal.readRecordedFilePage(at, ctx().signal)).content).toBe(original)
  const twin = git(['commit-tree', git(['rev-parse', 'HEAD^{tree}']).trim(), '-m', 'Independent root']).trim()
  await expect(proposal.readRecordedFilePage({ ...at, revision: twin }, ctx().signal)).rejects.toHaveProperty(
    'code',
    'SOURCE_REVISION_UNAVAILABLE',
  )
})
it('publishes a version-checked multi-file patch as one proposal commit without touching the worktree or index', async () => {
  const first = await body('read_file', { path: 'src/math.mjs' }),
    second = await body('read_file', { path: 'notes.txt' })
  const beforeIndex = await fs.readFile(path.join(root, '.git', 'index'))
  const working = await fs.readFile(path.join(root, 'src/math.mjs'))
  const patch = [
    '*** Begin Patch',
    '*** Update File: src/math.mjs',
    '@@',
    '-  return a - b',
    '+  return a + b',
    '*** Update File: notes.txt',
    '*** Move to: docs/說明.txt',
    '*** Add File: usage.txt',
    '+use sum',
    '*** End Patch',
  ].join('\n')
  const tool = proposal.tools(true).find((t) => t.definition.name === 'apply_patch')
  expect(tool).toBeDefined()
  const args = {
    revision: base,
    input: patch,
    versions: { 'src/math.mjs': first.version, 'notes.txt': second.version },
  }
  const call = ctx(),
    run = () => tool.execute(args, call)
  const done = await run()
  expect(done.errorCode, done.content).toBeUndefined()
  const receipt = JSON.parse(done.content)
  expect(receipt).toMatchObject({ parent: base, ref: binding.ref })
  expect(git(['rev-list', '--count', base + '..' + binding.ref]).trim()).toBe('1')
  expect(git(['show', receipt.revision + ':src/math.mjs'])).toBe(original.replace('a - b', 'a + b'))
  expect(git(['show', receipt.revision + ':docs/說明.txt'])).toBe('base')
  expect(git(['show', receipt.revision + ':usage.txt'])).toBe('use sum\n')
  expect(git(['ls-tree', receipt.revision, 'src/math.mjs'])).toMatch(/^100755 /)
  expect(git(['rev-parse', 'HEAD']).trim()).toBe(base)
  expect(await fs.readFile(path.join(root, '.git', 'index'))).toEqual(beforeIndex)
  expect(await fs.readFile(path.join(root, 'src/math.mjs'))).toEqual(working)
  expect(await run()).toEqual(done)
})

it('passes explicit inline delivery through a proposal read with the same blob and byte-range checks', async () => {
  const args = { path: 'src/math.mjs', revision: base, maxBytes: 12 }
  const ordinary = await invoke('read_file', args)
  const inline = await invoke('read_file', { ...args, inline: true })
  expect(inline).toEqual({ ...ordinary, inline: true })
  expect(JSON.parse(inline.content).nextOffset).toBeGreaterThan(0)
  expect((await invoke('read_file', { ...args, inline: 'yes' })).errorCode).toBeDefined()
})
it('admits exactly one competing proposal update and detects loss of a published ref', async () => {
  const a = { path: 'one', revision: base, content: '1' },
    b = { path: 'two', revision: base, content: '2' }
  const settled = await Promise.all([invoke('create_file', a), invoke('create_file', b)])
  expect(settled.filter((r) => !r.errorCode)).toHaveLength(1)
  expect(settled.filter((r) => r.errorCode === 'STALE_PROPOSAL')).toHaveLength(1)
  expect(git(['rev-list', '--count', base + '..' + binding.ref]).trim()).toBe('1')
  git(['update-ref', '-d', binding.ref])
  await expect(proposal.status()).rejects.toMatchObject({ code: 'PROPOSAL_REF_CHANGED' })
})
it('rejects cancellation before writing any proposal and refuses directories outside the selected repo root', async () => {
  const create = proposal.tools(true).find((t) => t.definition.name === 'create_file')
  const abort = new AbortController()
  abort.abort(new Error('stop'))
  await expect(
    create.execute({ path: 'new', revision: base, content: 'new' }, { ...ctx(), signal: abort.signal }),
  ).rejects.toBe(abort.signal.reason)
  expect((await proposal.status()).revision).toBe(base)
  await expect(newProposalBinding(path.join(root, 'src'))).rejects.toMatchObject({
    code: 'GIT_ROOT_REQUIRED',
  })
})

it('captures only the exact selected Git blob set, permissions and bytes for external verification', async () => {
  const signal = new AbortController().signal
  const initial = await proposal.capture(base, signal)
  expect(initial.ref).toBe(binding.ref)
  expect(initial.files.map((f) => f.path)).toEqual(['notes.txt', 'src/math.mjs'])
  expect(Buffer.from(initial.files[0].bytes, 'base64').toString()).toBe('base')
  expect(Buffer.from(initial.files[1].bytes, 'base64').toString()).toBe(original)
  expect(initial.files[1].mode).toBe('100755')
  const changed = await body('create_file', { path: 'new.txt', revision: base, content: 'new bytes' })
  await expect(proposal.capture(base, signal)).rejects.toMatchObject({ code: 'STALE_PROPOSAL' })
  expect((await proposal.capture(changed.revision, signal)).files).toHaveLength(3)
})

it('refuses an unsupported tree member before any verification can run', async () => {
  const blob = git(['hash-object', '-w', '--stdin'], 'notes.txt').trim()
  git(['update-index', '--add', '--cacheinfo', '120000,' + blob + ',alias'])
  git(['commit', '-qm', 'include link'])
  const bound = await newProposalBinding(root),
    p = await openGitProposal(root, bound)
  await expect(p.capture(bound.base, new AbortController().signal)).rejects.toMatchObject({
    code: 'VERIFY_TREE_UNSUPPORTED',
  })
})

it('supports a SHA-256 Git repository and keeps a binding specific to the repository which issued it', async () => {
  const second = path.join(root, 'sha256')
  await fs.mkdir(second)
  const run = (args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@localhost',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd: second, encoding: 'utf8', windowsHide: true },
    )
  run(['init', '-q', '--object-format=sha256'])
  run(['commit', '--allow-empty', '-qm', 'initial'])
  const current = await newProposalBinding(second)
  expect(current.base).toHaveLength(64)
  await expect(openGitProposal(second, binding)).rejects.toMatchObject({
    code: 'PROPOSAL_REPOSITORY_CHANGED',
  })
  const view = await openGitProposal(second, current),
    write = view.tools(true).find((t) => t.definition.name === 'create_file')
  const r = await write.execute({ path: 'new.txt', revision: current.base, content: 'ok' }, ctx())
  expect(r.errorCode, r.content).toBeUndefined()
  expect(JSON.parse(r.content).version).toHaveLength(64)
  expect(run(['show', current.ref + ':new.txt'])).toBe('ok')
  const capture = await view.capture(JSON.parse(r.content).revision, new AbortController().signal)
  expect(capture.files[0].oid).toHaveLength(64)
  expect(Buffer.from(capture.files[0].bytes, 'base64').toString()).toBe('ok')
})
it('publishes without running repository hooks or applying Git content filters', async () => {
  await fs.writeFile(path.join(root, '.gitattributes'), '*.txt text eol=lf\n')
  git(['add', '--', '.gitattributes'])
  git(['commit', '-qm', 'text policy', '--only', '--', '.gitattributes'])
  binding = await newProposalBinding(root)
  proposal = await openGitProposal(root, binding)
  base = binding.base
  const dir = path.join(root, 'reject-hooks')
  await fs.mkdir(dir)
  const hook = path.join(dir, 'reference-transaction')
  await fs.writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  git(['config', 'core.hooksPath', dir])
  const p = await body('create_file', { path: 'fixture.txt', content: 'a\r\nb\n', revision: base })
  expect(git(['show', p.revision + ':fixture.txt'])).toBe('a\r\nb\n')
})
