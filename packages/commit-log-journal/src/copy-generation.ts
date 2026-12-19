import type { BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rm, rmdir, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { durablePublish } from '@ih-neo/fs-lock'
import { generationFileName } from '@ih-neo/session-commit-log'

type Fields = Readonly<Record<string, unknown>>
type CopyOp =
  | { readonly kind: 'meta'; readonly patch: Fields }
  | { readonly kind: 'intent'; readonly id: string; readonly intent: Fields }
  | { readonly kind: 'intent-done'; readonly id: string; readonly outcome: 'committed' | 'failed' }
  | { readonly kind: 'batch'; readonly id: string; readonly prefixDigest: string }
  | { readonly kind: 'seed'; readonly parent: string; readonly cut: number; readonly digest: string }
  | { readonly kind: 'rewind'; readonly toSeq: number }
  | { readonly kind: 'delete' }

type RecordView<Entry> = {
  readonly seq: number
  readonly at: string
  readonly digest: string
  readonly entries: readonly Entry[]
  readonly ops: readonly unknown[]
}
type Reader<Entry> = {
  readonly sessionId: string
  readonly open: boolean
  header(): Fields
  records(): readonly RecordView<Entry>[]
}
type Location = { readonly root: string; readonly sessionId: string; readonly lockRoot?: string }
type Input<Entry> = { readonly entries: readonly Entry[]; readonly ops: readonly CopyOp[] }
type Closeable = { close(): Promise<void> }

/** Public native storage functions, supplied by the host. */
export interface CommitGenerationStorage<Entry> {
  readonly COMMIT_LOG_GENERATION: number
  createCommitLog(
    options: Location & { readonly now: () => Date },
    first: Input<Entry> & { readonly header: Fields },
  ): Promise<Closeable & { append(input: Input<Entry>): Promise<unknown> }>
  openCommitLog(options: Location, mode: 'read'): Promise<Closeable & Reader<Entry>>
}

export type CommitBindingEdit = {
  readonly opIndex: number
  /** Own JSON object keys and, with the opt-in, array indices within a meta patch. */
  readonly path: readonly (string | number)[]
  /** Required with explicitDerivedFields. Compared exactly to the source string. */
  readonly expected?: string
  readonly value: string
}

export type CopyCommitGenerationOptions<Entry> = {
  readonly source: Omit<Location, 'sessionId'> & { readonly reader: Reader<Entry> }
  readonly target: Omit<Location, 'lockRoot'> & { readonly header: Fields }
  readonly stagingRoot?: string
  /** Derived field names the host has verified for this same-kind meta ledger. */
  readonly explicitDerivedFields?: readonly string[]
  /** Verified old-to-new job IDs for comparisons across jobs in this relocation. */
  readonly verifiedJobIds?: ReadonlyMap<string, string>
  /** Called in commit order, including birth. The header op is omitted. */
  readonly transformOps?: (record: {
    readonly seq: number
    readonly ops: readonly CopyOp[]
  }) => readonly CommitBindingEdit[] | undefined
}

type GenerationAnchors = { readonly birth: string; readonly head: string }

export type CommitGenerationReceipt = {
  readonly source: GenerationAnchors
  readonly target: GenerationAnchors
  /** Includes the birth record. */
  readonly records: number
  readonly checks: {
    readonly timestamps: true
    readonly entries: true
    readonly ops: true
    readonly reboundFields: number
  }
  /** The generation was published. A staging directory could not be removed. */
  readonly stagingCleanup?: { readonly path: string; readonly cause: unknown }
}

const copyableKinds = new Set(['meta', 'intent', 'intent-done', 'batch', 'seed', 'rewind', 'delete'])
const bindingFields = new Set(['sessionId', 'birth', 'directoryId', 'workspace'])
const derivedBindingFields = new Set([
  'jobId',
  'originalJob',
  'owner',
  'summaryKey',
  'key',
  'sessionBirth',
  'sourceSessionId',
  'sourceSha256',
  'sha256',
  'recordSha256',
  'reviewJob',
  'id',
  'digest',
  'newEvidence',
  'inputId',
])
const arrayIndex = /^(?:0|[1-9][0-9]*)(?![\s\S])/u
const receiptInputPath = ['neoJob', 'receipt', 'inputId']
const comparisonPath = ['neoJob', 'receipt', 'inputComparison']
const previousInputPath = [...comparisonPath, 'previous', 'inputId']
const forbiddenBindingParts = new Set(['__proto__', 'constructor', 'prototype', 'neoTextFact'])
const protectedPayloadParts = new Set([
  'text',
  'content',
  'answer',
  'prompt',
  'messages',
  'transcript',
  'transcriptJson',
  'reply',
  'modelReply',
  'modelResponse',
  'argumentsJson',
  'report',
  'output',
  'body',
])

function failure(code: string, message: string, cause?: unknown) {
  return Object.assign(new Error(message, { cause }), { code })
}

function sessionSegment(id: string) {
  if (
    typeof id !== 'string' ||
    !id ||
    /[<>:"/\\|?*\u0000-\u001f]/u.test(id) ||
    /[. ]$/u.test(id) ||
    /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/iu.test(id)
  )
    throw new TypeError('Expected a portable native session ID')
  return id
}

function isFields(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function copyable(op: unknown): op is CopyOp {
  return isFields(op) && typeof op.kind === 'string' && copyableKinds.has(op.kind)
}

function invalidBinding(message = 'Expected an existing string binding in a meta patch') {
  return failure('COPY_INVALID_REBIND', message)
}

function optedInFields(fields: readonly string[] | undefined) {
  if (fields === undefined) return new Set<string>()
  if (!Array.isArray(fields) || !Array.from(fields).every((field) => derivedBindingFields.has(field)))
    throw invalidBinding('Expected supported derived binding field names')
  return new Set(fields)
}

/** Walk only enumerable own JSON data. Array indices require the derived-field opt-in. */
function bindingProperty(parent: unknown, part: string | number, derived: boolean) {
  if (Array.isArray(parent)) {
    if (!derived || !arrayIndex.test(String(part)) || Number(part) >= parent.length) throw invalidBinding()
  } else {
    if (typeof part !== 'string' || !isFields(parent)) throw invalidBinding()
    const prototype = Object.getPrototypeOf(parent)
    if (prototype !== Object.prototype && prototype !== null) throw invalidBinding()
  }
  const data = Object.getOwnPropertyDescriptor(parent, part)
  if (!data?.enumerable || !('value' in data)) throw invalidBinding()
  return { parent, value: data.value as unknown }
}

function permitsBinding(path: readonly string[], parent: object, enabled: ReadonlySet<string>, patch: Fields) {
  const key = path.at(-1)!
  const container = path.at(-2)
  // General binding names must not open other fields inside a usage comparison.
  if (comparisonPath.every((part, index) => path[index] === part))
    return enabled.has('inputId') && isDeepStrictEqual(path, previousInputPath)
  if (bindingFields.has(key)) return true
  if (Array.isArray(parent)) return container === 'newEvidence' && enabled.has('newEvidence')
  if (!enabled.has(key)) return false
  switch (key) {
    case 'sha256':
      return container === 'source'
    case 'id':
    case 'digest':
      return (
        container === 'evidence' ||
        (arrayIndex.test(container ?? '') &&
          (path.at(-3) === 'evidence' || (path.at(-3) === 'facts' && path.at(-4) === 'completion')))
      )
    case 'key':
      return Object.getOwnPropertyDescriptor(parent, 'kind')?.value === 'historical-model-summary'
    case 'inputId': {
      if (path.length !== 3 || path[0] !== 'neoJob') return false
      if (container === 'receipt') return true
      // Only the job's own progress record can rebind its attempt coordinate.
      // Never rewrite a nested observation in a tool or a user payload.
      return (
        container === 'observation' && bindingProperty(patch.neoJob, 'type', true).value === 'model-retry'
      )
    }
    case 'newEvidence':
      return false
    default:
      return true
  }
}

type RecordBindings = Map<string, Pick<CommitBindingEdit, 'expected' | 'value'>>

function jobStep(coordinate: unknown) {
  const { value } = bindingProperty(coordinate, 'step', true)
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw invalidBinding('Expected a positive background model step')
  return value
}

// Check both coordinates after all edits so their order cannot affect the result.
function verifyComparedInputs(
  ops: readonly CopyOp[],
  seen: RecordBindings,
  source: Fields,
  target: Fields,
  jobIds: ReadonlyMap<string, string> | undefined,
) {
  for (const [opIndex, op] of ops.entries()) {
    if (op.kind !== 'meta') continue
    const job = op.patch.neoJob
    if (!isFields(job) || !isFields(job.receipt)) continue
    const comparison = job.receipt.inputComparison
    if (!isFields(comparison) || !Object.hasOwn(comparison, 'previous')) continue
    const current = seen.get(JSON.stringify([opIndex, ...receiptInputPath]))
    const previous = seen.get(JSON.stringify([opIndex, ...previousInputPath]))
    if (!current && !previous) continue
    if (
      source.kind !== 'ih-neo/background-job' ||
      bindingProperty(job, 'type', true).value !== 'model-usage' ||
      !current?.expected ||
      !previous?.expected ||
      current.expected !== source.id ||
      current.value !== target.id ||
      source.id === target.id
    )
      throw invalidBinding('Expected paired input edits for the source and target background jobs')

    // Step numbers are ordered only within a job. Another job can also be at step one.
    if (previous.expected === current.expected) {
      if (previous.value !== current.value || jobStep(comparison.previous) >= jobStep(job.receipt))
        throw invalidBinding('Expected an earlier step of the same background job')
    } else if (
      !jobIds ||
      jobIds.get(current.expected) !== current.value ||
      jobIds.get(previous.expected) !== previous.value ||
      previous.value === previous.expected ||
      previous.value === current.value
    )
      throw invalidBinding('Expected distinct verified mappings for both background jobs')
  }
}

function editBinding(
  ops: readonly CopyOp[],
  edit: CommitBindingEdit,
  enabled: ReadonlySet<string>,
  seen: RecordBindings,
) {
  if (!isFields(edit)) throw invalidBinding()
  const { opIndex, path: requestedPath, expected, value: replacement } = edit
  // Walk, authorize and pair the same path even when the caller supplies a mutable array.
  const path = Array.isArray(requestedPath) ? Array.from(requestedPath) : []
  const derived = enabled.size > 0
  if (
    !Number.isSafeInteger(opIndex) ||
    !path.length ||
    typeof replacement !== 'string' ||
    !replacement ||
    path.some(
      (part) =>
        (typeof part !== 'string' && typeof part !== 'number') ||
        forbiddenBindingParts.has(String(part)) ||
        (derived && protectedPayloadParts.has(String(part))),
    )
  )
    throw invalidBinding()
  const op = ops[opIndex]
  if (op?.kind !== 'meta') throw invalidBinding()
  const key = path.at(-1)!
  let container: unknown = op.patch
  for (const part of path.slice(0, -1)) container = bindingProperty(container, part, derived).value
  const { parent, value } = bindingProperty(container, key, derived)
  const names = path.map(String)
  if (!permitsBinding(names, parent, enabled, op.patch)) throw invalidBinding()
  if (derived || expected !== undefined) {
    if (!Object.hasOwn(edit, 'expected') || typeof expected !== 'string' || value !== expected)
      throw invalidBinding('Binding does not match the expected source string')
  }
  if (derived) {
    const coordinate = JSON.stringify([opIndex, ...names])
    if (seen.has(coordinate)) throw invalidBinding('Expected one edit per binding in a record')
    seen.set(coordinate, { expected, value: replacement })
  }
  if (typeof value !== 'string') throw invalidBinding()
  if (value === replacement) return 0
  Object.defineProperty(parent, key, { value: replacement })
  return 1
}
function anchors(records: readonly RecordView<unknown>[]): GenerationAnchors {
  const anchor = (record: RecordView<unknown>) => record.seq - 1 + '.' + record.digest
  return { birth: anchor(records[0]!), head: anchor(records.at(-1)!) }
}

async function withLog<T, Log extends Closeable>(
  pending: Promise<Log>,
  work: (log: Log) => T | Promise<T>,
): Promise<T> {
  try {
    const log = await pending
    try {
      return await work(log)
    } finally {
      await log.close()
    }
  } catch (cause) {
    const error = cause as { code?: string; cleanup?: Closeable } | null
    if (error?.code === 'COMMIT_LOG_CLEANUP_REQUIRED' && error.cleanup) {
      try {
        await error.cleanup.close()
      } catch (cleanupError) {
        throw new AggregateError([cause, cleanupError], 'Native commit-log cleanup failed', { cause })
      }
    }
    throw cause
  }
}
async function completeGeneration(file: string, role: 'Source' | 'Staged target') {
  const code = role === 'Source' ? 'COPY_SOURCE_INCOMPLETE' : 'COPY_VERIFICATION_FAILED'
  const version = await lstat(file, { bigint: true })
  if (!version.isFile() || version.size === 0n)
    throw failure(code, role + ' generation must be a non-empty regular file')
  return withLog(open(file, 'r'), async (handle) => {
    const finalByte = Buffer.alloc(1)
    const { bytesRead } = await handle.read(finalByte, 0, 1, version.size - 1n)
    if (
      bytesRead !== 1 ||
      finalByte[0] !== 10 ||
      !sameFileVersion(version, await handle.stat({ bigint: true }))
    )
      throw failure(code, role + ' generation is incomplete or changed during inspection')
    return version
  })
}

function sameFileVersion(a: BigIntStats, b: BigIntStats) {
  return (
    b.isFile() &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.birthtimeNs === b.birthtimeNs &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  )
}

function changedSource() {
  return failure('COPY_SOURCE_CHANGED', 'Source no longer matches the supplied native snapshot')
}

async function assertMissing(directory: string) {
  try {
    await lstat(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  throw failure('COPY_TARGET_EXISTS', 'Target session location already exists')
}

async function discardUnconfirmedPublication(stagedFile: string, finalFile: string, stagedVersion: BigIntStats) {
  const stillOurUnchangedFile = (current: BigIntStats) =>
    current.isFile() &&
    current.dev === stagedVersion.dev &&
    current.ino === stagedVersion.ino &&
    current.size === stagedVersion.size &&
    current.birthtimeNs === stagedVersion.birthtimeNs &&
    current.mtimeNs === stagedVersion.mtimeNs
  let published: BigIntStats
  try {
    published = await lstat(finalFile, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  // A failed durability barrier can follow a successful POSIX hard link. Remove
  // that name only while it still is our unchanged staged inode; a concurrent
  // writer that replaced, removed or appended to it owns the outcome instead.
  // Linking updates ctime, so identity uses the remaining full version fields.
  if (!stillOurUnchangedFile(published)) return
  let staged: BigIntStats
  try {
    staged = await lstat(stagedFile, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (stillOurUnchangedFile(staged)) await unlink(finalFile)
}

async function publish(
  stagedFile: string,
  directory: string,
  fileName: string,
  stagedVersion: BigIntStats,
  verify: () => Promise<void>,
) {
  try {
    await mkdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw failure('COPY_TARGET_EXISTS', 'Target session location already exists', error)
    throw error
  }
  const finalFile = join(directory, fileName)
  try {
    await verify()
    await durablePublish(stagedFile, finalFile, { replace: false })
  } catch (cause) {
    let rollbackError: unknown
    try {
      await discardUnconfirmedPublication(stagedFile, finalFile, stagedVersion)
    } catch (error) {
      rollbackError = error
    }
    // Remove the reservation only if it is still empty. A native writer may have won publication.
    await rmdir(directory).catch(() => {})
    if (rollbackError !== undefined)
      throw new AggregateError(
        [cause, rollbackError],
        'Target generation publication failed and its unconfirmed name could not be removed',
        { cause },
      )
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST')
      throw failure('COPY_TARGET_EXISTS', 'Target generation already exists', cause)
    throw cause
  }
}

/** Copy a verified native generation and publish the complete result at a fresh location. */
export async function copyCommitGeneration<Entry>(
  storage: CommitGenerationStorage<Entry>,
  {
    source,
    target,
    stagingRoot,
    explicitDerivedFields,
    verifiedJobIds,
    transformOps,
  }: CopyCommitGenerationOptions<Entry>,
): Promise<CommitGenerationReceipt> {
  const enabled = optedInFields(explicitDerivedFields)
  if (
    verifiedJobIds !== undefined &&
    (typeof verifiedJobIds?.get !== 'function' || typeof verifiedJobIds[Symbol.iterator] !== 'function')
  )
    throw invalidBinding('Expected a verified job ID map')
  // Capture the host's authorization before any I/O or transform callback can change it.
  const jobIds = verifiedJobIds === undefined ? undefined : new Map(verifiedJobIds)
  const reader = source.reader
  if (!reader.open) throw changedSource()
  const snapshot = reader.records().slice()
  const sourceHeader = reader.header()
  const targetHeader = structuredClone(target.header)
  const sourceId = sessionSegment(reader.sessionId)
  const targetId = sessionSegment(target.sessionId)
  const requestedRoot = resolve(target.root)
  const requestedStage = stagingRoot === undefined ? undefined : resolve(stagingRoot)
  if (!isFields(targetHeader)) throw new TypeError('Expected a target header object')
  const version = storage.COMMIT_LOG_GENERATION
  if (!Number.isSafeInteger(version) || version < 1) throw new TypeError('Invalid native generation version')
  const fileName = generationFileName(version)
  const sourceRoot = await realpath(source.root)
  const sourceFile = join(sourceRoot, sourceId, fileName)
  const sourceLocation = { root: sourceRoot, sessionId: sourceId, lockRoot: source.lockRoot }
  const sourceVersion = await completeGeneration(sourceFile, 'Source')
  const records = await withLog(storage.openCommitLog(sourceLocation, 'read'), (fresh) => {
    const records = fresh.records()
    if (
      !records.length ||
      !isDeepStrictEqual(snapshot, records) ||
      !isDeepStrictEqual(sourceHeader, fresh.header())
    )
      throw changedSource()
    return records
  })
  const checkSource = async () => {
    const current = await lstat(sourceFile, { bigint: true }).catch((cause) => {
      throw failure('COPY_SOURCE_CHANGED', 'Source generation is unavailable', cause)
    })
    if (
      !sameFileVersion(sourceVersion, current) ||
      !reader.open ||
      !isDeepStrictEqual(snapshot, reader.records())
    )
      throw changedSource()
  }
  await checkSource()

  const birth = records[0]!
  if (
    !isFields(birth.ops[0]) ||
    birth.ops[0].kind !== 'header' ||
    !isDeepStrictEqual(birth.ops[0].value, sourceHeader)
  )
    throw failure('COPY_SOURCE_INCOMPLETE', 'Expected a native birth header')
  // Check the entire generation, including operations later cleared or rewound.
  const originalOps = records.map(({ seq, ops }) => {
    const copy = seq === 1 ? ops.slice(1) : ops
    if (!copy.every(copyable))
      throw failure('COPY_UNSUPPORTED_OP', `Unsupported native operation at commit ${seq}`)
    return copy
  })

  if (
    enabled.size &&
    (typeof sourceHeader.kind !== 'string' ||
      !sourceHeader.kind ||
      sourceHeader.kind === 'ih-neo/text-session' ||
      sourceHeader.kind !== targetHeader.kind ||
      records.some(({ entries }) => entries.length > 0) ||
      originalOps.some((ops) => ops.some(({ kind }) => kind !== 'meta')))
  )
    throw invalidBinding('Derived bindings require a same-kind non-text meta ledger')

  await mkdir(requestedRoot, { recursive: true })
  const root = await realpath(requestedRoot)
  const targetDirectory = join(root, targetId)
  await assertMissing(targetDirectory)
  const stageRoot = requestedStage === undefined ? root : await realpath(requestedStage)
  const stage = await mkdtemp(join(stageRoot, '.commit-copy-'))
  const cleanup = () => rm(stage, { recursive: true, force: true })
  const staged = { root: stage, sessionId: targetId }
  let receipt: CommitGenerationReceipt
  try {
    let reboundFields = 0
    const prepared = records.map(({ seq, at, entries }, index) => {
      const now = new Date(at)
      if (!Number.isFinite(now.getTime()) || now.toISOString() !== at)
        throw failure('COPY_SOURCE_INCOMPLETE', `Native timestamp cannot be preserved at commit ${seq}`)
      const original = originalOps[index]!
      const edits = transformOps?.({ seq, ops: structuredClone(original) })
      if (edits !== undefined && !Array.isArray(edits))
        throw invalidBinding('Expected an array of binding edits')
      const ops = edits?.length ? structuredClone(original) : original
      if (edits?.length) {
        const seen: RecordBindings = new Map()
        for (const edit of edits) reboundFields += editBinding(ops, edit, enabled, seen)
        if (enabled.has('inputId')) verifyComparedInputs(ops, seen, sourceHeader, targetHeader, jobIds)
      }
      return { at, entries, ops }
    })

    let at = birth.at
    const { entries, ops } = prepared[0]!
    const first = { header: targetHeader, entries, ops }
    const writer = storage.createCommitLog({ ...staged, now: () => new Date(at) }, first)
    await withLog(writer, async (log) => {
      for (const input of prepared.slice(1)) {
        at = input.at
        await log.append({ entries: input.entries, ops: input.ops })
      }
    })
    const copiedFile = join(stage, targetId, fileName)
    const copiedVersion = await completeGeneration(copiedFile, 'Staged target')
    const targetAnchors = await withLog(storage.openCommitLog(staged, 'read'), (log) => {
      const stored = log.records()
      if (
        stored.length !== prepared.length ||
        !isDeepStrictEqual(log.header(), targetHeader) ||
        stored.some(({ seq, at, entries, ops }, index) => {
          const expected = prepared[index]!
          const expectedOps =
            index === 0 ? [{ kind: 'header', value: targetHeader }, ...expected.ops] : expected.ops
          return (
            seq !== index + 1 ||
            at !== expected.at ||
            !isDeepStrictEqual(entries, expected.entries) ||
            !isDeepStrictEqual(ops, expectedOps)
          )
        })
      )
        throw failure('COPY_VERIFICATION_FAILED', 'Staged generation does not match the planned copy')
      return anchors(stored)
    })

    receipt = {
      source: anchors(records),
      target: targetAnchors,
      records: records.length,
      checks: { timestamps: true, entries: true, ops: true, reboundFields },
    }
    await publish(copiedFile, targetDirectory, fileName, copiedVersion, async () => {
      if (!sameFileVersion(copiedVersion, await lstat(copiedFile, { bigint: true })))
        throw failure('COPY_VERIFICATION_FAILED', 'Staged generation changed after verification')
      await checkSource()
    })
  } catch (cause) {
    try {
      await cleanup()
    } catch (cleanupError) {
      throw new AggregateError(
        [cause, cleanupError],
        `Commit copy failed to remove staging directory ${stage}`,
      )
    }
    throw cause
  }
  try {
    await cleanup()
  } catch (cause) {
    return { ...receipt, stagingCleanup: { path: stage, cause } }
  }
  return receipt
}
