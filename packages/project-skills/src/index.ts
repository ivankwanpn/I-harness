import { createHash, randomUUID } from 'node:crypto'
import { frontmatter, skillMetadata } from './frontmatter.ts'

const skillDirectories = ['.ih-neo/skills', '.agents/skills'] as const
const metadataLimit = 16 * 1024
const fileLimit = 256 * 1024
const metadataPageBytes = 1024
const openPageBytes = 64 * 1024

export type SkillSourceIdentity =
  | { readonly kind: 'workspace'; readonly root: string; readonly revision?: never }
  | { readonly kind: 'proposal'; readonly root: string; readonly revision: string }

export interface SkillSourceEntry {
  readonly name: string
  readonly kind: 'directory' | 'file' | 'other'
}

export interface SkillSourcePage {
  readonly path: string
  readonly offset: number
  readonly version: string
  readonly totalBytes: number
  readonly content: string
  readonly nextOffset?: number
}

/** Each operation is confined to the same authorized root and, for proposals, the same immutable revision. */
export type SkillSource = SkillSourceIdentity & {
  /** List immediate entries. Return undefined for a missing directory. */
  list(directory: string, signal: AbortSignal): Promise<readonly SkillSourceEntry[] | undefined>

  /** Read exact, regular UTF-8 files. Return undefined for a missing path and reject version mismatches. */
  read(
    path: string,
    offset: number,
    maxBytes: number,
    version: string | undefined,
    signal: AbortSignal,
  ): Promise<SkillSourcePage | undefined>
}

export type SkillProvenance = SkillSourceIdentity & {
  readonly scope: string
  readonly path: string
  readonly baseDir: string
  readonly version: string
}

export interface ProjectSkill {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly manualOnly: boolean
  readonly provenance: SkillProvenance
}

export interface OpenedSkill extends ProjectSkill {
  readonly body: string
}

type ReadErrorCode = 'SKILL_SOURCE_UNAVAILABLE' | 'SKILL_INVALID_PAGE' | 'SKILL_CHANGED' | 'SKILL_TOO_LARGE'

export type SkillDiagnosticCode =
  | ReadErrorCode
  | 'SKILL_INVALID_METADATA'
  | 'SKILL_INVALID_LIST'
  | 'SKILL_DUPLICATE'

export interface SkillDiagnostic {
  readonly path: string
  readonly code: SkillDiagnosticCode
  readonly winnerPath?: string
}

export interface SkillCatalog {
  readonly source: SkillSourceIdentity
  readonly directory: string
  readonly skills: readonly ProjectSkill[]
  readonly diagnostics: readonly SkillDiagnostic[]
}

export interface DiscoverSkillsOptions {
  readonly directory?: string
  readonly signal: AbortSignal
}

export interface OpenSkillOptions {
  readonly invocation?: 'model' | 'manual'
  readonly signal: AbortSignal
}

export type SkillErrorCode = ReadErrorCode | 'SKILL_SOURCE_CHANGED' | 'SKILL_NOT_FOUND' | 'SKILL_MANUAL_ONLY'

class SkillError extends Error {
  readonly code: SkillErrorCode

  constructor(code: SkillErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

interface BoundSkill {
  readonly metadata: ProjectSkill
  readonly totalBytes: number
  readonly headerLength: number
  readonly headerHash: string
}

interface CatalogBinding {
  readonly source: SkillSource
  readonly skills: ReadonlyMap<string, BoundSkill>
}

const bindings = new WeakMap<SkillCatalog, CatalogBinding>()

function validSegment(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    !!name &&
    name !== '.' &&
    name !== '..' &&
    !/[<>:"/\\|?*\x00-\x1f\x7f\uD800-\uDFFF]|[. ]$/u.test(name) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)
  )
}

function scopeChain(directory: string): string[] {
  if (directory === '.') return ['.']
  if (typeof directory !== 'string' || !directory.split('/').every(validSegment)) {
    throw new TypeError('Expected a slash-separated workspace-relative skill directory or ".".')
  }
  const scopes = [directory]
  let split = directory.lastIndexOf('/')
  while (split !== -1) {
    scopes.push(directory.slice(0, split))
    split = directory.lastIndexOf('/', split - 1)
  }
  return [...scopes, '.']
}

function sourceIdentity(source: SkillSource): SkillSourceIdentity {
  const { kind, root, revision } = source
  if (typeof root !== 'string' || !root.trim())
    throw new TypeError('Expected a skill source root identifier.')
  if (kind === 'workspace' && revision === undefined) return Object.freeze({ kind, root })
  if (kind === 'proposal' && typeof revision === 'string' && revision.trim()) {
    return Object.freeze({ kind, root, revision })
  }
  throw new TypeError('Expected a workspace source or a proposal source with an immutable revision.')
}

function assertSource(source: SkillSource, identity: SkillSourceIdentity) {
  if (
    source.kind !== identity.kind ||
    source.root !== identity.root ||
    source.revision !== identity.revision
  ) {
    throw new SkillError('SKILL_SOURCE_CHANGED', 'The project skill source root or revision changed.')
  }
}

function changed() {
  return new SkillError(
    'SKILL_CHANGED',
    'The project skill changed. Discover skills again before opening it.',
  )
}

function hash(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

async function readPage(
  source: SkillSource,
  identity: SkillSourceIdentity,
  path: string,
  signal: AbortSignal,
  offset: number,
  maxBytes: number,
  expected?: Pick<SkillSourcePage, 'version' | 'totalBytes'>,
): Promise<SkillSourcePage | undefined> {
  signal.throwIfAborted()
  assertSource(source, identity)
  let page
  try {
    page = await source.read(path, offset, maxBytes, expected?.version, signal)
  } catch (error) {
    signal.throwIfAborted()
    assertSource(source, identity)
    if (expected && error && typeof error === 'object' && 'code' in error && error.code === 'FILE_CHANGED') {
      throw changed()
    }
    throw new SkillError(
      'SKILL_SOURCE_UNAVAILABLE',
      'The project skill source could not read the selected file.',
    )
  }
  signal.throwIfAborted()
  assertSource(source, identity)
  if (page === undefined) {
    if (expected) throw changed()
    return
  }

  const invalid = () =>
    new SkillError('SKILL_INVALID_PAGE', 'The project skill source returned an invalid page.')
  if (
    !page ||
    page.path !== path ||
    page.offset !== offset ||
    typeof page.version !== 'string' ||
    !page.version ||
    !Number.isSafeInteger(page.totalBytes) ||
    page.totalBytes < offset ||
    typeof page.content !== 'string' ||
    /[\0\uD800-\uDFFF]/u.test(page.content)
  )
    throw invalid()

  if (expected && (page.version !== expected.version || page.totalBytes !== expected.totalBytes)) {
    throw changed()
  }
  if (page.totalBytes > fileLimit) {
    throw new SkillError('SKILL_TOO_LARGE', 'The project skill exceeds 256 KiB.')
  }

  const bytes = Buffer.byteLength(page.content)
  const end = offset + bytes
  if (
    bytes > maxBytes ||
    (page.nextOffset === undefined
      ? end !== page.totalBytes
      : page.nextOffset !== end || end <= offset || end >= page.totalBytes)
  )
    throw invalid()
  return page
}

async function readCandidate(
  source: SkillSource,
  identity: SkillSourceIdentity,
  scope: string,
  baseDir: string,
  name: string,
  signal: AbortSignal,
): Promise<BoundSkill | 'invalid-metadata' | undefined> {
  const path = baseDir + '/SKILL.md'
  const pages: string[] = []
  let offset = 0
  let expected: Pick<SkillSourcePage, 'version' | 'totalBytes'> | undefined
  do {
    const maxBytes = Math.max(4, Math.min(metadataPageBytes, metadataLimit - offset))
    const page = await readPage(source, identity, path, signal, offset, maxBytes, expected)
    if (!page) return
    expected = { version: page.version, totalBytes: page.totalBytes }
    pages.push(page.content)
    const text = pages.join('')
    const header = frontmatter(text, page.nextOffset === undefined)
    if (header) {
      const prefix = text.slice(0, header.end)
      if (Buffer.byteLength(prefix) > metadataLimit) break
      const fields = skillMetadata(header.yaml, name)
      if (!fields) break
      return {
        metadata: Object.freeze({
          id: randomUUID(),
          ...fields,
          provenance: Object.freeze({ ...identity, scope, path, baseDir, version: page.version }),
        }),
        totalBytes: page.totalBytes,
        headerLength: header.end,
        headerHash: hash(prefix),
      }
    }
    if (page.nextOffset === undefined) break
    offset = page.nextOffset
  } while (offset < metadataLimit)
  return 'invalid-metadata'
}

/** Discover metadata for the selected project scope, with nearer valid skills taking precedence. */
export async function discoverSkills(
  source: SkillSource,
  options: DiscoverSkillsOptions,
): Promise<SkillCatalog> {
  const { directory = '.', signal } = options
  const scopes = scopeChain(directory)
  const identity = sourceIdentity(source)
  const winners = new Map<string, BoundSkill>()
  const diagnostics: SkillDiagnostic[] = []

  for (const scope of scopes) {
    for (const convention of skillDirectories) {
      const folder = scope === '.' ? convention : scope + '/' + convention
      signal.throwIfAborted()
      assertSource(source, identity)
      let entries
      try {
        entries = await source.list(folder, signal)
      } catch {
        signal.throwIfAborted()
        assertSource(source, identity)
        diagnostics.push({ path: folder, code: 'SKILL_SOURCE_UNAVAILABLE' })
        continue
      }
      signal.throwIfAborted()
      assertSource(source, identity)
      if (entries === undefined) continue
      if (!Array.isArray(entries)) {
        diagnostics.push({ path: folder, code: 'SKILL_INVALID_LIST' })
        continue
      }

      const names = new Set<string>()
      let invalidEntry = false
      for (const entry of entries) {
        if (!entry || !validSegment(entry.name) || !['file', 'directory', 'other'].includes(entry.kind)) {
          invalidEntry = true
        } else if (
          entry.kind === 'directory' &&
          entry.name.length <= 64 &&
          /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.name)
        ) {
          names.add(entry.name)
        }
      }
      if (invalidEntry) diagnostics.push({ path: folder, code: 'SKILL_INVALID_LIST' })

      for (const name of [...names].sort()) {
        const baseDir = folder + '/' + name
        const path = baseDir + '/SKILL.md'
        let candidate
        try {
          candidate = await readCandidate(source, identity, scope, baseDir, name, signal)
        } catch (error) {
          signal.throwIfAborted()
          if (error instanceof SkillError && error.code === 'SKILL_SOURCE_CHANGED') throw error
          const code =
            error instanceof SkillError ? (error.code as ReadErrorCode) : 'SKILL_SOURCE_UNAVAILABLE'
          diagnostics.push({ path, code })
          continue
        }
        if (!candidate) continue
        if (candidate === 'invalid-metadata') {
          diagnostics.push({ path, code: 'SKILL_INVALID_METADATA' })
          continue
        }

        const winner = winners.get(name)
        if (winner) {
          diagnostics.push({ path, code: 'SKILL_DUPLICATE', winnerPath: winner.metadata.provenance.path })
        } else {
          winners.set(name, candidate)
        }
      }
    }
  }

  const ordered = [...winners.keys()].sort().map((name) => winners.get(name)!)
  const catalog = Object.freeze({
    source: identity,
    directory,
    skills: Object.freeze(ordered.map(({ metadata }) => metadata)),
    diagnostics: Object.freeze(diagnostics.map((diagnostic) => Object.freeze(diagnostic))),
  })
  bindings.set(catalog, { source, skills: new Map(ordered.map((skill) => [skill.metadata.id, skill])) })
  return catalog
}

/** Open one catalog selection, returning its complete Markdown body after a version-checked read. */
export async function openSkill(
  catalog: SkillCatalog,
  id: string,
  options: OpenSkillOptions,
): Promise<OpenedSkill> {
  const { invocation = 'model', signal } = options
  signal.throwIfAborted()
  const binding = bindings.get(catalog)
  const chosen = binding?.skills.get(id)
  if (!binding || !chosen) throw new SkillError('SKILL_NOT_FOUND', 'The skill ID is not in this catalog.')
  if (chosen.metadata.manualOnly && invocation !== 'manual') {
    throw new SkillError('SKILL_MANUAL_ONLY', 'The selected project skill requires manual invocation.')
  }

  const { source } = binding
  const { path, version } = chosen.metadata.provenance
  const expected = { version, totalBytes: chosen.totalBytes }
  const chunks: string[] = []
  let offset = 0
  for (;;) {
    const page = await readPage(source, catalog.source, path, signal, offset, openPageBytes, expected)
    if (!page) throw changed()
    chunks.push(page.content)
    if (page.nextOffset === undefined) break
    offset = page.nextOffset
  }

  const text = chunks.join('')
  if (hash(text.slice(0, chosen.headerLength)) !== chosen.headerHash) throw changed()
  return Object.freeze({ ...chosen.metadata, body: text.slice(chosen.headerLength) })
}
