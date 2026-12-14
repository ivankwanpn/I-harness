import { setImmediate } from 'node:timers/promises'
import { writeArchive } from './archive.mjs'
import { gitBlobHash, pathParts, validOid } from './paths.mjs'

export { importTestDependencies } from './dependencies.mjs'

const batchSize = 128

export async function exportTestSource({ source, directory, signal, maxBytes }) {
  signal ??= new AbortController().signal
  signal.throwIfAborted()
  if (typeof source.revision !== 'string' || !source.revision) throw Error('Source revision is required')
  if (source.skippedNames || source.unsupported.size) {
    throw Error('The source revision contains unsupported entries or paths')
  }
  const files = new Set(source.files)
  const paths = [...files].sort()
  for (const name of paths) {
    const parents = pathParts(name)
    parents.pop()
    while (parents.length) {
      if (files.has(parents.join('/'))) throw Error('Conflicting source path: ' + name)
      parents.pop()
    }
  }

  return writeArchive(
    directory,
    signal,
    async (tar) => {
      for (let start = 0; start < paths.length; start += batchSize) {
        const batch = paths.slice(start, start + batchSize)
        let index = 0
        let current
        const sink = {
          done: () => signal.aborted || index === batch.length,
          begin(name, oid, size) {
            signal.throwIfAborted()
            if (
              current ||
              index >= batch.length ||
              name !== batch[index] ||
              !validOid(oid) ||
              !Number.isSafeInteger(size) ||
              size < 0
            ) {
              throw Error('Unexpected Git blob header: ' + name)
            }
            oid = oid.toLowerCase()
            const metadata = source.metadata?.(name)
            if (
              source.metadata &&
              (!validOid(metadata?.oid) ||
                metadata.oid.toLowerCase() !== oid ||
                metadata.size !== size ||
                (metadata.mode !== '100644' && metadata.mode !== '100755'))
            ) {
              throw Error('Git blob metadata mismatch: ' + name)
            }
            current = { oid, size, hash: gitBlobHash(oid, size) }
            tar.begin(name, { size, mode: metadata?.mode === '100755' ? 0o755 : 0o644 })
          },
          data(chunk) {
            if (!current) throw Error('Unexpected Git blob data')
            tar.data(chunk)
            current.hash.update(chunk)
          },
          end() {
            signal.throwIfAborted()
            if (!current) throw Error('Unexpected Git blob end')
            if (current.hash.digest('hex') !== current.oid)
              throw Error('Git blob OID mismatch: ' + batch[index])
            tar.end(current.size)
            current = undefined
            index++
          },
        }
        await source.visit(batch.slice(), sink, signal)
        signal.throwIfAborted()
        if (!sink.done()) throw Error('Incomplete Git blob batch')
        // Let pending abort notifications run even for an in-memory source.
        await setImmediate(undefined, { signal })
      }
    },
    maxBytes,
  )
}
