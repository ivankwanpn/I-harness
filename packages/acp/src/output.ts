import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { extname, join } from 'node:path'
import type { Writable } from 'node:stream'
import type { Send } from './protocol.ts'

const MAX_QUEUED_BYTES = 8 * 1024 * 1024
type Callback = (error?: Error | null) => void

// A pending kernel write on fd 1 can keep Node alive even after aborting a
// promise or a worker thread. Give a blocked pipe a separately releasable owner.
function pipe(fail: (error: unknown) => void) {
  const writer = join(import.meta.dirname, 'stdio-writer' + extname(import.meta.filename))
  const child = spawn(process.execPath, [writer], {
    stdio: ['ignore', 1, 'ignore', 'ipc'],
    serialization: 'advanced',
    windowsHide: true,
    env: {},
  })
  const exited = Promise.withResolvers<void>()
  let stopping = false
  let acknowledge: Callback | undefined
  child.on('message', () => {
    const done = acknowledge
    acknowledge = undefined
    done?.()
  })
  child.on('error', (error) => {
    if (child.pid === undefined) exited.resolve()
    if (!stopping) fail(error)
  })
  // Explicit IPC disconnect on Windows can produce exit without close.
  child.once('exit', () => {
    exited.resolve()
    if (!stopping) fail(new Error('ACP stdout writer closed unexpectedly'))
  })
  return {
    write(line: string, done: Callback) {
      acknowledge = done
      child.send(line, (error) => {
        if (error && !stopping) fail(error)
      })
    },
    close() {
      if (!stopping) {
        stopping = true
        if (acknowledge) child.kill()
        else if (child.connected) child.disconnect()
        acknowledge = undefined
      }
      return exited.promise
    },
  }
}

interface Frame {
  line: string
  bytes: number
  finish: () => void
}

export function createOutput(output: Writable, fail: (error: unknown) => void) {
  const sink =
    output === process.stdout && process.stdout.fd === 1 && !process.stdout.isTTY
      ? pipe(fail)
      : {
          write: (line: string, done: Callback) => output.write(line, 'utf8', done),
          close: () => Promise.resolve(),
        }
  const queue: Frame[] = []
  let bytes = 0
  let closed = false

  function flush() {
    const current = queue[0]
    if (!current) return
    try {
      sink.write(current.line, (error) => {
        if (closed) return
        if (error) return fail(error)
        bytes -= current.bytes
        queue.shift()
        current.finish()
        flush()
      })
    } catch (error) {
      fail(error)
    }
  }

  const send: Send = (message, signal) => {
    if (closed || signal?.aborted) return Promise.resolve()
    const line = JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'
    const length = Buffer.byteLength(line)
    if (bytes + length > MAX_QUEUED_BYTES) {
      fail(new Error('ACP output queue limit exceeded'))
      return Promise.resolve()
    }
    const sent = Promise.withResolvers<void>()
    // Cancellation releases the producer immediately. Keep accepted frames
    // in order so a resumed reader sees valid JSON before the terminal reply.
    const abort = signal && addAbortListener(signal, () => sent.resolve())
    bytes += length
    queue.push({
      line,
      bytes: length,
      finish() {
        abort?.[Symbol.dispose]()
        sent.resolve()
      },
    })
    if (queue.length === 1) flush()
    return sent.promise
  }

  function close() {
    closed = true
    for (const frame of queue) frame.finish()
    queue.length = 0
    return sink.close()
  }
  return { send, close }
}
