# @ih-neo/automation-schedule

Pure schedule planning and outbox transitions for I-Harness Neo. A trusted operator supplies an explicit workspace ID, session ID, and text for a reminder or coding request. The package has no runtime dependencies. Each operation takes its inputs as data and returns a value. The host owns operator authorization, scope checks, persistence, timers, and input admission.

## Public API

| Export | Behavior |
| --- | --- |
| `createSchedule(spec)` | Validate the spec and construct an active version-1 snapshot. Reserve the caller-supplied ID on insert. |
| `nextDeadline(states)` | Return the earliest unblocked active deadline as an ISO string, or `null`. |
| `previewOccurrence(state, now)` | Inspect the occurrence currently due, or return `null`. |
| `transitionSchedule(state, command)` | Propose a new snapshot or return a rejection reason. Commands carry `expectedVersion`. |
| `Instant`, `ScheduleScope`, `ScheduledInput`, `ScheduleTiming`, `ScheduleSpec`, `ScheduleState`, `Occurrence`, `Delivery`, `ScheduleCommand`, `ScheduleTransition`, `ScheduleRejection` | TypeScript types for the input, snapshot, and transition contract. |

```ts
import {
  createSchedule, nextDeadline, previewOccurrence, transitionSchedule,
} from '@ih-neo/automation-schedule'

const schedule = createSchedule({
  id: 'build-reminder-1',
  scope: { workspaceId: 'build-workspace', sessionId: 'build-session' },
  input: { kind: 'reminder', text: 'Remind me to check the build report.' },
  timing: { kind: 'once', dueAt: '2026-12-04T02:00:00.000Z' },
})

const now = '2026-12-04T02:00:00.000Z'
const deadline = nextDeadline([schedule])
const preview = previewOccurrence(schedule, now)
const proposal = transitionSchedule(schedule, {
  type: 'plan', expectedVersion: schedule.version, now,
})
// The host commits a successful proposal before its dispatcher can claim it.
```

Invalid specs, clock instants, input IDs, and recovery reasons throw `TypeError`. Version conflicts, mismatched deliveries, and disallowed transitions return `rejected`.

## Timing and operator controls

- Use canonical UTC strings such as `2026-12-04T02:00:00.000Z` with four-digit years and milliseconds. Convert a selected local time to an instant at the host boundary. An interval uses `{ kind: 'interval', firstDueAt, intervalMs }` with a positive safe-integer duration in milliseconds. The recurrence is a fixed elapsed duration. Calendar rules, cron expressions, and DST scheduling are outside this contract.
- An active one-shot stays due until planned, including after downtime. An active interval coalesces an overdue span into its latest aligned slot at or before `now` and advances directly past that slot. Each schedule can have one unresolved delivery. A pending delivery retains its original slot, then the next planning pass can coalesce newly overdue slots. Previously consumed slots stay consumed after a backward clock adjustment.
- `pause` holds new plans and claims. A saved plan or authorized retry stays parked. `resume` can deliver an overdue one-shot and restores a parked delivery with its original key. For recurring schedules it advances any **unplanned** cursor to the first aligned slot strictly after resume time, without rewinding a later cursor. An exhausted schedule finishes when its final delivery is resolved, or on resume if no further slot can be represented and there is no pending delivery.
- `delete` creates a tombstone, cancels a never-claimed plan, and revokes pending retry authorization. A claim already committed may still have submitted. The host can mark it uncertain, record its receipt, or let the operator abandon it once uncertain. Deleting or abandoning a schedule cannot retract an input already admitted.
- Allocate IDs uniquely and never reuse one within the host's admission namespace. Use a new ID for a replacement. A snapshot's `version` advances with every applied command. Its `revision` advances on pause, resume, and delete. Each occurrence copies its original ID, revision, slot, scope, and input at planning. Its opaque operation key encodes the ID, revision, and slot as a versioned tuple. An attempt change leaves that tuple intact.

## Durable outbox and recovery

Persist the JSON snapshot as one unit, or update the schedule cursor and outbox row in the same transaction. Use a conditional write against `expectedVersion` and commit before using a proposed state. After a stale version, reload and re-evaluate intent. After a lost write response, reload and inspect the committed state before attempting another operation. The package consumes trusted snapshots produced by its API and does not decode or migrate arbitrary storage records. A snapshot retains the latest delivery. Archive terminal records in the same transaction as replacement if the host needs history.

| Command | Durable effect |
| --- | --- |
| `plan` | Record `planned` and advance the slot cursor atomically. |
| `claim` | For the exact operation key, move `planned` or `retry-authorized` to `claimed` and increment `attempt`. Requires an active schedule. |
| `acknowledge` | Record `acknowledged` with the durable `inputId`. Requires the matching key and attempt of a claim, uncertain delivery, or authorized retry. |
| `mark-uncertain` | Record `uncertain` with a reason for the matching claim. Require the previous owner to have stopped, or be fenced, before treating an orphaned claim as recoverable. |
| `authorize-retry` | Record an explicit operator decision to allow another claim of the same uncertain delivery. |
| `abandon` | Record an explicit operator decision to stop pursuing an uncertain or retry-authorized delivery, with a reason. |

Only a dispatcher that owns a committed claim may try admission. Resolve the saved `workspaceId` and `sessionId` to the exact target and recheck access. Submit the saved text through the host's normal scoped user-input API with ordinary admission and approval behavior. The input kind can inform how the operator sees the schedule. The host must use the original operation key as the durable admission idempotency key, or map it persistently to the same scoped input ID. The admission boundary must atomically deduplicate the key with committing the input, including across restarts. Reusing a key with a different scope or payload must fail. A receipt confirms input admission. Completion of the requested work is tracked by the session.

If the process crashes after submission but before recording the receipt, reopen the claim as uncertain after fencing its former owner. Look up the original key in the durable admission store. If the input exists, record its receipt with `acknowledge`. If the outcome is unknown, leave it uncertain until the operator explicitly authorizes an idempotent retry or abandons it. A retry claims a new attempt while using the original scope, text, and operation key. Keep admission deduplication evidence for as long as that key can be retried. Without durable idempotency or conclusive receipt lookup, an ambiguous submission must stay unresolved or be explicitly abandoned.

## Single host timer

1. At scheduler startup, load the committed snapshots, recover orphaned claims, and make eligible planned or authorized deliveries available to the dispatcher. Settings and listing only read snapshots. A preview has no side effects.
2. Arm one timer for `nextDeadline`. A past deadline calls for immediate planning. When the deadline exceeds the platform timer limit, re-arm when that bounded wait ends. Disarm the timer when the result is `null`.
3. On wake, re-read the clock and committed snapshots and plan at most one occurrence per due schedule in that pass. Send committed plans to the dispatcher. Recompute and re-arm after persisted schedule changes, outbox settlement, scheduler startup, and host wake or clock-change notifications where available. Blocked schedules stay out of the timer calculation until their outbox clears. Dispatch and recovery are driven by committed state changes and explicit decisions.
4. The host gives a due delivery the same input-admission controls as interactive input. This package schedules no shell, model, or tool operations.

## Pinned design references

- DSH at `841f76d3c51966375ebed9b25512ebce4ac02079` describes late session delivery and latest-only fixed-rate catch-up after downtime. The same elapsed-time policy here uses an explicit first slot and constant-time arithmetic. [Schedule guide](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/user/guide/schedule.md) · [Bounded fixed-rate note](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/.agents/notes/archived/simplification/2026-08-09-bounded-fixed-rate-schedule.md)
- ZCode at `a4b4445141eb7d3b3e99eada9292775383bfc44e` documents workspace ownership and a scheduled input's stable source identity. This package binds both workspace and session at creation and retains the occurrence identity through recovery. [Workspace selection](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/docs/testing/automation-workspace-selection-boundary.md) · [Scheduled tasks view](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/docs/ui/scheduled-tasks-main-view.md)
- OpenCode at `3fed2773f14e5985c36dbfaacff08177ecf29a69` exposes read-only list and get separately from operator actions. Its resume semantics retain a late one-shot and advance recurring timers to the next slot. [Automation endpoints](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/protocol/src/groups/automation.ts)

## Build and test

Run `npm run build` and `npm test` with Node 24 and the development dependencies available. `npm pack` builds the ESM entry and declarations. The archive is installable without Neo workspace packages.
