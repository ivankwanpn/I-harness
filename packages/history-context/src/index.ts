import { Buffer } from 'node:buffer'
import { scheduler } from 'node:timers/promises'
import type { CompletedTurn, HistoryRetention, HistorySelector, Message } from '@ih-neo/contracts'
import { historyByteBudget, historyWindowBudget } from './history-budget.ts'
import { recallTools } from './recall.ts'
import { planStablePrefix, type CompletedTurnPrice } from './stable-prefix.ts'
export { DEFAULT_HISTORY_BYTES, historyByteBudget, historyWindowBudget } from './history-budget.ts'
export { openToolResultPages, isPageableToolOutput } from './result-pages.ts'
export { createCompletedOutputViews } from './completed-output-views.ts'
export type { CompletedOutputLookup, CompletedOutputSource } from './completed-output-views.ts'
export { openActiveTurnWindow } from './active-turn.ts'
export type {
  ActiveTurnCandidate,
  ActiveTurnMode,
  ActiveTurnWindow,
  PreparedActiveTurn,
} from './active-turn.ts'
export type {
  ActiveTurnEntry,
  ActiveTurnEvidenceRecord,
  ActiveTurnInput,
  ActiveTurnOriginalResult,
} from './active-turn-records.ts'
export type {
  ActiveTurnEvidenceField,
  ActiveTurnEvidenceList,
  ActiveTurnEvidenceText,
} from './active-turn-reader.ts'
export { readRecordedTurnEvidence } from './recorded-turn-evidence.ts'
export { createRecordedOutputIndex, recordedOutputCursorScope } from './recorded-output.ts'
export type {
  RecordedOutputHit,
  RecordedOutputIndex,
  RecordedOutputPage,
  RecordedOutputQuery,
} from './recorded-output.ts'
export { recordedOutputRef } from './recorded-output-records.ts'
export type {
  RecordedOutputMetadata,
  RecordedOutputRecord,
  RecordedOutputScope,
} from './recorded-output-records.ts'
export type {
  RecordedTurnEvidenceEntry,
  RecordedTurnEvidenceEntryAt,
  RecordedTurnEvidencePage,
  RecordedTurnEvidenceQuery,
  RecordedTurnEvidenceRecord,
  RecordedTurnEvidenceResult,
  RecordedTurnEvidenceScope,
} from './recorded-turn-evidence.ts'
export { recallTools } from './recall.ts'
export { planHistoryCheckpoint } from './checkpoint.ts'
export type {
  HistoryCheckpointAnchor,
  HistoryCheckpointInput,
  HistoryCheckpointResult,
  HistoryCheckpointSession,
  HistoryCheckpointSize,
  HistoryCheckpointUnit,
} from './checkpoint.ts'
export { decodeRecordedSource, recordedExcerpt } from './recorded-source.ts'
export type {
  RecordedExcerpt,
  RecordedExcerptSelector,
  RecordedReadItem,
  RecordedReferenceCoverage,
  RecordedReferenceItem,
  RecordedReferenceQuery,
  RecordedSearchItem,
  RecordedSearchNote,
  RecordedSource,
  RecordedSourceInput,
} from './recorded-source.ts'

const segmenter = new Intl.Segmenter('und', { granularity: 'word' })

function lookupWords(text: string): string[] {
  const excerpt = (text.length > 4096 ? text.slice(0, 2048) + ' ' + text.slice(-2048) : text)
    .normalize('NFKC')
    .toLowerCase()
  const words = new Set<string>()
  for (const match of excerpt.matchAll(/[a-z0-9_]+(?:[./:-][a-z0-9_]+)+/g)) words.add(match[0])
  for (const part of segmenter.segment(excerpt))
    if (part.isWordLike && part.segment.length >= 2) words.add(part.segment)
  return [...words]
    .filter((w) => w.length <= 160)
    .sort((a, b) => b.length - a.length)
    .slice(0, 16)
}

function dialogueMessage(turn: CompletedTurn, index: number): Message | undefined {
  const message = turn.messages[index]!
  if (message.role === 'user') {
    return message.images ? Object.freeze({ ...message, imageDelivery: 'reference' as const }) : message
  }
  if (index === turn.messages.length - 1) return message
}

/** Keep whole exchanges or the human messages, including applied steering, and the final answer. */
export function boundedHistory(bytes?: number, options: { stablePrefix?: boolean } = {}): HistorySelector {
  historyByteBudget(bytes) // Reject an invalid configuration when constructing the selector.
  const prices = new WeakMap<CompletedTurn, CompletedTurnPrice>()
  const topics = new WeakMap<CompletedTurn, string>()
  function price(turn: CompletedTurn): CompletedTurnPrice {
    const existing = prices.get(turn)
    if (existing) return existing
    let full = 0,
      dialogue = 0
    for (let i = 0; i < turn.messages.length; i++) {
      const cost = 1 + Buffer.byteLength(JSON.stringify(turn.messages[i]))
      full += cost
      const msg = turn.messages[i]!
      if (msg.role === 'user' && msg.imageDelivery !== 'reference')
        for (const image of msg.images ?? []) full += 4 * Math.ceil(image.bytes / 3)
      const kept = dialogueMessage(turn, i)
      if (kept) dialogue += kept === msg ? cost : 1 + Buffer.byteLength(JSON.stringify(kept))
    }
    const value = { full, dialogue }
    prices.set(turn, value)
    return value
  }
  function topic(turn: CompletedTurn): string {
    const prior = topics.get(turn)
    if (prior !== undefined) return prior
    const excerpt = (s: string) => (s.length > 4096 ? s.slice(0, 2048) + ' ' + s.slice(-2048) : s)
    const text = turn.messages
      .filter((m, i) => m.role === 'user' || i === turn.messages.length - 1)
      .map((m) => excerpt(m.content))
      .join('\n')
      .normalize('NFKC')
      .toLowerCase()
    topics.set(turn, text)
    return text
  }
  const choose: HistorySelector = async (turns, current) => {
    if (!turns.length) return
    const limits = historyWindowBudget(bytes, current)
    const budget = limits.budgetBytes
    const weight: CompletedTurnPrice[] = []
    let total = 1
    for (let i = 0; i < turns.length; i++) {
      if (i && i % 256 === 0) {
        await scheduler.yield()
        current.signal.throwIfAborted()
      }
      const measured = price(turns[i]!)
      weight.push(measured)
      total += measured.full
    }
    if (total <= budget) return
    let remaining = budget - 1
    const selected = new Map<number, 'full' | 'dialogue'>()
    function take(index: number, allowance: number) {
      if (selected.has(index)) return 0
      const cost = weight[index]!,
        room = Math.min(remaining, allowance)
      const mode = cost.full <= room ? 'full' : cost.dialogue <= room ? 'dialogue' : undefined
      if (!mode) return 0
      const used = cost[mode]
      selected.set(index, mode)
      remaining -= used
      return used
    }
    // A follow-up can refer to the immediately preceding exchange without naming it.
    // Sub-budgets guide the other selections only after this dialogue has been priced against the whole window.
    const last = turns.length - 1,
      latest = turns[last]!,
      latestCost = weight[last]!
    const recentShare = Math.floor((budget - 1) * 0.62)
    let latestUsed = take(last, recentShare)
    if (!latestUsed && Math.min(latestCost.full, latestCost.dialogue) <= remaining) {
      const mode = latestCost.full <= latestCost.dialogue ? 'full' : 'dialogue'
      latestUsed = latestCost[mode]
      selected.set(last, mode)
      remaining -= latestUsed
    }
    // Extra tool schemas can narrow a request without making its original task and latest handoff too large together.
    if (!take(0, Math.floor(budget / 3))) take(0, weight[0]!.dialogue)
    let recent = recentShare - latestUsed
    for (let i = last - 1; i >= 0 && recent > 0; i--) {
      if (selected.has(i)) continue
      const spent = take(i, recent)
      if (!spent) break
      recent -= spent
    }
    const words = lookupWords(current.text)
    if (words.length && remaining > 0) {
      const frequency = words.map(() => 0),
        candidates: { i: number; matches: number[] }[] = []
      for (let i = 0; i < turns.length; i++) {
        if (i && i % 256 === 0) {
          await scheduler.yield()
          current.signal.throwIfAborted()
        }
        if (selected.has(i)) continue
        const text = topic(turns[i]!),
          matches: number[] = []
        for (let k = 0; k < words.length; k++)
          if (text.includes(words[k]!)) {
            frequency[k] = (frequency[k] ?? 0) + 1
            matches.push(k)
          }
        if (matches.length) candidates.push({ i, matches })
      }
      const ranked = candidates
        .map(({ i, matches }) => ({
          i,
          score: matches.reduce((sum, k) => {
            const count = frequency[k]!
            return count > Math.max(1, turns.length / 2) ? sum : sum + Math.log1p(turns.length / count)
          }, 0),
        }))
        .filter((c) => c.score > 0)
        .sort((a, b) => b.score - a.score || b.i - a.i)
      let topical = 0
      for (const candidate of ranked) {
        if (take(candidate.i, remaining) && ++topical === 6) break
      }
    }
    for (let i = turns.length - 1; i >= 0 && remaining > 0; i--) take(i, remaining)
    const upgrade = latestCost.full - latestCost.dialogue
    if (selected.get(last) === 'dialogue' && upgrade >= 0 && upgrade <= remaining) {
      selected.set(last, 'full')
      remaining -= upgrade
    }
    const messages: Message[] = []
    let dialogueOnlyTurns = 0
    for (const index of [...selected.keys()].sort((a, b) => a - b)) {
      const all = turns[index]!.messages
      if (selected.get(index) === 'dialogue') {
        for (let i = 0; i < all.length; i++) {
          const kept = dialogueMessage(turns[index]!, i)
          if (kept) messages.push(kept)
        }
        dialogueOnlyTurns++
      } else for (const message of all) messages.push(message)
    }
    const displaced = turns.find((_, index) => selected.get(index) !== 'full')
    const window = Object.freeze({
      ...(displaced && {
        displaced: Object.freeze({
          sourceSessionId: displaced.sourceSessionId ?? current.sessionId,
          inputId: displaced.inputId,
          end: displaced.end,
        }),
      }),
      completedTurns: turns.length,
      includedTurns: selected.size,
      dialogueOnlyTurns,
      fullBytes: total,
      selectedBytes: messages.length ? budget - remaining : 2,
      ...limits,
      previousTurn: Object.freeze({
        admitted: latest.admitted,
        lastUser: latest.revisions[latest.messages.findLastIndex((m) => m.role === 'user')]!,
        end: latest.end,
        retained: selected.get(last) ?? ('archived' as const),
      }),
      reason: current.fitReason ?? 'history-budget',
      firstTurnEnd: turns[0]!.end,
      throughRevision: turns.at(-1)!.end,
    })
    return { messages: Object.freeze(messages), window, tools: recallTools(turns, current) }
  }
  if (!options.stablePrefix) return choose
  return async (turns, current) => {
    if (!turns.length) return
    const limits = historyWindowBudget(bytes, current)
    const budget = limits.budgetBytes
    const weight: CompletedTurnPrice[] = []
    let total = 1
    for (const [index, turn] of turns.entries()) {
      if ((index & 255) === 0) {
        await scheduler.yield()
        current.signal.throwIfAborted()
      }
      const measured = price(turn)
      weight.push(measured)
      total += measured.full
    }
    if (total <= budget) return
    const { lead, tail, checkpoint, leadingBytes, recentBytes } = await planStablePrefix(
      weight,
      budget - 1,
      current.signal,
    )
    const kept = [...lead, ...tail]
    const messages: Message[] = []
    let firstDisplaced = 0
    let dialogueOnlyTurns = 0
    for (const { index, mode } of kept) {
      if (firstDisplaced === index && mode === 'full') firstDisplaced++
      const turn = turns[index]!
      if (mode === 'dialogue') dialogueOnlyTurns++
      for (const [i, message] of turn.messages.entries()) {
        const selected = mode === 'full' ? message : dialogueMessage(turn, i)
        if (selected) messages.push(selected)
      }
    }
    const displaced = turns[firstDisplaced]
    const latest = turns.at(-1)!
    const last = kept.at(-1)
    const selectedBytes = messages.length ? 1 + leadingBytes + recentBytes : 2
    const retention: HistoryRetention = Object.freeze({
      version: 1,
      strategy: lead.length && tail.length ? 'prefix-and-recent' : 'compact',
      leadingTurns: lead.length,
      recentTurns: tail.length,
      leadingBytes,
      recentBytes,
      headroomBytes: budget - selectedBytes,
    })
    const window = Object.freeze({
      completedTurns: turns.length,
      ...(displaced && {
        displaced: Object.freeze({
          sourceSessionId: displaced.sourceSessionId ?? current.sessionId,
          inputId: displaced.inputId,
          end: displaced.end,
        }),
      }),
      includedTurns: kept.length,
      dialogueOnlyTurns,
      fullBytes: total,
      selectedBytes,
      ...limits,
      previousTurn: Object.freeze({
        admitted: latest.admitted,
        lastUser: latest.revisions[latest.messages.findLastIndex((m) => m.role === 'user')]!,
        end: latest.end,
        retained: last?.index === turns.length - 1 ? last.mode : ('archived' as const),
      }),
      reason: current.fitReason ?? 'history-budget',
      firstTurnEnd: turns[0]!.end,
      throughRevision: latest.end,
      checkpoint: turns[checkpoint]!.end,
      retention,
    })
    return { messages: Object.freeze(messages), window, tools: recallTools(turns, current) }
  }
}
