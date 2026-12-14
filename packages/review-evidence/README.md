# @ih-neo/review-evidence

Give one read-only reviewer repeated access to **only the excerpts already authorized for that child**. The host selects and authenticates the input, owns permissions, budgets, model calls and receipts, and closes the review. This Node 24 ESM package works entirely in memory and has no runtime dependencies.

```ts
import { createReviewEvidence, type ReviewExcerpt } from '@ih-neo/review-evidence'

declare const files: readonly ReviewExcerpt[]
declare const signal: AbortSignal

const evidence = createReviewEvidence(files, signal)
try {
  const selections = evidence.list()
  const page = evidence.search({ query: 'parse(', limit: 2 })
  const hit = page.matches[0]
  if (hit) {
    const part = evidence.read({ id: hit.id, offset: hit.offset, maxBytes: 256 })
    if (part.nextOffset !== undefined) evidence.read({ id: hit.id, offset: part.nextOffset })
  }
  if (page.nextCursor) evidence.search({ query: 'parse(', cursor: page.nextCursor })
} finally {
  evidence.dispose()
}
```

## Public contract

`createReviewEvidence(files, signal?)` copies a dense array of plain `{ id, source: { path, version, offset, bytes, totalBytes }, content }` records. Each unique ID identifies a single selection. Multiple selections can reference the same relative path and version. The host supplies the IDs and versions and verifies provenance. Construction checks the UTF-8 length, well-formed Unicode, safe integer ranges and containment in the stated file. Extra keys, accessors and proxies are rejected.

All coordinates are **zero-based UTF-8 bytes in the original file**. Every read and match keeps the original `{ id, source }` and adds `{ offset, bytes, content }` for the exact returned span. The authorized interval is `[source.offset, source.offset + source.bytes)`. The file's `totalBytes` is metadata only. Results are frozen.

| Operation | Behavior |
| --- | --- |
| `list()` | Returns all selected `{ id, source }` records in input order, without content. |
| `read({ id, offset?, maxBytes? })` | Starts at the selection's beginning by default. Returns up to 16,384 bytes by default, with `maxBytes` from 1 to 65,536. Stops before a partial character or at the selection end. Only returns `nextOffset` when selected bytes remain. An empty selection is readable at its own start. |
| `search({ query, id?, cursor?, limit? })` | Searches each eligible selection independently, in input order. Matches are case-sensitive, literal, non-overlapping and can span newlines. The query occupies 1–1,024 UTF-8 bytes. Returns `{ matches, nextCursor? }` with up to 16 matches by default, adjustable from 1 to 32. Each match contains just the matching text. |
| `dispose()` | Revokes the whole view, clears its snapshot and removes the abort listener. Safe to repeat. |

A search cursor is the `{ id, offset }` of the next unreturned match. Repeat the query and any ID filter when continuing. Each request validates the position against its own selection scope. An omitted ID searches all excerpts in this view. To narrow authority, dispose the view and create a new one with only the remaining grants.

Operations are synchronous. Pass the child's abort signal for cancellation before creation or between calls. Keep `dispose` with the host, revoke on permission loss and dispose in `finally`. Already returned data remains with the caller. The host limits the input snapshot and the serialized tool response budget. The package sets no call-count limit.

Handle `ReviewEvidenceError.code` as `INVALID_EVIDENCE`, `INVALID_REQUEST`, `UNKNOWN_SOURCE`, `INVALID_RANGE`, `CANCELLED` or `DISPOSED`. An invalid range includes a start outside the selection, a start inside a UTF-8 character or a page too small for its first character. A budget of at least four bytes always fits one Unicode scalar.

## Model tools

`createReviewTools(evidence: ReviewEvidence)` binds two tools to the existing view. Pass the frozen `definitions` array of `{ name, description, inputSchema }` to the model. Call `execute(name: string, args: unknown): string` with the decoded argument object. On success, use its JSON string directly as the tool result.

```ts
import { createReviewTools, type ReviewEvidence } from '@ih-neo/review-evidence'

declare const evidence: ReviewEvidence
const { definitions, execute } = createReviewTools(evidence)
const searchResult = execute('review_search', { query: 'parse(', limit: 2 })
const { matches, nextCursor } = JSON.parse(searchResult)
if (matches.length) {
  const { id, offset, bytes } = matches[0]
  const readResult = execute('review_read', { id, offset, maxBytes: bytes })
}
if (nextCursor) execute('review_search', { query: 'parse(', limit: 2, cursor: nextCursor })
```

| Tool and accepted arguments | JSON result |
| --- | --- |
| `review_read({ id, offset?, maxBytes? })` | `{ id, offset, bytes, content, nextOffset? }`. Pass `nextOffset` as `offset` with the same ID. |
| `review_search({ query, id?, cursor?, limit? })` | `{ matches: [{ id, offset, bytes }], nextCursor? }`. Pass `nextCursor` as `cursor` with the same query and ID filter. |

The same byte limits, defaults and selection checks as `read` and `search` apply. Offsets are absolute zero-based UTF-8 byte positions, including inside the cursor. A cursor is a position within the grant. It carries no query or authorization. The final page omits the continuation field. Query validation counts UTF-8 bytes even when a string satisfies the schema's character limit.

Definitions contain no selection data. Results omit source metadata and search returns locations only. Use short, opaque IDs because each hit includes its ID. The host still budgets serialized bytes, including JSON escaping. Only the host retains `list` and `dispose`.

Failures throw `ReviewEvidenceError` synchronously. The built-in view reports just the code in the message, without echoing arguments or abort reasons.

| Code | Cause |
| --- | --- |
| `INVALID_REQUEST` | Unknown tool, invalid argument object, extra field (including in a cursor), invalid ID syntax, query or page size. |
| `UNKNOWN_SOURCE` | The ID is outside the view or the cursor names a different selection from the ID filter. |
| `INVALID_RANGE` | An invalid byte position or insufficient room for the first character. |
| `CANCELLED` / `DISPOSED` | The host aborted or closed the view. Retained tools and cursors cannot resume it. |

## Pinned implementation references

| Project and commit | Source | Decision |
| --- | --- | --- |
| DSH `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90` | `packages/fs/tool-fs/src/read.ts` lines 56–61, 161–168 | Keep validated page limits. Use the granted ID and absolute byte range in place of path resolution and line windows. |
| Pi `8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2` | `packages/coding-agent/src/core/tools/read.ts` lines 229–245 and `grep.ts` lines 82–93, 150–167 | Pair each named tool with a schema and execution over injected operations. Keep bounded literal search over the captured bytes, with no process, regex or glob. |
| OpenCode `7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385` | `packages/core/src/tool/plugin/read.ts` lines 411–436 and `packages/core/src/tool/plugin/grep.ts` lines 45–74 | Keep explicit continuation and whole matches. Page through long lines at UTF-8 boundaries and reject out-of-range starts to preserve the grant. |

The workspace entry is `src/index.ts`. The packed entry exposes `dist/index.js` and `dist/index.d.ts`. The synthetic Vitest suites use the public entry. `test/review-tools.test.mjs` measures and round-trips the JSON tool fields for Chat, Responses, Messages, Gemini and Bedrock. The host verifies the actual adapters.
