import type { SessionTool, ToolOutput } from '@ih-neo/contracts'
import { checkPhysicalName } from './workspace-file.ts'

const MAX_FILES = 6
// The small PTC host accepts 2048 units per string and 8 KiB per frame.
// Its handler parses the JSON; reserve 1 KiB for framing and call IDs.
const PAGE_BYTES = 2048
const MAX_PATH_UNITS = 2048
const RESULT_BYTES = 7 * 1024

export const workspaceBatchReadDefinition = Object.freeze({
  name: 'read_files',
  description:
    'Read the first UTF-8 page of 1–6 physical workspace files in order. Use relative paths with / separators. Check each errorCode. Continue with read_file using path, offset=nextOffset and version.',
  inputSchema: {
    type: 'object',
    properties: {
      paths: {
        type: 'array', minItems: 1, maxItems: MAX_FILES,
        items: { type: 'string', minLength: 1, maxLength: MAX_PATH_UNITS },
      },
    },
    required: ['paths'],
    additionalProperties: false,
  },
} as const)

type Page = { path: string; content: string; version: string; totalBytes: number; nextOffset?: number }
type Entry = Page | { path: string; errorCode: string }
type Reader = (args: { path: string; maxBytes: number }, signal: AbortSignal) => Promise<Page>

function requestedPaths(args: Readonly<Record<string, unknown>>): string[] | undefined {
  if (!args || Array.isArray(args) || !Object.hasOwn(args, 'paths') || Object.keys(args).length !== 1) return
  const { paths } = args
  if (!Array.isArray(paths) || !paths.length || paths.length > MAX_FILES) return
  const names: string[] = []
  for (const path of paths) {
    if (typeof path !== 'string' || !path || path.length > MAX_PATH_UNITS || /[\0\ud800-\udfff]/u.test(path)) return
    names.push(path)
  }
  // Reject an unrepresentable batch before I/O, including duplicate and escaped names.
  if (Buffer.byteLength(JSON.stringify(names)) > 4 * 1024) return
  return names
}

function fitPage(page: Page, budget: number): Page {
  let end = 0
  for (const scalar of page.content) {
    budget -= Buffer.byteLength(JSON.stringify(scalar)) - 2 // exclude the two enclosing quotes
    if (budget < 0) {
      const content = page.content.slice(0, end)
      return { ...page, content, nextOffset: Buffer.byteLength(content) }
    }
    end += scalar.length
  }
  return page
}

function encode(files: Entry[]): ToolOutput {
  const content = JSON.stringify({ files })
  if (Buffer.byteLength(content) <= RESULT_BYTES) return { content }

  // Budget the actual envelope, errors and metadata before sharing space among
  // successes. A continuation's byte offset can't have more digits than totalBytes.
  let pages = 0
  const headers = files.map((file) => {
    if ('errorCode' in file) return file
    pages++
    return { ...file, content: '', nextOffset: file.totalBytes }
  })
  const remaining = RESULT_BYTES - Buffer.byteLength(JSON.stringify({ files: headers }))
  const share = Math.floor(remaining / pages)
  const bounded = files.map((file) => 'errorCode' in file ? file : fitPage(file, share))
  return { content: JSON.stringify({ files: bounded }) }
}

export function batchReadTool(
  read: Reader,
  refusal: (cause: unknown) => { errorCode: string } | undefined,
): SessionTool {
  return {
    definition: workspaceBatchReadDefinition,
    effect: 'read',
    requiresLiveAdmission: false,
    concurrencySafe: true,
    async execute(args, { signal }) {
      signal.throwIfAborted()
      const paths = requestedPaths(args)
      if (!paths)
        return {
          errorCode: 'INVALID_READ_ARGUMENTS',
          content: 'Expected only paths: 1–6 nonempty relative paths, up to 4 KiB of JSON in total.',
        }

      async function firstPage(path: string): Promise<Entry> {
        try {
          checkPhysicalName(path)
        } catch {
          return { path, errorCode: 'WORKSPACE_PATH_DENIED' }
        }
        try {
          return await read({ path, maxBytes: PAGE_BYTES }, signal)
        } catch (cause) {
          signal.throwIfAborted()
          if (cause instanceof Error && cause.name === 'AbortError') throw cause
          return { path, errorCode: refusal(cause)?.errorCode ?? 'FILE_READ_FAILED' }
        }
      }

      // Only this call shares in-flight reads, including failures. Promise.all
      // preserves every input position regardless of completion order.
      const reads = new Map<string, Promise<Entry>>()
      for (const path of paths) if (!reads.has(path)) reads.set(path, firstPage(path))
      const files = await Promise.all(paths.map((path) => reads.get(path)!))
      signal.throwIfAborted()
      return encode(files)
    },
  }
}
