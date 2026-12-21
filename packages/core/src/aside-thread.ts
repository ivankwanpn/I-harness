import type { AsideState } from './ports.ts'

// Keep the journal's existing opaque asideId field. Each follow-up owns a
// unique id, so retries of a question remain idempotent after a restart.
const token = /^[A-Za-z0-9_-]{1,96}$/
const followUp = /^btw:([A-Za-z0-9_-]{1,96}):([A-Za-z0-9_-]{1,96})$/

export function asideThreadId(id: string): string {
  return followUp.exec(id)?.[1] ?? id
}

export function asideReplyId(root: string, request: string): string {
  if (!token.test(root) || !token.test(request)) throw new TypeError('Invalid side question id')
  return 'btw:' + root + ':' + request
}

// Only committed answers from the addressed thread may be exposed to its
// next question. Never replay failures, unselected asides or queued inputs.
export function asideContext(items: readonly AsideState[], root: string) {
  const completed = items.filter((item) =>
    asideThreadId(item.asideId) === root && item.status === 'completed',
  )
  const clip = (value: string) => value.length <= 2048 ? value : value.slice(0, 2047).toWellFormed() + '…'
  return completed.slice(-6).map((item) => ({
    question: clip(item.text),
    answer: clip(item.answer ?? ''),
  }))
}
