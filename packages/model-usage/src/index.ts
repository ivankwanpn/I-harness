import type {
  ModelRequest,
  ModelSize,
  ModelReply,
  ModelTokenUsage,
  ModelUsageUpdate,
  PreparedTextStep,
  TextModel,
} from '@ih-neo/contracts'
import { assertContextRetry } from './context-retry.ts'
import { readInputComparison, type InputComparison } from './input-comparison.ts'
import {
  count,
  mergeModelUsage,
  ownBillingKind,
  readRetryUsage,
  readUsageReceipt,
  sameAttempt,
  type RetryUsage,
  type UsageReceipt,
} from './receipts.ts'
export {
  compareInputBaselines,
  createInputComparisonTracker,
  isInputCoordinateOutOfOrder,
  prepareInputBaseline,
  readInputBaseline,
  readInputComparison,
  sameInputCoordinate,
  type ComparisonRoute,
  type InputBaseline,
  type InputComparison,
  type InputComparisonCheckpoint,
  type InputComparisonPurpose,
  type InputComparisonWitness,
  type InputCoordinate,
  type PreparedInputBaseline,
} from './input-comparison.ts'
export {
  createHistoryWindowTracker,
  type HistoryWindowComparison,
  type HistoryWindowDispatch,
  type HistoryWindowTicket,
} from './history-window-comparison.ts'
export {
  restoreHistoryWindowCount,
  type ProtectedHistoryRange,
  type RestoredHistoryEvidence,
  type RestoredHistoryWindowCount,
} from './restored-history-window.ts'

export {
  assertRetryPrefix,
  extendRetryUsage,
  mergeModelUsage,
  readRetryUsage,
  readUsageReceipt,
  usageId,
  type RetryUsage,
  type UsageReceipt,
} from './receipts.ts'

function observation(u: ModelTokenUsage) {
  const { inputTokens: input, cacheReadTokens: read, cacheCreationTokens: write } = u
  if (u.measurementValidity === 'invalid') return { invalid: true }
  if (u.inputTokenSemantics === 'includes-cache' && count(input)) {
    if ((read ?? 0) + (write ?? 0) > input) return { invalid: true }
    return { total: input, read, miss: read === undefined ? undefined : input - read }
  }
  if (u.inputTokenSemantics === 'excludes-cache' && count(input) && count(write)) {
    const miss = input + write
    if (!count(miss)) return { invalid: true }
    if (read === undefined) return { miss }
    const total = miss + read
    return count(total) ? { total, read, miss } : { invalid: true }
  }
  return {}
}
/** Normalized input including cache, only when the provider reports a consistent single attempt. */
export const observedInputTokens = (usage: ModelTokenUsage) => observation(usage).total

const tokenCount = (value: number | undefined) => (value === undefined ? undefined : BigInt(value))

function attemptMetrics(u: ModelTokenUsage) {
  const reported = Object.keys(u).length > 0
  const measure = observation(u)
  if (measure.invalid) return { reported, invalid: true }
  const input = tokenCount(measure.total),
    output = tokenCount(u.outputTokens),
    read = tokenCount(u.cacheReadTokens)
  return {
    reported,
    input,
    output,
    total: input !== undefined && output !== undefined ? input + output : undefined,
    read,
    comparableRead: measure.read === undefined ? undefined : read,
    miss: tokenCount(measure.miss),
    write: tokenCount(u.cacheCreationTokens),
  }
}

const maxSafeTokens = BigInt(Number.MAX_SAFE_INTEGER)
const safeTokens = (value: bigint) => (value <= maxSafeTokens ? Number(value) : null)

class Counter {
  steps = 0
  pendingRetrySteps = 0
  attempts = 0
  reported = 0
  comparable = 0
  invalid = 0
  readReports = 0
  missReports = 0
  writeReports = 0
  outputReports = 0
  totalReports = 0
  inputReports = 0
  reads = 0n
  misses = 0n
  writes = 0n
  output = 0n
  totalTokens = 0n
  totalInput = 0n
  measuredReads = 0n
  measuredInput = 0n

  addAttempt(metrics: ReturnType<typeof attemptMetrics>) {
    this.attempts++
    if (metrics.reported) this.reported++
    if (metrics.invalid) {
      this.invalid++
      return
    }
    if (metrics.input !== undefined) {
      this.inputReports++
      this.totalInput += metrics.input
    }
    if (metrics.read !== undefined) {
      this.reads += metrics.read
      this.readReports++
    }
    if (metrics.miss !== undefined) {
      this.misses += metrics.miss
      this.missReports++
    }
    if (metrics.write !== undefined) {
      this.writes += metrics.write
      this.writeReports++
    }
    if (metrics.output !== undefined) {
      this.output += metrics.output
      this.outputReports++
    }
    if (metrics.total !== undefined) {
      this.totalTokens += metrics.total
      this.totalReports++
    }
    if (metrics.input !== undefined && metrics.comparableRead !== undefined) {
      this.comparable++
      this.measuredInput += metrics.input
      this.measuredReads += metrics.comparableRead
    }
  }

  // Merge before projecting nullable totals so an overflowing bucket cannot look unreported.
  merge(source: Counter) {
    this.steps += source.steps
    this.pendingRetrySteps += source.pendingRetrySteps
    this.attempts += source.attempts
    this.reported += source.reported
    this.comparable += source.comparable
    this.invalid += source.invalid
    this.readReports += source.readReports
    this.missReports += source.missReports
    this.writeReports += source.writeReports
    this.outputReports += source.outputReports
    this.totalReports += source.totalReports
    this.inputReports += source.inputReports
    this.reads += source.reads
    this.misses += source.misses
    this.writes += source.writes
    this.output += source.output
    this.totalTokens += source.totalTokens
    this.totalInput += source.totalInput
    this.measuredReads += source.measuredReads
    this.measuredInput += source.measuredInput
  }

  summary() {
    const input = safeTokens(this.measuredInput),
      hits = safeTokens(this.measuredReads)
    return {
      steps: this.steps,
      ...(this.pendingRetrySteps && { pendingRetrySteps: this.pendingRetrySteps }),
      attempts: this.attempts,
      reportedAttempts: this.reported,
      comparableAttempts: this.comparable,
      invalidAttempts: this.invalid,
      knownInputTokens: this.inputReports ? safeTokens(this.totalInput) : null,
      inputReports: this.inputReports,
      outputReports: this.outputReports,
      totalReports: this.totalReports,
      totalTokens: this.totalReports ? safeTokens(this.totalTokens) : null,
      cacheReadReports: this.readReports,
      cacheMissReports: this.missReports,
      cacheWriteReports: this.writeReports,
      cacheReadTokens: this.readReports ? safeTokens(this.reads) : null,
      cacheWriteTokens: this.writeReports ? safeTokens(this.writes) : null,
      outputTokens: this.outputReports ? safeTokens(this.output) : null,
      comparableInputTokens: this.comparable ? input : null,
      comparableCacheReadTokens: this.comparable ? hits : null,
      cacheMissTokens: this.missReports ? safeTokens(this.misses) : null,
      cacheHitRate: input && hits !== null ? hits / input : null,
    }
  }
}

export type UsageBucket = Readonly<{
  sessionId: string
  profile: string | null
  protocol: string | null
  model: string | null
  day: string | null
}>

const counter = () => new Counter()
type ModelRoute = Pick<UsageBucket, 'profile' | 'protocol' | 'model'>
type ProviderCounter = { profile: string | null; protocol: string | null; totals: Counter }
type BucketCounter = { bucket: UsageBucket; modelKey: string; providerKey: string; totals: Counter }

function modelKey({ profile, protocol, model }: ModelRoute) {
  return JSON.stringify([profile, protocol, model])
}

function groupFor<K, V>(groups: Map<K, V>, key: K, create: () => V): V {
  let group = groups.get(key)
  if (group === undefined) {
    group = create()
    groups.set(key, group)
  }
  return group
}

function usageByModel() {
  const totals = counter()
  const groups = new Map<string, ModelRoute & { totals: Counter }>()
  return {
    totals,
    forModel(key: string, { profile, protocol, model }: ModelRoute) {
      return groupFor(groups, key, () => ({ profile, protocol, model, totals: counter() })).totals
    },
    snapshot() {
      return {
        ...totals.summary(),
        models: [...groups.values()].map((g) => ({
          profile: g.profile,
          model: g.model,
          protocol: g.protocol,
          ...g.totals.summary(),
        })),
      }
    },
  }
}

/** A plain summary updates its model alongside the total without building or scanning buckets. */
function addUsage(r: UsageReceipt, totals: Counter, model?: Counter) {
  totals.steps++
  if (model) model.steps++
  if (r.outcome === 'retry-pending') {
    totals.pendingRetrySteps++
    if (model) model.pendingRetrySteps++
  }
  for (const attempt of r.attempts) {
    const metrics = attemptMetrics(attempt)
    totals.addAttempt(metrics)
    model?.addAttempt(metrics)
  }
}

/** Totals are scoped to observed model calls; rate and coverage always travel together. */
export function createUsageSummary() {
  const usage = usageByModel()
  return {
    add(receipt: UsageReceipt) {
      const r = readUsageReceipt(receipt)
      const { profile = null, protocol = null, model = null } = r
      const route = { profile, protocol, model }
      addUsage(r, usage.totals, usage.forModel(modelKey(route), route))
    },
    snapshot: usage.snapshot,
  }
}
export type ModelUsageSummary = ReturnType<ReturnType<typeof createUsageSummary>['snapshot']>

/** Retain only exact counts and the dimensions needed to filter without rereading receipts. */
export function createUsageBreakdown() {
  const buckets = new Map<string, BucketCounter>()
  let snapshotDepth = 0
  return {
    add(receipt: UsageReceipt, day: string | null) {
      if (snapshotDepth > 0)
        throw Object.assign(Error('Cannot add model usage during a breakdown snapshot.'), {
          code: 'MODEL_USAGE_REENTRANT_WRITE',
        })
      const r = readUsageReceipt(receipt)
      const { sessionId, profile = null, protocol = null, model = null } = r
      const key = JSON.stringify([sessionId, profile, protocol, model, day])
      const group = groupFor(buckets, key, () => {
        const bucket = Object.freeze({ sessionId, profile, protocol, model, day })
        return {
          bucket,
          modelKey: modelKey(bucket),
          providerKey: JSON.stringify([profile, protocol]),
          totals: counter(),
        }
      })
      // The contribution of this receipt can be ranked without keeping its attempts
      // or passing the entire journal through the usage decoder a second time.
      const { misses, missReports } = group.totals
      addUsage(r, group.totals)
      const cacheMissReports = group.totals.missReports - missReports
      const delta = group.totals.misses - misses
      return {
        cacheMissReports,
        cacheMissTokens: cacheMissReports ? safeTokens(delta) : null,
        // A retry group can exceed the JS integer range even when every attempt is valid.
        ...(delta > maxSafeTokens && { cacheMissExact: delta.toString() }),
      }
    },
    snapshot(include?: (bucket: UsageBucket) => boolean) {
      const usage = usageByModel()
      const sessions = new Map<string, ReturnType<typeof usageByModel>>()
      const providers = new Map<string, ProviderCounter>()
      const days = new Map<string | null, Counter>()
      // Nested read-only snapshots must not release the outer filter's write guard.
      snapshotDepth++
      try {
        for (const { bucket, totals, modelKey, providerKey } of buckets.values()) {
          if (include && !include(bucket)) continue
          const { sessionId, profile, protocol, day } = bucket
          const session = groupFor(sessions, sessionId, usageByModel)
          const provider = groupFor(providers, providerKey, () => ({ profile, protocol, totals: counter() }))
          usage.totals.merge(totals)
          usage.forModel(modelKey, bucket).merge(totals)
          session.totals.merge(totals)
          session.forModel(modelKey, bucket).merge(totals)
          provider.totals.merge(totals)
          groupFor(days, day, counter).merge(totals)
        }
      } finally {
        snapshotDepth--
      }
      return {
        usage: usage.snapshot(),
        sessions: Array.from(sessions, ([sessionId, session]) => ({ sessionId, usage: session.snapshot() })),
        providers: Array.from(providers.values(), ({ profile, protocol, totals }) => ({
          profile,
          protocol,
          usage: totals.summary(),
        })),
        days: Array.from(days, ([day, totals]) => ({ day, usage: totals.summary() })),
      }
    },
  }
}

export type MeteredModelRequest = ModelRequest & Pick<UsageReceipt, 'contextRetry'>

export interface MeteredTextModel extends TextModel {
  generate(request: MeteredModelRequest, onText: (text: string) => void): Promise<ModelReply>
  prepare?(request: MeteredModelRequest): Promise<PreparedTextStep>
}

export interface MeterOptions {
  readonly model?: string
  readonly profile?: string | null
  readonly protocol?: string
  /** Supply only when the host has confirmed the selected route uses subscription billing. */
  readonly billingKind?: 'subscription'
  readonly compareSelectedInput?: (request: MeteredModelRequest) => InputComparison | undefined
  /** Starts diagnostics at issue time and takes precedence over compareSelectedInput. */
  readonly beginSelectedInput?: (request: MeteredModelRequest) => SelectedInputTicket
  /** Opt-in observer of the selected prepared request. Older one-argument callbacks keep their call shape. */
  readonly beginPreparedInput?: (request: MeteredModelRequest, measurement?: ModelSize) => SelectedInputTicket
  /** Milliseconds to wait for comparison after the model settles. Defaults to 300. */
  readonly observationWaitMs?: number
  /** Persist an attempt before handing it to the model. A returned release is
   * only used if cancellation is observed before that handoff. */
  reserveAttempt?(coordinate: Omit<RetryUsage, 'usage'>, signal: AbortSignal):
    void | (() => Promise<void>) | Promise<void | (() => Promise<void>)>
  /** Persist one pending attempt. During a retry wait, return false to decline further dispatch. */
  recordRetry?(observation: RetryUsage): void | false | Promise<void | false>
  /** Check the recorded prefix against live policy after backoff, without appending it again. */
  beforeRetry?(pending: UsageReceipt): void | false | Promise<void | false>
  record(receipt: UsageReceipt): void | Promise<void>
  /** Conflicting sealed counters are reported here as a retry-pending lower bound, never as a terminal. */
  recordError(error: unknown, receipt: UsageReceipt): void
}

export interface SelectedInputTicket {
  readonly comparison: InputComparison | undefined | Promise<InputComparison | undefined>
  readonly fallback?: InputComparison
  /** Receives the recorded receipt, including when comparison is unavailable. */
  confirm?(receipt: UsageReceipt): void | Promise<void>
  /** Releases the ticket if the write or confirmation fails. */
  abandon?(): void
}

function observeDispatch(options: MeterOptions, request: MeteredModelRequest, measurement?: ModelSize) {
  let selected: SelectedInputTicket | undefined
  let legacyComparison: InputComparison | undefined
  try {
    const begin = options.beginPreparedInput,
      legacy = options.beginSelectedInput
    if (begin || legacy) {
      const ticket = begin ? begin.call(options, request, measurement) : legacy!.call(options, request)
      if (ticket && typeof ticket === 'object') {
        if ('then' in ticket) void Promise.resolve(ticket).catch(() => {})
        else selected = ticket
      }
    } else {
      legacyComparison = readInputComparison(options.compareSelectedInput?.(request))
    }
  } catch {
    /* Optional diagnostics cannot stop or repeat a paid request. */
  }
  if (!selected) return { comparison: legacyComparison }

  const ticket = selected
  let pending: Promise<InputComparison | undefined> | undefined
  try {
    pending = Promise.resolve(ticket.comparison).then(readInputComparison, () => undefined)
  } catch {
    /* A throwing comparison getter still leaves fallback and lifecycle hooks available. */
  }

  const abandon = () => {
    try {
      void Promise.resolve(ticket.abandon?.()).catch(() => {})
    } catch {
      /* Cleanup is best-effort. */
    }
  }
  return {
    async waitForComparison() {
      if (pending) {
        let cancelTimeout: (() => void) | undefined
        try {
          const wait = options.observationWaitMs
          const waitMs = count(wait) && wait <= 2_147_483_647 ? wait : 300
          const timeout = new Promise<undefined>((resolve) => {
            const timer = setTimeout(resolve, waitMs)
            cancelTimeout = () => clearTimeout(timer)
          })
          const comparison = await Promise.race([pending, timeout])
          if (comparison) return comparison
        } catch {
          /* The fallback is still available if the wait cannot be started. */
        } finally {
          cancelTimeout?.()
        }
      }
      try {
        return readInputComparison(ticket.fallback)
      } catch {
        return undefined
      }
    },
    confirm(receipt: UsageReceipt) {
      try {
        void Promise.resolve(ticket.confirm?.(receipt)).catch(abandon)
      } catch {
        abandon()
      }
    },
    abandon,
  }
}

function retryFailure(options?: ErrorOptions) {
  return Object.assign(Error('Model retry usage could not be confirmed.', options), {
    code: 'MODEL_RETRY_UNCONFIRMED',
  })
}

export function meteredModel(model: TextModel, options: MeterOptions): MeteredTextModel {
  function measure(request: MeteredModelRequest) {
    const { contextRetry, purpose } = request
    assertContextRetry(contextRetry, purpose === undefined ? 'turn' : purpose)
    const attempts: ModelTokenUsage[] = [{}]
    let state: 'prepared' | 'running' | 'finished' = 'prepared'
    const { recordRetry } = options
    let identity: Omit<RetryUsage, 'attempt' | 'usage'>
    // A wait seals the counters before the host acknowledges the write.
    let sealed = 0
    let written = 0
    let retryWrite: Promise<void | false> | undefined
    let declined = false
    let retryError: Error | undefined
    let retryConflict: Error | undefined
    async function reserve(attempt: number) {
      const release = await options.reserveAttempt!({ ...identity, attempt }, request.signal)
      if (request.signal.aborted) {
        await release?.()
        request.signal.throwIfAborted()
      }
    }
    function unconfirmed() {
      return (retryError ??= retryFailure())
    }
    function recordAttempt(attempt: number) {
      const row = readRetryUsage({ ...identity, attempt, usage: attempts[attempt - 1]! })
      return recordRetry?.call(options, row)
    }
    async function recordPendingTail() {
      // A failed write or disputed counters leave a gap that the journal cannot skip.
      if (written !== sealed) return
      for (let index = sealed; index < attempts.length; index++) {
        if (observation(attempts[index]!).invalid) break
        await recordAttempt(index + 1)
      }
    }
    function onRetryWait(attempt: number): void | false | Promise<void | false> {
      if (state !== 'running' || !recordRetry) return
      if (retryError) throw retryError
      if (declined) return false
      if (attempt === sealed && sealed === attempts.length) return retryWrite
      if (retryWrite || attempt !== sealed + 1 || attempt < attempts.length) throw unconfirmed()
      // Waiting confirms the current attempt even without a usage frame. It does not issue the next one.
      if (attempt === attempts.length + 1) attempts.push({})
      sealed = attempt
      const write = async (): Promise<void | false> => {
        const recorded = await recordAttempt(attempt)
        written = attempt
        if (retryError) throw retryError
        const upstream = await request.onRetryWait?.(attempt)
        if (recorded === false || upstream === false) return false
      }
      // Publish the shared wait before invoking host code, which may synchronously repeat the wait.
      let start!: (result: Promise<void | false>) => void
      const confirmation = new Promise<void | false>((resolve) => {
        start = resolve
      })
      retryWrite = confirmation.then(
        (decision) => {
          // A conflicting usage frame may have arrived while either confirmation was pending.
          if (retryError) throw retryError
          declined = decision === false
          retryWrite = undefined
          return decision
        },
        () => {
          throw unconfirmed()
        },
      )
      // A provider may attach its handler late. Keep the rejecting promise for the adapter and issue().
      void retryWrite.catch(() => {})
      start(write())
      return retryWrite
    }
    async function beforeRetry(next: number): Promise<void | false> {
      if (
        state !== 'running' ||
        retryError ||
        retryWrite ||
        !sealed ||
        written !== sealed ||
        attempts.length !== sealed ||
        next !== sealed + 1
      )
        throw unconfirmed()
      if (declined || (await request.beforeRetry?.(next)) === false) return false
      const pending = readUsageReceipt({ ...identity, outcome: 'retry-pending', attempts })
      const allowed = await options.beforeRetry?.(pending)
      if (retryError || state !== 'running' || sealed + 1 !== next || attempts.length !== sealed)
        throw unconfirmed()
      if (allowed === false) return false
      if (options.reserveAttempt) await reserve(next)
    }
    const onUsage = (update: ModelUsageUpdate) => {
      if (state !== 'running') return
      const next = update?.attempt
      if (next === attempts.length + 1) attempts.push({})
      // Late frames for a sealed attempt must never invalidate the current attempt.
      const index = count(next) && next > 0 && next <= sealed ? next - 1 : attempts.length - 1
      const merged: ModelTokenUsage =
        next === index + 1
          ? mergeModelUsage(attempts[index], update.usage)
          : { ...attempts[index], measurementValidity: 'invalid' }
      if (index >= sealed) attempts[index] = merged
      else if (!sameAttempt(attempts[index]!, merged)) retryConflict = unconfirmed()
      try {
        request.onUsage?.(update)
      } catch {
        /* An observer cannot settle a model request. */
      }
    }
    return {
      request: {
        ...request,
        ...(contextRetry === 1 && { contextRetry }),
        onUsage,
        ...(recordRetry && { onRetryWait }),
        ...((options.beforeRetry || (recordRetry && options.reserveAttempt)) && { beforeRetry }),
      },
      async issue(generate: () => Promise<ModelReply>, measurement?: ModelSize) {
        if (state !== 'prepared')
          throw Object.assign(Error('Model step already issued.'), { code: 'MODEL_STEP_ALREADY_USED' })
        state = 'running'
        identity = {
          version: 1,
          sessionId: request.sessionId,
          inputId: request.inputId,
          start: request.start,
          step: request.step ?? request.start,
          purpose: purpose ?? 'turn',
          ...(contextRetry === 1 && { contextRetry }),
          model: options.model,
          profile: options.profile,
          protocol: options.protocol,
          ...(ownBillingKind(options) === 'subscription' && { billingKind: 'subscription' }),
        }
        if (options.reserveAttempt) await reserve(1)
        const observation = observeDispatch(options, request, measurement)
        const reportError = (error: unknown, receipt: UsageReceipt) => {
          observation.abandon?.()
          try {
            void Promise.resolve(options.recordError(error, receipt)).catch(() => {})
          } catch {
            /* Recording failure cannot reissue a paid request. */
          }
        }
        let result: ModelReply | undefined
        try {
          result = await generate()
        } finally {
          // A provider can fail while closing with a write still outstanding. Preserve its error.
          if (retryWrite) await retryWrite.catch(() => {})
          state = 'finished'
          if (retryConflict) {
            // Only onUsage can have extended the sealed prefix. Never re-enter the dispatch gate here.
            const pending = readUsageReceipt({ ...identity, outcome: 'retry-pending', attempts })
            let error = retryConflict
            try {
              await recordPendingTail()
            } catch (cause) {
              // Keep the write error with the host without replacing the provider's failure.
              error = retryFailure({ cause })
            }
            reportError(error, pending)
          } else {
            let outcome: UsageReceipt['outcome'] = 'failed'
            if (!retryError && (result?.type === 'end' || result?.type === 'tools')) {
              // A successful retry may have reported neither a start marker nor counters.
              if (sealed === attempts.length && !request.signal.aborted) attempts.push({})
              outcome = result.type
            }
            const receipt: UsageReceipt = {
              ...identity,
              outcome: request.signal.aborted ? 'stopped' : outcome,
              attempts,
            }
            const comparison = observation.waitForComparison
              ? await observation.waitForComparison()
              : observation.comparison
            const original = comparison ? { ...receipt, inputComparison: comparison } : receipt
            try {
              const recorded = readUsageReceipt(original)
              await options.record(recorded)
              observation.confirm?.(recorded)
            } catch (error) {
              reportError(error, original)
            }
          }
        }
        if (retryError) throw retryError
        return result
      },
    }
  }
  // Forward all other adapter-attested capabilities without maintaining a
  // provider capability list in this decorator. The members below are the
  // only ones this wrapper owns or must replace.
  const {
    generate: _generate,
    prepare: _prepare,
    isContextRejection: _isContextRejection,
    ...capabilities
  } = model
  return {
    ...capabilities,
    ...(model.isContextRejection && { isContextRejection: (e: unknown) => model.isContextRejection!(e) }),
    async generate(request, emit) {
      const call = measure(request)
      return call.issue(() => model.generate(call.request, emit))
    },
    ...(model.prepare && {
      async prepare(request: MeteredModelRequest) {
        const call = measure(request),
          prepared = await model.prepare!(call.request)
        return {
          measurement: prepared.measurement,
          generate: (emit: (text: string) => void) =>
            call.issue(() => prepared.generate(emit), prepared.measurement),
        }
      },
    }),
  }
}

export * from './goal-usage.ts'
export { describeUsageReceipt } from './request-detail.ts'
export type { UsageAttemptDetail, UsageDetailMetrics, UsageReceiptDetail } from './request-detail.ts'
export { describeCacheEvidence } from './cache-evidence.ts'
export type {
  CacheEvidence,
  CacheInputComponent,
  LocalPrefixStatus,
  ProviderCacheStatus,
} from './cache-evidence.ts'
export { videoUsage } from './video-usage.ts'
