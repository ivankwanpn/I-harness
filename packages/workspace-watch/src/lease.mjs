import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'

export function createLease(baseline, historyLimit, release, signal) {
  const prefix = randomUUID() + ':'
  const cursor = (revision) => prefix + revision
  const history = []
  let latest = baseline
  let lostThrough = baseline
  let terminal
  let closed = false
  let waiter
  const abort = signal && addAbortListener(signal, close)

  function find(after) {
    if (closed) return null
    const suffix = typeof after === 'string' && after.startsWith(prefix) ? after.slice(prefix.length) : ''
    const position = /^\d{1,80}$/u.test(suffix) ? BigInt(suffix) : -1n
    if (position < lostThrough || position > latest) {
      return (
        terminal ??
        Object.freeze({
          type: 'rescan-required',
          reason: 'history-gap',
          terminal: false,
          revision: latest,
          cursor: cursor(latest),
        })
      )
    }
    return history.find(({ revision }) => revision > position) ?? (terminal ? null : undefined)
  }

  function wake() {
    if (!waiter) return
    const { after, resolve } = waiter
    const result = find(after)
    if (result === undefined) return
    waiter = undefined
    resolve(result)
  }

  function close() {
    if (closed) return
    closed = true
    history.length = 0
    abort?.[Symbol.dispose]()
    release()
    wake()
  }

  return {
    publish(revision, payload) {
      if (closed || terminal) return
      latest = revision
      const entry = Object.freeze({ ...payload, revision, cursor: cursor(revision) })
      if (entry.terminal) {
        terminal = entry
        // Once validation is lost, a stale change hint must not precede the terminal result.
        history.length = 0
        lostThrough = latest
        abort?.[Symbol.dispose]()
        release()
      } else {
        history.push(entry)
        if (history.length > historyLimit) lostThrough = history.shift().revision
      }
      wake()
    },
    lease: Object.freeze({
      cursor: cursor(baseline),
      async next(after) {
        if (waiter) throw new Error('Only one pending next() is supported per lease')
        const result = find(after)
        return result === undefined
          ? new Promise((resolve) => {
              waiter = { after, resolve }
            })
          : result
      },
      close,
    }),
  }
}
