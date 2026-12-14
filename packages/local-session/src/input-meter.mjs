import { compareEstimate, projectNextInput, sanitizeInputBreakdown } from '@ih-neo/token-meter'
import {
  createHistoryWindowTracker,
  describeUsageReceipt,
  observedInputTokens,
  readInputComparison,
  restoreHistoryWindowCount,
  sameInputCoordinate,
} from '@ih-neo/model-usage'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { modelInputParts } from '@ih-neo/contracts'

const integer = (n) => Number.isSafeInteger(n) && n >= 0
const coordinate = ({ inputId, start, step, contextRetry }) => ({
  inputId,
  start,
  step: step ?? start,
  ...(contextRetry === 1 && { contextRetry }),
})
const coordinateParts = ({ inputId, start, step, contextRetry }) => [
  inputId,
  start,
  step,
  ...(contextRetry === 1 ? [1] : []),
]
const indexKey = (r) => JSON.stringify(coordinateParts(coordinate(r)))
const restoredReadGraceMs = 300
const coldProofGraceMs = 1000
const estimated = (m) =>
  sanitizeInputBreakdown({
    coverage: m?.coverage,
    components: Object.fromEntries(
      modelInputParts.flatMap((k) =>
        integer(m?.components?.[k]) ? [[k, { heuristicTokens: m.components[k] }]] : [],
      ),
    ),
  })

function historyRange(request) {
  const { historyMessageCount: end, historyMessageOffset: offset = 0, messages: ms } = request
  if (Array.isArray(ms) && integer(offset) && integer(end) && offset <= end && end <= ms.length)
    return { start: offset, end }
}

/** JSON-array bytes in Neo's own message projection. This excludes instructions, tool definitions and media bodies. */
export function messageSections(request) {
  const range = historyRange(request)
  if (!range) return
  return measureSections(request.messages, range)
}

function measureSections(ms, { start: offset, end }) {
  const empty = () => ({ messages: 0, jsonBytes: 2, imageReferences: 0, imageBytes: 0 })
  const workspace = empty(),
    history = empty(),
    current = empty()
  for (let i = 0; i < ms.length; i++) {
    const m = ms[i],
      part = i >= end ? current : i >= offset ? history : workspace
    part.jsonBytes += Number(part.messages > 0) + Buffer.byteLength(JSON.stringify(m))
    part.messages++
    for (const im of m.images ?? []) {
      if (!integer(im.bytes)) return
      part.imageReferences++
      part.imageBytes += im.bytes
    }
    if (!integer(part.jsonBytes) || !integer(part.imageBytes)) return
  }
  return { history, current, ...(offset > 0 && { workspace }) }
}

function verifiedPriorDispatch(value, sessionId, birth, previous) {
  const { presentation, receipt } = value ?? {}
  const meter = presentation?.inputMeter
  if (
    value?.birth !== birth ||
    receipt?.sessionId !== sessionId ||
    receipt.purpose !== 'turn' ||
    !sameInputCoordinate(receipt, previous) ||
    !(receipt.attempts?.length === 1 && ['end', 'tools'].includes(receipt.outcome)) ||
    presentation?.status !== 'completed' ||
    !sameInputCoordinate(presentation, previous) ||
    meter?.sectionVersion !== 2 ||
    meter.attempts !== 1 ||
    meter.outcome !== receipt.outcome
  )
    return
  const range = meter.historyRange
  if (integer(range?.start) && integer(range.end) && range.start <= range.end)
    return {
      previousReceipt: receipt,
      previousRange: { sectionVersion: 2, offset: range.start, count: range.end - range.start },
    }
}

/** Only the last confirmed physical foreground request in this workspace is eligible as a calibration anchor.
 * Requests, route identities and comparison hashes are never written by this observer. */
export function workspaceInputMeter() {
  const historyTracker = createHistoryWindowTracker()
  let previous,
    sequence = 0,
    pendingRestore
  const inFlight = new Set()
  function cancelRestore(controller = pendingRestore) {
    if (pendingRestore === controller) pendingRestore = undefined
    controller?.abort()
  }
  function openTicket(
    ticket,
    { birth, route, request: r, measurement: m, deliver, readPriorDispatch },
    current,
  ) {
    cancelRestore()
    if (current.overlap) for (const item of inFlight) item.overlap = true
    const prior = previous
    previous = undefined
    inFlight.add(current)
    const seq = ++sequence,
      attemptId = randomUUID(),
      coord = coordinate(r),
      purpose = r.purpose ?? 'turn',
      foreground = purpose === 'turn'
    const breakdown = estimated(m),
      range = foreground ? historyRange(r) : undefined,
      sections = range && measureSections(r.messages, range)
    const routeKey =
      typeof route?.fingerprint === 'string' && route.protocol && route.model
        ? JSON.stringify([
            route.fingerprint,
            route.protocol,
            route.profile ?? null,
            route.model,
            route.reasoningEffort ?? null,
            m?.effectiveOutputCap ?? null,
            m?.inputCeilingTokens ?? null,
            m?.ceilingBasis ?? null,
          ])
        : null
    const history = foreground
      ? historyTracker.begin(r.purpose === 'turn' ? { ...r, purpose: undefined } : r, {
          sessionBirth: birth,
          routeKey,
        })
      : undefined
    const snap = {
      routeKey,
      estimatorVersion: 'neo-native-components-v1',
      sessionBirth: birth,
      sequence: seq,
      attemptId,
      breakdown,
      hasImages: r.messages.some((x) => x.images?.length) || !!m?.imageInputs?.sent,
      hasOpaqueContinuation:
        !!r.continuation ||
        !!breakdown.components.opaqueContinuation ||
        !!breakdown.components.replayedReasoning,
    }
    const detail = {
      version: 1,
      breakdown,
      ...(range && { sectionVersion: 2, historyRange: range }),
      ...(sections && { messageSections: sections }),
      ...(integer(m?.bodyBytes) && { bodyBytes: m.bodyBytes }),
      ...(integer(m?.inputCeilingTokens) && { capacity: m.inputCeilingTokens, basis: m.ceilingBasis }),
      ...(history && { historyComparison: { ...history.comparison, scope: 'live-only' } }),
    }
    function projection(e) {
      if (
        !foreground ||
        !routeKey ||
        !prior ||
        current.overlap ||
        !e?.previous ||
        !sameInputCoordinate(e.previous, prior.coord) ||
        e.route !== 'same' ||
        e.instructionsChanged !== false ||
        e.toolsChanged !== false ||
        e.commonMessages !== e.previousMessages ||
        e.messages < e.previousMessages
      )
        return
      const prefix = e.messages === e.previousMessages ? 'identical' : 'append-only'
      const value = projectNextInput(snap, prior.anchor, {
        anchorAttemptId: prior.anchor.request.attemptId,
        currentAttemptId: attemptId,
        prefix,
      })
      if (value.kind === 'estimate') return { ...value, previous: coordinate(e.previous), prefix }
    }
    const relevant =
      foreground && (breakdown.knownSubtotal !== undefined || sections || integer(m?.bodyBytes) || history)
    let confirmed = false
    const send = (phase, data, restore) => {
      if (relevant)
        try {
          if (restore) deliver?.(phase, coordinateParts(coord), data, restore)
          else deliver?.(phase, coordinateParts(coord), data)
        } catch {
          /* observational only */
        }
    }
    // A durable comparison may arrive later. A prediction based on it can be shown with the
    // receipt, but never represented as having been available before the request was sent.
    const observed = ticket?.comparison
    const predicted = observed && typeof observed.then !== 'function' ? projection(observed) : undefined
    if (predicted) detail.projection = { ...predicted, available: 'before-dispatch' }
    const eligibleForRestore =
      !current.overlap &&
      typeof deliver === 'function' &&
      typeof readPriorDispatch === 'function' &&
      observed &&
      typeof observed.then === 'function' &&
      range &&
      history?.comparison.kind === 'unknown' &&
      history.comparison.reason === 'no-baseline'
    const currentScope = () => seq === sequence && !current.overlap && !r.signal.aborted
    const controller = eligibleForRestore ? new AbortController() : undefined
    const restoreSignal = controller && AbortSignal.any([r.signal, controller.signal])
    let priorLookup
    if (controller) {
      pendingRestore = controller
      // The protected result may settle during generation. Nothing waits for it before issuing the provider call.
      priorLookup = Promise.resolve(observed)
        .then(async (value) => {
          if (restoreSignal.aborted || !currentScope()) return
          const verified = readInputComparison(value, { ...coord, purpose })
          if (verified?.checkpoint?.state !== 'restored') return
          const predecessor = verified.previous
          const found = await readPriorDispatch({
            sessionId: r.sessionId,
            birth,
            ...predecessor,
            signal: restoreSignal,
          })
          if (restoreSignal.aborted || !currentScope()) return
          const prior = verifiedPriorDispatch(found, r.sessionId, birth, predecessor)
          if (prior) return { ...prior, verified, previousBirth: found.birth }
        })
        .catch(() => undefined)
        .finally(() => {
          if (pendingRestore === controller) pendingRestore = undefined
        })
    }
    async function restoredReading(finished, inputComparison, receipt) {
      if (restoreSignal.aborted || !currentScope()) return finished
      const lateProof = inputComparison.checkpoint.state === 'unavailable'
      let stop
      const deadline = new Promise((resolve) => {
        stop = () => resolve(undefined)
        restoreSignal.addEventListener('abort', stop, { once: true })
      })
      const timeout = setTimeout(
        () => cancelRestore(controller),
        lateProof ? coldProofGraceMs : restoredReadGraceMs,
      )
      try {
        const found = await Promise.race([priorLookup, deadline])
        if (
          restoreSignal.aborted ||
          !currentScope() ||
          !found ||
          (!lateProof && !isDeepStrictEqual(found.verified, inputComparison))
        )
          return finished
        const { previousBirth, previousReceipt, previousRange } = found
        // A fast response may outrun the usage receipt's comparison wait. The authenticated result
        // still belongs to this exact dispatch, and can enrich its presentation independently.
        const currentReceipt = lateProof ? { ...receipt, inputComparison: found.verified } : receipt
        const historyComparison = restoreHistoryWindowCount(r, {
          verified: true,
          previousBirth,
          previousReceipt,
          previousRange,
          currentBirth: birth,
          currentReceipt,
          live: history.comparison,
        })
        if (historyComparison)
          return {
            ...finished,
            inputComparison: found.verified,
            historyComparison: lateProof
              ? { ...historyComparison, verifiedAfterUsage: true }
              : historyComparison,
          }
        return finished
      } catch {
        return finished
      } finally {
        clearTimeout(timeout)
        restoreSignal.removeEventListener('abort', stop)
        cancelRestore(controller)
      }
    }
    send('selected', detail)
    return {
      ...ticket,
      confirm(receipt) {
        if (!inFlight.delete(current)) return
        if (
          receipt?.sessionId !== r.sessionId ||
          receipt.purpose !== purpose ||
          !sameInputCoordinate(receipt, coord)
        ) {
          if (controller) cancelRestore(controller)
          history?.abandon()
          send('unconfirmed', { ...detail, unconfirmed: true })
          return ticket?.abandon?.()
        }
        try {
          history?.confirm(receipt)
          const attempts = receipt.attempts ?? [],
            last = attempts.at(-1),
            reported = last && observedInputTokens(last)
          if (attempts.length > 1) sequence += attempts.length - 1
          const complete = !r.signal.aborted && ['tools', 'end'].includes(receipt.outcome)
          const inputComparison = foreground
            ? readInputComparison(receipt.inputComparison, { ...coord, purpose })
            : undefined
          const fit =
            attempts.length === 1 && complete
              ? compareEstimate(
                  breakdown.total ?? (m?.coverage === 'complete' ? m.estimatedInputTokens : undefined),
                  reported,
                )
              : undefined
          const later =
            !predicted && complete && attempts.length === 1 ? projection(inputComparison) : undefined
          const finished = {
            ...detail,
            attempts: attempts.length,
            outcome: receipt.outcome,
            reportedTotals: describeUsageReceipt(receipt).totals,
            ...(inputComparison && { inputComparison }),
            ...(fit && { comparison: fit }),
            ...(later && { projection: { ...later, available: 'with-receipt' } }),
          }
          if (relevant && attempts.length !== 1) delete finished.projection
          const restore =
            priorLookup &&
            currentScope() &&
            complete &&
            attempts.length === 1 &&
            ['restored', 'unavailable'].includes(inputComparison?.checkpoint?.state)
              ? () => restoredReading(finished, inputComparison, receipt)
              : undefined
          if (!restore && controller) cancelRestore(controller)
          send('confirmed', finished, restore)
          confirmed = true
          if (
            seq === sequence &&
            !current.overlap &&
            foreground &&
            routeKey &&
            complete &&
            attempts.length === 1 &&
            integer(reported) &&
            integer(breakdown.total)
          )
            previous = {
              coord,
              anchor: {
                request: snap,
                report: { attemptId, outcome: receipt.outcome, inputTokens: reported },
              },
            }
        } catch {
          if (controller) cancelRestore(controller)
          previous = undefined
        } // Diagnostics cannot change the provider receipt.
        return ticket?.confirm?.(receipt)
      },
      abandon() {
        if (controller) cancelRestore(controller)
        if (inFlight.delete(current) && !confirmed) {
          history?.abandon()
          send('unconfirmed', { ...detail, unconfirmed: true })
          previous = undefined
        }
        return ticket?.abandon?.()
      },
    }
  }
  return {
    tap(ticket, context) {
      const current = { overlap: inFlight.size !== 0 }
      try {
        return openTicket(ticket, context, current)
      } catch {
        previous = undefined
        inFlight.delete(current)
        return ticket ?? { comparison: undefined }
      }
    },
    close() {
      previous = undefined
      sequence++
      cancelRestore()
      inFlight.clear()
      historyTracker.clear()
    },
  }
}

export function turnInputDetails(notify, binding) {
  const pending = new Map()
  return {
    deliver(phase, [inputId, start, step, contextRetry], meter, restore) {
      const coordinates = { inputId, start, step, ...(contextRetry === 1 && { contextRetry }) }
      pending.set(indexKey(coordinates), { meter, restore })
      if (phase === 'selected')
        notify?.({
          type: 'model/input-meter',
          ...coordinates,
          meter,
          ...(binding?.model && { model: binding.model, profile: binding.profile ?? null }),
        })
    },
    take(request) {
      const k = indexKey(request),
        v = pending.get(k)
      pending.delete(k)
      return v?.restore ? v.restore() : v?.meter
    },
  }
}
