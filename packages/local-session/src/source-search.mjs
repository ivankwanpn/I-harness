import { Worker } from 'node:worker_threads'

/** The owning host waits for the worker and its file/Git handles to drain on Stop. */
export function runSourceSearch(source, args, signal, onProgress) {
  signal.throwIfAborted()
  const cancelled = new Int32Array(new SharedArrayBuffer(4))
  const worker = new Worker(new URL('./source-search-worker.mjs', import.meta.url), {
    workerData: { source: { ...source, progress: Boolean(onProgress) }, args, cancelled },
    execArgv: [],
  })
  return new Promise((resolve, reject) => {
    let reply, failure
    const abort = () => {
      Atomics.store(cancelled, 0, 1)
      worker.postMessage('cancel')
    }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    worker.on('message', (value) => {
      if (value.progress) {
        if (!signal.aborted) onProgress?.(value.progress)
      } else reply = value
    })
    worker.on('error', (error) => {
      failure = error
    })
    worker.once('exit', (code) => {
      signal.removeEventListener('abort', abort)
      if (signal.aborted) reject(signal.reason)
      else if (failure || code || !reply)
        reject(failure ?? Error('Content search worker exited before returning a page.'))
      else if (reply.error)
        reject(
          Object.assign(new Error(reply.error.message), {
            code: reply.error.code,
            publicMessage: reply.error.message,
          }),
        )
      else resolve(reply.page)
    })
  })
}
