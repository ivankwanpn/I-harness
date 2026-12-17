/**
 * Directory and path restriction helpers for callers that own a private
 * directory in addition to a private file. POSIX enforces 0600 files / 0700
 * directories; Windows uses the protected current-user DACL from
 * {@link protectWindowsPath}. Symbolic links and wrong path kinds are refused
 * rather than followed. Every failure rejects.
 */
import { chmod, lstat, mkdir } from "node:fs/promises"
import { protectWindowsPath } from "./windows-protection.ts"

function privatePathError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code })
}

async function requireKind(path: string, kind: "file" | "directory"): Promise<void> {
  if (typeof path !== "string" || path.length === 0) throw new TypeError("private path must be a non-empty string")
  if (path.includes("\0")) throw new TypeError("private path must not contain NUL")
  const info = await lstat(path)
  if (info.isSymbolicLink()) {
    throw privatePathError("PRIVATE_FILES_SYMLINK", `Refusing to follow symbolic link: ${path}`)
  }
  if (kind === "file" && !info.isFile()) {
    throw privatePathError("PRIVATE_FILES_NOT_REGULAR", `Not a regular file: ${path}`)
  }
  if (kind === "directory" && !info.isDirectory()) {
    throw privatePathError("PRIVATE_FILES_NOT_DIRECTORY", `Not a directory: ${path}`)
  }
}

/** Restrict an existing regular file to its owner: POSIX mode 0600, or a current-user-only protected Windows DACL. */
export async function restrictPrivateFile(path: string): Promise<void> {
  await requireKind(path, "file")
  if (process.platform === "win32") {
    await protectWindowsPath(path)
    return
  }
  await chmod(path, 0o600)
}

/** Restrict an existing directory to its owner: POSIX mode 0700, or a current-user-only protected inheritable Windows DACL. */
export async function restrictPrivateDirectory(path: string): Promise<void> {
  await requireKind(path, "directory")
  if (process.platform === "win32") {
    await protectWindowsPath(path)
    return
  }
  await chmod(path, 0o700)
}

/**
 * Create a directory tree if absent (new levels requested with mode 0700) and
 * then restrict the leaf directory itself. Existing ancestors are not changed.
 */
export async function ensurePrivateDirectory(path: string): Promise<void> {
  if (typeof path !== "string" || path.length === 0) throw new TypeError("private directory must be a non-empty string")
  if (path.includes("\0")) throw new TypeError("private directory must not contain NUL")
  await mkdir(path, { recursive: true, mode: 0o700 })
  await restrictPrivateDirectory(path)
}
