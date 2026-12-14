import { openFiles } from './files.mjs'
import { beginWriter } from './writer.mjs'

function integer(value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError('Invalid output byte range')
  }
}

function checkId(value) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    !value.isWellFormed() ||
    value === '.' ||
    value === '..' ||
    /[/\\\x00-\x1f\x7f]/.test(value)
  ) {
    throw new TypeError('Expected an opaque workspace or session identifier')
  }
}

// Decode at most four bytes around a cut. If decoding the next continuation
// separately changes the result, keep that sequence on one page. This also
// preserves the decoder's grouping of malformed UTF-8 into replacement chars.
function boundary(data, cut) {
  let start = cut
  while (start > 0 && start < data.length && cut - start < 3 && (data[start] & 0xc0) === 0x80) start--
  if (start === cut) return cut
  const joined = data.toString('utf8', start, cut + 1)
  const split = data.toString('utf8', start, cut) + data.toString('utf8', cut, cut + 1)
  return joined === split ? cut : start
}

async function page(files, ref, { offset = 0, limitBytes = 16384, signal } = {}) {
  integer(offset, 0, Number.MAX_SAFE_INTEGER)
  integer(limitBytes, 4, 65536)
  signal?.throwIfAborted()
  const base = Math.max(0, offset - 3)
  const result = await files
    .access(ref, async (handle, totalBytes) => {
      if (offset > totalBytes) return
      const data = Buffer.allocUnsafe(Math.min(totalBytes - base, offset - base + limitBytes + 1))
      for (let used = 0; used < data.length; ) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(data, used, data.length - used, base + used)
        if (!bytesRead) throw new Error('Incomplete output')
        used += bytesRead
      }
      return { data, totalBytes }
    })
    .finally(() => signal?.throwIfAborted())
  const start = offset - base
  if (!result || boundary(result.data, start) !== start) throw new RangeError('Invalid output offset')
  const { data, totalBytes } = result
  const end = boundary(data, Math.min(start + limitBytes, data.length))
  return {
    text: data.toString('utf8', start, end),
    offset,
    bytes: end - start,
    totalBytes,
    ...(base + end < totalBytes && { nextOffset: base + end }),
  }
}

export async function openOutputStore({ root, workspaceId, sessionId, spillBytes = 32768 }) {
  checkId(workspaceId)
  checkId(sessionId)
  integer(spillBytes, 0, 1024 * 1024)
  const files = await openFiles(root, workspaceId, sessionId)
  const writers = new Set()
  const active = new Set()
  let closing

  function checkOpen() {
    if (closing) throw new Error('Output store closed')
  }

  function begin({ signal } = {}) {
    checkOpen()
    return beginWriter(files, spillBytes, writers, signal)
  }

  async function track(operation) {
    checkOpen()
    const task = operation()
    active.add(task)
    try {
      return await task
    } finally {
      active.delete(task)
    }
  }

  async function drain() {
    const results = await Promise.allSettled([...writers].map((abort) => abort()))
    await Promise.allSettled(active)
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) throw failure.reason
  }

  return {
    begin,
    async save(data, options) {
      const writer = begin(options)
      await writer.write(data)
      return writer.finish()
    },
    read: (ref, options) => track(() => page(files, ref, options)),
    remove: (ref) => track(() => files.access(ref)),
    close: () => (closing ??= drain()),
  }
}
