# @ih-neo/session-plan

Track one current plan in a session and review a specific persisted revision. The package provides a pure transition and a JSON journal fold. It has no runtime dependencies and targets Node.js 24 or later.

## Public API

- `replaySessionPlan(sessionId, events?)` returns a frozen `SessionPlanState`. A new session has version `0`, phase `idle`, and `plan: null`. Supply the ordered records from that session to recover its current state and operation history.
- `transitionSessionPlan(state, command)` takes a `PlanCommand` and returns a `PlanTransition`. `applied` carries a candidate state and a versioned `PlanEvent`. `duplicate` carries the original event version. `rejected` carries a `PlanRejection` reason. Pass a state returned by this package instance.
- `isSessionPlanReadOnly(state)` is true during `planning`, `review`, and `rejected`. The host combines this result with its own access policy. A false result ends the plan-specific restriction and grants zero tool permissions.

Every command supplies a `sessionId`, a session-unique `operationId`, the current journal version as `expectedVersion`, and an `actor` of `operator` or `model`. The host supplies actor labels from the actual request source.

| Command | Actor | Transition |
| --- | --- | --- |
| `begin` | Operator or model | Enter read-only planning without a proposal from `idle`, `ended`, or `abandoned`. |
| `propose` | Operator or model | Submit or fully replace the plan and enter `review`. The operation ID becomes the new plan revision, including when the resubmitted content is identical. |
| `approve` | Operator | From `review`, record approval for the exact current `revision` and enter `approved`. |
| `reject` | Operator | From `review`, reject the exact current `revision`, optionally record `feedback`, and stay read-only in `rejected` until the next proposal or abandonment. |
| `abandon` | Operator | Leave `planning`, `review`, `rejected`, or `approved`. Keep the latest proposal in `abandoned` when one exists. |
| `end` | Operator | Close an approved plan as `ended` and keep its content available for reference. |

`PlanContent` has a nonempty ordered list of nonblank string `steps` and optional nonblank `goal` and `notes` strings. Omit unused optional properties. The package preserves step order and exact text, including whitespace. `state.plan` carries the current proposal's `revision`, `proposedBy`, and `content`. The journal retains prior proposals and decisions. There is no planning turn counter.

## Commit and review

Append an `applied` event durably before adopting its state or publishing its revision for review. Condition the append on `event.version - 1` or use a serialized writer with the same version check. The review UI should carry forward the session ID, journal version, and revision from the persisted proposal shown to the operator. If the journal advanced, refresh the review and obtain a fresh decision for the displayed revision.

If acknowledgement is lost, reload the journal and retry with the original operation ID and input, including the original expected version. An accepted retry returns `duplicate` even after later changes. This acknowledges the old append and leaves the current phase as it stands. A reused accepted ID with different valid input yields `operation-conflict`. Object key order has no significance. Step order, text, actor, expected version, and command type are part of the input.

Store the version-1 JSON events in order. Replay accepts exact repeated records and throws on inconsistent records, with the one-based record position in the error. Persist events rather than the in-memory projection. Approval and replay record plan status only. Command admission, filesystem access, and any further action require the host's own policy and authorization.

```js
import { replaySessionPlan, transitionSessionPlan } from '@ih-neo/session-plan'

const sessionId = 'activity-export'
const empty = replaySessionPlan(sessionId)
const draft = transitionSessionPlan(empty, {
  type: 'propose',
  sessionId,
  actor: 'model',
  operationId: 'draft-1',
  expectedVersion: empty.version,
  content: {
    goal: 'Export filtered activity as CSV',
    steps: ['Trace the active filters', 'Implement and verify CSV escaping'],
  },
})
if (draft.kind !== 'applied') throw new Error(draft.kind)

// Simulate a durable append and reopen before displaying the review.
const journal = JSON.parse(JSON.stringify([draft.event]))
const review = replaySessionPlan(sessionId, journal)
if (review.phase !== 'review') throw new Error('Expected a persisted review')

// Handle a separate, explicit operator decision against the displayed review.
const decision = transitionSessionPlan(review, {
  type: 'approve',
  sessionId,
  actor: 'operator',
  operationId: 'approval-1',
  expectedVersion: review.version,
  revision: review.plan.revision,
})
if (decision.kind !== 'applied') throw new Error(decision.kind)
journal.push(decision.event)
console.log(replaySessionPlan(sessionId, journal).phase) // approved
```

## Pinned references

- **ZCode** keeps Plan selection in the composer draft until a separate submission. Its review has an explicit approval boundary. Neo supports entering planning before any proposal and requires a separate operator decision. [Composer Plan entry](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/docs/plan-slash-command.md) · [Approval boundary](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/docs/plan-mode-approval-boundary.md)
- **DSH** associates each plan card with the exact logged submission and supports returning feedback during review. Neo gives each persisted proposal its own revision and records optional rejection feedback. [Plan card](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-plan/src/client/PlanCard.tsx) · [Reviewed exit](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/plan/plan-mode/README.md#the-reviewed-exit)
- **OpenCode** gives Plan a read-only posture and keeps the user in control of leaving it. Neo exposes the plan posture as a query over session state for the host to apply. [Plan agent](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/core/src/plugin/plan.ts) · [Switch agent interaction](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/tui/src/app.tsx#L970)
