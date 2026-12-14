import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  newProposalBinding,
  openGitProposal,
  proposalOperationId,
  stagedWorkspaceDiff,
} from '@ih-neo/git-workspace'
import { reviewStatistics } from '../src/review-statistics.ts'

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal()
  return { ...real, spawn: vi.fn(real.spawn) }
})

const diffCommands = () =>
  vi.mocked(spawn).mock.calls.flatMap(([, args]) =>
    args.includes('diff') ? [args.slice(args.indexOf('diff'))] : [],
  )

async function fixture(format = 'sha1') {
  const scratch = await fs.mkdtempDisposable(path.join(await fs.realpath(tmpdir()), 'neo-review-'))
  onTestFinished(() => scratch.remove())
  const root = scratch.path
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  }
  const git = (args, input = '') =>
    execFileSync(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@localhost',
        ...args,
      ],
      { cwd: root, input, env, encoding: 'utf8', windowsHide: true },
    ).trimEnd()
  git(['init', '-q', '--template=', '--initial-branch=fixture', '--object-format=' + format])
  const blob = (data) => git(['hash-object', '-w', '--stdin', '--no-filters'], data)
  const tree = (...entries) => git(['mktree', '-z'], entries.join('\0') + '\0')
  const note = blob('unchanged\nold\n')
  const gone = blob('one\ntwo\n')
  const baseTree = tree('100644 blob ' + note + '\tnote', '100644 blob ' + gone + '\tgone')
  const base = git(['commit-tree', baseTree, '-m', 'Base'])
  git(['update-ref', 'refs/heads/fixture', base])
  git(['read-tree', base])
  const binding = await newProposalBinding(root)
  const proposal = await openGitProposal(root, binding)
  const setTip = (tip) => {
    git(['update-ref', binding.ref.replace('/proposals/', '/bases/'), base])
    git(['update-ref', binding.ref, tip])
    return tip
  }
  const publish = (tree) => setTip(git(['commit-tree', tree, '-p', base, '-m', 'Proposal']))
  const step = (parent, tree, operation, message = 'Edit note\n\nIH-Neo-Operation: ' + operation + '\n') => ({
    parent,
    revision: git(['commit-tree', tree, '-p', parent], message),
    operation,
  })
  const state = async () => ({
    refs: git(['for-each-ref', '--format=%(refname) %(objectname)']),
    objects: git(['cat-file', '--batch-all-objects', '--batch-check=%(objectname)']),
    index: await fs.readFile(path.join(root, '.git/index')),
    indexModified: (await fs.stat(path.join(root, '.git/index'), { bigint: true })).mtimeNs,
  })
  return { root, git, blob, tree, note, gone, base, baseTree, binding, proposal, publish, step, setTip, state }
}

it.each(['sha1', 'sha256'])(
  'returns opt-in totals for the exact reviewed proposal or index, without changing either (%s)',
  async (format) => {
    const { root, git, blob, tree, base, proposal, publish, state } = await fixture(format)
    const strange = '--output=' + '長'.repeat(300) + '\t字\n🙂.txt'
    const tip = publish(
      tree(
        '100644 blob ' + blob('unchanged\nnew\nextra\n') + '\tnote',
        '100644 blob ' + blob('last line') + '\t' + strange,
        '100644 blob ' + blob('a\0b') + '\timage',
        '100644 blob ' + blob('') + '\tempty',
      ),
    )
    const stage = (data) =>
      git(['update-index', '-z', '--index-info'], '100644 ' + blob(data) + '\tnote\0')
    stage('unchanged\nold\nstaged\n')
    await fs.writeFile(path.join(root, 'note'), 'unstaged\nonly\n')
    await fs.writeFile(path.join(root, 'untracked'), 'local\n')
    await fs.writeFile(path.join(root, '.gitattributes'), 'note diff=fixture\n')
    git(['config', 'diff.fixture.command', 'must-not-run-external-diff'])
    git(['config', 'diff.fixture.textconv', 'must-not-run-textconv'])
    git(['config', 'diff.fixture.cachetextconv', 'true'])
    const before = await state()
    vi.mocked(spawn).mockClear()
    const plain = await proposal.review({})
    expect(plain).not.toHaveProperty('statistics')
    expect(plain.files).toContainEqual({ status: 'A', path: strange })
    expect(await proposal.review({ statistics: true, version: plain.version })).toEqual({
      ...plain,
      source: 'proposal',
      revision: tip,
      statistics: { files: 5, insertions: 3, deletions: 3, binary: 1 },
    })
    const staged = await stagedWorkspaceDiff(root, {})
    expect(staged).not.toHaveProperty('statistics')
    expect(await stagedWorkspaceDiff(root, { statistics: true })).toEqual({
      ...staged,
      source: 'index',
      revision: base,
      files: [{ path: 'note', status: 'M' }],
      statistics: { files: 1, insertions: 1, deletions: 0, binary: 0 },
    })
    const flags = [
      '--raw',
      '--no-abbrev',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '-z',
      '--numstat',
    ]
    expect(diffCommands()).toEqual([
      expect.not.arrayContaining(['--numstat']),
      expect.arrayContaining([...flags, base, tip]),
      expect.not.arrayContaining(['--numstat']),
      expect.arrayContaining([...flags, '--cached', base]),
    ])
    const detail = await proposal.review({ version: plain.version, path: 'note', statistics: true })
    expect(detail.diff).toContain('+new\n+extra')
    expect(detail).not.toHaveProperty('statistics')
    expect(await state()).toEqual(before)
    expect(await fs.readFile(path.join(root, 'note'), 'utf8')).toBe('unstaged\nonly\n')

    stage('new staged content\n')
    await expect(
      stagedWorkspaceDiff(root, { statistics: true, version: staged.version }),
    ).rejects.toMatchObject({ code: 'REVIEW_CHANGED' })
    expect((await stagedWorkspaceDiff(root, { statistics: true })).statistics).toEqual({
      files: 1,
      insertions: 1,
      deletions: 2,
      binary: 0,
    })
  },
  30000,
)

it('distinguishes an empty review from a mode-only change, and honors cancellation', async () => {
  const { proposal, publish, tree, note, gone, base } = await fixture()
  const empty = await proposal.review({ statistics: true })
  expect(empty.statistics).toEqual({ files: 0, insertions: 0, deletions: 0, binary: 0 })
  publish(tree('100755 blob ' + note + '\tnote', '100644 blob ' + gone + '\tgone'))
  await expect(proposal.review({ statistics: true, version: empty.version })).rejects.toMatchObject({
    code: 'REVIEW_CHANGED',
  })
  const plain = await proposal.review({ statistics: false })
  expect(plain).not.toHaveProperty('statistics')
  const raw = ':100644 100755 ' + note + ' ' + note + ' M\0note\0'
  const legacy = createHash('sha256').update(['proposal', base, plain.revision, raw].join('\0')).digest('hex')
  expect(plain.version).toBe(legacy)
  expect(await proposal.review({ statistics: true })).toEqual({
    ...plain,
    statistics: { files: 1, insertions: 0, deletions: 0, binary: 0 },
  })
  const signal = AbortSignal.abort(new Error('Cancelled review'))
  await expect(proposal.review({ statistics: true }, signal)).rejects.toBe(signal.reason)
}, 30000)

it('keeps real type changes and a SHA-256 index without a HEAD commit reviewable', async () => {
  const { root, git, tree, blob, gone, proposal, publish } = await fixture('sha256')
  publish(tree('120000 blob ' + blob('gone') + '\tnote', '100644 blob ' + gone + '\tgone'))
  const plain = await proposal.review({})
  expect(plain.files).toEqual([{ path: 'note', status: 'T' }])
  expect(await proposal.review({ statistics: true })).toMatchObject({
    ...plain,
    statistics: { files: 1, binary: 0 },
  })

  git(['symbolic-ref', 'HEAD', 'refs/heads/unborn'])
  const staged = await stagedWorkspaceDiff(root, {})
  expect(staged.revision).toBe('')
  expect(await stagedWorkspaceDiff(root, { statistics: true })).toEqual({
    ...staged,
    statistics: { files: 2, insertions: 4, deletions: 0, binary: 0 },
  })
}, 30000)

it.each(['advance', 'first commit', 'detail'])(
  'discards an index review if HEAD changes during %s',
  async (race) => {
    const { root, git, tree, note } = await fixture()
    const next = git(['commit-tree', tree('100644 blob ' + note + '\tnote'), '-p', 'HEAD', '-m', 'Next'])
    if (race === 'first commit') git(['symbolic-ref', 'HEAD', 'refs/heads/unborn'])
    let request = { statistics: true }
    if (race === 'detail') {
      git(['read-tree', next])
      const { version } = await stagedWorkspaceDiff(root, {})
      request = { version, path: 'gone' }
    }
    const original = vi.mocked(spawn).getMockImplementation()
    let moved = false
    vi.mocked(spawn).mockImplementation((program, args, options) => {
      if (!moved && args.includes('--cached') && (race !== 'detail' || args.includes('--patch'))) {
        moved = true
        git(['update-ref', 'HEAD', next])
        git(['read-tree', next])
      }
      return original(program, args, options)
    })
    try {
      await expect(stagedWorkspaceDiff(root, request)).rejects.toMatchObject({ code: 'REVIEW_CHANGED' })
    } finally {
      vi.mocked(spawn).mockImplementation(original)
    }
    expect(moved).toBe(true)
    expect(await stagedWorkspaceDiff(root, { statistics: true })).toMatchObject({
      revision: next,
      files: [],
      statistics: { files: 0, insertions: 0, deletions: 0, binary: 0 },
    })
  },
  30000,
)

it.each(['A', 'D'])(
  'opens only the selected index file in a file/directory swap (%s)',
  async (status) => {
    const { root, git, tree, blob, state } = await fixture()
    const file = tree('100644 blob ' + blob('installer\n') + '\tinstall')
    const child = tree('100644 blob ' + blob('child only\n') + '\tsimulation.rs')
    const directory = tree('040000 tree ' + child + '\tinstall')
    const [before, after] = status === 'A' ? [directory, file] : [file, directory]
    git(['update-ref', 'HEAD', git(['commit-tree', before, '-m', 'Before swap'])])
    git(['read-tree', after])
    const unchanged = await state()
    const { version, files, statistics } = await stagedWorkspaceDiff(root, { statistics: true })
    expect(files).toContainEqual({ path: 'install', status })
    expect(statistics).toEqual({ files: 2, insertions: 1, deletions: 1, binary: 0 })
    const { diff } = await stagedWorkspaceDiff(root, { version, path: 'install' })
    expect(diff).toContain(status === 'A' ? '+installer' : '-installer')
    expect(diff).not.toMatch(/simulation\.rs|child only/)
    const nested = await stagedWorkspaceDiff(root, { version, path: 'install/simulation.rs' })
    expect(nested.diff).toContain(status === 'A' ? '-child only' : '+child only')
    expect(nested.diff).not.toContain('installer')
    expect(await state()).toEqual(unchanged)
  },
  30000,
)

it('refuses unmerged index entries and undecodable names without changing ordinary review', async () => {
  const { root, git, note, gone, publish, proposal } = await fixture()
  git(
    ['update-index', '-z', '--index-info'],
    '0 ' + '0'.repeat(40) + '\tnote\0' + '100644 ' + note + ' 2\tnote\0' + '100644 ' + gone + ' 3\tnote\0',
  )
  expect((await stagedWorkspaceDiff(root, {})).files).toContainEqual({ path: 'note', status: 'U' })
  await expect(stagedWorkspaceDiff(root, { statistics: true })).rejects.toMatchObject({
    code: 'REVIEW_INVALID',
  })
  const badName = Buffer.concat([Buffer.from('100644 blob ' + note + '\t'), Buffer.from([0xff, 0])])
  publish(git(['mktree', '-z'], badName))
  expect((await proposal.review({})).skippedNames).toBe(1)
  await expect(proposal.review({ statistics: true })).rejects.toMatchObject({ code: 'REVIEW_INVALID' })
}, 30000)

it('rejects partial, unmatched, malformed and unsafe counts instead of filling in zeros', () => {
  const files = [{ path: 'a', status: 'M' }]
  for (const row of [
    '',
    '1\t0\ta',
    '1\t0\tb\0',
    '1\t0\ta\0'.repeat(2),
    '-\t0\ta\0',
    '1x\t2\ta\0',
    '0\t9007199254740992\ta\0',
  ]) {
    expect(() => reviewStatistics(Buffer.from(row), files, 0)).toThrow(
      expect.objectContaining({ code: 'REVIEW_INVALID' }),
    )
  }
})

it('rejects malformed raw headers even when the path and numstat match', async () => {
  const { proposal, note, gone } = await fixture()
  const original = vi.mocked(spawn).getMockImplementation()
  let header
  vi.mocked(spawn).mockImplementation((program, args, options) => {
    const child = original(program, args, options)
    if (args.includes('diff')) {
      const counts = args.includes('--numstat') ? '1\t1\tnote\0' : ''
      child.stdout = Readable.from([Buffer.from(header + '\0note\0' + counts)])
    }
    return child
  })
  try {
    const ids = note + ' ' + gone
    for (header of [
      ':bad M',
      ':100644 100777 ' + ids + ' M',
      ':100644 100644 ' + note.slice(0, 12) + ' ' + gone + ' M',
      ':100644 100644 ' + 'g'.repeat(40) + ' ' + gone + ' M',
      ':100644 100644 ' + 'a'.repeat(64) + ' ' + 'b'.repeat(64) + ' M',
      ':100644 100644 ' + ids + ' A',
      ':100644 100644 ' + ids + ' T',
      ':100644 100644 ' + note + ' ' + '0'.repeat(40) + ' M',
      ':100644 100644 ' + ids + ' X',
    ]) {
      await expect(proposal.review({ statistics: true }), header).rejects.toMatchObject({
        code: 'REVIEW_INVALID',
      })
    }
    header = ':bad M'
    await expect(proposal.review({})).rejects.toMatchObject({ code: 'REVIEW_INVALID' })
  } finally {
    vi.mocked(spawn).mockImplementation(original)
  }
}, 30000)

it('rejects a patch if Git switches from text to binary between the turn list and detail', async () => {
  const { base, tree, note, gone, blob, step, setTip, proposal, git } = await fixture()
  const content = tree(
    '100644 blob ' + note + '\tnote',
    '100644 blob ' + gone + '\tgone',
    '100644 blob ' + blob('added\n'.repeat(414)) + '\tadded',
  )
  const steps = [step(base, content, '3'.repeat(64))]
  setTip(steps[0].revision)
  const text = await proposal.reviewTurn({ steps })
  expect(text.statistics).toEqual({ files: 1, insertions: 414, deletions: 0, binary: 0 })
  const original = vi.mocked(spawn).getMockImplementation()
  vi.mocked(spawn).mockImplementation((program, args, options) => {
    if (args.includes('--patch')) git(['config', 'core.bigFileThreshold', '1'])
    return original(program, args, options)
  })
  try {
    await expect(proposal.reviewTurn({ steps, version: text.version, path: 'added' })).rejects.toMatchObject({
      code: 'REVIEW_CHANGED',
    })
  } finally {
    vi.mocked(spawn).mockImplementation(original)
  }
  const binary = await proposal.reviewTurn({ steps })
  expect(binary.version).not.toBe(text.version)
  expect(binary.files).toEqual([{ path: 'added', status: 'A', insertions: null, deletions: null }])
  const detail = await proposal.reviewTurn({ steps, version: binary.version, path: 'added' })
  expect(detail.diff).toContain('Binary files')
}, 30000)

it('reads live Git attributes without changing the ordinary proposal or index list version', async () => {
  const { root, git, tree, note, publish, proposal } = await fixture()
  const tip = publish(tree('100644 blob ' + note + '\tnote'))
  git(['read-tree', tip])
  const reviews = [proposal.review, (request) => stagedWorkspaceDiff(root, request)]
  const initial = []
  for (const review of reviews) {
    const summary = await review({ statistics: true })
    expect(summary.statistics).toEqual({ files: 1, insertions: 0, deletions: 2, binary: 0 })
    initial.push(summary)
  }
  await fs.writeFile(path.join(root, '.gitattributes'), 'gone -diff\n')
  for (const [i, review] of reviews.entries()) {
    const { version } = initial[i]
    expect(await review({ statistics: true, version })).toEqual({
      ...initial[i],
      statistics: { files: 1, insertions: 0, deletions: 0, binary: 1 },
    })
    expect((await review({ version, path: 'gone' })).diff).toContain('Binary files')
  }
}, 30000)

it('lists paths beyond the Git argument limit but refuses their patches with a stable code', async () => {
  const { root, base, git, tree, note, gone, step, setTip, proposal } = await fixture()
  const name = 'x'.repeat(process.platform === 'win32' ? 33374 : 128 * 1024)
  const content = tree(
    '100644 blob ' + note + '\tnote',
    '100644 blob ' + gone + '\tgone',
    '100644 blob ' + note + '\t' + name,
  )
  const steps = [step(base, content, '5'.repeat(64))]
  setTip(steps[0].revision)
  git(['read-tree', content])
  vi.mocked(spawn).mockClear()
  for (const review of [
    proposal.review,
    (request) => proposal.reviewTurn({ ...request, steps }),
    (request) => stagedWorkspaceDiff(root, request),
  ]) {
    const summary = await review({ statistics: true })
    expect(summary.files.map((file) => file.path)).toEqual([name])
    expect(summary.statistics).toEqual({ files: 1, insertions: 2, deletions: 0, binary: 0 })
    await expect(review({ path: name, version: summary.version })).rejects.toMatchObject({
      code: 'REVIEW_PATH_TOO_LONG',
    })
  }
  expect(diffCommands().some((args) => args.includes('--patch'))).toBe(false)
}, 30000)

it('reviews two tool edits as one net change to a file even after rewind', async () => {
  const { tree, note, gone, proposal, publish, state } = await fixture('sha256')
  const parent = publish(
    tree(
      '100644 blob ' + note + '\tnote',
      '100644 blob ' + gone + '\tgone',
      '100644 blob ' + note + '\tprior',
    ),
  )
  const invoke = async (name, args) => {
    const tool = proposal.tools(true).find((t) => t.definition.name === name)
    const result = await tool.execute(args, {
      sessionId: 'review-turn',
      inputId: 'one',
      start: 1,
      request: 1,
      callId: randomUUID(),
      signal: new AbortController().signal,
    })
    expect(result.errorCode, result.content).toBeUndefined()
    const { revision, operation } = JSON.parse(result.content)
    return { parent: args.revision, revision, operation }
  }
  const first = await invoke('edit_file', {
    path: 'note',
    version: note,
    revision: parent,
    oldText: 'old',
    newText: 'intermediate\nextra',
  })
  const second = await invoke('apply_patch', {
    revision: first.revision,
    input: [
      '*** Begin Patch',
      '*** Update File: note',
      '@@',
      '-intermediate',
      '-extra',
      '+final',
      '*** Delete File: gone',
      '*** End Patch',
    ].join('\n'),
  })
  const steps = [first, second]
  const before = await state()
  vi.mocked(spawn).mockClear()
  const mutable = structuredClone(steps)
  const pending = proposal.reviewTurn({ steps: mutable })
  mutable[0].operation = '0'.repeat(64)
  mutable.pop()
  const summary = await pending
  expect(summary).toEqual({
    source: 'proposal',
    revision: second.revision,
    version: expect.stringMatching(/^[a-f0-9]{64}$/),
    skippedNames: 0,
    files: [
      { path: 'gone', status: 'D', insertions: 0, deletions: 2 },
      { path: 'note', status: 'M', insertions: 1, deletions: 1 },
    ],
    statistics: { files: 2, insertions: 1, deletions: 3, binary: 0 },
  })
  expect(diffCommands()).toEqual([
    expect.arrayContaining(['--raw', '--numstat', '-z', '--no-ext-diff', '--no-textconv', parent, second.revision]),
  ])
  const request = { steps, path: 'note', version: summary.version }
  const detail = await proposal.reviewTurn(request)
  expect(detail).toEqual({
    source: 'proposal',
    revision: second.revision,
    version: summary.version,
    path: 'note',
    diff: expect.stringContaining('-old\n+final'),
  })
  expect(detail.diff).not.toMatch(/intermediate|extra|gone|prior/)
  expect(await state()).toEqual(before)
  const preview = await proposal.previewRewind({ revision: second.revision, target: parent })
  await proposal.applyRewind(preview)
  expect(await proposal.reviewTurn({ steps })).toEqual(summary)
  expect(await proposal.reviewTurn(request)).toEqual(detail)
}, 30000)

it('verifies a mixed create, edit, patch and symbol rename turn with the published operation IDs', async () => {
  const { root, git, binding, proposal, base } = await fixture()
  const other = await newProposalBinding(root)
  const signal = new AbortController().signal
  const context = (callId) => ({ sessionId: 's', inputId: 'turn', start: 2, request: 3, callId, signal })
  const steps = []
  const invoke = async (name, args) => {
    const ctx = context(name)
    const tool = proposal.tools(true).find((t) => t.definition.name === name)
    const result = await tool.execute(args, ctx)
    expect(result.errorCode, result.content).toBeUndefined()
    const receipt = JSON.parse(result.content)
    const operation = proposalOperationId(binding, ctx)
    expect(receipt).toMatchObject({ ref: binding.ref, operation })
    expect(proposalOperationId(other, ctx)).not.toBe(operation)
    if (name === 'apply_patch') {
      expect(receipt.parent).toBe(args.revision)
      expect(await proposal.observePatch(args, ctx)).toEqual(receipt)
    } else expect(receipt.path).toBe(args.path)
    steps.push({ parent: args.revision, revision: receipt.revision, operation })
    return receipt
  }
  const file = 'library.js'
  const created = await invoke('create_file', { path: file, revision: base, content: 'export const old = 1\n' })
  const edited = await invoke('edit_file', {
    path: file,
    revision: created.revision,
    version: created.version,
    oldText: '1',
    newText: '2',
  })
  const patched = await invoke('apply_patch', {
    revision: edited.revision,
    input: '*** Begin Patch\n*** Update File: note\n@@\n-old\n+changed\n*** End Patch',
  })
  const ctx = context('apply_symbol_rename')
  const rename = {
    revision: patched.revision,
    files: [{
      path: file,
      version: edited.version,
      edits: [{ line: 1, column: 14, endLine: 1, endColumn: 17, oldText: 'old', newText: 'renamed' }],
    }],
  }
  const { digest } = await proposal.previewTextEdits(rename, signal)
  expect(await proposal.observeTextEdits(rename, digest, ctx)).toBeUndefined()
  const renamed = await proposal.applyTextEdits(rename, digest, ctx)
  expect(renamed).toMatchObject({ base: patched.revision, digest, operation: proposalOperationId(binding, ctx) })
  expect(await proposal.observeTextEdits(rename, digest, ctx)).toEqual(renamed)
  expect(await proposal.publishTextEdits(rename, digest, ctx)).toEqual({ receipt: renamed, created: false })
  expect(await proposal.observeTextEdits(rename, digest, { ...ctx, inputId: 'replay' })).toBeUndefined()
  steps.push({ parent: renamed.base, revision: renamed.revision, operation: renamed.operation })
  const summary = await proposal.reviewTurn({ steps }, signal)
  expect(summary.statistics).toEqual({ files: 2, insertions: 2, deletions: 1, binary: 0 })
  expect(summary.files).toEqual([
    { path: file, status: 'A', insertions: 1, deletions: 0 },
    { path: 'note', status: 'M', insertions: 1, deletions: 1 },
  ])
  const request = { steps, path: file, version: summary.version }
  expect((await proposal.reviewTurn(request, signal)).diff).toContain('+export const renamed = 2')
  // Identical history alone cannot establish which binding and tool call published a commit.
  git(['update-ref', other.ref.replace('/proposals/', '/bases/'), other.base])
  git(['update-ref', other.ref, renamed.revision])
  const shared = await openGitProposal(root, other)
  await expect(shared.reviewTurn(request, signal)).rejects.toMatchObject({ code: 'REVIEW_CHANGED' })
}, 30000)

it('reports binary and literal turn paths and binds detail to the exact range and version', async () => {
  const { tree, base, baseTree, note, gone, proposal, blob, step, setTip } = await fixture()
  const name = '--output=字\t\n.txt'
  const change = tree(
    '100644 blob ' + note + '\tnote',
    '100644 blob ' + gone + '\tgone',
    '100644 blob ' + blob('added\n') + '\t' + name,
    '100644 blob ' + blob('x\0y') + '\tdata.bin',
  )
  const first = step(base, change, '1'.repeat(64))
  const last = step(first.revision, baseTree, '2'.repeat(64))
  setTip(last.revision)
  const steps = [first]
  const { version, files, statistics } = await proposal.reviewTurn({ steps })
  expect(files).toEqual([
    { path: name, status: 'A', insertions: 1, deletions: 0 },
    { path: 'data.bin', status: 'A', insertions: null, deletions: null },
  ])
  expect(statistics).toEqual({ files: 2, insertions: 1, deletions: 0, binary: 1 })
  const request = { steps, version, path: name }
  expect((await proposal.reviewTurn(request)).diff).toContain('+added')
  const net = await proposal.reviewTurn({ steps: [first, last] })
  expect(net.files).toEqual([])
  expect(net.statistics).toEqual({ files: 0, insertions: 0, deletions: 0, binary: 0 })
  for (const change of [
    { version: undefined },
    { version: net.version },
    { steps: [last] },
    { path: 'note' },
    { path: '*' },
  ]) {
    await expect(proposal.reviewTurn({ ...request, ...change })).rejects.toMatchObject({
      code: 'REVIEW_CHANGED',
    })
  }
  const signal = AbortSignal.abort(new Error('Cancel turn'))
  await expect(proposal.reviewTurn(request, signal)).rejects.toBe(signal.reason)
}, 30000)

it('rejects unproven commits before diff and keeps side revisions out of cat-file', async () => {
  const { root, base, baseTree, step, setTip, proposal, git } = await fixture()
  const first = step(base, baseTree, '1'.repeat(64))
  const middle = step(first.revision, baseTree, '2'.repeat(64))
  const last = step(middle.revision, baseTree, '3'.repeat(64))
  const other = step(base, baseTree, '4'.repeat(64))
  setTip(last.revision)
  vi.mocked(spawn).mockClear()
  for (const steps of [[], [{ ...first, parent: 'HEAD' }], [{ ...first, revision: 'a'.repeat(12) }]]) {
    await expect(proposal.reviewTurn({ steps })).rejects.toMatchObject({
      code: 'INVALID_TURN_REVIEW_REQUEST',
    })
  }
  const refused = (steps) =>
    expect(proposal.reviewTurn({ steps })).rejects.toMatchObject({ code: 'TURN_REVIEW_UNCONFIRMED' })
  await refused([first, last])
  await refused([first, { ...last, parent: first.revision }])
  await refused([{ ...last, parent: base }])
  await refused([other])
  expect(vi.mocked(spawn).mock.calls.some(([, args]) => args.includes('cat-file'))).toBe(false)
  await refused([first, { ...middle, operation: last.operation }, last])
  const duplicate = step(
    base,
    baseTree,
    first.operation,
    'Edit note\n\nIH-Neo-Operation: ' + first.operation + '\nIH-Neo-Operation: ' + last.operation + '\n',
  )
  setTip(duplicate.revision)
  await refused([duplicate])
  const merge = git(
    ['commit-tree', baseTree, '-p', last.revision, '-p', other.revision],
    'Merge\n\nIH-Neo-Operation: ' + last.operation + '\n',
  )
  setTip(merge)
  await refused([{ parent: last.revision, revision: merge, operation: last.operation }])
  await refused([other])
  setTip(first.revision)
  await refused([middle, last])
  await fs.mkdir(path.join(root, '.git/info'), { recursive: true })
  await fs.writeFile(path.join(root, '.git/info/grafts'), first.revision + ' ' + other.revision + '\n')
  await refused([other])
  expect(diffCommands()).toEqual([])
}, 30000)

it('requires the complete streamed chain back to base even after finding the requested turn', async () => {
  const { base, baseTree, step, setTip, proposal } = await fixture()
  const earlier = step(base, baseTree, '1'.repeat(64))
  const latest = step(earlier.revision, baseTree, '2'.repeat(64))
  setTip(latest.revision)
  const firstRow = latest.revision + ' ' + earlier.revision + '\n'
  const lastRow = earlier.revision + ' ' + base + '\n'
  const original = vi.mocked(spawn).getMockImplementation()
  let suffix
  vi.mocked(spawn).mockImplementation((program, args, options) => {
    const child = original(program, args, options)
    if (args.includes('rev-list')) {
      const chunks = [firstRow.slice(0, 7), firstRow.slice(7) + suffix.slice(0, 3), suffix.slice(3)]
      child.stdout = Readable.from(chunks.map((part) => Buffer.from(part)))
    }
    return child
  })
  try {
    for (suffix of ['', lastRow.slice(0, -1), lastRow.replace(earlier.revision, latest.revision)]) {
      await expect(proposal.reviewTurn({ steps: [latest] })).rejects.toMatchObject({
        code: 'TURN_REVIEW_UNCONFIRMED',
      })
    }
    suffix = lastRow
    expect((await proposal.reviewTurn({ steps: [latest] })).files).toEqual([])
  } finally {
    vi.mocked(spawn).mockImplementation(original)
  }
}, 30000)

it.each(['sha1', 'sha256'])(
  'streams more than 4 MiB of real history and only reuses the same verified chain (%s)',
  async (format) => {
    const { base, baseTree, note, tree, git, step, setTip, proposal } = await fixture(format)
    const first = step(base, tree('100644 blob ' + note + '\tnote'), '1'.repeat(64))
    // One packed import avoids creating tens of thousands of loose objects or launching Git per commit.
    const count = Math.floor((4 * 1024 * 1024) / (2 * base.length + 2)) + 1
    const branch = 'refs/heads/long'
    const commit = 'commit ' + branch + '\ncommitter Fixture <fixture@localhost> 1000000000 +0000\ndata 1\nx\n'
    git(
      ['fast-import', '--quiet', '--done'],
      commit + 'from ' + first.revision + '\n\n' + (commit + '\n').repeat(count - 2) + 'done\n',
    )
    const tip = setTip(git(['rev-parse', branch]))
    expect(git(['rev-list', '--count', base + '..' + tip])).toBe(String(count))
    vi.mocked(spawn).mockClear()
    const steps = [first]
    const { version, statistics } = await proposal.reviewTurn({ steps })
    expect(statistics).toEqual({ files: 1, insertions: 0, deletions: 2, binary: 0 })
    const detail = await proposal.reviewTurn({ steps: structuredClone(steps), version, path: 'gone' })
    expect(detail.diff).toContain('-one\n-two')
    const walks = () => vi.mocked(spawn).mock.calls.filter(([, args]) => args.includes('rev-list')).length
    expect(walks()).toBe(1)
    const side = step(base, baseTree, '2'.repeat(64))
    await expect(proposal.reviewTurn({ steps: [side], version, path: 'gone' })).rejects.toMatchObject({
      code: 'TURN_REVIEW_UNCONFIRMED',
    })
    expect(walks()).toBe(2)
    setTip(git(['commit-tree', baseTree, '-p', tip, '-p', side.revision, '-m', 'Merge']))
    await expect(proposal.reviewTurn({ steps, version, path: 'gone' })).rejects.toMatchObject({
      code: 'TURN_REVIEW_UNCONFIRMED',
    })
    expect(walks()).toBe(3)
  },
  60000,
)

it('discards a verified patch if its turn is removed from the proposal while reading', async () => {
  const { base, baseTree, step, tree, note, setTip, proposal } = await fixture()
  const first = step(base, tree('100644 blob ' + note + '\tnote'), '1'.repeat(64))
  const replacement = step(base, baseTree, '2'.repeat(64))
  setTip(first.revision)
  const steps = [first]
  const { version } = await proposal.reviewTurn({ steps })
  expect(version).not.toBe((await proposal.review({})).version)
  const original = vi.mocked(spawn).getMockImplementation()
  vi.mocked(spawn).mockImplementation((program, args, options) => {
    if (args.includes('--patch')) setTip(replacement.revision)
    return original(program, args, options)
  })
  try {
    await expect(proposal.reviewTurn({ steps, version, path: 'gone' })).rejects.toMatchObject({
      code: 'STALE_PROPOSAL',
    })
  } finally {
    vi.mocked(spawn).mockImplementation(original)
  }
  await expect(proposal.reviewTurn({ steps })).rejects.toMatchObject({ code: 'TURN_REVIEW_UNCONFIRMED' })
}, 30000)
