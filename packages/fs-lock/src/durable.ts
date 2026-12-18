/**
 * Durable directory-entry publication. Windows uses MoveFileExW with
 * MOVEFILE_WRITE_THROUGH; POSIX uses link(2) or rename(2) followed by fsync(2)
 * on the affected parent directory. Failures are propagated, never downgraded
 * to an unconfirmed publication.
 * @module @ih-neo/fs-lock/durable
 */
import { link, open, rename } from "node:fs/promises"
import { dirname } from "node:path"

import { DurablePublishUnsupportedError } from "./errors.ts"

export interface DurablePublishOptions {
  /** true atomically replaces `next`; false must fail if `next` exists. */
  readonly replace: boolean
}

const POSIX_PLATFORMS = new Set([
  "aix",
  "android",
  "darwin",
  "freebsd",
  "haiku",
  "linux",
  "netbsd",
  "openbsd",
  "sunos",
])

function assertPath(name: string, value: unknown): asserts value is string {
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) {
    throw new TypeError(`Invalid durable publication ${name} path`)
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, "r")
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Publish an already-synced file under a new name, returning only after the
 * platform's durability barrier. On POSIX, link/rename may already have taken
 * effect if the following directory fsync fails; that failure is still
 * reported because durability is not confirmed.
 * @throws {TypeError} for malformed paths or a missing/non-boolean replace option.
 * @throws {DurablePublishUnsupportedError} on platforms without a shipped implementation.
 * @throws {NodeJS.ErrnoException} when the native operation or directory sync fails.
 */
export async function durablePublish(
  existing: string,
  next: string,
  options: DurablePublishOptions,
): Promise<void> {
  assertPath("source", existing)
  assertPath("destination", next)
  if (options === null || typeof options !== "object" || typeof options.replace !== "boolean") {
    throw new TypeError("durablePublish requires options.replace as a boolean")
  }
  if (process.platform === "win32") {
    const { publishWin32 } = await import("./win32.ts")
    await publishWin32(existing, next, options.replace)
    return
  }
  if (!POSIX_PLATFORMS.has(process.platform)) {
    throw new DurablePublishUnsupportedError(
      `durable publication is unsupported on ${process.platform} in this build`,
    )
  }
  const targetDirectory = dirname(next)
  if (options.replace) await rename(existing, next)
  else await link(existing, next)
  await syncDirectory(targetDirectory)
  if (options.replace) {
    const sourceDirectory = dirname(existing)
    // A cross-directory rename changes both parents; make both removals/additions durable.
    if (sourceDirectory !== targetDirectory) await syncDirectory(sourceDirectory)
  }
}
