import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import type { PermissionAttributes, SavedDecision } from '@ih-neo/computer-use'

/** Version of the on-disk grant document. Unknown versions fail closed. */
export const COMPUTER_USE_GRANT_FILE_VERSION = 1

export const MAX_SAVED_GRANTS = 256
const MAX_ID_LENGTH = 1024
const MAX_NAME_LENGTH = 256
const MAX_ATTRIBUTE_LENGTH = 1024
const MAX_ATTRIBUTE_VALUES = 16
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/

export type GrantLoadStatus = 'ok' | 'missing' | 'corrupt' | 'unavailable'

export interface GrantLoadResult {
  /** Validated saved decisions. Always empty unless status is 'ok'. */
  readonly decisions: readonly SavedDecision[]
  readonly status: GrantLoadStatus
}

/** Persistent storage port for saved (always allow / always deny) decisions. */
export interface ComputerUseGrantStore {
  /** Path used by the file-backed store, when one exists. */
  readonly path?: string
  /** Reads saved decisions. Never throws for a corrupt or unreadable file. */
  load(): Promise<GrantLoadResult>
  /** Persists the complete saved decision list atomically, or rejects. */
  save(decisions: readonly SavedDecision[]): Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function ownKeysOnly(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key))
}

function cleanString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) return undefined
  if (CONTROL_CHARACTERS.test(value)) return undefined
  return value
}

function cleanAttributeList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_ATTRIBUTE_VALUES) return undefined
  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of value) {
    const item = cleanString(raw, MAX_ATTRIBUTE_LENGTH)
    if (item === undefined) return undefined
    if (seen.has(item)) continue
    seen.add(item)
    result.push(item)
  }
  return result
}

function readAttributes(value: unknown): PermissionAttributes | undefined {
  if (!isRecord(value) || !ownKeysOnly(value, ['aumid', 'executable'])) return undefined
  const attributes: { aumid?: readonly string[]; executable?: readonly string[] } = {}
  if (Object.hasOwn(value, 'aumid')) {
    const aumid = cleanAttributeList(value.aumid)
    if (aumid === undefined) return undefined
    if (aumid.length > 0) attributes.aumid = Object.freeze([...aumid])
  }
  if (Object.hasOwn(value, 'executable')) {
    const executable = cleanAttributeList(value.executable)
    if (executable === undefined) return undefined
    if (executable.length > 0) attributes.executable = Object.freeze([...executable])
  }
  return Object.freeze(attributes)
}

/**
 * Validate and copy one saved decision for storage. Returns undefined for any
 * malformed record, including unknown fields, wrong types or embedded control
 * characters. Only the selector authorization id, display name and permission
 * attributes are ever stored: no code, arguments, opaque handles or secrets.
 */
export function normalizeSavedDecision(value: unknown): SavedDecision | undefined {
  if (!isRecord(value) || !ownKeysOnly(value, ['id', 'name', 'decision', 'attributes'])) return undefined
  const id = cleanString(value.id, MAX_ID_LENGTH)
  const name = cleanString(value.name, MAX_NAME_LENGTH)
  if (id === undefined || name === undefined) return undefined
  if (value.decision !== 'allow' && value.decision !== 'deny') return undefined
  let attributes: PermissionAttributes | undefined
  if (Object.hasOwn(value, 'attributes')) {
    attributes = readAttributes(value.attributes)
    if (attributes === undefined) return undefined
  }
  return Object.freeze({
    id,
    name,
    decision: value.decision,
    ...(attributes === undefined ? {} : { attributes }),
  })
}

/** Validate the complete list before writing; throws when any record is unsafe. */
export function normalizeSavedDecisions(decisions: readonly SavedDecision[]): readonly SavedDecision[] {
  if (!Array.isArray(decisions) || decisions.length > MAX_SAVED_GRANTS) {
    throw new TypeError('Saved computer-use decisions are not a bounded array.')
  }
  const result: SavedDecision[] = []
  for (const decision of decisions) {
    const normalized = normalizeSavedDecision(decision)
    if (normalized === undefined) throw new TypeError('A saved computer-use decision is malformed.')
    result.push(normalized)
  }
  return Object.freeze(result)
}

/**
 * Parse a versioned grant file. Any malformed JSON, unknown version, extra
 * field or invalid record makes the whole document corrupt; callers then
 * ignore every saved decision (fail closed) rather than trusting a prefix.
 */
export function parseComputerUseGrantFile(text: string): GrantLoadResult {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { decisions: Object.freeze([]), status: 'corrupt' }
  }
  if (!isRecord(raw) || !ownKeysOnly(raw, ['version', 'decisions'])) {
    return { decisions: Object.freeze([]), status: 'corrupt' }
  }
  if (raw.version !== COMPUTER_USE_GRANT_FILE_VERSION) {
    return { decisions: Object.freeze([]), status: 'corrupt' }
  }
  if (!Array.isArray(raw.decisions) || raw.decisions.length > MAX_SAVED_GRANTS) {
    return { decisions: Object.freeze([]), status: 'corrupt' }
  }
  const decisions: SavedDecision[] = []
  for (const value of raw.decisions) {
    const normalized = normalizeSavedDecision(value)
    if (normalized === undefined) return { decisions: Object.freeze([]), status: 'corrupt' }
    decisions.push(normalized)
  }
  return { decisions: Object.freeze(decisions), status: 'ok' }
}

/** Serialize decisions into the versioned grant document. */
export function serializeComputerUseGrantFile(decisions: readonly SavedDecision[]): string {
  const normalized = normalizeSavedDecisions(decisions)
  return JSON.stringify({ version: COMPUTER_USE_GRANT_FILE_VERSION, decisions: normalized }, null, 2) + '\n'
}

async function syncDirectory(directory: string): Promise<void> {
  let handle
  try {
    handle = await open(directory, 'r')
    await handle.sync()
  } catch {
    // Directory fsync is unavailable on some platforms (notably Windows).
    // The file itself was already fsynced before the atomic rename.
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * Versioned JSON grant store under a host-chosen state path. Writes use a
 * same-directory exclusive temp file, fsync, rename and best-effort directory
 * fsync, serialized so concurrent remember decisions never lose an update.
 * Loading corrupt, oversized or unknown-version content returns status
 * 'corrupt' with no decisions; permission/read errors return 'unavailable'.
 */
export function createFileComputerUseGrantStore(filePath: string): ComputerUseGrantStore {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new TypeError('A computer-use grant file path is required.')
  }
  const resolved = path.resolve(filePath)
  let tail: Promise<void> = Promise.resolve()

  async function write(decisions: readonly SavedDecision[]): Promise<void> {
    const body = serializeComputerUseGrantFile(decisions)
    const directory = path.dirname(resolved)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const temp = path.join(directory, `.${path.basename(resolved)}.${process.pid}.${randomUUID()}.tmp`)
    let handle
    try {
      handle = await open(temp, 'wx', 0o600)
      await handle.writeFile(body, 'utf8')
      await handle.sync()
      await handle.close()
      handle = undefined
      await rename(temp, resolved)
      await syncDirectory(directory)
    } catch (error) {
      await handle?.close().catch(() => {})
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
  }

  return {
    path: resolved,
    async load(): Promise<GrantLoadResult> {
      let text: string
      try {
        text = await readFile(resolved, 'utf8')
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code
        if (code === 'ENOENT') return { decisions: Object.freeze([]), status: 'missing' }
        return { decisions: Object.freeze([]), status: 'unavailable' }
      }
      return parseComputerUseGrantFile(text)
    },
    save(decisions: readonly SavedDecision[]): Promise<void> {
      // Validate synchronously so a malformed decision never reaches disk.
      const copy = normalizeSavedDecisions(decisions)
      const run = tail.then(
        () => write(copy),
        () => write(copy),
      )
      tail = run.then(
        () => {},
        () => {},
      )
      return run
    },
  }
}
