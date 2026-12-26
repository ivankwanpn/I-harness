/**
 * Parent-side supervisor for QuickJS guest runs.
 *
 * Each run gets a fresh worker thread, a fresh QuickJS WebAssembly module and a
 * fresh PtcRunBroker. The parent owns wall time, cancellation, frame
 * validation, per-call authorization and handler dispatch. The worker never
 * receives handlers, secrets, host objects or approval decisions: it receives
 * generated SDK source and strict PTC frames only.
 */
import { randomUUID } from 'node:crypto'
import { Worker, type ResourceLimits } from 'node:worker_threads'
import {
  PtcValidationError,
  createRunBroker,
  decodeFrame,
  encodeFrame,
  generateGuestSdk,
  isPlainJsonRecord,
  isWellFormedUnicode,
  mergeLimits,
  parseToolDescriptors,
  type MaybePromise,
  type PtcAuthorizeDecision,
  type PtcCallRequest,
  type PtcCallResultFrame,
  type PtcGuestToHostFrame,
  type PtcJsonValue,
  type PtcLimits,
  type PtcLimitsOverrides,
  type PtcRunResult,
  type PtcToolDescriptor,
} from '@ih-neo/ptc-protocol'
import { parseFrameEnvelope, type QuickJsInitData } from './envelopes.ts'
import { acquireScope, type QuickJsPtcScope } from './scope.ts'

const SOFT_DEADLINE_GRACE_MS = 75
const MAX_DESCRIPTION_LENGTH = 4096

export interface QuickJsExecutionLimits {
  /** Parent-enforced wall deadline for the whole run, including worker startup and call draining. */
  readonly timeoutMs: number
  /** Maximum UTF-8 bytes of guest source code accepted by run(). */
  readonly maxScriptBytes: number
  /** QuickJS runtime heap limit (`JS_SetMemoryLimit`) in bytes. */
  readonly memoryLimitBytes: number
  /** QuickJS runtime stack limit in bytes. */
  readonly maxStackSizeBytes: number
  /** Node worker V8 old-generation heap limit in MiB. */
  readonly workerMaxOldGenerationSizeMb: number
  /** Node worker V8 young-generation heap limit in MiB. */
  readonly workerMaxYoungGenerationSizeMb: number
  /** Node worker native stack limit in MiB. */
  readonly workerStackSizeMb: number
  /** Grace for worker termination and for already dispatched calls to report a timeout cleanup. */
  readonly terminateGraceMs: number
}

export const DEFAULT_QUICKJS_EXECUTION_LIMITS: QuickJsExecutionLimits = Object.freeze({
  timeoutMs: 5000,
  maxScriptBytes: 131072,
  memoryLimitBytes: 32 * 1024 * 1024,
  maxStackSizeBytes: 512 * 1024,
  workerMaxOldGenerationSizeMb: 64,
  workerMaxYoungGenerationSizeMb: 16,
  workerStackSizeMb: 4,
  terminateGraceMs: 1000,
})

export type QuickJsPtcToolHandler = (
  request: PtcCallRequest,
  signal: AbortSignal,
  /** Successful results posted to this guest, excluding rejected and pending calls. */
  sentResult: (callId: string) => boolean,
) => MaybePromise<PtcJsonValue>

/**
 * Optional host concurrency policy. The broker already dispatches calls
 * independently (so Promise.all calls can overlap); a scheduler can restrict
 * how many authorized calls execute concurrently on the host side.
 */
export interface QuickJsPtcScheduler {
  schedule<T>(request: PtcCallRequest, signal: AbortSignal, task: () => Promise<T>): Promise<T>
}

export interface QuickJsPtcRuntimeOptions {
  /** Trusted tool descriptors. The generated guest SDK exposes exactly these tools. */
  readonly tools: readonly PtcToolDescriptor[]
  /** Trusted host handler for every descriptor name; handlers never enter the guest. */
  readonly handlers: Readonly<Record<string, QuickJsPtcToolHandler>>
  /** Required per-call policy decision. There is no implicit blanket approval. */
  readonly authorize: (request: PtcCallRequest, signal: AbortSignal) => MaybePromise<PtcAuthorizeDecision>
  /** PTC protocol/data limits (calls, frame size, output bytes, depth, keys, string length). */
  readonly limits?: PtcLimitsOverrides
  /** Execution limits for wall time, QuickJS memory and worker resources. */
  readonly execution?: Partial<QuickJsExecutionLimits>
  /** Optional host concurrency scheduler. */
  readonly scheduler?: QuickJsPtcScheduler
}

export interface QuickJsPtcRunOptions {
  /** Erase TypeScript syntax inside the worker before QuickJS compilation. No Node evaluation. */
  readonly language?: 'typescript'
  /** Optional single-owner memory shared by consecutive TypeScript programs. */
  readonly scope?: QuickJsPtcScope
  /** Program body of an async guest function. `tools` is in scope; use `return` for the result. */
  readonly code: string
  /** Optional human description; never passed to the guest. */
  readonly description?: string
  /** Host cancellation signal. Aborting cancels the run and terminates the worker. */
  readonly signal?: AbortSignal
}

export interface QuickJsPtcRuntime {
  readonly limits: PtcLimits
  readonly execution: QuickJsExecutionLimits
  readonly closed: boolean
  run(options: QuickJsPtcRunOptions): Promise<PtcRunResult>
  /**
   * Temporarily exclude host-side waiting from the wall deadline of runs that
   * are currently active. The returned release is idempotent; pauses nest.
   * Intended for waits while the guest is blocked on a host reply (for example
   * a human tool-approval decision). CPU time already spent is not restored,
   * and the parent-owned hard deadline remains authoritative.
   */
  pauseTimeout(): () => void
  dispose(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}

const RUNTIME_OPTION_KEYS = ['tools', 'handlers', 'authorize', 'limits', 'execution', 'scheduler'] as const
const RUN_OPTION_KEYS = ['code', 'description', 'signal', 'language', 'scope'] as const
const EXECUTION_KEYS: readonly (keyof QuickJsExecutionLimits)[] = [
  'timeoutMs',
  'maxScriptBytes',
  'memoryLimitBytes',
  'maxStackSizeBytes',
  'workerMaxOldGenerationSizeMb',
  'workerMaxYoungGenerationSizeMb',
  'workerStackSizeMb',
  'terminateGraceMs',
]

function assertPlainOptions(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (!isPlainJsonRecord(value)) {
    throw new PtcValidationError('INVALID_VALUE', `${label} must be a plain object`)
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new PtcValidationError('INVALID_VALUE', `unknown ${label} field: ${key}`)
    }
  }
  return value
}

function parseExecutionLimits(input: unknown): QuickJsExecutionLimits {
  if (input === undefined) return DEFAULT_QUICKJS_EXECUTION_LIMITS
  if (!isPlainJsonRecord(input)) {
    throw new PtcValidationError('INVALID_LIMIT', 'execution limits must be a plain object')
  }
  for (const key of Object.keys(input)) {
    if (!(EXECUTION_KEYS as readonly string[]).includes(key)) {
      throw new PtcValidationError('INVALID_LIMIT', `unknown execution limit: ${key}`)
    }
  }
  const output: Record<string, number> = { ...DEFAULT_QUICKJS_EXECUTION_LIMITS }
  for (const key of EXECUTION_KEYS) {
    const value = input[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
      throw new PtcValidationError('INVALID_LIMIT', `${key} must be a positive safe integer`)
    }
    output[key] = value
  }
  return Object.freeze(output as unknown as QuickJsExecutionLimits)
}

function boundedHostMessage(raw: unknown, fallback: string, limits: PtcLimits): string {
  if (typeof raw === 'string' && raw.length > 0 && raw.length <= limits.maxStructuredStringLength && isWellFormedUnicode(raw)) {
    return raw
  }
  return fallback
}

let runCounter = 0
function nextRunId(): string {
  runCounter += 1
  return `run-${runCounter.toString(36)}-${randomUUID().slice(0, 8)}`
}

function workerEntryUrl(): URL {
  const here = import.meta.url
  const filename = /\.ts(?:$|\?)/.test(here) ? './worker.ts' : './worker.js'
  return new URL(filename, here)
}

interface ActiveRun {
  cancel: (reason: 'cancelled' | 'runtime-closed') => void
  pauseTimeout: () => () => void
  done: Promise<PtcRunResult>
}

/**
 * Create a hardened, capability-confined QuickJS PTC runtime. Each run spawns
 * its own worker thread + QuickJS wasm instance and settles exactly once.
 */
export function createQuickJsPtcRuntime(options: QuickJsPtcRuntimeOptions): QuickJsPtcRuntime {
  const parsedOptions = assertPlainOptions(options, RUNTIME_OPTION_KEYS, 'runtime options') as unknown as QuickJsPtcRuntimeOptions
  const descriptors = parseToolDescriptors(parsedOptions.tools)
  if (!isPlainJsonRecord(parsedOptions.handlers)) {
    throw new PtcValidationError('INVALID_VALUE', 'handlers must be a plain object')
  }
  if (typeof parsedOptions.authorize !== 'function') {
    throw new PtcValidationError('INVALID_VALUE', 'authorize must be a function; there is no blanket approval')
  }
  if (parsedOptions.scheduler !== undefined) {
    const scheduler = parsedOptions.scheduler
    if (!isPlainJsonRecord(scheduler) || typeof scheduler.schedule !== 'function') {
      throw new PtcValidationError('INVALID_VALUE', 'scheduler must provide a schedule() function')
    }
  }
  const handlerMap = new Map<string, QuickJsPtcToolHandler>()
  const descriptorNames = new Set(descriptors.map((descriptor) => descriptor.name))
  for (const key of Object.keys(parsedOptions.handlers)) {
    const handler = parsedOptions.handlers[key]
    if (!descriptorNames.has(key)) {
      throw new PtcValidationError('INVALID_DESCRIPTOR', `handler registered for unknown tool: ${key}`)
    }
    if (typeof handler !== 'function') {
      throw new PtcValidationError('INVALID_VALUE', `handler for ${key} must be a function`)
    }
    handlerMap.set(key, handler)
  }
  for (const descriptor of descriptors) {
    if (!handlerMap.has(descriptor.name)) {
      throw new PtcValidationError('INVALID_DESCRIPTOR', `missing handler for tool: ${descriptor.name}`)
    }
  }
  const limits = mergeLimits(parsedOptions.limits ?? {})
  const execution = parseExecutionLimits(parsedOptions.execution)
  const sdk = generateGuestSdk(descriptors)
  const authorize = parsedOptions.authorize
  const scheduler = parsedOptions.scheduler
  const activeRuns = new Set<ActiveRun>()
  let closed = false
  const MAX_TIMER_DELAY_MS = 0x7fffffff

  const runtime: QuickJsPtcRuntime = {
    limits,
    execution,
    get closed() {
      return closed
    },
    async run(input: QuickJsPtcRunOptions): Promise<PtcRunResult> {
      if (closed) throw new Error('PTC runtime is disposed')
      const runOptions = assertPlainOptions(input, RUN_OPTION_KEYS, 'run options') as unknown as QuickJsPtcRunOptions
      if (runOptions.scope !== undefined && (!runOptions.scope || runOptions.language !== 'typescript'))
        throw new PtcValidationError('INVALID_VALUE', 'scope requires a TypeScript guest')
      if (runOptions.language !== undefined && runOptions.language !== 'typescript')
        throw new PtcValidationError('INVALID_VALUE', 'unsupported guest language')
      if (typeof runOptions.code !== 'string' || runOptions.code.length === 0) {
        throw new PtcValidationError('INVALID_VALUE', 'code must be a non-empty string')
      }
      if (Buffer.byteLength(runOptions.code, 'utf8') > execution.maxScriptBytes) {
        throw new PtcValidationError('LIMIT_EXCEEDED', 'code exceeds maxScriptBytes')
      }
      if (
        runOptions.description !== undefined &&
        (typeof runOptions.description !== 'string' ||
          runOptions.description.length > MAX_DESCRIPTION_LENGTH ||
          !isWellFormedUnicode(runOptions.description))
      ) {
        throw new PtcValidationError('INVALID_VALUE', 'description must be a well-formed string of at most 4096 code units')
      }
      if (runOptions.signal !== undefined && !(runOptions.signal instanceof AbortSignal)) {
        throw new PtcValidationError('INVALID_VALUE', 'signal must be an AbortSignal')
      }
      const runId = nextRunId()
      const signal = runOptions.signal
      if (signal?.aborted === true) {
        return Object.freeze({
          protocol: 1,
          runId,
          calls: Object.freeze([]),
          partial: false,
          status: 'cancelled',
          reason: 'cancelled',
        })
      }

      let stopping = false
      let finalized = false
      let guestOutcomeSeen = false
      let workerExited = false
      let terminatePromise: Promise<number> | null = null
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null
      let pauseDepth = 0
      let pausedAt: number | null = null
      let deadlineAt = Date.now() + execution.timeoutMs
      let cancelSelf: ((reason: 'cancelled' | 'runtime-closed') => void) | null = null
      let runRecord: ActiveRun | null = null

      const posted = new Set<string>()
      const sentResult = (callId: string) => posted.has(callId)
      const broker = createRunBroker({
        runId,
        tools: descriptors,
        limits,
        authorize: (request, callSignal) => authorize(request, callSignal),
        execute: async (request, callSignal) => {
          if (stopping) throw new Error('Run is closed.')
          const handler = handlerMap.get(request.tool)
          if (handler === undefined) throw new Error(`No handler is registered for tool: ${request.tool}`)
          const invoke = (): Promise<PtcJsonValue> => Promise.resolve().then(() => handler(request, callSignal, sentResult))
          if (scheduler !== undefined) return await scheduler.schedule(request, callSignal, invoke)
          return await invoke()
        },
      })

      const workerData: QuickJsInitData = Object.freeze({
        kind: 'init',
        runId,
        code: runOptions.code,
        ...(runOptions.language && { language: runOptions.scope ? 'scoped-typescript' as const : runOptions.language }),
        sdkSource: sdk.javascript,
        limits,
        worker: Object.freeze({
          softDeadlineAt: deadlineAt + SOFT_DEADLINE_GRACE_MS,
          memoryLimitBytes: execution.memoryLimitBytes,
          maxStackSizeBytes: execution.maxStackSizeBytes,
        }),
      })
      const resourceLimits: ResourceLimits = {
        maxOldGenerationSizeMb: execution.workerMaxOldGenerationSizeMb,
        maxYoungGenerationSizeMb: execution.workerMaxYoungGenerationSizeMb,
        stackSizeMb: execution.workerStackSizeMb,
      }
      const lease = runOptions.scope && acquireScope(runOptions.scope, JSON.stringify([
        resourceLimits, execution.memoryLimitBytes, execution.maxStackSizeBytes,
      ]))
      let worker: Worker
      try {
        // The guest module is always a file. It does not inherit eval options
        // or preloads from an embedding CLI launched via stdin.
        worker = lease?.prior ?? new Worker(workerEntryUrl(), {
          workerData, resourceLimits, execArgv: ['--disable-warning=ExperimentalWarning'],
        })
        lease?.attach(worker)
        worker.unref()
      } catch (error) {
        lease?.release(false)
        throw error
      }
      let retained = false
      let attempts = 0
      let frameBytes = 0
      function acceptFrame(wire: string) {
        if (!runOptions.language) return true
        frameBytes += Buffer.byteLength(wire)
        if (frameBytes <= 16 * 1024 * 1024) return true
        fatalRuntime('output-limit', 'Program traffic exceeded 16 MiB. Inspect smaller pages in a new program.')
        return false
      }
      const sendHostFrame = (frame: PtcCallResultFrame): void => {
        if (stopping || finalized || guestOutcomeSeen || workerExited) return
        let wire: string
        try {
          wire = encodeFrame(frame, { direction: 'host-to-guest', limits })
        } catch {
          fatalRuntime('internal-error', 'The host produced an invalid call-result frame.')
          return
        }
        try {
          if (!acceptFrame(wire)) return
          worker.postMessage({ kind: 'frame', runId, frame: wire })
          if (frame.status === 'success') posted.add(frame.callId)
        } catch {
          fatalRuntime('runtime-error', 'The guest worker could not receive a call result.')
        }
      }

      const requestTerminate = (): Promise<number> => {
        if (terminatePromise === null) {
          try {
            terminatePromise = worker.terminate().then(
              () => 0,
              () => -1,
            )
          } catch {
            terminatePromise = Promise.resolve(-1)
          }
        }
        return terminatePromise
      }

      const armTimeoutTimer = (): void => {
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer)
          timeoutTimer = null
        }
        if (stopping || finalized || pauseDepth > 0) return
        const remaining = deadlineAt - Date.now()
        if (remaining <= 0) {
          requestStop('timeout')
          return
        }
        timeoutTimer = setTimeout(() => {
          timeoutTimer = null
          if (stopping || finalized || pauseDepth > 0) return
          if (Date.now() < deadlineAt) {
            armTimeoutTimer()
            return
          }
          requestStop('timeout')
        }, Math.min(remaining, MAX_TIMER_DELAY_MS))
      }

      const pauseRunTimeout = (): (() => void) => {
        let released = false
        if (stopping || finalized) return () => {}
        pauseDepth += 1
        if (pauseDepth === 1) {
          pausedAt = Date.now()
          if (timeoutTimer !== null) {
            clearTimeout(timeoutTimer)
            timeoutTimer = null
          }
        }
        return () => {
          if (released) return
          released = true
          if (pauseDepth === 0) return
          pauseDepth -= 1
          if (pauseDepth > 0 || stopping || finalized) return
          const now = Date.now()
          if (pausedAt !== null) deadlineAt += Math.max(0, now - pausedAt)
          pausedAt = null
          // The worker's soft interrupt deadline is a backup for CPU-bound
          // guests. Move it with the parent-authoritative deadline before the
          // pending call result can wake the guest.
          if (!guestOutcomeSeen && !workerExited) {
            try {
              worker.postMessage({
                kind: 'deadline',
                runId,
                softDeadlineAt: deadlineAt + SOFT_DEADLINE_GRACE_MS,
              })
            } catch {
              fatalRuntime('runtime-error', 'The guest worker could not receive a deadline update.')
              return
            }
          }
          armTimeoutTimer()
        }
      }

      const stopWorkerBounded = async (): Promise<void> => {
        if (workerExited) return
        let timer: ReturnType<typeof setTimeout> | null = null
        try {
          await Promise.race([
            requestTerminate().then(() => undefined),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, execution.terminateGraceMs)
            }),
          ])
        } finally {
          if (timer !== null) clearTimeout(timer)
        }
        // After a bounded stop we no longer react to this worker. worker.unref()
        // keeps a hypothetical stuck thread from holding the host process open.
        worker.removeAllListeners('message')
        worker.removeAllListeners('error')
        worker.removeAllListeners('exit')
        // A worker that outlives the grace bound must not crash the host with an
        // unhandled 'error' event later.
        worker.on('error', () => {})
      }

      const requestStop = (reason: 'timeout' | 'cancelled' | 'runtime-closed'): void => {
        if (stopping || finalized) return
        stopping = true
        try {
          // Stop the guest immediately. During timeout cleanup, keep receipts
          // from cooperative handlers without letting a stuck tool block the turn.
          broker.revoke(reason, { abandonInFlight: reason !== 'timeout' })
          if (reason === 'timeout' && broker.state !== 'closed') {
            timeoutTimer = setTimeout(() => broker.revoke(reason, { abandonInFlight: true }), execution.terminateGraceMs)
          }
        } catch {
          // Broker is already closed; result() still settles.
        }
        void stopWorkerBounded()
      }

      function fatalRuntime(code: string, rawMessage: string): void {
        if (stopping || finalized) return
        stopping = true
        const message = boundedHostMessage(rawMessage, 'Guest runtime failed.', limits)
        try {
          if (broker.state === 'open') {
            broker.receiveGuestFrame({ protocol: 1, type: 'fail', error: { code, message } })
          }
        } catch {
          // fall through to revoke
        }
        try {
          broker.revoke('runtime-failed', { abandonInFlight: true })
        } catch {
          // result() still settles if the broker was already closed
        }
        void stopWorkerBounded()
      }

      const onMessage = (raw: unknown) => {
        if (stopping || finalized || workerExited) return
        if (lease && isPlainJsonRecord(raw) && raw.kind === 'retained' && raw.runId === runId) {
          retained = true
          return
        }
        let envelope
        try {
          envelope = parseFrameEnvelope(raw, runId)
        } catch {
          fatalRuntime('internal-error', 'Guest worker sent an invalid envelope.')
          return
        }
        if (!acceptFrame(envelope.frame)) return
        let frame: PtcGuestToHostFrame
        try {
          frame = decodeFrame(envelope.frame, { direction: 'guest-to-host', limits }) as PtcGuestToHostFrame
        } catch {
          fatalRuntime('invalid-frame', 'Guest worker sent a frame that failed protocol validation.')
          return
        }
        if (frame.type === 'ready') {
          broker.receiveGuestFrame(frame)
          return
        }
        if (frame.type === 'call') {
          if (runOptions.language && ++attempts > limits.maxCalls) {
            fatalRuntime('call-limit', 'The program exceeded its limit of ' + limits.maxCalls + ' tool calls.')
            return
          }
          const receipt = broker.receiveGuestFrame(frame)
          if (receipt.kind === 'call-accepted') {
            void receipt.response.then((response) => {
              if (response !== null) sendHostFrame(response)
            })
          } else if (receipt.kind === 'rejected') {
            if (receipt.code === 'run-closed') return
            if (receipt.reply !== null) {
              sendHostFrame(receipt.reply)
            } else {
              fatalRuntime('invalid-frame', 'Guest worker sent an invalid call frame.')
            }
          }
          return
        }
        if (frame.type === 'complete' || frame.type === 'fail') {
          const receipt = broker.receiveGuestFrame(frame)
          if (receipt.kind === 'complete' || receipt.kind === 'fail') {
            guestOutcomeSeen = true
          }
          return
        }
        fatalRuntime('invalid-frame', 'Guest worker sent an unexpected frame type.')
      }
      const onError = (error: Error) => {
        if (stopping || finalized) return
        const detail = typeof error?.message === 'string' ? `Guest worker error: ${error.message}` : 'Guest worker error.'
        fatalRuntime('runtime-error', detail)
      }
      const onExit = (code: number) => {
        workerExited = true
        if (stopping || finalized) return
        fatalRuntime('runtime-error', `Guest worker exited unexpectedly (code ${code}).`)
      }
      worker.on('message', onMessage)
      worker.on('error', onError)
      worker.on('exit', onExit)
      if (lease?.prior) {
        try {
          worker.postMessage(workerData)
        } catch {
          fatalRuntime('runtime-error', 'Unable to resume the scoped program environment.')
        }
      }

      const onAbort = (): void => {
        requestStop('cancelled')
      }
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })

      armTimeoutTimer()

      cancelSelf = (reason: 'cancelled' | 'runtime-closed'): void => {
        requestStop(reason)
      }

      const finalPromise: Promise<PtcRunResult> = broker.result().then(async (result: PtcRunResult) => {
        if (finalized) return result
        finalized = true
        stopping = true
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer)
          timeoutTimer = null
        }
        if (signal !== undefined) signal.removeEventListener('abort', onAbort)
        if (runRecord !== null) activeRuns.delete(runRecord)
        const keep = !!lease && retained && !workerExited && result.status === 'completed' && !result.partial
        if (keep) {
          worker.off('message', onMessage)
          worker.off('error', onError)
          worker.off('exit', onExit)
        } else await stopWorkerBounded()
        lease?.release(keep)
        return result
      })
      runRecord = { cancel: cancelSelf, pauseTimeout: pauseRunTimeout, done: finalPromise }
      activeRuns.add(runRecord)
      return await finalPromise
    },
    pauseTimeout(): () => void {
      const releases = [...activeRuns].map((run) => run.pauseTimeout())
      let released = false
      return () => {
        if (released) return
        released = true
        for (const release of releases) release()
      }
    },
    async dispose(): Promise<void> {
      closed = true
      const runs = [...activeRuns]
      for (const run of runs) run.cancel('runtime-closed')
      await Promise.allSettled(runs.map((run) => run.done))
    },
    async [Symbol.asyncDispose](): Promise<void> {
      await runtime.dispose()
    },
  }
  return runtime
}
