import type { ModelSize } from './ports.ts'
import type { Candidate, StepHistory } from './prepare-step.ts'

// Reclaim only opportunistically expanded history on local pressure. Reserve
// one observed window of active work (not a percentage of the model limit).
// This is a selector hint in bytes; fitActiveStep prices the actual packet.
export function activeHistoryBudget(window: StepHistory['window'], workBytes: number) {
  if (!window || window.budgetSource !== 'default' || !window.configuredBytes) return
  const floor = window.configuredBytes
  if (window.selectedBytes <= floor || window.budgetBytes <= floor) return
  return Math.max(floor, window.selectedBytes - Math.max(floor, workBytes))
}

type Expand = (bytes: number) => Promise<StepHistory>
type Price = (history: StepHistory) => Promise<Candidate>

// Only the first request is eligible here. A provider may reject before
// yielding any output even when the local estimate fit. Keep the current
// input intact and require measured progress on the actual rejected packet.
export async function narrowerHistory(rejected: Candidate, select: Expand, price: Price, maxBytes?: number) {
  const before = rejected.measurement
  const window = rejected.history.window
  if (
    !window ||
    window.budgetSource !== 'default' ||
    window.budgetBytes <= (window.configuredBytes ?? window.budgetBytes)
  )
    return
  if (!before || (before.bodyBytes === undefined && before.estimatedInputTokens === undefined)) return
  const minimum = await select(2)
  const sent = window.selectedBytes
  if (!sent || !minimum.window || minimum.window.selectedBytes >= sent) return
  const middle = await select(Math.max(2, Math.floor(sent / 2)))
  const candidates =
    middle.window &&
    middle.window.selectedBytes > minimum.window.selectedBytes &&
    middle.window.selectedBytes < sent
      ? [middle, minimum]
      : [minimum]
  let preparations = 0
  for (const candidate of candidates) {
    preparations++
    let next: Candidate
    try {
      next = await price(candidate)
    } catch (cause) {
      // A partial history can still contain an exchange the provider cannot
      // validate. The text-only floor must prove itself independently.
      if (
        candidate !== minimum &&
        (cause as { code?: unknown })?.code === 'MODEL_ACTIVE_CONTEXT_RESET_UNVERIFIED'
      )
        continue
      throw cause
    }
    const after = next.measurement
    if (!after || (maxBytes !== undefined && (after.bodyBytes === undefined || after.bodyBytes > maxBytes)))
      continue
    if (
      before.bodyBytes !== undefined &&
      (after.bodyBytes === undefined || after.bodyBytes > before.bodyBytes)
    )
      continue
    if (
      before.estimatedInputTokens !== undefined &&
      (after.estimatedInputTokens === undefined || after.estimatedInputTokens > before.estimatedInputTokens)
    )
      continue
    if (
      (after.bodyBytes ?? Infinity) < (before.bodyBytes ?? 0) ||
      (after.estimatedInputTokens ?? Infinity) < (before.estimatedInputTokens ?? 0)
    )
      return { ...next, preparations }
  }
}

function complete(
  size?: ModelSize,
): size is ModelSize & { estimatedInputTokens: number; inputCeilingTokens: number } {
  return (
    size?.coverage === 'complete' &&
    size.estimatedInputTokens !== undefined &&
    size.inputCeilingTokens !== undefined &&
    size.inputCeilingTokens > 0
  )
}

// Compare independently measured requests. A byte budget is never treated as a
// token count. Use stable geometric windows to avoid a slightly different cut
// on every prompt. Every non-default choice still needs a fresh measurement.
export async function expandHistory(
  first: Candidate,
  expand: Expand,
  price: Price,
  maxBytes?: number,
): Promise<Candidate> {
  const base = first.history.window
  const measurement = first.measurement
  if (
    !base ||
    (!base.displaced &&
      !base.dialogueOnlyTurns &&
      base.includedTurns + (base.summary?.turns ?? 0) >= base.completedTurns) ||
    base.budgetSource !== 'default' ||
    base.fullBytes <= base.budgetBytes ||
    base.budgetBytes < 2 ||
    !complete(measurement)
  )
    return first
  // Keep headroom for subsequent tool replies. An explicit request ceiling
  // always takes precedence, even when the provider has ample token capacity.
  const tokens = Math.floor(measurement.inputCeilingTokens * 0.95)
  const wire = maxBytes === undefined ? Infinity : maxBytes - Math.min(8192, Math.floor(maxBytes / 20))
  if (measurement.estimatedInputTokens >= tokens || (measurement.bodyBytes ?? 0) >= wire) return first
  let best = first
  let lower = base.budgetBytes
  const end = Math.min(base.fullBytes, wire)
  let upper: number | undefined
  let next = Math.min(end, lower * 4)
  // A bounded number of passive probes also bounds work for very large
  // journals. Only best is retained across iterations.
  for (let i = 0; i < 5 && next > lower; i++) {
    let projected = await expand(next)
    const window = projected.window
    if ((window?.selectedBytes ?? base.fullBytes) > next) break
    if (!window) {
      // Selectors return undefined for intact history. Report the real
      // expanded budget without carrying forward any displaced sources.
      projected = {
        ...projected,
        window: Object.freeze({
          fullyRetained: true as const,
          completedTurns: base.completedTurns,
          includedTurns: base.completedTurns,
          dialogueOnlyTurns: 0,
          fullBytes: base.fullBytes,
          selectedBytes: base.fullBytes,
          budgetBytes: next,
          configuredBytes: base.configuredBytes ?? base.budgetBytes,
          budgetSource: base.budgetSource,
          reason: 'history-budget' as const,
          firstTurnEnd: base.firstTurnEnd,
          throughRevision: base.throughRevision,
          ...(base.previousTurn && { previousTurn: { ...base.previousTurn, retained: 'full' as const } }),
        }),
      }
    }
    if (!window || window.selectedBytes > (best.history.window?.selectedBytes ?? base.fullBytes)) {
      const candidate = await price(projected)
      const cost = candidate.measurement
      if (
        !complete(cost) ||
        cost.inputCeilingTokens !== measurement.inputCeilingTokens ||
        (maxBytes !== undefined && cost.bodyBytes === undefined)
      )
        break
      if (cost.estimatedInputTokens > tokens || (cost.bodyBytes ?? 0) > wire) {
        upper = next
        const prior = best.measurement!
        const ratio = Math.min(
          1,
          cost.estimatedInputTokens > tokens
            ? (tokens - prior.estimatedInputTokens!) /
                (cost.estimatedInputTokens - prior.estimatedInputTokens!)
            : 1,
          (cost.bodyBytes ?? 0) > wire ? (wire - prior.bodyBytes!) / (cost.bodyBytes! - prior.bodyBytes!) : 1,
        )
        next = lower + Math.floor((upper - lower) * Math.max(0, ratio) * 0.95)
        continue
      }
      best = candidate
      if (!window || (!window.displaced && !window.dialogueOnlyTurns)) break
    }
    lower = next
    if (upper !== undefined) break
    next = Math.min(end, lower * 4)
  }
  return best
}
