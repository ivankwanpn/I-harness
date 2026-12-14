import { randomUUID } from 'node:crypto'
import { localFailure } from '@ih-neo/local-session'

const stale = () => localFailure('DELIVERY_PREVIEW_REQUIRED', '請重新檢閱這次要寫入工作區的內容。')
/** The active window owns one private preparation. Reading another file reuses that exact preview. */
export function deliveryReview(service, report, forSource) {
  let owner
  const retiring = new Set()
  function retire(entry) {
    if (!entry) return
    if (entry.closing) return entry.closing
    if (owner === entry) owner = undefined
    entry.controller.abort()
    entry.viewSignal.removeEventListener('abort', entry.abort)
    const close = (async () => {
      await Promise.allSettled([...entry.pending])
      const plan = await entry.ready?.catch(() => undefined)
      if (plan) await plan.close()
    })()
    entry.closing = close
    retiring.add(close)
    void close.then(
      () => retiring.delete(close),
      (error) => {
        retiring.delete(close)
        report(entry.sessionId, error)
      },
    )
    return close
  }
  function track(entry, work) {
    entry.pending.add(work)
    void work.then(
      () => entry.pending.delete(work),
      () => entry.pending.delete(work),
    )
    return work
  }
  return {
    async request(kind, id, p, viewSignal) {
      if (typeof p.dialog !== 'string' || !p.dialog || p.dialog.length > 128) throw stale()
      const prior = owner
      if (kind === 'delivery/close') {
        if (prior?.dialog === p.dialog && prior.sessionId === id && prior.sourceId === p.sourceId)
          await retire(prior)
        return
      }
      if (kind === 'delivery/preview') {
        if (prior?.applying) throw localFailure('DELIVERY_IN_PROGRESS', '工作區套用正在結算。')
        if (typeof p.version !== 'string') throw stale()
        const previous = retire(prior),
          controller = new AbortController()
        const selection = { version: p.version, ...(p.all === true ? { all: true } : { paths: p.paths }) }
        const entry = {
          dialog: p.dialog,
          sessionId: id,
          sourceId: p.sourceId,
          controller,
          viewSignal,
          selection,
          pending: new Set(),
          token: randomUUID(),
        }
        entry.abort = () => {
          void retire(entry)
        }
        owner = entry
        viewSignal.addEventListener('abort', entry.abort, { once: true })
        entry.ready = (async () => {
          await previous
          controller.signal.throwIfAborted()
          viewSignal.throwIfAborted()
          entry.service = entry.sourceId === undefined ? service : await forSource(id, entry.sourceId)
          controller.signal.throwIfAborted()
          return entry.service.prepare(id, selection, controller.signal)
        })()
        try {
          const plan = await entry.ready
          if (owner !== entry) throw stale()
          return { ...plan.summary, token: entry.token }
        } catch (error) {
          void retire(entry)
          throw error
        }
      }
      if (
        !prior ||
        prior.dialog !== p.dialog ||
        prior.sessionId !== id ||
        prior.sourceId !== p.sourceId ||
        prior.token !== p.token
      )
        throw stale()
      const plan = await prior.ready
      if (owner !== prior || p.confirm !== plan.summary.id) throw stale()
      if (kind === 'delivery/detail') return track(prior, plan.diff(p.path, prior.controller.signal))
      if (kind !== 'delivery/confirm' || !plan.summary.canApply) throw stale()
      if (prior.result) return prior.result
      if (!prior.applying) {
        prior.applying = track(
          prior,
          prior.service.confirm(
            id,
            { ...prior.selection, confirm: p.confirm },
            prior.controller.signal,
            plan,
          ),
        )
        void prior.applying.then(
          (result) => {
            prior.result = result
            prior.applying = undefined
          },
          () => {
            prior.applying = undefined
            prior.token = undefined
          },
        )
      }
      return prior.applying
    },
    async close() {
      retire(owner)
      await Promise.all([...retiring])
    },
  }
}
