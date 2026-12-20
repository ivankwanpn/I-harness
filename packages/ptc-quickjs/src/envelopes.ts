/**
 * Strict parent <-> worker envelopes. Only guest/host PTC protocol frames ride
 * inside `frame` as canonical JSON text; these envelopes carry no authority and
 * are validated by both sides.
 */
import {
  PtcValidationError,
  isCanonicalRunId,
  isPlainJsonRecord,
  mergeLimits,
  type PtcLimits,
} from '@ih-neo/ptc-protocol'

export interface QuickJsWorkerLimits {
  readonly softDeadlineAt: number
  readonly memoryLimitBytes: number
  readonly maxStackSizeBytes: number
}

export interface QuickJsInitData {
  readonly kind: 'init'
  readonly runId: string
  readonly code: string
  readonly language?: 'typescript' | 'scoped-typescript'
  readonly sdkSource: string
  readonly limits: PtcLimits
  readonly worker: QuickJsWorkerLimits
}

export interface QuickJsFrameEnvelope {
  readonly kind: 'frame'
  readonly runId: string
  readonly frame: string
}

export interface QuickJsDeadlineEnvelope {
  readonly kind: 'deadline'
  readonly runId: string
  readonly softDeadlineAt: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return isPlainJsonRecord(value)
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[], label: string): void {
  const own = Object.keys(record)
  if (own.length !== keys.length || keys.some((key) => !Object.hasOwn(record, key))) {
    throw new Error(`${label} has unexpected fields`)
  }
}

function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive safe integer`)
  }
  return value
}

export function parseInitData(input: unknown): QuickJsInitData {
  if (!isRecord(input)) throw new Error('worker init data must be a plain object')
  const typed = Object.hasOwn(input, 'language')
  if (typed && input.language !== 'typescript' && input.language !== 'scoped-typescript')
    throw new Error('worker language must be typescript')
  exactKeys(input, ['kind', 'runId', 'code', 'sdkSource', 'limits', 'worker',
    ...(typed ? ['language'] : [])], 'worker init data')
  if (input.kind !== 'init') throw new Error('worker init kind must be "init"')
  const runId = input.runId
  if (typeof runId !== 'string' || !isCanonicalRunId(runId)) throw new Error('worker runId must be canonical')
  if (typeof input.code !== 'string') throw new Error('worker code must be a string')
  if (typeof input.sdkSource !== 'string') throw new Error('worker sdkSource must be a string')
  const limits = mergeLimits(input.limits as PtcLimits)
  const worker = input.worker
  if (!isRecord(worker)) throw new Error('worker limits must be a plain object')
  exactKeys(worker, ['softDeadlineAt', 'memoryLimitBytes', 'maxStackSizeBytes'], 'worker limits')
  return Object.freeze({
    kind: 'init',
    runId: Object.freeze(runId),
    code: input.code,
    ...(typed && { language: input.language as 'typescript' | 'scoped-typescript' }),
    sdkSource: input.sdkSource,
    limits,
    worker: Object.freeze({
      softDeadlineAt: positiveInteger(worker.softDeadlineAt, 'softDeadlineAt'),
      memoryLimitBytes: positiveInteger(worker.memoryLimitBytes, 'memoryLimitBytes'),
      maxStackSizeBytes: positiveInteger(worker.maxStackSizeBytes, 'maxStackSizeBytes'),
    }),
  })
}

export function parseFrameEnvelope(input: unknown, expectedRunId: string): QuickJsFrameEnvelope {
  if (!isRecord(input)) throw new Error('worker envelope must be a plain object')
  exactKeys(input, ['kind', 'runId', 'frame'], 'worker envelope')
  if (input.kind !== 'frame') throw new Error('worker envelope kind must be "frame"')
  if (input.runId !== expectedRunId) throw new Error('worker envelope runId does not match this run')
  if (typeof input.frame !== 'string' || input.frame.length === 0) {
    throw new Error('worker envelope frame must be a non-empty string')
  }
  return Object.freeze({ kind: 'frame', runId: expectedRunId, frame: input.frame })
}

export function parseDeadlineEnvelope(input: unknown, expectedRunId: string): QuickJsDeadlineEnvelope {
  if (!isRecord(input)) throw new Error('worker deadline envelope must be a plain object')
  exactKeys(input, ['kind', 'runId', 'softDeadlineAt'], 'worker deadline envelope')
  if (input.kind !== 'deadline') throw new Error('worker deadline envelope kind must be "deadline"')
  if (input.runId !== expectedRunId) throw new Error('worker deadline envelope runId does not match this run')
  return Object.freeze({
    kind: 'deadline',
    runId: expectedRunId,
    softDeadlineAt: positiveInteger(input.softDeadlineAt, 'softDeadlineAt'),
  })
}

export function assertCanonicalRunId(runId: string): void {
  if (!isCanonicalRunId(runId)) {
    throw new PtcValidationError('INVALID_NAME', 'runId must be a canonical identifier')
  }
}
