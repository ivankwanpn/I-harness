import { Buffer } from 'node:buffer'
import { addAbortListener } from 'node:events'
import { isPromise, isProxy } from 'node:util/types'
import { CodeModeError, createResolver, fields, isToolName, list, preview, toolCount } from './plan.ts'
import type { CodeModeCall, CodeModePlan, CodeModeStep, CodeModeToolName } from './plan.ts'

export { CodeModeError } from './plan.ts'
export type {
  CodeModeCall,
  CodeModePlan,
  CodeModeReference,
  CodeModeStep,
  CodeModeToolName,
  CodeModeValue,
} from './plan.ts'

type MaybePromise<T> = T | Promise<T>

export interface CodeModeOutput {
  /** Original tool text. Paths address the JSON in this field only. */
  readonly content: string
  readonly errorCode?: string
}

export interface CodeModeTool {
  readonly name: CodeModeToolName
  readonly effect: 'read'
  readonly execute: (call: CodeModeCall, signal: AbortSignal) => MaybePromise<CodeModeOutput>
}

export interface CodeModeHost {
  /** The exact read grants for this scope. No ambient tool registry. */
  readonly tools: readonly CodeModeTool[]
  readonly authorize: (call: CodeModeCall, signal: AbortSignal) => MaybePromise<'allow' | 'deny'>
  /** Optional positive safe integer. Omit to apply no step-count limit. */
  readonly maxSteps?: number
}

type Status = 'completed' | 'failed' | 'denied' | 'cancelled'

export interface CodeModeRecord extends CodeModeStep {
  readonly status: Status | 'skipped'
  readonly resolvedArgs?: CodeModeCall['args']
  /** True once the host's execute callback was entered, even on cancellation. */
  readonly dispatched: boolean
  readonly code?: string
}

export interface CodeModeReport {
  readonly status: Status
  readonly steps: readonly CodeModeRecord[]
  /** Only actual, valid tool replies. Includes a refusal returned by a tool. */
  readonly results: Readonly<Partial<Record<string, CodeModeOutput>>>
}

export interface CodeMode {
  preview(input: unknown): CodeModePlan
  run(input: unknown, signal?: AbortSignal): Promise<CodeModeReport>
}

function readOutput(raw: unknown): CodeModeOutput {
  const { content, errorCode } = fields(raw, ['content', 'errorCode'], 'INVALID_RESULT')
  if (typeof content !== 'string' || !content.isWellFormed() || Buffer.byteLength(content) > 1_048_576)
    throw new CodeModeError('INVALID_RESULT')
  if (errorCode === undefined) return Object.freeze({ content })
  if (typeof errorCode !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,95}$/.test(errorCode))
    throw new CodeModeError('INVALID_RESULT')
  return Object.freeze({ content, errorCode })
}

// Stop waiting even when a host is slow to observe cancellation. The host owns
// the in-flight operation. Late settlements cannot touch the run's records.
async function wait(signal: AbortSignal, start: () => unknown) {
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<undefined>()
  const listener = addAbortListener(signal, () => cancelled.resolve(undefined))
  try {
    const reply = start()
    // Box synchronous data before crossing an await. A malformed object must
    // not get to run a custom "then" method before the shape check.
    return { value: isPromise(reply) ? await Promise.race([reply, cancelled.promise]) : reply }
  } catch {
    // Never inspect, log or forward an exception supplied by a host callback.
    throw new Error('Host call failed')
  } finally {
    listener[Symbol.dispose]()
  }
}

async function run(
  plan: CodeModePlan,
  tools: ReadonlyMap<CodeModeToolName, CodeModeTool['execute']>,
  authorize: CodeModeHost['authorize'],
  signal: AbortSignal,
): Promise<CodeModeReport> {
  if (isProxy(signal) || !(signal instanceof AbortSignal)) throw new CodeModeError('INVALID_SIGNAL')
  const steps: CodeModeRecord[] = []
  const results: Record<string, CodeModeOutput> = Object.create(null)
  const resolve = createResolver(plan, results)
  let status: Status = 'completed'
  for (const step of plan.steps) {
    if (status !== 'completed') {
      steps.push(Object.freeze({ ...step, status: 'skipped', dispatched: false }))
      continue
    }
    let call: CodeModeCall | undefined
    let dispatched = false
    let code: string | undefined
    try {
      signal.throwIfAborted()
      call = resolve(step)
      const request = call
      const { value: decision } = await wait(signal, () => authorize(request, signal))
      signal.throwIfAborted()
      if (decision !== 'allow') {
        status = 'denied'
        code = decision === 'deny' ? 'APPROVAL_DENIED' : 'APPROVAL_UNAVAILABLE'
      } else {
        const execute = tools.get(step.tool)!
        const { value: raw } = await wait(signal, () => {
          dispatched = true
          return execute(request, signal)
        })
        signal.throwIfAborted()
        const output = readOutput(raw)
        results[step.id] = output
        if (output.errorCode !== undefined) {
          status = 'failed'
          code = output.errorCode
        }
      }
    } catch (error) {
      if (signal.aborted) {
        status = 'cancelled'
        code = 'CANCELLED'
      } else {
        status = 'failed'
        code = error instanceof CodeModeError ? error.code : dispatched ? 'TOOL_FAILED' : 'APPROVAL_FAILED'
      }
    }
    steps.push(
      Object.freeze({
        ...step,
        ...(call && { resolvedArgs: call.args }),
        dispatched,
        status,
        ...(code && { code }),
      }),
    )
  }
  return Object.freeze({ status, steps: Object.freeze(steps), results: Object.freeze(results) })
}

function callback(value: unknown) {
  return typeof value === 'function' && !isProxy(value)
}

export function createCodeMode(host: CodeModeHost): CodeMode {
  const { tools, authorize, maxSteps } = fields(host, ['tools', 'authorize', 'maxSteps'], 'INVALID_HOST')
  if (!callback(authorize)) throw new CodeModeError('INVALID_HOST')
  if (
    maxSteps !== undefined &&
    (typeof maxSteps !== 'number' || !Number.isSafeInteger(maxSteps) || maxSteps < 1)
  )
    throw new CodeModeError('INVALID_HOST')
  const handlers = new Map<CodeModeToolName, CodeModeTool['execute']>()
  for (const item of list(tools, toolCount, 'INVALID_HOST')) {
    const { name, effect, execute } = fields(item, ['name', 'effect', 'execute'], 'INVALID_HOST')
    if (!isToolName(name) || handlers.has(name) || effect !== 'read' || !callback(execute))
      throw new CodeModeError('INVALID_HOST')
    handlers.set(name, execute as CodeModeTool['execute'])
  }
  const allowed = new Set(handlers.keys())
  const validate = (input: unknown) => preview(input, allowed, maxSteps)
  return Object.freeze<CodeMode>({
    preview: validate,
    async run(input, signal = new AbortController().signal) {
      return run(validate(input), handlers, authorize as CodeModeHost['authorize'], signal)
    },
  })
}

export interface CodeModePreview {
  readonly id: string
  readonly tool: CodeModeToolName
  readonly status: CodeModeRecord['status']
  readonly dispatched: boolean
  readonly code?: string
  readonly output?: {
    readonly bytes: number
    readonly text: string
    readonly truncated: boolean
  }
}

/** Compact display rows. Reopening a saved report never requires a tool or an approval. */
export function previewCodeModeRun(report: CodeModeReport, maxBytes = 512): readonly CodeModePreview[] {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 65_536)
    throw new RangeError('Invalid preview byte limit')
  // Reuse one bounded buffer across the report. Buffer.write stops before
  // an incomplete UTF-8 scalar, even when the next result is much larger.
  const buffer = Buffer.alloc(maxBytes)
  return Object.freeze(
    report.steps.map(({ id, tool, status, dispatched, code }) => {
      const row = { id, tool, status, dispatched, ...(code && { code }) }
      const result = Object.hasOwn(report.results, id) && report.results[id]
      if (!result) return Object.freeze(row)
      const bytes = Buffer.byteLength(result.content)
      const end = buffer.write(result.content)
      const output = Object.freeze({
        bytes,
        text: buffer.toString('utf8', 0, end),
        truncated: end !== bytes,
      })
      return Object.freeze({ ...row, output })
    }),
  )
}
