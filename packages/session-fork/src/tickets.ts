import { randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { readForkOperation, type ForkOperation } from './index.ts'

export interface ForkTicket {
  readonly operation: ForkOperation
  readonly proof: string
}
export interface TicketCodec {
  encode(value: string): Buffer
  decode(bytes: Buffer): string
}
const plaintext: TicketCodec = { encode: (v) => Buffer.from(v, 'utf8'), decode: (b) => b.toString('utf8') }
const malformed = () => Object.assign(Error('Invalid private fork ticket.'), { code: 'FORK_TICKET_INVALID' })
function valid(t: unknown): ForkTicket {
  if (
    t === null ||
    typeof t !== 'object' ||
    !('operation' in t) ||
    !('proof' in t) ||
    typeof t.proof !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(t.proof) ||
    Buffer.from(t.proof, 'base64url').toString('base64url') !== t.proof
  )
    throw malformed()
  return { operation: readForkOperation(t.operation), proof: t.proof }
}
export async function readForkTicket(
  file: string,
  codec: TicketCodec = plaintext,
): Promise<ForkTicket | undefined> {
  let bytes: Buffer
  try {
    bytes = await readFile(file)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
    throw e
  }
  try {
    return valid(JSON.parse(codec.decode(bytes)))
  } catch {
    throw malformed()
  }
}
/** Publish complete caller data without replacing a different request or exposing the proof in output. */
export async function saveForkTicket(
  file: string,
  ticket: ForkTicket,
  codec: TicketCodec = plaintext,
): Promise<ForkTicket> {
  const checked = valid(ticket),
    directory = path.dirname(path.resolve(file))
  const envelope = codec.encode(JSON.stringify(checked))
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temp = path.join(directory, '.ih-branch-' + randomUUID()),
    fd = await open(temp, 'wx', 0o600)
  try {
    try {
      await fd.writeFile(envelope)
      await fd.sync()
    } finally {
      await fd.close()
    }
    try {
      await link(temp, file)
      if (process.platform !== 'win32') {
        const dir = await open(directory, 'r')
        try {
          await dir.sync()
        } finally {
          await dir.close()
        }
      }
      return checked
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      const previous = await readForkTicket(file, codec)
      if (
        !previous ||
        previous.operation.sourceSessionId !== checked.operation.sourceSessionId ||
        previous.operation.sourceAnchor !== checked.operation.sourceAnchor ||
        previous.operation.boundary !== checked.operation.boundary ||
        previous.operation.sourceInputId !== checked.operation.sourceInputId
      )
        throw Object.assign(Error('The ticket belongs to a different fork request.'), {
          code: 'FORK_TICKET_CONFLICT',
        })
      return previous
    }
  } finally {
    await unlink(temp)
  }
}
