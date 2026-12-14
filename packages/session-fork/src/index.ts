import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

export interface ForkOperation {
  readonly version: 1
  readonly operationId: string
  readonly sourceSessionId: string
  readonly sourceAnchor: string
  readonly boundary: 'before' | 'through'
  readonly sourceInputId?: string
  readonly targetSessionId: string
}
export interface ForkBirth {
  readonly version: 1
  readonly operation: ForkOperation
  readonly sourceBirth: string
  readonly contentDigest: string
  readonly ownerVerifier: string
}
export interface ForkSnapshot {
  readonly sourceBirth: string
  /** Exact portable snapshot, already authorized and pinned at the operation's source anchor. */
  readonly content: string
}
export interface ForkHeader {
  readonly fork: ForkBirth
  readonly forkContent: string
}
export type ForkLineage = Readonly<
  Pick<ForkOperation, 'sourceSessionId' | 'sourceAnchor' | 'boundary' | 'sourceInputId'> &
    Pick<ForkBirth, 'sourceBirth'>
>
export interface ForkWriter {
  readonly open: boolean
  readonly mode: string
  readonly sessionId: string
  header(): Readonly<Record<string, unknown>>
  close(): Promise<void>
}
/** The creator receives the exclusive writer from publication. acquire checks the guard before maintenance. */
export interface ForkStorage<W extends ForkWriter> {
  readonly scope: string
  observe(id: string): Promise<Readonly<Record<string, unknown>> | undefined>
  create(id: string, fields: ForkHeader): Promise<W>
  acquire(id: string, check: (header: Readonly<Record<string, unknown>>) => void): Promise<W>
  contention(cause: unknown): boolean
  owns(writer: W): boolean
}
const digestPattern = /^[a-f0-9]{64}$/
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const forkTargetPrefix = 'fork-'
export const denied = () =>
  Object.assign(Error('無法授權此分支操作。'), {
    code: 'FACT_OWNER_PROOF_REQUIRED',
    reason: 'legacy-no-proof',
    publicMessage: '無法授權此分支操作。',
  })
export const ownerChanged = () =>
  Object.assign(Error('子會話的 writer 已由其他呼叫者持有。'), {
    code: 'FACT_OWNER_UNSUPPORTED',
    publicMessage: '子會話的 writer 已由其他呼叫者持有。',
  })
const invalid = () => Object.assign(Error('Invalid fork operation.'), { code: 'INVALID_FORK_OPERATION' })
const snapshotInvalid = (message: string) => Object.assign(Error(message), { code: 'FORK_SNAPSHOT_INVALID' })
const sessionName = (s: unknown): s is string =>
  typeof s === 'string' &&
  s.length > 0 &&
  s.length <= 256 &&
  s !== '.' &&
  s !== '..' &&
  !/[\u0000-\u001f/\\:]/.test(s)
const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

/** Select candidate IDs for a stored-header read. */
export function isForkTargetId(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith(forkTargetPrefix) && uuid.test(id.slice(forkTargetPrefix.length))
}

export function readForkOperation(v: unknown): ForkOperation {
  if (
    !record(v) ||
    v.version !== 1 ||
    typeof v.operationId !== 'string' ||
    !uuid.test(v.operationId) ||
    !sessionName(v.sourceSessionId) ||
    typeof v.sourceAnchor !== 'string' ||
    !/^(0|[1-9]\d{0,15})\.[a-f0-9]{64}$/.test(v.sourceAnchor) ||
    !Number.isSafeInteger(Number(v.sourceAnchor.split('.')[0])) ||
    (v.boundary !== 'before' && v.boundary !== 'through') ||
    (v.sourceInputId !== undefined && (typeof v.sourceInputId !== 'string' || !v.sourceInputId.trim())) ||
    v.targetSessionId !== forkTargetPrefix + v.operationId ||
    v.sourceSessionId === v.targetSessionId
  )
    throw invalid()
  return Object.freeze({
    version: 1,
    operationId: v.operationId,
    sourceSessionId: v.sourceSessionId,
    sourceAnchor: v.sourceAnchor,
    boundary: v.boundary,
    ...(v.sourceInputId !== undefined && { sourceInputId: v.sourceInputId }),
    targetSessionId: v.targetSessionId,
  })
}
/** Caller retains this secret before the first request. Only operation can be published. */
export function newForkRequest(
  sourceSessionId: string,
  sourceAnchor: string,
  boundary: 'before' | 'through' = 'through',
  options: { operationId?: string; sourceInputId?: string } = {},
) {
  const operationId = options.operationId ?? randomUUID()
  return {
    operation: readForkOperation({
      version: 1,
      operationId,
      sourceSessionId,
      sourceAnchor,
      boundary,
      sourceInputId: options.sourceInputId,
      targetSessionId: forkTargetPrefix + operationId,
    }),
    proof: newForkProof(),
  }
}
export const newForkProof = () => randomBytes(32).toString('base64url')
function key(proof: unknown) {
  if (typeof proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(proof)) throw denied()
  const bytes = Buffer.from(proof, 'base64url')
  if (bytes.length !== 32 || bytes.toString('base64url') !== proof) throw denied()
  return bytes
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
function seal(scope: string, op: ForkOperation, sourceBirth: string, digest: string, proof: unknown) {
  return createHmac('sha256', key(proof))
    .update(
      JSON.stringify([
        'ih-neo/fork-owner/v1',
        scope,
        op.operationId,
        op.sourceSessionId,
        op.sourceAnchor,
        op.boundary,
        op.sourceInputId ?? null,
        op.targetSessionId,
        sourceBirth,
        digest,
      ]),
    )
    .digest('hex')
}
function sameHex(actual: unknown, expected: string) {
  return (
    typeof actual === 'string' &&
    digestPattern.test(actual) &&
    timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'))
  )
}
export function forkBirth(
  scope: string,
  raw: ForkOperation,
  proof: unknown,
  snapshot: ForkSnapshot,
): ForkHeader {
  const operation = readForkOperation(raw)
  if (!scope || !digestPattern.test(snapshot.sourceBirth) || typeof snapshot.content !== 'string')
    throw invalid()
  const contentDigest = hash(snapshot.content)
  const fork = Object.freeze({
    version: 1 as const,
    operation,
    sourceBirth: snapshot.sourceBirth,
    contentDigest,
    ownerVerifier: seal(scope, operation, snapshot.sourceBirth, contentDigest, proof),
  })
  return Object.freeze({ fork, forkContent: snapshot.content })
}
function readStoredFork(header: Readonly<Record<string, unknown>> | undefined, targetSessionId: string) {
  const item = header?.fork
  const content = header?.forkContent
  if (
    !record(item) ||
    item.version !== 1 ||
    !record(item.operation) ||
    typeof item.contentDigest !== 'string' ||
    !digestPattern.test(item.contentDigest) ||
    typeof item.sourceBirth !== 'string' ||
    !digestPattern.test(item.sourceBirth) ||
    typeof item.ownerVerifier !== 'string' ||
    !digestPattern.test(item.ownerVerifier) ||
    typeof content !== 'string'
  )
    return
  let operation: ForkOperation
  try {
    operation = readForkOperation(item.operation)
  } catch {
    return
  }
  if (operation.targetSessionId !== targetSessionId) return
  return {
    content,
    birth: Object.freeze({
      version: 1 as const,
      operation,
      contentDigest: item.contentDigest,
      sourceBirth: item.sourceBirth,
      ownerVerifier: item.ownerVerifier,
    }),
  }
}

function snapshotMatches(stored: NonNullable<ReturnType<typeof readStoredFork>>) {
  return hash(stored.content) === stored.birth.contentDigest
}

/** Read lineage from a committed header. Storage integrity is established by the caller's reader. */
export function readForkLineage(header: unknown, expectedTargetSessionId: string): ForkLineage | undefined {
  const invalidLineage = () => snapshotInvalid('Invalid stored fork lineage.')
  if (
    !sessionName(expectedTargetSessionId) ||
    !record(header) ||
    (header.sessionId !== undefined && header.sessionId !== expectedTargetSessionId)
  )
    throw invalidLineage()
  if (header.fork === undefined && header.forkContent === undefined) return
  const stored = readStoredFork(header, expectedTargetSessionId)
  if (!stored || !snapshotMatches(stored)) throw invalidLineage()
  const { sourceSessionId, sourceAnchor, boundary, sourceInputId } = stored.birth.operation
  return Object.freeze({
    sourceSessionId,
    sourceBirth: stored.birth.sourceBirth,
    sourceAnchor,
    boundary,
    ...(sourceInputId !== undefined && { sourceInputId }),
  })
}

export function verifyFork(
  scope: string,
  raw: ForkOperation,
  proof: unknown,
  header: Readonly<Record<string, unknown>> | undefined,
): ForkBirth {
  const op = readForkOperation(raw)
  const stored = readStoredFork(header, op.targetSessionId)
  if (!stored) throw denied()
  const { birth } = stored
  if (
    birth.operation.sourceSessionId !== op.sourceSessionId ||
    birth.operation.sourceAnchor !== op.sourceAnchor ||
    birth.operation.boundary !== op.boundary ||
    birth.operation.sourceInputId !== op.sourceInputId ||
    !sameHex(birth.ownerVerifier, seal(scope, op, birth.sourceBirth, birth.contentDigest, proof))
  )
    throw denied()
  if (!snapshotMatches(stored)) throw snapshotInvalid('Fork snapshot digest has changed.')
  return birth
}
export interface ForkReceipt {
  readonly status: 'ready'
  readonly operation: ForkOperation
  readonly contentDigest: string
}
/** With capture, create a new target. Without capture, recovery can only claim a verified existing birth. */
export async function openFork<W extends ForkWriter>(
  storage: ForkStorage<W>,
  raw: ForkOperation,
  proof: unknown,
  capture?: () => Promise<ForkSnapshot>,
) {
  const operation = readForkOperation(raw),
    id = operation.targetSessionId
  key(proof)
  const validate = (h: Readonly<Record<string, unknown>> | undefined) =>
    verifyFork(storage.scope, operation, proof, h)
  async function recover(header: Readonly<Record<string, unknown>> | undefined) {
    validate(header)
    try {
      return await storage.acquire(id, validate)
    } catch (cause) {
      if (storage.contention(cause)) throw ownerChanged()
      throw cause
    }
  }
  let writer: W
  const observed = await storage.observe(id)
  if (!capture || observed) writer = await recover(observed)
  else {
    const fields = forkBirth(storage.scope, operation, proof, await capture())
    try {
      writer = await storage.create(id, fields)
    } catch (cause) {
      if (!storage.contention(cause)) throw cause
      writer = await recover(await storage.observe(id))
    }
  }
  function ready(): ForkReceipt {
    if (!writer.open || writer.mode !== 'write' || writer.sessionId !== id || !storage.owns(writer))
      throw ownerChanged()
    const birth = validate(writer.header())
    return Object.freeze({ status: 'ready', operation, contentDigest: birth.contentDigest })
  }
  try {
    ready()
    try {
      validate(await storage.observe(id))
    } catch (e) {
      if ((e as { code?: unknown })?.code === 'FACT_OWNER_PROOF_REQUIRED') throw ownerChanged()
      throw e
    }
    ready()
    return Object.freeze({
      writer,
      ready,
      close: async () => {
        if (storage.owns(writer)) await writer.close()
      },
    })
  } catch (cause) {
    // A writer taken over after acquisition belongs to its new owner.
    if (storage.owns(writer)) {
      try {
        await writer.close()
      } catch (cleanup) {
        throw new AggregateError([cause, cleanup], 'Fork check and cleanup failed', { cause })
      }
    }
    throw cause
  }
}
