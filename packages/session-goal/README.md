# @ih-neo/session-goal

One explicit goal for a coding session. The package validates state changes and folds a versioned event journal. The trusted host owns authorization, persistence, and work admission.

## Public API

- `replaySessionGoal(sessionId, events?)` restores a `SessionGoalState`. Omit the events for a new session. Inspect `state.goal` for the current objective, status, goal ref, recorded token use, optional budget, and completion evidence.
- `transitionSessionGoal(state, command)` returns a `GoalTransition`. `applied` carries a proposed `state` and JSON `event`. `duplicate` carries the original event revision. `rejected` carries a `GoalRejection` reason. Every accepted command advances the session goal journal revision.
- `GoalRef` contains `sessionId`, `id`, and `revision`. Every `GoalCommand` supplies a stable `commandId` and the expected current ref. Use `expected: null` to create the first goal. The creation command ID becomes the goal ID. A new goal can start against the exact ref of a completed goal, whose objective and evidence remain in the journal.
- The additive lifecycle v3 API is exported beside the legacy API with distinct names: `replaySessionGoalV3`, `transitionSessionGoalV3`, `GoalCommandV3`, `GoalEventV3`, `SessionGoalV3`, `SessionGoalStateV3`, `GoalRefV3`, `GoalStatusV3`, `GoalBlockReasonV3`, `GoalCompletionV3`, `GoalRejectionV3`, `GoalTransitionV3`, `GoalActorV3`, `GoalBlockInputV3`, `DEFAULT_MAX_GOAL_ROUNDS`, `goalRoundStateV3`, `goalBudgetStateV3`, and `goalRoundLimitBlockV3`. The legacy v1/v2 functions and types are unchanged. See [Goal lifecycle v3](#goal-lifecycle-v3-additive).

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

## Goal lifecycle v3 (additive)

Lifecycle v3 adapts the installed DeepSeek Harness 0.3.0-rc.3 persisted goal rules to Neo's pure command/journal package. It is opt-in: existing callers keep using the v1/v2 API and existing stored histories keep their original format. The two formats never share a journal.

```js
import {
  replaySessionGoalV3, transitionSessionGoalV3, goalRoundLimitBlockV3,
} from '@ih-neo/session-goal'

let state = replaySessionGoalV3('work')
const created = transitionSessionGoalV3(state, {
  type: 'create', actor: 'user', commandId: 'goal-1', expected: null,
  objective: 'Ship the reviewed workflow', maxGoalRounds: 2,
})
if (created.kind !== 'applied') throw new Error(created.kind)
state = created.state
const round = transitionSessionGoalV3(state, {
  type: 'admit-round', actor: 'host', commandId: 'round-1', expected: state.goal.ref,
})
if (round.kind !== 'applied') throw new Error(round.kind)
state = transitionSessionGoalV3(round.state, {
  type: 'close-round', actor: 'host', commandId: 'round-1-done', expected: round.state.goal.ref,
}).state
const block = goalRoundLimitBlockV3(state.goal, 'limit-1')
if (block) state = transitionSessionGoalV3(state, block).state
console.log(state.goal.status, state.goal.blockedReason.code) // blocked round-limit
```

### State and refs

`SessionGoalV3` carries `ref { sessionId, id, revision }`, `objective`, `status` (`active`, `paused`, `blocked`, or `complete`), `roundsStarted`, `roundsClosed`, `openRound`, `maxGoalRounds`, optional `blockedReason { code, message }`, optional `completion { actor, evidence, revision }`, and Neo's token metering fields `budgetTokens` and `usedTokens`.

- The goal ID is the command ID of the `create` or `replace` event that started it. Each goal starts at `revision: 1` with zero usage and no admitted rounds. New goals have no default round or token limit. `DEFAULT_MAX_GOAL_ROUNDS` is `null`. A finite round limit must be a positive safe integer.
- Each command for an existing goal must carry its exact current `{ sessionId, id, revision }`. A mismatch returns `stale-ref`. The lifecycle revision increases by one for `edit`, `pause`, `resume`, `complete`, and `blocked`. A `clear` receipt records the next revision of the removed goal.
- `GoalEventV3` is `{ version: 3, sessionId, seq, command }`. `seq` is the journal order of accepted commands (including metering and round bookkeeping), starting at 1. It is independent of lifecycle revision. A new goal after completion keeps advancing `seq` but restarts lifecycle `revision` at 1.
- `applied` returns the next state and event. `duplicate` returns the original command's `{ revision, seq }`. Reusing a command ID with different canonical content returns `command-conflict`. Inputs are copied and frozen; original states are not mutated.

### Commands and structural actor rules

The host authenticates the caller and authorizes each action before supplying the actor label. For a model action, the host checks the originating turn and its authority over the current goal. The package validates command structure and the current ref. Replaying a receipt grants no authority.

| Command | Allowed actor(s) | Rules |
| --- | --- | --- |
| `create` | `user` | Only with no goal or a completed goal at its exact ref. Omit `maxGoalRounds` or pass `null` for unlimited rounds. Omit `budgetTokens` for no token threshold. |
| `replace` | `model` | Requires the current ref and a nonblank `objective`. One event starts a new goal. An unfinished goal passes on only its remaining rounds and token allowance. A paused goal stays paused. All other replacements start active. Completion evidence, blockers and charges stay with the old goal. |
| `edit` | `user` | Requires at least one of `objective`, `maxGoalRounds`, or `budgetTokens`. Omit a limit to preserve it or set it to `null` to remove it. Preserves ID, status, counters, blocker, and completion. A finite `maxGoalRounds` may not be lowered below `roundsStarted`. |
| `edit` | `model` | Only an unfinished goal. Changes only the nonblank `objective` and advances the revision. The goal keeps its ID, phase, open round, usage and limits. |
| `pause` | `user`, `host` | Active goals only; sets `paused`. |
| `resume` | `user` | Active, paused, or blocked goals only. Rejects `round-limit` at a configured round cap and `budget-exhausted` at or above a configured token threshold. Clears `blockedReason`, sets `active`, and increments revision even when already active (an explicit rearm). |
| `clear` | `user`, `model` | Requires the current ref. Removes the goal and keeps the command receipt for replay. |
| `complete` | `user`, `host`, `model` | Active, paused, or blocked goals only. Optional `evidence` is a list of nonblank strings, copied and frozen (omitted means `[]`); `completion.revision` is the lifecycle revision. Clears any blocker and sets `complete`. Host independent review remains an optional host policy; a host may attach its review result as evidence. |
| `blocked` | `user`, `host`, `model` | Active goals only. Requires `reason.code` in lower-kebab-case and a nonblank `reason.message`, except for `round-limit`. Models may use only `model-reported`. Only the host can use `round-limit`, and only after a configured limit is reached. An omitted message then defaults to `Goal reached its configured limit of N rounds.` |
| `record-usage` | `host` | Adds a nonnegative safe-integer token delta to `usedTokens` on the current goal, including paused, blocked, or complete goals. Never changes status, lifecycle revision, counters, blocker, or completion. |
| `admit-round` | `host` | Only active goals with no open round and no exhausted limit. Increments `roundsStarted`, sets `openRound` to that round number, and never changes lifecycle revision or status. |
| `close-round` | `host` | Requires an open round. Clears `openRound`, increments `roundsClosed`, and never changes lifecycle revision or status. Late closure after pause, block, or completion is allowed with the exact current ref. |

`complete` and `resume` both clear `blockedReason`. A user edit of a completed goal preserves its completion. A model edit of a completed goal returns `goal-complete`. A host-authorized model can instead start a new goal against the completed ref with `replace`.

Rejections are `invalid-command`, `command-conflict`, `stale-ref`, `unfinished-goal`, `goal-complete`, `invalid-transition`, `round-limit`, `round-in-progress`, `no-open-round`, `budget-exhausted`, and `overflow`.

### Token budget is metering, not lifecycle

There is no persisted `budget-exhausted` status in v3. `record-usage` preserves `status` and `ref.revision`. The helper `goalBudgetStateV3(goal)` reports `{ budgetTokens, usedTokens, remainingTokens, exhausted, overBy }`. The helper `goalRoundStateV3(goal)` reports `{ roundsStarted, roundsClosed, openRound, maxGoalRounds, remaining, limitReached, canAdmit }`, where `canAdmit` includes the token gate. Admission and `resume` reject with `budget-exhausted` while exhausted. A user can raise or remove a limit through `edit` without changing phase or usage. A paused or blocked goal then requires an explicit resume.

For late usage, first identify the original goal and admitted round. After an edit, record usage against the current revision of that same goal. After a clear or replacement, retain the original round's receipts in the host's historical meter. The successor can have the same round number and revision. Its ID differs, and the host must never charge it for the previous goal's requests.

Under a three-round limit, replacing during round one leaves two rounds. Replacing during the next round leaves one. Once all rounds are admitted, another replacement of unfinished work returns `round-limit`. The same rule applies to recorded tokens and `budget-exhausted`. A user can explicitly revise either limit independently.

The journal records the allowance remaining at replacement. The host must also deduct any later spending on predecessor goals, including the closing answer. For example, if A records 60 tokens against a threshold of 100 and later reports another 9, B can spend 31. B's own `usedTokens` starts at zero. With a finite threshold, the host saves an explicit resume while admission waits for missing or conflicting measurements. Confirmed exhaustion still prevents both operations. An explicit user budget change resets the token allowance for the current goal. Creating after a clear or replacing a completed goal starts independent work. With no token threshold, missing usage never blocks a round.

### Round cap boundary

With unlimited rounds, `goalRoundStateV3(goal)` returns `maxGoalRounds: null`, `remaining: null` and `limitReached: false`. Counters continue to advance. An open round, a pause, a block, completion or an exhausted token threshold still prevents admission.

For a finite cap, reaching the last permitted round prevents another admission or resume. After that round closes, `goalRoundLimitBlockV3(goal, commandId)` returns the canonical host block if the goal is still active. Otherwise it returns `undefined`. The host may explicitly resume a blocked goal after the user raises or removes the cap.

### Replay and migration

Earlier v3 journals stored the number 256 even when a caller omitted the round cap. Replay preserves every recorded limit, including 256. An otherwise identical create retry with the original omitted field returns the original receipt without writing a new event. Changing the field to explicit `null` on a previously capped create conflicts. Use a new `edit` command to remove the limit.

- `replaySessionGoalV3(sessionId, events?)` folds version-3 events strictly: it rejects any other version (including v1 and v2), a wrong session, malformed commands, conflicting duplicate command IDs, out-of-order `seq`, stale refs, illegal transitions, and counter overflow. Exact duplicate events appended to a journal are tolerated. Legacy `replaySessionGoal` likewise rejects version-3 events as an invalid envelope, so old readers fail closed.
- **Migration:** legacy unfinished goals remain legacy goals; there is no implicit conversion or dual-reader. New goals opt in explicitly by using the v3 API and storing v3 events in their own journal. If a host wants to move a legacy goal forward, it must decide policy explicitly (for example create a new v3 goal with a new command ID after completing or archiving the legacy one) and keep the legacy journal untouched. Do not append v3 events to a v1/v2 journal or vice versa.
- The package stays pure: no I/O, timers, model, storage, or desktop dependencies. The host owns journal persistence, serialization of writers, authenticated authority, independent review, and work admission.

## Reference decisions

- **DSH** compares goal ID and revision before mutation and folds durable state separately from process-local activation. Neo uses session-scoped refs and a strict journal fold. A host can derive renewed intent from a fresh command. Neo has no default round cap. [DSH ref checks](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/goal/goal/src/index.ts#L429-L460) · [DSH durable fold](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/goal/goal/src/fold.ts#L317-L332)
- **ZCode** checks the latest active target after verification and before the runtime can continue. Neo uses exact goal revisions to reject later-arriving decisions for a changed goal. The host owns verification and continuation. [ZCode continuation checks](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/core/src/runtime/methods/target.ts#L92-L138)
- **Codex** requires explicit creation and an explicitly requested token budget, and its continuation prompt calls for evidence against each objective requirement before completion. Neo carries the budget only when supplied and records the submitted evidence with the completion revision. [Codex goal tool contract](https://github.com/openai/codex/blob/c32c14c4a745f1cfe5ff4b654ceb051f71eab5ec/codex-rs/ext/goal/src/spec.rs#L22-L47) · [Codex completion audit](https://github.com/openai/codex/blob/c32c14c4a745f1cfe5ff4b654ceb051f71eab5ec/codex-rs/ext/goal/templates/goals/continuation.md#L28-L35)
- **DSH lifecycle v3** informed the four phases, lower-kebab-case blocker codes and the host-only `round-limit` block. Neo applies that block only to an explicit or previously stored round limit. Lifecycle revisions are scoped to each goal, journal order uses a separate `seq`, and token metering stays separate. [DSH goal service](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/goal/goal/src/index.ts#L306-L450) · [DSH goal fold](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/goal/goal/src/fold.ts#L201-L351)

## Round reports

The public entry exports `describeGoalReportTool`, `readGoalRoundReport`, `assessGoalRound` and `goalRoundInputId`. Assessment consumes caller-supplied observations. A completion proposal requires usable evidence and a separate host check. Round IDs are deterministic correlations and convey no access rights. The package has no model, storage or desktop dependency.
