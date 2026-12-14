import type { ResultOwner, SessionTool } from '@ih-neo/contracts'
import type { ActiveTurnEvidenceRecord, ActiveTurnSnapshot } from './active-turn-records.ts'
import {
  evidenceTextPage,
  parseEvidenceQuery,
  type ActiveTurnEvidenceField,
  type EvidenceListQuery,
  type EvidenceReadQuery,
} from './active-turn-query.ts'
export type { ActiveTurnEvidenceField } from './active-turn-query.ts'

export const evidenceReaderName = 'read_turn_evidence'

export interface ActiveTurnEvidenceList {
  readonly step: number
  readonly fromBatch: number
  readonly throughBatch: number
  readonly cursor: number
  readonly nextCursor: number | null
  readonly records: readonly ActiveTurnEvidenceRecord[]
}

interface EvidenceTextSource {
  readonly step: number
  readonly batch: number
  readonly request: number
  readonly field: ActiveTurnEvidenceField
  readonly totalUnits: number
  readonly offsetUnit: 'utf16'
  readonly callId?: string
  readonly resultRevision?: number
  readonly tool?: string
  readonly isError?: boolean
  readonly errorCode?: string
}

export type ActiveTurnEvidenceText = EvidenceTextSource &
  (
    | { readonly found: false }
    | {
        readonly found?: true
        readonly matchOffset?: number
        readonly offset: number
        readonly text: string
        readonly nextOffset: number | null
      }
  )

const invalid = () => ({
  content:
    'Use kind=list with an inclusive batch range, or kind=read with a request revision and field. Use callId for arguments and result. Use UTF-16 pages or whole=true.',
  errorCode: 'INVALID_TURN_EVIDENCE_ARGUMENTS',
})
const unavailable = () => ({
  content: 'The requested evidence is unavailable in this live input.',
  errorCode: 'TURN_EVIDENCE_UNAVAILABLE',
})

function list(snapshot: ActiveTurnSnapshot, query: EvidenceListQuery) {
  const { fromBatch, throughBatch, cursor, limit } = query
  const last = snapshot.batches[throughBatch - 1]
  if (!last) return unavailable()
  const firstCall = snapshot.batches[fromBatch - 2]?.throughCalls ?? 0
  if (cursor >= last.throughCalls - firstCall) return unavailable()
  const start = firstCall + cursor
  const end = Math.min(last.throughCalls, start + limit)
  const response: ActiveTurnEvidenceList = {
    step: snapshot.step,
    fromBatch,
    throughBatch,
    cursor,
    nextCursor: end < last.throughCalls ? end - firstCall : null,
    records: snapshot.records.slice(start, end),
  }
  return { content: JSON.stringify(response) }
}

function read(snapshot: ActiveTurnSnapshot, query: EvidenceReadQuery) {
  const { request, field, callId } = query
  const batch = snapshot.byRequest.get(request)
  if (!batch) return unavailable()
  const call = typeof callId === 'string' ? batch.calls.get(callId) : undefined
  if (field !== 'assistant' && !call) return unavailable()
  const text = call ? (field === 'arguments' ? call.argumentsJson : call.content) : batch.assistant.content
  const page = evidenceTextPage(text, query)
  if (!page) return invalid()
  const source: EvidenceTextSource = {
    step: snapshot.step,
    batch: batch.number,
    request,
    ...call?.record,
    field,
    totalUnits: text.length,
    offsetUnit: 'utf16',
  }
  const response: ActiveTurnEvidenceText = { ...source, ...page }
  return { content: JSON.stringify(response) }
}

export function openEvidenceReader(
  owner: ResultOwner,
  current: () => ActiveTurnSnapshot | undefined,
): SessionTool {
  return {
    requiresLiveAdmission: true,
    effect: 'read',
    definition: {
      name: evidenceReaderName,
      description:
        'Read recorded evidence from this live input. List an inclusive range of batches with nextCursor. Read the original assistant text by request, or original arguments or result by request and callId. Use nextOffset for UTF-16 pages, find for a literal, or whole=true when the whole original is needed.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['kind'],
        properties: {
          kind: { enum: ['list', 'read'] },
          fromBatch: { type: 'integer', minimum: 1 },
          throughBatch: { type: 'integer', minimum: 1 },
          cursor: { type: 'integer', minimum: 0 },
          request: { type: 'integer', minimum: 1 },
          field: { enum: ['assistant', 'arguments', 'result'] },
          callId: { type: 'string', minLength: 1 },
          offset: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1, description: 'Up to 32 records or 4096 UTF-16 units.' },
          find: { type: 'string', minLength: 1, maxLength: 256 },
          whole: { type: 'boolean' },
        },
      },
    },
    async execute(args, ctx) {
      if (
        ctx.sessionId !== owner.sessionId ||
        ctx.inputId !== owner.inputId ||
        ctx.start !== owner.start ||
        ctx.signal !== owner.signal ||
        owner.signal.aborted ||
        !owner.isActive()
      )
        return unavailable()
      const snapshot = current()
      if (!snapshot) return unavailable()
      const query = parseEvidenceQuery(args)
      if (!query) return invalid()
      if (query.kind === 'list') return list(snapshot, query)
      const reply = read(snapshot, query)
      if (query.whole && !('errorCode' in reply)) return { ...reply, inline: true }
      return reply
    },
  }
}
