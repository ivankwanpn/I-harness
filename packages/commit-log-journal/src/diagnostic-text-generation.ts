import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { constants as flags, type BigIntStats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join, resolve, win32 } from 'node:path'
import { scheduler } from 'node:timers/promises'
import { TextDecoder } from 'node:util'

type Fields = Readonly<Record<string, unknown>>
type AcceptBirth = (header: Fields, digest: string) => boolean

export interface DiagnosticTextGenerationRecord {
  readonly v: 15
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

const format = 15
const chunkBytes = 64 * 1024
const digestPattern = /^[a-f0-9]{64}$/
const genesis = '0'.repeat(64)
const payloadKeys = ['at', 'entries', 'ops', 'prev', 'seq', 'v'] as const
const isFields = (value: unknown): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 64 && digestPattern.test(value)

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

/** Lexical key order, array order and JSON string escapes match native v15. Freeze the parsed values as we walk. */
function* canonicalParts(value: unknown): Generator<string> {
  if (Array.isArray(value)) {
    yield '['
    for (const [index, item] of value.entries()) {
      if (index) yield ','
      yield* canonicalParts(item)
    }
    yield ']'
    Object.freeze(value)
  } else if (isFields(value)) {
    yield '{'
    for (const [index, key] of Object.keys(value).sort().entries()) {
      if (index) yield ','
      yield JSON.stringify(key) + ':'
      yield* canonicalParts(value[key])
    }
    yield '}'
    Object.freeze(value)
  } else {
    yield JSON.stringify(value)
  }
}

function verifyRecord(line: string, seq: number, prev: string): DiagnosticTextGenerationRecord {
  const value: unknown = JSON.parse(line)
  if (!isFields(value)) throw invalid()
  if (value.v !== format) throw unsupported()
  if (
    Object.keys(value).length !== payloadKeys.length + 1 ||
    value.seq !== seq ||
    value.prev !== prev ||
    !isDigest(value.digest) ||
    typeof value.at !== 'string' ||
    !value.at.length ||
    !Array.isArray(value.entries) ||
    value.entries.length ||
    !Array.isArray(value.ops) ||
    value.ops.length !== 1
  )
    throw invalid()
  const op: unknown = value.ops[0]
  if (
    !isFields(op) ||
    Object.keys(op).length !== 2 ||
    (seq === 1 ? op.kind !== 'header' || !isFields(op.value) : op.kind !== 'meta' || !isFields(op.patch))
  )
    throw invalid()

  // Verify the actual native record encoding and hash precisely its payload, excluding the digest field.
  const hash = createHash('sha256')
  let offset = 0
  function consume(part: string, include = true) {
    if (!line.startsWith(part, offset)) throw invalid()
    offset += part.length
    if (include) hash.update(part)
  }
  consume('{')
  for (const [index, key] of payloadKeys.entries()) {
    if (index === 1) consume(',"digest":' + JSON.stringify(value.digest), false)
    if (index) consume(',')
    consume(JSON.stringify(key) + ':')
    for (const part of canonicalParts(value[key])) consume(part)
  }
  consume('}')
  if (offset !== line.length || hash.digest('hex') !== value.digest) throw invalid()
  return Object.freeze(value) as unknown as DiagnosticTextGenerationRecord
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
  let prev = genesis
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
  if (generation !== format) throw unsupported()
  if (typeof root !== 'string' || !root.trim()) throw new TypeError('Expected a native journal root')
  const rootPath = resolve(root)
  const directory = join(rootPath, sessionSegment(sessionId))
  const filePath = join(directory, 'session.v15.jsonl')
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
