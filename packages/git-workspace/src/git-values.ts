import type { ToolOutput } from '@ih-neo/contracts'
import path from 'node:path'

export const MAX_FILE = 2 * 1024 * 1024
export const oid = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
export class Refusal extends Error {
  readonly code: string
  readonly publicMessage: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
    this.publicMessage = message
  }
}
const refuse = (code: string, message: string): never => {
  throw new Refusal(code, message)
}
export const invalid = () =>
  refuse('INVALID_GIT_ARGUMENTS', 'Supply the named arguments and a workspace-relative Git path.')
export const stale = () =>
  refuse('STALE_PROPOSAL', 'The proposal changed. Read its current revision and retry with fresh input.')

export function gitPath(raw: unknown, directory = false): string {
  if (directory && (raw === undefined || raw === '.')) return ''
  if (
    typeof raw !== 'string' ||
    !raw ||
    Buffer.from(raw).toString('utf8') !== raw ||
    path.win32.isAbsolute(raw) ||
    path.posix.isAbsolute(raw) ||
    /[\\:\x00-\x1f\x7f]/.test(raw)
  )
    return invalid()
  const parts = raw.split('/')
  if (
    parts.some(
      (p) =>
        !p ||
        p === '.' ||
        p === '..' ||
        /^\.git$/i.test(p) ||
        /[. ]$/.test(p) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(p),
    )
  )
    return invalid()
  return raw
}
export interface TreeEntry {
  mode: string
  type: string
  id: string
  name: string
}
export function treeEntries(data: Buffer): TreeEntry[] {
  let contents: string
  try {
    contents = new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    throw new Refusal(
      'GIT_NAME_ENCODING',
      'The directory contains a filename that cannot be represented as UTF-8.',
    )
  }
  if (!contents) return []
  if (!contents.endsWith('\0')) throw Error('Incomplete Git tree listing')
  return contents
    .slice(0, -1)
    .split('\0')
    .map((entry) => {
      const at = entry.indexOf('\t'),
        [mode, type, id] = entry.slice(0, at).split(' ')
      if (at < 0 || !mode || !type || !oid(id)) throw Error('Invalid Git tree entry')
      return { mode, type, id, name: entry.slice(at + 1) }
    })
}
export const regular = (e: TreeEntry) => e.type === 'blob' && ['100644', '100755'].includes(e.mode)

export function keys(args: Readonly<Record<string, unknown>>, names: string[]) {
  if (Object.keys(args).some((k) => !names.includes(k))) invalid()
}
export function textBytes(value: unknown, empty = true): Buffer {
  if (typeof value !== 'string' || (!empty && !value) || value.includes('\0')) return invalid()
  const b = Buffer.from(value)
  if (b.toString('utf8') !== value) return invalid()
  if (b.length > MAX_FILE)
    throw new Refusal('FILE_TOO_LARGE', 'Proposal edits support UTF-8 files up to 2 MiB.')
  return b
}
export const result = (value: object): ToolOutput => ({ content: JSON.stringify(value) })
export type Args = Readonly<Record<string, unknown>>
