# @ih-neo/session-todos

An ordered task list for each coding-agent session. The package validates changes and coordinates optimistic writes and retries through the host’s storage adapter.

```ts
import { createSessionTodos } from '@ih-neo/session-todos'
import type { TodoStore } from '@ih-neo/session-todos'

function startPlan(store: TodoStore, sessionId: string, operationId: string) {
  return createSessionTodos(store).update(sessionId, {
    operationId,
    expectedRevision: 0,
    changes: [
      { type: 'add', id: 'inspect', content: 'Inspect the current behavior', status: 'in_progress' },
      { type: 'add', id: 'verify', content: 'Verify the fix' },
    ],
  })
}
```

## Task contract

- `createSessionTodos(store)` returns a service with `read(sessionId)` and `update(sessionId, request)`. Use the revision from `read` for edits. A new session reads as `{ sessionId, revision: 0, items: [] }`. Clearing a list advances its revision and returns an empty array.
- A `TodoItem` has `id`, `content`, and `status`. Status is `pending`, `in_progress`, or `completed`. The host can guide how many items are worked on at once. IDs are non-empty strings with no surrounding whitespace, scoped to the list. Content is trimmed and must contain text. Distinct items may have the same content.
- `TodoUpdateRequest` carries `operationId`, `expectedRevision`, and a non-empty ordered batch of `TodoChange` objects. `add` takes an ID and content, defaults to `pending`, and appends. `edit` takes an existing ID and at least one of content or status. It preserves position and can reopen an item. `remove` takes an existing ID and handles cancellation. `clear` takes no fields. Each change uses the list produced by the preceding change. The service validates the request shape before checking the revision and validates changes against the list before writing. Each accepted batch advances the revision once, including a clear on an already empty list.
- `applyTodoChanges(items, changes)` runs the same ordered validation and transition in memory. It returns a fresh array and fresh item objects.

## Durable adapter

Implement `TodoStore` with plain JSON-compatible DTOs:

| Call | Adapter contract |
| --- | --- |
| `load(sessionId, operationId?) → Promise<TodoLoad>` | Return `{ snapshot?, receipt? }` from one consistent committed view of the session. An absent snapshot represents a new session. Supply a receipt only for the requested operation ID when it exists. |
| `commit({ expectedRevision, snapshot, receipt }) → Promise<boolean>` | Atomically compare the current session revision to `expectedRevision` and persist the supplied snapshot and receipt. Return `true` after both are durable and visible to a subsequent load. Return `false` if the revision differs. Propagate I/O failures. |

The host supplies the authorized session ID and a stable operation ID for each logical write. Each receipt is `{ sessionId, request }`, where `request` is the normalized request. Store receipts by session and operation ID. Retain them for as long as the host promises retries. Keep revisions monotonic for the session, including when its list is cleared, and serialize concurrent commits to the same session. After an ambiguous I/O failure, retry with the same operation ID, expected revision, and changes.

| Update status | Meaning |
| --- | --- |
| `applied` | This call committed the batch. |
| `replayed` | The same normalized request already committed. No second commit occurs. |
| `conflict` | The revision changed and there is no receipt for this request. Read or use the returned snapshot before deciding on a new request. |
| `operation-id-reused` | The operation ID has a receipt for a different request, including a different expected revision. |

Every result contains the latest snapshot observed by that call. Applied and replayed results also contain `committedRevision`, which may precede the snapshot when other edits have landed. Receipt matching disregards object key order, surrounding content whitespace, and the implicit `pending` default. Batch order is significant. The service checks a success acknowledgement against a subsequent load and rejects mismatched scope, a receipt ahead of its snapshot, or a missing or mismatched receipt after an acknowledged commit. The host is responsible for session authorization, adapter atomicity, and retention. A retry with a discarded receipt will conflict once the revision has advanced. The package supplies no storage implementation or model-tool schema.

## References

- OpenCode v2.4.2 shows a compact model tool and uses a fourth `cancelled` status. Neo keeps a compact item shape and uses explicit removal for cancellation. [Tool implementation](https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/packages/core/src/tool/plugin/todo.ts)
- DSH v0.2.2-alpha.2 validates trimmed task text, uses three statuses, and projects whole-list writes from session events. Neo adopts trimmed content and those statuses, then applies ID-based changes at an expected revision. [Tool and projection](https://github.com/deepseek-ai/deepseek-harness/blob/f3803c96974ad4a94195fb97e5c637e9c2a3afe3/packages/todo/tool-todo/src/index.ts)
- ZCode reads by session and position and wraps replacement in a transaction. Neo keeps session scope, explicit list order, and atomic writes through its adapter. [Todo repository](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/adapters/src/storage/session-store/repositories/todos.ts)

## Verification

With workspace development tooling installed, run `pnpm --filter @ih-neo/session-todos test` and `pnpm --filter @ih-neo/session-todos build`. The package uses an ESM TypeScript source entry and emits ESM JavaScript plus declarations under `dist`. It requires no external production dependencies.
