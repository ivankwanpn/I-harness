import { Buffer } from 'node:buffer'
import type { Readable, Writable } from 'node:stream'
import { createOutput } from './output.ts'
import type { Send } from './protocol.ts'

const MAX_LINE_BYTES = 1024 * 1024
const EOF_DRAIN_MS = 500

// Frame bytes before decoding so a split UTF-8 sequence stays intact. Discard
// an oversized line through its delimiter without buffering the rest of it.
function reader(accept: (value: unknown) => void, malformed: () => void) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let parts: Buffer[] = []
  let size = 0
  return (chunk: Buffer | string) => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    let start = 0
    while (start < bytes.length) {
      const end = bytes.indexOf(10, start)
      const part = bytes.subarray(start, end === -1 ? bytes.length : end)
      size += part.length
      if (size <= MAX_LINE_BYTES) parts.push(part)
      if (end === -1) return
      const line = size <= MAX_LINE_BYTES ? Buffer.concat(parts, size) : undefined
      parts = []
      size = 0
      start = end + 1
      if (!line) {
        malformed()
        continue
      }
      let value: unknown
      try {
        value = JSON.parse(decoder.decode(line))
      } catch {
        malformed()
        continue
      }
      accept(value)
    }
  }
}

export function serve(
  input: Readable,
  output: Writable,
  dispatch: (value: unknown, send: Send) => Promise<void>,
  abort: () => void,
  release: () => Promise<void>,
) {
  const done = Promise.withResolvers<void>()
  const requests = new Set<Promise<void>>()
  let stopping = false
  let drainTimer: NodeJS.Timeout | undefined
  let failure: unknown
  const { send, close } = createOutput(output, fail)

  function disconnect() {
    void close()
    stop()
  }

  function fail(error: unknown) {
    failure ??= error
    disconnect()
  }

  function track(work: Promise<void>) {
    requests.add(work)
    void work.catch(fail).finally(() => requests.delete(work))
  }

  // Never await a prompt in the read loop. Its cancel can be in the same chunk.
  const onData = reader(
    (value) => {
      if (!stopping) track(dispatch(value, send))
    },
    () => track(send({ id: null, error: { code: -32700, message: 'Parse error' } })),
  )

  async function shutdown() {
    try {
      await Promise.allSettled(requests)
      await release()
      if (failure !== undefined) throw failure
    } finally {
      clearTimeout(drainTimer)
      await close()
      input.off('error', fail)
      output.off('error', fail).off('close', outputClosed).off('finish', outputClosed)
    }
  }

  function stop() {
    if (stopping) return
    stopping = true
    input.off('data', onData).off('end', stop).off('close', stop)
    input.pause()
    abort()
    // A one-line input may reach EOF before its reply is queued. Give a
    // responsive peer time to drain, but do not wait forever for a reader.
    drainTimer = setTimeout(close, EOF_DRAIN_MS)
    // Include a request whose own callback initiated shutdown.
    void Promise.resolve().then(shutdown).then(done.resolve, done.reject)
  }

  function outputClosed() {
    fail(new Error('ACP output closed'))
  }

  input.on('error', fail).on('end', stop).on('close', stop)
  output.on('error', fail).on('close', outputClosed).on('finish', outputClosed)
  if (!output.writable) outputClosed()
  else if (!input.readable) stop()
  else input.on('data', onData).resume()

  return {
    done: done.promise,
    dispose() {
      disconnect()
      return done.promise
    },
  }
}
