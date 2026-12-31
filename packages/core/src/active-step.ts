import type {
  ActiveContextReading,
  ActiveTurnCandidate,
  ActiveTurnMode,
  ModelSize,
  PreparedActiveTurn,
} from '@ih-neo/contracts'
import { overEstimate, type Candidate } from './prepare-step.ts'

type Pick = { candidate: ActiveTurnCandidate; ready: Candidate; epoch?: number }
type Options = {
  plan: PreparedActiveTurn
  reason: ActiveContextReading['reason']
  before: ModelSize
  ceiling?: number
  minCovered: number
  detach: boolean
  epoch: number
  signal: AbortSignal
  price(candidate: ActiveTurnCandidate, epoch: number | undefined): Promise<Candidate>
}
const count = (value: number | undefined): value is number => Number.isSafeInteger(value) && value! >= 0

/** Price alternative views without issuing them. Search complete batches, never individual pending calls. */
export async function fitActiveStep(o: Options): Promise<{ pick?: Pick; preparations: number }> {
  const max = o.plan.maxCoveredBatches,
    min = Math.max(1, o.minCovered)
  if (max < min || (o.detach && max !== o.plan.batchCount)) return { preparations: 0 }
  let preparations = 0,
    best: Pick | undefined
  const cache = new Map<string, Pick | undefined>()
  const strictBytes = (m?: ModelSize) =>
    o.ceiling === undefined || (count(m?.bodyBytes) && m.bodyBytes <= o.ceiling)
  function smaller(m?: ModelSize) {
    if (!m) return false
    if (o.reason === 'request-bytes')
      return count(m.bodyBytes) && count(o.before.bodyBytes) && m.bodyBytes < o.before.bodyBytes
    if (o.reason === 'estimated-input')
      return (
        count(m.estimatedInputTokens) &&
        count(o.before.estimatedInputTokens) &&
        m.estimatedInputTokens < o.before.estimatedInputTokens
      )
    // A provider rejection precedes output. A second dispatch needs measured progress and cannot enlarge the other known unit.
    const bs = count(m.bodyBytes) && count(o.before.bodyBytes) ? m.bodyBytes - o.before.bodyBytes : undefined
    const ts =
      count(m.estimatedInputTokens) && count(o.before.estimatedInputTokens)
        ? m.estimatedInputTokens - o.before.estimatedInputTokens
        : undefined
    return (bs ?? 0) <= 0 && (ts ?? 0) <= 0 && ((bs ?? 0) < 0 || (ts ?? 0) < 0)
  }
  function cost(p: Pick) {
    return o.reason === 'estimated-input'
      ? (p.ready.measurement?.estimatedInputTokens ?? Infinity)
      : (p.ready.measurement?.bodyBytes ?? p.ready.measurement?.estimatedInputTokens ?? Infinity)
  }
  async function probe(n: number, mode: ActiveTurnMode, progress = false) {
    o.signal.throwIfAborted()
    const k = mode + '/' + n + (progress ? '/progress' : '')
    if (cache.has(k)) return cache.get(k)
    const candidate = progress ? o.plan.withProgress?.() : o.plan.project(n, mode)
    if (!candidate) {
      cache.set(k, undefined)
      return
    }
    preparations++
    const epoch = mode === 'detached' ? o.epoch : undefined
    let ready: Candidate
    try {
      ready = await o.price(candidate, epoch)
    } catch (cause) {
      o.signal.throwIfAborted()
      // A speculative projection can lack reset evidence even though the original packet is valid.
      const code = (cause as { code?: unknown })?.code
      if (
        code === 'MODEL_ACTIVE_CONTEXT_RESET_UNVERIFIED' ||
        code === 'MODEL_ACTIVE_CONTEXT_RESET_UNSUPPORTED'
      ) {
        cache.set(k, undefined)
        return
      }
      throw cause
    }
    const pick = { ready, candidate, epoch }
    o.signal.throwIfAborted()
    if (!strictBytes(ready.measurement) || !smaller(ready.measurement)) {
      cache.set(k, undefined)
      return
    }
    if (!best || cost(pick) < cost(best)) best = pick
    cache.set(k, pick)
    return pick
  }
  // Use a single proven smaller replacement for a remote refusal. No retry loop on a second provider error.
  const remote = o.reason === 'provider-rejected'
  const modes: ActiveTurnMode[] = o.detach
    ? ['detached']
    : ['outputs', 'exchanges', ...(max === o.plan.batchCount ? ['detached' as const] : [])]
  for (const mode of modes) {
    if (!remote && mode === 'detached' && o.plan.withProgress) {
      const rich = await probe(max, mode, true)
      if (rich && !overEstimate(rich.ready.measurement)) return { pick: rich, preparations }
    }
    const floor = await probe(max, mode)
    if (!floor) continue
    if (remote) continue
    if (overEstimate(floor.ready.measurement)) continue
    if (mode === 'detached') return { pick: floor, preparations }
    let chosen = floor,
      lo = min,
      hi = max - 1
    while (lo <= hi) {
      const mid = lo + Math.floor((hi - lo) / 2),
        value = await probe(mid, mode)
      if (value && !overEstimate(value.ready.measurement)) {
        chosen = value
        hi = mid - 1
      } else lo = mid + 1
    }
    return { pick: chosen, preparations }
  }
  return { pick: best, preparations }
}
