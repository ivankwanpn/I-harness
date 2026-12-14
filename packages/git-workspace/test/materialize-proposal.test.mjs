import { expect, it, onTestFinished } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { materializeGitProposal, newProposalBinding, openGitProposal } from '@ih-neo/git-workspace'

const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
}

const gitBytes = (cwd, ...args) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@localhost',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.autocrlf=false',
      ...args,
    ],
    { cwd, env: gitEnv, windowsHide: true },
  )
const git = (root, ...args) =>
  gitBytes(root, ...args)
    .toString('utf8')
    .trimEnd()
const refs = (root) => git(root, 'for-each-ref', '--format=%(refname) %(objectname)')
const patch = '*** Begin Patch\n*** Update File: note\n@@\n-base\n+proposal\n*** End Patch'

async function fixture(format = 'sha1', destinationFormat = format) {
  const scratch = await fs.mkdtempDisposable(path.join(tmpdir(), 'neo-relocate-'))
  onTestFinished(() => scratch.remove())
  const parent = scratch.path
  const sourceWorkspace = path.join(parent, 'source')
  const destinationWorkspace = path.join(parent, 'destination')
  await fs.mkdir(sourceWorkspace)
  await fs.mkdir(destinationWorkspace)
  git(sourceWorkspace, 'init', '-q', '--initial-branch=original', '--object-format=' + format)
  git(
    destinationWorkspace,
    'init',
    '-q',
    '--template=',
    '--initial-branch=receiving',
    '--object-format=' + destinationFormat,
  )
  await fs.writeFile(path.join(sourceWorkspace, 'note'), 'base\n')
  await fs.writeFile(path.join(sourceWorkspace, '.gitignore'), 'ignored\n')
  await fs.writeFile(path.join(sourceWorkspace, 'binary'), Buffer.from([0, 255, 13, 10]))
  git(sourceWorkspace, 'add', '.')
  git(sourceWorkspace, 'commit', '-qm', 'base')
  const binding = await newProposalBinding(sourceWorkspace)
  const proposal = await openGitProposal(sourceWorkspace, binding)
  return {
    parent,
    proposal,
    request: {
      sourceWorkspace,
      destinationWorkspace,
      binding,
      expectedHead: binding.base,
      expectedTip: binding.base,
    },
  }
}

it.each(['sha1', 'sha256'])(
  'imports exact, independent pinned objects and fresh proposal authority (%s)',
  async (format) => {
    const { request, proposal } = await fixture(format)
    const { sourceWorkspace: source, destinationWorkspace: destination, binding: original } = request
    const context = {
      sessionId: 'isolated-test',
      inputId: 'input',
      start: 1,
      request: 1,
      callId: 'patch',
      signal: new AbortController().signal,
    }
    const patchTool = proposal.tools(true).find((tool) => tool.definition.name === 'apply_patch')
    const patchRequest = { input: patch, revision: original.base }
    const published = await patchTool.execute(patchRequest, context)
    expect(published.errorCode, published.content).toBeUndefined()
    const { revision: tip } = JSON.parse(published.content)
    await fs.mkdir(path.join(source, 'other-dir'))
    await fs.writeFile(path.join(source, 'other-dir', '普通.txt'), 'ordinary HEAD\n')
    git(source, 'add', '.')
    git(source, 'commit', '-qm', 'advance ordinary HEAD')
    const head = git(source, 'rev-parse', 'HEAD')

    git(source, 'commit', '--allow-empty', '-qm', 'unrelated commit')
    const unrelated = git(source, 'rev-parse', 'HEAD')
    git(source, 'tag', 'private-fixture-ref', unrelated)
    git(source, 'reset', '--hard', head)
    const otherBinding = await newProposalBinding(source)
    const otherProposal = await openGitProposal(source, otherBinding)
    const foreign = await otherProposal
      .tools(true)
      .find((tool) => tool.definition.name === 'apply_patch')
      .execute(
        { input: '*** Begin Patch\n*** Add File: foreign\n+foreign\n*** End Patch', revision: head },
        context,
      )
    expect(foreign.errorCode, foreign.content).toBeUndefined()

    const beforeRefs = refs(source)
    const beforeHead = await fs.readFile(path.join(source, '.git', 'HEAD'))
    const beforeIndex = await fs.readFile(path.join(source, '.git', 'index'))
    const beforeCommit = gitBytes(source, 'cat-file', 'commit', tip)
    const beforeTree = gitBytes(source, 'ls-tree', '-r', '-z', tip)
    const beforeBlob = gitBytes(source, 'cat-file', 'blob', tip + ':note')
    const result = await materializeGitProposal({ ...request, expectedTip: tip, expectedHead: head })
    expect(result).toMatchObject({ tip, head, headRef: 'refs/heads/receiving', objectFormat: format })
    expect(result.binding.base).toBe(original.base)
    expect(result.binding.ref).not.toBe(original.ref)
    expect(result.binding.repositoryId).toBe((await newProposalBinding(destination)).repositoryId)
    expect(result.binding.repositoryId).not.toBe(original.repositoryId)
    await expect(openGitProposal(destination, original)).rejects.toMatchObject({
      code: 'PROPOSAL_REPOSITORY_CHANGED',
    })
    expect(refs(source)).toBe(beforeRefs)
    expect(await fs.readFile(path.join(source, '.git', 'HEAD'))).toEqual(beforeHead)
    expect(await fs.readFile(path.join(source, '.git', 'index'))).toEqual(beforeIndex)
    expect(await fs.readFile(path.join(source, 'note'), 'utf8')).toBe('base\n')
    expect(await fs.readFile(path.join(source, 'other-dir', '普通.txt'), 'utf8')).toBe('ordinary HEAD\n')
    expect(await proposal.observePatch(patchRequest, context)).toMatchObject({ revision: tip })

    // Operate with the original path unavailable, including Git's connectivity and Neo reads.
    await fs.rename(source, path.join(path.dirname(source), 'offline'))
    expect(git(destination, 'rev-parse', 'HEAD')).toBe(head)
    expect(git(destination, 'status', '--porcelain=v1')).toBe('')
    git(destination, 'fsck', '--full')
    expect(refs(destination).split('\n')).toEqual([
      'refs/heads/receiving ' + head,
      result.binding.ref.replace('/proposals/', '/bases/') + ' ' + original.base,
      result.binding.ref + ' ' + tip,
    ])
    await expect(
      fs.lstat(path.join(destination, '.git', 'objects', 'info', 'alternates')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(
      git(destination, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)').split('\n'),
    ).not.toContain(unrelated)
    expect(gitBytes(destination, 'cat-file', 'commit', tip)).toEqual(beforeCommit)
    expect(gitBytes(destination, 'ls-tree', '-r', '-z', tip)).toEqual(beforeTree)
    expect(gitBytes(destination, 'cat-file', 'blob', tip + ':note')).toEqual(beforeBlob)
    expect(await fs.readFile(path.join(destination, 'binary'))).toEqual(Buffer.from([0, 255, 13, 10]))
    const imported = await openGitProposal(destination, result.binding)
    expect((await imported.status()).revision).toBe(tip)
    expect(await imported.observePatch(patchRequest, context)).toBeUndefined()
    const followup = await imported
      .tools(true)
      .find((tool) => tool.definition.name === 'apply_patch')
      .execute(
        {
          revision: tip,
          input: '*** Begin Patch\n*** Add File: followup\n+new\n*** End Patch',
        },
        context,
      )
    expect(followup.errorCode, followup.content).toBeUndefined()
    expect(git(destination, 'rev-parse', 'HEAD')).toBe(head)
  },
  60_000,
)

it('accepts an untouched proposal and materializes a detached source HEAD on the destination branch', async () => {
  const { request } = await fixture()
  git(request.sourceWorkspace, 'checkout', '--detach', '-q')
  const result = await materializeGitProposal(request)
  expect(result.tip).toBe(result.binding.base)
  expect(git(request.destinationWorkspace, 'symbolic-ref', 'HEAD')).toBe('refs/heads/receiving')
  expect(git(request.destinationWorkspace, 'status', '--porcelain=v1')).toBe('')
}, 30_000)

it.each(['staged', 'assume-unchanged', 'untracked', 'ignored', 'empty directory'])(
  'rejects a source with %s data before importing objects',
  async (kind) => {
    const { request } = await fixture()
    const root = request.sourceWorkspace
    if (kind === 'empty directory') {
      await fs.mkdir(path.join(root, 'untracked-directory'))
    } else {
      if (kind === 'assume-unchanged') git(root, 'update-index', '--assume-unchanged', 'note')
      const file = kind === 'staged' || kind === 'assume-unchanged' ? 'note' : kind
      await fs.writeFile(path.join(root, file), 'local data\n')
      if (kind === 'staged') git(root, 'add', 'note')
    }
    await expect(materializeGitProposal(request)).rejects.toMatchObject({ code: 'PROPOSAL_SOURCE_DIRTY' })
    expect(await fs.readdir(request.destinationWorkspace)).toEqual(['.git'])
    expect(refs(request.destinationWorkspace)).toBe('')
    expect(git(request.destinationWorkspace, 'cat-file', '--batch-all-objects', '--batch-check')).toBe('')
  },
  30_000,
)

it('rejects stale pins, foreign bindings, a format mismatch and a nonempty destination', async () => {
  const { request } = await fixture()
  const { request: sha256 } = await fixture('sha256')
  const { destinationWorkspace: dest } = request
  for (const pin of ['expectedHead', 'expectedTip']) {
    await expect(materializeGitProposal({ ...request, [pin]: '2'.repeat(40) })).rejects.toMatchObject({
      code: 'PROPOSAL_RELOCATION_STALE',
    })
  }
  await expect(materializeGitProposal({ ...request, binding: sha256.binding })).rejects.toMatchObject({
    code: 'PROPOSAL_REPOSITORY_CHANGED',
  })
  await expect(
    materializeGitProposal({ ...request, destinationWorkspace: sha256.destinationWorkspace }),
  ).rejects.toMatchObject({ code: 'PROPOSAL_RELOCATION_UNSUPPORTED' })
  const alternate = path.join(dest, '.git', 'objects', 'info', 'alternates')
  await fs.writeFile(alternate, path.join(request.sourceWorkspace, '.git', 'objects') + '\n')
  await expect(materializeGitProposal(request)).rejects.toMatchObject({
    code: 'PROPOSAL_DESTINATION_NOT_FRESH',
  })
  await fs.unlink(alternate)
  await fs.writeFile(path.join(dest, 'keep'), 'existing file')
  await expect(materializeGitProposal(request)).rejects.toMatchObject({
    code: 'PROPOSAL_DESTINATION_NOT_FRESH',
  })
  expect(await fs.readFile(path.join(dest, 'keep'), 'utf8')).toBe('existing file')
  expect(refs(dest)).toBe('')
}, 30_000)

it('rejects a linked checkout, a shared ref directory and special Git modes before publication', async () => {
  const { parent, request } = await fixture()
  const linked = path.join(parent, 'linked')
  const source = request.sourceWorkspace
  git(source, 'worktree', 'add', '-q', '--detach', linked)
  await expect(
    materializeGitProposal({
      ...request,
      sourceWorkspace: linked,
      binding: await newProposalBinding(linked),
    }),
  ).rejects.toMatchObject({ code: 'PROPOSAL_RELOCATION_UNSUPPORTED' })
  git(source, 'worktree', 'remove', linked)
  const sharedRefs = path.join(source, '.git', 'refs', 'shared')
  await fs.symlink(
    path.join(request.destinationWorkspace, '.git', 'refs', 'heads'),
    sharedRefs,
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  await expect(materializeGitProposal(request)).rejects.toMatchObject({
    code: 'PROPOSAL_RELOCATION_UNSUPPORTED',
  })
  await fs.unlink(sharedRefs)
  const blob = git(source, 'rev-parse', 'HEAD:note')
  git(source, 'update-index', '--add', '--cacheinfo', '120000,' + blob + ',special')
  git(source, 'commit', '-qm', 'special Git mode')
  const head = git(source, 'rev-parse', 'HEAD')
  await expect(materializeGitProposal({ ...request, expectedHead: head })).rejects.toMatchObject({
    code: 'PROPOSAL_RELOCATION_UNSUPPORTED',
  })
  expect(refs(request.destinationWorkspace)).toBe('')
}, 30_000)

it('leaves refs unpublished when destination checkout changes bytes', async () => {
  const { request } = await fixture()
  const source = request.sourceWorkspace
  await fs.writeFile(path.join(source, '.gitattributes'), 'note text eol=crlf\n')
  git(source, 'add', '.gitattributes')
  git(source, 'commit', '-qm', 'declare checkout conversion')
  const head = git(source, 'rev-parse', 'HEAD')
  await expect(materializeGitProposal({ ...request, expectedHead: head })).rejects.toMatchObject({
    code: 'PROPOSAL_RELOCATION_UNSUPPORTED',
  })
  expect(refs(request.destinationWorkspace)).toBe('')
  expect(await fs.readFile(path.join(source, 'note'), 'utf8')).toBe('base\n')
}, 30_000)
