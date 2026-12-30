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
    'Read 1–6 UTF-8 first pages by relative path. Repeats: files[duplicateOf] (0-based). Check errorCode/guidance. Continue via read_file({path,offset:nextOffset,version}).',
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
type ReadResult = Page | ReturnType<typeof failure>
type Entry = ReadResult | { path: string; duplicateOf: number }
type Reader = (args: { path: string; maxBytes: number }, signal: AbortSignal) => Promise<Page>

// Use only the reader's public error codes, never host paths or exception text.
const advice = new Map<string, [string, string]>([
  ['FILE_NOT_FOUND', ['find_files', 'Locate the file in this workspace.']],
  ['NOT_A_FILE', ['find_files', 'Select a regular file.']],
  ['FILE_CHANGED', ['read_file', 'Read the current version from the start.']],
  ['INVALID_READ_ARGUMENTS', ['read_file', 'Check the relative path.']],
  ['FILE_ACCESS_DENIED', ['stop', 'Respect the access restriction.']],
  ['WORKSPACE_PATH_DENIED', ['stop', 'Respect the workspace boundary.']],
  ['NOT_A_TEXT_FILE', ['stop', 'This file is not text.']],
  ['INVALID_TEXT_RANGE', ['stop', 'The first page is not valid UTF-8.']],
  ['FILE_TOO_LARGE', ['stop', 'The file exceeds the supported size.']],
])

function failure(path: string, code = '') {
  const hint = advice.get(code)
  const [nextAction, message] = hint ?? ['stop', 'The file could not be read safely.']
  return {
    path,
    errorCode: hint ? code : 'FILE_READ_FAILED',
    guidance: { nextAction, retrySameRequest: false, message },
  }
}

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

  // Even six static errors fit alongside 4 KiB of escaped paths. Count references
  // and guidance in the envelope; only original pages share the remaining bytes.
  let pages = 0
  const headers = files.map((file) => {
    if (!('content' in file)) return file
    pages++
    // A continuation's byte offset can't have more digits than totalBytes.
    return { ...file, content: '', nextOffset: file.totalBytes }
  })
  const remaining = RESULT_BYTES - Buffer.byteLength(JSON.stringify({ files: headers }))
  const share = Math.floor(remaining / pages)
  const bounded = files.map((file) => 'content' in file ? fitPage(file, share) : file)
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

      async function firstPage(path: string): Promise<ReadResult> {
        try {
          checkPhysicalName(path)
        } catch {
          return failure(path, 'WORKSPACE_PATH_DENIED')
        }
        try {
          return await read({ path, maxBytes: PAGE_BYTES }, signal)
        } catch (cause) {
          signal.throwIfAborted()
          if (cause instanceof Error && cause.name === 'AbortError') throw cause
          return failure(path, refusal(cause)?.errorCode)
        }
      }

      // Register the original position before awaiting I/O. Only successful
      // repeats become references; each failure retains its own guidance.
      const reads = new Map<string, { index: number; result: Promise<ReadResult> }>()
      const files = await Promise.all(paths.map(async (path, index) => {
        const first = reads.get(path)
        if (first) {
          const file = await first.result
          return 'errorCode' in file ? file : { path, duplicateOf: first.index }
        }
        const result = firstPage(path)
        reads.set(path, { index, result })
        return result
      }))
      signal.throwIfAborted()
      return encode(files)
    },
  }
}
