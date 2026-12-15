import { createHash, randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { link, lstat, mkdtemp, open, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { ToolOutput } from '@ih-neo/contracts'

type Identity = Pick<BigIntStats, 'dev' | 'ino'>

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
  new Refusal('WORKSPACE_PATH_DENIED', 'Use a regular file under an existing physical workspace directory.')
const changed = () => new Refusal('FILE_CHANGED', 'The file changed. Read it again before editing.')
const exists = () => new Refusal('FILE_EXISTS', 'The requested path is already occupied.')
const tooLarge = () => new Refusal('FILE_TOO_LARGE', 'Workspace edits support files up to 2 MiB.')
const notText = () => new Refusal('NOT_A_TEXT_FILE', 'Expected valid UTF-8 text without NUL characters.')

function text(value: unknown): string {
  if (typeof value !== 'string') throw invalid()
  if (value.length > MAX_BYTES || Buffer.byteLength(value) > MAX_BYTES) throw tooLarge()
  if (/[\0\ud800-\udfff]/u.test(value)) throw notText()
  return value
}

type Request = { path: string } & (
  | { content: string }
  | { version: string; oldText: string; newText: string }
)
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
  if (create) return { path: name, content: text(args.content) }
  if (typeof args.version !== 'string' || !/^[a-f0-9]{64}$/.test(args.version)) throw invalid()
  const oldText = text(args.oldText),
    newText = text(args.newText)
  if (!oldText) throw invalid()
  if (oldText === newText) throw new Refusal('NO_CHANGE', 'Supply different replacement text.')
  return { path: name, version: args.version, oldText, newText }
}

function replace(bytes: Buffer, oldText: string, newText: string): { text: string; line: number } {
  let source: string
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw notText()
  }
  if (source.includes('\0')) throw notText()
  const at = source.indexOf(oldText)
  if (at < 0) throw new Refusal('EDIT_NOT_FOUND', 'The original text does not match.')
  if (source.indexOf(oldText, at + 1) !== -1)
    throw new Refusal('AMBIGUOUS_EDIT', 'Supply original text that occurs exactly once.')
  // The 1-based line of the replaced span in the file as it was read. Diffs
  // show this line so a review can find the edit in the saved file.
  const line = source.slice(0, at).split('\n').length
  return { text: text(source.slice(0, at) + newText + source.slice(at + oldText.length)), line }
}

// Pin every directory, including the supplied root. Re-check the chain before publishing or removing a name.
function location(root: string, original: Identity, relative: string) {
  const parts = relative.split('/'),
    parents: Identity[] = [original]
  const file = path.join(root, relative)
  async function verify(checkNames: boolean, signal?: AbortSignal) {
    let dir = root
    for (const [i, part] of parts.entries()) {
      signal?.throwIfAborted()
      const current = await lstat(dir, { bigint: true })
      if (
        !current.isDirectory() ||
        current.isSymbolicLink() ||
        current.dev !== original.dev ||
        (parents[i] && !identity(current, parents[i])) ||
        (await realpath(dir)) !== dir
      )
        throw denied()
      parents[i] ??= current
      if (checkNames) {
        const key = folded(part)
        if ((await readdir(dir)).some((entry) => entry !== part && folded(entry) === key)) throw denied()
      }
      dir = path.join(dir, part)
    }
  }
  return { file, verify }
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

async function prepare(
  file: string,
  dev: bigint,
  input: Request,
  signal: AbortSignal,
): Promise<{ before?: Original; data: Buffer; line?: number }> {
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
  if (version(before) !== input.version) throw changed()
  if ((before.mode & 0o7000n) || !(before.mode & 0o222n)) throw denied()
  // Require write access to the original even when the directory permits replacing a read-only file.
  const source = await contents(file, before, signal, constants.O_RDWR)
  const replaced = replace(source, input.oldText, input.newText)
  return {
    before: { info: before, bytes: source },
    data: Buffer.from(replaced.text),
    line: replaced.line,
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
      return { errorCode: 'FILE_NOT_FOUND', content: 'The file or parent directory is missing.' }
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return { errorCode: 'FILE_ACCESS_DENIED', content: 'Permission to write this file was denied.' }
    default:
      return { errorCode: 'FILE_WRITE_FAILED', content: 'Could not prepare the workspace file.' }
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

  async function prepare(temporary: string, own: Identity) {
    owner = await lstat(dir, { bigint: true })
    await verify()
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
    signal.throwIfAborted()
    state = 'moving'
    await rename(target.file, saved)
    state = 'moved'
    await verify()
    captured = await singleFile(saved, before.info.dev)
    await checkOriginal(saved, captured, before)
  }

  async function discard(published: BigIntStats) {
    await verify()
    const current = await singleFile(saved, before.info.dev)
    if (!captured || !stable(current, captured)) throw changed()
    await checkOriginal(saved, current, before)
    if (
      !stable(await lstat(target.file, { bigint: true }), published) ||
      !stable(await lstat(saved, { bigint: true }), current)
    )
      throw changed()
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

  return { prepare, capture, discard, close, retained: () => (state === 'empty' ? dir : saved) }
}

async function publish(root: string, original: Identity, input: Request, signal: AbortSignal) {
  const target = location(root, original, input.path)
  const { file, verify } = target
  const temporary = path.join(path.dirname(file), '.ih-' + randomUUID() + '.tmp')
  let pending = false,
    dispatched = false,
    unconfirmed = false,
    result: ToolOutput,
    recovery: ReturnType<typeof recoverySlot> | undefined
  try {
    await verify(true, signal)
    const { before, data, line } = await prepare(file, original.dev, input, signal)
    await verify(false, signal)
    signal.throwIfAborted()
    const handle = await open(temporary, 'wx', 0o600)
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
  return result
}

export async function changeWorkspaceFile(
  root: string,
  original: Identity,
  create: boolean,
  args: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
): Promise<ToolOutput> {
  try {
    signal.throwIfAborted()
    if (root.split(path.sep).some(protectedName)) throw denied()
    const input = request(create, args),
      key = folded(path.join(root, input.path))
    if (busy.has(key)) throw new Refusal('FILE_BUSY', 'Another workspace write is in progress for this file.')
    busy.add(key)
    try {
      return await publish(root, original, input, signal)
    } finally {
      busy.delete(key)
    }
  } catch (cause) {
    return failure(cause, signal)
  }
}
