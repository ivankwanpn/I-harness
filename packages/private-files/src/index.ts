/**
 * @ih-neo/private-files — foundational private-file operations.
 *
 * Atomic writes with exclusive same-directory mode-0600 temporaries and
 * fsync-before-rename; current-user-only protected Windows DACLs (koffi is
 * loaded lazily on win32 only); private directory/file restriction helpers.
 * This package owns no credential semantics, configuration schema or lock
 * protocol.
 */
export { writeFileAtomic } from "./atomic.ts"
export type { WriteFileAtomicOptions } from "./atomic.ts"
export { protectWindowsPath } from "./windows-protection.ts"
export { ensurePrivateDirectory, restrictPrivateDirectory, restrictPrivateFile } from "./private-paths.ts"
