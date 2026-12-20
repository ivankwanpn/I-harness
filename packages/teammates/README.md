# @ih-neo/teammates

Durable, pure collaboration protocol for a root Lead and its teammates: identity, role capability ceilings, mail acceptance receipts, turn facts, interruption authority, parent notifications and strict event replay.

> **Current scope:** this package is a pure state machine, planner and read-helper library. It does **not** create or run models/providers, sessions, tools, files, timers, network calls or Desktop/CLI integration. It adds no model tool and spawns no agents. Importing it cannot start a teammate. A host supervisor and concrete actor loop are still required; see [Host responsibilities](#host-responsibilities-and-current-non-goals).

Node.js 24 ESM. Zero runtime dependencies (only built-in `node:crypto` and `node:util` for hashing and plain-data comparison). Workspace entry: `src/index.ts`; packed entry: `dist/index.js` with `dist/index.d.ts`. The workspace scripts are `build`, `test` and `prepack`; run the test suite on Node 24.

## Status and relationship to the rest of Neo

This is a new independent package. It is **not connected** to `local-session`, Desktop, the CLI, `agent-team`'s task board, `delegated-sessions`, `model-work` or any model runtime. It does not wrap those packages and declares no dependency on them. Task ownership and task-board changes stay in the task board; this protocol has no task command and task changes never set a wake or deliver mail. An interruption here preserves queued protocol mail and the member's durable identity/session binding, but does not create, alter or release task ownership.

The protocol is inspired by the DSH 0.3.0-rc.3 teammates split between durable coordination state and a host-owned actor loop, adapted into a smaller pure Neo contract. In particular:

- Only a host-attested actor principal can act. Model-supplied text can name a target, a role request or a message body; it cannot supply caller identity, authority fields, role definitions or capability grants.
- Only the root Lead may spawn, and only `fresh` spawns are supported. The resulting tree is flat: every child is a direct descendant of `lead`. Structural ancestor helpers remain generic so a later supervisor can extend nesting without weakening the rules.
- Completion/stop/failure/interruption facts come only from the host. The domain never invents turn outcomes or treats a dispatched call as confirmation.
- A message is accepted (pending) before the host dispatches it. It becomes acknowledged only when the host commits the target's target-session input id. Redelivery is derived from durable receipts with stable idempotency keys.

## Quick start

```js
import {
  createTeammates,
  planTeammates,
  replayTeammates,
  transitionTeammates,
} from '@ih-neo/teammates'

const all = ['read', 'search', 'edit', 'testExecute', 'command', 'delegate', 'interrupt']
const initial = createTeammates({
  teamId: 'team-1',
  rootId: 'root-session',
  rootSessionId: 'root-session',
  rootAuthorizedCapabilities: ['read', 'search', 'edit', 'testExecute', 'command', 'delegate', 'interrupt'],
  availableCapabilities: all,
  limits: { maxMembers: 4, maxMessageChars: 1024 },
})
const host = { kind: 'host' }
const root = { kind: 'member', id: 'root-session' }
const events = []
let state = initial

function commit(actor, command) {
  const result = transitionTeammates(state, actor, {
    ...command,
    expectedRevision: state.revision,
  })
  if (result.kind !== 'applied') throw new Error(`${result.code}: ${result.reason}`)
  // Production host: atomically append result.event at (teamId, seq/revision) before using effects.
  events.push(result.event)
  state = result.state
  return result
}

// 1. Lead accepts a spawn intent; only launch-member is outstanding.
const spawned = commit(root, {
  type: 'spawn',
  operationId: 'spawn-alpha-1',
  name: 'alpha',
  role: 'implementer',
  description: 'Implement slice A',
  brief: 'Read the design and implement slice A.',
  kind: 'fresh',
})
const launch = spawned.effects.find((effect) => effect.type === 'launch-member')

// 2. Host creates a fresh session idempotently for launch.operationId and confirms launch.
const launched = commit(host, {
  type: 'member-launched',
  operationId: launch.operationId,
  memberId: launch.memberId,
  sessionId: 'session-alpha',
})
// launched.effects contains deliver-message for the initial brief, then start-turn.

// 3. Host commits the brief into the target session, then records the returned input id.
const delivery = launched.effects.find((effect) => effect.type === 'deliver-message')
commit(host, {
  type: 'message-acked',
  messageId: delivery.messageId,
  memberId: delivery.toMemberId,
  inputId: 'alpha-input-1',
})
const started = commit(host, {
  type: 'turn-started',
  memberId: launch.memberId,
  turnId: 'alpha-turn-1',
})

// 4. Lead sends more work. It stays pending until a target input id is committed.
const sent = commit(root, {
  type: 'send',
  messageId: 'msg-1',
  target: { kind: 'name', name: 'alpha' },
  body: 'Report the test output.',
})
console.log(sent.effects.filter((effect) => effect.type === 'deliver-message'))
// A new delivery action with deliveryKey "~tm-deliver:msg-1" is derived until acknowledged.

// 5. Only durable events are needed to rebuild the projection with the same initial options.
state = replayTeammates(initial, JSON.parse(JSON.stringify(events)))
console.log(state.revision, planTeammates(state))
```

`planTeammates(state)` may be called at any time; it recomputes the complete idempotent outbox. An applied transition returns that same outbox snapshot as `effects`, not a one-shot delta.

## Public API

### State, options and limits

- `createTeammates(options) -> TeammateState`: validates host configuration and returns the frozen revision-0 projection with root `lead` (role `coordinator`, status `idle`). `rootId` is the host's durable root identity, `rootSessionId` is the opaque host session/continuation reference. Both options are required; `teamId`, `rootId` and `rootSessionId` are opaque ids (see [Identity and names](#identity-names-and-addresses)). `rootAuthorizedCapabilities` and `availableCapabilities` default to `[]` (fail closed). Unknown capability strings in configuration throw `TypeError`.
- `TeammatesLimits` (all positive safe integers; overrides are supplied with `options.limits`):

  | Limit | Default | Minimum | Meaning |
  | --- | ---: | ---: | --- |
  | `maxMembers` | 8 | 1 | Non-dead members in the tree, **including the root Lead**. |
  | `maxNameChars` | 64 | 1 | Maximum child name length in UTF-16 code units. |
  | `maxDescriptionChars` | 1024 | 1 | Maximum trimmed spawn description length. |
  | `maxBriefChars` | 16384 | 1 | Maximum initial brief length in UTF-16 code units. |
  | `maxMessageChars` | 16384 | 32 | Maximum direct/initial message body length in UTF-16 code units. |
  | `maxSummaryChars` | 8192 | 1 | Maximum trimmed terminal summary; effective bound is `min(maxSummaryChars, maxMessageChars)`. |

  Limits are structural bounds, not token budgets or model context accounting. Bad options/limits throw `TypeError`; no state is created.

- `transitionTeammates(state, actor, command) -> {kind:'applied', event, state, effects} | {kind:'rejected', code, reason}`: pure command planner. `state` must be a projection returned by this package; a JSON clone or other object throws `TypeError`. Rejections do not change state, append an event, or consume names/capacity/message ids. Every command includes `expectedRevision`; stale revisions are rejected before any effect.
- `replayTeammates(initial, events?) -> TeammateState`: strict replay onto the same revision-0 projection. See [Replay](#replay-durability-and-idempotence).
- `planTeammates(state) -> readonly TeammateEffect[]`: complete pure outbox derived from state. Never dispatches.
- `getMember(state, id)`: exact lookup including dead tombstones. `resolveMember(state, target)`: resolves `{kind:'id', id}` or `{kind:'name', name}` against the current non-dead catalog; a dead name never resolves, so a replacement with the same name resolves to the new identity only. `pendingMessages(state, memberId)`: pending mail for one recipient. `waitMessages(state, actor)`: pure self-only wait helper; returns that authenticated member's pending messages in creation order and never acknowledges, consumes or wakes anything. A quarantined member is not live for waiting and gets `[]` (its mail is still visible through `pendingMessages`). `effectiveCapabilities(state, memberId)`: derived capability intersection for a non-dead member; dead/unknown members return `[]`. `getAncestors`, `getDescendants`, `isAncestor`: structural tree reads (`isAncestor` is strict, never self).

Every member projection includes `recovery: TeammateRecovery | null`. It is `null` for healthy members (including every pre-existing lifecycle state) and is set only by the host-only `recover-quarantine` command described in [Orphan recovery quarantine](#orphan-recovery-quarantine-pure-foundation). `TEAMMATE_RECOVERY_CODES` is the frozen list `['orphan-running', 'dispatch-ambiguous']`; `TeammateRecoveryCode`, `TeammateRecovery` and `RecoverQuarantineCommand` are exported types.

All returned state, events, effects, receipts, reads and configured collections are frozen plain JSON-compatible data. Do not persist a projection as the source of truth; persist the initial options plus events.

### Roles and capability ceilings

`TEAMMATE_CAPABILITIES` is the frozen abstract capability universe: `read`, `search`, `edit`, `testExecute`, `command`, `delegate`, `interrupt`. These are abstract domains, not tool names. `TEAMMATE_ROLE_CATALOG` is the frozen trusted catalog; `TEAMMATE_ROLES`, `CHILD_TEAMMATE_ROLES`, `ROOT_ROLE` (`coordinator`) and `ROOT_NAME` (`lead`) are exported constants.

| Role | Spawnable child? | Trusted allowlist |
| --- | --- | --- |
| `coordinator` | No — root only | all seven capabilities (ceiling only) |
| `architect` | Yes | `read`, `search` |
| `implementer` | Yes | `read`, `search`, `edit`, `testExecute`, `command` |
| `test_engineer` | Yes | `read`, `search`, `testExecute` |
| `reviewer` | Yes | `read`, `search` |
| `diagnostician` | Yes | `read`, `search`, `testExecute` |

`deriveCapabilities({ role, rootAuthorized, available })` computes exactly:

```
effective = rootAuthorized ∩ TEAMMATE_ROLE_CATALOG[role].allowlist ∩ available
```

in canonical capability order. Unknown role text (including `lead`, `root`, `admin`, casing/spacing variants, prototype keys and non-strings) returns `[]`. Unknown capability strings in derivation inputs are ignored; non-array inputs throw `TypeError`. `effectiveCapabilities(state, memberId)` applies the host's stored `policy.rootAuthorizedCapabilities` and `policy.availableCapabilities` to the member's role. None of these functions grant a tool or approval. A member's name, description, brief, message body or requested role string never contributes a capability. Child roles never receive `delegate` or `interrupt` from the trusted catalog. The host must still enforce its own tool approvals, sandbox and runtime availability; capabilities are policy ceilings only.

**Least-privilege role truthfulness (C6c):** `test_engineer` is a read/search/test-execution role only and never has an `edit` or `command` ceiling, even when the root authorizes them. `diagnostician` has `read`, `search`, and the future-facing `testExecute` ceiling only—no `edit` or `command`. `architect` and `reviewer` remain read/search only. `implementer` keeps the abstract `edit`, `testExecute` and `command` ceilings, but `testExecute`/`command` are **not effective** unless the host both authorizes and actually implements those tool families. Desktop currently advertises only concrete, enforced child capabilities `read`, `search`, `edit`; no approved test runner or shell-command tool family is wired into child actors yet, so effective capabilities never include `testExecute`, `command`, `delegate`, or `interrupt`. Tests cover all five child roles plus coordinator under this Desktop-like availability, and verify `test_engineer` cannot edit even with root-authorized `edit`.

## Identity, names and addresses

- Opaque ids are trimmed, whitespace-free, well-formed strings of 1–256 UTF-16 code units (`TeamId`, `MemberId`, `SessionId`, `MessageId`, `InputId`, `TurnId`, `OperationId`, `RequestId` are distinct semantic string roles). The host chooses `teamId`, `rootId`, `rootSessionId`, turn ids, target input ids and sessions. Protocol-generated ids use the reserved prefix `~tm-`: child member ids (`~tm-m-…`), initial message ids (`~tm-i-…`), completion message ids (`~tm-c-…`) and wake ids (`~tm-w-…`) are deterministic hashes of durable inputs. `rootId` and client-supplied `messageId` must not start with `~tm-`.
- Root name is always `lead`, role `coordinator`, depth 0. Child names must match `^[a-z][a-z0-9_-]*$`, fit `maxNameChars`, and must not be `lead`. Active (non-dead) names are unique across the whole tree; collisions return `name-taken`. A dead member's name becomes available again, but the old member id never becomes valid again. Messages addressed to the old id remain unavailable/cancelled and are never redirected. Once the root is dead no live member remains (dispose is bottom-up), so no spawn/send can succeed; root resolution also returns none.
- Generated child ids are independent of the child name and role. Re-spawning the same name after disposal creates a new id. An `operationId` is single-use for the lifetime of the team, including after the member is dead (`duplicate-operation`). The same session id cannot be bound twice, including tombstones (`session-in-use`). Sessions are opaque host references; this package never opens or validates an underlying session.
- The caller principal is separate from the command: `TeammateActor` is either `{ kind: 'host' }` (host-attested lifecycle facts) or `{ kind: 'member', id }` (a live member acting in its own turn). Extra fields on an actor or a command are rejected. The host must build `actor` from its authenticated live registry, never from model arguments. `send`, `interrupt` and `spawn` have no `sender`/`creator`/`from`/`actor`/`role`/`grants` override fields; those are rejected as `invalid-command` by strict shape validation. A member actor is live only in `idle` or `running`. An offline member may still be a cold-resumable target but cannot issue commands. Host facts require `{kind:'host'}`; member commands require `{kind:'member', …}`.
- Message targets use `{kind:'id', id}` or `{kind:'name', name}`. Name resolution is a convenience over the current non-dead catalog. An accepted but not-yet-launched member resolves, but is not message-ready (`target-not-ready`). A dead or absent target is rejected (`target-unavailable` / `target-not-found`). A self target is rejected (`self-message`). There is no cross-team registry: another team's ids simply do not resolve (`target-not-found`).

## Lifecycle and commands

Members move through `accepted → idle ↔ running`, `idle ↔ offline`, and any non-running non-dead state `→ dead`. `accepted` means spawn intent is durable, no session is bound yet. Only a host `member-launched` fact supplies `sessionId` and moves `accepted → idle`. `running` always has exactly one `activeTurnId`. `offline` is a host-confirmed idle session that remains cold-resumable with its stored `sessionId`. `dead` is a tombstone: session reference retained for audit, no mail delivery, no commands.

| Command | Actor | Rules and durable effect |
| --- | --- | --- |
| `spawn` | Root member, live | Fields: `operationId`, `name`, `role` (one of the five child roles), `description`, optional `brief`, `kind:'fresh'`. Only the root (`lead`) may spawn; any other member gets `root-required`. Checks `maxMembers` counting the root and every non-dead member. Creates the child as `accepted` with `sessionId:null`, parent root, depth 1, and a deterministic member id. A provided brief also creates one pending `initial` message from root to the child. Emits `launch-member`; no message is deliverable until launch is confirmed. `fork`/other kinds are rejected as `invalid-command`. |
| `member-launched` | Host | Fields: `operationId`, `memberId`, `sessionId`. Member must be `accepted`, `operationId` must equal its spawn operation, and the session id must be unused. Binds the session, moves to `idle`, and creates a durable wake if pending mail exists (for example the initial brief). |
| `send` | Live member | Fields: `messageId`, `target`, `body`. Sender is derived from `actor.id`; body must be nonblank well-formed text within `maxMessageChars` (outer whitespace is preserved). Target must resolve to a non-dead, launched member (idle, running or offline), never self. Creates a pending `message`; if the target is idle/offline and has no wake, creates one durable wake id. Sending to a running target queues mail without requesting a new turn. The client `messageId` is unique across all messages, including generated ones. |
| `message-acked` | Host | Fields: `messageId`, `memberId`, `inputId`, optional `turnId`. Records that the target's own durable history committed an input for this message. Message must exist, be pending and be addressed to `memberId`; `(memberId, inputId)` must not acknowledge another message. Sets status `acknowledged` and `delivery:{inputId, turnId:turnId ?? null}`. The protocol cannot inspect target history; the host must only submit an id it verified there. |
| `turn-started` | Host | Fields: `memberId`, `turnId`. Member must be launched, not dead, not running; a turn id is single-use per member. Moves `idle`/`offline → running`, sets `activeTurnId` and clears the durable wake. Also the explicit resume fact for an offline member. Does not acknowledge any message. |
| `turn-completed` / `turn-failed` / `turn-stopped` / `turn-interrupted` | Host | Fields: `memberId`, `turnId`, optional `summary`. Requires the member running on that exact turn. Records one terminal receipt `{memberId, turnId, status, summary: summary ?? null}`, moves the member to `idle`, clears `activeTurnId`, resolves a pending interrupt for that same target/turn (`interrupted` for an interrupted receipt, otherwise `ended`), creates a wake for the finishing member if unacknowledged mail is still pending, and derives one parent notification (below). |
| `member-offline` | Host | Field: `memberId`. Only `idle → offline`; running members must first receive a terminal receipt. Preserves `sessionId` and any wake. |
| `interrupt` | Live member, strict ancestor | Fields: `requestId`, `target`. Target must be a running descendant; only a strict ancestor (never self, sibling, descendant or unrelated) may request. Only one pending request per target is allowed; request ids are unique for the team. Appends a pending interrupt bound to the target's current `turnId` and yields an `interrupt-turn` effect. It does **not** stop the target, alter its status, or discard queued mail. |
| `interrupt-result` | Host | Fields: `requestId`, `outcome:'not-interrupted'|'interrupted'`, optional `summary`. Resolves the matching pending request. `not-interrupted` leaves the target running, records no terminal receipt, preserves queued mail, and allows a later retry with a new request id. `interrupted` is a terminal receipt for the requested turn: it ends the running turn, records the `interrupted` receipt, preserves queued mail, may create a wake for that mail, and derives the parent notification. A `summary` is forbidden for `not-interrupted`. |
| `dispose` | Host | Field: `memberId`. Member must be non-dead, not running, not quarantined, and have no non-dead descendants. Marks it `dead`, clears wake, cancels every pending message addressed to it, and ends any still-pending interrupt targeting it. Already acknowledged mail is unchanged; pending mail from it to live recipients remains deliverable. Session references are retained in the tombstone and never become available for reuse by launch. |
| `recover-quarantine` | Host | Fields: `memberId`, `code` (`orphan-running` or `dispatch-ambiguous`). Marks a `running` member with an active turn as quarantined; see [Orphan recovery quarantine](#orphan-recovery-quarantine-pure-foundation). |

Only the root can spawn, so a team is structurally a flat root-and-children tree. Root dispose is allowed only after all children are dead. The structural helpers still implement general ancestor/descendant checks if nesting is extended later.

### Effects and the pure outbox

`planTeammates(state)` recomputes all outstanding effects; applied transitions return this same frozen list. The host must treat every effect as idempotent work keyed by its stable key and must re-plan after replay. Nothing here executes an effect.

| Effect | Derived when | Stable idempotency key | Host action |
| --- | --- | --- | --- |
| `launch-member` | A member is `accepted` and not quarantined | `operationId` (and `memberId`) | Create a fresh underlying session exactly once for this spawn, then append `member-launched` with its session id. Carries child `memberId`, name, role, description, brief (or null), `kind:'fresh'`. |
| `deliver-message` | A message is `pending`, its target is launched (not accepted/dead) and not quarantined | `deliveryKey: "~tm-deliver:<messageId>"` | Ensure the message body is committed as a target-session input with that idempotency key; reconcile target history by the key if an earlier attempt is unknown; then append `message-acked` with the returned input id. `resume` is true when the target is `offline`; otherwise the session is idle/running. Pending mail to a quarantined target is retained but not planned. |
| `start-turn` | A non-dead launched member is `idle`/`offline`, not quarantined and has a durable `wakeId` | `wakeId` | Start or resume a turn for that session; `resume` is true when offline. `pendingMessageIds` lists currently pending mail in creation order (possibly empty after all inputs were acknowledged before turn start). Once the host starts it, append `turn-started`; that clears the wake. |
| `interrupt-turn` | An interrupt request is `pending` and its target is not quarantined | `requestId` | Deliver/execute the interrupt against the exact target session/turn; then append `interrupt-result` (`interrupted`/`not-interrupted`) or the appropriate terminal turn receipt. |

Effect ordering is deterministic: launches in member creation order, message deliveries in message creation order, turn starts in member creation order, then interrupt requests in request order.

### Wake semantics

`wakeId` is durable state, not a timer. A send to an idle/offline launched target, a pending initial brief at launch, or unacknowledged mail found when a running turn ends creates a wake if none exists. A terminal completion notification pending for an idle/offline parent also creates a wake for the parent. Only `turn-started` (or a successful interrupt ending the turn, which makes it idle with mail-based wake if needed, or dispose) clears/replaces it. Acknowledging pending mail before `turn-started` does **not** clear the wake, so a crash between ack and turn start cannot lose the wake. The planner keeps emitting `start-turn` with `pendingMessageIds: []` until `turn-started` is committed. A root turn started without mail creates no wake and needs no effects; host may report `turn-started` directly.

## Mail, crashes and unknown outcomes

Pending means accepted in durable event history, not acknowledged from the target. There is no separate "delivered" boolean: acknowledgement is exactly `status:'acknowledged'` with a host-verified `delivery.inputId`.

The redelivery protocol is safe only with host idempotence. `planTeammates` always returns the same `deliveryKey` for a pending message until a `message-acked` event commits. `waitMessages(state, actor)` returns the pending list for that member and never consumes it.

Typical crash recovery:

1. **Crash before the target commits the input.** Replay events: the message is still pending and the same `deliver-message` with the same `deliveryKey` is planned. The host may attempt the target commit again; no target input existed yet.
2. **Crash after the target commits input but before `message-acked` is appended.** Replay events: the message is still pending and the same delivery action is planned. The host must check the target's durable history for `deliveryKey`, find the already-committed input id, avoid inserting a second input, and append `message-acked` with that input id. The domain cannot see target history; blindly inserting again would duplicate mail.
3. **Crash after `message-acked` appended.** Replay shows acknowledged mail; no `deliver-message` is derived for it. Further duplicate acks are rejected (`message-not-pending`), and target input ids cannot be reused for another ack to that member (`input-already-used`).
4. **Crash after acknowledgement but before turn start.** The durable wake keeps producing `start-turn`, even when `pendingMessageIds` is empty. The host uses `wakeId` to avoid starting the same turn twice after a crash between starting it and committing `turn-started`.
5. **Crash during launch or interruption.** `launch-member` is keyed by `operationId`/`memberId`; `interrupt-turn` by `requestId`. The host reconciles its created session/interrupt attempt by those keys before repeating. Only a committed `member-launched` fact binds a session; only a committed interrupt result or terminal receipt resolves an interrupt.
6. **Crash during completion notification delivery.** Completion messages are ordinary pending mail with the same target-input ack/reconciliation rules. Their ids and delivery keys are deterministic, so replay cannot derive a second notification for the same terminal turn.

A message sent to a running target yields `deliver-message` without `start-turn`; the host commits it into that session's input queue under the same delivery key, or waits for the target to finish. If the turn ends while the message is still pending, the terminal receipt creates a wake and the planner emits delivery plus start-turn. If it was acknowledged before the turn ended, no new wake is created.

## Interrupts and completion notifications

`makeCompletionMessageId(teamId, memberId, turnId)` returns the deterministic ID associated with that exact terminal turn. Verify the corresponding delivered body as well when matching an existing report. A member can finish multiple turns with identical answers.

- **Authority.** Only a live member that is a strict ancestor of a running target may request an interrupt. With root-only spawn, only the root is an ancestor of children: a child cannot interrupt itself, its siblings, its parent/root, or an unrelated target. The host principal cannot issue `interrupt`; it only reports `interrupt-result` and turn facts.
- **No target mutation on request.** The request is durable and pending; member status, active turn, queued messages and wake remain untouched until a host fact arrives.
- **Result handling.** `interrupt-result not-interrupted` keeps the target running and clears the pending request as `not-interrupted`; queued mail still needs its own ack. A later request needs a new unique `requestId`. `interrupt-result interrupted` ends the requested turn and records the terminal receipt. A direct `turn-interrupted` fact from the host also ends a running turn and marks any pending interrupt for that turn `interrupted`. Any other terminal receipt (`turn-completed`/`failed`/`stopped`) closes a pending request as `ended`. Late results for closed requests are rejected (`interrupt-not-pending`).
- **Preserved work.** Interruption never cancels queued mail, deletes pending messages, changes names/roles/ids, or releases capacity. Unacknowledged mail to an interrupted member creates a wake on that member, so `planTeammates` emits delivery plus a new `start-turn` for the next turn. Task-board ownership is outside this package and is not touched.
- **Parent notifications.** Every terminal turn receipt (`completed`, `failed`, `stopped`, `interrupted`) of a non-root member derives exactly one `completion` message to its parent, with deterministic id `~tm-c-…`, `from` child, `to` parent, `completion:{outcome, summary}`, and body equal to the terminal summary or the bare status when no summary was supplied. It is ordinary pending mail: it must be acknowledged, is redelivered by delivery key, and is delivered/queued according to the parent's status (waking an idle/offline parent, not requesting a new turn for a running parent). A second terminal turn produces a distinct notification; a duplicate terminal fact is rejected and never produces another. Root turns have no parent and produce no notification. There is one notification per terminal turn receipt, not merely one for the member's lifetime.

## Orphan recovery quarantine (pure foundation)

`accepted`, `idle`, `running`, `offline` and `dead` still describe only verified lifecycle facts. An uncertain orphan is **not** a new status: a host quarantines it additively with `member.recovery = { code, turnId }` while `status` stays `'running'` and `activeTurnId` stays set. `code` is `'orphan-running'` (the recorded running turn may be an orphan whose liveness the host cannot verify) or `'dispatch-ambiguous'` (a host dispatch around this running turn may or may not have reached the target); `turnId` is always copied from the stored `activeTurnId`, never supplied by the caller. Healthy members have `recovery: null`. The marker is derived only from an applied `recover-quarantine` event; there is no side-channel mutable flag.

- **Host-only marker.** `recover-quarantine` has exactly `type`, `expectedRevision`, `memberId` and `code`. A member actor is rejected `unauthorized` (so neither the lead nor the target can self-quarantine); extra fields such as `actor`, `turnId`, `summary` or a nested `recovery`, or an unknown code, are `invalid-command`. `memberId` must be opaque (`invalid-member`) and resolve (`member-not-found`); a dead member is `member-not-live`; a non-running member is `invalid-transition`; an already flagged member is `already-quarantined`. Repeating the command is not command-idempotent: exact duplicate **events** are handled by replay.
- **Fail-closed planning.** While a member is quarantined, `planTeammates` emits no `launch-member`, `deliver-message`, `start-turn` or `interrupt-turn` effect for it. Pending mail addressed to it (including a completion notification when a quarantined parent is the recipient) and any already-pending interrupt request stay in durable state as pending; they are never acknowledged, cancelled or consumed by quarantine, and simply remain unplanned until settlement. Pending mail from a quarantined sender to other live recipients is unaffected. Existing acknowledged mail is untouched.
- **No new work or authority.** A `send` whose target is quarantined is rejected `target-quarantined` (whether addressed by id or name); a quarantined sender or interrupt requester is rejected `member-quarantined`. A `spawn` by a quarantined root is `member-quarantined`. An `interrupt` targeting a quarantined member is rejected `target-quarantined` (after the existing strict-ancestor check), and `turn-started` for it is rejected `member-quarantined`, so no new turn can start. `interrupt-result not-interrupted` cannot resume a quarantined target (`member-quarantined`).
- **No silent exit or disposal.** `member-offline` and `dispose` on a quarantined member are rejected `member-quarantined`; the existing running/dispose guards also still apply. There is no force-clear, force-offline or operator-dismiss command in this phase. A host may record a truthful terminal fact for the exact turn (for example an operator-confirmed stop expressed as `turn-stopped`/`turn-failed` with the matching `turnId`) and that settlement is the verified exit.
- **Atomic terminal settlement.** A host-attested `turn-completed`, `turn-failed`, `turn-stopped` or `turn-interrupted` for the flagged member clears `recovery` in the same applied event that records the existing terminal behavior: status returns to `idle`, `activeTurnId` clears, one receipt is appended, pending interrupts for that turn are resolved, pending mail now creates a wake, exactly one pending completion notification is derived for a non-root member, and `planTeammates` resumes delivery/start-turn on the post-settlement state. A matching `interrupt-result interrupted` settles through the same terminal path and clears `recovery`. Only host-attested terminal facts can do this. A terminal fact naming a different turn or member is rejected `turn-not-active` and leaves the marker intact; a repeated terminal fact is likewise rejected and never adds a second receipt or parent notification. The marker never auto-clears because a host or model calls a dispatch "probably fine".
- **Read projections.** `getMember` and state `members` expose `recovery` for every consumer. `resolveMember` still resolves a quarantined non-dead identity, while `waitMessages(state, memberActor(id))` returns `[]` for it; `pendingMessages` continues to show the retained mail. `pendingMessages`, `effectiveCapabilities` and structural helpers are pure reads and do not grant execution. Service-level `listAgents`/`waitAgent` (outside this package) are **not yet updated**: the actor/service integration must surface `recovery` as blocked (never as plain live/running) and treat a blocked target's wait as blocked rather than keeping the caller waiting until timeout on mail that this planner will not deliver.
- **Replay.** Quarantine is carried only by its normal durable event. Strict replay revalidates host-only attribution and exact command shape: a persisted `recover-quarantine` with a member/forged actor, unknown code, extra or missing fields throws `TypeError`, as do gaps and conflicting reuse of an already-applied sequence. Exact duplicate quarantine/settlement events are skipped idempotently and yield the same frozen projection and suppressed/resumed outbox. Replaying the prefix before the quarantine event shows `recovery: null` and plans the old delivery again; replaying the prefix before a terminal settlement keeps the marker.

### Pending host/actor integration (not in this phase)

This package slice only defines and enforces the pure facts, guards, settlement and replay. `local-session` supervisors, Desktop/CLI actors, persistence adapters, `listAgents`/`waitAgent` views and any UI are unchanged. The next integration step must:

1. On startup/recovery, when a durable member is `running` but the host cannot verify its recorded turn is still live, append a host `recover-quarantine` event (`orphan-running`, or `dispatch-ambiguous` when an in-flight dispatch outcome is unknown) before executing any planned effect; replay and re-plan.
2. Make every actor/supervisor loop refuse to run new turns or deliver mail for a flagged member and rely on the pure outbox suppression; reconcile an ambiguous dispatch against host/target durable history and, only when liveness/termination is verified, append the matching host terminal fact (or `interrupt-result interrupted`) to settle and resume. Member-facing tools already receive `target-quarantined`/`member-quarantined` rejections from `transitionTeammates`.
3. Project `member.recovery` in `listAgents` as blocked (for example `blocked: recovery !== null` plus the `{code, turnId}` marker, and/or a blocked display status while raw protocol status stays `running`) and make `waitAgent` treat flagged targets as blocked immediately rather than as live/waiting until timeout; retained pending mail must not be shown as delivered or consumed.
4. Decide separately whether operators need an explicit non-terminal disposition command (for example verified-offline/dismiss with its own audit event). It is deliberately absent here so no fake terminal receipt or silent marker clear is possible.

## Replay, durability and idempotence

A persisted event is:

```json
{
  "version": 1,
  "teamId": "team-1",
  "seq": 3,
  "revision": 3,
  "actor": { "kind": "member", "id": "root-session" },
  "command": { "type": "send", "expectedRevision": 2, "messageId": "msg-1", "target": { "kind": "name", "name": "alpha" }, "body": "Report the test output." }
}
```

- `version` must be exactly `1`; `teamId` must equal the initial team. `seq` and `revision` are both positive safe integers, both equal the resulting state revision, start at 1 and advance contiguously by one for each newly applied event. The actor is persisted and revalidated structurally; commands are re-decided under the same actor, ordering and initial configuration.
- **Exact duplicate events are idempotent.** For any event whose `seq` is at most the number already applied, replay canonicalizes it and compares it with the already-applied event at that index. Exact equality skips it. This supports journals with repeated events or interspersed duplicate appends. Non-equal reuse of an existing sequence, gaps, reversals, mixed teams, unknown versions, extra/missing fields, malformed commands, unauthorized actors/commands and commands that would be rejected under the reconstructed history all throw `TypeError`.
- Pass the **same initial options** (team id, root identity/session, capability policy and limits) to `createTeammates` before replay. Initial configuration is not stored in an event; replaying with tighter limits or different policy can legitimately reject old history. A non-zero-revision or foreign state is not an initial state.
- Getters and proxies in event/command data are not invoked; non-plain objects are rejected. State, event, command, effect, message and receipt objects returned by the package are deeply frozen. Replay does not mutate the caller's event array.
- Only the event list plus initial options is durable. Projections are disposable read models. A host must provide atomic append/CAS at `(teamId, seq/revision)`, retry by replaying on a lost race and never use a stale rejected result.
- Command-level idempotence is **not** a duplicate-command cache: a command with a stale `expectedRevision` is rejected (`stale-revision`). Retrying after a crash means replaying state, inspecting already-applied facts/mail and deriving the outstanding outbox again. Message ids, spawn operation ids, interrupt request ids, turn ids, input acknowledgements and names are unique under their documented scopes.

## Rejections

`transitionTeammates` returns `{kind:'rejected', code, reason}` and never throws for a malformed command/actor; untrusted state projections throw `TypeError` on read/plan/transition. Rejection codes are exported as `TeammateRejectionCode`. Main groups:

- Input shape/content: `invalid-command`, `invalid-actor`, `invalid-role`, `invalid-name`, `invalid-description`, `invalid-brief`, `invalid-body`, `invalid-summary`, `invalid-operation`, `invalid-session`, `invalid-turn`, `invalid-request`, `invalid-input`, `invalid-message`, `invalid-member`.
- Concurrency and scope: `stale-revision`, `capacity`, `name-reserved`, `name-taken`, `duplicate-operation`, `duplicate-message`, `duplicate-turn`, `duplicate-request`, `session-in-use`, `operation-mismatch`.
- Authority and addresses: `unauthorized`, `root-required`, `member-not-found`, `member-not-live`, `member-not-ready`, `target-not-found`, `target-unavailable`, `target-not-ready`, `target-not-running`, `target-quarantined`, `self-message`, `not-ancestor`.
- Lifecycle: `invalid-transition`, `turn-already-active`, `turn-not-active`, `member-busy`, `has-live-descendants`, `already-quarantined`, `member-quarantined`, `interrupt-not-found`, `interrupt-not-pending`, `interrupt-pending`, `message-not-found`, `message-not-pending`, `not-recipient`, `input-already-used`.

## Host responsibilities and current non-goals

This package deliberately stops at pure durable domain facts and planning. A concrete local-session supervisor still has to implement:

- **Persistence and CAS:** durable append-only event storage for the team, consistent initial options, atomic revision check/append, replay on startup/conflict, and garbage collection/archival policy.
- **Actor loop and sessions:** map `MemberId` to authenticated live host actors and to fresh/persisted host sessions; implement `launch-member` by creating a fresh session idempotently; run/resume model turns for `start-turn`; actually commit `deliver-message` inputs into the target session; generate turn ids; report `turn-started` and truthful terminal receipts; report `message-acked` only after verifying the target committed input id; implement `member-offline` and session teardown/reaping.
- **Orphan quarantine:** detect uncertain running turns/dispatches on recovery, append host `recover-quarantine`, suppress the outbox work it flags, reconcile ambiguous host attempts and report only verified terminal facts to settle; project quarantined members as blocked in service-level list/wait views. None of that supervisor integration is wired yet (see [Pending host/actor integration](#pending-hostactor-integration-not-in-this-phase)).
- **Idempotence and reconciliation:** dedupe launch by `operationId`/`memberId`, mail by `deliveryKey`, wake/turn start by `wakeId`, and interrupts by `requestId`; reconcile any unknown outcome against host/target durable history before repeating. The protocol's guarantees hold only when the host honors these keys and commits the attested facts truthfully.
- **Interrupt execution:** translate `interrupt-turn` into cancellation of the exact target turn, report `interrupt-result`/terminal receipts, and ensure a not-interrupted result leaves the target running. A real actor loop must handle input queues, steering/queueing policy for mail delivered while a turn is running, and resuming cold sessions.
- **Enforcement:** tool approval, sandboxing, file/network permissions, working directory and model selection are all host concerns. `effectiveCapabilities` is only a ceiling intersection, not enforcement or a tool allowlist. Hosts must not expose commands/effects as model tools that bypass actor authentication.
- **Not implemented here:** real model/provider calls, filesystem/network I/O, timers/polling, persistent storage adapter, workflow/actor scheduler, model tools, UI, Desktop/CLI/local-session wiring, forked sessions (`kind:'fork'`), nested/child-initiated spawning, task ownership/task board integration, and token accounting. Task-board changes are intentionally not inputs to this protocol and do not wake anyone. No actual teammate is spawned by this package.

## Verification

Package-local checks (Node 24):

```sh
# from packages/teammates, with repo toolchain available
pnpm build    # tsc -p tsconfig.build.json -> dist/*.js, dist/*.d.ts
pnpm test     # vitest run test
```

From the repository root: `pnpm typecheck` (includes `packages/*/src/**/*.ts`), `pnpm check:boundaries`, and targeted `vitest run packages/teammates/test`. The pure Vitest suite covers role ceiling intersections and non-elevation, identity/actor spoofing, capacities/names/bounds, durable spawn/launch, pending mail and wait non-consumption, ack/crash recovery and non-duplicate redelivery, sibling mail vs. interrupt authority, ancestor interruption and preserved queues, offline resume, replacement/stale ids/dead members, exact-once parent notifications, strict replay duplicates/corruption/mixed teams and frozen projections. The recovery suite additionally covers host-only quarantine attribution and spoof rejection, healthy-state `recovery: null`, suppression of launch/deliver/start/interrupt effects with retained unconsumed mail and pending interrupts, blocked sends/spawns/interrupts/turns/offline/dispose for flagged members including root, mismatched-turn and non-terminal non-settlement, atomic clearing on every matching terminal outcome and interrupted interrupt-result exactly once, frozen active/settled replay, exact duplicate events, corrupt quarantine history and conflicting reuse.
# GA4 operator nonterminal disposition

Version 1 remains additive: host-only command `operator-abandon-quarantine {memberId,turnId,code,reason,operatorId}` (trusted host adapter supplies `operatorId`; never model/renderer). It requires exact retained `recovery {code,turnId}` on a quarantined non-root member, nonblank well-formed trimmed reason ≤ 2000 chars, opaque operator id; rejects root-protected, not-quarantined, already-disposed, recovery-mismatch and invalid payloads. One host event records `member.disposition {outcome:'abandoned-unknown',code,turnId,operatorId,reason}` and keeps raw `status:'running'`, `activeTurnId`, `recovery`, `wakeId:null`; no `TeammateTurnReceipt`, answer, usage or completion. Pending inbound mail to that member becomes `cancelled` (acked/outbound untouched); pending interrupts targeting it become `cancelled` (not ended/interrupted). Planner/launch/delivery/start/interrupt/waitMessages guards exclude disposed turns. A host-authored `deliver-message` kind `operator-disposition` with structured `message.notice {outcome,memberId,turnId,code,operatorId,reason}` and `completion:null` is created once per recipient (root always; healthy non-root direct parent if distinct) with deterministic id/body stating side effects and cost are unknown, not success, do not retry as if no side effects occurred. Late real terminal for the retained turn validates summary bounds and records only `member.lateTerminalFact {turnId,status,summary}`; no receipt/message/wake/effect, disposition retained. Identical/conflicting retries reject; other turn/start/interrupt-result/send/dispose reject. Built `dist` refreshed via `tsc -p packages/teammates/tsconfig.build.json`; published exports in package.json still point at dist.
