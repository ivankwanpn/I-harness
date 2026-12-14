import { createHash } from 'node:crypto'

export const instructionNames = Object.freeze(['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md'])
export const defaultInstructionBytes = 32 * 1024
export const instructionSourceBytes = (budget: number) => Math.max(1024 * 1024, budget)
export function instructionBytes(value: number = defaultInstructionBytes): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw Object.assign(new RangeError('Expected a nonnegative instruction byte budget.'), {
      code: 'INVALID_INSTRUCTION_BUDGET',
    })
  return value
}
export interface InstructionPage {
  readonly path: string
  readonly offset: number
  readonly version: string
  readonly totalBytes: number
  readonly content: string
  readonly nextOffset?: number
}
export interface InstructionSource {
  readonly kind: 'workspace' | 'proposal'
  readonly revision?: string
  /** An exact-path batch lookup in an immutable source can avoid probing each absent file. */
  existing?(paths: readonly string[], signal: AbortSignal): Promise<ReadonlySet<string>>
  read(
    path: string,
    offset: number,
    maxBytes: number,
    version: string | undefined,
    signal: AbortSignal,
  ): Promise<InstructionPage | undefined>
}
export interface Guide {
  readonly scope: string
  readonly path: string
  readonly status: 'loaded' | 'partial' | 'omitted' | 'unavailable'
  readonly text?: string
  readonly textSha256?: string
  readonly bytes: number
  readonly totalBytes?: number
  readonly version?: string
  readonly code?: string
}
export interface GuideChain {
  readonly kind: InstructionSource['kind']
  readonly revision?: string
  readonly directories: readonly string[]
  readonly files: readonly Guide[]
}
export interface GuideTarget {
  readonly path: string
  readonly directory?: boolean
}
const byteOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))
const depth = (s: string) => (s ? s.split('/').length : 0)
const issue = (e: unknown) => {
  const code = e && typeof e === 'object' && 'code' in e && e.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,70}$/.test(code)
    ? code
    : 'INSTRUCTION_SOURCE_UNAVAILABLE'
}
const changed = () =>
  Object.assign(Error('The instruction source changed between pages.'), {
    code: 'INSTRUCTION_SOURCE_CHANGED',
  })
/** Directory scopes use workspace-relative paths. Validation does not authorize a tool or rewrite its target. */
export function guideDirectories(targets: readonly GuideTarget[], includeRoot = true): string[] {
  const directories = new Set<string>(includeRoot ? [''] : [])
  for (const target of targets) {
    if (!target || typeof target.path !== 'string') throw new TypeError('Invalid guidance path.')
    const path = target.path.replaceAll('\\', '/')
    if (path === '' || path === '.') {
      if (target.directory) continue
      throw new TypeError('Expected a relative file.')
    }
    const parts = path.split('/')
    if (parts.some((p) => !p || p === '.' || p === '..' || /[\0:\r\n]/.test(p)))
      throw new TypeError('Expected a workspace-relative guidance path.')
    if (!target.directory) parts.pop()
    let prefix = ''
    for (const part of parts) {
      prefix = prefix ? prefix + '/' + part : part
      directories.add(prefix)
    }
  }
  return [...directories].sort((a, b) => depth(a) - depth(b) || byteOrder(a, b))
}
export function utf8Prefix(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(Buffer.from(text).subarray(0, maxBytes), {
    stream: true,
  })
}
async function candidate(
  source: InstructionSource,
  scope: string,
  path: string,
  room: number,
  sourceLimit: number,
  signal: AbortSignal,
): Promise<Guide | undefined> {
  let offset = 0,
    version: string | undefined,
    total: number | undefined,
    body = ''
  for (;;) {
    signal.throwIfAborted()
    const page = await source.read(
      path,
      offset,
      Math.max(4, Math.min(64 * 1024, room - offset)),
      version,
      signal,
    )
    signal.throwIfAborted()
    if (!page) {
      if (offset) throw changed()
      return
    }
    if (
      page.path !== path ||
      page.offset !== offset ||
      !page.version ||
      !Number.isSafeInteger(page.totalBytes) ||
      page.totalBytes < 0 ||
      (version !== undefined && (version !== page.version || total !== page.totalBytes))
    )
      throw changed()
    version = page.version
    total = page.totalBytes
    if (total > sourceLimit)
      return Object.freeze({
        scope,
        path,
        status: 'omitted',
        bytes: 0,
        totalBytes: total,
        version,
        code: 'INSTRUCTION_SOURCE_TOO_LARGE',
      })
    const used = Buffer.byteLength(page.content),
      next = offset + used
    if (
      next > total ||
      (page.nextOffset === undefined
        ? next !== total
        : page.nextOffset !== next || next <= offset || next >= total)
    )
      throw changed()
    body += page.content
    offset = next
    if (page.nextOffset === undefined || offset >= room) break
  }
  const plain = body.replace(/^\uFEFF/, ''),
    text = utf8Prefix(plain, room),
    bytes = Buffer.byteLength(text)
  const complete = offset === total && bytes === Buffer.byteLength(plain)
  if (complete && !text.trim()) return
  return Object.freeze({
    scope,
    path,
    status: !room ? 'omitted' : complete ? 'loaded' : 'partial',
    ...(room > 0 && { text, textSha256: createHash('sha256').update(text).digest('hex') }),
    bytes,
    totalBytes: total,
    version,
  })
}
/** Prefer the nearest directory when a chain exceeds its budget, then present the selected files root first. */
export async function discoverGuides(
  source: InstructionSource,
  targets: readonly GuideTarget[],
  options: { signal: AbortSignal; maxBytes?: number; includeRoot?: boolean },
): Promise<GuideChain> {
  const directories = guideDirectories(targets, options.includeRoot ?? true)
  const { signal } = options
  const files: Guide[] = [],
    paths = (dir: string) => instructionNames.map((n) => (dir ? dir + '/' + n : n))
  let room = instructionBytes(options.maxBytes)
  const sourceLimit = instructionSourceBytes(room)
  if (room && directories.length) {
    signal.throwIfAborted()
    const found = await source.existing?.(directories.flatMap(paths), signal)
    for (const dir of [...directories].sort((a, b) => depth(b) - depth(a) || byteOrder(a, b))) {
      for (const path of paths(dir)) {
        if (found && !found.has(path)) continue
        let guide: Guide | undefined
        try {
          guide = await candidate(source, dir || '.', path, room, sourceLimit, signal)
        } catch (error) {
          signal.throwIfAborted()
          const size =
            typeof error === 'object' && error !== null && 'totalBytes' in error
              ? error.totalBytes
              : undefined
          const large = typeof size === 'number' && Number.isSafeInteger(size) && size > sourceLimit
          guide = Object.freeze({
            scope: dir || '.',
            path,
            status: large ? 'omitted' : 'unavailable',
            bytes: 0,
            ...(large && { totalBytes: size }),
            code: large ? 'INSTRUCTION_SOURCE_TOO_LARGE' : issue(error),
          })
        }
        if (!guide) continue
        files.push(guide)
        room -= guide.bytes
        break
      }
    }
  }
  signal.throwIfAborted()
  const rank = new Map(directories.map((dir, i) => [dir || '.', i]))
  files.sort((a, b) => rank.get(a.scope)! - rank.get(b.scope)!)
  return Object.freeze({
    kind: source.kind,
    ...(source.revision && { revision: source.revision }),
    directories: Object.freeze(directories),
    files: Object.freeze(files),
  })
}
export function modelGuides(files: readonly Guide[]) {
  return files.map((f) => ({
    scope: f.scope,
    path: f.path,
    ...(f.text !== undefined && { text: f.text }),
    ...(f.status !== 'loaded' && { status: f.status }),
    ...(f.status === 'partial' && { bytes: f.bytes, totalBytes: f.totalBytes }),
    ...(f.code && { code: f.code }),
  }))
}
export function guideMetadata(chain: GuideChain) {
  return {
    kind: chain.kind,
    ...(chain.revision && { revision: chain.revision }),
    files: chain.files.map(({ text, ...metadata }) => metadata),
  }
}
