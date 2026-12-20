import path from 'node:path'
import { localFailure } from './resource.mjs'

// The service and supervisor open independent readers and writers. Share a
// wake-up only, never a snapshot, across instances of the same local journal.
// A different process (or a lost append acknowledgement) is covered by the
// slower recheck and the final read at the caller's original deadline.
const watchers = new Map()
const ledgerKey = (root, id) => path.join(path.resolve(root), id)
const RECHECK_MS = 2000

export function notifyTeammateCommit(root, id) {
  for (const wake of watchers.get(ledgerKey(root, id)) ?? []) wake()
}

export async function waitForTeammateState(root, reader, closing, timeoutMs, timing, observe) {
  const { signal, sleep, pollMs = RECHECK_MS, now = () => performance.now() } = timing
  if (
    (sleep !== undefined && typeof sleep !== 'function') ||
    (signal !== undefined && !(signal instanceof AbortSignal)) ||
    typeof now !== 'function' || !Number.isSafeInteger(pollMs) || pollMs < 1
  ) throw new TypeError('waitAgent timing ports are invalid.')

  function check() {
    if (signal?.aborted) throw localFailure('TEAMMATE_ABORTED', 'The teammate tool call was cancelled.')
    if (closing.aborted) throw localFailure('TEAMMATE_SERVICE_SHUTTING_DOWN', '子代理服務正在關閉。')
  }
  check()
  const deadline = now() + timeoutMs
  const key = ledgerKey(root, reader.ids.events)
  const group = watchers.get(key) ?? new Set()
  let dirty = false, resume, timer
  function wake() {
    dirty = true
    resume?.()
  }
  // Subscribe before reading. A commit racing with the read causes an
  // immediate second pass, even if no further event will ever arrive.
  group.add(wake)
  watchers.set(key, group)
  signal?.addEventListener('abort', wake, { once: true })
  closing.addEventListener('abort', wake, { once: true })
  try {
    for (;;) {
      check()
      dirty = false
      const { state } = await reader.read()
      check()
      const remaining = deadline - now()
      const result = observe(state, remaining <= 0)
      if (result !== undefined) return result
      if (dirty) continue
      const ms = Math.max(1, Math.min(pollMs, Math.ceil(remaining)))
      await new Promise((resolve, reject) => {
        resume = resolve
        if (sleep) Promise.resolve(sleep(ms)).then(resolve, reject)
        else timer = setTimeout(resolve, ms)
      })
      clearTimeout(timer)
      resume = undefined
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', wake)
    closing.removeEventListener('abort', wake)
    group.delete(wake)
    if (group.size === 0) watchers.delete(key)
  }
}
