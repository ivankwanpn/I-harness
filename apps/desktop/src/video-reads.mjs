import { randomUUID } from 'node:crypto'
import { localFailure } from '@ih-neo/local-session'

// Only typed responses for this window, turn and still-outstanding read are accepted.
export function videoReads(emit, subscriptions, signal) {
  const pending = new Map()
  const failed = () => localFailure('VIDEO_READ_CLOSED', '影片讀取已結束。')
  return {
    bind(sessionId, inputId) {
      return {
        subscriptions,
        read(call, active) {
          active.throwIfAborted()
          signal.throwIfAborted()
          const token = randomUUID()
          return new Promise((resolve, reject) => {
            const cancel = AbortSignal.any([active, signal, AbortSignal.timeout(90000)])
            const clear = () => {
              pending.delete(token)
              cancel.removeEventListener('abort', stop)
            }
            const stop = () => {
              clear()
              reject(active.aborted ? active.reason : failed())
              emit({ type: 'video/release', sessionId, inputId, token })
            }
            pending.set(token, {
              sessionId,
              inputId,
              complete(data) {
                clear()
                resolve(data)
              },
            })
            cancel.addEventListener('abort', stop, { once: true })
            try {
              emit({ type: 'video/read', sessionId, inputId, token, call })
            } catch {
              stop()
            }
          })
        },
      }
    },
    accept({ token, sessionId, inputId, data }) {
      const slot = pending.get(token)
      if (!slot || slot.sessionId !== sessionId || slot.inputId !== inputId) throw failed()
      slot.complete(data ?? null)
      return true
    },
  }
}
