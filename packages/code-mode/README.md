# @ih-neo/code-mode

Run a small, ordered data flow of read-only tools in one request. For example, a search can supply the file, version and byte offset for the next read. The package validates data, requests a decision for each resolved call and keeps a complete in-memory report. It has no runtime dependencies, model client, script interpreter, process launcher or I/O.

Import from `@ih-neo/code-mode` on Node 24. The workspace entry is `src/index.ts`. The packed ESM entry and types are `dist/index.js` and `dist/index.d.ts`.

## Host entry

```ts
import {
  createCodeMode, previewCodeModeRun, type CodeModeHost, type CodeModeTool,
} from '@ih-neo/code-mode'

// Bind both callbacks to the same live request, authority and tool registry.
declare const authorize: CodeModeHost['authorize']
declare const dispatch: CodeModeTool['execute']
declare const signal: AbortSignal

const mode = createCodeMode({
  authorize,
  tools: [
    { name: 'search_text', effect: 'read', execute: dispatch },
    { name: 'read_file', effect: 'read', execute: dispatch },
  ],
})

const plan = mode.preview({
  steps: [
    { id: 'hit', tool: 'search_text', args: { pattern: 'parseConfig', limit: 1 } },
    {
      id: 'page', tool: 'read_file',
      args: {
        path: { $ref: 'hit', path: ['matches', 0, 'path'] },
        version: { $ref: 'hit', path: ['matches', 0, 'version'] },
        offset: { $ref: 'hit', path: ['matches', 0, 'offset'] },
        maxBytes: 4096,
      },
    },
  ],
})

const report = await mode.run(plan, signal)
const rows = previewCodeModeRun(report, 256)
if (report.status === 'completed') {
  const page = JSON.parse(report.results.page!.content)
  // Use page.content and page.version from the original read.
}
```

For a proposal, also pass `revision: { $ref: 'hit', path: ['revision'] }` to `read_file`. In a working tree, omit that argument. A search with no hits remains in the report and the unresolved read stops before approval.

## Authority and execution

- `createCodeMode({ tools, authorize })` snapshots the exact grants for one scope. Each entry has only `{ name, effect: 'read', execute }`. Provide the intersection of the host's current allowlist, available tools and the names below. Duplicate, unknown, unclassified or non-read grants fail with `INVALID_HOST`. No tool is built in or discovered automatically.
- **There is no default step-count limit.** A host can opt into a per-plan limit with `createCodeMode({ tools, authorize, maxSteps: 40 })`. Supply a positive safe integer or omit the option. The plan cannot set or override it. Both preview and execution reject the entire over-limit plan with `STEP_LIMIT_EXCEEDED` before any approval or dispatch. The zero-based `stepIndex` identifies the first excess step. The limit is independent of earlier runs.
- `mode.preview(input)` validates the entire plan and returns a frozen copy without invoking either callback. `mode.run(input, signal?)` repeats that check before starting. Pass the previewed copy to run the reviewed input. Invalid declarations throw or reject with `CodeModeError.code` and a zero-based `stepIndex` when applicable.
- `authorize(call, signal)` is mandatory for **each** frozen `{ id, tool, args }` after resolving references. The host checks current policy, live admission, exact arguments, paths, grants, versions, budgets and every required human decision. Only the exact string `'allow'` can dispatch. Return `'deny'` on refusal. An outer approval or an earlier step cannot approve the next read.
- `execute(call, signal)` receives the same object and signal. Bind the registered handler to the existing authorized operation. Enforce any revocation at dispatch. Never accept handlers, policy or preapproved results from the plan. Both callbacks may return synchronously or via a Promise. The host owns the actual tool implementation, schemas, I/O, cancellation cleanup and durable receipts. It must assign operation identities scoped to the request and run.
- Return exactly `{ content: string, errorCode?: string }` from the host. Preserve the original text and any tool error code. When adapting a richer tool reply, keep transport hints in the host and surface every failure as an error code or a thrown error. A code starts with an ASCII letter and has up to 95 more ASCII letters, digits, underscores, dots or hyphens. Each well-formed UTF-8 result is limited to 1 MiB.

## Closed plan format

The only top-level key is `steps`, a nonempty dense array of plain `{ id, tool, args }` objects. Step IDs are unique. IDs and field segments match `[A-Za-z_][A-Za-z0-9_-]{0,63}`, excluding `prototype` and Object prototype names. The compact JSON plan and each resolved argument object are limited to 65,536 UTF-8 bytes each. Validation checks the plan size incrementally and rejects oversized input in full. No steps are truncated. Extra keys, accessors, proxies and sparse arrays are rejected.

| Tool | Required arguments | Optional arguments |
| --- | --- | --- |
| `find_files` | — | `query`, `cursor`, `limit` |
| `list_directory` | — | `path`, `offset`, `limit`, `revision` |
| `search_text` | `pattern` | `regex`, `caseSensitive`, `glob`, `limit`, `cursor` |
| `read_file` | `path` | `offset`, `maxBytes`, `version`, `revision`, `inline` |
| `review_search` | `query` | `id`, `cursor`, `limit` |
| `review_read` | `id` | `offset`, `maxBytes` |

Each argument is a literal or a single `{ $ref: earlierStepId, path: [...] }`. The path has 1–16 segments. Strings select own object fields and nonnegative safe integers select zero-based array items in the earlier success's **original JSON content**. A plain-text result is still available by ID. Strings are never interpolated. Values from tools cannot introduce another reference or change the tool name.

Within a run, the first reference to a result decodes its JSON once. Only requested scalar fields, cursors and validation outcomes are carried forward. The decoded tree is released and any invalid selection fails at its own step. Full reports still retain every original reply and resolved call. The host should budget for their combined size when storing or displaying long runs.

`offset`, `maxBytes` and `limit` require nonnegative safe integers. `regex`, `caseSensitive` and `inline` require booleans. A `review_search` cursor is a whole `{ id: string, offset: number }`, which can come from `nextCursor`. Other fields require well-formed strings. Host tools enforce their own narrower ranges, file scopes and source-specific restrictions.

## Reports and reopening

`report.status` is `completed`, `failed`, `denied` or `cancelled`. Every declared step has a record in order with its template, `resolvedArgs` when available, `dispatched`, `status` and an optional `code`. The first failure stops execution. All later records are `skipped`. A wrong or missing selector fails with `INVALID_ARGUMENTS` or `REFERENCE_UNAVAILABLE`. An unavailable decision, thrown callback or malformed output cannot produce a success.

`report.results[id]` contains only genuine validated replies, including a tool's own error response. An approval denial, exception or cancelled wait creates no reply. Cancellation stops the wait, detaches its abort listener and ignores late settlements. The `dispatched` flag records whether execution already began. The host remains responsible for stopping any outstanding work.

`previewCodeModeRun(report, maxBytes = 512)` returns frozen rows with identifiers, status, dispatch flag, code and optional `output: { text, bytes, truncated }`. The limit is 0–65,536 bytes per row. Text ends on a UTF-8 boundary. Treat it as untrusted plain text. The full report can contain private arguments and results. The host controls access, redaction and retention.

To reopen, deserialize an authenticated JSON report and pass it to `previewCodeModeRun`. Display requires no live authority. Reports cannot be executed. Running a saved **plan** starts at step one with the new host's grants, decisions and results. There is no implicit replay, retry or approval cache.

## Local implementation references

| Pinned project | Source | Adaptation |
| --- | --- | --- |
| OpenCode `7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385` | `packages/core/src/codemode/tool.ts` lines 743–816, 866–889 | Keep individual call identities, host permission checks and ordered records. Restrict inputs to data. |
| DSH `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90` | `packages/core/tool-registry-ptc/src/ptc.ts` lines 140–158, 552–575, 603–652 and `packages/core/tools/src/batch.ts` lines 58–102 | Separate logged data from host dispatch, propagate cancellation and preserve prior outcomes. Execute sequentially so a failed dependency prevents all later dispatches. |

The Vitest suites import the public package entry and use only synthetic in-memory data.
