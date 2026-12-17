/**
 * Same-directory atomic write for private files.
 *
 * Invariants:
 * - the temporary file is created exclusively (`wx`) with mode 0600 and an
 *   unpredictable random name in the destination directory;
 * - the requested effective mode is applied to the handle before any bytes are
 *   written (POSIX); a new destination defaults to 0600 and an existing
 *   destination preserves its mode bits unless `mode` is explicit;
 * - optional `prepareTemp` runs on the exclusive, mode-restricted temporary
 *   before content is written. Credential callers use this to install a
 *   Windows DACL on the temporary so the secret bytes never exist in a
 *   world-readable temp file; a `prepareTemp` failure aborts the write;
 * - the complete payload is written and fsynced before the single rename
 *   publishes it; Windows transient EPERM/EBUSY rename failures are retried
 *   with bounded backoff;
 * - the temporary is closed and unlinked on every failure path.
 *
 * The destination is inspected with `lstat` first. Symbolic links and
 * non-regular destinations are refused, so a link at the destination path is
 * never followed or overwritten. A regular-file hard link is replaced as a
 * directory entry, never written through. Parent-directory symlinks follow
 * ordinary platform path resolution; callers that must defend against a
 * hostile ancestor directory should provide a private directory they own
 * (see `ensurePrivateDirectory`).
 */
import { randomBytes } from "node:crypto"
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"
import { basename, dirname, join } from "node:path"

/** Options for {@link writeFileAtomic}. */
export interface WriteFileAtomicOptions {
  /** POSIX permission bits (0000–7777) applied to the temporary before writing. Defaults to the existing destination's bits, or 0600 for a new file. */
  mode?: number
  /** String encoding; only used for string content (default `utf8`). `Uint8Array` content is always written as raw bytes. */
  encoding?: BufferEncoding
  /**
   * Optional hook invoked after the exclusive temporary exists and has its
   * effective mode, but before any content bytes are written. A rejection
   * aborts the write, closes the handle and removes the temporary.
   */
  prepareTemp?: (tempPath: string) => Promise<void>
}

const DEFAULT_MODE = 0o600
const MAX_MODE = 0o7777
const TEMP_ATTEMPTS = 8
const WINDOWS_RENAME_DEADLINE_MS = 500
const WINDOWS_RENAME_INITIAL_DELAY_MS = 10
const WINDOWS_RENAME_MAX_DELAY_MS = 80

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string"
    ? ((error as { code: string }).code)
    : undefined
}

function pathError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code })
}

function normalizeMode(mode: unknown): number {
  if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > MAX_MODE) {
    throw new TypeError(`Invalid file mode: expected an integer between 0 and ${MAX_MODE}`)
  }
  return mode
}

function normalizeOptions(
  options: number | WriteFileAtomicOptions | undefined,
): { mode?: number; encoding?: BufferEncoding; prepareTemp?: (tempPath: string) => Promise<void> } {
  if (options === undefined) return {}
  if (typeof options === "number") return { mode: normalizeMode(options) }
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("writeFileAtomic options must be a mode number or an options object")
  }
  const normalized: { mode?: number; encoding?: BufferEncoding; prepareTemp?: (tempPath: string) => Promise<void> } = {}
  if (options.mode !== undefined) normalized.mode = normalizeMode(options.mode)
  if (options.encoding !== undefined) {
    if (typeof options.encoding !== "string") throw new TypeError("writeFileAtomic encoding must be a string")
    normalized.encoding = options.encoding
  }
  if (options.prepareTemp !== undefined) {
    if (typeof options.prepareTemp !== "function") throw new TypeError("writeFileAtomic prepareTemp must be a function")
    normalized.prepareTemp = options.prepareTemp
  }
  return normalized
}

function snapshotContent(content: string | Uint8Array, encoding: BufferEncoding | undefined): Buffer {
  if (typeof content === "string") return Buffer.from(content, encoding ?? "utf8")
  if (content instanceof Uint8Array) return Buffer.from(content)
  throw new TypeError("writeFileAtomic content must be a string or Uint8Array")
}

/** Inspect the destination without following links and return its existing mode bits, or undefined when absent. */
async function inspectDestination(filePath: string): Promise<number | undefined> {
  let info
  try {
    info = await lstat(filePath)
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return undefined
    throw error
  }
  if (info.isSymbolicLink()) {
    throw pathError("PRIVATE_FILES_SYMLINK", `Refusing to write to symbolic link destination: ${filePath}`)
  }
  if (!info.isFile()) {
    throw pathError("PRIVATE_FILES_NOT_REGULAR", `Refusing to write to non-regular destination: ${filePath}`)
  }
  return info.mode & MAX_MODE
}

async function createExclusiveTemp(directory: string, destination: string): Promise<{ handle: FileHandle; tempPath: string }> {
  const prefix = `.${basename(destination)}.`
  for (let attempt = 0; attempt < TEMP_ATTEMPTS; attempt++) {
    const tempPath = join(directory, `${prefix}${randomBytes(12).toString("hex")}.tmp`)
    try {
      const handle = await open(tempPath, "wx", 0o600)
      return { handle, tempPath }
    } catch (error) {
      if (errnoCode(error) === "EEXIST") continue
      throw error
    }
  }
  throw new Error(`Could not allocate a unique temporary file for ${destination}`)
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function renameWithWindowsRetry(source: string, destination: string): Promise<void> {
  const deadline = performance.now() + WINDOWS_RENAME_DEADLINE_MS
  let delay = WINDOWS_RENAME_INITIAL_DELAY_MS
  for (;;) {
    try {
      await rename(source, destination)
      return
    } catch (error) {
      const code = errnoCode(error)
      const remaining = deadline - performance.now()
      if (
        process.platform !== "win32" ||
        (code !== "EPERM" && code !== "EBUSY") ||
        remaining <= 0
      ) {
        throw error
      }
      await sleep(Math.min(delay, remaining))
      if (performance.now() >= deadline) throw error
      delay = Math.min(delay * 2, WINDOWS_RENAME_MAX_DELAY_MS)
    }
  }
}

/** Best-effort directory fsync after a successful rename on POSIX. */
async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === "win32") return
  const handle = await open(directory, "r").catch(() => undefined)
  if (!handle) return
  try {
    await handle.sync()
  } catch {
    // Some filesystems do not support fsync on directories; the file itself was already synced.
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Atomically replace `filePath` with `content`.
 *
 * @param filePath destination path; parent directories are created recursively
 *   with mode 0700 for newly created levels (existing parent modes are not changed).
 * @param content string text (UTF-8 by default) or raw bytes.
 * @param options numeric mode or {@link WriteFileAtomicOptions}.
 */
export async function writeFileAtomic(
  filePath: string,
  content: string | Uint8Array,
  options?: number | WriteFileAtomicOptions,
): Promise<void> {
  if (typeof filePath !== "string" || filePath.length === 0) throw new TypeError("writeFileAtomic requires a non-empty path")
  if (filePath.includes("\0")) throw new TypeError("writeFileAtomic path must not contain NUL")
  const normalized = normalizeOptions(options)
  const bytes = snapshotContent(content, normalized.encoding)
  const existingMode = await inspectDestination(filePath)
  const effectiveMode = normalized.mode ?? existingMode ?? DEFAULT_MODE
  const directory = dirname(filePath)

  await mkdir(directory, { recursive: true, mode: 0o700 })
  let tempPath: string | undefined
  let handle: FileHandle | undefined
  let published = false
  try {
    const created = await createExclusiveTemp(directory, filePath)
    handle = created.handle
    tempPath = created.tempPath

    // POSIX only: mode bits are the enforced access control there. On Windows
    // Node's mode is not an ACL; prepareTemp installs the protected DACL instead.
    if (process.platform !== "win32") await handle.chmod(effectiveMode)

    if (normalized.prepareTemp) await normalized.prepareTemp(tempPath)

    await handle.writeFile(bytes)
    await handle.sync()
    await handle.close()
    handle = undefined
    await renameWithWindowsRetry(tempPath, filePath)
    tempPath = undefined
    published = true
  } finally {
    // A successful rename published the inode; every earlier failure cleans up here.
    if (!published && handle !== undefined) await handle.close().catch(() => {})
    if (!published && tempPath !== undefined) await unlink(tempPath).catch(() => {})
  }
  await syncDirectory(directory)
}
