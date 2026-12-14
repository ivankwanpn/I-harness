import { createHash } from 'node:crypto'

export type SizedBlob = { id: string; size: number }
export type BlobSink = {
  done(): boolean
  begin(path: string, version: string, size: number): void
  data(chunk: Buffer): void
  end(): void
}

type Command = (
  args: string[],
  options: { input: string; signal: AbortSignal; consume: (bytes: Buffer) => void },
) => Promise<Buffer>
/** Decode Git's header/body/LF framing incrementally and verify every delivered blob before publishing it. */
export async function readBlobBatch(
  command: Command,
  batch: ReadonlyArray<SizedBlob & { name: string }>,
  signal: AbortSignal,
  sink: BlobSink,
) {
  const input = batch.map((item) => item.id).join('\n') + '\n'
  let i = 0,
    remaining = -1,
    header = '',
    report = false,
    hasher: ReturnType<typeof createHash> | undefined
  await command(['cat-file', '--batch'], {
    input,
    signal,
    consume(bytes) {
      let pos = 0
      while (pos < bytes.length) {
        if (i >= batch.length) throw Error('Unexpected data after Git blob batch')
        const item = batch[i]!
        if (remaining < 0) {
          const lf = bytes.indexOf(10, pos)
          header += bytes.toString('ascii', pos, lf < 0 ? bytes.length : lf)
          if (header.length > 100) throw Error('Invalid Git batch header')
          if (lf < 0) break
          if (header !== item.id + ' blob ' + item.size) throw Error('Git batch header mismatch')
          report = !sink.done()
          if (report) {
            sink.begin(item.name, item.id, item.size)
            hasher = createHash(item.id.length === 64 ? 'sha256' : 'sha1').update('blob ' + item.size + '\0')
          }
          remaining = item.size
          header = ''
          pos = lf + 1
        } else if (remaining) {
          const length = Math.min(remaining, bytes.length - pos)
          if (report) {
            const chunk = bytes.subarray(pos, pos + length)
            hasher!.update(chunk)
            sink.data(chunk)
          }
          remaining -= length
          pos += length
        } else {
          if (bytes[pos++] !== 10) throw Error('Invalid Git batch delimiter')
          if (report) {
            if (hasher!.digest('hex') !== item.id) throw Error('Git blob did not match its object identity')
            sink.end()
          }
          i++
          remaining = -1
        }
      }
    },
  })
  if (i !== batch.length || remaining !== -1 || header) throw Error('Incomplete Git blob batch')
}
