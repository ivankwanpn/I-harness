import { describe, expect, it } from 'vitest'
import { decodeRecordedSource } from '@ih-neo/history-context'

const id = '1'.repeat(64)
const revision = '2'.repeat(40)
const version = '3'.repeat(40)
const query = {
  path: 'packages/app/main.ts',
  version,
  line: 1,
  column: 1,
  offset: 0,
  includeDeclaration: false,
  project: 'packages/app',
}
const coverage = {
  kind: 'tsconfig',
  config: 'packages/app/tsconfig.json',
  projects: 3,
  programs: 2,
  files: 4,
  digest: '0123456789abcdef'.repeat(4),
}
const hit = {
  path: query.path,
  version,
  line: 1,
  column: 1,
  endLine: 1,
  endColumn: 6,
  lineOffset: 0,
  offset: 0,
  matchBytes: 5,
  previewOffset: 0,
  preview: 'count();',
}
const cursor = `r1.1.${id}`

function decode(fields = {}, args, tool = 'find_references') {
  const page = {
    kind: 'symbol-references',
    schema: 1,
    status: 'completed',
    source: 'proposal',
    engine: 'typescript',
    id,
    revision,
    query,
    total: 1,
    start: 0,
    cursor: null,
    nextCursor: null,
    matches: [hit],
    coverage,
    ...fields,
  }
  return decodeRecordedSource({
    tool,
    argumentsJson: JSON.stringify(args ?? { path: query.path, offset: 0, project: page.query.project }),
    content: JSON.stringify(page),
    proposal: page.source === 'proposal',
    platform: 'win32',
  })
}

describe('recorded TypeScript project coverage', () => {
  it.each([
    ['packages/app', 'packages/app/tsconfig.json'],
    ['./packages/app/', 'packages/app/tsconfig.json'],
    ['packages\\app', 'packages/app/tsconfig.json'],
    ['./packages/app/solution.json', 'packages/app/solution.json'],
    ['./', 'tsconfig.json'],
  ])('keeps the immutable scope for %s', (project, config) => {
    const expected = { ...coverage, config }
    const result = decode({ query: { ...query, project }, coverage: expected })
    expect(result?.query.project).toBe(project)
    expect(result?.coverage).toStrictEqual(expected)
    expect(Object.isFrozen(result.coverage)).toBe(true)
  })

  it('preserves older schema-1 pages without inferring a scope from their query', () => {
    const legacyProposal = decode({ coverage: undefined })
    const workspaceVersion = '4'.repeat(64)
    const legacyWorkspace = decode({
      source: 'workspace',
      engine: 'lsp',
      revision: undefined,
      coverage: undefined,
      query: { ...query, version: workspaceVersion, project: undefined, instanceId: 'example-lsp' },
      matches: [{ ...hit, version: workspaceVersion }],
    })
    expect(legacyProposal).toMatchObject({ kind: 'references', source: 'proposal', query })
    expect(legacyWorkspace).toMatchObject({ kind: 'references', source: 'workspace' })
    expect(Object.hasOwn(legacyProposal, 'coverage')).toBe(false)
    expect(Object.hasOwn(legacyWorkspace, 'coverage')).toBe(false)
  })

  it('keeps the request and cursor checks on covered pages', () => {
    const first = { total: 2, nextCursor: cursor }
    const next = { total: 2, start: 1, cursor }
    const args = { path: query.path, offset: 0, project: query.project }
    expect(decode(first, args)).toMatchObject({ coverage, nextCursor: cursor })
    expect(decode(first, { ...args, project: './packages/app/' })).toBeUndefined()
    expect(decode(first, { ...args, offset: 1 })).toBeUndefined()
    expect(decode(next, args)).toBeUndefined()
    expect(decode(next, { id, cursor }, 'read_references')).toMatchObject({ coverage, start: 1 })
    expect(decode(next, { id }, 'read_references')).toBeUndefined()
    expect(decode(next, { id: coverage.digest, cursor }, 'read_references')).toBeUndefined()
    expect(decode({ ...next, coverage: null }, { id, cursor }, 'read_references')).toBeUndefined()
  })

  it('rejects supplied scope outside TypeScript proposal pages', () => {
    const workspaceVersion = '5'.repeat(64)
    const workspace = {
      source: 'workspace',
      revision: undefined,
      query: { ...query, version: workspaceVersion },
      matches: [{ ...hit, version: workspaceVersion }],
    }
    expect(decode({ ...workspace, engine: 'lsp' })).toBeUndefined()
    expect(decode(workspace)).toBeUndefined()
    expect(decode({ engine: 'lsp' })).toBeUndefined()
  })

  it.each([
    null,
    'tsconfig',
    [coverage],
    { ...coverage, kind: 'workspace' },
    { ...coverage, extra: true },
    { ...coverage, projects: undefined },
    { ...coverage, projects: 1 },
    { ...coverage, digest: coverage.digest.toUpperCase() },
    { ...coverage, digest: revision },
    { ...coverage, digest: 'g' + coverage.digest.slice(1) },
    { ...coverage, digest: coverage.digest + '\n' },
  ])('rejects malformed scope %#', (invalid) => {
    expect(decode({ coverage: invalid })).toBeUndefined()
  })

  it.each(['projects', 'programs', 'files'])('requires a positive safe integer for %s', (field) => {
    for (const invalid of [0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
      expect(decode({ coverage: { ...coverage, [field]: invalid } })).toBeUndefined()
    }
  })

  it.each([
    '/tsconfig.json',
    'C:/tsconfig.json',
    'C:tsconfig.json',
    '../tsconfig.json',
    'packages/../tsconfig.json',
    'packages//tsconfig.json',
    'packages\\app\\tsconfig.json',
    'packages/.git/tsconfig.json',
    'packages/NUL/tsconfig.json',
    'packages/app/config:stream.json',
    'packages/app/config\n.json',
    'packages/app/tsconfig.json/',
  ])('rejects unsafe config %j even when the query repeats it', (config) => {
    expect(
      decode({ query: { ...query, project: config }, coverage: { ...coverage, config } }),
    ).toBeUndefined()
  })

  it.each([undefined, '', 'packages/apps', 'packages/other', 'packages/app/other.json', 'packages/./app'])(
    'rejects a scope unbound to project %j',
    (project) => {
      expect(decode({ query: { ...query, project } })).toBeUndefined()
    },
  )
})
