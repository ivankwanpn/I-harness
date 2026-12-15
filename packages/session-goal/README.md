# @ih-neo/session-goal

One explicit goal for a coding session. The package validates state changes and folds a versioned event journal. The trusted host owns authorization, persistence, and work admission.

## Public API

- `replaySessionGoal(sessionId, events?)` restores a `SessionGoalState`. Omit the events for a new session. Inspect `state.goal` for the current objective, status, goal ref, recorded token use, optional budget, and completion evidence.
- `transitionSessionGoal(state, command)` returns a `GoalTransition`. `applied` carries a proposed `state` and JSON `event`. `duplicate` carries the original event revision. `rejected` carries a `GoalRejection` reason. Every accepted command advances the session goal journal revision.
- `GoalRef` contains `sessionId`, `id`, and `revision`. Every `GoalCommand` supplies a stable `commandId` and the expected current ref. Use `expected: null` to create the first goal. The creation command ID becomes the goal ID. A new goal can start against the exact ref of a completed goal, whose objective and evidence remain in the journal.

```js
import { replaySessionGoal, transitionSessionGoal } from '@ih-neo/session-goal'

const state = replaySessionGoal('work')
const created = transitionSessionGoal(state, {
  type: 'create', actor: 'user', commandId: 'request-1', expected: null,
  objective: 'Verify the packaged linter runs offline',
})
if (created.kind !== 'applied') throw new Error(created.kind)

// Illustrate a durable append and reopen with a JSON round trip.
const journal = JSON.parse(JSON.stringify([created.event]))
const recovered = replaySessionGoal('work', journal)
const completed = transitionSessionGoal(recovered, {
  type: 'complete', actor: 'host', commandId: 'audit-1', expected: recovered.goal.ref,
  evidence: ['The packaged linter checked the fixture offline and exited 0.'],
})
if (completed.kind !== 'applied') throw new Error(completed.kind)
console.log(completed.state.goal.status) // complete
```

## Lifecycle and budget

- `create`, `change`, `pause`, `resume`, and `clear` require explicit user authority. `change` can edit the objective, set a positive `budgetTokens` limit, or remove the limit with `null`. An edit retains the goal ID and recorded usage. Use `change` to revise an unfinished goal.
- `complete` accepts the user or trusted host and requires a nonempty list of meaningful evidence strings. The host establishes whether the evidence proves the current objective. The package checks the exact ref and freezes the submitted evidence in state. Completion works from active, paused, and budget-exhausted states.
- `record-usage` takes a trusted host-supplied token delta for the current goal. Use a stable command ID per observation. `usedTokens` is the sum of recorded deltas. An optional user-agreed `budgetTokens` applies to that sum. Reaching or exceeding it while active yields `budget-exhausted` and preserves observed overshoot. Raising or removing an exhausted limit leaves the goal paused until the user resumes. A pending delta for already-issued work can still be recorded while paused or complete as long as the goal is current.
- The host derives actor labels from its authenticated input. Where the ref has moved since work started, read current state before submitting a late usage observation and check that it still identifies the same goal. Stale completion evidence needs a fresh review against the current objective.

## Persistence and recovery

Commit an `applied` event before adopting its returned state. With concurrent writers, serialize appends or condition the append on the journal revision `event.revision - 1`. If acknowledgement is lost, reload the committed journal and retry the original command with its original ID and payload. The same accepted command returns `duplicate` even after later changes. A reused ID with different content returns `command-conflict`.

Persist each event with its original version. A `clear` command writes a version-2 event that removes the current goal and retains the command index and revision sequence. Subsequent goals receive new IDs. All other commands still use version 1. A reader supporting only version 1 cannot replay a journal containing `clear`. `SessionGoalState` is an in-memory projection with a command index rebuilt by replay. Replay validates the session, command, and revision chain and tolerates exact duplicate events. Conflicting events, malformed records, gaps, and stale refs fail replay. `active` describes the saved phase. Replay authorizes no work. Use a fresh authorized live command, such as `resume` against the restored ref, when the host needs to record renewed intent. The host still owns work admission and must handle any external side-effect dedupe independently.

## Reference decisions

- **DSH** compares goal ID and revision before mutation and folds durable state separately from process-local activation. Neo uses session-scoped refs and a strict journal fold. A host can derive renewed intent from a fresh command. Neo has no default round cap. [DSH ref checks](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/goal/goal/src/index.ts#L429-L460) · [DSH durable fold](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/goal/goal/src/fold.ts#L317-L332)
- **ZCode** checks the latest active target after verification and before the runtime can continue. Neo uses exact goal revisions to reject later-arriving decisions for a changed goal. The host owns verification and continuation. [ZCode continuation checks](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/core/src/runtime/methods/target.ts#L92-L138)
- **Codex** requires explicit creation and an explicitly requested token budget, and its continuation prompt calls for evidence against each objective requirement before completion. Neo carries the budget only when supplied and records the submitted evidence with the completion revision. [Codex goal tool contract](https://github.com/openai/codex/blob/c32c14c4a745f1cfe5ff4b654ceb051f71eab5ec/codex-rs/ext/goal/src/spec.rs#L22-L47) · [Codex completion audit](https://github.com/openai/codex/blob/c32c14c4a745f1cfe5ff4b654ceb051f71eab5ec/codex-rs/ext/goal/templates/goals/continuation.md#L28-L35)

## Round reports

The public entry exports `describeGoalReportTool`, `readGoalRoundReport`, `assessGoalRound` and `goalRoundInputId`. Assessment consumes caller-supplied observations. A completion proposal requires usable evidence and a separate host check. Round IDs are deterministic correlations and convey no access rights. The package has no model, storage or desktop dependency.
