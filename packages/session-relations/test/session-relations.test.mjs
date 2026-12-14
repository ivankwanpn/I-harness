import { expect, it } from 'vitest'
import { buildSessionRelations, SessionRelationsError } from '@ih-neo/session-relations'

const root = { sessionId: 'root-session', birth: 'a'.repeat(64), title: 'Current session' }
const parent = { sessionId: 'origin-session', birth: 'b'.repeat(64), title: 'Origin', status: 'private' }
const cut = { sourceAnchor: '42.' + 'c'.repeat(64), boundary: 'before', sourceInputId: 'input-7' }
const fork = (source, overrides) => ({
  sourceSessionId: source.sessionId,
  sourceBirth: source.birth,
  ...cut,
  ...overrides,
})
const child = (sessionId, overrides) => ({
  sessionId,
  birth: 'd'.repeat(64),
  verified: true,
  fork: fork(root),
  ...overrides,
})
const review = (jobId, overrides) => ({
  jobId,
  parentSessionId: root.sessionId,
  parentBirth: root.birth,
  verified: true,
  readOnly: true,
  status: 'completed',
  trigger: 'operator',
  ...overrides,
})
const build = (overrides) => buildSessionRelations({ root, children: [], reviews: [], ...overrides })
const key = (row) => (row.kind === 'fork' ? row.sessionId : row.jobId)

it('projects the verified source separately from direct forks and read-only review jobs', () => {
  const page = build({
    root: { ...root, fork: fork(parent) },
    source: parent,
    children: [child('branch', { title: 'Branch', writer: { secret: 'writer secret' } })],
    reviews: [review('job', { relatedInputId: 'input-9', result: 'review text', sessionId: 'fake' })],
    incomplete: true,
  }).page()
  expect(page).toEqual({
    sessionId: root.sessionId,
    birth: root.birth,
    source: { kind: 'fork', sessionId: parent.sessionId, birth: parent.birth, title: parent.title, ...cut },
    rows: [
      { kind: 'fork', sessionId: 'branch', birth: 'd'.repeat(64), title: 'Branch', ...cut },
      { kind: 'review', jobId: 'job', status: 'completed', trigger: 'operator', relatedInputId: 'input-9' },
    ],
    nextCursor: null,
    total: 2,
    incomplete: true,
  })
})

it('keeps missing, replaced and invalid fork sources neutral', () => {
  const branched = { ...root, fork: fork(parent) }
  expect(build({ source: parent }).page().source).toBeNull()
  for (const source of [
    undefined,
    { ...parent, birth: 'e'.repeat(64), title: 'Replacement', status: 'private' },
    { ...parent, sessionId: 'different-id' },
    { ...parent, birth: parent.birth.toUpperCase() },
  ]) {
    expect(build({ root: branched, source }).page().source).toEqual({ kind: 'unavailable' })
  }
  for (const invalidCut of [
    { sourceAnchor: '42' },
    { sourceAnchor: '9007199254740992.' + 'c'.repeat(64) },
    { sourceAnchor: '0.' + parent.birth, boundary: 'before' },
    { sourceAnchor: '0.' + 'e'.repeat(64), boundary: 'through', sourceInputId: undefined },
    { boundary: 'after' },
  ]) {
    expect(
      build({ root: { ...root, fork: fork(parent, invalidCut) }, source: parent }).page().source,
    ).toEqual({ kind: 'unavailable' })
  }
  const atBirth = { sourceAnchor: '0.' + parent.birth, boundary: 'through', sourceInputId: undefined }
  expect(build({ root: { ...root, fork: fork(parent, atBirth) }, source: parent }).page().source).toEqual({
    kind: 'fork',
    sessionId: parent.sessionId,
    birth: parent.birth,
    title: parent.title,
    sourceAnchor: atBirth.sourceAnchor,
    boundary: 'through',
  })
})

it('isolates other owners, inferred children, unverified metadata and non-review work', () => {
  const page = build({
    root: { ...root, fork: fork(parent) },
    children: [
      child('good'),
      child('wrong-birth', { fork: fork(root, { sourceBirth: parent.birth }) }),
      child('wrong-id', { fork: fork({ ...root, sessionId: 'unrelated' }) }),
      child('bad-anchor', { fork: fork(root, { sourceAnchor: 'unverified' }) }),
      child('title-alone', { title: root.title, fork: undefined }),
      child('unverified', { verified: false }),
      child('missing-verification', { verified: undefined }),
      child('bad-generation', { birth: 'a'.repeat(64) + '\n' }),
      child(root.sessionId),
      child(parent.sessionId, { birth: parent.birth }),
      null,
    ],
    reviews: [
      review('good', { status: 'running', trigger: 'approved-tool' }),
      review('foreign-parent', { parentSessionId: parent.sessionId }),
      review('foreign-generation', { parentBirth: parent.birth }),
      review('unverified', { verified: false }),
      review('write-capable', { readOnly: false }),
      review('summary', { kind: 'summary' }),
      review('bad-status', { status: 'arbitrary text' }),
      review('bad-trigger', { trigger: 'automatic-summary' }),
      review('invalid-input', { relatedInputId: '' }),
    ],
  }).page()
  expect(page.rows.map(({ kind }) => kind)).toEqual(['fork', 'review'])
  expect(page.rows.map(key)).toEqual(['good', 'good'])
  expect(page.incomplete).toBe(false)
})

it('keeps verified live review stages visible', () => {
  const statuses = ['accepted', 'running', 'output', 'draining', 'unconfirmed']
  const view = build({ reviews: statuses.map((status, index) => review('job-' + index, { status })) })
  expect(view.page().rows.map(({ status }) => status)).toEqual(statuses)
})

it('sorts native creation times newest first within each kind and dates source and child forks', () => {
  const newer = '2026-12-06T18:03:01.502Z'
  const older = '2026-12-05T18:03:01.502Z'
  const a = build({
    root: { ...root, fork: fork(parent) },
    source: { ...parent, createdAt: older },
    children: [
      child('a-invalid', { createdAt: '2026-02-30T01:02:03.000Z', updatedAt: newer }),
      child('c-newer-tie', { createdAt: newer }),
      child('b-undated', { mtime: newer }),
      child('z-older', { createdAt: older }),
      child('b-newer-tie', { createdAt: newer }),
    ],
    reviews: [
      review('b-invalid-zone', { createdAt: '2026-12-07T01:02:03+00:00' }),
      review('b-newer-tie', { createdAt: newer }),
      review('z-older', { createdAt: older }),
      review('a-newer-tie', { createdAt: newer }),
      review('a-undated', { updatedAt: newer }),
    ],
  })
  const first = a.page({ limit: 4 })
  const rest = a.page({ cursor: first.nextCursor })
  expect(first.source).toMatchObject({ kind: 'fork', createdAt: older })
  expect(first.rows.map(key)).toEqual(['b-newer-tie', 'c-newer-tie', 'z-older', 'a-invalid'])
  expect(rest.rows.map(key)).toEqual([
    'b-undated',
    'a-newer-tie',
    'b-newer-tie',
    'z-older',
    'a-undated',
    'b-invalid-zone',
  ])
  expect([...first.rows, ...rest.rows].map(({ createdAt }) => createdAt)).toEqual([
    newer,
    newer,
    older,
    undefined,
    undefined,
    newer,
    newer,
    older,
    undefined,
    undefined,
  ])
})

it('exposes a positive related anchor only after separate approved-tool call verification', () => {
  const relatedAnchor = '12.' + 'e'.repeat(64)
  const approved = { trigger: 'approved-tool', relatedInputId: 'input-9' }
  const checked = { ...approved, relatedAnchor, relatedAnchorVerified: true }
  const page = build({
    reviews: [
      review('verified', { ...checked, privateCall: 'proof', sessionId: 'not-a-session' }),
      review('id-only', approved),
      review('unverified-call', { ...approved, relatedAnchor }),
      review('failed-check', { ...checked, relatedAnchorVerified: false }),
      review('operator', { ...checked, trigger: 'operator' }),
      review('zero', { ...checked, relatedAnchor: '0.' + root.birth }),
      review('overflow', { ...checked, relatedAnchor: '9007199254740992.' + 'e'.repeat(64) }),
      review('malformed', { ...checked, relatedAnchor: relatedAnchor.toUpperCase() }),
      review('wrong-parent', { ...checked, parentBirth: parent.birth }),
    ],
  }).page()
  expect(page.rows.filter((row) => 'relatedAnchor' in row)).toEqual([
    {
      kind: 'review',
      jobId: 'verified',
      status: 'completed',
      trigger: 'approved-tool',
      relatedInputId: 'input-9',
      relatedAnchor,
    },
  ])
  expect(page.rows.find(({ jobId }) => jobId === 'id-only')).toMatchObject({ relatedInputId: 'input-9' })
  expect(page.total).toBe(8)
})

it('binds cursors to visible dates and verified anchors and ignores invalid times and chat activity', () => {
  const createdAt = '2026-12-05T18:03:01.502Z'
  const newer = '2026-12-06T18:03:01.502Z'
  const relatedAnchor = '12.' + 'e'.repeat(64)
  const children = [child('b', { createdAt }), child('a')]
  const reviews = [review('review', { trigger: 'approved-tool', relatedInputId: 'input-9' })]
  const cursor = build({ children, reviews }).page({ limit: 1 }).nextCursor
  const refreshed = build({
    children: [children[0], child('a', { createdAt: 'unknown', updatedAt: newer })],
    reviews: [{ ...reviews[0], relatedAnchor }],
  })
  expect(refreshed.page({ cursor }).rows.map(key)).toEqual(['a', 'review'])
  for (const changed of [
    build({ children: [child('b', { createdAt: newer }), children[1]], reviews }),
    build({ children, reviews: [{ ...reviews[0], createdAt }] }),
    build({ children, reviews: [{ ...reviews[0], relatedAnchor, relatedAnchorVerified: true }] }),
  ]) {
    expect(() => changed.page({ cursor })).toThrow(
      expect.objectContaining({ code: 'STALE_RELATIONS_CURSOR' }),
    )
  }
})

it('prioritizes host-confirmed current proposal reviews and keeps workspace reviews in time order', () => {
  const current = '1'.repeat(40)
  const older = '2026-12-04T18:03:01.502Z'
  const newer = '2026-12-05T18:03:01.502Z'
  const newest = '2026-12-06T18:03:01.502Z'
  const proposal = (comparison, revision = current) => ({ kind: 'proposal', revision, comparison })
  const view = build({
    root: { ...root, currentProposalRevision: current },
    children: [child('branch')],
    reviews: [
      review('a-unknown', { createdAt: newest, evidence: proposal('unknown') }),
      review('z-different', { createdAt: newest, evidence: proposal('different', '2'.repeat(64)) }),
      review('workspace', {
        createdAt: newer,
        evidence: { kind: 'workspace', comparison: 'same', revision: current },
      }),
      review('current-old', { createdAt: older, evidence: proposal('same') }),
      review('current-new', { createdAt: newer, evidence: proposal('same') }),
      review('unverified-current', { verified: false, createdAt: newest, evidence: proposal('same') }),
      review('foreign-current', { parentBirth: parent.birth, evidence: proposal('same') }),
    ],
  })
  const first = view.page({ limit: 3 })
  const rest = view.page({ cursor: first.nextCursor })
  expect(first.rows.map(key)).toEqual(['branch', 'current-new', 'current-old'])
  expect(rest.rows.map(key)).toEqual(['a-unknown', 'z-different', 'workspace'])
  expect(rest.rows.map(({ evidence }) => evidence)).toEqual([
    proposal('unknown'),
    proposal('different', '2'.repeat(64)),
    { kind: 'workspace' },
  ])
})

it('only projects exact evidence fields and rejects raw or malformed proposal revisions', () => {
  const revision = 'ab'.repeat(20)
  const evidence = {
    kind: 'proposal',
    revision,
    comparison: 'different',
    filePath: 'private/notes.md',
    excerpt: 'secret excerpt',
    reviewerContent: 'review text',
  }
  const invalid = [
    revision,
    { kind: 'proposal', revision },
    { kind: 'proposal', revision, comparison: 'current' },
    ...[
      'HEAD',
      'private/notes.md',
      revision.slice(1),
      revision.toUpperCase(),
      revision + '\n',
      'g'.repeat(40),
      [revision],
      { toString: () => revision },
    ].map((value) => ({ kind: 'proposal', revision: value, comparison: 'same' })),
  ]
  const view = build({
    reviews: [
      review('valid', { evidence }),
      ...invalid.map((value, i) => review('invalid-' + i, { evidence: value, revision, comparison: 'same' })),
    ],
  })
  evidence.revision = 'f'.repeat(40)
  const page = view.page({ limit: 1 })
  expect(page.total).toBe(1 + invalid.length)
  expect(page.nextCursor).toMatch(/^sr1\.[a-f0-9]{64}\.1\.[a-f0-9]{64}$/)
  expect(page.nextCursor).not.toContain(revision)
  const rows = view.page({ limit: 1 + invalid.length }).rows
  const projected = rows.at(-1).evidence
  expect(projected).toEqual({ kind: 'proposal', revision, comparison: 'different' })
  expect(Object.isFrozen(projected)).toBe(true)
  expect(rows.slice(0, -1).every((row) => !('evidence' in row))).toBe(true)
  expect(JSON.stringify(rows)).not.toMatch(/private\/notes|secret excerpt|review text/)
})

it('expires a cursor when the host comparison changes and ignores private evidence metadata', () => {
  const revision = '3'.repeat(40)
  const jobs = (comparison, extra) => [
    review('older', { evidence: { kind: 'proposal', revision, comparison, ...extra } }),
    review('newer', { createdAt: '2026-12-06T18:03:01.502Z', evidence: { kind: 'workspace' } }),
  ]
  const first = build({ reviews: jobs('same', { excerpt: 'private initial' }) }).page({ limit: 1 })
  expect(first.rows.map(key)).toEqual(['older'])
  const refreshed = build({ reviews: jobs('same', { excerpt: 'private update' }) })
  expect(refreshed.page({ limit: 1 }).nextCursor).toBe(first.nextCursor)
  expect(refreshed.page({ cursor: first.nextCursor }).rows.map(key)).toEqual(['newer'])
  const changed = build({ reviews: jobs('different') })
  expect(changed.page().rows.map(key)).toEqual(['newer', 'older'])
  expect(() => changed.page({ cursor: first.nextCursor })).toThrow(
    expect.objectContaining({ code: 'STALE_RELATIONS_CURSOR' }),
  )
})

it('keeps a valid native date when an otherwise identical duplicate has no usable timestamp', () => {
  const createdAt = '2026-12-05T18:03:01.502Z'
  const rows = [child('a', { createdAt: 'invalid' }), child('a', { createdAt })]
  for (const children of [rows, [...rows].reverse()]) {
    const page = build({ children }).page()
    expect(page).toMatchObject({ total: 1, incomplete: false, rows: [{ sessionId: 'a', createdAt }] })
  }
  expect(
    build({
      children: [rows[1], child('a', { createdAt: '2026-12-06T18:03:01.502Z' })],
    }).page(),
  ).toMatchObject({ total: 0, incomplete: true })
})

it('resumes a deterministic mixed page after input reordering and unrelated journal activity', () => {
  const children = [
    child('z-fork', { title: 'private-title-z' }),
    child('a-fork', { title: 'private-title-a' }),
  ]
  const reviews = [review('c-job'), review('b-job')]
  const first = build({ children, reviews }).page({ limit: 1 })
  expect(first.rows.map(key)).toEqual(['a-fork'])
  expect(first.nextCursor).toMatch(/^sr1\.[a-f0-9]{64}\.1\.[a-f0-9]{64}$/)
  expect(first.nextCursor).not.toMatch(/root-session|private-title|a-fork/)

  const refreshed = build({
    root: { ...root, head: 'new append', messageCount: 7 },
    children: [
      { ...children[1], updatedAt: 100, head: 'new child message', prompt: 'private prompt' },
      children[0],
      children[0],
      child('unrelated', { fork: fork(parent) }),
    ],
    reviews: [...reviews].reverse(),
  })
  expect(refreshed.page({ limit: 1 }).nextCursor).toBe(first.nextCursor)
  const second = refreshed.page({ cursor: first.nextCursor, limit: 2 })
  expect(second.rows.map(key)).toEqual(['z-fork', 'b-job'])
  const third = refreshed.page({ cursor: second.nextCursor, limit: 3 })
  expect(third.rows.map(key)).toEqual(['c-job'])
  expect(third.nextCursor).toBeNull()
  expect(third.total).toBe(4)
})

it('explicitly rejects cursors changed by row content, insertion, removal, replacement or origin', () => {
  const children = [child('a'), child('b')]
  const reviews = [review('c')]
  const original = build({ children, reviews })
  const cursor = original.page({ limit: 1 }).nextCursor
  for (const changed of [
    build({ children, reviews: [review('c', { status: 'failed' })] }),
    build({ children: [children[0], child('b', { title: 'Renamed' })], reviews }),
    build({ children: [children[0], child('b', { fork: fork(root, { boundary: 'through' }) })], reviews }),
    build({ children: [children[0], child('b', { birth: 'e'.repeat(64) })], reviews }),
    build({ children: [...children, child('d')], reviews }),
    build({ children: [children[0]], reviews }),
    build({ children, reviews, incomplete: true }),
    build({ children, reviews, root: { ...root, birth: 'f'.repeat(64) } }),
    build({ children, reviews, root: parent }),
    build({ children, reviews, root: { ...root, fork: fork(parent) }, source: parent }),
  ]) {
    expect(() => changed.page({ cursor })).toThrow(
      expect.objectContaining({ code: 'STALE_RELATIONS_CURSOR' }),
    )
  }
  const replacedRoot = { ...root, birth: 'f'.repeat(64) }
  const sameRows = build({
    root: replacedRoot,
    children: children.map((item) => ({ ...item, fork: fork(replacedRoot) })),
    reviews: reviews.map((item) => ({ ...item, parentBirth: replacedRoot.birth })),
  })
  expect(sameRows.page().rows).toEqual(original.page().rows)
  expect(() => sameRows.page({ cursor })).toThrow(expect.objectContaining({ code: 'STALE_RELATIONS_CURSOR' }))

  const [version, digest, , last] = cursor.split('.')
  for (const invalid of [
    '',
    'invalid',
    cursor + '\n',
    [version, digest, '2', last].join('.'),
    [version, digest, '99', last].join('.'),
    [version, digest, '1', '0'.repeat(64)].join('.'),
  ]) {
    expect(() => original.page({ cursor: invalid })).toThrow(
      expect.objectContaining({ code: 'INVALID_RELATIONS_CURSOR' }),
    )
  }
})

it('collapses identical duplicates and omits conflicting duplicates regardless of input order', () => {
  const children = [child('a'), child('a'), child('b'), child('b', { birth: 'e'.repeat(64) })]
  const reviews = [review('c'), review('c', { status: 'running' }), review('d'), review('d')]
  const forward = build({ children, reviews }).page({ limit: 1 })
  const backward = build({ children: [...children].reverse(), reviews: [...reviews].reverse() })
  expect(forward.total).toBe(2)
  expect(forward.incomplete).toBe(true)
  expect(forward.rows.map(key)).toEqual(['a'])
  expect(backward.page({ cursor: forward.nextCursor }).rows.map(key)).toEqual(['d'])
  expect(backward.page({ limit: 1 }).nextCursor).toBe(forward.nextCursor)
})

it('keeps a frozen snapshot and pages the complete supplied set', () => {
  const children = Array.from({ length: 1025 }, (_, i) => child('branch-' + String(i).padStart(4, '0')))
  const session = { ...root, fork: fork(parent) }
  const source = { ...parent }
  const view = build({ root: session, children, source })
  children[0].title = 'later mutation'
  children[1].fork.sourceAnchor = 'unrelated mutation'
  children.pop()
  session.birth = 'f'.repeat(64)
  source.title = 'later source title'
  const first = view.page()
  expect(first).toMatchObject({ total: 1025, source: { title: 'Origin' }, birth: root.birth })
  expect(first.rows).toHaveLength(50)
  expect(first.rows[0]).not.toHaveProperty('title')
  expect(first.rows[1].sourceAnchor).toBe(cut.sourceAnchor)
  for (const value of [view, first, first.source, first.rows, ...first.rows])
    expect(Object.isFrozen(value)).toBe(true)
  const rest = view.page({ cursor: first.nextCursor, limit: Number.MAX_SAFE_INTEGER })
  expect(rest.rows).toHaveLength(975)
  expect(rest.nextCursor).toBeNull()
  expect(new Set([...first.rows, ...rest.rows].map(key)).size).toBe(1025)
})

it('rejects invalid root and page arguments with a public error', () => {
  for (const invalid of [
    null,
    { root, children: [] },
    { root, children: [], reviews: [], incomplete: 'yes' },
    { root: { ...root, birth: 'bad' }, children: [], reviews: [] },
  ]) {
    expect(() => buildSessionRelations(invalid)).toThrow(
      expect.objectContaining({ code: 'INVALID_SESSION_RELATIONS' }),
    )
  }
  const view = build()
  for (const options of [null, { limit: 0 }, { limit: Infinity }, { limit: 1.5 }])
    expect(() => view.page(options)).toThrow(SessionRelationsError)
  expect(view.page()).toEqual({
    sessionId: root.sessionId,
    birth: root.birth,
    source: null,
    rows: [],
    nextCursor: null,
    total: 0,
    incomplete: false,
  })
})
