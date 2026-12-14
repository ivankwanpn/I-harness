import { Worker } from 'node:worker_threads'
import { localFailure } from './resource.mjs'

/** One worker per open workspace. It serializes index updates and releases its readers on cancellation. */
export function relatedIndex(identity) {
  let active,
    closed = false,
    next = 0
  const pending = new Map()
  function launch() {
    if (active) return active
    const worker = new Worker(new URL('./related-worker.mjs', import.meta.url), {
      workerData: identity,
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 384 },
    })
    const exited = Promise.withResolvers(),
      entry = { worker, exited: exited.promise }
    let failure
    worker.on('message', (message) => {
      const task = pending.get(message.id)
      if (!task || task.worker !== worker) return
      pending.delete(message.id)
      task.signal.removeEventListener('abort', task.abort)
      if (task.signal.aborted) task.reject(task.signal.reason)
      else if (message.error) task.reject(localFailure(message.error.code, message.error.message))
      else task.resolve(message.result)
    })
    worker.on('error', (e) => {
      failure = e
    })
    worker.once('exit', () => {
      if (active === entry) active = undefined
      for (const [id, t] of pending)
        if (t.worker === worker) {
          pending.delete(id)
          t.signal.removeEventListener('abort', t.abort)
          t.reject(
            t.signal.aborted
              ? t.signal.reason
              : localFailure(
                  'RELATED_INDEX_UNAVAILABLE',
                  failure?.code === 'ERR_WORKER_OUT_OF_MEMORY'
                    ? '索引超出此程序的記憶體。可選較小的目錄重查。'
                    : '檢索程序已退出，這次結果無法核對。',
                ),
          )
        }
      exited.resolve()
    })
    active = entry
    return entry
  }
  function query(source, args, signal) {
    signal.throwIfAborted()
    if (closed) throw localFailure('RELATED_INDEX_CLOSED', '這個工作區已關閉。')
    const { worker } = launch(),
      id = ++next,
      flag = new Int32Array(new SharedArrayBuffer(4)),
      ticket = Promise.withResolvers()
    const abort = () => {
      Atomics.store(flag, 0, 1)
      worker.postMessage({ type: 'cancel', id })
    }
    pending.set(id, { ...ticket, worker, abort, signal })
    signal.addEventListener('abort', abort, { once: true })
    try {
      worker.postMessage({ type: 'query', id, source, query: args, flag })
      if (signal.aborted) abort()
    } catch (e) {
      pending.delete(id)
      signal.removeEventListener('abort', abort)
      ticket.reject(e)
    }
    return ticket.promise
  }
  async function close() {
    closed = true
    const entry = active
    if (!entry) return
    for (const t of pending.values()) if (t.worker === entry.worker) t.abort()
    entry.worker.postMessage({ type: 'close' })
    await entry.exited
  }
  return { query, close }
}
