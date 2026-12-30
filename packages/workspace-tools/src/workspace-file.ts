import { createHash, randomUUID } from 'node:crypto'
import { constants, lstatSync, readdirSync, type BigIntStats } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { ToolOutput } from '@ih-neo/contracts'

export type WorkspaceIdentity = Pick<BigIntStats, 'dev' | 'ino'> & {
  /** Absolute host-private paths inside the workspace. Never supplied by a model. */
  readonly excludedRoots?: readonly string[]
}
type Identity = WorkspaceIdentity

export function excludedPath(identity: WorkspaceIdentity | undefined, file: string): boolean {
  return identity?.excludedRoots?.some((root) => {
    const relative = path.relative(root, file)
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
  }) ?? false
}

export function identity(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino
}
export function version(s: BigIntStats): string {
  return createHash('sha256').update([s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')).digest('hex')
}
export function nativeCode(e: unknown): unknown {
  return e && typeof e === 'object' && 'code' in e ? e.code : undefined
}

const MAX_BYTES = 2 * 1024 * 1024
const busy = new Set<string>()
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i
const metadata = /^(?:\.git|\.hg|\.svn|_svn|\.bzr|_darcs|\.jj|\.pijul|\.sl|cvs)$/i
const protectedName = (part: string) =>
  /^\.ih-edit-[a-z0-9]{6}$/i.test(part) ||
  metadata.test(part.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, ''))
const folded = (name: string) => name.normalize('NFC').toLowerCase()

class Refusal extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}
const invalid = () => new Refusal('INVALID_WRITE_ARGUMENTS', 'Supply the required string arguments only.')
const denied = () =>
  new Refusal(
    'WORKSPACE_PATH_DENIED',
    'Use a relative file path inside this physical workspace, without traversal, links, or reserved names.',
  )
const parentNotDirectory = (parent: string) =>
  new Refusal(
    'WORKSPACE_PARENT_NOT_DIRECTORY',
    `Cannot create the file because workspace parent "${parent}" is not a directory. Choose another path or move the blocking entry.`,
  )
const changed = () => new Refusal('FILE_CHANGED', 'The file changed. Read it again before editing.')
const fileBusy = () => new Refusal('FILE_BUSY', 'Another workspace write is in progress for this file.')
const exists = () => new Refusal('FILE_EXISTS', 'The requested path is already occupied.')
const tooLarge = () => new Refusal('FILE_TOO_LARGE', 'Workspace edits support files up to 2 MiB.')
const notText = () => new Refusal('NOT_A_TEXT_FILE', 'Expected valid UTF-8 text without NUL characters.')

function text(value: unknown): string {
  if (typeof value !== 'string') throw invalid()
  if (value.length > MAX_BYTES || Buffer.byteLength(value) > MAX_BYTES) throw tooLarge()
  if (/[\0\ud800-\udfff]/u.test(value)) throw notText()
  return value
}

type ReviewedFile = (path: string, version: string) => { content: string; totalBytes: number } | undefined
type Request = { path: string } & (
  | { content: string }
  | { version: string; oldText: string; newText: string; reviewedFile?: ReviewedFile }
)
export function checkPhysicalName(name: string) {
  if (
    name.length > 4096 ||
    /[\\:<>"|?*\x00-\x1f\x7f\ud800-\udfff]/u.test(name) ||
    name
      .split('/')
      .some(
        (part) =>
          !part || /[. ]$/.test(part) || device.test(part) || protectedName(part) || /~\d+(?:\.|$)/.test(part),
      )
  )
    throw denied()
}

function request(create: boolean, args: Readonly<Record<string, unknown>>): Request {
  const fields = create ? ['path', 'content'] : ['path', 'version', 'oldText', 'newText']
  if (
    !args ||
    Object.keys(args).length !== fields.length ||
    !fields.every((field) => Object.hasOwn(args, field)) ||
    typeof args.path !== 'string'
  )
    throw invalid()
  const name = args.path
  checkPhysicalName(name)
  if (create) return { path: name, content: text(args.content) }
  if (typeof args.version !== 'string' || !/^[a-f0-9]{64}$/.test(args.version)) throw invalid()
  const oldText = text(args.oldText),
    newText = text(args.newText)
  if (!oldText) throw invalid()
  if (oldText === newText) throw new Refusal('NO_CHANGE', 'Supply different replacement text.')
  return { path: name, version: args.version, oldText, newText }
}

const fingerprint = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
type EditProof = { offset: number; original: string }

// One uniform replacement style only. Mixed endings and bare carriage returns
// have no equivalent, so they can only ever match exactly.
function newlineEquivalent(value: string) {
  if (!value.includes('\n')) return undefined
  if (!value.includes('\r')) return value.replaceAll('\n', '\r\n')
  if (/[\r\n]/.test(value.replaceAll('\r\n', ''))) return undefined
  return value.replaceAll('\r\n', '\n')
}

// Normalize only when the match itself needed a newline conversion. Exact
// edits (including deliberate line-ending changes) remain literal.
function replacementFor(oldText: string, matched: string, newText: string) {
  if (matched === oldText || matched.includes('\r\n') === newText.includes('\r\n')) return newText
  return newlineEquivalent(newText) ?? newText
}

function replace(bytes: Buffer, oldText: string, newText: string) {
  let source: string
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw notText()
  }
  if (source.includes('\0')) throw notText()
  let at = source.indexOf(oldText)
  let matched = oldText
  if (at < 0) {
    // Exact text wins. Retry once with the other uniform newline style only
    // when the supplied text does not occur literally anywhere in the file.
    const equivalent = newlineEquivalent(oldText)
    if (equivalent) {
      matched = equivalent
      at = source.indexOf(equivalent)
    }
  }
  if (at < 0) throw new Refusal('EDIT_NOT_FOUND', 'The original text does not match.')
  if (source.indexOf(matched, at + 1) !== -1)
    throw new Refusal('AMBIGUOUS_EDIT', 'Supply original text that occurs exactly once.')
  const next = source.slice(0, at) + replacementFor(oldText, matched, newText) + source.slice(at + matched.length)
  if (next === source) throw new Refusal('NO_CHANGE', 'Supply different replacement text.')
  // The 1-based line of the replaced span in the file as it was read. Diffs
  // show this line so a review can find the edit in the saved file.
  const line = source.slice(0, at).split('\n').length
  return { text: text(next), line, offset: at }
}

type CreatedDirectory = { path: string; info: BigIntStats; parentDepth: number }
export type WorkspaceWritePhase = 'mkdir' | 'capture' | 'publish'
type AuthorizeWrite = (phase: WorkspaceWritePhase, file: string) => boolean | Promise<boolean>

// Pin every directory, including the supplied root. Re-check the chain before publishing or removing a name.
function location(
  root: string, original: Identity, relative: string, pinned?: readonly Identity[], authorizeWrite?: AuthorizeWrite,
) {
  const parts = relative.split('/'),
    parents: Identity[] = pinned ? [...pinned] : [original]
  const file = path.join(root, relative)
  if (excludedPath(original, file)) throw denied()
  // A prior tool approval does not prove that this executor still owns the
  // operation after staging. Restoration and cleanup must remain possible if
  // the original execution generation is revoked during publication.
  async function authorize(phase: WorkspaceWritePhase, signal: AbortSignal) {
    signal.throwIfAborted()
    try {
      if (await authorizeWrite?.(phase, relative) === true) return
    } catch { /* An unavailable host cannot authorize a new mutation. */ }
    throw new Refusal('TOOL_CANCELLED_BEFORE_DISPATCH', 'Workspace write authority could not be confirmed.')
  }
  // The authorization lookup may have waited for a different process. Check
  // the pinned chain once more without yielding between the answer and mutation.
  function recheckParents() {
    let dir = root
    for (const [i, parent] of parents.entries()) {
      const current = lstatSync(dir, { bigint: true })
      if (!current.isDirectory() || current.isSymbolicLink() || !identity(current, parent)) throw denied()
      dir = path.join(dir, parts[i]!)
    }
  }
  async function physical(dir: string, expected?: Identity) {
    const current = await lstat(dir, { bigint: true })
    if (
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      current.dev !== original.dev ||
      (expected && !identity(current, expected)) ||
      (await realpath(dir)) !== dir
    )
      throw denied()
    return current
  }
  async function noAlias(dir: string, part: string) {
    const key = folded(part)
    if ((await readdir(dir)).some((entry) => entry !== part && folded(entry) === key)) throw denied()
  }
  async function verifyChain(count: number, checkNames: boolean, signal?: AbortSignal) {
    let dir = root
    for (let i = 0; i < count; i++) {
      const part = parts[i]!
      signal?.throwIfAborted()
      const current = await physical(dir, parents[i])
      parents[i] ??= current
      if (checkNames) await noAlias(dir, part)
      dir = path.join(dir, part)
    }
  }
  async function verify(checkNames: boolean, signal?: AbortSignal) {
    await verifyChain(parts.length, checkNames, signal)
  }
  // Walk and pin parents without recursive mkdir. Each new component is added
  // beneath an already verified physical parent and then pinned by identity.
  async function ensureParents(signal: AbortSignal, created: CreatedDirectory[]) {
    let dir = root
    for (const [i, part] of parts.slice(0, -1).entries()) {
      signal.throwIfAborted()
      const parent = await physical(dir, parents[i])
      parents[i] ??= parent
      await noAlias(dir, part)
      const next = path.join(dir, part)
      let entry: BigIntStats | undefined
      try {
        entry = await lstat(next, { bigint: true })
      } catch (cause) {
        if (nativeCode(cause) !== 'ENOENT') throw cause
      }
      if (!entry) {
        if (parents[i + 1]) throw changed()
        signal.throwIfAborted()
        await physical(dir, parents[i])
        if (authorizeWrite) {
          await authorize('mkdir', signal)
          recheckParents()
        }
        signal.throwIfAborted()
        let createdHere = false
        try {
          await mkdir(next)
          createdHere = true
        } catch (cause) {
          if (nativeCode(cause) !== 'EEXIST') throw cause
        }
        if (createdHere) {
          const current = await lstat(next, { bigint: true })
          if (
            !current.isDirectory() ||
            current.isSymbolicLink() ||
            current.dev !== original.dev ||
            (await realpath(next)) !== next
          )
            throw denied()
          parents[i + 1] = current
          created.push({ path: next, info: current, parentDepth: i + 1 })
          signal.throwIfAborted()
          dir = next
          continue
        }
        try {
          entry = await lstat(next, { bigint: true })
        } catch (cause) {
          if (nativeCode(cause) === 'ENOENT') throw denied()
          throw cause
        }
      }
      if (entry.isSymbolicLink()) throw denied()
      if (!entry.isDirectory()) throw parentNotDirectory(parts.slice(0, i + 1).join('/'))
      if (
        entry.dev !== original.dev ||
        (parents[i + 1] && !identity(entry, parents[i + 1]!)) ||
        (await realpath(next)) !== next
      )
        throw denied()
      parents[i + 1] = entry
      dir = next
    }
  }
  // Remove only the empty directories this call created, deepest first. A
  // changed identity, an occupied directory, or a broken parent chain stops
  // cleanup so competing or user-created entries are left untouched.
  async function cleanupParents(created: CreatedDirectory[]) {
    for (let i = created.length - 1; i >= 0; i--) {
      const item = created[i]!
      try {
        await verifyChain(item.parentDepth, false)
        const current = await lstat(item.path, { bigint: true })
        if (
          !current.isDirectory() ||
          current.isSymbolicLink() ||
          current.dev !== original.dev ||
          !identity(current, item.info) ||
          (await realpath(item.path)) !== item.path
        )
          return
        await rmdir(item.path)
      } catch (cause) {
        if (nativeCode(cause) === 'ENOENT') continue
        return
      }
    }
  }
  return { root, file, verify, physical, ensureParents, cleanupParents, recheckParents, authorize: authorizeWrite && authorize }
}

/** Verify the existing parent chain and the folder itself without enumerating or creating entries. */
export async function existingFolder(root: string, original: WorkspaceIdentity, relative: string, signal: AbortSignal) {
  const target = location(root, original, relative)
  await target.verify(false, signal)
  const before = await target.physical(target.file)
  await target.verify(false, signal)
  const current = await target.physical(target.file, before)
  signal.throwIfAborted()
  return { path: target.file, version: version(current) }
}

async function singleFile(file: string, dev: bigint) {
  const info = await lstat(file, { bigint: true })
  if (!info.isFile() || info.dev !== dev || info.nlink !== 1n || (await realpath(file)) !== file)
    throw denied()
  return info
}

async function regular(file: string, dev: bigint) {
  const info = await singleFile(file, dev)
  if (info.size > BigInt(MAX_BYTES)) throw tooLarge()
  return info
}

function stable(current: BigIntStats, expected: BigIntStats) {
  return (
    current.isFile() &&
    current.nlink === 1n &&
    current.mode === expected.mode &&
    version(current) === version(expected)
  )
}

async function contents(file: string, info: BigIntStats, signal?: AbortSignal, flags = constants.O_RDONLY) {
  const handle = await open(file, flags | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!stable(await handle.stat({ bigint: true }), info)) throw changed()
    const bytes = Buffer.alloc(Number(info.size))
    for (let offset = 0; offset < bytes.length; ) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw changed()
      offset += bytesRead
    }
    if (
      !stable(await handle.stat({ bigint: true }), info) ||
      !stable(await lstat(file, { bigint: true }), info)
    )
      throw changed()
    return bytes
  } finally {
    await handle.close()
  }
}

type Original = { info: BigIntStats; bytes: Buffer }
// This branch is never accepted by request() or exposed to a model tool.
type Restoration = { path: string; version: string; restoredBytes: Buffer; reviewedBytes: Buffer }

async function prepare(
  file: string,
  dev: bigint,
  input: Request | Restoration,
  signal: AbortSignal,
): Promise<{ before?: Original; data: Buffer; line?: number; proof?: EditProof }> {
  if ('content' in input) {
    try {
      await lstat(file)
    } catch (cause) {
      if (nativeCode(cause) === 'ENOENT') return { data: Buffer.from(input.content) }
      throw cause
    }
    throw exists()
  }
  const before = await regular(file, dev)
  if (version(before) !== input.version) {
    // Supply version evidence even if the host has no earlier committed read.
    const error = changed()
    error.message += '\n-version ' + input.version + '\n+version ' + version(before)
    throw error
  }
  if ((before.mode & 0o7000n) || !(before.mode & 0o222n)) throw denied()
  // Require write access to the original even when the directory permits replacing a read-only file.
  const source = await contents(file, before, signal, constants.O_RDWR)
  if ('restoredBytes' in input) {
    if (!source.equals(input.reviewedBytes)) throw changed()
    return { before: { info: before, bytes: source }, data: input.restoredBytes }
  }
  const replaced = replace(source, input.oldText, input.newText)
  return {
    before: { info: before, bytes: source },
    data: Buffer.from(replaced.text),
    line: replaced.line,
    proof: { offset: replaced.offset, original: fingerprint(source) },
  }
}

function failure(cause: unknown, signal: AbortSignal, uncertain = false, recoveryPath?: string): ToolOutput {
  if (uncertain || recoveryPath)
    return {
      errorCode: signal.aborted ? 'TOOL_CANCELLED_OUTCOME_UNKNOWN' : 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
      outcomeUnknown: true,
      content: recoveryPath
        ? JSON.stringify({
            status: 'outcome-unknown',
            recoveryPath,
            message: 'Recovery or cleanup was blocked. Check both the target and recoveryPath before retrying.',
          })
        : 'Could not confirm the workspace write or cleanup. Inspect the workspace before retrying.',
    }
  if (signal.aborted)
    return { errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH', content: 'Cancelled before publishing the file.' }
  if (cause instanceof Refusal) return { errorCode: cause.code, content: cause.message }
  switch (nativeCode(cause)) {
    case 'ENOENT':
    case 'ENOTDIR':
      return { errorCode: 'FILE_NOT_FOUND', content: 'The file or an existing parent directory is no longer available.' }
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return {
        errorCode: 'FILE_ACCESS_DENIED',
        content: 'Permission to write this file or create its parent directories was denied. Check the parent directory permissions or choose another workspace path.',
      }
    default:
      return { errorCode: 'FILE_WRITE_FAILED', content: 'Could not prepare the workspace file or its parent directories.' }
  }
}

// Moving an entry can change ctime. Compare everything else and the actual bytes, then pin the new ctime.
async function checkOriginal(name: string, current: BigIntStats, original: Original) {
  const { info, bytes } = original
  if (
    !identity(info, current) ||
    info.size !== current.size ||
    info.mtimeNs !== current.mtimeNs ||
    info.mode !== current.mode ||
    info.uid !== current.uid ||
    info.gid !== current.gid ||
    !(await contents(name, current)).equals(bytes)
  )
    throw changed()
}

// Only rename into our own private directory. The original basename identifies the target after a crash.
function recoverySlot(dir: string, target: ReturnType<typeof location>, before: Original) {
  const saved = path.join(dir, path.basename(target.file))
  let owner: BigIntStats | undefined,
    captured: BigIntStats | undefined,
    state: 'empty' | 'moving' | 'moved' = 'empty'

  async function verify() {
    await target.verify(false)
    const current = await lstat(dir, { bigint: true })
    if (
      !owner ||
      !current.isDirectory() ||
      current.dev !== before.info.dev ||
      !identity(current, owner) ||
      (await realpath(dir)) !== dir
    )
      throw denied()
  }

  async function pin() {
    owner = await lstat(dir, { bigint: true })
    await verify()
  }

  async function prepare(temporary: string, own: Identity) {
    await pin()
    if (!identity(own, await regular(temporary, before.info.dev))) throw denied()
    // Find out whether no-replace publication and recovery are supported before displacing any user data.
    const probe = path.join(dir, path.basename(temporary))
    await link(temporary, probe)
    await verify()
    const current = await lstat(probe, { bigint: true })
    if (!current.isFile() || current.nlink !== 2n || !identity(current, own)) throw denied()
    await unlink(probe)
  }

  async function capture(signal: AbortSignal) {
    await verify()
    if ((await readdir(dir)).length) throw denied()
    if (!stable(await lstat(target.file, { bigint: true }), before.info)) throw changed()
    if (target.authorize) {
      await target.authorize('capture', signal)
      target.recheckParents()
      const slot = lstatSync(dir, { bigint: true })
      if (!owner || !slot.isDirectory() || !identity(owner, slot) || readdirSync(dir).length) throw denied()
      if (!stable(lstatSync(target.file, { bigint: true }), before.info)) throw changed()
    }
    signal.throwIfAborted()
    state = 'moving'
    await rename(target.file, saved)
    state = 'moved'
    await verify()
    captured = await singleFile(saved, before.info.dev)
    await checkOriginal(saved, captured, before)
  }

  async function discard(published?: BigIntStats) {
    await verify()
    const current = await singleFile(saved, before.info.dev)
    if (!captured || !stable(current, captured)) throw changed()
    await checkOriginal(saved, current, before)
    if (published) {
      if (!stable(await lstat(target.file, { bigint: true }), published)) throw changed()
    } else {
      try {
        await lstat(target.file)
        throw changed()
      } catch (cause) {
        if (nativeCode(cause) !== 'ENOENT') throw cause
      }
    }
    if (!stable(await lstat(saved, { bigint: true }), current)) throw changed()
    await unlink(saved)
    state = 'empty'
  }

  async function restore() {
    let actual: BigIntStats
    try {
      actual = await singleFile(saved, before.info.dev)
    } catch (cause) {
      if (state === 'moving' && nativeCode(cause) === 'ENOENT') {
        if (identity(before.info, await singleFile(target.file, before.info.dev))) return
      }
      throw cause
    }
    // On an unacknowledged move only the known original can be attributed to this call.
    if (!identity(actual, captured ?? before.info)) throw denied()
    await target.verify(true)
    // Do not even try to restore a changed slot. link itself enforces absence at the destination.
    if (!identity(actual, await singleFile(saved, before.info.dev))) throw denied()
    await link(saved, target.file)
    await verify()
    const restored = await lstat(target.file, { bigint: true }),
      retained = await lstat(saved, { bigint: true })
    if (
      !restored.isFile() ||
      restored.nlink !== 2n ||
      !identity(restored, actual) ||
      !identity(retained, actual)
    )
      throw changed()
    await unlink(saved)
    if (!identity(actual, await singleFile(target.file, before.info.dev))) throw changed()
  }

  async function close() {
    await verify()
    if (state !== 'empty') {
      await restore()
      state = 'empty'
      await verify()
    }
    await rmdir(dir)
  }

  function recheckCaptured() {
    if (!captured || !stable(lstatSync(saved, { bigint: true }), captured)) throw changed()
  }
  return { prepare, pin, capture, discard, close, recheckCaptured, retained: () => (state === 'empty' ? dir : saved) }
}

async function publish(
  root: string,
  original: Identity,
  input: Request | Restoration,
  signal: AbortSignal,
  target = location(root, original, input.path),
  createMode = 0o600,
) {
  const { file, verify } = target
  const created: CreatedDirectory[] = []
  const temporary = path.join(path.dirname(file), '.ih-' + randomUUID() + '.tmp')
  let pending = false,
    dispatched = false,
    unconfirmed = false,
    result: ToolOutput,
    recovery: ReturnType<typeof recoverySlot> | undefined,
    reviewed: Buffer | undefined
  try {
    if ('content' in input) await target.ensureParents(signal, created)
    await verify(true, signal)
    const { before, data, line, proof } = await prepare(file, original.dev, input, signal)
    reviewed = before?.bytes
    await verify(false, signal)
    signal.throwIfAborted()
    const handle = await open(temporary, 'wx', before ? 0o600 : createMode)
    pending = true
    let own: BigIntStats | undefined
    try {
      try {
        own = await handle.stat({ bigint: true })
        await verify(false, signal)
        if (
          !identity(own, await regular(temporary, original.dev)) ||
          (before && (before.info.uid !== own.uid || before.info.gid !== own.gid))
        )
          throw denied()
        await handle.writeFile(data, { signal })
        if (before) await handle.chmod(Number(before.info.mode & 0o777n))
        await handle.sync()
      } finally {
        await handle.close()
      }
      if (before) {
        await verify(false, signal)
        if (!stable(await lstat(file, { bigint: true }), before.info)) throw changed()
        const dir = await mkdtemp(path.join(path.dirname(file), '.ih-edit-'))
        recovery = recoverySlot(dir, target, before)
        await recovery.prepare(temporary, own)
      }
      const staged = await regular(temporary, original.dev)
      if (
        !identity(own, staged) ||
        (before && staged.mode !== before.info.mode) ||
        !(await contents(temporary, staged, signal)).equals(data)
      )
        throw changed()
      await verify(true, signal)
      await recovery?.capture(signal)
      if (recovery) await verify(true, signal)
      if (!stable(await lstat(temporary, { bigint: true }), staged)) throw changed()
      if (target.authorize) {
        await target.authorize('publish', signal)
        signal.throwIfAborted()
        target.recheckParents()
        recovery?.recheckCaptured()
        if (!stable(lstatSync(temporary, { bigint: true }), staged)) throw changed()
      }
      signal.throwIfAborted()
      // Once dispatched, finish observing the result even if cancellation arrives. Never replay a write.
      dispatched = true
      try {
        await link(temporary, file)
      } catch (cause) {
        if (nativeCode(cause) === 'EEXIST') {
          dispatched = false
          throw before ? changed() : exists()
        }
        // The link may already exist. Verify it before deciding whether the displaced file is still needed.
        unconfirmed = true
      }
    } finally {
      if (pending) {
        await verify(false)
        const current = await lstat(temporary, { bigint: true })
        if (!own || !current.isFile() || !identity(own, current)) throw denied()
        await unlink(temporary)
        pending = false
      }
    }
    await verify(false)
    const after = await regular(file, original.dev)
    if (
      !identity(own, after) ||
      (before && before.info.mode !== after.mode) ||
      !(await contents(file, after)).equals(data)
    )
      throw changed()
    await recovery?.discard(after)
    result = unconfirmed
      ? failure(undefined, signal, true)
      : {
          content: JSON.stringify({
            path: input.path,
            version: version(after),
            totalBytes: Number(after.size),
            ...(line !== undefined && { line }),
            ...(proof && { restore: proof }),
          }),
        }
  } catch (cause) {
    result = failure(cause, signal, dispatched || pending)
  }
  if (recovery) {
    try {
      await recovery.close()
    } catch (cause) {
      const relative = path.relative(root, recovery.retained()).split(path.sep).join('/')
      return failure(cause, signal, true, relative)
    }
  }
  if (created.length && result.errorCode && !result.outcomeUnknown) await target.cleanupParents(created)
  if (result.errorCode === 'FILE_CHANGED' && 'oldText' in input) {
    try {
      let truncated = false
      if (!reviewed) {
        const page = input.reviewedFile?.(input.path, input.version)
        if (!page || !Number.isSafeInteger(page.totalBytes) || Buffer.byteLength(page.content) > 65536) return result
        reviewed = Buffer.from(text(page.content))
        if (reviewed.length > page.totalBytes) return result
        truncated = reviewed.length < page.totalBytes
      }
      // Only show a verified, bounded excerpt. Never follow a replacement link
      // or turn failure to inspect the conflict into permission to retry.
      await verify(true, signal)
      const current = await contents(file, await regular(file, original.dev), signal)
      await verify(true, signal)
      const observed = truncated && current.length > reviewed.length
        ? Buffer.from(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
          .decode(current.subarray(0, reviewed.length), { stream: true }))
        : current
      const diff = workspaceConflictDiff(reviewed, observed)
      if (diff || truncated) return {
        ...result,
        content: [result.content, diff, truncated && 'Truncated view. Only the previously read prefix was compared.']
          .filter(Boolean).join('\n'),
      }
    } catch {
      // The version refusal still applies if the new occupant cannot be read.
    }
  }
  return result
}

/** First differing text line, without unchanged lines or unrelated file data. */
export function workspaceConflictDiff(reviewed: Buffer | null, current: Buffer | null): string | undefined {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  try {
    const before = reviewed && text(decoder.decode(reviewed))
    const after = current && text(decoder.decode(current))
    if (before === after) return
    const first = before ?? '', second = after ?? ''
    let offset = 0, line = 1, start = 0
    while (offset < first.length && first[offset] === second[offset]) {
      if (first[offset++] === '\n') {
        line++
        start = offset
      }
    }
    const excerpt = (s: string | null) => {
      if (s === null) return '(absent)'
      const newline = s.indexOf('\n', start)
      const end = newline === -1 ? s.length : newline + 1
      const from = Math.max(start, offset - 100)
      const to = Math.min(end, from + 240)
      const snippet = Buffer.from(s.slice(from, to)).toString('utf8')
      const safe = snippet.replace(/[\x00-\x1f\x7f]/g, (ch) => JSON.stringify(ch).slice(1, -1))
      return (from > start ? '…' : '') + safe + (to < end ? '…' : '')
    }
    return '@@ -' + line + ' +' + line + ' @@\n-' + excerpt(before) + '\n+' + excerpt(after)
  } catch {
    return
  }
}

/** Host-only, byte-exact publication for an already reviewed text change. */
export async function publishWorkspaceFile(
  workspace: string,
  change: {
    path: string
    /** Physical ancestors from the workspace root to the deepest existing parent. */
    parents: readonly Identity[]
    before: { info: BigIntStats; bytes: Buffer } | null
    after: Buffer | null
    executable?: boolean
  },
  signal: AbortSignal,
): Promise<ToolOutput> {
  try {
    signal.throwIfAborted()
    const root = path.resolve(workspace)
    if (root.split(path.sep).some(protectedName)) throw denied()
    const relative = request(true, { path: change.path, content: '' }).path
    const parents = change.parents.map(({ dev, ino }) => ({ dev, ino }))
    const original = parents[0]
    if (!original || parents.length > relative.split('/').length) throw invalid()
    const target = location(root, original, relative, parents)
    const key = folded(target.file)
    if (busy.has(key)) throw fileBusy()
    busy.add(key)
    try {
      const decode = (bytes: Buffer) => {
        if (!Buffer.isBuffer(bytes) || bytes.length > MAX_BYTES) throw invalid()
        return text(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
      }
      const { before, after } = change
      if (!before) {
        if (!after) throw invalid()
        return await publish(
          root, original, { path: relative, content: decode(after) }, signal, target,
          change.executable ? 0o777 : 0o666,
        )
      }
      const reviewedBytes = Buffer.from(decode(before.bytes))
      const tip = version(before.info)
      if (after !== null) {
        return await publish(root, original, {
          path: relative, version: tip, reviewedBytes, restoredBytes: Buffer.from(decode(after)),
        }, signal, target)
      }
      await target.verify(true, signal)
      const info = await regular(target.file, original.dev)
      if (version(info) !== tip || !(await contents(target.file, info, signal, constants.O_RDWR)).equals(reviewedBytes))
        throw changed()
      return await removeCreation(target, { info, bytes: reviewedBytes }, signal)
    } finally {
      busy.delete(key)
    }
  } catch (cause) {
    return failure(cause, signal)
  }
}

export async function changeWorkspaceFile(
  root: string,
  original: Identity,
  create: boolean,
  args: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
  reviewedFile?: ReviewedFile,
  authorizeWrite?: AuthorizeWrite,
): Promise<ToolOutput> {
  try {
    signal.throwIfAborted()
    if (root.split(path.sep).some(protectedName)) throw denied()
    const input = request(create, args),
      key = folded(path.join(root, input.path))
    if (reviewedFile && 'oldText' in input) input.reviewedFile = reviewedFile
    if (busy.has(key)) throw fileBusy()
    busy.add(key)
    try {
      return await publish(root, original, input, signal, location(root, original, input.path, undefined, authorizeWrite))
    } finally {
      busy.delete(key)
    }
  } catch (cause) {
    return failure(cause, signal)
  }
}

/** The host reconstructs these steps from persisted successful calls, in commit order. */
export type WorkspaceEditStep =
  | { readonly kind: 'create'; readonly content: string; readonly version: string }
  | {
      readonly kind: 'edit'
      readonly version: string
      readonly priorVersion: string
      readonly oldText: string
      readonly newText: string
      readonly restore: Readonly<EditProof>
    }

function inverse(current: Buffer, steps: readonly WorkspaceEditStep[]): Buffer | null {
  let textNow: string
  try {
    textNow = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(current)
  } catch {
    throw notText()
  }
  text(textNow)
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index]!
    if (!/^[a-f0-9]{64}$/.test(step.version)) throw invalid()
    if (step.kind === 'create') {
      if (index !== 0 || textNow !== text(step.content)) throw changed()
      return null
    }
    if (step.kind !== 'edit' || !step.restore || !/^[a-f0-9]{64}$/.test(step.priorVersion))
      throw invalid()
    if (index > 0 && steps[index - 1]!.version !== step.priorVersion) throw changed()
    const { offset, original } = step.restore
    const from = text(step.newText)
    const to = text(step.oldText)
    if (
      !to || from === to || !Number.isSafeInteger(offset) || offset < 0 || offset > textNow.length
    ) throw changed()
    // Never search for a replacement string: deletions, repeated text and
    // changes to the same span would otherwise be ambiguous. The replaced
    // span may have been the single CRLF/LF equivalent of oldText, so the
    // recorded fingerprint of the pre-edit bytes decides what restores it.
    const candidates = [to]
    const equivalent = newlineEquivalent(to)
    if (equivalent) candidates.push(equivalent)
    let restored: string | undefined
    for (const candidate of candidates) {
      const written = replacementFor(to, candidate, from)
      if (!textNow.startsWith(written, offset)) continue
      const next = textNow.slice(0, offset) + candidate + textNow.slice(offset + written.length)
      if (fingerprint(Buffer.from(next)) === original) {
        restored = text(next)
        break
      }
    }
    if (restored === undefined) throw changed()
    textNow = restored
  }
  const bytes = Buffer.from(textNow)
  if (bytes.equals(current)) throw new Refusal('NO_CHANGE', 'This file already has its original content.')
  return bytes
}

// Only an attested creation can be removed. Move it into the same protected
// recovery slot used by editing. A racing replacement is never unlinked.
async function removeCreation(
  target: ReturnType<typeof location>,
  before: Original,
  signal: AbortSignal,
): Promise<ToolOutput> {
  await target.verify(true, signal)
  if (!stable(await lstat(target.file, { bigint: true }), before.info)) throw changed()
  const dir = await mkdtemp(path.join(path.dirname(target.file), '.ih-edit-'))
  const slot = recoverySlot(dir, target, before)
  let result: ToolOutput
  let issued = false
  try {
    await slot.pin()
    await slot.capture(signal)
    signal.throwIfAborted()
    issued = true
    await slot.discard()
    result = { content: JSON.stringify({ removed: true }) }
  } catch (cause) {
    result = failure(cause, signal, issued)
  }
  try {
    await slot.close()
  } catch (cause) {
    return failure(cause, signal, true, path.relative(target.root, slot.retained()).split(path.sep).join('/'))
  }
  return result
}

/**
 * Prepare a single-file operator decision. The caller owns the original
 * journal and supplies no replacement bytes from the renderer. Inspection
 * neither mutates the workspace nor opens a file for writing. The returned
 * operation rechecks the exact approved version, permissions and bytes.
 */
export async function prepareWorkspaceRestore(
  workspace: string,
  original: WorkspaceIdentity,
  filename: string,
  steps: readonly WorkspaceEditStep[],
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const root = path.resolve(workspace)
  if (root.split(path.sep).some(protectedName)) throw denied()
  if (!steps.length || steps.length > 256) throw invalid()
  const relative = request(true, { path: filename, content: '' }).path
  const bound = { dev: original.dev, ino: original.ino, excludedRoots: original.excludedRoots?.slice() }
  const target = location(root, bound, relative)
  await target.verify(true, signal)
  const tip = steps.at(-1)!.version
  const info = await regular(target.file, bound.dev)
  if (version(info) !== tip) throw changed()
  if ((info.mode & 0o7000n) || !(info.mode & 0o222n)) throw denied()
  const bytes = await contents(target.file, info, signal)
  await target.verify(true, signal)
  const restored = inverse(bytes, steps)
  const key = folded(target.file)
  const digest = fingerprint(Buffer.from(JSON.stringify([
    'file-restore/1', relative, tip, fingerprint(bytes), restored === null ? null : fingerprint(restored),
  ])))
  let used = false
  return {
    path: relative,
    version: tip,
    digest,
    action: restored === null ? 'remove' as const : 'restore' as const,
    currentBytes: bytes.length,
    restoredBytes: restored?.length ?? 0,
    async apply(confirmation: string, active: AbortSignal): Promise<ToolOutput> {
      if (used || confirmation !== digest) throw changed()
      active.throwIfAborted()
      // Like publish(), return a known refusal before dispatch. A throw after
      // handing off a write can otherwise mean that its outcome is unknown.
      if (busy.has(key)) return failure(fileBusy(), active)
      used = true
      busy.add(key)
      try {
        await target.verify(true, active)
        if (restored === null) {
          const current = await contents(target.file, info, active, constants.O_RDWR)
          if (!current.equals(bytes)) throw changed()
          return await removeCreation(target, { info, bytes }, active)
        }
        return await publish(root, bound, {
          path: relative, version: tip, restoredBytes: restored, reviewedBytes: bytes,
        }, active, target)
      } catch (cause) {
        return failure(cause, active)
      } finally {
        busy.delete(key)
      }
    },
  }
}
