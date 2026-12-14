import { addAbortListener } from 'node:events'
import { scheduler } from 'node:timers/promises'
import { types } from 'node:util'

export function boundedInteger(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(label + ' must be an integer between ' + min + ' and ' + max)
  }
  return value
}

export function validatePath(path) {
  if (
    typeof path !== 'string' ||
    !path.isWellFormed() ||
    /^[a-z]:/iu.test(path) ||
    /[\\\u0000-\u001f\u007f]/u.test(path) ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new TypeError('path must be a normalized relative path with forward slashes')
  }
}

export function validateVersion(version) {
  if (
    typeof version !== 'string' ||
    !version.length ||
    version.length > 1024 ||
    !version.isWellFormed() ||
    /[\u0000-\u001f\u007f]/u.test(version)
  ) {
    throw new TypeError('version must be a nonempty immutable source identifier')
  }
}

export function failure(code, message) {
  return Object.assign(new Error(message), { code })
}

export async function readBytes(input, maxBytes, signal) {
  let size = 0
  function count(bytes) {
    if (!types.isUint8Array(bytes)) throw new TypeError('source blocks must be Uint8Arrays')
    size += bytes.byteLength
    if (size > maxBytes) throw new RangeError('source exceeds maxFileBytes')
  }

  signal.throwIfAborted()
  if (types.isUint8Array(input)) {
    count(input)
    return Buffer.from(input)
  }
  if (typeof input?.[Symbol.asyncIterator] !== 'function') {
    throw new TypeError('bytes must be a Uint8Array or an async iterable of Uint8Arrays')
  }

  const iterator = input[Symbol.asyncIterator]()
  let finished = false
  let listener
  // Coalesce small stream blocks as they arrive and grow storage only as needed.
  let buffer = Buffer.alloc(0)
  let blocks = 0
  try {
    while (true) {
      signal.throwIfAborted()
      const next = Promise.resolve(iterator.next())
      const cancelled = new Promise((_, reject) => {
        listener = addAbortListener(signal, () => reject(signal.reason))
      })
      const item = await Promise.race([next, cancelled])
      listener[Symbol.dispose]()
      listener = undefined
      signal.throwIfAborted()
      if (item.done) {
        finished = true
        return buffer.subarray(0, size)
      }
      const offset = size
      const block = item.value
      count(block)
      if (size > buffer.length) {
        const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(size, 4096, buffer.length * 2)))
        buffer.copy(grown, 0, 0, offset)
        buffer = grown
      }
      buffer.set(block, offset)
      if (++blocks % 256 === 0) await scheduler.yield()
    }
  } finally {
    listener?.[Symbol.dispose]()
    if (!finished) {
      // A pending next() on an uncooperative producer must not delay cancellation.
      void Promise.resolve()
        .then(() => iterator.return?.())
        .catch(() => {})
    }
  }
}

export function unitVector(values, dimensions) {
  if (dimensions === undefined) throw new TypeError('enable vectors with vectorDimensions')
  if (
    (!Array.isArray(values) && !types.isFloat32Array(values) && !types.isFloat64Array(values)) ||
    values.length !== dimensions
  ) {
    throw new TypeError('vector must have exactly vectorDimensions components')
  }
  const vector = new Float64Array(dimensions)
  let scale = 0
  for (let i = 0; i < vector.length; i++) {
    const value = values[i]
    if (!Number.isFinite(value)) throw new TypeError('vector components must be finite numbers')
    vector[i] = value
    scale = Math.max(scale, Math.abs(value))
  }
  if (!scale) throw new TypeError('vector must have nonzero norm')
  let squares = 0
  for (let i = 0; i < vector.length; i++) {
    vector[i] /= scale
    squares += vector[i] * vector[i]
  }
  const norm = Math.sqrt(squares)
  for (let i = 0; i < vector.length; i++) vector[i] /= norm
  return vector
}

export function cosine(a, b) {
  let dot = 0
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i]
  return Math.max(-1, Math.min(1, dot))
}
