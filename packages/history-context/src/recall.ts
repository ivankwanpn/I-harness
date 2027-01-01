import { ownsReader } from './reader-owner.ts'
import { scheduler } from 'node:timers/promises'
import type {
  CompletedTurn,
  HistorySelector,
  Message,
  SessionTool,
  ToolContext,
  ToolOutput,
} from '@ih-neo/contracts'
import { readPageUnits, splits, textPage } from './text-page.ts'

type Entry = {
  revision: number
  turnEnd: number
  message: Message
  tool?: string
  requestRevision?: number
  recall: boolean
}
type Field = 'text' | 'calls' | 'message'
type Owner = Pick<
  Parameters<HistorySelector>[1],
  'sessionId' | 'inputId' | 'start' | 'signal' | 'fitReason'
>
const ok = (value: unknown): ToolOutput => ({ content: JSON.stringify(value) })
const refused = (code: string, content: string): ToolOutput => ({ content, errorCode: code })
const invalid = () =>
  refused('INVALID_HISTORY_ARGUMENTS', 'Use the documented history reference, field, offset and limits.')
const missing = () =>
  refused('HISTORY_REF_UNAVAILABLE', 'The reference is outside the completed history available to this turn.')
const int = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max
const keys = (obj: Readonly<Record<string, unknown>>, allowed: string[]) =>
  Object.keys(obj).every((k) => allowed.includes(k))
function fieldText(message: Message, field: Field): string | undefined {
  if (field === 'text') return message.content
  if (field === 'message') return JSON.stringify(message)
  return message.role === 'assistant' && message.toolCalls ? JSON.stringify(message.toolCalls) : undefined
}
const num = { type: 'integer' },
  str = { type: 'string' }
const entriesPerPage = 12
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

/** Capabilities closed over a single immutable prefix. A subsequent input cannot use this handle. */
export function recallTools(turns: readonly CompletedTurn[], owner: Owner): readonly SessionTool[] {
  if (!turns.some((turn) => turn.sourceSessionId)) return sessionRecall(turns, owner)
  const grouped = new Map<string, CompletedTurn[]>()
  for (const turn of turns) {
    const id = turn.sourceSessionId ?? owner.sessionId
    const list = grouped.get(id)
    if (list) list.push(turn)
    else grouped.set(id, [turn])
  }
  const latest = turns.at(-1)!.sourceSessionId ?? owner.sessionId
  const primary = grouped.has(owner.sessionId) ? owner.sessionId : latest
  const sources = [...grouped.keys()]
  const tools = new Map([...grouped].map(([id, rows]) => [id, sessionRecall(rows, owner)]))
  return Object.freeze(
    tools.get(primary)!.map((tool, i) => ({
      ...tool,
      definition: {
        ...tool.definition,
        description:
          tool.definition.description +
          ' Revisions belong to the named source. Choose source from the returned sources to read inherited history.',
        inputSchema: {
          ...tool.definition.inputSchema,
          properties: {
            ...(tool.definition.inputSchema.properties as Record<string, unknown>),
            source: { type: 'string', description: 'Source session for these original revisions.' },
          },
        },
      },
      async execute(args: Readonly<Record<string, unknown>>, ctx: ToolContext) {
        const { source, ...rest } = args
        const selected = source ?? (rest.previous === true ? latest : primary)
        if (typeof selected !== 'string' || !tools.has(selected)) return missing()
        const result = await tools.get(selected)![i]!.execute(rest, ctx)
        if (result.errorCode) return result
        return ok({ ...JSON.parse(result.content), source: selected, sources })
      },
    })),
  )
}
function sessionRecall(turns: readonly CompletedTurn[], owner: Owner): readonly SessionTool[] {
  let sorted: Entry[] | undefined
  let byRevision: Map<number, Entry> | undefined
  function index() {
    if (sorted && byRevision) return { sorted, byRevision }
    const rows: Entry[] = []
    for (const turn of turns) {
      let names = new Map<string, string>(),
        requestRevision: number | undefined
      for (let i = 0; i < turn.messages.length; i++) {
        const message = turn.messages[i]!
        if (message.role === 'assistant') {
          names = new Map(message.toolCalls?.map((c) => [c.id, c.name]))
          requestRevision = turn.revisions[i]
        }
        const tool = message.role === 'tool' ? names.get(message.callId) : undefined
        rows.push({
          revision: turn.revisions[i]!,
          turnEnd: turn.end,
          message,
          ...(tool && { tool, requestRevision }),
          recall: tool === 'read_history' || tool === 'search_history' || tool === 'read_tool_result',
        })
      }
    }
    sorted = rows.sort((a, b) => b.revision - a.revision)
    byRevision = new Map(rows.map((r) => [r.revision, r]))
    return { sorted, byRevision }
  }
  function owned(ctx: ToolContext) {
    ctx.signal.throwIfAborted()
    return ownsReader(ctx, owner)
  }
  const compact = owner.fitReason === 'request-bytes'
  const search: SessionTool = {
    requiresLiveAdmission: false,
    effect: 'read',
    definition: {
      name: 'search_history',
      description: compact
        ? 'Find completed messages by literal query. A complete snippet is the full field. Use before=nextBefore.'
        : 'Find original completed messages by literal query, role, tool or turnEnd. Omit query to browse. A complete snippet is the full original field and can be quoted directly. Continue with before=nextBefore.',
      inputSchema: schema({
        query: str,
        before: num,
        turnEnd: num,
        limit: {
          ...num,
          minimum: 1,
          description: compact
            ? `Up to ${entriesPerPage} per page.`
            : `Maximum results wanted. Up to ${entriesPerPage} per page.`,
        },
        tool: str,
        role: { type: 'string', enum: ['user', 'assistant', 'tool'] },
      }),
    },
    async execute(args, ctx) {
      if (!owned(ctx)) return missing()
      const { query = '', before = Number.MAX_SAFE_INTEGER, turnEnd, limit = 6, tool, role } = args
      if (!int(limit, 1))
        return refused('INVALID_HISTORY_ARGUMENTS', 'limit must be a positive safe integer.')
      if (
        !keys(args, ['query', 'before', 'turnEnd', 'limit', 'tool', 'role']) ||
        typeof query !== 'string' ||
        query.length > 256 ||
        !int(before, 1) ||
        (turnEnd !== undefined && !int(turnEnd, 1)) ||
        (tool !== undefined &&
          (typeof tool !== 'string' ||
            !tool.trim() ||
            tool.length > 64 ||
            (role !== undefined && role !== 'tool'))) ||
        (role !== undefined && role !== 'user' && role !== 'assistant' && role !== 'tool')
      )
        return invalid()
      if (turnEnd !== undefined && !turns.some((t) => t.end === turnEnd)) return missing()
      const pattern = query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu') : undefined
      const matches: unknown[] = [],
        rows = index().sorted,
        pageSize = Math.min(limit, entriesPerPage)
      let last: number | undefined,
        more = false
      for (let i = 0; i < rows.length; i++) {
        if (i && i % 256 === 0) {
          await scheduler.yield()
          ctx.signal.throwIfAborted()
        }
        const row = rows[i]!
        if (
          row.revision >= before ||
          (turnEnd !== undefined && row.turnEnd !== turnEnd) ||
          (row.recall && turnEnd === undefined && tool === undefined) ||
          (role !== undefined && row.message.role !== role) ||
          (tool !== undefined && row.tool !== tool)
        )
          continue
        const m = row.message
        let field: Field = 'text',
          value = m.content,
          hit = pattern ? pattern.exec(value) : undefined
        if (pattern && !hit) {
          const calls = fieldText(m, 'calls')
          if (!calls) continue
          hit = pattern.exec(calls)
          if (!hit) continue
          value = calls
          field = 'calls'
        }
        if (matches.length === pageSize) {
          more = true
          break
        }
        const at = hit?.index ?? 0
        let offset = Math.max(0, at - 40)
        if (splits(value, offset)) offset--
        const excerpt = textPage(value, offset, 220)
        matches.push({
          revision: row.revision,
          turnEnd: row.turnEnd,
          role: m.role,
          field,
          offset,
          snippet: excerpt.text,
          totalUnits: value.length,
          complete: offset === 0 && excerpt.nextOffset === null,
          ...(row.tool && { tool: row.tool, requestRevision: row.requestRevision }),
          ...(m.role === 'tool' && m.errorCode && { errorCode: m.errorCode }),
          ...(m.role === 'assistant' && m.toolCalls && { hasCalls: true }),
        })
        last = row.revision
      }
      return ok({
        matches,
        nextBefore: more ? last : null,
        throughRevision: turns.at(-1)!.end,
        offsetUnit: 'utf16',
      })
    },
  }
  function passage(revision: number, field: Field, offset: number, limit: number) {
    const row = index().byRevision.get(revision)
    if (!row) return { error: missing() }
    const value = fieldText(row.message, field)
    if (value === undefined || offset > value.length || splits(value, offset)) return { error: invalid() }
    return {
      record: {
        revision,
        turnEnd: row.turnEnd,
        role: row.message.role,
        field,
        offset,
        offsetUnit: 'utf16',
        totalUnits: value.length,
        ...(row.tool && { tool: row.tool, requestRevision: row.requestRevision }),
        ...textPage(value, offset, limit),
        ...(row.message.role === 'tool' && row.message.errorCode && { errorCode: row.message.errorCode }),
        ...(row.message.role === 'assistant' && row.message.toolCalls && { hasCalls: true }),
      },
    }
  }
  const read: SessionTool = {
    requiresLiveAdmission: false,
    effect: 'read',
    definition: {
      name: 'read_history',
      description: compact
        ? 'Read original fields by revision, revisions or previous=true. Continue at nextIndex or nextOffset.'
        : 'Read exact original fields. Use previous=true for the completed exchange immediately before this input. Use revision or revisions for an older search hit. Continue at nextIndex or nextOffset.',
      inputSchema: schema({
        previous: {
          type: 'boolean',
          description: compact
            ? 'Last completed exchange: input, last user steering, final answer.'
            : 'Read the previous completed exchange: initial user input, last applied user steering, and final answer.',
        },
        revision: num,
        revisions: { type: 'array', items: num, minItems: 1 },
        field: { type: 'string', enum: ['text', 'calls', 'message'] },
        offset: num,
        limit: {
          ...num,
          minimum: 2,
          description: compact
            ? `UTF-16 units/record; page caps: ${readPageUnits} units, ${entriesPerPage} records.`
            : `Maximum UTF-16 units per record. A page shares ${readPageUnits} units across up to ${entriesPerPage} records.`,
        },
      }),
    },
    async execute(args, ctx) {
      if (!owned(ctx)) return missing()
      const { previous, revision, field = 'text', offset = 0, limit = 2048 } = args
      let revisions = args.revisions
      if (previous !== undefined) {
        if (previous !== true || revision !== undefined || revisions !== undefined) return invalid()
        const last = turns.at(-1)
        if (!last) return missing()
        revisions = [
          ...new Set([
            last.admitted,
            last.revisions[last.messages.findLastIndex((m) => m.role === 'user')],
            last.end,
          ]),
        ]
      }
      if (!int(limit, 2))
        return refused(
          'INVALID_HISTORY_ARGUMENTS',
          'limit must be a safe integer of at least 2 UTF-16 units.',
        )
      if (
        !keys(args, ['previous', 'revision', 'revisions', 'field', 'offset', 'limit']) ||
        !int(offset, 0) ||
        (field !== 'text' && field !== 'calls' && field !== 'message')
      )
        return invalid()
      if (revisions === undefined) {
        if (!int(revision, 1)) return invalid()
        const page = passage(revision, field, offset, Math.min(limit, readPageUnits))
        return page.error ?? ok(page.record)
      }
      if (revision !== undefined || !Array.isArray(revisions) || !revisions.length) return invalid()
      const count = Math.min(revisions.length, entriesPerPage)
      const records = []
      let remaining = readPageUnits
      for (let i = 0; i < count; i++) {
        const ref: unknown = revisions[i]
        if (!int(ref, 1)) return invalid()
        // Leave room for one whole Unicode scalar in each later passage.
        const allowance = Math.min(limit, remaining - 2 * (count - i - 1))
        const page = passage(ref, field, offset, allowance)
        if (page.error) records.push({ revision: ref, readError: page.error.errorCode })
        else {
          records.push(page.record)
          remaining -= page.record.text.length
        }
      }
      return ok({ records, nextIndex: count < revisions.length ? count : null })
    },
  }
  return Object.freeze([search, read])
}
