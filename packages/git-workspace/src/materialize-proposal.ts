import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdtemp, open, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { ProposalBinding, ProposalCommand } from './index.ts'
import { gitPath, oid, Refusal, regular, treeEntries } from './git-values.ts'

export interface MaterializeGitProposalRequest {
  readonly sourceWorkspace: string
  readonly destinationWorkspace: string
  readonly binding: ProposalBinding
  readonly expectedTip: string
  readonly expectedHead: string
}

export interface MaterializedGitProposal {
  readonly binding: ProposalBinding
  readonly tip: string
  readonly head: string
  readonly headRef: string
  readonly objectFormat: 'sha1' | 'sha256'
}

type Format = MaterializedGitProposal['objectFormat']
type Repository = { id: string; command: ProposalCommand; gitDir: string; common: string }
type Dependencies = {
  repository(workspace: string): Promise<Repository>
  openHead(workspace: string, binding: ProposalBinding): Promise<() => Promise<{ revision: string }>>
  newBinding(repositoryId: string, base: string): ProposalBinding
  validateBinding(value: unknown): ProposalBinding
}

const line = (data: Buffer) => data.toString('utf8').trimEnd()
const within = (root: string, other: string) => {
  const relative = path.relative(root, other)
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
}
const dirty = () =>
  new Refusal('PROPOSAL_SOURCE_DIRTY', 'The source index or checkout differs from its pinned HEAD.')
const unsupported = (message: string) => new Refusal('PROPOSAL_RELOCATION_UNSUPPORTED', message)
const notFresh = () =>
  new Refusal('PROPOSAL_DESTINATION_NOT_FRESH', 'Use a fresh, empty Git repository created with git init.')

async function metadata(file: string) {
  try {
    return await lstat(file)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause
  }
}

async function plainRepository(root: string, discover: Dependencies['repository']) {
  const dotGit = path.join(root, '.git')
  if (!(await metadata(dotGit))?.isDirectory())
    throw unsupported('Use a standalone checkout with its own .git directory.')
  const repo = await discover(root)
  if (path.relative(dotGit, repo.gitDir) || path.relative(dotGit, repo.common))
    throw unsupported('Separate Git directories and linked worktrees are unsupported.')
  return repo
}

async function freshDestination(root: string, command: ProposalCommand) {
  if ((await readdir(root)).some((name) => name !== '.git')) throw notFresh()
  const dotGit = path.join(root, '.git')
  const allowed = new Set(['HEAD', 'config', 'description', 'hooks', 'info', 'objects', 'refs', 'branches'])
  for (const entry of await readdir(dotGit, { withFileTypes: true })) {
    if (!allowed.has(entry.name)) throw notFresh()
    if (['HEAD', 'config', 'description'].includes(entry.name)) {
      if (!entry.isFile()) throw notFresh()
    } else if (!entry.isDirectory()) throw notFresh()
  }
  // Reject alternate stores, existing objects/refs and redirected writable Git directories.
  for (const [dir, allowedChildren] of Object.entries({
    objects: ['info', 'pack'],
    refs: ['heads', 'tags'],
  })) {
    for (const entry of await readdir(path.join(dotGit, dir), { withFileTypes: true })) {
      if (
        !allowedChildren.includes(entry.name) ||
        !entry.isDirectory() ||
        (await readdir(path.join(dotGit, dir, entry.name))).length
      )
        throw notFresh()
    }
  }
  // Git init may install an exclude template. Attributes can change checkout bytes.
  const info = path.join(dotGit, 'info')
  if (
    (await metadata(info)) &&
    (await readdir(info, { withFileTypes: true })).some(
      (entry) => entry.name !== 'exclude' || !entry.isFile(),
    )
  )
    throw notFresh()
  const settings = line(await command(['config', '--local', '--no-includes', '--name-only', '--list']))
  const initKeys = new Set([
    'core.repositoryformatversion',
    'core.filemode',
    'core.bare',
    'core.logallrefupdates',
    'core.ignorecase',
    'core.symlinks',
    'core.precomposeunicode',
    'extensions.objectformat',
  ])
  if (settings.split('\n').some((key) => !initKeys.has(key))) throw notFresh()
  if (line(await command(['for-each-ref', '--count=1', '--format=%(refname)']))) throw notFresh()
  const headRef = line(await command(['symbolic-ref', '--no-recurse', 'HEAD']))
  if (!headRef.startsWith('refs/heads/')) throw notFresh()
  await command(['check-ref-format', headRef])
  return headRef
}

async function objectFormat(command: ProposalCommand): Promise<Format> {
  const format = line(await command(['rev-parse', '--show-object-format']))
  if (format !== 'sha1' && format !== 'sha256') throw unsupported('Use a SHA-1 or SHA-256 Git repository.')
  return format
}

async function checkSourceRefs(directory: string) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await checkSourceRefs(path.join(directory, entry.name))
    else if (!entry.isFile())
      throw unsupported('Linked or special files in the source ref store are unsupported.')
  }
}

async function checkSourceMetadata(root: string, command: ProposalCommand) {
  const dotGit = path.join(root, '.git')
  const state = await readdir(dotGit)
  const unsupportedState =
    /^(?:shallow$|worktrees$|index\.lock$|(?:MERGE|CHERRY_PICK|REVERT|REBASE)_HEAD$|AUTO_MERGE$|rebase-|sequencer$|BISECT_)/
  if (state.some((name) => unsupportedState.test(name)))
    throw unsupported(
      'Shallow repositories, linked worktrees and in-progress Git operations are unsupported.',
    )
  for (const file of [
    'info/grafts',
    'info/sparse-checkout',
    'objects/info/alternates',
    'objects/info/http-alternates',
  ])
    if (await metadata(path.join(dotGit, file)))
      throw unsupported('Sparse checkouts, grafts and alternate object stores are unsupported.')
  const settings = line(await command(['config', '--name-only', '--list']))
  const unsupportedSetting = /^(?:extensions\.partialclone|remote\..*\.promisor|core\.sparsecheckout)$/
  if (settings.split('\n').some((key) => unsupportedSetting.test(key)))
    throw unsupported('Partial repositories and sparse checkouts are unsupported.')
  const refs = path.join(dotGit, 'refs')
  if (!(await metadata(refs))?.isDirectory())
    throw unsupported('Use a source checkout with a physical refs directory.')
  await checkSourceRefs(refs)
}

async function regularTree(command: ProposalCommand, revision: string) {
  const entries = treeEntries(await command(['ls-tree', '-r', '-z', '--full-tree', revision]))
  for (const entry of entries) {
    gitPath(entry.name)
    if (!regular(entry)) throw unsupported('The selected trees must contain only regular Git files.')
  }
  return entries
}

// Compare physical file bytes, including ignored entries and empty directories. Git status can
// hide entries through ignore rules, index flags, stat-cache hits or clean filters.
async function verifyCheckout(
  root: string,
  entries: Awaited<ReturnType<typeof regularTree>>,
  format: Format,
  mismatch: () => Error,
) {
  const files = new Map(entries.map((entry) => [entry.name, entry]))
  const directories = new Set<string>()
  for (const file of files.keys()) {
    let dir = path.posix.dirname(file)
    while (dir !== '.' && !directories.has(dir)) {
      directories.add(dir)
      dir = path.posix.dirname(dir)
    }
  }
  async function visit(prefix: string) {
    for (const item of await readdir(path.join(root, prefix), { withFileTypes: true })) {
      if (!prefix && item.name === '.git') continue
      const name = prefix + item.name
      if (item.isDirectory()) {
        if (!directories.delete(name)) throw mismatch()
        await visit(name + '/')
        continue
      }
      const entry = files.get(name)
      if (!item.isFile() || !entry) throw mismatch()
      const filename = path.join(root, name)
      const info = await lstat(filename)
      if (
        !info.isFile() ||
        (process.platform !== 'win32' && Boolean(info.mode & 0o100) !== (entry.mode === '100755'))
      )
        throw mismatch()
      const hash = createHash(format).update('blob ' + info.size + '\0')
      for await (const chunk of createReadStream(filename)) hash.update(chunk)
      if (hash.digest('hex') !== entry.id) throw mismatch()
      files.delete(name)
    }
  }
  await visit('')
  if (files.size || directories.size) throw mismatch()
}

async function verifyIndex(command: ProposalCommand, head: string, mismatch: () => Error) {
  try {
    await command(['diff-index', '--cached', '--quiet', '--ignore-submodules=none', head, '--'])
  } catch (cause) {
    if ((cause as { exitCode?: number }).exitCode === 1) throw mismatch()
    throw cause
  }
}

async function transferObjects(
  source: ProposalCommand,
  destination: ProposalCommand,
  root: string,
  revisions: string[],
) {
  const scratch = await mkdtemp(path.join(root, '.git', 'ih-objects-'))
  const filename = path.join(scratch, 'transfer.pack')
  try {
    const outputFile = await open(filename, 'wx')
    try {
      await source(['pack-objects', '--stdout', '--revs', '--no-sparse', '--quiet'], {
        input: revisions.join('\n') + '\n',
        outputFile,
      })
    } finally {
      await outputFile.close()
    }
    const inputFile = await open(filename, 'r')
    try {
      await destination(['index-pack', '--stdin', '--strict'], { inputFile })
    } finally {
      await inputFile.close()
    }
  } finally {
    await unlink(filename).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code !== 'ENOENT') throw cause
    })
    await rmdir(scratch)
  }
}

export async function materialize(
  request: MaterializeGitProposalRequest,
  deps: Dependencies,
): Promise<MaterializedGitProposal> {
  const { expectedHead: head, expectedTip: tip } = request
  const original = deps.validateBinding(request.binding)
  if (!oid(head) || !oid(tip))
    throw new Refusal(
      'INVALID_GIT_ARGUMENTS',
      'Supply full object IDs for the expected HEAD and proposal tip.',
    )
  const sourceRoot = await realpath(request.sourceWorkspace)
  const destinationRoot = await realpath(request.destinationWorkspace)
  if (within(sourceRoot, destinationRoot) || within(destinationRoot, sourceRoot))
    throw unsupported('Source and destination must be separate, non-nested repository roots.')

  const { command: source } = await plainRepository(sourceRoot, deps.repository)
  const { command: destination, id: destinationId } = await plainRepository(destinationRoot, deps.repository)
  const headRef = await freshDestination(destinationRoot, destination)
  const format = await objectFormat(source)
  if ((await objectFormat(destination)) !== format)
    throw unsupported('Source and destination Git object formats must match.')
  await checkSourceMetadata(sourceRoot, source)
  const proposalHead = await deps.openHead(sourceRoot, original)
  const checkPins = async () => {
    if (
      line(await source(['rev-parse', '--verify', 'HEAD^{commit}'])) !== head ||
      (await proposalHead()).revision !== tip
    )
      throw new Refusal(
        'PROPOSAL_RELOCATION_STALE',
        'The source HEAD or proposal tip differs from the requested commits.',
      )
  }
  await checkPins()
  await verifyIndex(source, head, dirty)
  const checkout = await regularTree(source, head)
  for (const revision of new Set([original.base, tip].filter((id) => id !== head)))
    await regularTree(source, revision)
  await verifyCheckout(sourceRoot, checkout, format, dirty)

  await transferObjects(source, destination, destinationRoot, [...new Set([head, tip, original.base])])
  await destination(['read-tree', '--no-sparse-checkout', head])
  await destination(['checkout-index', '--all'])
  const checkoutMismatch = () =>
    unsupported('The destination checkout cannot faithfully represent the pinned HEAD.')
  await verifyIndex(destination, head, checkoutMismatch)
  await verifyCheckout(destinationRoot, checkout, format, checkoutMismatch)
  await checkPins()
  await verifyIndex(source, head, dirty)
  await verifyCheckout(sourceRoot, checkout, format, dirty)

  // HEAD already names this unborn branch. Make it and both proposal refs reachable together.
  const binding = deps.newBinding(destinationId, original.base)
  const anchor = binding.ref.replace('refs/ih-neo/proposals/', 'refs/ih-neo/bases/')
  await destination(['update-ref', '--no-deref', '--stdin'], {
    input: [
      'start',
      'create ' + headRef + ' ' + head,
      'create ' + anchor + ' ' + binding.base,
      'create ' + binding.ref + ' ' + tip,
      'prepare',
      'commit',
      '',
    ].join('\n'),
  })
  const importedHead = await deps.openHead(destinationRoot, binding)
  if (
    line(await destination(['rev-parse', '--verify', 'HEAD^{commit}'])) !== head ||
    (await importedHead()).revision !== tip
  )
    throw new Refusal(
      'PROPOSAL_RELOCATION_UNCONFIRMED',
      'The imported HEAD or proposal tip could not be verified.',
    )
  return { binding, tip, head, headRef, objectFormat: format }
}
