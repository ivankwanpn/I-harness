import { isDeepStrictEqual } from 'node:util'
import {
  applyCompaction,
  compactionSummaryMessage,
  firstKeptAfter,
  prepareHistorySummary,
  suffixTurnsFrom,
} from '@ih-neo/compaction'
import { boundedHistory, historyWindowBudget, recallTools } from '@ih-neo/history-context'

const size = (values) =>
  Buffer.byteLength(JSON.stringify(values)) +
  values.reduce(
    (n, m) =>
      n +
      (m.imageDelivery === 'reference'
        ? 0
        : (m.images ?? []).reduce((a, i) => a + 4 * Math.ceil(i.bytes / 3), 0)),
    0,
  )

// A task starts without a session-wide summary. As with ordinary history, allow
// expansion within the task. Core treats an undefined plan as the entire log,
// so even an intact (or empty) suffix needs an explicit projection here.
export function scopedTaskHistory(bytes, project) {
  const select = project(boundedHistory(bytes, { stablePrefix: true }))
  return async (turns, current) => {
    const plan = await select(turns, current)
    if (plan) return plan
    const messages = turns.flatMap(turn => turn.messages)
    const fullBytes = size(messages)
    return {
      messages, tools: [],
      window: {
        ...historyWindowBudget(bytes, current), fullyRetained: true,
        completedTurns: turns.length, includedTurns: turns.length, dialogueOnlyTurns: 0,
        fullBytes, selectedBytes: fullBytes, reason: 'history-budget',
        firstTurnEnd: turns[0]?.end ?? 0, throughRevision: turns.at(-1)?.end ?? 0,
      },
    }
  }
}

const totalMessages = (turns) => turns.reduce((count, turn) => count + turn.messages.length, 0)

function coveredPrefixBytes(turns, messageCount) {
  let remaining = messageCount,
    total = 1
  for (const turn of turns) {
    if (remaining <= 0) break
    const take = Math.min(remaining, turn.messages.length)
    total += size(take === turn.messages.length ? turn.messages : turn.messages.slice(0, take)) - 1
    remaining -= take
  }
  return total
}

/** The selected cache record can replace only its original completed prefix. Preserve recall across the cut. */
export function historyWithSummary(bytes, vault, sessionId, birth, verified) {
  const base = boundedHistory(bytes, { stablePrefix: true })
  let planned
  return async (turns, current) => {
    if (!turns.length) return base(turns, current)
    if (planned?.input !== current.inputId || planned?.start !== current.start) {
      let record, prefixCost, selectionVersion
      try {
        const selection = await vault.selected()
        current.signal.throwIfAborted()
        if (selection.summary) {
          if (Number.isSafeInteger(selection.version) && selection.version >= 0)
            selectionVersion = selection.version
          const saved = selection.summary
          const anchor = verified?.anchor(saved.source.through)
          const prior = verified?.previous()
          if (
            anchor &&
            prior?.anchor === anchor &&
            prior.birth === birth &&
            isDeepStrictEqual(saved, prior.record)
          ) {
            record = prior.record
            prefixCost = prior.prefixCost
          } else {
            const prepared = prepareHistorySummary({
              sessionId,
              sessionBirth: birth,
              completed: turns,
              through: saved.source.through,
              recipeId: saved.recipeId,
              maxSummaryBytes: saved.maxSummaryBytes,
            })
            record = prepared.restore(saved)
            if (record) {
              prefixCost = coveredPrefixBytes(turns, record.source.messageCount)
              if (anchor) verified.remember({ birth, anchor, record, prefixCost })
            }
          }
        }
      } catch {
        current.signal.throwIfAborted()
      }
      planned = { input: current.inputId, start: current.start, record, prefixCost, selectionVersion }
    }
    const r = planned.record
    if (!r) return base(turns, current)
    if (
      !Number.isSafeInteger(r.source.messageCount) ||
      r.source.messageCount < 0 ||
      r.source.messageCount > totalMessages(turns)
    )
      return base(turns, current)
    const limits = historyWindowBudget(bytes, current)
    const budget = limits.budgetBytes
    const message = compactionSummaryMessage(r.text)
    const used = size([message])
    function deferred(plan, reason) {
      if (!plan) return plan
      return {
        ...plan,
        window: {
          ...plan.window,
          deferredSummary: {
            key: r.key,
            reason,
            ...(planned.selectionVersion !== undefined && { selectionVersion: planned.selectionVersion }),
          },
        },
      }
    }
    // A selected compaction checkpoint replaces its covered prefix with one summary message
    // and keeps every later completed turn verbatim. It must still shrink the request: the
    // framed summary and retained suffix may not cost at least as much as the full history.
    // The implicit byte candidate is only a fallback cap for saving checkpoints; the model
    // window and the compaction threshold decide when to compact again. Request-size and
    // fit reductions still use the bounded selector below.
    if (bytes === undefined && current.maxHistoryBytes === undefined && current.fitReason === undefined) {
      const applied = applyCompaction(
        turns,
        { summary: r.text, through: r.source.through },
        sessionId,
      )
      if (!applied) return deferred(await base(turns, current), 'over-budget')
      const kept = applied.messages.slice(1)
      const fullBytes = turns.reduce((n, t) => n + size(t.messages) - 1, 1)
      const selectedBytes = size(applied.messages)
      if (selectedBytes >= fullBytes)
        return deferred(await base(turns, current), 'no-saving')
      const last = turns.at(-1)
      return {
        messages: applied.messages,
        tools: recallTools(turns, current),
        window: {
          completedTurns: turns.length,
          includedTurns: applied.keptTurns,
          dialogueOnlyTurns: 0,
          fullBytes,
          selectedBytes,
          ...limits,
          firstTurnEnd: turns[0].end,
          throughRevision: last.end,
          reason: current.fitReason ?? 'history-budget',
          previousTurn: {
            admitted: last.admitted,
            lastUser: last.revisions[last.messages.findLastIndex((m) => m.role === 'user')],
            end: last.end,
            retained: applied.keptTurns ? 'full' : 'archived',
          },
          summary: {
            key: r.key,
            turns: applied.coveredTurns,
            messages: applied.coveredMessages,
            through: r.source.through,
            messageBytes: used - 2,
            suffixBudgetBytes: size(kept),
            recordSha256: r.recordSha256,
            ...(planned.selectionVersion !== undefined && { selectionVersion: planned.selectionVersion }),
          },
        },
      }
    }

    if (used + 2 > budget) return deferred(await base(turns, current), 'over-budget')
    const firstKept = firstKeptAfter(turns, r.source.through, sessionId)
    const suffix = firstKept ? suffixTurnsFrom(turns, firstKept) : []
    const suffixBudgetBytes = budget - used + 1
    const chosen = suffix.length
      ? await base(suffix, { ...current, maxHistoryBytes: suffixBudgetBytes })
      : undefined
    // A summary covers its own cut. Never let it displace the complete dialogue of a newer
    // handoff if that handoff fits the request without the summary. No selection is changed on disk.
    if (suffix.length && chosen?.window.previousTurn?.retained === 'archived') {
      const alternative = await base(turns, current)
      if (!alternative || ['full', 'dialogue'].includes(alternative.window.previousTurn?.retained))
        return deferred(alternative, 'latest-handoff')
    }
    const rest = chosen?.messages ?? suffix.flatMap((t) => t.messages)
    const messages = [message, ...rest],
      selectedBytes = size(messages)
    const fullBytes = suffix.reduce((n, t) => n + size(t.messages) - 1, planned.prefixCost)
    if (selectedBytes > budget || selectedBytes >= fullBytes)
      return deferred(await base(turns, current), selectedBytes > budget ? 'over-budget' : 'no-saving')
    const last = turns.at(-1)
    return {
      messages,
      tools: recallTools(turns, current),
      window: {
        completedTurns: turns.length,
        includedTurns: chosen?.window.includedTurns ?? suffix.length,
        dialogueOnlyTurns: chosen?.window.dialogueOnlyTurns ?? 0,
        fullBytes,
        selectedBytes,
        ...limits,
        firstTurnEnd: turns[0].end,
        throughRevision: last.end,
        reason: current.fitReason ?? 'history-budget',
        previousTurn: chosen?.window.previousTurn ?? {
          admitted: last.admitted,
          lastUser: last.revisions[last.messages.findLastIndex((m) => m.role === 'user')],
          end: last.end,
          retained: suffix.length ? 'full' : 'archived',
        },
        ...(chosen?.window.displaced && { displaced: chosen.window.displaced }),
        ...(chosen?.window.checkpoint !== undefined && { checkpoint: chosen.window.checkpoint }),
        ...(chosen?.window.retention && { retention: chosen.window.retention }),
        summary: {
          key: r.key,
          turns: r.source.turnCount,
          messages: r.source.messageCount,
          through: r.source.through,
          messageBytes: used - 2,
          suffixBudgetBytes,
          recordSha256: r.recordSha256,
          ...(planned.selectionVersion !== undefined && { selectionVersion: planned.selectionVersion }),
        },
      },
    }
  }
}
