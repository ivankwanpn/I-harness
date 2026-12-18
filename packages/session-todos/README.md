# @ih-neo/session-todos

An ordered task list for each coding-agent session. The package validates changes and coordinates optimistic writes and retries through the host’s storage adapter. It offers a model-facing whole-list replacement that keeps stable host IDs, alongside the original ID-based batch API.

```ts
import { createSessionTodos } from '@ih-neo/session-todos'
import type { TodoStore } from '@ih-neo/session-todos'

function startPlan(store: TodoStore, sessionId: string, operationId: string) {
  return createSessionTodos(store).replace(sessionId, {
    operationId,
    expectedRevision: 0,
    todos: [
      { content: 'Inspect the current behavior', status: 'in_progress' },
      { content: 'Verify the fix', status: 'pending' },
    ],
  })
}
```

## Task contract

- `createSessionTodos(store)` returns a service with `read(sessionId)`, `replace(sessionId, request)`, and the ID-based `update(sessionId, request)`. Use the revision from `read` for edits. A new session reads as `{ sessionId, revision: 0, items: [] }`. Clearing a list, including `replace` with `todos: []`, advances its revision once and returns an empty array.
- A `TodoItem` has `id`, `content`, and `status`. Status is `pending`, `in_progress`, or `completed`. The host can guide how many items are worked on at once. IDs are non-empty strings with no surrounding whitespace, scoped to the list. Content is trimmed and must contain text. Distinct items may have the same content.
- `TodoUpdateRequest` carries `operationId`, `expectedRevision`, and a non-empty ordered batch of `TodoChange` objects. `add` takes an ID and content, defaults to `pending`, and appends. `edit` takes an existing ID and at least one of content or status. It preserves position and can reopen an item. `remove` takes an existing ID and handles cancellation. `clear` takes no fields. Each change uses the list produced by the preceding change. The service validates the request shape before checking the revision and validates changes against the list before writing. Each accepted batch advances the revision once, including a clear on an already empty list.
- `applyTodoChanges(items, changes)` runs the same ordered validation and transition in memory. It returns a fresh array and fresh item objects.

## Whole-list replacement

`TodoReplaceRequest` carries `operationId`, `expectedRevision`, and `todos`, the complete ordered task list as `{ content, status }` entries. Host-assigned IDs, revisions, and operation IDs are never model input. Each entry has exactly those two fields. Content is trimmed, must be non-blank, and must be unique after trimming; duplicate content, blank content, missing or unknown status, and extra entry fields throw `TypeError` before any write. Several entries may be `in_progress` at once; Neo follows DSH `dsh-base` (`allowParallelInProgress: true`) and does not reject parallel active work. An empty `todos` array clears the list.

`replace` reconciles the incoming list against the current snapshot atomically at `expectedRevision`:

- An existing item with the same trimmed content keeps its stable ID through status edits and reorders. If legacy ID-based writes created duplicate content, each incoming entry takes the earliest unmatched existing item with that content and the remaining duplicates are removed.
- A removed item disappears. A new content gets a new ID of the form `todo-<revision>-<n>` (the next snapshot revision), allocated without colliding with current IDs. Changing a task’s content is therefore a removal plus an addition with a new ID.
- The resulting snapshot follows the incoming order. Inputs are never mutated, and returned items are fresh objects.

`TodoListView` is `{ todos, counts }`, where `todos` are the canonical trimmed `{ content, status }` entries without IDs and `counts` is `{ pending, inProgress, completed }`. `replace` returns `TodoReplaceResult`: the same statuses and snapshot fields as `TodoUpdateResult`, plus the `todos` and `counts` of the snapshot it returns. On `conflict` or `operation-id-reused`, callers receive the latest snapshot and must resubmit against it; the service never overwrites newer work. `reconcileTodoList(items, todos, nextRevision)` and `countTodos(todos)` expose the pure transition for hosts and tests.

`update` and `replace` share the same receipt, replay, and conflict checks. Receipts for both request shapes are accepted when reading history, so old ID-based logs remain replayable and old updates can continue after a whole-list replacement. The same `operationId` with a different request shape or payload is `operation-id-reused`.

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

## Model tool and session migration

The `@ih-neo/local-session` host mounts a single non-deferred `todo_write` tool for new sessions in normal writable foreground turns. Its description and JSON schema match the installed DSH `dsh-tool-todo` definition with `allowParallelInProgress: true`; the plan/parallel-work guidance lives only in the tool description. The model sends `{ todos }` with no IDs, revision, or operation ID. The host binds the session and writer authority, reads the current revision, and derives a stable operation ID from the immutable call coordinate. Success returns `Updated todo list: <pending> pending, <inProgress> in progress, <completed> completed.` and publishes the full `TodoSnapshot` to `onTodos` for the workbench. A CAS conflict returns a `TODO_REVISION_CONFLICT` error containing the current revision and canonical list without overwriting it. Retrying the same call coordinate when its list is already durable is treated as a replay.

New sessions write prompt version 3, whose foreground prompt body is identical to version 2. Version 3 changes only the todo tool catalog: old `read_todos` and `update_todos` are not advertised alongside `todo_write`. Older persisted sessions (unversioned, version 1, or version 2) keep the legacy deferred `read_todos`/`update_todos` pair so their tool table does not change. Restricted version-3 modes (presets, legacy read-only plan access, proposal sessions, and non-live turns) do not offer `todo_write`; where a mode used the legacy todo tools it keeps the legacy pair under its existing read/preset filtering. The latest list is durable in the session’s feature journal and remains visible across turns and reopened sessions instead of being cleared at the next turn start.

## References

- OpenCode v2.4.2 shows a compact model tool and uses a fourth `cancelled` status. Neo keeps a compact item shape and uses explicit removal for cancellation. [Tool implementation](https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/packages/core/src/tool/plugin/todo.ts)
- DSH 0.3.0-rc.3 (`@deepseek-ai/dsh-tool-todo` with `allowParallelInProgress: true`) validates trimmed unique task text, allows several `in_progress` tasks, and uses whole-list replacement. Neo adopts that model-facing contract and exact description/schema, while reconciling to host IDs and an expected-revision receipt log so the workbench keeps stable UI keys and Neo retains optimistic concurrency. [Host tool](../local-session/src/session-todos.mjs)
- ZCode reads by session and position and wraps replacement in a transaction. Neo keeps session scope, explicit list order, and atomic writes through its adapter. [Todo repository](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/adapters/src/storage/session-store/repositories/todos.ts)

## Verification

With workspace development tooling installed, run `pnpm --filter @ih-neo/session-todos test` and `pnpm --filter @ih-neo/session-todos build`. The package uses an ESM TypeScript source entry and emits ESM JavaScript plus declarations under `dist`. It requires no external production dependencies.
