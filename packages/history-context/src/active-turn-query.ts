import { integer } from './active-turn-records.ts'
import { readPageUnits, splits, textPage } from './text-page.ts'

export type ActiveTurnEvidenceField = 'assistant' | 'arguments' | 'result'

export type TurnEvidenceQuery =
  | {
      readonly kind: 'list'
      readonly fromBatch: number
      readonly throughBatch: number
      readonly cursor?: number
      readonly limit?: number
    }
  | {
      readonly kind: 'read'
      readonly request: number
      readonly field: ActiveTurnEvidenceField
      readonly callId?: string
      readonly offset?: number
      readonly limit?: number
      readonly find?: string
      readonly whole?: boolean
    }

export type EvidenceListQuery = Required<Extract<TurnEvidenceQuery, { kind: 'list' }>>
export type EvidenceReadQuery = Extract<TurnEvidenceQuery, { kind: 'read' }> & {
  readonly offset: number
  readonly limit: number
  readonly whole: boolean
}

const listKeys = new Set(['kind', 'fromBatch', 'throughBatch', 'cursor', 'limit'])
const readKeys = new Set(['kind', 'request', 'field', 'callId', 'offset', 'limit', 'find', 'whole'])

export function parseEvidenceQuery(value: unknown): EvidenceListQuery | EvidenceReadQuery | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const args = value as Readonly<Record<string, unknown>>
  if (args.kind === 'list') {
    const { fromBatch, throughBatch, cursor = 0, limit = 12 } = args
    if (
      Object.keys(args).some((key) => !listKeys.has(key)) ||
      !integer(fromBatch, 1) ||
      !integer(throughBatch, fromBatch) ||
      !integer(cursor, 0) ||
      !integer(limit, 1)
    )
      return
    return { kind: 'list', fromBatch, throughBatch, cursor, limit: Math.min(limit, 32) }
  }
  if (args.kind !== 'read') return
  const { request, field, callId, offset = 0, limit = 2048, find, whole = false } = args
  if (
    Object.keys(args).some((key) => !readKeys.has(key)) ||
    !integer(request, 1) ||
    (field !== 'assistant' && field !== 'arguments' && field !== 'result') ||
    (field === 'assistant' ? 'callId' in args : typeof callId !== 'string' || !callId.trim()) ||
    typeof whole !== 'boolean' ||
    (whole && ('offset' in args || 'limit' in args || 'find' in args)) ||
    !integer(offset, 0) ||
    !integer(limit, 2) ||
    (find !== undefined && (typeof find !== 'string' || !find.length || find.length > 256))
  )
    return
  return {
    kind: 'read',
    request,
    field,
    offset,
    limit: Math.min(limit, readPageUnits),
    whole,
    find,
    ...(typeof callId === 'string' && { callId }),
  }
}

function matchAt(text: string, find: string, offset: number) {
  let at = text.indexOf(find, offset)
  while (at >= 0 && (splits(text, at) || splits(text, at + find.length))) {
    at = text.indexOf(find, at + 1)
  }
  return at
}

export function evidenceTextPage(text: string, { offset, limit, whole, find }: EvidenceReadQuery) {
  if (offset > text.length || splits(text, offset)) return
  const at = find === undefined ? offset : matchAt(text, find, offset)
  if (at < 0) return { found: false as const }
  return {
    offset: at,
    ...(find !== undefined && { found: true as const, matchOffset: at }),
    ...textPage(text, at, whole ? text.length : limit),
  }
}
