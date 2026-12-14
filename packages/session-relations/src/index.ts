import { createHash } from 'node:crypto'

export interface SessionRelationIdentity {
  readonly sessionId: string
  readonly birth: string
  readonly title?: string
  /** The creation time from the native generation's first receipt. */
  readonly createdAt?: string
}

export interface SessionForkCut {
  readonly sourceAnchor: string
  readonly boundary: 'before' | 'through'
  readonly sourceInputId?: string
}

export interface SessionForkRelation extends SessionForkCut {
  readonly sourceSessionId: string
  readonly sourceBirth: string
}

export interface SessionRelationSession extends SessionRelationIdentity {
  readonly fork?: SessionForkRelation
}

export interface SessionRelationChild extends SessionRelationSession {
  /** The host verified the child generation and its explicit fork metadata. */
  readonly verified?: boolean
}

const reviewStatuses = [
  'accepted',
  'running',
  'output',
  'draining',
  'completed',
  'failed',
  'stopped',
  'incomplete',
  'unconfirmed',
] as const
const reviewTriggers = ['operator', 'approved-tool', 'approval-review', 'goal-review'] as const
export type SessionReviewStatus = (typeof reviewStatuses)[number]
export type SessionReviewTrigger = (typeof reviewTriggers)[number]

export type SessionReviewEvidence =
  | {
      readonly kind: 'proposal'
      readonly revision: string
      /** The host's comparison with the current proposal revision. */
      readonly comparison: 'same' | 'different' | 'unknown'
    }
  | { readonly kind: 'workspace' }

export interface SessionReviewRelation {
  readonly kind?: 'review'
  readonly jobId: string
  readonly parentSessionId: string
  readonly parentBirth: string
  readonly verified: boolean
  readonly readOnly: boolean
  readonly status: SessionReviewStatus
  readonly trigger: SessionReviewTrigger
  readonly relatedInputId?: string
  /** The creation time from the native job's first receipt. */
  readonly createdAt?: string
  readonly relatedAnchor?: string
  /** The host verified the approved tool call against the parent journal. */
  readonly relatedAnchorVerified?: boolean
  readonly evidence?: SessionReviewEvidence
}

export interface SessionRelationsInput {
  readonly root: SessionRelationSession
  /** Supply this identity after verifying the root's source generation and recorded cut. */
  readonly source?: SessionRelationIdentity
  readonly children: readonly SessionRelationChild[]
  readonly reviews: readonly SessionReviewRelation[]
  readonly incomplete?: boolean
}

export interface SessionForkRow extends SessionRelationIdentity, SessionForkCut {
  readonly kind: 'fork'
}

export interface SessionReviewRow {
  readonly kind: 'review'
  readonly jobId: string
  readonly status: SessionReviewStatus
  readonly trigger: SessionReviewTrigger
  readonly relatedInputId?: string
  readonly createdAt?: string
  readonly relatedAnchor?: string
  readonly evidence?: SessionReviewEvidence
}

export type SessionRelationRow = SessionForkRow | SessionReviewRow
export type SessionRelationSource = SessionForkRow | { readonly kind: 'unavailable' } | null

export interface SessionRelationsPage {
  readonly sessionId: string
  readonly birth: string
  readonly source: SessionRelationSource
  readonly rows: readonly SessionRelationRow[]
  readonly nextCursor: string | null
  readonly total: number
  readonly incomplete: boolean
}

export interface SessionRelationsPageOptions {
  readonly cursor?: string
  readonly limit?: number
}

export interface SessionRelations {
  page(options?: SessionRelationsPageOptions): SessionRelationsPage
}

export class SessionRelationsError extends Error {
  readonly code: 'INVALID_SESSION_RELATIONS' | 'INVALID_RELATIONS_CURSOR' | 'STALE_RELATIONS_CURSOR'

  constructor(code: SessionRelationsError['code'], message: string) {
    super(message)
    this.name = 'SessionRelationsError'
    this.code = code
  }
}

const birthPattern = /^[a-f0-9]{64}$/
const proposalRevisionPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const anchorPattern = /^(0|[1-9][0-9]{0,15})\.([a-f0-9]{64})$/
const cursorPattern = /^sr1\.([a-f0-9]{64})\.([1-9][0-9]{0,15})\.([a-f0-9]{64})$/
const unavailableSource = Object.freeze({ kind: 'unavailable' as const })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value)
const birth = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 64 && birthPattern.test(value)

function isAnchor(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = anchorPattern.exec(value)
  return match !== null && match[0] === value && Number.isSafeInteger(Number(match[1]))
}

function nativeCreatedAt(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length !== 24) return
  const stamp = new Date(value)
  if (!Number.isNaN(stamp.getTime()) && stamp.toISOString() === value) return value
}

function identity(value: unknown): SessionRelationIdentity | undefined {
  if (!isRecord(value)) return
  const { sessionId, birth: digest, title } = value
  if (!identifier(sessionId) || !birth(digest) || (title !== undefined && typeof title !== 'string')) return
  const createdAt = nativeCreatedAt(value.createdAt)
  return { sessionId, birth: digest, ...(title !== undefined && { title }), ...(createdAt && { createdAt }) }
}

function forkRelation(value: unknown): SessionForkRelation | undefined {
  if (!isRecord(value)) return
  const { sourceSessionId, sourceBirth, sourceAnchor, boundary, sourceInputId } = value
  if (
    !identifier(sourceSessionId) ||
    !birth(sourceBirth) ||
    !isAnchor(sourceAnchor) ||
    (boundary !== 'before' && boundary !== 'through') ||
    (sourceInputId !== undefined && !identifier(sourceInputId)) ||
    (sourceAnchor.startsWith('0.') &&
      (sourceAnchor !== '0.' + sourceBirth || boundary !== 'through' || sourceInputId !== undefined))
  )
    return
  return { sourceSessionId, sourceBirth, sourceAnchor, boundary, sourceInputId }
}

function matches(value: SessionRelationIdentity, id: unknown, generation: unknown) {
  return value.sessionId === id && value.birth === generation
}

function forkRow(session: SessionRelationIdentity, fork: SessionForkRelation): SessionForkRow {
  const { sourceAnchor, boundary, sourceInputId } = fork
  return Object.freeze({
    kind: 'fork',
    ...session,
    sourceAnchor,
    boundary,
    ...(sourceInputId !== undefined && { sourceInputId }),
  })
}

function sourceRow(
  root: SessionRelationIdentity,
  fork: SessionForkRelation | undefined,
  source: unknown,
): SessionRelationSource {
  if (
    !fork ||
    fork.sourceSessionId === root.sessionId ||
    !isRecord(source) ||
    source.sessionId !== fork.sourceSessionId ||
    source.birth !== fork.sourceBirth
  )
    return unavailableSource
  const parent = identity(source)
  return parent ? forkRow(parent, fork) : unavailableSource
}

function childRow(root: SessionRelationIdentity, rootFork: SessionForkRelation | undefined, value: unknown) {
  if (!isRecord(value) || value.verified !== true) return
  const fork = forkRelation(value.fork)
  if (!fork || !matches(root, fork.sourceSessionId, fork.sourceBirth)) return
  const child = identity(value)
  if (
    !child ||
    child.sessionId === root.sessionId ||
    (rootFork && matches(child, rootFork.sourceSessionId, rootFork.sourceBirth))
  )
    return
  return forkRow(child, fork)
}

function reviewEvidence(value: unknown): SessionReviewEvidence | undefined {
  if (!isRecord(value)) return
  if (value.kind === 'workspace') return Object.freeze({ kind: 'workspace' })
  const { kind, revision, comparison } = value
  if (
    kind !== 'proposal' ||
    typeof revision !== 'string' ||
    !proposalRevisionPattern.test(revision) ||
    (comparison !== 'same' && comparison !== 'different' && comparison !== 'unknown')
  )
    return
  return Object.freeze({ kind, revision, comparison })
}

function reviewRow(root: SessionRelationIdentity, value: unknown): SessionReviewRow | undefined {
  if (!isRecord(value) || !matches(root, value.parentSessionId, value.parentBirth)) return
  if (
    value.verified !== true ||
    value.readOnly !== true ||
    (value.kind !== undefined && value.kind !== 'review')
  )
    return
  const { jobId, relatedInputId } = value
  const status = reviewStatuses.find((known) => known === value.status)
  const trigger = reviewTriggers.find((known) => known === value.trigger)
  if (
    !identifier(jobId) ||
    status === undefined ||
    trigger === undefined ||
    (relatedInputId !== undefined && !identifier(relatedInputId))
  )
    return
  const createdAt = nativeCreatedAt(value.createdAt)
  const { relatedAnchor, relatedAnchorVerified } = value
  const hasAnchor =
    trigger === 'approved-tool' &&
    relatedAnchorVerified === true &&
    isAnchor(relatedAnchor) &&
    !relatedAnchor.startsWith('0.')
  const evidence = reviewEvidence(value.evidence)
  return Object.freeze({
    kind: 'review',
    jobId,
    status,
    trigger,
    ...(relatedInputId !== undefined && { relatedInputId }),
    ...(createdAt && { createdAt }),
    ...(hasAnchor && { relatedAnchor }),
    ...(evidence && { evidence }),
  })
}

function rowId(row: SessionRelationRow) {
  return row.kind === 'fork' ? row.sessionId : row.jobId
}

function isCurrentProposal(row: SessionReviewRow) {
  return row.evidence?.kind === 'proposal' && row.evidence.comparison === 'same'
}

function collectRows(
  input: SessionRelationsInput,
  root: SessionRelationIdentity,
  rootFork?: SessionForkRelation,
) {
  const rowsById = new Map<string, SessionRelationRow | null>()
  let incomplete = input.incomplete ?? false
  function add(row: SessionRelationRow | undefined) {
    if (!row) return
    const key = row.kind + ':' + rowId(row)
    const prior = rowsById.get(key)
    if (prior === undefined) {
      rowsById.set(key, row)
      return
    }
    if (prior === null) return
    const { createdAt: priorDate, ...priorFields } = prior
    const { createdAt: date, ...fields } = row
    if ((priorDate && date && priorDate !== date) || JSON.stringify(priorFields) !== JSON.stringify(fields)) {
      rowsById.set(key, null)
      incomplete = true
    } else if (!priorDate && date) {
      rowsById.set(key, row)
    }
  }
  for (const child of input.children) add(childRow(root, rootFork, child))
  for (const review of input.reviews) add(reviewRow(root, review))
  const rows = [...rowsById.values()]
    .filter((row) => row !== null)
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'fork' ? -1 : 1
      if (a.kind === 'review' && b.kind === 'review') {
        const aCurrent = isCurrentProposal(a)
        const bCurrent = isCurrentProposal(b)
        if (aCurrent !== bCurrent) return aCurrent ? -1 : 1
      }
      if (a.createdAt !== b.createdAt) {
        if (a.createdAt === undefined) return 1
        if (b.createdAt === undefined) return -1
        return a.createdAt > b.createdAt ? -1 : 1
      }
      const aId = rowId(a)
      const bId = rowId(b)
      return aId === bId ? 0 : aId < bId ? -1 : 1
    })
  return { rows, incomplete }
}

const invalid = () =>
  new SessionRelationsError('INVALID_SESSION_RELATIONS', 'Invalid session relations input.')
const invalidCursor = () =>
  new SessionRelationsError('INVALID_RELATIONS_CURSOR', 'Invalid session relations cursor.')

/** Build a snapshot from host-verified evidence. Only public relation fields survive projection. */
export function buildSessionRelations(input: SessionRelationsInput): SessionRelations {
  if (!isRecord(input)) throw invalid()
  const root = identity(input.root)
  if (
    !root ||
    !Array.isArray(input.children) ||
    !Array.isArray(input.reviews) ||
    (input.incomplete !== undefined && typeof input.incomplete !== 'boolean')
  )
    throw invalid()
  const { sessionId, birth: generation } = root
  const rawFork = input.root.fork
  const rootFork = forkRelation(rawFork)
  const source = rawFork === undefined ? null : sourceRow(root, rootFork, input.source)
  const { rows, incomplete } = collectRows(input, root, rootFork)
  const snapshot = createHash('sha256').update(
    JSON.stringify(['session-relations/v1', sessionId, generation, source, incomplete]),
  )
  for (const row of rows) snapshot.update('\n').update(JSON.stringify(row))
  const snapshotDigest = snapshot.digest('hex')

  function cursorAt(position: number) {
    const last = rows[position - 1]!
    const digest = createHash('sha256')
      .update(JSON.stringify([snapshotDigest, position, last]))
      .digest('hex')
    return 'sr1.' + snapshotDigest + '.' + position + '.' + digest
  }

  return Object.freeze({
    page(options: SessionRelationsPageOptions = {}): SessionRelationsPage {
      if (!isRecord(options)) throw invalid()
      const { cursor, limit = 50 } = options
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) throw invalid()
      let from = 0
      if (cursor !== undefined) {
        const match = typeof cursor === 'string' ? cursorPattern.exec(cursor) : null
        if (!match || match[0] !== cursor || !Number.isSafeInteger(Number(match[2]))) throw invalidCursor()
        if (match[1] !== snapshotDigest)
          throw new SessionRelationsError(
            'STALE_RELATIONS_CURSOR',
            'Session relations changed. Start at the first page.',
          )
        from = Number(match[2])
        if (from >= rows.length || cursorAt(from) !== cursor) throw invalidCursor()
      }
      const end = from + Math.min(limit, rows.length - from)
      return Object.freeze({
        sessionId,
        birth: generation,
        source,
        rows: Object.freeze(rows.slice(from, end)),
        nextCursor: end < rows.length ? cursorAt(end) : null,
        total: rows.length,
        incomplete,
      })
    },
  })
}
