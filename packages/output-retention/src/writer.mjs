import { createHash } from 'node:crypto'
import { addAbortListener } from 'node:events'

export function beginWriter(files, spillBytes, writers, signal) {
  signal?.throwIfAborted()
  const draft = files.draft()
  const digest = createHash('sha256')
  let bytes = 0
  let prefix, pending, cleanup
  let high = ''
  let finished = false

  function release() {
    listener?.[Symbol.dispose]()
    writers.delete(abort)
    prefix = undefined
  }

  function abort() {
    if (finished) return Promise.resolve()
    // Wait for the actual I/O, even if the producer has stopped awaiting its write.
    return (cleanup ??= Promise.resolve(pending)
      .catch(() => {})
      .then(draft.discard)
      .finally(release))
  }

  function check() {
    signal?.throwIfAborted()
    if (cleanup) throw new DOMException('Output cancelled', 'AbortError')
    if (finished) throw new Error('Output already finished')
  }

  async function run(operation, final = false) {
    if (pending) throw new Error('Await the previous output write first')
    if (cleanup) await cleanup
    check()
    try {
      pending = operation()
      const result = await pending
      check()
      if (final) {
        finished = true
        release()
      }
      return result
    } catch (error) {
      await abort()
      signal?.throwIfAborted()
      throw error
    } finally {
      pending = undefined
    }
  }

  function encode(value) {
    if (typeof value === 'string') {
      const text = high + value
      const last = text.charCodeAt(text.length - 1)
      high = last >= 0xd800 && last <= 0xdbff ? text.slice(-1) : ''
      const complete = high ? text.slice(0, -1) : text
      if (complete.isWellFormed()) return Buffer.from(complete)
    } else if (value instanceof Uint8Array && !high) {
      // Snapshot before the first await. The digest and file must see identical bytes.
      return Buffer.from(value)
    }
    throw new TypeError('Expected UTF-8 text or a byte array')
  }

  async function flush() {
    if (prefix) {
      await draft.write(prefix.subarray(0, bytes))
      prefix = undefined
      check()
    }
  }

  async function append(value) {
    const chunk = encode(value)
    if (!chunk.length) return
    const total = bytes + chunk.length
    if (!Number.isSafeInteger(total)) throw new RangeError('Output too large')
    if (total <= spillBytes) {
      prefix ??= Buffer.allocUnsafe(spillBytes)
      chunk.copy(prefix, bytes)
    } else {
      await flush()
      check()
      await draft.write(chunk)
    }
    digest.update(chunk)
    bytes = total
  }

  async function publish() {
    if (high) throw new TypeError('Incomplete UTF-16 surrogate pair')
    await flush()
    check()
    const ref = await draft.publish(bytes)
    return Object.freeze({ ref, bytes, sha256: digest.digest('hex') })
  }

  const listener =
    signal &&
    addAbortListener(signal, () => {
      // Event callbacks cannot return a rejection. abort() also joins this cleanup.
      abort().catch(() => {})
    })
  writers.add(abort)
  return {
    write: (chunk) => run(() => append(chunk)),
    finish: () => run(publish, true),
    abort,
  }
}
