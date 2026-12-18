/**
 * Win32 binding for the session ownership lease: koffi-bound CreateFileW +
 * LockFileEx in NON-BLOCKING mode (LOCKFILE_EXCLUSIVE_LOCK unless shared, with
 * LOCKFILE_FAIL_IMMEDIATELY) and the retry/backoff loop in JS, so the event
 * loop is never blocked by a synchronous FFI wait.
 *
 * Attribution: the binding-table shape and call pattern are absorbed from
 * `@i-harness/sandbox-windows-acl` (`ffi.ts` win32Bindings — CreateFileW /
 * LockFileEx / CloseHandle signatures verified against the MinGW Windows
 * headers there; `acl.ts:75-110` withPathLock). CRITICAL gotcha carried over:
 * koffi 3.1.x CRASHES on a NULL lpOverlapped, so every LockFileEx call passes
 * a zeroed 32-byte OVERLAPPED (offset 0, hEvent NULL — the documented
 * equivalent on a synchronous file handle). Fail-closed conflict semantics
 * follow codex `thread-store/src/local/writer_lock.rs` (try_lock +
 * WouldBlock→Conflict). MIT attribution is preserved in THIRD_PARTY_NOTICES
 * (OpenAI codex-rs + huoyaoyuan windows-acl-restrict-poc).
 * @module @ih-neo/fs-lock/win32
 */
import { createRequire } from "node:module"
import { toNamespacedPath } from "node:path"

import { DurablePublishUnsupportedError, SessionLockConflictError, SessionLockUnsupportedError } from "./errors.ts"
import { associateOriginalHeldState } from "./original-held-state.ts"
import type { AcquireOptions, SessionLock } from "./index.ts" // type-only: index dynamically imports THIS file; type-only imports never form a runtime cycle

/** koffi 3 native pointer (a BigInt address). */
type NativePtr = bigint
type Koffi = typeof import("koffi")
type Ptr = ReturnType<Koffi["pointer"]>
type KoffiLib = ReturnType<Koffi["load"]>

/** The only Win32 calls the lease needs; signature shapes absorbed from sandbox-windows-acl/ffi.ts. */
interface FsLockBindings {
  createFileW(
    fileName: string,
    desiredAccess: number,
    shareMode: number,
    attributes: null,
    creationDisposition: number,
    flagsAndAttributes: number,
    templateFile: null,
  ): NativePtr
  lockFileEx(
    file: NativePtr,
    flags: number,
    reserved: number,
    bytesLow: number,
    bytesHigh: number,
    overlapped: NativePtr,
  ): number
  closeHandle(handle: NativePtr): number
  moveFileExW(existing: string, next: string, flags: number): number
  getLastError(): number
}

// ---- winnt.h / fileapi.h / winerror.h constants (values pinned in sandbox-windows-acl/win32-abi.ts) ----
/** GENERIC_READ (winnt.h). */
const GENERIC_READ = 0x80000000
/** GENERIC_WRITE (winnt.h). */
const GENERIC_WRITE = 0x40000000
/** FILE_SHARE_READ: other opens may read (winnt.h). */
const FILE_SHARE_READ = 0x00000001
/** FILE_SHARE_WRITE: other opens may write (winnt.h). */
const FILE_SHARE_WRITE = 0x00000002
/** FILE_SHARE_DELETE: allow cleanup of the lock file after lease release. */
const FILE_SHARE_DELETE = 0x00000004
/** OPEN_ALWAYS: create the lock file if absent, open it otherwise (fileapi.h). */
const OPEN_ALWAYS = 4
/** LOCKFILE_FAIL_IMMEDIATELY: fail instead of waiting (winbase.h). */
const LOCKFILE_FAIL_IMMEDIATELY = 0x1
/** LOCKFILE_EXCLUSIVE_LOCK: request an exclusive byte-range lock (winbase.h). */
const LOCKFILE_EXCLUSIVE_LOCK = 0x2
/** ERROR_ACCESS_DENIED (winerror.h) — treated as a conflict signal per the fail-closed brief. */
const ERROR_ACCESS_DENIED = 5
/** ERROR_LOCK_VIOLATION: the byte-range lock conflicts with an existing lock (winerror.h). */
const ERROR_LOCK_VIOLATION = 33
/** MOVEFILE_REPLACE_EXISTING: replace an existing destination (winbase.h). */
const MOVEFILE_REPLACE_EXISTING = 0x1
/** MOVEFILE_WRITE_THROUGH: do not return until the move is flushed (winbase.h). */
const MOVEFILE_WRITE_THROUGH = 0x8

/** Win32 move/link failures mapped to the Node.js errno vocabulary callers retry on. */
const WIN32_PUBLISH_ERROR_CODES: Readonly<Record<number, string>> = {
  2: "ENOENT",
  3: "ENOENT",
  5: "EPERM",
  17: "EXDEV",
  32: "EBUSY",
  33: "EBUSY",
  80: "EEXIST",
  87: "EINVAL",
  112: "ENOSPC",
  117: "ENOTEMPTY",
  123: "ENOENT",
  145: "ENOTEMPTY",
  183: "EEXIST",
  206: "ENAMETOOLONG",
  267: "ENOTDIR",
}

/** Acquire-backoff defaults (see AcquireOptions). */
const DEFAULT_RETRY_MS = 20
const DEFAULT_RETRY_MAX_MS = 200
const DEFAULT_DEADLINE_MS = 2000

/** True for NULL pointers however koffi returns them. */
function isNullPtr(value: NativePtr | null | undefined): value is null | undefined {
  return value === null || value === undefined || (value as bigint) === 0n
}

/** True for CreateFileW's INVALID_HANDLE_VALUE failure marker (-1, handed back as the all-ones pointer). */
function isInvalidHandle(handle: NativePtr | null | undefined): boolean {
  if (isNullPtr(handle)) return true
  return (handle as bigint) === 0xffffffffffffffffn || (handle as bigint) === -1n
}

/** Error codes that mean "someone else holds the lease" → retry until the deadline. */
function isConflictCode(code: number): boolean {
  return code === ERROR_LOCK_VIOLATION || code === ERROR_ACCESS_DENIED
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The one lock file's 32-byte zeroed OVERLAPPED (koffi 3.1.x crashes on NULL lpOverlapped — see module doc). */
function allocOverlapped(): NativePtr {
  const value: unknown = koffiModule().alloc("uint8", 32) // koffi.alloc memory is zeroed
  return value as NativePtr
}

let cachedBindings: FsLockBindings | undefined

/** The koffi module (lazy: loaded only when a win32 acquire actually runs). */
let koffiCache: Koffi | undefined

function koffiModule(): Koffi {
  if (koffiCache !== undefined) return koffiCache
  const require = createRequire(import.meta.url)
  koffiCache = require("koffi") as Koffi
  return koffiCache
}

/**
 * Resolve the lazy Win32 binding table (cached). Any load/binding failure —
 * koffi missing, kernel32 unavailable — becomes {@link SessionLockUnsupportedError}
 * (fail loud at the platform boundary).
 * @returns the cached binding table.
 */
function bindings(): FsLockBindings {
  if (cachedBindings !== undefined) return cachedBindings
  try {
    const koffi = koffiModule()
    const kernel32 = koffi.load("kernel32.dll")
    const bind = (lib: KoffiLib, name: string, result: Ptr | string, args: Array<Ptr | string>): unknown =>
      lib.func("__stdcall", name, result, args)
    const PVOID = koffi.pointer("void")
    cachedBindings = {
      // fileapi.h: HANDLE CreateFileW(LPCWSTR, DWORD, DWORD, LPSECURITY_ATTRIBUTES, DWORD, DWORD, HANDLE)
      createFileW: bind(kernel32, "CreateFileW", PVOID, [
        "str16",
        "uint32",
        "uint32",
        PVOID,
        "uint32",
        "uint32",
        PVOID,
      ]),
      // fileapi.h: BOOL LockFileEx(HANDLE, DWORD, DWORD, DWORD, DWORD, LPOVERLAPPED)
      lockFileEx: bind(kernel32, "LockFileEx", "int", [PVOID, "uint32", "uint32", "uint32", "uint32", PVOID]),
      closeHandle: bind(kernel32, "CloseHandle", "int", [PVOID]),
      // winbase.h: BOOL MoveFileExW(LPCWSTR lpExistingFileName, LPCWSTR lpNewFileName, DWORD dwFlags)
      moveFileExW: bind(kernel32, "MoveFileExW", "int", ["str16", "str16", "uint32"]),
      getLastError: bind(kernel32, "GetLastError", "uint32", []),
    } as unknown as FsLockBindings
  } catch (error) {
    throw new SessionLockUnsupportedError(
      `Windows session ownership locks need the koffi native module and kernel32.dll: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return cachedBindings
}

/**
 * Publish through MoveFileExW with WRITE_THROUGH, adding REPLACE_EXISTING only
 * when explicitly requested. Without it, an existing destination fails with
 * EEXIST rather than being overwritten. Sharing/access failures become EBUSY or
 * EPERM so the caller can preserve its Windows retry policy.
 * @param existing - already-synced source path.
 * @param next - destination path.
 * @param replace - whether an existing destination may be replaced atomically.
 */
export async function publishWin32(existing: string, next: string, replace: boolean): Promise<void> {
  let api: FsLockBindings
  try {
    api = bindings()
  } catch (cause) {
    throw new DurablePublishUnsupportedError(
      `Windows durable publication needs the koffi native module and kernel32.dll: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
  const flags = MOVEFILE_WRITE_THROUGH | (replace ? MOVEFILE_REPLACE_EXISTING : 0)
  let moved: number
  try {
    moved = api.moveFileExW(toNamespacedPath(existing), toNamespacedPath(next), flags)
  } catch (cause) {
    throw new Error(
      `MoveFileExW failed for ${existing} -> ${next}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
  }
  if (moved !== 0) return
  const win32Code = api.getLastError()
  const code = WIN32_PUBLISH_ERROR_CODES[win32Code] ?? "EIO"
  const error = new Error(
    `MoveFileExW ${replace ? "replace" : "link"} failed (Win32 ${win32Code}, ${code}) for ${existing} -> ${next}`,
  ) as NodeJS.ErrnoException & { dest: string; win32Code: number }
  error.code = code
  error.errno = win32Code
  error.syscall = "MoveFileExW"
  error.path = existing
  error.dest = next
  error.win32Code = win32Code
  throw error
}

/**
 * Closing the original handle releases its byte-range lock (LockFileEx docs).
 * Only a successful CloseHandle acknowledges disposal. An unsuccessful or
 * unknown close retires admission and remains uncertain: never close the same
 * numeric handle again, because it may already have been reused.
 * @param api - the binding table.
 * @param handle - the OPEN lock-file handle that HOLDS the byte-range lock.
 * @param lockPath - the lock file path (error reporting).
 * @returns the held lease.
 */
export function heldLock(
  api: FsLockBindings,
  handle: NativePtr,
  lockPath: string,
  mode: "shared" | "exclusive" = "exclusive",
): SessionLock {
  let state: "held" | "closing" | "closed" | "failed" = "held"
  let failure: unknown
  const lock: SessionLock = {
    get held(): boolean {
      return state === "held"
    },
    release(): void {
      if (state === "closed") return
      if (state === "failed") throw failure
      if (state === "closing") throw new Error("Native lease release is already in progress")
      state = "closing"
      try {
        const result = api.closeHandle(handle)
        if (!Number.isInteger(result) || result < -0x80000000 || result > 0x7fffffff) {
          throw new Error(`CloseHandle returned an invalid BOOL for ${lockPath}`)
        }
        if (result === 0) throw new Error(`CloseHandle failed (Win32 ${api.getLastError()}) for ${lockPath}`)
        state = "closed"
      } catch (error) {
        failure = error
        state = "failed"
        throw error
      }
    },
  }
  if (mode === "exclusive") associateOriginalHeldState(lock)
  return lock
}

/**
 * Win32 acquire: non-blocking LockFileEx with a JS backoff retry loop.
 * Open once (OPEN_ALWAYS, shared read/write — a second opener must succeed so
 * the CONFLICT can surface at lock time), then LOCKFILE_EXCLUSIVE_LOCK |
 * LOCKFILE_FAIL_IMMEDIATELY on one byte from offset 0. Conflict-class failures
 * (ERROR_LOCK_VIOLATION, ERROR_ACCESS_DENIED) back off retryMs→retryMaxMs
 * (doubling) until deadlineMs, then throw {@link SessionLockConflictError};
 * every other Win32 failure throws immediately (fail loud, no lease taken).
 * @param opts - the acquire options (lockPath + backoff/deadline tuning).
 * @returns the held lease.
 */
export async function acquireWin32(
  opts: AcquireOptions,
  mode: "shared" | "exclusive" = opts.mode ?? "exclusive",
): Promise<SessionLock> {
  const api = bindings()
  const retryMs = opts.retryMs ?? DEFAULT_RETRY_MS
  const retryMaxMs = opts.retryMaxMs ?? DEFAULT_RETRY_MAX_MS
  const deadlineMs = opts.deadlineMs ?? DEFAULT_DEADLINE_MS
  const deadline = Date.now() + deadlineMs
  const overlapped = allocOverlapped()

  let handle: NativePtr | null = null
  try {
    let delay = retryMs
    for (;;) {
      if (handle === null) {
        const opened = api.createFileW(
          toNamespacedPath(opts.lockPath),
          GENERIC_READ | GENERIC_WRITE,
          FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
          null,
          OPEN_ALWAYS,
          0,
          null,
        )
        if (isInvalidHandle(opened)) {
          const code = api.getLastError()
          if (isConflictCode(code) && Date.now() < deadline) {
            await sleep(delay)
            delay = Math.min(retryMaxMs, delay * 2)
            continue
          }
          if (isConflictCode(code)) {
            throw new SessionLockConflictError(
              `another holder owns the session lock at ${opts.lockPath} (deadline ${deadlineMs}ms exceeded; last Win32 code ${code})`,
            )
          }
          throw new Error(`CreateFileW failed (Win32 ${code}) for ${opts.lockPath}`)
        }
        handle = opened
      }

      const flags = LOCKFILE_FAIL_IMMEDIATELY | (mode === "exclusive" ? LOCKFILE_EXCLUSIVE_LOCK : 0)
      if (api.lockFileEx(handle, flags, 0, 1, 0, overlapped) !== 0) {
        return heldLock(api, handle, opts.lockPath, mode)
      }
      const code = api.getLastError()
      if (!isConflictCode(code)) {
        throw new Error(`LockFileEx failed (Win32 ${code}) for ${opts.lockPath}`)
      }
      if (Date.now() >= deadline) {
        throw new SessionLockConflictError(
          `another holder owns the session lock at ${opts.lockPath} (deadline ${deadlineMs}ms exceeded)`,
        )
      }
      await sleep(delay)
      delay = Math.min(retryMaxMs, delay * 2)
    }
  } catch (error) {
    // No lease was acquired (or the acquire failed mid-way) — close the
    // best-effort handle so a failed acquire never leaks it. A HELD lock's
    // handle intentionally stays open for the lease's lifetime (owned by the
    // returned SessionLock, not this scope).
    if (handle !== null && !isInvalidHandle(handle)) api.closeHandle(handle)
    throw error
  } finally {
    // Synchronous handles and FAIL_IMMEDIATELY leave no pending native request.
    koffiModule().free(overlapped)
  }
}
