import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { newProposalBinding, openGitProposal } from '@ih-neo/git-workspace'
import { proposalRewinds } from '../src/rewind.ts'

async function fixture(format = 'sha1') {
  const scratch = await fs.mkdtempDisposable(path.join(await fs.realpath(tmpdir()), 'neo-rewind-'))
  onTestFinished(() => scratch.remove())
  const root = scratch.path
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  }
  const run = (args, input = '') =>
    execFileSync(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.autocrlf=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@localhost',
        ...args,
      ],
      { cwd: root, env, windowsHide: true, encoding: 'utf8', input },
    ).trimEnd()
  const git = (...args) => run(args)
  const write = (name, text) => fs.writeFile(path.join(root, name), text)
  git('init', '-q', '--template=', '--initial-branch=fixture', '--object-format=' + format)
  const earlier = git('commit-tree', git('mktree'), '-m', 'Before proposal base')
  await write('note', 'base\n')
  await write('gone', 'tracked\n')
  git('add', 'note', 'gone')
  git('update-index', '--chmod=+x', 'note')
  const base = git('commit-tree', git('write-tree'), '-p', earlier, '-m', 'Base')
  git('update-ref', 'refs/heads/fixture', base)
  const binding = await newProposalBinding(root)
  const proposal = await openGitProposal(root, binding)
  const anchor = binding.ref.replace('/proposals/', '/bases/')
  const refs = () => git('for-each-ref', '--format=%(refname) %(objectname)')
  const objects = () => git('cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
  const tree = (revision) => git('rev-parse', revision + '^{tree}')
  const edit = async (revision, ...changes) => {
    const tool = proposal.tools(true).find((t) => t.definition.name === 'apply_patch')
    const result = await tool.execute(
      { revision, input: ['*** Begin Patch', ...changes, '*** End Patch'].join('\n') },
      {
        sessionId: 'rewind-fixture',
        inputId: 'edit',
        start: 1,
        request: 1,
        callId: randomUUID(),
        signal: new AbortController().signal,
      },
    )
    expect(result.errorCode, result.content).toBeUndefined()
    return JSON.parse(result.content).revision
  }
  return { root, git, run, write, earlier, base, binding, proposal, anchor, refs, objects, tree, edit }
}

const approve = ({ revision, target, digest }) => ({ revision, target, digest })

it('reviews only the exact selected path, including literal pathspecs and file/directory swaps', async () => {
  const f = await fixture()
  const { git, proposal, base } = f
  const blob = (text) => f.run(['hash-object', '-w', '--stdin', '--no-filters'], text + '\n')
  const tree = (...rows) => f.run(['mktree', '-z'], rows.join('\0') + '\0')
  const child = tree('100644 blob ' + blob('child only') + '\tchild')
  const names = [':(glob)*', '--output=unexpected', '字*[ab]\t\n.txt']
  const rootTree = tree(
    '040000 tree ' + child + '\tnote',
    '100644 blob ' + git('rev-parse', base + ':gone') + '\tgone',
    ...names.map((name, i) => '100644 blob ' + blob('only ' + i) + '\t' + name),
  )
  const revision = git('commit-tree', rootTree, '-p', base, '-m', 'Literal Git names')
  git('update-ref', f.anchor, base)
  git('update-ref', f.binding.ref, revision)
  const preview = await proposal.previewRewind({ revision })
  const request = approve(preview)
  expect(preview.files).toHaveLength(names.length + 2)
  for (const [i, path] of names.entries()) {
    const { diff } = await proposal.reviewRewind({ ...request, path })
    expect(diff).toContain('-only ' + i + '\n')
    expect(diff.match(/^diff --git /gm)).toHaveLength(1)
  }
  await expect(fs.access(path.join(f.root, 'unexpected'))).rejects.toMatchObject({ code: 'ENOENT' })
  const file = await proposal.reviewRewind({ ...request, path: 'note' })
  expect(file.diff).toContain('+base\n')
  expect(file.diff).not.toContain('child only')
  const nested = await proposal.reviewRewind({ ...request, path: 'note/child' })
  expect(nested.diff).toContain('-child only\n')
  expect(nested.diff).not.toContain('+base\n')
  const { version } = await proposal.review({})
  const forward = await proposal.review({ version, path: 'note' })
  expect(forward.diff).toContain('-base\n')
  expect(forward.diff).not.toContain('child only')
}, 30000)

it('checks evidence before loading a patch and discards it if the tip advances during the read', async () => {
  const base = '1'.repeat(40)
  const revision = '2'.repeat(40)
  const binding = {
    kind: 'git-proposal-v1',
    repositoryId: '3'.repeat(64),
    ref: 'refs/ih-neo/proposals/' + randomUUID(),
    base,
  }
  const summary = { version: '4'.repeat(64), files: [{ path: 'note', status: 'M' }], skippedNames: 0 }
  let tip = revision
  let reads = 0
  const rewind = proposalRewinds(
    async () => Buffer.from(revision + ' ' + base + '\n'),
    binding,
    async () => ({ revision: tip, expected: tip }),
    async () => ({
      summary,
      async detail() {
        reads++
        tip = '5'.repeat(40)
        return { source: 'proposal', revision, version: summary.version, path: 'note', diff: '-obsolete' }
      },
    }),
  )
  const request = { ...approve(await rewind.preview({ revision })), path: 'note' }
  await expect(rewind.review({ ...request, digest: summary.version })).rejects.toMatchObject({
    code: 'REWIND_DIGEST_MISMATCH',
  })
  expect(reads).toBe(0)
  await expect(rewind.review(request)).rejects.toMatchObject({ code: 'STALE_PROPOSAL' })
  expect(reads).toBe(1)
})

it('pins review to the selected non-base ancestor, digest and exact list entry', async () => {
  const f = await fixture()
  const { git, proposal, base } = f
  const target = await f.edit(base, '*** Update File: note', '@@', '-base', '+checkpoint')
  const revision = await f.edit(target, '*** Update File: note', '@@', '-checkpoint', '+latest')
  const preview = await proposal.previewRewind({ revision, target })
  const request = { ...approve(preview), path: 'note' }
  const mutable = { ...request }
  const pending = proposal.reviewRewind(mutable)
  Object.assign(mutable, { target: base, path: 'gone', digest: '0'.repeat(64) })
  const result = await pending
  expect(result.path).toBe('note')
  expect(result.diff).toContain('-latest\n+checkpoint\n')
  expect(result.diff).not.toContain('+base')
  for (const change of [{ digest: result.version }, { digest: undefined }, { target: base }])
    await expect(proposal.reviewRewind({ ...request, ...change })).rejects.toMatchObject({
      code: 'REWIND_DIGEST_MISMATCH',
    })
  for (const path of ['gone', 'note*', '../note', 'note\0', 'Note'])
    await expect(proposal.reviewRewind({ ...request, path })).rejects.toMatchObject({
      code: 'REVIEW_CHANGED',
    })
  for (const change of [{ target: undefined }, { path: undefined }, { path: '' }, { path: ['note'] }])
    await expect(proposal.reviewRewind({ ...request, ...change })).rejects.toMatchObject({
      code: 'INVALID_REWIND_REQUEST',
    })
  const signal = AbortSignal.abort(new Error('Cancel file review'))
  await expect(proposal.reviewRewind(request, signal)).rejects.toBe(signal.reason)
  expect(git('rev-parse', f.binding.ref)).toBe(revision)
}, 30000)

it.each(['sha1', 'sha256'])(
  'previews the inverse change without writes, then undoes and restores with two new children (%s)',
  async (format) => {
    const f = await fixture(format)
    const { git, proposal, base, binding, tree } = f
    await expect(proposal.previewRewind({ revision: base })).rejects.toMatchObject({ code: 'NO_CHANGE' })
    const tip = await f.edit(
      base,
      '*** Update File: note',
      '@@',
      '-base',
      '+changed',
      '*** Delete File: gone',
      '*** Add File: 私人 檔.txt',
      '+proposal',
    )
    await f.write('note', 'staged')
    git('add', 'note')
    await f.write('note', 'unstaged')
    await f.write('私人 檔.txt', 'untracked')
    const checkout = async () => ({
      head: git('rev-parse', 'HEAD'),
      branch: git('symbolic-ref', 'HEAD'),
      index: await fs.readFile(path.join(f.root, '.git/index')),
      files: await Promise.all(
        ['note', 'gone', '私人 檔.txt'].map((name) => fs.readFile(path.join(f.root, name))),
      ),
    })
    const before = await checkout()
    const refs = f.refs()
    const objects = f.objects()
    const preview = await proposal.previewRewind({ revision: tip })
    expect(preview).toEqual({
      base,
      revision: tip,
      target: base,
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      files: [
        { path: 'gone', status: 'A' },
        { path: 'note', status: 'M' },
        { path: '私人 檔.txt', status: 'D' },
      ],
    })
    const request = { ...approve(preview), path: 'note' }
    const review = await proposal.reviewRewind(request)
    expect(review).toEqual({
      source: 'proposal',
      revision: tip,
      version: expect.stringMatching(/^[a-f0-9]{64}$/),
      path: 'note',
      diff: expect.stringContaining('-changed\n+base\n'),
    })
    expect(review.diff).not.toMatch(/staged|untracked|gone|proposal/)
    expect(f.refs()).toBe(refs)
    expect(f.objects()).toBe(objects)
    expect(await checkout()).toEqual(before)
    const reopened = await openGitProposal(f.root, binding)
    const undo = await reopened.applyRewind(approve(preview))
    expect(undo).toEqual({
      parent: tip,
      revision: expect.any(String),
      target: base,
      digest: preview.digest,
      files: preview.files,
      operation: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(await proposal.status()).toMatchObject({ revision: undo.revision, operation: undo.operation })
    expect(tree(undo.revision)).toBe(tree(base))
    expect(git('rev-list', '--parents', '-1', undo.revision)).toBe(undo.revision + ' ' + tip)
    expect((await proposal.review({})).files).toEqual([])
    await expect(proposal.reviewRewind(request)).rejects.toMatchObject({ code: 'STALE_PROPOSAL' })
    await expect(proposal.applyRewind(approve(preview))).rejects.toMatchObject({ code: 'STALE_PROPOSAL' })
    await expect(proposal.previewRewind({ revision: undo.revision, target: base })).rejects.toMatchObject({
      code: 'NO_CHANGE',
    })
    const again = await proposal.previewRewind({ revision: undo.revision })
    expect(again.target).toBe(tip)
    const redo = await proposal.applyRewind(approve(again))
    expect(tree(redo.revision)).toBe(tree(tip))
    expect(git('rev-list', '--parents', '-1', redo.revision)).toBe(redo.revision + ' ' + undo.revision)
    expect(f.refs()).toBe(refs.replace(binding.ref + ' ' + tip, binding.ref + ' ' + redo.revision))
    expect(await checkout()).toEqual(before)
  },
  30000,
)

it('requires the pinned tip, target and exact approval, including the proposal identity', async () => {
  const f = await fixture()
  const { proposal, base, git, tree, binding } = f
  const first = await f.edit(base, '*** Add File: first', '+one')
  const middle = git('commit-tree', tree(base), '-p', first, '-m', 'Restore base content')
  const tip = git('commit-tree', tree(f.earlier), '-p', middle, '-m', 'Remove files')
  git('update-ref', binding.ref, tip, first)
  const alternate = await newProposalBinding(f.root)
  git('update-ref', alternate.ref, tip)
  git('update-ref', alternate.ref.replace('/proposals/', '/bases/'), base)
  const other = await openGitProposal(f.root, alternate)
  const request = { revision: tip, target: first }
  const refs = f.refs()
  const objects = f.objects()
  const preview = await proposal.previewRewind(request)
  const confirmation = approve(preview)
  expect(preview.target).toBe(first)
  await expect(proposal.previewRewind({ revision: first })).rejects.toMatchObject({ code: 'STALE_PROPOSAL' })
  await expect(proposal.applyRewind({ ...confirmation, revision: first })).rejects.toMatchObject({
    code: 'STALE_PROPOSAL',
  })
  for (const change of [{ digest: undefined }, { digest: '0'.repeat(64) }, { target: base }]) {
    const attempt = { ...confirmation, ...change }
    const applying = proposal.applyRewind(attempt)
    Object.assign(attempt, confirmation)
    await expect(applying).rejects.toMatchObject({ code: 'REWIND_DIGEST_MISMATCH' })
  }
  await expect(proposal.applyRewind({ revision: tip, digest: preview.digest })).rejects.toMatchObject({
    code: 'INVALID_REWIND_REQUEST',
  })
  await expect(other.reviewRewind({ ...confirmation, path: 'first' })).rejects.toMatchObject({
    code: 'REWIND_DIGEST_MISMATCH',
  })
  await expect(other.applyRewind(confirmation)).rejects.toMatchObject({ code: 'REWIND_DIGEST_MISMATCH' })
  const canceled = AbortSignal.abort(new Error('Canceled rewind'))
  await expect(proposal.previewRewind(request, canceled)).rejects.toBe(canceled.reason)
  await expect(proposal.applyRewind(confirmation, canceled)).rejects.toBe(canceled.reason)
  const controller = new AbortController()
  const pending = proposal.applyRewind(confirmation, controller.signal)
  controller.abort(new Error('Canceled while checking proposal'))
  await expect(pending).rejects.toBe(controller.signal.reason)
  expect(f.refs()).toBe(refs)
  expect(f.objects()).toBe(objects)
  const done = await proposal.applyRewind(confirmation)
  expect(tree(done.revision)).toBe(tree(first))
  expect(git('rev-list', '--parents', '-1', done.revision)).toBe(done.revision + ' ' + tip)
  expect(git('rev-parse', alternate.ref)).toBe(tip)
}, 30000)

it('rejects approval from a different repository even with identical commits and ref names', async () => {
  const first = await fixture()
  const second = await fixture()
  for (const f of [first, second]) {
    const tip = f.git('commit-tree', f.tree(f.earlier), '-p', f.base, '-m', 'Synthetic change')
    f.git('update-ref', first.anchor, f.base)
    f.git('update-ref', first.binding.ref, tip)
  }
  await expect(openGitProposal(second.root, first.binding)).rejects.toMatchObject({
    code: 'PROPOSAL_REPOSITORY_CHANGED',
  })
  const other = await openGitProposal(second.root, { ...second.binding, ref: first.binding.ref })
  const { revision } = await first.proposal.status()
  const preview = await first.proposal.previewRewind({ revision })
  expect((await other.status()).revision).toBe(revision)
  const refs = second.refs()
  await expect(other.reviewRewind({ ...approve(preview), path: 'note' })).rejects.toMatchObject({
    code: 'REWIND_DIGEST_MISMATCH',
  })
  await expect(other.applyRewind(approve(preview))).rejects.toMatchObject({ code: 'REWIND_DIGEST_MISMATCH' })
  expect(second.refs()).toBe(refs)
}, 30000)

it('rejects revspecs, unrelated or pre-base objects, wrong anchors and merged side branches', async () => {
  const f = await fixture()
  const { git, proposal, base, binding, tree } = f
  const revision = await f.edit(base, '*** Add File: note2', '+two')
  const side = git('commit-tree', tree(f.earlier), '-p', base, '-m', 'Other branch')
  git('update-ref', 'refs/heads/other', side)
  const refs = f.refs()
  const objects = f.objects()
  for (const target of ['HEAD', 'refs/heads/other', revision + '^', base.slice(0, 12), 'a'.repeat(64), null])
    await expect(proposal.previewRewind({ revision, target })).rejects.toMatchObject({
      code: 'INVALID_REWIND_REQUEST',
    })
  for (const target of [f.earlier, side, tree(base), '0'.repeat(40)])
    await expect(proposal.previewRewind({ revision, target })).rejects.toMatchObject({
      code: 'REWIND_TARGET_UNAVAILABLE',
    })
  await expect(proposal.previewRewind({ revision, target: revision })).rejects.toMatchObject({
    code: 'NO_CHANGE',
  })
  const wrongBase = await openGitProposal(f.root, { ...binding, base: f.earlier })
  await expect(wrongBase.previewRewind({ revision })).rejects.toMatchObject({ code: 'PROPOSAL_REF_CHANGED' })
  expect(f.refs()).toBe(refs)
  expect(f.objects()).toBe(objects)
  const merge = git('commit-tree', tree(revision), '-p', revision, '-p', side, '-m', 'Unexpected merge')
  git('update-ref', binding.ref, merge, revision)
  await expect(proposal.previewRewind({ revision: merge, target: side })).rejects.toMatchObject({
    code: 'REWIND_TARGET_UNAVAILABLE',
  })
  await expect(proposal.previewRewind({ revision: merge })).rejects.toMatchObject({
    code: 'REWIND_TARGET_UNAVAILABLE',
  })
  await expect(
    proposal.reviewRewind({ revision: merge, target: side, digest: '0'.repeat(64), path: 'note2' }),
  ).rejects.toMatchObject({ code: 'REWIND_TARGET_UNAVAILABLE' })
  expect(git('rev-parse', binding.ref, f.anchor, 'refs/heads/other')).toBe([merge, base, side].join('\n'))
}, 30000)

it('publishes once when two operators confirm the same preview concurrently', async () => {
  const f = await fixture()
  const revision = await f.edit(f.base, '*** Add File: file', '+content')
  const confirmation = approve(await f.proposal.previewRewind({ revision }))
  const other = await openGitProposal(f.root, f.binding)
  const results = await Promise.allSettled([
    f.proposal.applyRewind(confirmation),
    other.applyRewind(confirmation),
  ])
  const successes = results.filter((r) => r.status === 'fulfilled')
  expect(successes).toHaveLength(1)
  expect(results.find((r) => r.status === 'rejected')?.reason).toMatchObject({ code: 'STALE_PROPOSAL' })
  const tip = f.git('rev-list', '--parents', '-1', f.binding.ref)
  expect(tip).toBe(successes[0].value.revision + ' ' + revision)
  expect(f.git('rev-parse', f.anchor)).toBe(f.base)
}, 30000)

it('does not treat grafted parents as proposal ancestors', async () => {
  const f = await fixture()
  const { git, base, binding, proposal } = f
  const side = git('commit-tree', f.tree(base), '-p', base, '-m', 'Other history')
  const revision = git('commit-tree', f.tree(f.earlier), '-p', base, '-m', 'Actual proposal')
  git('update-ref', f.anchor, base)
  git('update-ref', binding.ref, revision)
  await fs.mkdir(path.join(f.root, '.git/info'), { recursive: true })
  await f.write('.git/info/grafts', revision + ' ' + side + '\n')
  await expect(proposal.previewRewind({ revision, target: side })).rejects.toMatchObject({
    code: 'REWIND_TARGET_UNAVAILABLE',
  })
  expect((await proposal.previewRewind({ revision })).target).toBe(base)
}, 30000)

it('refuses an incomplete preview even if other changed paths can be displayed', async () => {
  const f = await fixture()
  const blob = f.git('rev-parse', f.base + ':note')
  const malformed = f.run(['mktree'], '100644 blob ' + blob + '\t"\\377"\n')
  const revision = f.git('commit-tree', malformed, '-p', f.base, '-m', 'Non UTF-8 name')
  f.git('update-ref', f.anchor, f.base)
  f.git('update-ref', f.binding.ref, revision)
  await expect(f.proposal.previewRewind({ revision })).rejects.toMatchObject({
    code: 'REWIND_PREVIEW_INCOMPLETE',
  })
}, 30000)
