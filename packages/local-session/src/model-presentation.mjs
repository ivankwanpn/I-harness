import { createHash } from 'node:crypto'
import { modelActivityPhases } from '@ih-neo/contracts'
import { featureJournal } from './feature-journal.mjs'
import { mergeModelUsage, observedInputTokens } from '@ih-neo/model-usage'
const sha = (t) => createHash('sha256').update(t).digest('hex')
const same = (a, b) =>
  a.inputId === b.inputId && a.start === b.start && a.step === b.step && a.contextRetry === b.contextRetry
const n = (v) => Number.isSafeInteger(v) && v >= 0
const stopSources = new Set(['operator', 'compaction', 'shutdown', 'goal-control', 'authority'])
function stopSource(signal) {
  if (!signal?.aborted) return
  try {
    const value = Object.getOwnPropertyDescriptor(signal.reason, 'stopSource')?.value
    if (stopSources.has(value)) return value
  } catch { /* An opaque cancellation reason supplies no attribution. */ }
}

function unfinishedStream(request, activity, lastProgress) {
  const redirected = request.signal.aborted && request.turnSignal?.aborted === false
  const source = !redirected && (stopSource(request.turnSignal) ?? stopSource(request.signal))
  if (!activity && !redirected && !source) return
  return {
    ...activity,
    ...(lastProgress && { lastProgress }),
    ...(redirected && { redirected: true }),
    ...(source && { stopSource: source }),
  }
}

const validSummaryKey = (key) => typeof key === 'string' && /^history-summary\/v1\/[a-f0-9]{64}$/.test(key)
const coordinate = (v) => {
  if (
    typeof v?.sourceSessionId === 'string' &&
    typeof v.inputId === 'string' &&
    n(v.end) &&
    (v.messageIndex === undefined || n(v.messageIndex))
  ) {
    const { sourceSessionId, inputId, end, messageIndex } = v
    return { sourceSessionId, inputId, end, ...(messageIndex !== undefined && { messageIndex }) }
  }
}

function historyRetention(value) {
  if (value?.version !== 1 || !['prefix-and-recent', 'compact'].includes(value.strategy)) return
  const { version, strategy, leadingTurns, recentTurns, leadingBytes, recentBytes, headroomBytes } = value
  if ([leadingTurns, recentTurns, leadingBytes, recentBytes, headroomBytes].every(n))
    return { version, strategy, leadingTurns, recentTurns, leadingBytes, recentBytes, headroomBytes }
}

function deferredHistorySummary(value) {
  if (!validSummaryKey(value?.key) || !['latest-handoff', 'over-budget', 'no-saving'].includes(value.reason))
    return
  const { key, reason, selectionVersion } = value
  return { key, reason, ...(n(selectionVersion) && { selectionVersion }) }
}

function historyBudget(window) {
  if (!window || !n(window.selectedBytes)) return
  const {
    configuredBytes = window.budgetBytes,
    budgetBytes,
    selectedBytes,
    fullBytes,
    budgetSource,
    checkpoint,
    reason,
    summary,
  } = window
  const displaced = coordinate(window.displaced)
  const retention = historyRetention(window.retention)
  const v = window.outputExcerpts
  const outputExcerpts =
    v && [v.count, v.turns, v.savedBytes].every(n) && typeof v.previousTurn === 'boolean'
      ? { count: v.count, turns: v.turns, savedBytes: v.savedBytes, previousTurn: v.previousTurn }
      : undefined
  const summaryThrough = coordinate(summary?.through)
  const summaryKey = validSummaryKey(summary?.key) ? summary.key : undefined
  const usesSummary = !!(summaryThrough || summaryKey)
  const deferredSummary =
    !usesSummary && n(budgetBytes) && selectedBytes <= budgetBytes
      ? deferredHistorySummary(window.deferredSummary)
      : undefined
  const { recordSha256, selectionVersion } = summary ?? {}
  const reduced =
    displaced ||
    (n(window.dialogueOnlyTurns) && window.dialogueOnlyTurns > 0) ||
    (n(fullBytes) && selectedBytes < fullBytes)
  const source = usesSummary
    ? 'summary'
    : n(checkpoint)
      ? 'checkpoint'
      : reduced
        ? 'bounded'
        : selectedBytes === fullBytes
          ? 'full'
          : 'unknown'
  return {
    ...(n(configuredBytes) && { configuredBytes }),
    ...(n(budgetBytes) && { budgetBytes }),
    selectedBytes,
    ...(n(fullBytes) && { fullBytes }),
    ...(['default', 'explicit'].includes(budgetSource) && { budgetSource }),
    source,
    ...(n(checkpoint) && { checkpoint }),
    ...(['history-budget', 'request-bytes', 'estimated-input'].includes(reason) && { reason }),
    ...(displaced && { displaced }),
    ...(summaryKey && { summaryKey }),
    ...(summaryThrough && { summaryThrough }),
    ...(deferredSummary && { deferredSummary }),
    ...(usesSummary && n(summary.messageBytes) && { summaryMessageBytes: summary.messageBytes }),
    ...(usesSummary && n(summary.suffixBudgetBytes) && { suffixBudgetBytes: summary.suffixBudgetBytes }),
    ...(usesSummary &&
      typeof recordSha256 === 'string' &&
      /^[a-f0-9]{64}$/.test(recordSha256) && {
        summaryRecordSha256: recordSha256,
      }),
    ...(usesSummary && n(selectionVersion) && { summarySelectionVersion: selectionVersion }),
    ...(retention && { retention }),
    ...(outputExcerpts && {
      outputExcerpts,
      ...(window.outputReferencesOnly === true && { outputReferencesOnly: true }),
    }),
  }
}

export function turnPresentations(storage, root, sessionId, birth, authorize) {
  const logFor = (inputId) =>
    featureJournal(storage, root, sha(JSON.stringify([sessionId, birth, inputId])), {
      kind: 'ih-neo/model-presentation',
      schema: 1,
      sessionId,
      birth,
      inputId,
    })
  return {
    /** Select one physical reading from this store's already-bound native birth. */
    async readDispatch(coordinate) {
      if (
        typeof coordinate?.inputId !== 'string' ||
        !coordinate.inputId ||
        !n(coordinate.start) ||
        !n(coordinate.step) ||
        coordinate.step < coordinate.start ||
        (coordinate.contextRetry !== undefined && coordinate.contextRetry !== 1)
      )
        return
      return logFor(coordinate.inputId).read((rows, decode) => {
        const matching = rows.map(decode).filter((row) => same(row, coordinate))
        if (matching.length === 1) return matching[0]
      })
    },
    async read(ids) {
      const records = [],
        iterator = [...new Set(ids)][Symbol.iterator]()
      await Promise.all(
        Array.from({ length: 6 }, async () => {
          for (const id of iterator) {
            const rows = await logFor(id).read((rows, decode) => rows.map(decode))
            for (const r of rows)
              if (r.inputId === id && n(r.start) && n(r.step) && r.step >= r.start) records.push(r)
          }
        }),
      )
      return records.sort((a, b) => a.step - b.step || (a.contextRetry ?? 0) - (b.contextRetry ?? 0))
    },
    async record(r) {
      await logFor(r.inputId).change((rows, decode) => {
        const prior = rows.map(decode).find((e) => same(e, r))
        if (prior) {
          if (JSON.stringify(prior) !== JSON.stringify(r)) throw Error('MODEL_PRESENTATION_CONFLICT')
          return
        }
        return r
      }, authorize)
    },
  }
}
/** Observe physical foreground requests only. These details never enter the model message sequence or child prompts. */
export function presentModel(model, store, binding, notify = () => {}, takeInputMeter) {
  const prepare = (r) => {
    const step = r.step ?? r.start
    const active =
      (r.purpose ?? 'turn') === 'turn' &&
      n(r.start) &&
      n(step) &&
      step >= r.start &&
      typeof r.inputId === 'string'
    const coord = {
      inputId: r.inputId,
      start: r.start,
      step,
      ...(r.contextRetry === 1 && { contextRetry: 1 }),
      model: binding?.model ?? null,
      profile: binding?.profile ?? null,
    }
    const parts = []
    let activity, lastProgress
    // Times describe callbacks received here. A provider may coalesce many
    // argument fragments into one phase notification. No payload is retained.
    function observe(phase) {
      activity = { phase, at: Date.now() }
      if (phase === 'tool-arguments' || phase === 'reasoning' || phase === 'answering') lastProgress = activity
    }
    let length = 0,
      accepting = false,
      attempt = 0,
      counters = {}
    const request = active
      ? {
          ...r,
          onActivity: phase => {
            if (!accepting || r.signal.aborted || !modelActivityPhases.includes(phase)) return
            observe(phase)
            return r.onActivity?.(phase)
          },
          onReasoningText: (text) => {
            if (!accepting || r.signal.aborted || typeof text !== 'string' || !text) return
            observe('reasoning')
            const offset = length
            parts.push(text)
            length += text.length
            notify({ type: 'model/reasoning-text', ...coord, offset, text })
            r.onReasoningText?.(text)
          },
          onUsage: (u) => {
            r.onUsage?.(u)
            if (!accepting || !u || !n(u.attempt) || u.attempt < 1 || u.attempt < attempt) return
            if (u.attempt > attempt) {
              attempt = u.attempt
              counters = {}
            }
            counters = mergeModelUsage(counters, u.usage)
          },
        }
      : r
    return {
      request,
      async issue(invoke, emit, measurement) {
        accepting = true
        let status = 'failed'
        // Only capture assistant output already delivered to this foreground
        // step. Successful answers and tool commentary belong to the turn log.
        const answer = []
        const capture = (text) => {
          if (!accepting || r.signal.aborted) return
          const result = emit(text)
          if (typeof text === 'string' && text) {
            observe('answering')
            answer.push(text)
          }
          return result
        }
        try {
          const result = await invoke(active ? capture : emit)
          status = result?.type === 'end' || result?.type === 'tools' ? 'completed' : 'incomplete'
          return result
        } finally {
          accepting = false
          if (active) {
            const measured = observedInputTokens(counters),
              estimated =
                measurement?.coverage === 'complete' ? measurement?.estimatedInputTokens : undefined,
              ceiling = measurement?.inputCeilingTokens
            const pendingMeter = takeInputMeter?.(r)
            const inputMeter = pendingMeter?.then ? await pendingMeter : pendingMeter
            const selectedHistory = historyBudget(r.historyWindow)
            if (r.signal.aborted) status = 'stopped'
            const stream = status !== 'completed' && unfinishedStream(r, activity, lastProgress)
            const partialAnswer = status !== 'completed' && answer.length ? answer.join('') : undefined
            const reading = {
              ...(inputMeter && { inputMeter }),
              ...(selectedHistory && { historyBudget: selectedHistory }),
              ...coord,
              ...(r.activeContext && {
                activeContext: r.activeContext,
                ...(n(measurement?.bodyBytes) && { bodyBytes: measurement.bodyBytes }),
              }),
              status,
              ...(stream && { stream }),
              ...(partialAnswer && { partialAnswer }),
              ...(parts.length && { text: parts.join('') }),
              ...(n(ceiling) && ceiling > 0 && { capacity: ceiling, basis: measurement.ceilingBasis }),
              ...(n(measured)
                ? { input: measured, quality: 'reported' }
                : n(estimated)
                  ? { input: estimated, quality: 'estimated' }
                  : {}),
            }
            if (
              reading.activeContext ||
              reading.stream ||
              reading.inputMeter ||
              reading.historyBudget ||
              reading.text ||
              reading.partialAnswer ||
              n(reading.input) ||
              n(reading.capacity)
            ) {
              try {
                await store.record(reading)
                notify({ type: 'model/presentation', reading })
              } catch {
                notify({
                  type: 'model/presentation-unconfirmed',
                  ...coord,
                  ...(partialAnswer && { partialAnswer }),
                })
              }
            }
          }
        }
      },
    }
  }
  return {
    ...(model.activeContextReset && { activeContextReset: model.activeContextReset }),
    ...(model.extensions?.length && { extensions: model.extensions }),
    ...(model.retainProviderContinuation && {
      retainProviderContinuation: (continuation) => model.retainProviderContinuation(continuation),
    }),
    ...(model.isContextRejection && { isContextRejection: (e) => model.isContextRejection(e) }),
    async generate(r, emit) {
      const call = prepare(r)
      return call.issue((output) => model.generate(call.request, output), emit)
    },
    ...(model.prepare && {
      async prepare(r) {
        const call = prepare(r),
          ready = await model.prepare(call.request)
        return {
          measurement: ready.measurement,
          generate: (emit) => call.issue((output) => ready.generate(output), emit, ready.measurement),
        }
      },
    }),
  }
}
