import { modelInputParts } from '@ih-neo/contracts'
import type { HistoryWindow, Message, ModelRequest, ModelReply, ModelSize, TextModel } from './ports.ts'
import type { SessionTools } from './tools.ts'
import { expandHistory } from './expanded-history.ts'

export interface StepHistory {
  readonly prior?: readonly Message[]
  readonly window?: HistoryWindow
  readonly tools: SessionTools
}
export type Candidate = {
  history: StepHistory
  readonly toolsOffered: boolean
  measurement?: ModelSize
  generate(emit: (s: string) => void): Promise<ModelReply>
}
type Reason = 'request-bytes' | 'estimated-input'
export class RequestBudgetError extends Error {
  readonly code: 'REQUEST_BYTES_EXCEEDED' | 'REQUEST_SIZE_UNAVAILABLE'
  readonly measurement: ModelSize
  readonly preparations: number
  constructor(code: RequestBudgetError['code'], measurement: ModelSize, preparations: number) {
    super(code)
    this.name = 'RequestBudgetError'
    this.code = code
    this.measurement = measurement
    this.preparations = preparations
  }
}
const unknown: ModelSize = Object.freeze({ coverage: 'unknown' })
function numericSize(size: ModelSize | undefined): ModelSize {
  const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
  if (!size) return unknown
  const coverage = ['complete', 'incomplete', 'neutral-only'].includes(size.coverage)
    ? size.coverage
    : 'unknown'
  const parts =
    size.components &&
    Object.fromEntries(
      modelInputParts
        .filter((key) => integer(size.components?.[key]))
        .map((key) => [key, size.components![key]]),
    )
  return Object.freeze({
    coverage,
    ...(parts && Object.keys(parts).length && { components: Object.freeze(parts) }),
    ...(size.imageInputs &&
      integer(size.imageInputs.sent) &&
      integer(size.imageInputs.references) &&
      integer(size.imageInputs.unavailable) && { imageInputs: Object.freeze({ ...size.imageInputs }) }),
    ...(integer(size.bodyBytes) && { bodyBytes: size.bodyBytes }),
    ...(coverage === 'complete' &&
      integer(size.estimatedInputTokens) && { estimatedInputTokens: size.estimatedInputTokens }),
    ...(integer(size.inputCeilingTokens) && { inputCeilingTokens: size.inputCeilingTokens }),
    ...(size.ceilingBasis &&
      ['input-limit', 'context-upper-bound', 'shared-minus-output'].includes(size.ceilingBasis) && {
        ceilingBasis: size.ceilingBasis,
      }),
    ...(integer(size.effectiveOutputCap) && { effectiveOutputCap: size.effectiveOutputCap }),
  })
}
export const overEstimate = (m?: ModelSize) =>
  m?.estimatedInputTokens !== undefined &&
  m.inputCeilingTokens !== undefined &&
  m.estimatedInputTokens > m.inputCeilingTokens
const fraction = (upper: number, lower: number, limit: number) =>
  upper > lower ? Math.max(0, Math.min(1, (limit - lower) / (upper - lower))) : 0

/** Prepare alternatives locally before the first send. The chosen handle owns the only transport issue. */
export async function prepareStep(
  model: TextModel,
  initial: StepHistory,
  request: (h: StepHistory) => ModelRequest,
  maxBytes: number | undefined,
  reduce: ((bytes: number, reason: Reason) => Promise<StepHistory>) | undefined,
  expand?: (bytes: number) => Promise<StepHistory>,
) {
  let preparations = 0
  async function prepare(history: StepHistory, speculative = false): Promise<Candidate> {
    const value = request(history)
    const toolsOffered = Boolean(value.tools?.length)
    value.signal.throwIfAborted()
    if (!model.prepare) {
      if (maxBytes !== undefined) throw new RequestBudgetError('REQUEST_SIZE_UNAVAILABLE', unknown, 0)
      return { history, toolsOffered, generate: (emit) => model.generate(value, emit) }
    }
    const p = await model.prepare(value)
    value.signal.throwIfAborted()
    preparations++
    const measurement = numericSize(p.measurement)
    if (!speculative && maxBytes !== undefined && measurement.bodyBytes === undefined)
      throw new RequestBudgetError('REQUEST_SIZE_UNAVAILABLE', measurement, preparations)
    return { history, toolsOffered, measurement, generate: (emit) => p.generate(emit) }
  }
  const first = await prepare(initial)
  const allowed = (c: Candidate) =>
    maxBytes === undefined || (c.measurement?.bodyBytes !== undefined && c.measurement.bodyBytes <= maxBytes)
  if (allowed(first) && !overEstimate(first.measurement)) {
    // A speculative measurement can omit the wire size. Keep the last
    // confirmed candidate. Cancellation and adapter failures still propagate.
    const selected = expand ? await expandHistory(first, expand, (h) => prepare(h, true), maxBytes) : first
    return { ...selected, preparations }
  }
  const candidates = [first]
  if (reduce) {
    const reason: Reason = allowed(first) ? 'estimated-input' : 'request-bytes'
    const smallest = await reduce(2, reason)
    const priorBytes = initial.window?.selectedBytes ?? smallest.window?.fullBytes ?? 2
    if (smallest.window && smallest.window.selectedBytes < priorBytes) {
      const floor = await prepare(smallest, allowed(first))
      candidates.push(floor)
      if (allowed(floor) && !overEstimate(floor.measurement)) {
        const upper = first.measurement!,
          lower = floor.measurement!
        const ratios: number[] = []
        if (
          maxBytes !== undefined &&
          upper.bodyBytes !== undefined &&
          upper.bodyBytes > maxBytes &&
          lower.bodyBytes !== undefined
        ) {
          // The reduced prefix is fixed through this turn. Leave room for a search result and its original passage.
          const reserve = Math.min(
            8192,
            Math.floor(maxBytes / 4),
            Math.floor((maxBytes - lower.bodyBytes) / 2),
          )
          ratios.push(fraction(upper.bodyBytes, lower.bodyBytes, maxBytes - reserve))
        }
        if (overEstimate(upper) && lower.estimatedInputTokens !== undefined) {
          const limit = upper.inputCeilingTokens!
          const reserve = Math.min(
            2048,
            Math.floor(limit / 4),
            Math.floor((limit - lower.estimatedInputTokens) / 2),
          )
          ratios.push(fraction(upper.estimatedInputTokens!, lower.estimatedInputTokens, limit - reserve))
        }
        if (ratios.length) {
          // Actual wire shapes are nonlinear. Price the scaled candidate, retaining the measured floor as a fallback.
          const target = 2 + Math.floor((priorBytes - 2) * Math.min(...ratios) * 0.95)
          if (target > 2) {
            const scaled = await reduce(target, reason)
            if (scaled.window && scaled.window.selectedBytes > smallest.window.selectedBytes)
              candidates.push(await prepare(scaled, true))
          }
        }
      }
    }
  }
  const within = candidates.filter(allowed)
  if (!within.length) {
    const smallest = candidates.reduce((a, b) =>
      a.measurement!.bodyBytes! <= b.measurement!.bodyBytes! ? a : b,
    )
    throw new RequestBudgetError('REQUEST_BYTES_EXCEEDED', smallest.measurement!, preparations)
  }
  // A local token estimate is advisory. If even protected content exceeds it, issue one request with the least pressure.
  const preferred = within.filter((c) => !overEstimate(c.measurement))
  const chosen = preferred.length
    ? preferred.reduce((a, b) =>
        (a.history.window?.selectedBytes ?? Infinity) >= (b.history.window?.selectedBytes ?? Infinity)
          ? a
          : b,
      )
    : within.reduce((a, b) =>
        a.measurement!.estimatedInputTokens! <= b.measurement!.estimatedInputTokens! ? a : b,
      )
  return { ...chosen, preparations }
}
