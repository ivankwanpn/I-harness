import { Buffer } from 'node:buffer'
import { constants as flags, type BigIntStats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join, resolve, win32 } from 'node:path'
import { scheduler } from 'node:timers/promises'
import { TextDecoder } from 'node:util'
import {
  COMMIT_FORMAT_VERSION,
  CommitFormatError,
  GENESIS_PREV,
  decodeCommit,
  encodeCommit,
  generationFileName,
} from '@ih-neo/session-commit-log'

type Fields = Readonly<Record<string, unknown>>
type AcceptBirth = (header: Fields, digest: string) => boolean

export interface DiagnosticTextGenerationRecord {
  readonly v: typeof COMMIT_FORMAT_VERSION
  readonly seq: number
  readonly prev: string
  readonly at: string
  readonly digest: string
  readonly entries: readonly []
  readonly ops: readonly unknown[]
}

/** A detached native record snapshot. It owns no open descriptor or lease. */
export interface DiagnosticTextGenerationSnapshot {
  readonly open: true
  readonly mode: 'read'
  readonly sessionId: string
  header(): Fields
  records(): readonly DiagnosticTextGenerationRecord[]
}

type FileVersion = {
  readonly root: BigIntStats
  readonly directory: BigIntStats
  readonly file: BigIntStats
}

const chunkBytes = 64 * 1024
const isFields = (value: unknown): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const failure = (code: string, message: string) => Object.assign(Error(message), { code })
const unsupported = () =>
  failure('DIAGNOSTIC_GENERATION_UNSUPPORTED', 'Unsupported native text generation format.')
const invalid = () =>
  failure('DIAGNOSTIC_GENERATION_INVALID', 'Invalid or incomplete native text generation.')
const unstable = () =>
  failure('DIAGNOSTIC_GENERATION_UNSTABLE', 'The native generation changed during capture.')
const unavailable = () =>
  failure('DIAGNOSTIC_GENERATION_UNAVAILABLE', 'The native generation could not be read safely.')

function sessionSegment(sessionId: string) {
  if (
    typeof sessionId !== 'string' ||
    !sessionId ||
    sessionId === '.' ||
    sessionId === '..' ||
    /[/\\\u0000]/u.test(sessionId) ||
    win32.parse(sessionId).root
  )
    throw new TypeError('Expected a native session ID path segment')
  if (
    process.platform === 'win32' &&
    (/[<>:"|?*\u0001-\u001f]/u.test(sessionId) ||
      /[. ]$/u.test(sessionId) ||
      /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/iu.test(sessionId))
  )
    throw new TypeError('Expected a native Windows session ID')
  return sessionId
}

function sameIdentity(a: BigIntStats, b: BigIntStats) {
  return a.ino > 0n && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs
}

function sameVersion(a: BigIntStats, b: BigIntStats) {
  return sameIdentity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw unavailable()
  }
}

async function inspect(
  rootPath: string,
  directoryPath: string,
  filePath: string,
): Promise<FileVersion | undefined> {
  const root = await statIfPresent(rootPath)
  if (!root) return
  if (!root.isDirectory()) throw unavailable()
  const directory = await statIfPresent(directoryPath)
  if (directory && !directory.isDirectory()) throw unavailable()
  const file = directory && (await statIfPresent(filePath))
  if (file && !file.isFile()) throw unavailable()
  if (!directory || !file) {
    const rootNow = await statIfPresent(rootPath)
    const directoryNow = directory && (await statIfPresent(directoryPath))
    if (
      !rootNow ||
      !sameVersion(root, rootNow) ||
      (directory && (!directoryNow || !sameVersion(directory, directoryNow)))
    )
      throw unstable()
    return
  }
  return { root, directory, file }
}

function verifyRecord(line: string, seq: number, prev: string): DiagnosticTextGenerationRecord {
  let decoded: ReturnType<typeof decodeCommit>
  try {
    decoded = decodeCommit(line)
    if (
      decoded.seq !== seq ||
      decoded.prev !== prev ||
      decoded.entries.length !== 0 ||
      decoded.ops.length !== 1
    )
      throw invalid()
    const op = decoded.ops[0]!
    if (seq === 1 ? op.kind !== 'header' : op.kind !== 'meta') throw invalid()
    // Re-encoding the decoded payload rejects extra keys, alternate JSON
    // spellings, whitespace and non-canonical key order. decodeCommit froze
    // the verified record tree.
    const { digest: _digest, ...payload } = decoded
    if (encodeCommit(payload) !== line) throw invalid()
  } catch (error) {
    if (error instanceof CommitFormatError && error.code === 'version') throw unsupported()
    throw invalid()
  }
  return decoded as unknown as DiagnosticTextGenerationRecord
}

function birthHeader(record: DiagnosticTextGenerationRecord): Fields {
  return (record.ops[0] as { readonly value: Fields }).value
}

async function readRecords(file: FileHandle, size: bigint, acceptBirth: AcceptBirth, signal?: AbortSignal) {
  const records: DiagnosticTextGenerationRecord[] = []
  const block = Buffer.allocUnsafe(chunkBytes)
  const blockSize = BigInt(chunkBytes)
  // Keep only the fragments of the line currently being read. A code point
  // split across reads remains in this decoder until its continuation arrives.
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let pending: string[] | undefined
  let remaining = size
  let prev = GENESIS_PREV
  while (remaining > 0n) {
    signal?.throwIfAborted()
    const length = remaining < blockSize ? Number(remaining) : chunkBytes
    const { bytesRead } = await file.read(block, 0, length, null).catch(() => {
      throw unavailable()
    })
    if (!bytesRead) throw unstable()
    remaining -= BigInt(bytesRead)
    const chunk = block.subarray(0, bytesRead)
    let start = 0
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      if ((records.length & 127) === 0) {
        await scheduler.yield()
        signal?.throwIfAborted()
      }
      let line = utf8.decode(chunk.subarray(start, end))
      if (pending) {
        pending.push(line)
        line = pending.join('')
        pending = undefined
      }
      const record = verifyRecord(line, records.length + 1, prev)
      if (record.seq === 1) {
        const accepted = acceptBirth(birthHeader(record), record.digest)
        if (accepted === false) return undefined
        if (accepted !== true) throw invalid()
      }
      records.push(record)
      prev = record.digest
      start = end + 1
    }
    if (start < chunk.length) (pending ??= []).push(utf8.decode(chunk.subarray(start), { stream: true }))
  }
  if (pending || !records.length) throw invalid()
  return Object.freeze(records)
}

function snapshotOf(
  sessionId: string,
  records: readonly DiagnosticTextGenerationRecord[],
): DiagnosticTextGenerationSnapshot {
  const header = birthHeader(records[0]!)
  return Object.freeze({
    sessionId,
    open: true,
    mode: 'read',
    header: () => header,
    records: () => records,
  })
}

export async function captureDiagnosticTextGeneration<Verified>(
  root: string,
  sessionId: string,
  generation: number,
  signal: AbortSignal | undefined,
  acceptBirth: AcceptBirth,
  verifyText: (reader: DiagnosticTextGenerationSnapshot) => Verified,
): Promise<Verified | undefined> {
  signal?.throwIfAborted()
  if (generation !== COMMIT_FORMAT_VERSION) throw unsupported()
  if (typeof root !== 'string' || !root.trim()) throw new TypeError('Expected a native journal root')
  const rootPath = resolve(root)
  const directory = join(rootPath, sessionSegment(sessionId))
  const filePath = join(directory, generationFileName(generation))
  const observed = await inspect(rootPath, directory, filePath)
  signal?.throwIfAborted()
  if (!observed) return
  const version = observed

  const file = await open(filePath, flags.O_RDONLY | (flags.O_NOFOLLOW ?? 0) | (flags.O_NONBLOCK ?? 0)).catch(
    (error: NodeJS.ErrnoException) => {
      throw ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code ?? '') ? unstable() : unavailable()
    },
  )
  try {
    async function checkCapture() {
      signal?.throwIfAborted()
      const descriptor = await file.stat({ bigint: true }).catch(() => {
        throw unavailable()
      })
      const current = await inspect(rootPath, directory, filePath)
      if (
        !current ||
        !descriptor.isFile() ||
        !sameIdentity(version.root, current.root) ||
        !sameIdentity(version.directory, current.directory) ||
        !sameVersion(version.file, current.file) ||
        !sameVersion(version.file, descriptor)
      )
        throw unstable()
    }
    await checkCapture()
    let verified: Verified | undefined
    try {
      const records = await readRecords(file, version.file.size, acceptBirth, signal)
      if (records) verified = verifyText(snapshotOf(sessionId, records))
    } catch (error) {
      signal?.throwIfAborted()
      const code = (error as { code?: string })?.code
      if (
        code === 'DIAGNOSTIC_GENERATION_UNSUPPORTED' ||
        code === 'DIAGNOSTIC_GENERATION_UNSTABLE' ||
        code === 'DIAGNOSTIC_GENERATION_UNAVAILABLE'
      )
        throw error
      throw invalid()
    }
    await checkCapture()
    signal?.throwIfAborted()
    return verified
  } finally {
    await file.close()
  }
}
