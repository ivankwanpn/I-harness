import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { localFailure } from '@ih-neo/local-session'

const invalid = () => localFailure('INVALID_REFERENCE_PAGE', '無法讀取這一頁，請重新選擇對話。')

// Older journals had no origin field. Keep their applied text as untrusted
// reference material, excluding the host's reserved Team deliveries.
const hostMessage = (origin, id) => origin ? origin.kind === 'host' : /^(?:team-review|team-report|teammate):/.test(id)

// Read only user text and final replies. Never expand command output, the
// source's own attachments, hidden host notices, reasoning or private asides.
// Cursors describe an upper bound, so newer turns cannot shift older pages.
export function conversationPage(history, { cursor, limit = 8, signal } = {}, budget = 12000) {
  const hidden = new Set(
    history.inputs.filter(input => hostMessage(input.origin, input.inputId) ||
      input.status === 'queued' || input.status === 'cancelled').map(input => input.inputId),
  )
  // The admission may be on another page than the apply/cancel receipt.
  const applied = new Set((history.steering ?? [])
    .filter(s => s.status === 'applied' && !hostMessage(s.origin, s.steerId) && s.origin?.kind !== 'goal')
    .map(s => s.admitted))
  const messages = []
  const [first, last] = cursor ? cursor.split('.').map(Number) : [history.headRevision]
  if (cursor && (!Number.isSafeInteger(first) || first < 1 || first > history.headRevision)) throw invalid()
  let remaining = budget
  let nextCursor
  for (let revision = first; revision > 0; revision--) {
    signal?.throwIfAborted()
    const { fact } = history.entryAt(revision).record
    if (hidden.has(fact.inputId) || (fact.type === 'input/admitted' && fact.origin?.kind === 'goal') ||
        (fact.type === 'steer/admitted' && !applied.has(revision))) continue
    const value =
      fact.type === 'input/admitted' || fact.type === 'steer/admitted'
        ? fact.text
        : fact.type === 'turn/end'
          ? fact.answer
          : ''
    if (!value?.trim()) continue
    if (messages.length >= limit || remaining < 2) {
      nextCursor = String(revision)
      break
    }
    const end = revision === first && last !== undefined ? last : value.length
    if (
      !Number.isSafeInteger(end) ||
      end <= 0 ||
      end > value.length ||
      /[\uDC00-\uDFFF]/u.test(value[end] ?? '')
    )
      throw invalid()
    let start = Math.max(0, end - remaining)
    if (start && /[\uDC00-\uDFFF]/u.test(value[start])) start++
    const text = value.slice(start, end).replaceAll('\0', '�')
    messages.push({
      role: fact.type === 'turn/end' ? 'assistant' : 'user',
      text,
      revision,
      ...(start > 0 && { earlierText: true }),
      ...(end < value.length && { laterText: true }),
    })
    remaining -= text.length
    if (start > 0) {
      nextCursor = revision + '.' + start
      break
    }
  }
  return { messages: messages.reverse(), ...(nextCursor && { nextCursor }) }
}

export function readConversationPage(log, options) {
  return conversationPage(openTextEventHistory(log), options)
}
