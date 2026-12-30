import { createHash } from 'node:crypto'
import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { scheduler } from 'node:timers/promises'
import type { SessionTool } from '@ih-neo/contracts'
import { excludedPath, type WorkspaceIdentity } from './workspace-file.ts'

interface Names {
  files: Set<string>
  skippedNames: number
}
export interface FileNames extends Names {
  source: 'workspace' | 'proposal'
  origin: string
  revision?: string
  unreadableDirectories?: number
  nestedRepositories?: Array<{ path: string; indexed: boolean }>
}
type GitNames = (workspace: string, signal: AbortSignal) => Promise<Names | undefined>
const metadata = new Set(['.git', '.hg', '.svn'])
const fail = (code: string, message: string) =>
  Object.assign(new Error(message), { code, publicMessage: message })
const changed = () => fail('WORKSPACE_CHANGED', 'The workspace directory changed during file discovery.')
function searchable(name: string) {
  return (
    name.length > 0 &&
    !/[\\\x00-\x1f\x7f]/u.test(name) &&
    !/^[a-z]:/iu.test(name) &&
    !name.split('/').some((p) => !p || p === '.' || p === '..' || metadata.has(p.toLowerCase()))
  )
}


function scopeFor(names: Names | undefined, prefix: string) {
  if (!names) return
  const parents = new Set<string>()
  for (const name of names.files) {
    for (let i = name.lastIndexOf('/'); i > 0; i = name.lastIndexOf('/', i - 1)) {
      const parent = name.slice(0, i)
      if (parents.has(parent)) break
      parents.add(parent)
    }
  }
  return { files: names.files, parents, prefix }
}

/** Git's index can retain deleted or type-changed paths. Publish only regular files present in this root. */
export async function workingFileNames(
  workspace: string,
  gitNames: GitNames,
  signal: AbortSignal,
  expected?: WorkspaceIdentity,
): Promise<FileNames> {
  signal.throwIfAborted()
  const root = await realpath(workspace),
    original = await stat(root, { bigint: true })
  if (
    !original.isDirectory() ||
    (expected &&
      (original.ino !== expected.ino ||
        original.dev !== expected.dev ||
        path.relative(workspace, root) !== ''))
  )
    throw changed()
  const allowed = await gitNames(root, signal)
  const files = new Set<string>()
  const pending = [{ relative: '', scope: scopeFor(allowed, '') }]
  const nestedRepositories: NonNullable<FileNames['nestedRepositories']> = []
  let unreadableDirectories = 0,
    skippedNames = allowed?.skippedNames ?? 0
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  while (pending.length) {
    signal.throwIfAborted()
    const item = pending.pop()!
    const { relative } = item
    const dir = path.join(root, relative)
    try {
      if (path.relative(dir, await realpath(dir)) !== '') {
        unreadableDirectories++
        continue
      }
      const before = await stat(dir, { bigint: true })
      const entries = await readdir(dir, { withFileTypes: true, encoding: 'buffer' })
      const after = await stat(dir, { bigint: true })
      if (
        path.relative(dir, await realpath(dir)) !== '' ||
        before.dev !== after.dev ||
        before.ino !== after.ino
      )
        throw changed()
      let scope = item.scope
      // Git lists an untracked checkout as "child/", a gitlink as "child".
      // Only enter candidates admitted by the parent. Never fall back to an
      // unfiltered walk when a nested repository cannot be enumerated.
      const dotGit = relative && entries.find(entry => entry.name.toString().toLowerCase() === '.git')
      if (dotGit) {
        if (nestedRepositories.length >= 32) {
          unreadableDirectories++
          continue
        }
        const nested = { path: relative + '/', indexed: false }
        nestedRepositories.push(nested)
        // A .git file or link can point outside the workspace. Require a physical
        // in-tree metadata directory before invoking the read-only Git adapter.
        if (!dotGit.isDirectory() || dotGit.isSymbolicLink()) continue
        let listing: Names | undefined
        try {
          listing = await gitNames(dir, signal)
        } catch (error) {
          signal.throwIfAborted()
          if ((error as NodeJS.ErrnoException).code === 'WORKSPACE_CHANGED') throw error
        }
        if (!listing) continue
        const verified = await stat(dir, { bigint: true })
        if (before.dev !== verified.dev || before.ino !== verified.ino || path.relative(dir, await realpath(dir)) !== '')
          throw changed()
        nested.indexed = true
        skippedNames += listing.skippedNames
        scope = scopeFor(listing, nested.path)
      }
      for (const entry of entries) {
        let basename
        try {
          basename = decoder.decode(entry.name)
        } catch {
          skippedNames++
          continue
        }
        if (metadata.has(basename.toLowerCase())) continue
        const name = relative ? relative + '/' + basename : basename
        if (expected?.excludedRoots?.length && excludedPath(expected, path.join(dir, basename))) continue
        if (!searchable(name)) {
          skippedNames++
          continue
        }
        const local = scope ? name.slice(scope.prefix.length) : name
        if (entry.isDirectory()) {
          if (scope ? scope.parents.has(local) || scope.files.has(local) : basename !== 'node_modules')
            pending.push({ relative: name, scope })
        } else if (entry.isFile() && (!scope || scope.files.has(local))) {
          if (expected?.excludedRoots?.length) {
            // A hard link may point at a file in a host-private directory.
            const info = await lstat(path.join(dir, basename), { bigint: true }).catch(() => undefined)
            if (!info?.isFile() || info.nlink !== 1n) continue
          }
          files.add(name)
        }
      }
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code
      if (relative && ['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR'].includes(code ?? '')) {
        unreadableDirectories++
        continue
      }
      throw cause
    }
  }
  const final = await stat(root, { bigint: true })
  if (
    original.dev !== final.dev ||
    original.ino !== final.ino ||
    path.relative(root, await realpath(workspace)) !== ''
  )
    throw changed()
  signal.throwIfAborted()
  return {
    source: 'workspace',
    origin: [root, original.dev, original.ino].join('\0'),
    files,
    skippedNames,
    unreadableDirectories,
    ...(nestedRepositories.length && { nestedRepositories }),
  }
}

type Entry = { path: string; kind: 'file' | 'directory'; folded: string }
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
export async function indexFileNames(names: FileNames, signal: AbortSignal) {
  const unique = new Set<string>()
  let skippedNames = names.skippedNames,
    n = 0
  for (const file of names.files) {
    if (++n % 2048 === 0) {
      await scheduler.yield()
      signal.throwIfAborted()
    }
    if (!searchable(file)) {
      skippedNames++
      continue
    }
    unique.add(file)
    for (let i = file.lastIndexOf('/'); i > 0; i = file.lastIndexOf('/', i - 1)) {
      const parent = file.slice(0, i + 1)
      if (unique.has(parent)) break
      unique.add(parent)
    }
  }
  const entries: Entry[] = [...unique].map((name) => ({
    path: name,
    kind: name.endsWith('/') ? ('directory' as const) : ('file' as const),
    folded: name.toLowerCase(),
  }))
  entries.sort((a, b) => compare(a.folded, b.folded) || compare(a.path, b.path))
  const digest = createHash('sha256').update(
    names.source + '\0' + names.origin + '\0' + (names.revision ?? '') + '\0',
  )
  for (const entry of entries) digest.update(entry.path).update('\0')
  signal.throwIfAborted()
  return {
    source: names.source,
    revision: names.revision,
    entries,
    digest: digest.digest('hex'),
    skippedNames,
    ...(names.nestedRepositories && { nestedRepositories: names.nestedRepositories }),
    unreadableDirectories: names.unreadableDirectories ?? 0,
  }
}
export type FileIndex = Awaited<ReturnType<typeof indexFileNames>>

/** Empty text or a trailing slash browses a directory; other text ranks matching paths across the source. */
export async function searchFileIndex(
  index: FileIndex,
  args: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
) {
  const { query = '', cursor, limit = 30 } = args
  signal.throwIfAborted()
  if (
    Object.keys(args).some((k) => !['query', 'cursor', 'limit'].includes(k)) ||
    typeof query !== 'string' ||
    /[\x00-\x1f\x7f]/.test(query) ||
    typeof limit !== 'number' ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    (cursor !== undefined && typeof cursor !== 'string')
  )
    throw fail(
      'INVALID_FILE_QUERY',
      'Supply a relative path fragment, a page size from 1 to 100 and the original cursor if continuing.',
    )
  const needle = query.replaceAll('\\', '/').toLowerCase()
  if (needle.startsWith('/') || /^[a-z]:/i.test(needle) || needle.split('/').includes('..'))
    throw fail('INVALID_FILE_QUERY', 'Search paths inside this workspace.')
  const token = createHash('sha256')
    .update(index.digest + '\0' + needle)
    .digest('hex')
  let from = 0
  if (typeof cursor === 'string') {
    const match = /^([a-f0-9]{64})\.(0|[1-9]\d*)$/.exec(cursor)
    if (!match || match[1] !== token)
      throw fail('STALE_FILE_CURSOR', 'The file listing or query changed. Start at the first page.')
    from = Number(match[2])
    if (!Number.isSafeInteger(from)) throw fail('STALE_FILE_CURSOR', 'Invalid file page position.')
  }
  const browsing = !needle || needle.endsWith('/')
  const buckets: Entry[][] = [[], [], [], []]
  let n = 0
  for (const row of index.entries) {
    if (++n % 2048 === 0) {
      await scheduler.yield()
      signal.throwIfAborted()
    }
    const name = row.folded.endsWith('/') ? row.folded.slice(0, -1) : row.folded
    if (browsing) {
      if (!name.startsWith(needle) || !name.slice(needle.length) || name.slice(needle.length).includes('/'))
        continue
      buckets[row.kind === 'directory' ? 0 : 1]!.push(row)
    } else {
      const base = name.slice(name.lastIndexOf('/') + 1)
      const rank =
        base === needle || name === needle
          ? 0
          : base.startsWith(needle)
            ? 1
            : base.includes(needle) || name.startsWith(needle)
              ? 2
              : name.includes(needle)
                ? 3
                : -1
      if (rank >= 0) buckets[rank]!.push(row)
    }
  }
  signal.throwIfAborted()
  const matches = buckets.flat()
  if (from > matches.length) throw fail('STALE_FILE_CURSOR', 'The file page is no longer available.')
  const page = matches.slice(from, from + limit)
  return {
    source: index.source,
    ...(index.revision && { revision: index.revision }),
    items: page.map(({ path, kind }) => ({ path, kind })),
    nextCursor: from + page.length < matches.length ? token + '.' + (from + page.length) : null,
    ...(index.unreadableDirectories > 0 && { unreadableDirectories: index.unreadableDirectories }),
    ...(index.skippedNames > 0 && { skippedNames: index.skippedNames }),
    ...(index.nestedRepositories && { nestedRepositories: index.nestedRepositories }),
  }
}

/** Trusted public definition for the pure read-only workspace find_files tool. */
export const findFilesDefinition = Object.freeze({
  name: 'find_files',
  description:
    'Find relative paths in the same source as read_file. A user @path or @"path with spaces" names a file. Use read_file for its content and actual version. Empty query or trailing / browses a directory. Continue with cursor=nextCursor and the same query. See nestedRepositories for included and skipped checkouts.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      cursor: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    },
    additionalProperties: false,
  },
} as const)

export function findFilesTool(load: (signal: AbortSignal) => Promise<FileIndex>): SessionTool {
  return {
    requiresLiveAdmission: false,
    effect: 'read',
    // Audited: the workspace-tools factory itself holds no mutable scan state;
    // each execute awaits one fresh load/index/page. The local-session proposal
    // wrapper overrides this to false because it keeps a proposal cursor cache.
    concurrencySafe: true,
    definition: findFilesDefinition,
    async execute(args, { signal }) {
      try {
        return { content: JSON.stringify(await searchFileIndex(await load(signal), args, signal)) }
      } catch (cause) {
        signal.throwIfAborted()
        const error = cause as { code?: string; publicMessage?: string }
        if (!error.code || !error.publicMessage) throw cause
        return { errorCode: error.code, content: error.publicMessage }
      }
    },
  }
}
