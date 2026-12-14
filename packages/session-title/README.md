# @ih-neo/session-title

Short, editable session titles for Node 24. All operations are synchronous and in memory. The package has no runtime dependencies, storage, model client, tools, telemetry or network access. The workspace entry is `src/index.ts`. The packed entry is `dist/index.js` with `dist/index.d.ts`.

## Default local candidate

```ts
import { localSessionTitle } from '@ih-neo/session-title'

const candidate = localSessionTitle('# 修復 IME 👩🏾‍💻\nMore context') // 修復 IME 👩🏾‍💻
```

Pass the admitted human prompt itself. Keep saved names on reopen. `localSessionTitle(text)` returns the first usable line or `undefined`, so the host can keep its own localized placeholder. It skips fenced code, common commands, paths and URLs, trims simple Markdown and terminal formatting, and collapses whitespace. Detection is heuristic. The host decides which text is safe to display. Never substitute an attachment name, tool result or other session metadata.

Titles fit **36 grapheme clusters and 256 UTF-8 bytes**. Only the local candidate may be shortened, with room for `…` and without splitting a cluster. Malformed Unicode or a local source over 65,536 UTF-16 code units yields no candidate.

## Explicit suggestion

Only create a suggestion after the user selects and confirms the exact excerpts and approves the optional model cost. The following host function keeps the transport, editing and conditional write separate.

```ts
import {
  prepareTitleSuggestion,
  type SelectedTitleText,
  type TitleChange,
  type TitleRequest,
  type TitleSnapshot,
} from '@ih-neo/session-title'

async function suggest(
  original: TitleSnapshot,
  selection: readonly SelectedTitleText[],
  signal: AbortSignal,
  readCurrent: () => Promise<TitleSnapshot>,
  complete: (input: TitleRequest, signal: AbortSignal) => Promise<string>,
  edit: (draft: string) => Promise<string | null>,
  saveIfCurrent: (change: TitleChange, signal: AbortSignal) => Promise<boolean>,
) {
  const job = prepareTitleSuggestion(original, selection, signal)
  const reply = await complete(job.request, signal)
  const draft = job.parse(reply, await readCurrent())
  const approved = await edit(draft)
  if (approved === null) return false
  return saveIfCurrent(job.change(approved, await readCurrent()), signal)
}
```

- `TitleSnapshot` is exactly `{ sessionId, birth, revision, title }`. Use stable nonempty strings for the session and its generation, a nonnegative safe integer revision, and the exact original title or `null`. Advance the revision on changes, including a rename back to the same title. Use a new birth when reusing an ID.
- `selection` is a dense array of 1–4 plain records like `{ role: 'user', type: 'text', selected: true, confirmed: true, text: '修復輸入法' }`. Extra fields, accessors, proxies, unsupported origins, empty excerpts and invalid selections fail the entire request. The host verifies authorship, admission, selection and confirmation against that snapshot. Exclude assistant text, workspace and checkpoint injections, tools, images, filenames and hidden context before preparing. The package cannot infer provenance or redact secrets inside a supplied string.
- `job.request` contains only constant `instructions` and one user message. Its `content` is a JSON array of the exact strings in order, including JSON escaping, limited to 2,048 UTF-8 bytes. Oversize selections require a new, smaller confirmation. Session identity, original title and signal remain local. The host chooses the paid route, limits tokens, checks authorization, accounts for usage and sends only this input with no tools or additional context.
- `job.parse(response, current)` accepts a complete JSON string such as `{"title":"修復 IME 👩🏾‍💻"}` up to 2,048 UTF-8 bytes with a single literal `title` key. Pass only a successful final text response. Discard partial, refused, tool or cancelled results. An invalid reply leaves the existing title intact. Render the returned draft as plain text.
- `job.change(editedTitle, current)` returns a frozen `{ expected, title }` after explicit acceptance. Drafts and edits must fit both title limits and contain one visible plain line. Ordinary spaces are normalized. There is no automatic save.
- Both operations check the optional signal and compare all four fields with the captured snapshot. Abort the attempt on dismissal, replacement or close, and drop the job. Reopen from durable state. The host must check cancellation, ownership and `expected` again **atomically with the write**. Reload on conflict. Cancellation cannot retract an already sent request or a committed write.

Failures throw `SessionTitleError` with a code-only message. Handle `INVALID_SNAPSHOT`, `INVALID_SELECTION`, `INVALID_RESPONSE`, `INVALID_TITLE`, `STALE` and `CANCELLED`. Do not retry paid work automatically.

## Pinned references

| Project | Source | Applied here |
| --- | --- | --- |
| DSH `741a7ae1` | `packages/session/session-title/src/normalize.ts` lines 21–74 and `packages/session/session-title-first-prompt-llm/src/index.ts` lines 82–96 | Local fallback, byte limits and JSON framing of human text. |
| Codex `1df7f6d4` | `codex-rs/tui/src/app/thread_title.rs` lines 34–64, 336–361 and 408–420 | Single-field reply, short display limit and cancellation on rename. |
| OpenCode `7dc1e4de` | `packages/core/src/session/title.ts` lines 59–69 and 182–194 | Recheck the title and condition the write on the session revision. |
| ZCode `82a618d4` | `apps/zcode-cli/packages/core/src/runtime/methods/session-title.ts` lines 24–32 and 314–336 | Avoid overwriting manual names after recovery or a delayed response. |
