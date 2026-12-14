# @ih-neo/delegated-sessions

Supervise one-shot, read-only coding or review tasks for one parent conversation in one workspace. The host authorizes the parent and read references, provides a worker port, and owns the journal. A caller-owned conversation fork can be the parent. Opening a delegation starts one child task with its own lifetime.

```ts
import { createDelegatedSessions, type ChildEvent, type ChildTaskPort } from '@ih-neo/delegated-sessions'

declare const port: ChildTaskPort
declare const appendEvent: (event: ChildEvent) => Promise<void>

const children = createDelegatedSessions({
  parent: { kind: 'conversation', sessionId: 'session-42', workspaceId: 'compiler' },
  readGrants: ['parser-snapshot'],
  port,
})
const { task } = children.open({
  kind: 'delegated-read-only',
  childId: 'review-7',
  purpose: 'review',
  brief: 'Check how the parser handles an empty input.',
  readRefs: ['parser-snapshot'],
})
const [worker, journal] = await Promise.allSettled([
  children.join(task.childId),
  children.publish(task.childId, appendEvent),
])
```

## Calls

| Call | Contract |
| --- | --- |
| `createDelegatedSessions({ parent, readGrants, port, recovered? })` | Mount one parent-scoped supervisor. The parent kind is `conversation` or `independent-fork`. |
| `open(request): ChildEvent` | Reserve the ID synchronously and schedule one port call. Repeating an identical request returns the current snapshot. Reusing the ID for different work raises `CHILD_ID_CONFLICT`. |
| `query(childId): ChildEvent \| undefined` | Read an immutable snapshot. An unknown ID returns `undefined`. |
| `stop(childId): Promise<JoinedChild>` | Record one stop request, signal this child, and join its lifetime. A stop before dispatch skips the port entirely. |
| `join(childId): Promise<JoinedChild>` | Wait for quiescence. A worker that is still cleaning up keeps the call pending. |
| `publish(childId, sink, afterSequence = 0): Promise<void>` | Deliver snapshots after the cursor, including future transitions, in order. Await each sink call. This can start before or after the worker exits. A sink failure rejects this delivery. Resume from the last acknowledged sequence. |

The host assigns a stable child ID before submission. The tuple of workspace, parent session, and child ID identifies the task. All calls use the mounted parent scope. A delegation cannot serve as a parent. The module exports `delegationLimits` and `DelegationError`. Errors include `READ_NOT_GRANTED`, `CHILD_ID_CONFLICT`, `UNKNOWN_CHILD`, and `QUIESCENCE_UNCONFIRMED`.

## Read grants and result delivery

The request carries an exact brief, a purpose of `coding` or `review`, and a subset of the parent's opaque read references. Reference order is insignificant. An empty set permits work from the brief alone. The adapter enforces these identifiers against authorized resources. The child receives a frozen task, its own signal, and a result callback. The port has no route back into the supervisor through those arguments.

Limits are 256 UTF-8 bytes per ID or reference, 8,192 bytes per brief, 32,768 bytes per result or error, and 64 distinct references per grant set or request. Text must contain non-whitespace characters. Brief and result whitespace is preserved.

`ChildTaskPort.run(task: DelegatedTask, execution: ChildExecution): Promise<void>` owns startup, execution, and cleanup. `execution.report(outcome)` captures the first valid report and returns `true`. Duplicate or late reports return `false`. Check `execution.signal.aborted` during startup and handle its abort event while running.

| Worker observation | Final event |
| --- | --- |
| Report `{ status: 'completed', result }` or `{ status: 'failed', error }`, then fulfil after cleanup | The reported outcome, even if a stop raced with delivery |
| Acknowledge cancellation with `{ status: 'cancelled' }`, then fulfil after cleanup | `cancelled` |
| Fulfil after cleanup with no report, or explicitly report `{ status: 'lost' }` | `lost`. The worker stopped and its result is unavailable |
| Throw, reject the lifetime promise, or return an invalid lifetime | `unconfirmed`. The supervisor signals the child and rejects joins with `QUIESCENCE_UNCONFIRMED`. Any captured report remains visible as `reported` |

A port fulfils its lifetime only when the child and its callbacks can do no further work. Report ordinary task failures through `report` and finish cleanup. The host must reconcile a worker whose quiescence cannot be confirmed. Publication and journal acknowledgement run independently of worker cleanup.

## Coding suggestions for a Git proposal

Use these two functions independently of the supervisor. The host selects complete files at one authorized Git proposal revision. Give each file its exact relative path, full blob ID as `version`, and original UTF-8 text including any opening BOM and original line endings. Preserve the selection order.

```ts
import { prepareCodingTask, parseCodingEdits, type CodingTaskInput } from '@ih-neo/delegated-sessions'

declare const selected: CodingTaskInput // { revision, files: [{ path, version, text }], brief }
const task = await prepareCodingTask(selected)
// Use task.purpose for the delegated child. Give the model task.systemText, task.text and task.tools.
// Example completed reply when the first file contains exactly one matching return statement.
const reply = '{"edits":[{"file":1,"oldText":"return false;","newText":"return true;"}]}'
const request = parseCodingEdits(task, reply)
```

- `prepareCodingTask(input)` returns a promise for a frozen `PreparedCodingTask` with `purpose: 'coding'`, `tools: []`, fixed `systemText` including a JSON example, and `text` containing only the brief and numbered files (`file`, `path`, `text`). It verifies each Git SHA-1 or SHA-256 blob against its version before returning. Partial reads and extra fields fail. The host verifies membership in the selected revision and screens the brief and source for secrets before dispatch. Selected content is sent verbatim.
- Keep the original task with its job. Use `kind: 'delegated-read-only'` and the matching read grants. The host owns model selection, credentials, dispatch, metering and completion checks. Pass only the full, successfully joined result string to `parseCodingEdits(task, reply)`. A copied or serialized task cannot establish the original selection.
- The reply must be one JSON object with a nonempty `edits` array. Each edit has exactly three fields. `file` is a one-based integer, `oldText` must match exactly once in the original file and `newText` is a literal replacement. Include adjacent text for insertions. Use an empty replacement for deletion. The parser rejects duplicate keys, unknown files, supplied paths or coordinates, overlapping edits, no-ops, NUL, unpaired surrogates and split CRLF. Invalid input or output raises `TypeError` for the whole task. The normal brief, reference count and result limits apply. Each original and resulting file is limited to 2 MiB.
- The frozen `CodingEditRequest` has the public `@ih-neo/git-workspace` `ProposalTextEditRequest` shape `{ revision, files: [{ path, version, edits }] }`. Changed files follow selection order. Edits follow source order with one-based UTF-16 `line`, `column`, exclusive `endLine`, `endColumn`, `oldText` and `newText`. Positions skip the initial BOM and count CRLF, CR and LF as line endings. The host rechecks the proposal on preview and handles approval, delivery and commit. Neither function runs code or writes files.

## Journal handoff

Each snapshot includes the normalized task, a status, and a per-child sequence. The history is `opened`, optionally `stop-requested`, then one final observation. Independent observers can replay this finite history. The host can deduplicate journal delivery by task identity and sequence.

On restart, pass the latest authorized event for each previously reserved child in `recovered`. Recovery validates the parent, read grants, outcome shape, and sequence. Completed histories are queryable immediately. An interrupted history retains the ID and yields `unconfirmed`. Recovery never calls the port. An unconfirmed event ends this supervisor's observations of the child. The host owns subsequent reconciliation with the old worker.

The supervisor retains entries for the mount lifetime. The host owns exclusive admission across processes and durable reservation before dispatch. The port can reserve the task in the journal before starting actual work. A fresh mount only knows the child IDs supplied to it.

## Design references

- [Pi's edit contract](https://github.com/earendil-works/pi/blob/8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2/packages/coding-agent/src/core/tools/edit.ts) groups independent replacements against the original file. [DSH's literal edit](https://github.com/deepseek-ai/deepseek-harness/blob/741a7ae1a55f760398cf93ae3fd9dbd97cb07e90/packages/fs/tool-fs/src/edit.ts) rejects empty matches and identical replacements. Neo binds each suggestion to a selected file number and requires a unique literal match.

- DSH couples teardown to its activation tree, child sessions, cancellation, and disposal. It waits for work to become idle before settling the observer. Neo uses a separate lifetime promise for each direct child. [DSH manager](https://github.com/deepseek-ai/deepseek-harness/blob/f3803c96974ad4a94195fb97e5c637e9c2a3afe3/packages/subagent/subagent/src/manager.ts#L1112-L1204)
- ZCode's subagent port exposes task identity, waiting, stopping, and a distinct lost status. Its request also carries model and tool-call context. Neo keeps scoped identity and lost-result reporting, with model selection in the host. [ZCode port](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/contracts/src/interfaces/subagent.port.ts)
- Pi creates a new session ID for a branched conversation. Its example subagent extension separately launches and waits for a process. Neo gives delegated work an explicit kind and leaves independent fork creation with the caller. [Pi branch creation](https://github.com/earendil-works/pi/blob/06a466935536f8c9bcacb2d5efc0fc021be1bdff/packages/coding-agent/src/core/session-manager.ts#L1632-L1684) · [Pi example worker](https://github.com/earendil-works/pi/blob/06a466935536f8c9bcacb2d5efc0fc021be1bdff/packages/coding-agent/examples/extensions/subagent/index.ts#L344-L424)
- A2A v0.3.0 §7.4 treats cancellation as a request whose outcome can race with completion. Node's abort controller delivers a one-shot signal. Neo records that request separately and waits for the port's cleanup confirmation. [A2A specification](https://a2a-protocol.org/v0.3.0/specification/#74-taskscancel) · [Node 24.22.3 abort API](https://nodejs.org/download/release/v24.22.3/docs/api/globals.html#class-abortcontroller)

## Standalone verification

Run `npm test` and `npm run build` with Node 24 and the declared development tools available. The fresh Vitest fixture controls result delivery, cancellation, and worker release locally. The workspace export is ESM TypeScript. The build emits ESM JavaScript and public declarations under `dist`. There are no external production dependencies.
