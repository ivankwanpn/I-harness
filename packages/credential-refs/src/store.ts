/**
 * Durable credential refs for I-Harness.
 *
 * One JSON document `{ "refs": { ... } }` under the user's config home,
 * separate from settings.json. Read precedence is environment > file: a ref
 * whose name is present in the environment with a NON-EMPTY value is reported
 * as source "env" and is not writable through the store; empty/whitespace env
 * values do not shadow the file. An empty/whitespace value means "not
 * configured": writes reject it and the loader drops such file entries.
 *
 * Missing files are a silent normal first run. Corrupt, non-object, non-file
 * or symlink documents degrade to empty with a warning containing only the
 * path and a static reason (and, for a dropped entry, the ref key) — never a
 * secret value. Reads never throw for document problems; invalid ref names
 * still reject with CredentialRefError.
 *
 * Writes are queued per resolved document path (load → mutate → persist in
 * one transaction, so concurrent set calls retain every key and a failure does
 * not wedge later writes). Persistence uses @ih-neo/private-files: mode 0600
 * exclusive same-directory temporary, fsync, atomic rename, and on win32 a
 * current-user protected DACL installed on the temporary BEFORE secret bytes
 * are written. If that protection fails, the temporary is removed without
 * content, the injected warn receives a path/reason-only degradation message,
 * and the write falls back to the legacy best-effort save-with-warning stance.
 * Reads and writes refuse a symbolic-link document path; rename would replace
 * a link rather than write through it, and reads must not follow an untrusted
 * link. Unknown top-level fields are dropped on the next write, matching the
 * historical single-`refs` document contract.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, join, resolve as resolvePath } from "node:path"
import { protectWindowsPath, writeFileAtomic } from "@ih-neo/private-files"
import { CredentialRefError, CredentialShadowedError } from "./errors.ts"
import type {
  CredentialDocument,
  CredentialInfo,
  CredentialStore,
  CredentialStoreOptions,
} from "./types.ts"

/** `refs` grammar: a valid environment-variable name (env vars ARE the refs). */
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const WARNING_PREFIX = "[credential-refs]"

/** Per-document write queue keyed by canonical document identity. */
const writeQueues = new Map<string, Promise<void>>()

/**
 * An existing document is resolved in full, including 8.3 short file names.
 * Otherwise resolve the nearest existing parent before appending the tail, so
 * symlinked parents and junctions share one transaction too. Windows paths are
 * additionally case-folded because NTFS treats those spellings as one file.
 */
/**
 * Existing regular files are addressed by their canonical long name: renaming
 * over a Windows 8.3 or casing alias would otherwise rename the document.
 * A final symlink is deliberately left unresolved so reads/writes can refuse it.
 */
function canonicalDocumentPath(documentPath: string): string {
  const resolved = resolvePath(documentPath)
  try {
    if (lstatSync(resolved).isSymbolicLink()) return resolved
    return realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

function queueKey(documentPath: string): string {
  const resolved = resolvePath(documentPath)
  try {
    const existing = realpathSync.native(resolved)
    return process.platform === "win32" ? existing.toLowerCase() : existing
  } catch {
    // An absent or inaccessible destination falls back to its resolvable parent.
  }
  let parent = dirname(resolved)
  const tail = [basename(resolved)]
  for (;;) {
    try {
      const canonical = join(realpathSync.native(parent), ...tail)
      return process.platform === "win32" ? canonical.toLowerCase() : canonical
    } catch (error) {
      const above = dirname(parent)
      if (!isEnoent(error) || parent === above) break
      tail.unshift(basename(parent))
      parent = above
    }
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function serializeWrite<T>(documentPath: string, work: () => Promise<T>): Promise<T> {
  const key = queueKey(documentPath)
  const previous = writeQueues.get(key) ?? Promise.resolve()
  const next = previous.then(work, work)
  const tail = next.then(
    () => undefined,
    () => undefined,
  )
  writeQueues.set(key, tail)
  void tail.then(() => {
    if (writeQueues.get(key) === tail) writeQueues.delete(key)
  })
  return next
}

function validateRef(ref: unknown): asserts ref is string {
  if (typeof ref !== "string" || !REF_PATTERN.test(ref)) {
    throw new CredentialRefError(`invalid credential ref ${JSON.stringify(ref)}: must match ^[A-Za-z_][A-Za-z0-9_]*$`)
  }
}

/** Writes reject empty/whitespace values without echoing the supplied value. */
function validateValue(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new CredentialRefError("invalid credential value: expected a non-empty string")
  }
}

function emptyRefs(): Record<string, string> {
  return Object.create(null) as Record<string, string>
}

function envValue(env: NodeJS.ProcessEnv, ref: string): string | undefined {
  // Direct lookup preserves process.env's case-insensitive behaviour on Windows;
  // the typeof guard rejects inherited Object.prototype members for plain objects.
  const value = env[ref]
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

function throwIfEnvShadowed(env: NodeJS.ProcessEnv, ref: string): void {
  if (envValue(env, ref) !== undefined) {
    throw new CredentialShadowedError(
      `credential ref ${ref} is provided by the environment variable ${ref}; a file write would never take effect`,
    )
  }
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT"
}

function warnBad(warn: (message: string) => void, path: string, reason: string): void {
  warn(`${WARNING_PREFIX} credential file ${path} ${reason}; treating as empty`)
}

/** Synchronous load with the degrade-to-empty stance in the module doc. */
function loadRefsSync(path: string, warn: (message: string) => void): Record<string, string> {
  let linkOrFile
  try {
    linkOrFile = lstatSync(path)
  } catch (error) {
    if (isEnoent(error)) return emptyRefs()
    warnBad(warn, path, "unreadable or corrupt")
    return emptyRefs()
  }
  if (linkOrFile.isSymbolicLink()) {
    warnBad(warn, path, "is a symbolic link")
    return emptyRefs()
  }
  if (!linkOrFile.isFile()) {
    warnBad(warn, path, "is not a regular file")
    return emptyRefs()
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      warnBad(warn, path, "root is not an object")
      return emptyRefs()
    }
    const rawRefs = (parsed as Record<string, unknown>).refs
    if (rawRefs === undefined) return emptyRefs()
    if (typeof rawRefs !== "object" || rawRefs === null || Array.isArray(rawRefs)) {
      warnBad(warn, path, "refs is not an object")
      return emptyRefs()
    }
    const refs = emptyRefs()
    for (const [key, value] of Object.entries(rawRefs as Record<string, unknown>)) {
      if (typeof value === "string" && value.trim() !== "") refs[key] = value
      else warnBad(warn, path, `dropping entry for ref ${JSON.stringify(key)} (empty or non-string)`)
    }
    return refs
  } catch (error) {
    // ENOENT races with removal are still a normal absence; everything else is reported.
    if (isEnoent(error)) return emptyRefs()
    warnBad(warn, path, "unreadable or corrupt")
    return emptyRefs()
  }
}

function errorReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function persistRefs(
  path: string,
  refs: Record<string, string>,
  warn: (message: string) => void,
  protectPath: (path: string) => Promise<void>,
): Promise<void> {
  const doc: CredentialDocument = { refs }
  const content = JSON.stringify(doc, null, 2)
  const destination = canonicalDocumentPath(path)
  if (process.platform !== "win32") {
    await writeFileAtomic(destination, content, { mode: 0o600 })
    return
  }

  // Install the protected DACL on the exclusive temporary before secret bytes
  // are written; rename preserves the file's DACL. A protection rejection
  // removes that empty temporary. Then report the degradation (path/reason
  // only) and preserve the legacy best-effort save-with-warning behavior.
  let protectionFailure: unknown
  try {
    await writeFileAtomic(destination, content, {
      mode: 0o600,
      prepareTemp: async (tempPath) => {
        try {
          await protectPath(tempPath)
        } catch (error) {
          protectionFailure = error
          throw error
        }
      },
    })
  } catch (error) {
    if (protectionFailure === undefined || error !== protectionFailure) throw error
    warn(`${WARNING_PREFIX} credential file ${destination} could not be ACL-protected: ${errorReason(protectionFailure)}`)
    await writeFileAtomic(destination, content, 0o600)
  }
}

/**
 * Create a credential store over one document path (for example
 * `~/.i-harness/credentials.json`). The host may inject `env`, `warn` and the
 * Windows protection hook for tests or embedding.
 */
export function createCredentialStore(documentPath: string, options?: CredentialStoreOptions): CredentialStore {
  if (typeof documentPath !== "string" || documentPath.length === 0) {
    throw new TypeError("createCredentialStore requires a non-empty document path")
  }
  if (documentPath.includes("\0")) throw new TypeError("credential document path must not contain NUL")
  const env = options?.env ?? process.env
  const warn = options?.warn ?? ((message: string) => console.warn(message))
  const protectPath = options?.protectWindowsPath ?? protectWindowsPath

  return {
    describe(refs) {
      for (const ref of refs) validateRef(ref)
      const file = loadRefsSync(documentPath, warn)
      const out: Record<string, CredentialInfo> = {}
      for (const ref of refs) {
        const info: CredentialInfo =
          envValue(env, ref) !== undefined
            ? { configured: true, source: "env", writable: false }
            : Object.hasOwn(file, ref)
              ? { configured: true, source: "file", writable: true }
              : { configured: false, source: "file", writable: true }
        // defineProperty keeps reserved names such as "__proto__" as ordinary own keys.
        Object.defineProperty(out, ref, { value: info, enumerable: true, writable: true, configurable: true })
      }
      return out
    },
    async set(ref, value) {
      validateRef(ref)
      validateValue(value)
      throwIfEnvShadowed(env, ref)
      await serializeWrite(documentPath, async () => {
        const refs = loadRefsSync(documentPath, warn)
        refs[ref] = value
        await persistRefs(documentPath, refs, warn, protectPath)
      })
    },
    async unset(ref) {
      validateRef(ref)
      throwIfEnvShadowed(env, ref)
      await serializeWrite(documentPath, async () => {
        const refs = loadRefsSync(documentPath, warn)
        if (!Object.hasOwn(refs, ref)) return
        delete refs[ref]
        await persistRefs(documentPath, refs, warn, protectPath)
      })
    },
    resolve(ref) {
      validateRef(ref)
      const fromEnv = envValue(env, ref)
      if (fromEnv !== undefined) return fromEnv
      return loadRefsSync(documentPath, warn)[ref]
    },
  }
}
