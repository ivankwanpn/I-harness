import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { ResultOwner, ToolResultPages, ToolOutput } from '@ih-neo/contracts'
import { readPageUnits, splits, textPage } from './text-page.ts'

// Keep a normal 16 KiB file page and its metadata inline.
const inlineBytes = 32 * 1024
/** Same threshold for live and completed tool-result views; ordinary file pages remain unchanged. */
export const isPageableToolOutput=(content:string)=>content.length>Math.floor(inlineBytes/3)&&Buffer.byteLength(content)>inlineBytes
const reader = 'read_tool_result'
const integer = (value: unknown, min: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min
const unavailable = () => ({
  content: 'No retained result is available at that revision in this live turn.',
  errorCode: 'TOOL_RESULT_UNAVAILABLE',
})
const invalid = () => ({
  content: 'Use a revision with UTF-16 offset, optional find and a limit of at least 2, or whole=true alone.',
  errorCode: 'INVALID_TOOL_RESULT_ARGUMENTS',
})

/** The journal owns the complete result. This reader borrows it for the original live claim. */
export function openToolResultPages(
  owner: ResultOwner,
  options: {
    readonly recordedRef?: (revision: number, tool: string, result: ToolOutput) => string | undefined
  } = {},
): ToolResultPages {
  const originals = new Map<
    number,
    { tool: string; content: string; contentJsonSha256: string; errorCode?: string; outputRef?: string }
  >()
  return {
    present(revision, tool, result) {
      if (tool === reader || !isPageableToolOutput(result.content)) return
      const contentJsonSha256 = createHash('sha256').update(JSON.stringify(result.content)).digest('hex')
      let outputRef: string | undefined
      if (options.recordedRef)
        try {
          outputRef = options.recordedRef(revision, tool, result)
        } catch {
          owner.signal.throwIfAborted()
        }
      originals.set(revision, {
        ...(outputRef && { outputRef }),
        tool,
        content: result.content,
        contentJsonSha256,
        errorCode: result.errorCode,
      })
      return JSON.stringify({
        excerpt: true,
        reader,
        ...(outputRef && { outputRef, historyReader: 'read_saved_output' }),
        revision,
        tool,
        totalUnits: result.content.length,
        contentJsonSha256,
        offset: 0,
        offsetUnit: 'utf16',
        ...textPage(result.content, 0, 1024),
      })
    },
    reader: {
      requiresLiveAdmission: false,
      effect: 'read',
      definition: {
        name: reader,
        description:
          'Read the original committed tool result without rerunning it. Use find for a literal, nextOffset for the next page, or whole=true only if the task needs the entire original content.',
        inputSchema: {
          type: 'object',
          required: ['revision'],
          additionalProperties: false,
          properties: {
            revision: { type: 'integer', minimum: 1 },
            whole: { type: 'boolean' },
            offset: { type: 'integer', minimum: 0 },
            find: { type: 'string', minLength: 1, maxLength: 256 },
            limit: { type: 'integer', minimum: 2, description: 'Maximum UTF-16 units. Up to 4096 per page.' },
          },
        },
      },
      async execute(args, ctx) {
        ctx.signal.throwIfAborted()
        if (
          !owner.isActive() ||
          ctx.sessionId !== owner.sessionId ||
          ctx.inputId !== owner.inputId ||
          ctx.start !== owner.start ||
          ctx.signal !== owner.signal
        )
          return unavailable()
        const { revision, offset = 0, limit = 2048, find, whole = false } = args
        if (
          Object.keys(args).some((k) => !['revision', 'offset', 'limit', 'find', 'whole'].includes(k)) ||
          typeof whole !== 'boolean' ||
          (whole && ('offset' in args || 'limit' in args || 'find' in args)) ||
          !integer(revision, 1) ||
          !integer(offset, 0) ||
          !integer(limit, 2) ||
          (find !== undefined && (typeof find !== 'string' || !find.length || find.length > 256))
        )
          return invalid()
        const record = originals.get(revision)
        if (!record) return unavailable()
        if (offset > record.content.length || splits(record.content, offset)) return invalid()
        const at = find === undefined ? offset : record.content.indexOf(find, offset)
        const source = {
          revision,
          tool: record.tool,
          totalUnits: record.content.length,
          contentJsonSha256: record.contentJsonSha256,
          ...(record.outputRef && { outputRef: record.outputRef }),
          offsetUnit: 'utf16',
          errorCode: record.errorCode,
        }
        if (at < 0) return { content: JSON.stringify({ ...source, found: false }) }
        const begin = splits(record.content, at) ? at - 1 : at
        return {
          content: JSON.stringify({
            ...source,
            offset: begin,
            ...(find !== undefined && { matchOffset: at }),
            ...textPage(
              record.content,
              begin,
              whole ? record.content.length : Math.min(limit, readPageUnits),
            ),
          }),
        }
      },
    },
  }
}
