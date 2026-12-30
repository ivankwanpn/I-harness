import { constants } from 'node:fs'
import { open, realpath, stat, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import type { SessionTool, ToolContext } from '@ih-neo/contracts'
import { runWithToolRetry } from '@ih-neo/tool-retry'
import { batchReadTool } from './batch-read.ts'
import { workingFileNames } from './file-search.ts'
import {
  changeWorkspaceFile, checkPhysicalName, excludedPath, existingFolder, identity, nativeCode, version,
  type WorkspaceIdentity, type WorkspaceWritePhase,
} from './workspace-file.ts'
import type { ContentSink } from './content-search.ts'
export { workspaceBatchReadDefinition } from './batch-read.ts'
export { searchContent, searchTextTool, searchTextDefinition } from './content-search.ts'
export { workingFileNames, indexFileNames, searchFileIndex, findFilesTool, findFilesDefinition } from './file-search.ts'
export { indexSourceText } from './source-text.ts'
export { prepareWorkspaceRestore, publishWorkspaceFile, workspaceConflictDiff, type WorkspaceEditStep, type WorkspaceIdentity } from './workspace-file.ts'
export type { SourceRange, SourceTextIndex } from './source-text.ts'

const MAX_PAGE = 64 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

class ReadRefusal extends Error {
  readonly code: string
  readonly publicMessage: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
    this.publicMessage = message
  }
}
const denied = () =>
  new ReadRefusal('WORKSPACE_PATH_DENIED', 'Use a relative file path inside this workspace.')
const changed = () => new ReadRefusal('FILE_CHANGED', 'The file changed. Read it again from the beginning.')
const invalid = () =>
  new ReadRefusal(
    'INVALID_READ_ARGUMENTS',
    'Expected a path, optional offset, maxBytes (4–65536), version and boolean inline.',
  )

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return (
    !!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
  )
}

async function readInto(handle: FileHandle, offset: number, bytes: Uint8Array, signal: AbortSignal) {
  let used = 0
  while (used < bytes.length) {
    signal.throwIfAborted()
    const part = await handle.read(bytes, used, Math.min(MAX_PAGE, bytes.length - used), offset + used)
    if (!part.bytesRead) throw changed()
    used += part.bytesRead
  }
  return used
}

async function readPage(
  handle: FileHandle,
  offset: number,
  length: number,
  end: boolean,
  signal: AbortSignal,
) {
  const bytes = Buffer.alloc(length)
  await readInto(handle, offset, bytes, signal)
  // Each call owns its decoder; an incomplete UTF-8 character is read in full on the next page.
  let text: string
  try {
    text = end
      ? decoder.decode(bytes)
      : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: true })
  } catch {
    throw new ReadRefusal('INVALID_TEXT_RANGE', 'Expected UTF-8 text and an offset at a character boundary.')
  }
  if (text.includes('\0')) throw new ReadRefusal('NOT_A_TEXT_FILE', 'The selected data is not a text file.')
  return text
}

const previewHeaders = new Map([
  ['.png', /^\x89PNG\r\n\x1a\n/],
  ['.jpg', /^\xff\xd8\xff/],
  ['.jpeg', /^\xff\xd8\xff/],
  ['.gif', /^GIF8[79]a/],
  ['.webp', /^RIFF[\s\S]{4}WEBP/],
  ['.pdf', /^%PDF-(?:1\.[0-7]|2\.0)(?:[\r\n]|$)/],
])

/** Shared by host-only workspace and Git readers. The caller owns file
 * identity and authorization. The viewer still validates the complete format. */
export async function readPreviewBytes(
  file: string,
  totalBytes: number,
  signal: AbortSignal,
  fill: (target: Uint8Array) => Promise<number>,
): Promise<Uint8Array> {
  signal.throwIfAborted()
  const extension = path.extname(file).toLowerCase()
  const signature = previewHeaders.get(extension)
  if (!signature) throw new ReadRefusal('UNSUPPORTED_PREVIEW_FORMAT', 'Choose a PNG, JPEG, GIF, WebP or PDF file.')
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) throw changed()
  const limit = extension === '.pdf' ? 20 : 10
  if (totalBytes > limit * 1024 * 1024)
    throw new ReadRefusal('FILE_TOO_LARGE', `Preview supports files up to ${limit} MiB for this format.`)
  const content = new Uint8Array(totalBytes)
  const count = await fill(content)
  signal.throwIfAborted()
  if (count !== totalBytes) throw changed()
  const header = Buffer.from(content.buffer, 0, Math.min(totalBytes, 12)).toString('latin1')
  if (!signature.test(header))
    throw new ReadRefusal('INVALID_PREVIEW_FORMAT', 'The file header does not match its preview format.')
  return content
}

async function workspaceAccess(workspace: string, original?: WorkspaceIdentity) {
  const root = await realpath(workspace),
    rootStat = await stat(root, { bigint: true })
  if (!rootStat.isDirectory()) throw Error('Workspace is not a directory')
  if (original && !identity(rootStat, original)) throw denied()

  return async function withFile<T>(
    requested: string,
    expected: string | undefined,
    physical: boolean,
    signal: AbortSignal,
    visit: (handle: FileHandle, total: number, version: string, openAttempts: number, target: string) => Promise<T>,
  ) {
    if (path.isAbsolute(requested) || path.win32.isAbsolute(requested) || /^[a-z]:/i.test(requested))
      throw denied()
    if (
      process.platform === 'win32' &&
      requested
        .split(/[\\/]/)
        .some(
          (part) =>
            part.includes(':') ||
            /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) ||
            (part !== '.' && part !== '..' && /[. ]$/.test(part)),
        )
    )
      throw denied()
    const named = path.resolve(root, requested)
    if (!inside(root, named) || excludedPath(original, named)) throw denied()
    const target = await realpath(named)
    if (!inside(root, target) || excludedPath(original, target) ||
        (physical && path.relative(named, target) !== '')) throw denied()
    const seen = await stat(target, { bigint: true })
    // realpath cannot distinguish a hard link from a second name in a private tree.
    if (original?.excludedRoots?.length && seen.nlink !== 1n) throw denied()
    if (!seen.isFile()) throw new ReadRefusal('NOT_A_FILE', 'Select a regular text file.')
    if (seen.size > BigInt(Number.MAX_SAFE_INTEGER))
      throw new ReadRefusal('FILE_TOO_LARGE', 'The file exceeds the supported range.')
    const total = Number(seen.size),
      token = version(seen)
    if (expected !== undefined && expected !== token) throw changed()
    signal.throwIfAborted()
    // Only an unsuccessful open is replayable here. No bytes have reached the caller or search sink yet.
    const pinned = { operation: 'open-workspace-file', source: named, version: token }
    const opened = await runWithToolRetry({
      signal,
      policy: {
        scope: 'read-only',
        identity: pinned,
        getCurrentIdentity: () => pinned,
        maxRetries: 2,
        initialDelayMs: 20,
        maxDelayMs: 40,
        classify: (cause) =>
          ['EBUSY', 'EAGAIN'].includes(String(nativeCode(cause)))
            ? { kind: 'transient' }
            : { kind: 'terminal' },
      },
      operation: async ({ attempt }) => {
        if (attempt > 1) {
          const resolved = await realpath(named)
          if (
            path.relative(target, resolved) !== '' ||
            !identity(rootStat, await stat(root, { bigint: true }))
          )
            throw denied()
          const current = await stat(resolved, { bigint: true })
          if (!current.isFile() || !identity(current, seen) || version(current) !== token) throw changed()
          signal.throwIfAborted()
        }
        return open(target, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
      },
    })
    if (opened.status !== 'succeeded') {
      signal.throwIfAborted()
      if (opened.status === 'failed' && opened.reason === 'control-error') throw opened.error
      throw opened.lastFailure?.error ?? changed()
    }
    const handle = opened.value
    let primary: unknown,
      failed = false
    try {
      const verify = async () => {
        const actual = await handle.stat({ bigint: true }),
          resolved = await realpath(named)
        if (
          !inside(root, resolved) ||
          path.relative(target, resolved) !== '' ||
          !identity(rootStat, await stat(root, { bigint: true }))
        )
          throw denied()
        const current = await stat(resolved, { bigint: true })
        if (
          !actual.isFile() ||
          !identity(actual, seen) ||
          !identity(current, actual) ||
          version(actual) !== token ||
          version(current) !== token
        )
          throw changed()
        signal.throwIfAborted()
      }
      await verify()
      const result = await visit(handle, total, token, opened.attempts, target)
      await verify()
      return result
    } catch (cause) {
      primary = cause
      failed = true
      throw cause
    } finally {
      try {
        await handle.close()
      } catch (cause) {
        throw Object.assign(
          new Error('Could not close the workspace file', {
            cause: failed ? new AggregateError([primary, cause]) : cause,
          }),
          { code: 'FILE_CLOSE_FAILED' },
        )
      }
    }
  }
}

export async function workspaceFileReader(
  workspace: string,
  original?: WorkspaceIdentity,
  { physical = false } = {},
) {
  const withFile = await workspaceAccess(workspace, original)
  return async function read(args: Readonly<Record<string, unknown>>, signal: AbortSignal) {
    const { path: requested, offset = 0, maxBytes = 16 * 1024, version: expected } = args
    if (
      Object.keys(args).some((k) => !['path', 'offset', 'maxBytes', 'version', 'inline'].includes(k)) ||
      (args.inline !== undefined && typeof args.inline !== 'boolean') ||
      typeof requested !== 'string' ||
      !requested ||
      requested.includes('\0') ||
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      typeof maxBytes !== 'number' ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 4 ||
      maxBytes > MAX_PAGE ||
      (expected !== undefined && (typeof expected !== 'string' || !/^([a-f0-9]{64})$/.test(expected)))
    )
      throw invalid()
    return withFile(requested, expected, physical, signal, async (handle, total, token, openAttempts) => {
      if (offset > total) throw invalid()
      const length = Math.min(total - offset, maxBytes)
      const content = await readPage(handle, offset, length, offset + length === total, signal)
      const next = offset + Buffer.byteLength(content)
      return {
        path: requested,
        offset,
        totalBytes: total,
        ...(openAttempts > 1 && { openAttempts }),
        version: token,
        content,
        ...(next < total && { nextOffset: next }),
      }
    })
  }
}

/** Bounded binary previews for the operator. Never mounted as a session tool. */
export async function workspaceFileByteReader(workspace: string, original?: WorkspaceIdentity) {
  const withFile = await workspaceAccess(workspace, original)
  return async function read(args: Readonly<Record<string, unknown>>, signal: AbortSignal) {
    signal.throwIfAborted()
    const { path: requested, version: expected } = args ?? {}
    if (
      typeof requested !== 'string' || !requested || requested.includes('\0') ||
      Object.keys(args).some(k => k !== 'path' && k !== 'version') ||
      (expected !== undefined && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)))
    ) throw new ReadRefusal('INVALID_READ_ARGUMENTS', 'Expected a path and optional workspace file version.')
    return withFile(requested, expected, false, signal, async (handle, totalBytes, version) => ({
      path: requested,
      version,
      totalBytes,
      content: await readPreviewBytes(requested, totalBytes, signal, target => readInto(handle, 0, target, signal)),
    }))
  }
}

/** Resolve an existing physical item for a host gesture without reading its contents. */
export async function workspaceItem(
  workspace: string,
  original: WorkspaceIdentity,
  args: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const { path: requested, kind, version: expected } = args ?? {}
  if (
    typeof requested !== 'string' || !requested || (kind !== 'file' && kind !== 'folder') ||
    Object.keys(args).some(k => !['path', 'kind', 'version'].includes(k)) ||
    (expected !== undefined && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)))
  ) throw new ReadRefusal('INVALID_READ_ARGUMENTS', 'Expected a workspace file or folder and an optional version.')
  const relative = kind === 'folder' ? requested.replace(/\/$/, '') : requested
  checkPhysicalName(relative)
  const root = await realpath(workspace)
  if (kind === 'folder') {
    const item = await existingFolder(root, original, relative, signal)
    if (expected !== undefined && expected !== item.version) throw changed()
    return { ...item, kind: 'folder' as const }
  }
  const withFile = await workspaceAccess(root, original)
  return withFile(relative, expected, true, signal, async (handle, _total, version, _attempts, target) => {
    const current = await handle.stat({ bigint: true })
    if (current.nlink !== 1n || current.dev !== original.dev) throw denied()
    return { path: target, kind: 'file' as const, version }
  })
}

export async function workspaceSearchSource(
  workspace: string,
  original: WorkspaceIdentity,
  gitNames: Parameters<typeof workingFileNames>[1],
  signal: AbortSignal,
) {
  const names = await workingFileNames(workspace, gitNames, signal, original)
  const withFile = await workspaceAccess(workspace, original)
  return {
    ...names,
    async visit(paths: string[], sink: ContentSink, signal: AbortSignal) {
      const buffer = Buffer.allocUnsafe(128 * 1024)
      for (const name of paths) {
        if (sink.done()) break
        signal.throwIfAborted()
        try {
          await withFile(name, undefined, true, signal, async (handle, size, version) => {
            if (sink.begin(name, version, size) === false) return
            let offset = 0
            while (offset < size) {
              signal.throwIfAborted()
              const { bytesRead } = await handle.read(
                buffer,
                0,
                Math.min(buffer.length, size - offset),
                offset,
              )
              if (!bytesRead) throw changed()
              if (!sink.data(buffer.subarray(0, bytesRead))) break
              offset += bytesRead
            }
          })
        } catch (cause) {
          signal.throwIfAborted()
          const code = nativeCode(cause)
          if (
            code === 'FILE_CHANGED' ||
            code === 'WORKSPACE_PATH_DENIED' ||
            code === 'ENOENT' ||
            code === 'ENOTDIR' ||
            code === 'NOT_A_FILE'
          )
            sink.skip(name, 'changed')
          else if (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY') sink.skip(name, 'unreadable')
          else throw cause
          continue
        }
        sink.end()
      }
      const current = await realpath(workspace)
      if (path.relative(workspace, current) || !identity(original, await stat(current, { bigint: true })))
        throw changed()
    },
  }
}

/** Trusted public definition for the pure read-only workspace read_file tool. */
export const workspaceReadFileDefinition = Object.freeze({
  name: 'read_file',
  description: 'Read a workspace UTF-8 file. Start with path only. Leave version unset (null on strict calls). For another page use nextOffset and the returned version.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      offset: { type: 'integer', minimum: 0 },
      maxBytes: { type: 'integer', minimum: 4, maximum: MAX_PAGE },
      version: { type: 'string' },
      inline: {
        type: 'boolean',
        description: 'Send this page verbatim when the task needs all its text.',
      },
    },
    required: ['path'],
    additionalProperties: false,
  },
} as const)

export async function workspaceReadTool(
  workspace: string,
  original?: WorkspaceIdentity,
): Promise<SessionTool> {
  const read = await workspaceFileReader(workspace, original)
  return {
    requiresLiveAdmission: false,
    effect: 'read',
    // Audited: immutable workspace/identity closure, fresh read-only handle per
    // call closed in finally, no shared mutable cache, abort signal respected.
    concurrencySafe: true,
    definition: workspaceReadFileDefinition,
    async execute(args, { signal }) {
      signal.throwIfAborted()
      try {
        return {
          content: JSON.stringify(await read(args, signal)),
          ...(args.inline === true && { inline: true }),
        }
      } catch (cause) {
        const failure = readFailure(cause)
        if (failure) return failure
        throw cause
      }
    },
  }
}

function readFailure(cause: unknown) {
  if (cause instanceof ReadRefusal) return { errorCode: cause.code, content: cause.message }
  switch (nativeCode(cause)) {
    case 'ENOENT':
    case 'ENOTDIR':
      return { errorCode: 'FILE_NOT_FOUND', content: 'File not found in this workspace.' }
    case 'EACCES':
    case 'EPERM':
      return {
        errorCode: 'FILE_ACCESS_DENIED',
        content: 'Permission to read the requested file was denied.',
      }
  }
}

export async function workspaceBatchReadTool(
  workspace: string,
  original?: WorkspaceIdentity,
): Promise<SessionTool> {
  const bound = original && { dev: original.dev, ino: original.ino, excludedRoots: original.excludedRoots?.slice() }
  const read = await workspaceFileReader(workspace, bound, { physical: true })
  return batchReadTool(read, readFailure)
}

export function workspaceEditTools(
  workspace: string,
  original: WorkspaceIdentity,
  reviewedFile?: (path: string, version: string, ctx: ToolContext) => { content: string; totalBytes: number } | undefined,
  authorizeWrite?: (ctx: ToolContext, phase: WorkspaceWritePhase, path: string) => boolean | Promise<boolean>,
): SessionTool[] {
  const root = path.resolve(workspace),
    bound = { dev: original.dev, ino: original.ino, excludedRoots: original.excludedRoots?.slice() }
  function tool(
    name: string,
    description: string,
    fields: string[],
    descriptions: Readonly<Record<string, string>> = {},
  ): SessionTool {
    return {
      effect: 'write',
      confirmEachCall: true,
      requiresLiveAdmission: true,
      definition: {
        name,
        description,
        inputSchema: {
          type: 'object',
          properties: Object.fromEntries(
            fields.map((key) => {
              const description = descriptions[key]
              return [key, { type: 'string', ...(description ? { description } : {}) }]
            }),
          ),
          required: fields,
          additionalProperties: false,
        },
      },
      execute(args, ctx) {
        return changeWorkspaceFile(root, bound, name === 'create_workspace_file', args, ctx.signal,
          reviewedFile && ((file, version) => reviewedFile(file, version, ctx)),
          authorizeWrite && ((phase, path) => authorizeWrite(ctx, phase, path)))
      },
    }
  }
  return [
    tool(
      'create_workspace_file',
      'Create a new UTF-8 file (up to 2 MiB). Use a path relative to the workspace root with / separators; missing parent directories inside the workspace are created automatically. Existing files and directories are never overwritten.',
      ['path', 'content'],
      {
        path: 'Workspace-relative file path using forward slashes (/), such as src/new.ts. Missing parent directories are created inside the workspace.',
        content: 'UTF-8 file content; may be empty.',
      },
    ),
    tool(
      'edit_workspace_file',
      'Replace one unique nonempty oldText in a workspace UTF-8 file (up to 2 MiB). Exact matches win. Only if absent, try uniform LF/CRLF equivalence and keep the matched newline style. Use a relative path with / and the version from read_file. An empty newText deletes the match.',
      ['path', 'version', 'oldText', 'newText'],
    ),
  ]
}
