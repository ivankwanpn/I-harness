import type {
  ActiveTurnMode,
  ActiveTurnCandidate,
  PreparedActiveTurn,
  ActiveTurnWindow,
  Message,
  ResultOwner,
} from '@ih-neo/contracts'
export type {
  ActiveTurnMode,
  ActiveTurnCandidate,
  PreparedActiveTurn,
  ActiveTurnWindow,
} from '@ih-neo/contracts'
import { evidenceReaderName, openEvidenceReader } from './active-turn-reader.ts'
import {
  captureActiveTurn,
  integer,
  messageBytes,
  type ActiveTurnInput,
  type ActiveTurnSnapshot,
  type EvidenceBatch,
  type EvidenceCall,
} from './active-turn-records.ts'
import { splits, textPage } from './text-page.ts'

const continuation: Message = Object.freeze({
  role: 'user',
  source: 'turn-checkpoint',
  content:
    '[Active-turn projection] Continue the latest operator request using the conversation and recorded evidence above.',
})

function shortenedOutput(call: EvidenceCall, limit: number) {
  if (call.message.content.length <= limit) return
  const excerpt =
    limit > 160 ? progressExcerpt(call.message.content, limit) : textPage(call.message.content, 0, limit).text
  const message = Object.freeze({
    ...call.message,
    content: JSON.stringify({
      projection: 'active-turn-output',
      reader: evidenceReaderName,
      ...call.record,
      totalUnits: call.content.length,
      // Native content may already contain a display excerpt or supplemental context.
      displayExcerpt: excerpt,
    }),
  })
  const saved = call.messageBytes - messageBytes(message)
  if (saved > 0) return { message, saved }
}

function progressExcerpt(text: string, limit: number) {
  if (text.length <= limit) return text
  const head = Math.floor(limit / 2)
  const tail = text.length - (limit - head - 1)
  return textPage(text, 0, head).text + '…' + text.slice(splits(text, tail) ? tail + 1 : tail)
}

function recentProgress(batch: EvidenceBatch) {
  const calls = [...batch.calls.values()]
  const latest = calls.slice(-2)
  // A tail of skipped calls must not displace the error that stopped the batch.
  const skipped = (c: EvidenceCall) => c.record.errorCode === 'TOOL_CANCELLED_BEFORE_DISPATCH'
  if (calls.length > 2 && latest.every(skipped)) {
    const cause = calls.findLast(c => c.record.isError && !skipped(c))
    if (cause) latest[0] = cause
  }
  return {
    request: batch.request,
    assistantExcerpt: progressExcerpt(batch.assistant.content, 384),
    results: latest.map(({ record, argumentsJson, message }) => ({
      resultRevision: record.resultRevision,
      tool: record.tool,
      isError: record.isError,
      ...(record.errorCode !== undefined && { errorCode: record.errorCode }),
      argumentsExcerpt: textPage(argumentsJson, 0, 128).text,
      displayExcerpt: progressExcerpt(message.content, 384),
    })),
  }
}

function rangeMarker(
  first: EvidenceBatch,
  last: EvidenceBatch,
  prior?: EvidenceBatch,
  recent?: ReturnType<typeof recentProgress>,
): Message {
  return Object.freeze({
    role: 'assistant',
    content: JSON.stringify({
      projection: 'active-turn-evidence',
      reader: evidenceReaderName,
      fromBatch: first.number,
      throughBatch: last.number,
      calls: last.throughCalls - (prior?.throughCalls ?? 0),
      errors: last.throughErrors - (prior?.throughErrors ?? 0),
      firstRequest: first.request,
      throughRevision: last.throughRevision,
      ...(recent && { recentRecorded: recent }),
    }),
  })
}

function prepareProjection(snapshot: ActiveTurnSnapshot): PreparedActiveTurn | undefined {
  const { step, messages, batches, originalBytes, maxCoveredBatches } = snapshot
  if (!maxCoveredBatches) return
  const batchCount = batches.length
  const allCoverable = maxCoveredBatches === batchCount
  const recent = allCoverable ? recentProgress(batches.at(-1)!) : undefined
  const endsWithReceipt = batches.at(-1)!.toIndex === messages.length
  const detachedNeedsContinuation = messages.at(-1)?.role !== 'user'
  const continuationBytes = messageBytes(continuation)
  const outputSwaps = new Map<number, Message>()
  const outputSavings: number[] = []
  const exchangeSavings: number[] = []
  let outputSaved = 0
  let closedMarkerBytes = 0
  let markerBytes = 0
  let rangeStart = 0
  let eligible = false

  for (let i = 0; i < maxCoveredBatches; i++) {
    const batch = batches[i]!
    const isLast = batch.number === batchCount
    let batchSaved = 0
    let resultIndex = batch.fromIndex + 1
    for (const call of batch.calls.values()) {
      const output = shortenedOutput(call, isLast ? 1024 : 160)
      if (output) {
        outputSwaps.set(resultIndex, output.message)
        batchSaved += output.saved
      }
      resultIndex++
    }
    outputSaved += batchSaved
    outputSavings.push(isLast && !batchSaved ? 0 : outputSaved)

    if (i > 0 && batches[i - 1]!.toIndex !== batch.fromIndex) {
      closedMarkerBytes += markerBytes
      rangeStart = i
    }
    markerBytes = messageBytes(
      rangeMarker(batches[rangeStart]!, batch, batches[rangeStart - 1], isLast ? recent : undefined),
    )
    const exchangeSaved = batch.throughBytes - closedMarkerBytes - markerBytes
    exchangeSavings.push(exchangeSaved)
    eligible ||= outputSavings[i]! > 0 || exchangeSaved > (isLast && endsWithReceipt ? continuationBytes : 0)
  }
  if (!eligible) return

  function project(count: number, mode: ActiveTurnMode): ActiveTurnCandidate | undefined {
    if (!integer(count, 1) || count > maxCoveredBatches) return
    if (mode !== 'outputs' && mode !== 'exchanges' && mode !== 'detached') return
    if (mode === 'detached' && count !== batchCount) return
    const appendContinuation =
      mode === 'detached'
        ? detachedNeedsContinuation
        : mode === 'exchanges' && count === batchCount && endsWithReceipt
    const savedBytes =
      mode === 'outputs'
        ? outputSavings[count - 1]!
        : exchangeSavings[count - 1]! - (appendContinuation ? continuationBytes : 0)
    if (savedBytes <= 0) return
    const last = batches[count - 1]!
    let projected: Message[]
    if (mode === 'outputs') {
      projected = messages.map((message, i) => (i < last.toIndex ? (outputSwaps.get(i) ?? message) : message))
    } else {
      projected = []
      let nextMessage = 0
      for (let i = 0; i < count; i++) {
        const from = i
        const first = batches[from]!
        while (nextMessage < first.fromIndex) projected.push(messages[nextMessage++]!)
        while (i + 1 < count && batches[i]!.toIndex === batches[i + 1]!.fromIndex) i++
        const end = batches[i]!
        projected.push(
          rangeMarker(first, end, batches[from - 1], end.number === batchCount ? recent : undefined),
        )
        nextMessage = end.toIndex
      }
      while (nextMessage < messages.length) projected.push(messages[nextMessage++]!)
      if (appendContinuation) projected.push(continuation)
    }
    return Object.freeze({
      messages: Object.freeze(projected),
      step,
      mode,
      throughRevision: last.throughRevision,
      coveredBatches: count,
      coveredCalls: last.throughCalls,
      coveredErrors: last.throughErrors,
      originalBytes,
      projectedBytes: originalBytes - savedBytes,
      savedBytes,
    })
  }

  return Object.freeze({ step, batchCount, maxCoveredBatches, project })
}

/** One service per live input. The host supplies authoritative native messages and committed coordinates. */
export function openActiveTurnWindow(
  owner: ResultOwner,
  progress?: (input: ActiveTurnInput) => string | undefined,
): ActiveTurnWindow {
  let snapshot: ActiveTurnSnapshot | undefined
  let newestStep = owner.start
  const reader = openEvidenceReader(owner, () => snapshot)
  return Object.freeze({
    reader,
    prepare(input: ActiveTurnInput) {
      if (owner.signal.aborted || !owner.isActive()) {
        snapshot = undefined
        return
      }
      if (!integer(input?.step, owner.start)) {
        snapshot = undefined
        return
      }
      if (input.step < newestStep) return
      newestStep = input.step
      snapshot = undefined
      snapshot = captureActiveTurn(input, owner.start)
      if (!snapshot) return
      const plan = prepareProjection(snapshot)
      if (!plan || !progress || plan.batchCount !== plan.maxCoveredBatches) return plan
      const last = snapshot.batches.at(-1)!
      const trailing = snapshot.messages.length - last.toIndex + (snapshot.messages.at(-1)?.role === 'user' ? 0 : 1)
      const handoff = progress(input)
      if (!handoff || Buffer.byteLength(handoff) > 4096) return plan
      return Object.freeze({
        ...plan,
        withProgress() {
          const base = plan.project(plan.batchCount, 'detached')
          if (!base) return
          // Append only to the final evidence marker, never to an operator
          // message. The slim candidate remains available under tight limits.
          const messages = [...base.messages]
          const index = messages.length - trailing - 1
          const prior = messages[index]
          if (prior?.role !== 'assistant' || prior.toolCalls) return
          let marker
          try { marker = JSON.parse(prior.content) } catch { return }
          if (marker?.projection !== 'active-turn-evidence' || marker.throughRevision !== base.throughRevision) return
          const enriched = Object.freeze({ ...prior, content: JSON.stringify({ ...marker, progress: handoff }) })
          const extra = messageBytes(enriched) - messageBytes(prior)
          if (extra >= base.savedBytes) return
          messages[index] = enriched
          return Object.freeze({ ...base, messages: Object.freeze(messages),
            savedBytes: base.savedBytes - extra, projectedBytes: base.projectedBytes + extra })
        },
      })
    },
  })
}
