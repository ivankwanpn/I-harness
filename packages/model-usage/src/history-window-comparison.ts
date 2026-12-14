import { createHmac, randomBytes } from 'node:crypto'
import { modelInput, type Message, type ModelRequest } from '@ih-neo/contracts'
import { isValidContextRetry } from './context-retry.ts'
import {
  hashInputEnvelope,
  isInputCoordinateOutOfOrder,
  publicMessageJson,
  sameInputCoordinate,
  type InputCoordinate,
} from './input-comparison.ts'
import type { UsageReceipt } from './index.ts'

export interface HistoryWindowDispatch {
  /** The host-verified native session birth. Use a separate tracker per workspace. */
  readonly sessionBirth: string
  /** The effective route identity already computed by the host. */
  readonly routeKey?: string | null
  /** Optional provenance of a history source within the session, including its generation if relevant. */
  readonly historySource?: string
  /** Optional host privacy boundary for local full-input continuity evidence. */
  readonly privacyKey?: string
}

type Change = 'same' | 'changed' | 'unknown'
type Output = 'end' | 'tools' | 'unknown'
type Reason =
  | 'no-baseline'
  | 'source-changed'
  | 'out-of-order'
  | 'previous-unconfirmed'
  | 'history-unavailable'
  | 'empty-baseline'
  | 'invalid-dispatch'

type Evidence = Readonly<{
  source: Change
  route: Change
  summary: Change
  fit: Change
  epoch: Change
  instructions: Change
  preamble: Change
  tools: Change
  privacy: Change
  previousDispatch: 'confirmed' | 'pending' | 'unconfirmed' | 'unknown'
  previousOutput: Output
}>

type Counts = Readonly<{ messages: number; jsonBytes: number }>
type Suffix = Counts & Readonly<{ suffixMessages: number; suffixBytes: number }>
export type HistoryWindowComparison =
  | Readonly<{ kind: 'unknown'; reason: Reason; current?: Counts; evidence: Evidence }>
  | Readonly<{
      kind: 'compared'
      previous: Suffix
      current: Suffix
      commonMessages: number
      commonBytes: number
      relation: 'identical' | 'append' | 'shorter' | 'different'
      evidence: Evidence
      /** Whether known differences disqualify using this observation for full-input continuity. */
      localFullInputEligibility: 'blocked' | 'unknown'
    }>

export interface HistoryWindowTicket {
  readonly comparison: HistoryWindowComparison
  confirm(receipt: UsageReceipt): void
  abandon(): void
}

const dimensions = [
  'source',
  'route',
  'fit',
  'epoch',
  'instructions',
  'preamble',
  'tools',
  'privacy',
] as const
type Tags = Partial<Record<(typeof dimensions)[number], string>>
type SummaryEvidence = { readonly cut: string; readonly record?: string; message?: string }
type WindowChunk = {
  readonly lengths: Uint32Array
  readonly digests: Buffer
}
type Window = {
  readonly counts: Counts
  readonly chunks: readonly WindowChunk[]
  readonly opaqueOrMedia: boolean
}
type Slot = {
  readonly ticket: symbol
  readonly session: string
  readonly series: string
  readonly coordinate: InputCoordinate
  readonly tags: Tags
  /** Null denotes an observed absence. Undefined denotes missing or invalid summary evidence. */
  summary?: SummaryEvidence | null
  window?: Window
  phase: 'pending' | 'unconfirmed' | 'confirmed'
  output: Output
}

const digestBytes = 32
const messagesPerChunk = 1024
const maxUint32 = 0xffffffff
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const identifier = (v: unknown): v is string => typeof v === 'string' && !!v.trim()
const sha256 = (v: unknown): v is string =>
  typeof v === 'string' && v.length === 64 && /^[0-9a-f]{64}$/.test(v)

function denseMessage(messages: readonly Message[], index: number): Message {
  if (!Object.hasOwn(messages, index)) throw new TypeError('Sparse prepared message array')
  const message = messages[index]
  if (!message || typeof message !== 'object') throw new TypeError('Invalid prepared message')
  return message
}

const hasMedia = (message: Message) => message.role === 'user' && !!message.images?.length

function summaryChange(previous?: SummaryEvidence | null, current?: SummaryEvidence | null): Change {
  if (previous === undefined || current === undefined) return 'unknown'
  if (previous === null || current === null) return previous === current ? 'same' : 'changed'
  if (previous.cut !== current.cut) return 'changed'
  if (previous.message !== undefined && current.message !== undefined && previous.message !== current.message)
    return 'changed'
  if (previous.record !== undefined && current.record !== undefined)
    return previous.record === current.record ? 'same' : 'changed'
  if (previous.message !== undefined && current.message !== undefined) return 'same'
  return 'unknown'
}

function evidence(previous?: Slot, current?: Slot): Evidence {
  const sameSeries = previous !== undefined && previous.series === current?.series
  const change = (field: (typeof dimensions)[number]): Change => {
    if (!sameSeries && field !== 'source') return 'unknown'
    const old = previous?.tags[field],
      next = current?.tags[field]
    return old === undefined || next === undefined ? 'unknown' : old === next ? 'same' : 'changed'
  }
  return Object.freeze({
    source: change('source'),
    route: change('route'),
    summary: sameSeries ? summaryChange(previous.summary, current?.summary) : 'unknown',
    fit: change('fit'),
    epoch: change('epoch'),
    instructions: change('instructions'),
    preamble: change('preamble'),
    tools: change('tools'),
    privacy: change('privacy'),
    previousDispatch: sameSeries ? previous.phase : 'unknown',
    previousOutput: sameSeries ? previous.output : 'unknown',
  })
}

function compare(previous: Window, current: Window, context: Evidence): HistoryWindowComparison {
  let commonMessages = 0
  let commonBytes = 1 // Opening bracket of both arrays.
  const limit = Math.min(previous.counts.messages, current.counts.messages)
  for (; commonMessages < limit; commonMessages++) {
    const chunk = Math.floor(commonMessages / messagesPerChunk)
    const index = commonMessages % messagesPerChunk
    const old = previous.chunks[chunk]!,
      next = current.chunks[chunk]!
    const start = index * digestBytes,
      end = start + digestBytes
    if (old.digests.compare(next.digests, start, end, start, end) !== 0) break
    commonBytes += old.lengths[index]! + Number(commonMessages > 0)
  }
  const samePrevious = commonMessages === previous.counts.messages
  const sameCurrent = commonMessages === current.counts.messages
  if (samePrevious && sameCurrent) commonBytes++ // Closing bracket if the whole arrays match.
  const suffix = ({ counts }: Window): Suffix =>
    Object.freeze({
      ...counts,
      suffixMessages: counts.messages - commonMessages,
      suffixBytes: counts.jsonBytes - commonBytes,
    })
  const blocked =
    !samePrevious ||
    previous.opaqueOrMedia ||
    current.opaqueOrMedia ||
    (['source', 'route', 'summary', 'epoch', 'instructions', 'preamble', 'tools', 'privacy'] as const).some(
      (field) => context[field] === 'changed',
    )
  return Object.freeze({
    kind: 'compared',
    previous: suffix(previous),
    current: suffix(current),
    commonMessages,
    commonBytes,
    relation: samePrevious ? (sameCurrent ? 'identical' : 'append') : sameCurrent ? 'shorter' : 'different',
    evidence: context,
    localFullInputEligibility: blocked ? 'blocked' : 'unknown',
  })
}

/**
 * One ephemeral workspace observer. Call begin only for actual issue, including foreground
 * requests without a selected history window so an unseen dispatch cannot bridge the comparison.
 */
export function createHistoryWindowTracker() {
  const key = randomBytes(digestBytes)
  const tag = (value: unknown) => createHmac('sha256', key).update(JSON.stringify(value)).digest('hex')
  const optional = (value: unknown) => (identifier(value) ? tag(value) : undefined)
  let last: Slot | undefined

  function capture(request: ModelRequest, slot: Slot) {
    const { historyWindow: window, historyMessageOffset: offset = 0, historyMessageCount: end } = request
    if (window !== undefined && (!window || typeof window !== 'object')) return
    const summary = window?.summary
    if (summary === undefined) slot.summary = null
    else if (
      identifier(summary?.key) &&
      count(summary.turns) &&
      summary.turns > 0 &&
      identifier(summary.through?.sourceSessionId) &&
      identifier(summary.through.inputId) &&
      count(summary.through.end) &&
      summary.through.end > 0
    )
      slot.summary = {
        cut: tag([
          summary.turns,
          summary.through.sourceSessionId,
          summary.through.inputId,
          summary.through.end,
        ]),
        ...(sha256(summary.recordSha256) && { record: tag(summary.recordSha256) }),
      }
    if (
      window &&
      count(window.budgetBytes) &&
      window.budgetBytes >= 2 &&
      (window.configuredBytes === undefined || count(window.configuredBytes)) &&
      (window.budgetSource === undefined || ['default', 'explicit'].includes(window.budgetSource)) &&
      (window.reason === undefined ||
        ['history-budget', 'request-bytes', 'estimated-input'].includes(window.reason))
    )
      slot.tags.fit = tag([window.budgetBytes, window.configuredBytes, window.budgetSource, window.reason])
    const { activeContext, activeContextEpoch } = request
    if (
      (activeContext === undefined || count(activeContext?.epoch)) &&
      (activeContextEpoch === undefined || count(activeContextEpoch))
    )
      slot.tags.epoch = tag([activeContext?.epoch ?? 0, activeContextEpoch ?? 0])

    const input = modelInput(request)
    const totalMessages = input.messages.length
    if (
      !count(totalMessages) ||
      totalMessages > maxUint32 ||
      !count(offset) ||
      !count(end) ||
      offset > end ||
      end > totalMessages
    )
      return
    const length = end - offset
    const { instructions, tools } = hashInputEnvelope(input, tag)
    const preamble = createHmac('sha256', key).update('history-preamble:v1\0[')
    let opaqueOrMedia = !!request.continuation
    for (let i = 0; i < offset; i++) {
      const message = denseMessage(input.messages, i)
      if (i > 0) preamble.update(',')
      preamble.update(publicMessageJson(message))
      opaqueOrMedia ||= hasMedia(message)
    }
    Object.assign(slot.tags, { instructions, tools, preamble: preamble.update(']').digest('hex') })
    const chunks: WindowChunk[] = []
    let jsonBytes = 2
    for (let i = 0; i < length; i++) {
      const message = denseMessage(input.messages, offset + i)
      const serialized = publicMessageJson(message)
      const bytes = Buffer.byteLength(serialized)
      jsonBytes += bytes + Number(i > 0)
      if (bytes > maxUint32 || !count(jsonBytes)) return
      const index = i % messagesPerChunk
      if (index === 0) {
        // Allocate only after validating this chunk's first message.
        const size = Math.min(messagesPerChunk, length - i)
        chunks.push({ lengths: new Uint32Array(size), digests: Buffer.alloc(size * digestBytes) })
      }
      const chunk = chunks.at(-1)!
      chunk.lengths[index] = bytes
      createHmac('sha256', key)
        .update(serialized)
        .digest()
        .copy(chunk.digests, index * digestBytes)
      opaqueOrMedia ||= hasMedia(message)
    }
    for (let i = end; i < totalMessages; i++) {
      const message = denseMessage(input.messages, i)
      opaqueOrMedia ||= hasMedia(message)
    }
    // The window's byte count binds the selected summary to its leading assistant message.
    const first = length > 0 ? input.messages[offset] : undefined
    if (
      slot.summary &&
      summary?.messageBytes !== undefined &&
      summary.messageBytes === chunks[0]?.lengths[0] &&
      first?.role === 'assistant' &&
      first.toolCalls === undefined
    )
      slot.summary.message = tag(['summary-text', first.content])
    slot.window = {
      counts: Object.freeze({ messages: length, jsonBytes }),
      chunks,
      opaqueOrMedia,
    }
  }

  function ticket(nonce: symbol, comparison: HistoryWindowComparison): HistoryWindowTicket {
    return Object.freeze({
      comparison,
      confirm(receipt: UsageReceipt) {
        const slot = last
        if (!slot || slot.ticket !== nonce || slot.phase !== 'pending') return
        slot.phase = 'unconfirmed'
        if (
          receipt?.version === 1 &&
          receipt.purpose === 'turn' &&
          identifier(receipt.sessionId) &&
          identifier(receipt.inputId) &&
          tag(receipt.sessionId) === slot.session &&
          sameInputCoordinate(
            {
              inputId: tag(receipt.inputId),
              start: receipt.start,
              step: receipt.step,
              contextRetry: receipt.contextRetry,
            },
            slot.coordinate,
          ) &&
          Array.isArray(receipt.attempts) &&
          receipt.attempts.length === 1 &&
          (receipt.outcome === 'end' || receipt.outcome === 'tools')
        ) {
          slot.phase = 'confirmed'
          slot.output = receipt.outcome
        } else slot.window = undefined
      },
      abandon() {
        if (!last || last.ticket !== nonce || last.phase !== 'pending') return
        last.phase = 'unconfirmed'
        last.window = undefined
      },
    })
  }

  return {
    begin(request: ModelRequest, dispatch: HistoryWindowDispatch): HistoryWindowTicket | undefined {
      if (request.purpose !== undefined) return undefined
      const previous = last
      last = undefined
      const nonce = Symbol()
      const { inputId, sessionId, start, step = start, contextRetry } = request
      const { sessionBirth, routeKey, historySource, privacyKey } = dispatch
      const unknown = (reason: Reason, slot?: Slot) =>
        ticket(
          nonce,
          Object.freeze({
            kind: 'unknown',
            reason,
            ...(slot?.window && { current: slot.window.counts }),
            evidence: evidence(previous, slot),
          }),
        )
      if (
        !identifier(sessionBirth) ||
        !identifier(sessionId) ||
        !identifier(inputId) ||
        !count(start) ||
        start < 1 ||
        !count(step) ||
        step < start ||
        !isValidContextRetry(contextRetry, 'turn')
      )
        return request.historyWindow === undefined && request.historyMessageCount === undefined
          ? undefined
          : unknown('invalid-dispatch')
      const slot: Slot = {
        ticket: nonce,
        session: tag(sessionId),
        series: tag([sessionId, sessionBirth]),
        coordinate: { inputId: tag(inputId), start, step, contextRetry },
        tags: {
          source: tag([sessionId, sessionBirth, optional(historySource)]),
          route: optional(routeKey),
          privacy: optional(privacyKey),
        },
        phase: 'pending',
        output: 'unknown',
      }
      last = slot
      if (request.historyWindow === undefined && request.historyMessageCount === undefined) return undefined
      try {
        capture(request, slot)
      } catch {
        return unknown('history-unavailable', slot)
      }
      if (!slot.window) return unknown('history-unavailable', slot)
      if (!previous) return unknown('no-baseline', slot)
      // A birth change breaks the lineage even when the public session ID is reused.
      if (previous.series !== slot.series) return unknown('source-changed', slot)
      if (isInputCoordinateOutOfOrder(previous.coordinate, slot.coordinate, 'turn')) {
        slot.window = undefined
        return unknown('out-of-order', slot)
      }
      if (previous.phase !== 'confirmed') return unknown('previous-unconfirmed', slot)
      if (!previous.window) return unknown('history-unavailable', slot)
      if (previous.window.counts.messages === 0) return unknown('empty-baseline', slot)
      return ticket(nonce, compare(previous.window, slot.window, evidence(previous, slot)))
    },
    clear() {
      last = undefined
    },
  }
}
