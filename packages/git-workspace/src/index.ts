import { spawn } from 'node:child_process'
import { gitSubcommand, windowsDiscoveryRoot, withWindowsGitPaths } from './windows-git-paths.ts'
import { prepareTree } from './worktree.ts'
import { createHash, randomUUID } from 'node:crypto'
import { access, realpath, stat, type FileHandle } from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import type { SessionTool, ToolContext, ToolOutput } from '@ih-neo/contracts'
import { readPreviewBytes } from '@ih-neo/workspace-tools'
import {
  MAX_FILE,
  oid,
  Refusal,
  invalid,
  stale,
  gitPath,
  treeEntries,
  regular,
  keys,
  textBytes,
  result,
  type Args,
  type TreeEntry,
} from './git-values.ts'
import { withProposalIndex, atomicPatches } from './patch/transaction.ts'
import { publishProposal } from './patch/publish.ts'
import { atomicTextEdits } from './patch/symbol-changes.ts'
import { proposalRewinds } from './rewind.ts'
import { reviewStatistics, type ReviewStatistics } from './review-statistics.ts'
import { proposalTurnReview } from './review-turn.ts'
import { readBlobBatch, type BlobSink, type SizedBlob } from './blob-batch.ts'
import { prepareDelivery, observeDelivery, type DeliveryFile, type DeliverySelection } from './delivery.ts'
import {
  materialize,
  type MaterializedGitProposal,
  type MaterializeGitProposalRequest,
} from './materialize-proposal.ts'
export type { MaterializedGitProposal, MaterializeGitProposalRequest } from './materialize-proposal.ts'
export { operationId as proposalOperationId } from './patch/publish.ts'
export type { BlobSink, SizedBlob } from './blob-batch.ts'
export type { ReviewFileStatistics, ReviewStatistics } from './review-statistics.ts'
export type {
  ProposalTurnStep,
  ProposalTurnReviewRequest,
  ProposalTurnReviewSummary,
  ProposalTurnReviewDetail,
} from './review-turn.ts'
export type { DeliveryFile, DeliverySelection } from './delivery.ts'
export type {
  ProposalRewindConfirmation,
  ProposalRewindPreview,
  ProposalRewindReceipt,
  ProposalRewindRequest,
  ProposalRewindReview,
  ProposalRewindReviewRequest,
} from './rewind.ts'
export type { SourceEditEvidence, SourceTextChange } from './patch/source-edits.ts'
export type {
  ProposalTextEditPreview,
  ProposalTextEditReceipt,
  ProposalTextEditRequest,
} from './patch/symbol-changes.ts'

const MAX_OUTPUT = 4 * 1024 * 1024

export interface ProposalBinding {
  readonly kind: 'git-proposal-v1'
  readonly base: string
  readonly ref: string
  readonly repositoryId: string
}
export function proposalBinding(value: unknown): ProposalBinding {
  if (
    !value ||
    typeof value !== 'object' ||
    !('kind' in value) ||
    value.kind !== 'git-proposal-v1' ||
    !('base' in value) ||
    !oid(value.base) ||
    !('repositoryId' in value) ||
    typeof value.repositoryId !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.repositoryId) ||
    !('ref' in value) ||
    typeof value.ref !== 'string' ||
    !/^refs\/ih-neo\/proposals\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.ref)
  ) {
    throw new Refusal('INVALID_PROPOSAL', 'Invalid proposal binding in this session.')
  }
  return Object.freeze({
    kind: 'git-proposal-v1',
    base: value.base,
    ref: value.ref,
    repositoryId: value.repositoryId,
  })
}

function childEnvironment(index?: string) {
  // Git needs the local operating environment, never the model's credentials or a caller-supplied index.
  const env: NodeJS.ProcessEnv = {}
  for (const key of [
    'PATH',
    'SystemRoot',
    'WINDIR',
    'SystemDrive',
    'HOME',
    'USERPROFILE',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  return {
    ...env,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_AUTHOR_NAME: 'I-Harness',
    GIT_AUTHOR_EMAIL: 'ih-neo@localhost',
    GIT_COMMITTER_NAME: 'I-Harness',
    GIT_COMMITTER_EMAIL: 'ih-neo@localhost',
    ...(index && { GIT_INDEX_FILE: index }),
  }
}
interface GitOptions {
  ignoreGrafts?: boolean
  readCheckoutSettings?: boolean
  input?: string | Buffer
  inputFile?: FileHandle
  outputFile?: FileHandle
  index?: string
  signal?: AbortSignal
  maximum?: number
  consume?: (chunk: Buffer) => void
  finishIssued?: boolean
}
let cachedGit: string | undefined
function outside(cwd: string, filename: string) {
  const relative = path.relative(cwd, filename)
  return path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)
}
async function executable(cwd: string) {
  if (cachedGit && outside(cwd, cachedGit)) return cachedGit
  const win = process.platform === 'win32'
  const dirs = win
    ? [path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'cmd')]
    : ['/usr/bin', '/bin']
  for (const dir of new Set([...dirs, ...(process.env.PATH ?? '').split(path.delimiter)])) {
    if (!path.isAbsolute(dir)) continue
    try {
      const filename = await realpath(path.join(dir, win ? 'git.exe' : 'git'))
      if (!outside(cwd, filename) || !(await stat(filename)).isFile()) continue
      await access(filename, constants.X_OK)
      cachedGit = filename
      return filename
    } catch {
      /* Try the next absolute installation path. */
    }
  }
  throw new Refusal('GIT_UNAVAILABLE', 'Install Git or select its installation directory on PATH.')
}
async function git(
  cwd: string,
  args: string[],
  options: GitOptions = {},
  knownCommon?: string,
): Promise<Buffer> {
  return withWindowsGitPaths(
    cwd,
    args,
    (launch, argv, common, ceiling) => runGit(cwd, launch, argv, options, common, ceiling),
    knownCommon,
    options.signal,
    !!options.index,
  )
}
async function runGit(
  workspace: string,
  cwd: string,
  args: string[],
  options: GitOptions,
  common?: string,
  ceiling?: string,
): Promise<Buffer> {
  options.signal?.throwIfAborted()
  const program = await executable(workspace)
  options.signal?.throwIfAborted()
  const env: NodeJS.ProcessEnv = childEnvironment(options.index)
  // GIT_NO_REPLACE_OBJECTS alone still honors legacy info/grafts parent substitutions.
  if (options.ignoreGrafts) env.GIT_GRAFT_FILE = '/dev/null'
  if (common) env.GIT_COMMON_DIR = common
  if (ceiling) env.GIT_CEILING_DIRECTORIES = ceiling
  const command = gitSubcommand(args)[0]
  if (options.readCheckoutSettings) {
    const argv = args.filter((a) => !a.startsWith('--git-dir=') && !a.startsWith('--work-tree='))
    if (
      !(
        argv[0] === 'check-attr' ||
        (argv.length === 3 &&
          argv[0] === 'config' &&
          argv[1] === '--get' &&
          ['core.autocrlf', 'core.eol'].includes(argv[2]!))
      )
    )
      throw Error('Checkout configuration is readable only by the fixed metadata queries')
    delete env.GIT_CONFIG_GLOBAL
    delete env.GIT_CONFIG_NOSYSTEM
    if (process.env.XDG_CONFIG_HOME) env.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      program,
      [
        '--no-pager',
        '-c',
        'core.longpaths=true',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.splitIndex=false',
        '-c',
        'core.protectNTFS=true',
        '-c',
        'core.protectHFS=true',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'protocol.allow=never',
        '-c',
        'gc.auto=0',
        ...args,
      ],
      {
        cwd,
        env,
        windowsHide: true,
        stdio: [options.inputFile?.fd ?? 'pipe', options.outputFile?.fd ?? 'pipe', 'pipe'],
      },
    )
    let size = 0,
      primary: unknown
    const output: Buffer[] = [],
      errors: Buffer[] = []
    let errorBytes = 0
    const abort = () => {
      primary ??= options.signal?.reason
      child.kill()
    }
    if (!options.finishIssued) options.signal?.addEventListener('abort', abort, { once: true })
    child.stdout?.on('data', (data: Buffer) => {
      if (options.consume) {
        if (primary) return
        try {
          options.consume(data)
        } catch (cause) {
          primary = cause
          child.kill()
        }
        return
      }
      size += data.length
      if (size <= (options.maximum ?? MAX_OUTPUT)) output.push(data)
      else if (!primary) {
        primary = new Refusal('GIT_OUTPUT_TOO_LARGE', 'The Git result exceeds the current output budget.')
        child.kill()
      }
    })
    child.stderr!.on('data', (data: Buffer) => {
      if (errorBytes < 8192) {
        const b = data.subarray(0, 8192 - errorBytes)
        errors.push(b)
        errorBytes += b.length
      }
    })
    child.on('error', (error) => {
      primary ??= error
    })
    child.stdin?.on('error', (error) => {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') primary ??= error
    })
    child.on('close', (code) => {
      options.signal?.removeEventListener('abort', abort)
      if (primary) reject(primary)
      else if (code !== 0)
        reject(
          Object.assign(
            new Error('Git ' + (command ?? 'command') + ' failed', {
              cause: Buffer.concat(errors).toString('utf8'),
            }),
            { code: 'GIT_OPERATION_FAILED', exitCode: code },
          ),
        )
      else resolve(Buffer.concat(output))
    })
    child.stdin?.end(options.input)
    if (!options.finishIssued && options.signal?.aborted) abort()
  })
}
const line = (b: Buffer) => b.toString('utf8').trimEnd()

/** Git emits NUL-delimited names. A directory may exceed the normal buffered command budget. */
function nulRecords(visit: (record: Buffer) => void) {
  let partial = Buffer.alloc(0)
  function consume(data: Buffer) {
    const bytes = partial.length ? Buffer.concat([partial, data]) : data
    let offset = 0,
      end: number
    while ((end = bytes.indexOf(0, offset)) >= 0) {
      visit(bytes.subarray(offset, end))
      offset = end + 1
    }
    partial = Buffer.from(bytes.subarray(offset))
  }
  function finish() {
    if (partial.length) throw Error('Incomplete Git file listing')
  }
  return { consume, finish }
}

type TrackedBlob = SizedBlob & { mode: '100644' | '100755' }
function fileRecords(withMode: boolean, sizes?: Map<string, TrackedBlob>, unsupported?: Set<string>) {
  const files = new Set<string>()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let skippedNames = 0
  const records = nulRecords((record) => {
    const tab = withMode ? record.indexOf(9) : -1
    let sized: TrackedBlob | undefined
    if (withMode) {
      if (tab < 0) throw Error('Incomplete Git file record')
      const header = record.toString('ascii', 0, tab)
      if (!/^(?:100644|100755) blob /.test(header)) {
        if (unsupported) {
          try {
            unsupported.add(gitPath(decoder.decode(record.subarray(tab + 1))))
          } catch {
            skippedNames++
          }
        }
        return
      }
      const fields = header.split(/ +/)
      if (!oid(fields[2])) throw Error('Invalid Git blob identity')
      if (sizes) {
        const size = Number(fields[3])
        if (!Number.isSafeInteger(size) || size < 0) throw Error('Invalid Git blob size')
        sized = { id: fields[2], size, mode: fields[0] as TrackedBlob['mode'] }
      }
    }
    try {
      const name = decoder.decode(record.subarray(tab + 1))
      const file = withMode ? gitPath(name) : name
      files.add(file)
      if (sized) sizes!.set(file, sized)
    } catch {
      skippedNames++
    }
  })
  return {
    consume: records.consume,
    finish() {
      records.finish()
      return { files, skippedNames }
    },
  }
}

/** Git supplies ignore/tracking rules. The workspace adapter still checks the actual filesystem. */
export async function trackedAndUnignoredFiles(workspace: string, signal: AbortSignal) {
  const root = await windowsDiscoveryRoot(workspace)
  const prefix = path.relative(root, workspace).split(path.sep).join('/')
  const records = fileRecords(false)
  try {
    await git(
      root,
      [
        '--no-optional-locks',
        'ls-files',
        '-z',
        '--cached',
        '--others',
        '--exclude-standard',
        '--',
        ...(prefix ? [prefix + '/'] : []),
      ],
      { signal, consume: records.consume },
    )
  } catch (cause) {
    signal.throwIfAborted()
    if (cause instanceof Refusal && ['GIT_UNAVAILABLE', 'GIT_REPOSITORY_REQUIRED'].includes(cause.code))
      return undefined
    if (
      cause instanceof Error &&
      typeof cause.cause === 'string' &&
      /not a git repository|must be run in a work tree/i.test(cause.cause)
    )
      return undefined
    throw cause
  }
  const listing = records.finish()
  if (!prefix) return listing
  const files = new Set<string>()
  for (const name of listing.files)
    if (name.startsWith(prefix + '/')) files.add(name.slice(prefix.length + 1))
  return { files, skippedNames: listing.skippedNames }
}
async function repository(workspace: string) {
  const cwd = await realpath(workspace)
  let actual: string
  let gitDir: string
  let common: string
  try {
    const root = await windowsDiscoveryRoot(cwd)
    // Observe all three roots from the same Git process, including linked worktrees.
    const resolved = await git(root, [
      'rev-parse',
      '--show-toplevel',
      '--absolute-git-dir',
      '--path-format=absolute',
      '--git-common-dir',
    ])
    const paths = resolved.toString('utf8').replace(/\n$/, '').split('\n')
    if (paths.length === 3 && paths.every((p) => p && path.isAbsolute(p))) {
      ;[actual, gitDir, common] = await Promise.all([
        realpath(paths[0]!),
        realpath(paths[1]!),
        realpath(paths[2]!),
      ])
    } else {
      // A POSIX directory can contain a newline. It cannot be parsed as a line list.
      const single = async (...flags: string[]) =>
        realpath((await git(root, ['rev-parse', ...flags])).toString('utf8').replace(/\n$/, ''))
      actual = await single('--show-toplevel')
      gitDir = await single('--absolute-git-dir')
      common = await single('--path-format=absolute', '--git-common-dir')
    }
  } catch (cause) {
    if (
      cause instanceof Error &&
      typeof cause.cause === 'string' &&
      /not a git repository|must be run in a work tree/i.test(cause.cause)
    )
      throw new Refusal(
        'GIT_REPOSITORY_REQUIRED',
        'Select a local Git working directory.',
      )
    throw cause
  }
  if (path.relative(cwd, actual) !== '')
    throw new Refusal('GIT_ROOT_REQUIRED', 'Select the repository root as the working directory.')
  const dirs = [cwd, gitDir, common]
  const identity = async () => {
    const parts = await Promise.all(
      dirs.map(async (p) => {
        const s = await stat(p, { bigint: true })
        return [await realpath(p), String(s.dev), String(s.ino)]
      }),
    )
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  }
  const id = await identity()
  return {
    id,
    gitDir,
    common,
    async command(args: string[], options?: GitOptions) {
      if ((await identity()) !== id)
        throw new Refusal(
          'PROPOSAL_REPOSITORY_CHANGED',
          'The repository or its selected working directory changed.',
        )
      return git(cwd, ['--git-dir=' + gitDir, '--work-tree=' + cwd, ...args], options, common)
    },
  }
}
type Repository = Awaited<ReturnType<typeof repository>>
export type ProposalCommand = Repository['command']

// Match checkout normalization for live reviews, without inheriting arbitrary
// system/user Git commands, filters or diff drivers in the read process.
async function checkoutConversion(repo: Repository, signal: AbortSignal): Promise<string[]> {
  try {
    const value = line(
      await repo.command(['config', '--get', 'core.autocrlf'], {
        readCheckoutSettings: true,
        maximum: 64,
        signal,
      }),
    ).toLowerCase()
    // The repository's config remains in effect, including explicit opt-outs.
    if (value === 'input') return ['-c', 'core.autocrlf=input']
    if (['true', 'on', 'yes', '1'].includes(value)) return ['-c', 'core.autocrlf=true']
  } catch (error) {
    if (!(error instanceof Error && 'exitCode' in error && error.exitCode === 1)) throw error
  }
  return []
}

/** Preview a detached working directory. Roots are chosen by the host, never by the model. */
export function prepareGitWorktree(workspace: string, root: string, signal: AbortSignal) {
  return prepareTree(workspace, root, signal, { open: repository, conversion: checkoutConversion })
}

/** Queries shared by the workspace review panel and the optional model tool. */
export async function readGitChanges(
  workspace: string,
  assertWorkspace: () => Promise<void>,
  args: Args,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const view = args.view
  if (view !== 'status' && view !== 'unstaged' && view !== 'staged') return invalid()
  const target = args.path === undefined ? [] : [gitPath(args.path)]
  await assertWorkspace()
  const repo = await repository(workspace)
  const options =
    view === 'status'
      ? ['status', '--porcelain=v1', '--branch', '--untracked-files=normal']
      : [
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--no-color',
          '--no-renames',
          ...(view === 'staged' ? ['--cached'] : []),
        ]
  const conversion = view === 'staged' ? [] : await checkoutConversion(repo, signal)
  const output = await repo.command(
    ['-c', 'core.quotePath=false', ...conversion, ...options, '--ignore-submodules=all', '--', ...target],
    { signal, maximum: 64 * 1024 },
  )
  await assertWorkspace()
  return { view, text: output.toString('utf8') }
}

// The desktop can navigate a status result. Git's printable format quotes
// paths and joins rename pairs, so it is never used to recover a filename.
// Read raw NUL-delimited records once for both the labels and the locators.
export async function readDirectoryStatus(
  workspace: string,
  assertWorkspace: () => Promise<void>,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  await assertWorkspace()
  const repo = await repository(workspace)
  const conversion = await checkoutConversion(repo, signal)
  const raw = await repo.command([
    ...conversion, 'status', '--porcelain=v1', '--branch', '-z', '--untracked-files=all',
    '--ignore-submodules=all', '--',
  ], { signal, maximum: 2 * 1024 * 1024 })
  await assertWorkspace()
  signal.throwIfAborted()
  const records = raw.toString('utf8').split('\0')
  if (records.pop() !== '' || !records[0]?.startsWith('## ')) throw invalid()
  const lines = [records[0]]
  const entries: { display: string; path?: string }[] = []
  const print = (name: string) => /[\x00-\x1f\x7f"\\]/.test(name) ? JSON.stringify(name) : name
  for (let i = 1; i < records.length; i++) {
    const record = records[i]!
    if (record[2] !== ' ' || record.length < 4) throw invalid()
    const xy = record.slice(0, 2)
    const name = record.slice(3)
    const previous = /[RC]/.test(xy) ? records[++i] : undefined
    if (/[RC]/.test(xy) && !previous) throw invalid()
    const display = xy + ' ' + (previous ? print(previous) + ' -> ' : '') + print(name)
    let target: string | undefined
    try {
      // Unsupported byte sequences and ambiguous path spellings stay visible
      // but cannot become a file navigation or a literal Git diff operand.
      if (!name.includes('\ufffd')) target = gitPath(name)
    } catch (error) {
      if (!(error instanceof Refusal)) throw error
    }
    lines.push(display)
    entries.push({ display, ...(target && { path: target }) })
    if (entries.length > 20000) throw new Refusal('GIT_OUTPUT_TOO_LARGE', 'Too many paths to display.')
  }
  return { view: 'status' as const, text: lines.join('\n') + '\n', entries }
}

/** Read the selected directory on demand. No repository is opened when the tool is registered. */
export function gitChangesTool(workspace: string, assertWorkspace: () => Promise<void>): SessionTool {
  return {
    effect: 'read',
    requiresLiveAdmission: true,
    definition: {
      name: 'read_git_changes',
      description:
        'Optionally inspect Git status (short format with branch), unstaged diff or staged diff. Limit output to one workspace-relative path if needed. Untracked files appear in status, not in diffs.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['view'],
        properties: {
          view: { type: 'string', enum: ['status', 'unstaged', 'staged'] },
          path: { type: 'string' },
        },
      },
    },
    async execute(args, { signal }) {
      signal.throwIfAborted()
      try {
        keys(args, ['view', 'path'])
        return result(await readGitChanges(workspace, assertWorkspace, args, signal))
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof Refusal) {
          if (['GIT_UNAVAILABLE', 'GIT_ROOT_REQUIRED', 'GIT_REPOSITORY_REQUIRED'].includes(error.code))
            return result({ available: false, reason: error.code })
          return { errorCode: error.code, content: error.publicMessage }
        }
        return {
          errorCode: 'GIT_READ_FAILED',
          content: 'Could not read Git changes in the selected workspace.',
        }
      }
    },
  }
}

async function baseCommit(repo: Repository, signal?: AbortSignal) {
  try {
    return line(await repo.command(['rev-parse', '--quiet', '--verify', 'HEAD^{commit}'], { signal }))
  } catch (cause) {
    signal?.throwIfAborted()
    if (
      (cause as { code?: string }).code !== 'GIT_OPERATION_FAILED' ||
      (cause as { exitCode?: number }).exitCode !== 1
    )
      throw cause
    throw new Refusal('GIT_COMMIT_REQUIRED', 'Create an initial Git commit before starting a proposal.')
  }
}
async function revisionFiles(repo: Repository, revision: string, origin: string, signal: AbortSignal) {
  const records = fileRecords(true)
  await repo.command(['ls-tree', '-r', '-z', '--full-tree', revision], { signal, consume: records.consume })
  return { source: 'proposal' as const, origin, revision, ...records.finish() }
}
export async function initialProposalFileNames(workspace: string, signal: AbortSignal) {
  const repo = await repository(workspace)
  return revisionFiles(repo, await baseCommit(repo, signal), repo.id, signal)
}
/** Stream regular blobs in bounded groups from the immutable tree. No checkout or per-file Git launch. */
async function revisionContents(repo: Repository, revision: string, origin: string, signal: AbortSignal) {
  const sizes = new Map<string, TrackedBlob>(),
    unsupported = new Set<string>(),
    records = fileRecords(true, sizes, unsupported)
  await repo.command(['ls-tree', '-r', '-l', '-z', '--full-tree', revision], {
    signal,
    consume: records.consume,
  })
  return {
    source: 'proposal' as const,
    origin,
    revision,
    unsupported,
    ...records.finish(),
    metadata(name: string) {
      const f = sizes.get(name)
      return f && { oid: f.id, size: f.size, mode: f.mode }
    },
    async visit(paths: string[], sink: BlobSink, signal: AbortSignal) {
      for (let first = 0; first < paths.length && !sink.done(); ) {
        let last = first,
          total = 0
        while (last < paths.length) {
          const file = sizes.get(paths[last]!)
          if (!file) throw Error('Path is not a regular blob in this revision')
          if (last > first && total + file.size > 4 * 1024 * 1024) break
          total += file.size
          last++
        }
        const batch = paths.slice(first, last)
        await readBlobBatch(
          repo.command,
          batch.map((name) => ({ name, ...sizes.get(name)! })),
          signal,
          sink,
        )
        first = last
      }
    },
  }
}
export async function initialProposalContents(workspace: string, signal: AbortSignal) {
  const repo = await repository(workspace)
  return revisionContents(repo, await baseCommit(repo, signal), repo.id, signal)
}
export async function newProposalBinding(workspace: string): Promise<ProposalBinding> {
  const repo = await repository(workspace)
  return bindProposal(repo.id, await baseCommit(repo))
}

function bindProposal(repositoryId: string, base: string): ProposalBinding {
  return proposalBinding({
    kind: 'git-proposal-v1',
    base,
    ref: 'refs/ih-neo/proposals/' + randomUUID(),
    repositoryId,
  })
}

/** Recreate one pinned proposal in a caller-owned, freshly initialized checkout. */
export async function materializeGitProposal(
  request: MaterializeGitProposalRequest,
): Promise<MaterializedGitProposal> {
  return materialize(request, {
    repository,
    openHead: async (workspace, binding) => boundProposalHead(await repository(workspace), binding),
    newBinding: bindProposal,
    validateBinding: proposalBinding,
  })
}

export type ReviewRequest = { path?: string; version?: string; statistics?: boolean }
type StatisticsRequest = ReviewRequest & { path?: undefined; statistics: true }
type StatisticsSummary = {
  source: 'index' | 'proposal'
  revision: string
  version: string
  files: { path: string; status: string }[]
  skippedNames: number
  statistics: ReviewStatistics
}
async function reviewChanges(
  command: ProposalCommand,
  source: 'index' | 'proposal',
  revision: string,
  range: string[],
  { path, version, statistics }: ReviewRequest,
  signal?: AbortSignal,
) {
  const withStatistics = statistics === true && path === undefined
  const { summary, detail, counts } = await prepareReview(
    command,
    source,
    revision,
    range,
    path,
    signal,
    withStatistics,
  )
  if (version !== undefined && version !== summary.version)
    throw new Refusal('REVIEW_CHANGED', '變更清單已更新，請重新整理檢閱。')
  if (path === undefined) return { ...summary, ...(counts && { statistics: counts.statistics }) }
  if (version === undefined) throw new Refusal('REVIEW_CHANGED', '指定的檔案已不在這份變更清單。')
  return detail()
}

const reviewMode = /^(?:000000|100644|100755|120000|160000)$/
const invalidHeader = () => new Refusal('REVIEW_INVALID', '無法核對 Git 檔案模式、物件與狀態。')
const reviewPathTooLong = () =>
  new Refusal('REVIEW_PATH_TOO_LONG', '檔案路徑超出 Git 單檔檢閱的參數長度限制。')

// With --no-renames, each side is a full object ID or an absent entry (zero mode and zero ID).
function reviewHeader(header: string, source: 'index' | 'proposal', width: number) {
  const [from, to, before, after, status, extra] = header.slice(1).split(' ', 6)
  if (
    header[0] !== ':' ||
    extra !== undefined ||
    !from ||
    !reviewMode.test(from) ||
    !to ||
    !reviewMode.test(to) ||
    !oid(before) ||
    !oid(after) ||
    (width !== 0 && before.length !== width) ||
    before.length !== after.length ||
    (from === '000000') !== /^0+$/.test(before) ||
    (to === '000000') !== /^0+$/.test(after)
  )
    throw invalidHeader()
  // Unmerged entries can appear in the ordinary index list. They have no staged result to count.
  if (status === 'U' && source === 'index' && to === '000000') return { status, width: before.length }
  if (from === to && before === after) throw invalidHeader()
  let expected = 'M'
  if (from === '000000') expected = 'A'
  else if (to === '000000') expected = 'D'
  else if (from.slice(0, 3) !== to.slice(0, 3)) expected = 'T'
  if (status !== expected) throw invalidHeader()
  return { status, width: before.length }
}

// Hold the selected records until the caller has verified the list version or rewind digest.
async function prepareReview<Source extends 'index' | 'proposal'>(
  command: ProposalCommand,
  source: Source,
  revision: string,
  range: string[],
  path: string | undefined,
  signal?: AbortSignal,
  withStatistics = false,
) {
  const flags = [
    'diff',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--ignore-submodules=dirty',
    '--submodule=short',
    '--no-color',
  ]
  // A single diff pins the raw list and counts to the same index even if a path is re-staged.
  const format = ['--raw', '--no-abbrev', '-z', ...(withStatistics ? ['--numstat'] : [])]
  const raw = await command([...flags, ...format, ...range, '--'], { signal })
  const files: { path: string; status: string }[] = []
  const selectedRecords: Buffer[] = []
  const filter: string[] = []
  const decoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true })
  let skippedNames = 0,
    width = revision.length,
    offset = 0
  // Raw headers start with ':'. Git appends numstat records starting with a digit or '-'.
  while (offset < raw.length && (!withStatistics || raw[offset] === 0x3a)) {
    const head = raw.indexOf(0, offset),
      end = head >= 0 ? raw.indexOf(0, head + 1) : -1
    if (end <= head + 1) throw new Refusal('REVIEW_INVALID', '無法讀取 Git 檢閱清單。')
    const header = reviewHeader(raw.toString('latin1', offset, head), source, width)
    width = header.width
    const { status } = header
    try {
      const name = decoder.decode(raw.subarray(head + 1, end))
      files.push({ path: name, status })
      if (name === path) {
        selectedRecords.push(raw.subarray(offset, end + 1))
        // A literal path also selects descendants on the directory side of a file/directory swap.
        if (status === 'A' || status === 'D') filter.push('--diff-filter=' + status)
      }
    } catch {
      skippedNames++
    }
    offset = end + 1
  }
  const version = createHash('sha256')
    .update(source + '\0' + range.join('\0') + '\0')
    .update(raw.subarray(0, offset))
    .digest('hex')
  const summary = { source, revision, version, files, skippedNames }
  const counts = withStatistics ? reviewStatistics(raw.subarray(offset), files, skippedNames) : undefined
  async function detail() {
    if (path === undefined || !selectedRecords.length)
      throw new Refusal('REVIEW_CHANGED', '指定的檔案已不在這份變更清單。')
    // Windows limits the full UTF-16 command line. Other hosts may limit a single encoded argument.
    if (process.platform === 'win32' ? path.length >= 32767 : Buffer.byteLength(path) >= 128 * 1024)
      throw reviewPathTooLong()
    // Git's binary classification and line counts may change even for identical raw blob IDs.
    const row = counts?.files.find((file) => file.path === path)
    const expected = row
      ? [...selectedRecords, Buffer.from(`${row.insertions ?? '-'}\t${row.deletions ?? '-'}\t${path}\0`)]
      : selectedRecords
    const args = [...flags, ...filter, ...format, '--patch', '--full-index', ...range, '--', path]
    const combined = await command(args, { signal }).catch((cause: NodeJS.ErrnoException) => {
      signal?.throwIfAborted()
      if (cause.code === 'ENAMETOOLONG' || cause.code === 'E2BIG') throw reviewPathTooLong()
      throw cause
    })
    const separator = combined.indexOf(Buffer.from([0, 0]))
    if (separator < 0 || !combined.subarray(0, separator + 1).equals(Buffer.concat(expected)))
      throw new Refusal('REVIEW_CHANGED', '讀取期間檔案版本已變更。')
    return { source, revision, version, path, diff: combined.toString('utf8', separator + 2) }
  }
  return { summary, detail, counts }
}
/** Compare indexed blobs to the current commit. This view does not read an unstaged file through Git filters. */
export function stagedWorkspaceDiff(
  workspace: string,
  request: StatisticsRequest,
  signal?: AbortSignal,
): Promise<StatisticsSummary>
export function stagedWorkspaceDiff(
  workspace: string,
  request: ReviewRequest,
  signal?: AbortSignal,
): ReturnType<typeof reviewChanges>
export async function stagedWorkspaceDiff(workspace: string, request: ReviewRequest, signal?: AbortSignal) {
  const repo = await repository(workspace)
  async function readHead() {
    try {
      return await baseCommit(repo, signal)
    } catch (cause) {
      if (cause instanceof Refusal && cause.code === 'GIT_COMMIT_REQUIRED') return ''
      throw cause
    }
  }
  const revision = await readHead()
  const review = await reviewChanges(
    repo.command,
    'index',
    revision,
    ['--cached', ...(revision ? [revision] : [])],
    request,
    signal,
  )
  // A checkout or commit can change HEAD and the index between our two Git reads, including the first commit.
  if ((await readHead()) !== revision)
    throw new Refusal('REVIEW_CHANGED', '讀取期間 HEAD 已變更，請重新整理暫存區檢閱。')
  return review
}
const schema = (properties: Record<string, unknown>, required: string[]) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const str = { type: 'string' },
  integer = { type: 'integer', minimum: 0 }
function gitFileContents(command: Awaited<ReturnType<typeof repository>>['command']) {
  async function entry(revision: string, file: string, signal: AbortSignal) {
    const entries = treeEntries(
      await command(['ls-tree', '-z', '--full-tree', revision, '--', file], { signal }),
    )
    return entries.find((e) => e.name === file)
  }
  async function blob(id: string, signal: AbortSignal) {
    const length = Number(line(await command(['cat-file', '-s', id], { signal })))
    if (!Number.isSafeInteger(length) || length > MAX_FILE)
      throw new Refusal('FILE_TOO_LARGE', 'A proposal text file can contain at most 2 MiB.')
    const data = await command(['cat-file', 'blob', id], { maximum: MAX_FILE, signal })
    if (length !== data.length) throw Error('Incomplete Git blob')
    if (data.includes(0)) throw new Refusal('NOT_A_TEXT_FILE', 'Select a UTF-8 source file.')
    return data
  }
  async function selectedFile(revision: string, args: Args, signal: AbortSignal) {
    const file = gitPath(args.path)
    if (args.revision !== undefined && args.revision !== revision) return stale()
    const e = await entry(revision, file, signal)
    if (!e) throw new Refusal('FILE_NOT_FOUND', 'File not found in this proposal.')
    if (!regular(e)) throw new Refusal('NOT_A_FILE', 'Select a regular Git file.')
    if (args.version !== undefined && args.version !== e.id) return stale()
    return { file, e }
  }
  async function readFileBytes(revision: string, args: Args, signal: AbortSignal) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return invalid()
    keys(args, ['path', 'version', 'revision'])
    const { file, e } = await selectedFile(revision, args, signal)
    const totalBytes = Number(line(await command(['cat-file', '-s', e.id], { signal })))
    const content = await readPreviewBytes(file, totalBytes, signal, async target => {
      let offset = 0
      await readBlobBatch(command, [{ name: file, id: e.id, size: totalBytes }], signal, {
        done: () => false,
        begin() {},
        data(chunk) {
          target.set(chunk, offset)
          offset += chunk.length
        },
        end() {},
      })
      return offset
    })
    return { path: file, revision, version: e.id, totalBytes, content }
  }
  async function readFilePage(revision: string, args: Args, signal: AbortSignal, sourceLimit?: number) {
    keys(args, ['path', 'offset', 'maxBytes', 'version', 'revision', 'inline'])
    if (args.inline !== undefined && typeof args.inline !== 'boolean') return invalid()
    const { file, e } = await selectedFile(revision, args, signal)
    const { offset = 0, maxBytes = 16384 } = args
    if (
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      typeof maxBytes !== 'number' ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 4 ||
      maxBytes > 65536
    )
      return invalid()
    const total = Number(line(await command(['cat-file', '-s', e.id], { signal })))
    if (!Number.isSafeInteger(total) || total < 0 || offset > total) return invalid()
    if (sourceLimit !== undefined && total > sourceLimit)
      throw Object.assign(
        new Refusal('FILE_TOO_LARGE', 'The source exceeds the selected automatic read limit.'),
        { totalBytes: total },
      )
    const end = Math.min(total, offset + maxBytes),
      data = Buffer.alloc(end - offset)
    let seen = 0
    await readBlobBatch(command, [{ name: file, id: e.id, size: total }], signal, {
      done: () => false,
      begin() {},
      end() {},
      data(bytes) {
        if (bytes.includes(0)) throw new Refusal('NOT_A_TEXT_FILE', 'Select a UTF-8 source file.')
        const start = Math.max(seen, offset),
          stop = Math.min(seen + bytes.length, end)
        if (start < stop) bytes.copy(data, start - offset, start - seen, stop - seen)
        seen += bytes.length
      },
    })
    let content: string
    try {
      content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data, {
        stream: end < total,
      })
    } catch {
      throw new Refusal('INVALID_TEXT_RANGE', 'Expected UTF-8 text starting at a character boundary.')
    }
    const next = offset + Buffer.byteLength(content)
    return {
      path: file,
      revision,
      version: e.id,
      totalBytes: total,
      offset,
      content,
      ...(next < total && { nextOffset: next }),
    }
  }
  return { entry, blob, readFilePage, readFileBytes }
}

/** Host preview of a regular blob at the initial proposal base, before a session exists. */
export async function initialProposalFileBytes(workspace: string, args: Args, signal: AbortSignal) {
  signal.throwIfAborted()
  const repo = await repository(workspace)
  return gitFileContents(repo.command).readFileBytes(await baseCommit(repo, signal), args, signal)
}

export async function initialProposalFilePage(workspace: string, args: Args, signal: AbortSignal) {
  const repo = await repository(workspace)
  return gitFileContents(repo.command).readFilePage(await baseCommit(repo, signal), args, signal)
}

async function boundProposalHead(repo: Repository, binding: ProposalBinding) {
  if (repo.id !== binding.repositoryId)
    throw new Refusal('PROPOSAL_REPOSITORY_CHANGED', 'This proposal belongs to a different repository.')
  const command = repo.command
  // Verify the original object, independently of whichever branch is currently checked out.
  if (line(await command(['cat-file', '-t', binding.base])) !== 'commit')
    throw new Refusal('PROPOSAL_BASE_MISSING', 'The original proposal commit is unavailable.')
  const anchor = binding.ref.replace('refs/ih-neo/proposals/', 'refs/ih-neo/bases/')
  async function head(signal?: AbortSignal) {
    const rows = line(
      await command(
        [
          'for-each-ref',
          '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)',
          binding.ref,
          anchor,
        ],
        { signal },
      ),
    )
      .split('\n')
      .map((row) => row.split('\0'))
    const match = rows.find((row) => row[0] === binding.ref),
      origin = rows.find((row) => row[0] === anchor)
    if (!match && !origin) return { revision: binding.base, expected: '0'.repeat(binding.base.length) }
    if (
      !match ||
      !origin ||
      origin[1] !== binding.base ||
      origin[2] !== 'commit' ||
      origin[3] ||
      !oid(match[1]) ||
      match[2] !== 'commit' ||
      match[3]
    )
      throw new Refusal('PROPOSAL_REF_CHANGED', 'The proposal references have changed.')
    try {
      await command(['merge-base', '--is-ancestor', binding.base, match[1]], { signal })
    } catch (cause) {
      signal?.throwIfAborted()
      if ((cause as { exitCode?: number }).exitCode === 1)
        throw new Refusal('PROPOSAL_REF_CHANGED', 'The proposal is no longer based on the original commit.')
      throw cause
    }
    return { revision: match[1], expected: match[1] }
  }
  return head
}

export async function openGitProposal(workspace: string, raw: ProposalBinding) {
  const repo = await repository(workspace),
    binding = proposalBinding(raw),
    head = await boundProposalHead(repo, binding)
  const command = repo.command
  const patches = atomicPatches(command, binding, head)
  const textEdits = atomicTextEdits(command, binding, head)
  const rewinds = proposalRewinds(command, binding, head, (revision, target, path, signal) =>
    prepareReview(command, 'proposal', revision, [revision, target], path, signal),
  )
  const reviewTurn = proposalTurnReview(command, binding, head, (parent, revision, path, signal) =>
    prepareReview(command, 'proposal', revision, [parent, revision], path, signal, true),
  )
  function review(request: StatisticsRequest, signal?: AbortSignal): Promise<StatisticsSummary>
  function review(request: ReviewRequest, signal?: AbortSignal): ReturnType<typeof reviewChanges>
  async function review(request: ReviewRequest, signal?: AbortSignal) {
    const { revision } = await head(signal)
    return reviewChanges(command, 'proposal', revision, [binding.base, revision], request, signal)
  }
  const files = gitFileContents(command)
  const { entry, blob } = files
  async function readFilePage(args: Args, signal: AbortSignal) {
    return files.readFilePage((await head(signal)).revision, args, signal)
  }
  async function observedRevision(expected: unknown, signal: AbortSignal) {
    const tip = (await head(signal)).revision
    const revision = expected ?? tip
    if (!oid(revision)) return invalid()
    if (revision !== tip) {
      try {
        await command(['merge-base', '--is-ancestor', binding.base, revision], { signal })
        await command(['merge-base', '--is-ancestor', revision, tip], { signal })
      } catch (cause) {
        signal.throwIfAborted()
        if ((cause as { exitCode?: number }).exitCode !== undefined)
          throw new Refusal(
            'SOURCE_REVISION_UNAVAILABLE',
            'The recorded commit is unavailable in this proposal history.',
          )
        throw cause
      }
    }
    return revision
  }
  async function readRecordedFilePage(args: Args, signal: AbortSignal) {
    if (!oid(args.revision) || !oid(args.version)) return invalid()
    return files.readFilePage(await observedRevision(args.revision, signal), args, signal)
  }
  async function readFileBytes(args: Args, signal: AbortSignal) {
    signal.throwIfAborted()
    // Only a recorded commit and its matching blob can select historical
    // bytes. Without a complete pair the requested revision must be current.
    if (args?.revision !== undefined && args.version !== undefined) {
      if (!oid(args.revision) || !oid(args.version)) return invalid()
      return files.readFileBytes(await observedRevision(args.revision, signal), args, signal)
    }
    return files.readFileBytes((await head(signal)).revision, args, signal)
  }
  async function fileSnapshot(signal: AbortSignal, expected?: string) {
    const revision = await observedRevision(expected, signal)
    async function selectedEntries(paths: readonly string[], signal: AbortSignal) {
      const found = new Map<string, TreeEntry>(),
        wanted = new Set(paths.map((p) => gitPath(p)))
      const argumentBudget = 12000
      let batch: string[] = [],
        units = 0
      async function scan() {
        if (!batch.length) return
        const rows = treeEntries(
          await command(['ls-tree', '-z', '--full-tree', revision, '--', ...batch], { signal }),
        )
        for (const row of rows) if (wanted.has(row.name)) found.set(row.name, row)
        batch = []
        units = 0
      }
      async function scanOversized() {
        const oversized = new Map(
          [...wanted]
            .filter((name) => name.length + 3 > argumentBudget)
            .map((name) => [name, Buffer.from(name)]),
        )
        const rows = new Map<string, TreeEntry>()
        const records = nulRecords((record) => {
          const tab = record.indexOf(9)
          if (tab < 0) throw Error('Invalid Git tree entry')
          const pathBytes = record.subarray(tab + 1)
          const name = pathBytes.toString('utf8')
          if (oversized.get(name)?.equals(pathBytes))
            rows.set(name, treeEntries(Buffer.concat([record, Buffer.from([0])]))[0]!)
        })
        await command(['ls-tree', '-r', '-t', '-z', '--full-tree', revision], {
          signal,
          consume: records.consume,
        })
        records.finish()
        return rows
      }
      let oversizedRows: Map<string, TreeEntry> | undefined
      for (const name of wanted) {
        const size = name.length + 3
        if (units + size > argumentBudget) await scan()
        if (size > argumentBudget) {
          // Keep even a single exceptional path out of argv. Scan tree metadata once.
          oversizedRows ??= await scanOversized()
          const row = oversizedRows.get(name)
          if (row) found.set(name, row)
          continue
        }
        batch.push(name)
        units += size
      }
      await scan()
      return found
    }
    return {
      revision,
      async list(directory: string, signal: AbortSignal) {
        const dir = gitPath(directory, true)
        return directoryEntries(revision, dir, signal)
      },
      async existing(paths: readonly string[], signal: AbortSignal) {
        return new Set((await selectedEntries(paths, signal)).keys())
      },
      async blobs(paths: readonly string[], signal: AbortSignal): Promise<ReadonlyMap<string, string>> {
        const found = new Map<string, string>()
        for (const [name, entry] of await selectedEntries(paths, signal))
          if (regular(entry)) found.set(name, entry.id)
        return found
      },
      read: (args: Args, signal: AbortSignal, sourceLimit?: number) =>
        files.readFilePage(revision, args, signal, sourceLimit),
    }
  }
  async function directoryEntries(revision: string, dir: string, signal: AbortSignal) {
    const directory = dir ? await entry(revision, dir, signal) : undefined
    if (dir && directory?.type !== 'tree') return
    const entries = treeEntries(await command(['ls-tree', '-z', directory?.id ?? revision], { signal }))
    return entries.map((e) => ({
      name: e.name,
      kind: e.type === 'tree' ? 'directory' : regular(e) ? 'file' : 'link',
    }))
  }
  async function list(args: Args, ctx: ToolContext) {
    keys(args, ['path', 'offset', 'limit', 'revision'])
    const dir = gitPath(args.path, true),
      { revision } = await head(ctx.signal)
    if (args.revision !== undefined && args.revision !== revision) return stale()
    const { offset = 0, limit = 100 } = args
    if (
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 200
    )
      return invalid()
    const entries = await directoryEntries(revision, dir, ctx.signal)
    if (!entries) throw new Refusal('DIRECTORY_NOT_FOUND', 'Directory not found in this proposal.')
    return result({
      path: dir || '.',
      revision,
      entries: entries.slice(offset, offset + limit),
      ...(offset + limit < entries.length && { nextOffset: offset + limit }),
    })
  }
  async function change(create: boolean, args: Args, ctx: ToolContext) {
    keys(
      args,
      create ? ['path', 'revision', 'content'] : ['path', 'revision', 'version', 'oldText', 'newText'],
    )
    const file = gitPath(args.path),
      current = await head(ctx.signal)
    if (!oid(args.revision)) return invalid()
    if (args.revision !== current.revision) return stale()
    const existing = await entry(current.revision, file, ctx.signal)
    let data: Buffer,
      mode = '100644'
    if (create) {
      if (existing)
        throw new Refusal('FILE_EXISTS', 'A file or directory already occupies the requested path.')
      // update-index can otherwise replace a file with an implicit directory.
      let parentTree = current.revision
      for (const segment of file.split('/')) {
        const siblings = treeEntries(await command(['ls-tree', '-z', parentTree], { signal: ctx.signal }))
        const key = segment.normalize('NFC').toLowerCase()
        if (siblings.some((s) => s.name !== segment && s.name.normalize('NFC').toLowerCase() === key))
          throw new Refusal(
            'PATH_CASE_CONFLICT',
            'A path with equivalent spelling already exists in the proposal.',
          )
        const child = siblings.find((s) => s.name === segment)
        if (!child) break
        if (child.type !== 'tree')
          throw new Refusal('PATH_CONFLICT', 'An existing file blocks this directory.')
        parentTree = child.id
      }
      data = textBytes(args.content)
    } else {
      if (!existing) throw new Refusal('FILE_NOT_FOUND', 'File not found in this proposal.')
      if (!regular(existing)) throw new Refusal('NOT_A_FILE', 'Only regular files can be edited.')
      if (!oid(args.version)) return invalid()
      if (args.version !== existing.id) return stale()
      const original = await blob(existing.id, ctx.signal)
      let content: string
      try {
        content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(original)
      } catch {
        throw new Refusal('NOT_A_TEXT_FILE', 'Select a UTF-8 source file.')
      }
      const old = textBytes(args.oldText, false).toString('utf8'),
        next = textBytes(args.newText).toString('utf8')
      const at = content.indexOf(old)
      if (at < 0) throw new Refusal('EDIT_NOT_FOUND', 'The original text does not match.')
      if (old === next) throw new Refusal('NO_CHANGE', 'The replacement is identical to the original text.')
      if (content.indexOf(old, at + 1) !== -1)
        throw new Refusal('AMBIGUOUS_EDIT', 'Supply an original span that occurs exactly once.')
      data = textBytes(content.slice(0, at) + next + content.slice(at + old.length))
      mode = existing.mode
    }
    return result(
      await withProposalIndex(async (_temp, index) => {
        const version = line(
          await command(['hash-object', '-w', '--stdin', '--no-filters'], {
            input: data,
            signal: ctx.signal,
          }),
        )
        if (!oid(version)) throw Error('Unexpected blob identity')
        await command(['read-tree', current.revision], { index, signal: ctx.signal })
        await command(['update-index', '-z', '--index-info'], {
          index,
          input: mode + ' ' + version + '\t' + file + '\0',
          signal: ctx.signal,
        })
        const tree = line(await command(['write-tree'], { index, signal: ctx.signal }))
        if (!oid(tree)) throw Error('Unexpected tree identity')
        const delta = await command(
          [
            'diff-tree',
            '-r',
            '--no-commit-id',
            '--no-ext-diff',
            '--no-textconv',
            '--no-renames',
            '--name-status',
            '-z',
            current.revision,
            tree,
            '--',
          ],
          { signal: ctx.signal },
        )
        if (!delta.equals(Buffer.from((create ? 'A' : 'M') + '\0' + file + '\0')))
          throw new Refusal(
            'PROPOSAL_DELTA_MISMATCH',
            'The staged change differs from the requested single-file edit.',
          )
        const { revision, operation } = await publishProposal(
          command,
          binding,
          head,
          current,
          tree,
          (create ? 'Create ' : 'Edit ') + file,
          ctx,
        )
        return { path: file, ref: binding.ref, revision, version, bytes: data.length, operation }
      }),
    )
  }

  function wrap(
    name: string,
    description: string,
    inputSchema: ToolDefinitionSchema,
    fn: (args: Args, ctx: ToolContext) => Promise<ToolOutput>,
    write = false,
  ): SessionTool {
    return {
      requiresLiveAdmission: write,
      effect: write ? 'write' : 'read',
      definition: { name, description, inputSchema },
      async execute(args, ctx) {
        try {
          ctx.signal.throwIfAborted()
          return await fn(args, ctx)
        } catch (cause) {
          if (cause instanceof Refusal) return { content: cause.message, errorCode: cause.code }
          throw cause
        }
      },
    }
  }
  async function status() {
    const { revision, expected } = await head()
    let operation: string | undefined
    if (!/^0+$/.test(expected))
      operation = /^IH-Neo-Operation: ([a-f0-9]{64})$/m.exec(
        line(await command(['log', '-1', '--format=%B', revision])),
      )?.[1]
    return { ...binding, revision, ...(operation && { operation }) }
  }
  /** Read the exact committed blob set for a verifier. Worktree filters and export attributes never run. */
  async function capture(revision: string, signal: AbortSignal) {
    if (!oid(revision)) return invalid()
    if ((await head(signal)).revision !== revision) return stale()
    const items = treeEntries(await command(['ls-tree', '-r', '-z', '--full-tree', revision], { signal }))
    const maximum = 32 * 1024 * 1024
    if (items.length > 4096)
      throw new Refusal(
        'VERIFY_TREE_TOO_LARGE',
        'Verification supports up to 4,096 tracked files per snapshot.',
      )
    for (const item of items) {
      gitPath(item.name)
      if (!regular(item))
        throw new Refusal(
          'VERIFY_TREE_UNSUPPORTED',
          'Verification requires regular Git blobs throughout the selected tree.',
        )
    }
    const origin = { revision, ref: binding.ref, repositoryId: binding.repositoryId }
    if (!items.length) return { ...origin, files: [] }
    const input = items.map((i) => i.id).join('\n') + '\n'
    const sizes = line(await command(['cat-file', '--batch-check=%(objectsize)'], { input, signal }))
      .split('\n')
      .map(Number)
    if (sizes.length !== items.length || sizes.some((size) => !Number.isSafeInteger(size) || size < 0))
      throw Error('Invalid Git blob sizes')
    const total = sizes.reduce((sum, n) => sum + n, 0)
    if (total > maximum)
      throw new Refusal(
        'VERIFY_TREE_TOO_LARGE',
        'Verification supports up to 32 MiB of tracked files per snapshot.',
      )
    const files: { path: string; mode: string; oid: string; bytes: string }[] = []
    let data: Buffer,
      offset = 0
    await readBlobBatch(
      command,
      items.map((item, i) => ({ ...item, size: sizes[i]! })),
      signal,
      {
        done: () => false,
        begin(_path, _version, size) {
          data = Buffer.allocUnsafe(size)
          offset = 0
        },
        data(chunk) {
          chunk.copy(data, offset)
          offset += chunk.length
        },
        end() {
          const item = items[files.length]!
          files.push({ path: item.name, mode: item.mode, oid: item.id, bytes: data.toString('base64') })
        },
      },
    )
    return { ...origin, files }
  }
  return {
    status,
    capture,
    readFilePage,
    readFileBytes,
    fileSnapshot,
    readRecordedFilePage,
    observePatch: patches.observe,
    previewTextEdits: textEdits.preview,
    applyTextEdits: textEdits.apply,
    publishTextEdits: textEdits.publish,
    observeTextEdits: textEdits.observe,
    previewRewind: rewinds.preview,
    reviewRewind: rewinds.review,
    applyRewind: rewinds.apply,
    async prepareDelivery(selection: DeliverySelection, signal?: AbortSignal) {
      return prepareDelivery(
        {
          workspace: await realpath(workspace),
          repositoryId: repo.id,
          base: binding.base,
          ref: binding.ref,
          maximum: MAX_FILE,
          command,
          git,
          checkPath: gitPath,
          head,
          review: async (version, cancel) => {
            const { revision } = await head(cancel)
            return reviewChanges(command, 'proposal', revision, [binding.base, revision], { version }, cancel)
          },
          blob: async (revision, file, cancel) => {
            const signal = cancel ?? new AbortController().signal,
              item = await entry(revision, file, signal)
            if (!item) return
            if (!regular(item)) throw new Refusal('DELIVERY_PATH_UNSUPPORTED', '只能套用提案中的一般文字檔。')
            return { mode: item.mode, content: await blob(item.id, signal) }
          },
        },
        selection,
        signal,
      )
    },
    async observeDelivery(files: DeliveryFile[]) {
      await head()
      return observeDelivery(await realpath(workspace), files, MAX_FILE, gitPath)
    },
    review,
    reviewTurn,
    async fileNames(signal: AbortSignal, knownRevision?: string) {
      const { revision } = await head(signal)
      if (knownRevision === revision) return undefined
      return revisionFiles(repo, revision, binding.repositoryId + '\0' + binding.ref, signal)
    },
    async contentSource(signal: AbortSignal, revision?: string) {
      return revisionContents(
        repo,
        await observedRevision(revision, signal),
        binding.repositoryId + '\0' + binding.ref,
        signal,
      )
    },
    async diff() {
      const snapshot = await status()
      const buf = await command([
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        binding.base,
        snapshot.revision,
        '--',
      ])
      return { ...snapshot, diff: buf.toString('utf8') }
    },
    tools(writable: boolean): readonly SessionTool[] {
      const tools = [
        wrap(
          'read_file',
          'Read a UTF-8 file from the proposal. Start with path only. Leave revision and version unset (null on strict calls). Use the returned pins for edits and paging.',
          schema(
            {
              path: str,
              offset: integer,
              maxBytes: integer,
              version: str,
              revision: str,
              inline: {
                type: 'boolean',
                description: 'Send this page verbatim when the task needs all its text.',
              },
            },
            ['path'],
          ),
          async (args, ctx) => ({
            ...result(await readFilePage(args, ctx.signal)),
            ...(args.inline === true && { inline: true as const }),
          }),
        ),
        wrap(
          'list_directory',
          'List a directory in the proposal and return the current revision.',
          schema({ path: str, offset: integer, limit: integer, revision: str }, []),
          list,
        ),
      ]
      if (writable)
        tools.push(
          wrap(
            'create_file',
            'Create a new UTF-8 file in the local Git proposal at a previously observed revision.',
            schema({ path: str, revision: str, content: str }, ['path', 'revision', 'content']),
            (args, ctx) => change(true, args, ctx),
            true,
          ),
          wrap(
            'edit_file',
            'Replace one exact text span in an existing proposal file. Use the revision and version returned by read_file.',
            schema({ path: str, revision: str, version: str, oldText: str, newText: str }, [
              'path',
              'revision',
              'version',
              'oldText',
              'newText',
            ]),
            (args, ctx) => change(false, args, ctx),
            true,
          ),
          wrap(
            'apply_patch',
            'Apply one atomic multi-file Git proposal commit. Supply revision and a *** Begin Patch / *** End Patch block. Use *** Add File:, *** Delete File:, or *** Update File: with optional *** Move to: and @@ line hunks. Space is context, - removes, + adds. versions can pin source blobs.',
            schema({ revision: str, input: str, versions: { type: 'object', additionalProperties: str } }, [
              'revision',
              'input',
            ]),
            patches.apply,
            true,
          ),
        )
      return tools
    },
  }
}
type ToolDefinitionSchema = ReturnType<typeof schema>
