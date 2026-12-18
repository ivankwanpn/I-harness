# Durable local-session teammates ledger and supervisor

This is an isolated local-session adapter over the pure `@ih-neo/teammates` protocol. It provides:

- a durable, session-birth-bound event ledger over the real `@ih-neo/session-commit-log` via `featureJournal`;
- a separate durable dispatch journal for supervisor intents, host-attested results and ambiguous outcomes;
- a supervisor with injected host ports (`launchMember`, `deliverMessage`, `startTurn`, `interruptTurn`) that persists pure transitions before executing derived outbox effects and never retries an unconfirmed dispatch automatically.

It is **not connected** to `localWorkspace`, Desktop, the CLI, a model loop, model tools or the task board. Importing it creates no sessions, starts no turns, registers no tools and performs no model, filesystem or network work of its own. The only I/O is the injected `storage` (tests use the real commit-log storage) when a non-read method is called. No actual actor or model is started here.

Source: [`src/teammates-ledger.mjs`](src/teammates-ledger.mjs), [`src/teammates-supervisor.mjs`](src/teammates-supervisor.mjs). Public entry exports: `TEAMMATES_LEDGER_KIND`, `TEAMMATES_DISPATCH_JOURNAL_KIND`, `teammatesLedgerIds`, `createTeammatesLedger`, `createTeammatesSupervisor`.

## Durable journals and binding

`teammatesLedgerIds(sessionId, birth)` returns two stable commit-log ids under the supplied `root`:

- `events`: SHA-256 namespace for `kind: 'ih-neo/teammates'`;
- `dispatches`: SHA-256 namespace for `kind: 'ih-neo/teammates-dispatch'`.

The event journal header binds:

```js
{
  kind: 'ih-neo/teammates',
  schema: 1,
  sessionId,
  birth,
  rootId,
  config: {
    teamId, rootId, rootSessionId,
    rootAuthorizedCapabilities, availableCapabilities, limits,
  },
}
```

`config` is the effective pure configuration after `createTeammates` validates and normalizes it (default limits filled in, capability arrays in catalog order). `config.rootSessionId` must equal the local `sessionId`; `rootId` may be another opaque host root identity and is bound explicitly in the header. `rootId` and `sessionId`/`birth` are fixed by the header; opening the same `sessionId`/`birth` journal with a changed config, limits, capabilities, root id, or a foreign feature kind fails closed with `FEATURE_JOURNAL_INVALID`. A different `birth` is a different journal namespace, not mixed history.

**Event journal rows contain only canonical pure `TeammateEvent` values**, one per row, with no wrapper, no dispatch receipt fields and no legacy `agent-team` event schema. On every read/replay the adapter first calls pure `replayTeammates(initial, events)`, then replays each raw row with `transitionTeammates(state, row.actor, row.command)` and requires the produced canonical event to deep-equal the persisted row at its exact index. Duplicate rows, non-canonical spellings (for example an untrimmed description), extra/missing fields, wrong team/version/seq, unauthorized commands, a legacy batch `agent-team` event shape or a tampered row throw `TEAMMATES_LEDGER_INVALID`. Legacy `ih-neo/agent-team` history at the same commit-log id is rejected by the feature-journal header check.

The separate dispatch journal header has `kind: 'ih-neo/teammates-dispatch'`, the same session/birth/root/config binding and an `eventLedger` digest of the event header. Its rows are append-only records:

- `{version:1, kind:'intent', dispatchId, effectType, effectKey, effect, eventRevision}`;
- `{version:1, kind:'result', dispatchId, receipt}`;
- `{version:1, kind:'ambiguous', dispatchId, reason}`.

Each dispatch must start with exactly one intent derived from a real pure outbox effect; a result or ambiguous record must close an open intent, and no further record may follow. Receipts have exact shapes and are normalized before persistence. `dispatchId` is deterministic: `teammatesDispatchId(eventHeaderDigest, effect)` hashes the event header digest, effect type and stable outbox key (`operationId` for `launch-member`, `deliveryKey` for `deliver-message`, `wakeId` for `start-turn`, `requestId` for `interrupt-turn`). `readDispatches()` rejects orphan results, duplicate intents, wrong ids/keys/effects and malformed receipts with `TEAMMATES_DISPATCH_JOURNAL_INVALID`. The supervisor additionally verifies that each intent's effect belongs to the pure outbox at its recorded `eventRevision`; a structurally valid intent for a non-outbox effect also fails inspection.

Read-only methods do not create directories, commit logs or dispatch rows. On an empty journal, replay yields revision 0, plan is `[]`, inspect has no events/dispatches and wait is `[]`.

## Ledger API

```js
import {
  createTeammatesLedger,
  teammatesLedgerIds,
} from '@ih-neo/local-session'

const ledger = createTeammatesLedger(storage, root, {
  sessionId,
  birth,
  config, // pure TeammatesOptions; config.rootSessionId === sessionId
  authorize, // optional feature-journal write authorize hook, e.g. assertWorkspace
})
```

- `ledger.read()` returns frozen `{state, events}` or throws; it creates nothing.
- `ledger.apply(actor, command)` is a serialized `featureJournal.change` read-decide-append under the commit-log writer lease. `expectedRevision` is enforced by the pure domain against the latest durable state. Exact duplicate commands (same actor and the same canonical command, including original `expectedRevision`) return `{status:'duplicate', event, state, effects, revision}` with **no append**. Stale/different commands return `{status:'rejected', code, reason, state, effects, revision}` with no append. Applied commands append only the canonical pure event and return `{status:'applied', event, state, effects, revision}`.
- `ledger.readDispatches()` returns folded frozen dispatch entries `{dispatchId,effectType,effectKey,effect,eventRevision,status,receipt,reason}` in intent order.
- `ledger.claimDispatch(effect, eventRevision)` atomically appends an intent only if this effect's dispatch id has no record; returns the new intent or `null` if another writer already claimed it.
- `ledger.finishDispatch(dispatchId, {kind:'result', receipt})` or `{kind:'ambiguous', reason}` appends the terminal record only to an open intent. Invalid receipts throw `TEAMMATES_DISPATCH_JOURNAL_INVALID`; missing/already-closed intents return `null`.
- The returned object also exposes frozen `ids`, `eventHeader`, `dispatchHeader`, `headerDigest` and `initial` for inspection/tests.

`apply` is atomic for the pure event journal. Dispatch intents/results live in the separate dispatch journal because the pure event journal is restricted to canonical pure events; the supervisor ordering below makes the two-journal protocol crash-safe rather than pretending they share one transaction.

## Supervisor API

```js
import { createTeammatesSupervisor } from '@ih-neo/local-session'

const supervisor = createTeammatesSupervisor({
  storage, root, sessionId, birth, config,
  host: {
    async launchMember(effect) { /* fresh session; return {sessionId} */ },
    async deliverMessage(effect) { /* commit target input; return {inputId, turnId?} */ },
    async startTurn(effect) { /* start/resume turn; return {turnId} */ },
    async interruptTurn(effect) { /* stop attempt; return {outcome, summary?} */ },
  },
  authorize, // optional feature-journal write hook
})
```

`host` ports receive the frozen pure outbox effect. Their receipts are host-attested and must have exact shapes:

| Effect | Port | Receipt | Pure host fact derived from the receipt |
| --- | --- | --- | --- |
| `launch-member` | `launchMember` | `{ sessionId }` | `member-launched { operationId, memberId, sessionId }` |
| `deliver-message` | `deliverMessage` | `{ inputId }` or `{ inputId, turnId }` | `message-acked { messageId, memberId: toMemberId, inputId, turnId? }` |
| `start-turn` | `startTurn` | `{ turnId }` | `turn-started { memberId, turnId }` |
| `interrupt-turn` | `interruptTurn` | `{ outcome:'interrupted' }` or `{ outcome:'not-interrupted' }`, optional `summary` only for `interrupted` | `interrupt-result { requestId, outcome, summary? }` |

Receipt ids must be opaque strings. Extra fields, missing ids, an invalid outcome, a summary on `not-interrupted`, an over-limit summary or a non-object receipt are invalid receipts. The supervisor never fabricates an input id, session id, turn id or interrupt outcome, and never submits `message-acked` without such a host-attested receipt or an explicit host `report`.

### Methods and result shapes

- `supervisor.dispatch(actor, command)` accepts only a host-authenticated member actor `{kind:'member', id}` (spawn/send/interrupt etc.). Passing a host actor is rejected with `invalid-actor`; use `report` for host facts. The pure domain still enforces root-only spawn, live sender, target and ancestor rules; rejected commands return `{status:'rejected', code, reason, state, revision, effects}` and execute nothing.
- `supervisor.report(command, options?)` accepts host facts only and fixes the pure actor to `{kind:'host'}`. Allowed fact types: `member-launched`, `message-acked`, `turn-started`, `turn-completed`, `turn-failed`, `turn-stopped`, `turn-interrupted`, `member-offline`, `interrupt-result`, `dispose`, `recover-quarantine`. Member commands are rejected with `invalid-command`; extra fields or stale revisions are rejected by the pure domain. The caller is responsible for reporting only host-attested facts (for example a target input id it verified in the target session). G3 Phase2 uses `recover-quarantine` here as the host-only durable quarantine marker; a stale-revision report retry policy and identical-receipt idempotence live in the service `reportFact` wrapper, not in this supervisor. G3 Phase3b adds `report(command, {pump:false})`: it persists the host fact to the event ledger without executing any derived outbox effect and returns current planned effects in the normal result shape; the service uses this during graceful shutdown so terminal receipts/completion mail become durable without new delivery/start-turn effects.
- `dispatch` and `report` commit the pure transition first, then pump the outbox, then return the **current post-execution** state:
  - applied: `{status:'applied', event, state, revision, effects, execution}`;
  - exact duplicate: `{status:'duplicate', event:originalEvent, state, revision, effects, execution}` (no append, no repeat of confirmed ports; fresh un-attempted effects may still be pumped);
  - rejected: `{status:'rejected', code, reason, state, revision, effects}`.
- `execution` is the report from the pump that ran during this call:
  - `executed`: new port calls that completed with a persisted result receipt (`{dispatchId,effectType,effectKey,receipt}` in call order);
  - `recovered`: result receipts reconciled to their derived pure host fact during this pump (`{dispatchId,effectType,effectKey,status:'applied'|'duplicate',event}`). This includes facts from ports called earlier in the same pump and facts recovered after a restart;
  - `ambiguous`: intents/ports that became durably ambiguous during this pump (`{dispatchId,effectType,effectKey,reason}`); includes stale intents fenced on restart;
  - `pendingFacts`: result receipts whose derived fact could not be confirmed against current domain state (`{dispatchId,effectType,effectKey,code,reason}`), e.g. a conflicting concurrent race. They are never turned into invented facts.
- `supervisor.execute()` pumps durable work and returns `{revision,executed,recovered,ambiguous,pendingFacts}`. On restart it first fences any unowned open intent as ambiguous, reconciles already-durable result receipts into pure facts without calling ports, and then executes fresh effects whose dispatch has no record.
- `supervisor.plan()` returns frozen `planTeammates(state)`; `supervisor.replay()` returns frozen `{state,events,revision}`; `supervisor.inspect()` returns `{sessionId,birth,rootId,config,revision,state,events,effects,dispatches,ambiguous,unresolved}`; `supervisor.wait(actor)` returns frozen pure `waitMessages(state, actor)`. These are read-only and never consume or acknowledge mail, call host ports, create dispatch intents or append events. `unresolved` lists dispatches that are open, ambiguous, or result receipts whose fact is not yet reflected.

All results, events, dispatches and state returned by these methods are deeply frozen.

## Ordering, idempotence and crash boundaries

Every pump iteration:

1. reads/replays canonical events and validates dispatch entries against the outbox at their recorded revision;
2. fences unowned `intent` entries as `ambiguous` (they may have been handed to a host in a lost process);
3. for each `result` receipt not yet reflected in pure state, reports its derived host fact against the **current** `expectedRevision` (no port call);
4. if no fact needed recovery, takes fresh `planTeammates(state)` effects; for each effect with no dispatch record, atomically appends an `intent` **before** the port call, invokes the port once, normalizes the receipt, persists a `result` before reporting the fact, then loops to report that fact and derive any follow-on effects. A port throw/invalid receipt is persisted as `ambiguous`. An effect that already has any record (intent, result or ambiguous) is never passed to a port by the pump.

The pure event transition is always persisted before its effects are planned or executed. Exact duplicate commands never append or rerun already confirmed ports. `message-acked` comes only from a host receipt's `inputId`/optional `turnId` or a host `report`.

Crash boundaries covered by tests with the real commit-log and a fake host:

| Crash point | Durable state | Restart behavior |
| --- | --- | --- |
| After pure event append, before any dispatch intent | Event only | Fresh effect has no record; `execute()` calls the port once and continues. |
| Before intent append | Event only, no intent | Same as above (never handed to host). |
| After intent append, before port call | Intent, no host call | `execute()` fences the intent ambiguous; port is never called automatically. |
| After port succeeds, before result append | Intent, port call happened once | `execute()` fences ambiguous; port is **not** called again; no fact is invented. Host must reconcile externally. |
| After result append, before derived fact | Result with host receipt | `execute()` reports the pure fact from the receipt without recalling the port, then continues follow-on effects. |
| After derived fact, before later effects | Event plus result | Already-applied receipt is skipped; fresh follow-on effects run once; earlier port is not recalled. |

Tests cover all four effect kinds for unconfirmed/ambiguous paths and result-fact recovery: launch/spawn, message delivery, turn start and interrupt. A port failure or invalid receipt at execution time is also recorded ambiguous (not retried on restart). This is at-most-once dispatch for unconfirmed work; `ambiguous` is a terminal, host-visible outcome in this slice and there is no automatic un-fence/reconcile API. A host that needs to resolve ambiguity must reconcile against its own target/session history and handle it outside the automatic pump; do not delete or rewrite dispatch rows without an explicit recovery design.

Concurrency: all supervisor methods serialize through an in-process promise chain, and `featureJournal.change` uses the commit-log writer lease for cross-process atomicity of each journal append. Two different commands racing with the same `expectedRevision` produce one applied event and stale rejections for the other. The supervisor is designed for one active effect-executing supervisor per session birth: if another supervisor concurrently sees an in-flight intent it does not own, it fences it ambiguous rather than risk a duplicate port call. Read/write authorization can be injected with `authorize`.

## Caveats and current non-goals

- No real model, provider, Desktop/CLI/local-session workspace wiring, tool registration, UI or task board integration. All host effects are exercised with in-process fakes; tests use real commit-log storage on disk.
- No forked/nested teammate spawning or task ownership in this slice (those remain outside the pure package as documented there).
- A dispatch intent that is ambiguous has no automatic retry or in-band resolution; at-most-once safety takes precedence over liveness. `pendingFacts` is surfaced for conflicts; normal receipt recovery is automatic.
- `report` is a trusted host surface. Never expose it or a host actor to a model as a tool argument; model-originated commands must go through `dispatch` with a host-authenticated member actor.
- Session relocation/cleanup allowlists are not changed here; the journal root is caller-provided.
- The ledger is a separate feature-journal namespace from `ih-neo/agent-team`, goal v3 and all other local-session journals.

## Tests

`test/teammates-ledger.test.mjs`, `test/teammates-supervisor.test.mjs`, `test/teammates-supervisor-crash.test.mjs` provide 22 Node 24 Vitest cases over the public exports and real commit-log storage:

- empty read-only wrappers create no files; public export identity; header/config/root/birth binding; legacy header rejection;
- canonical pure-event rows only, separate dispatch journal, malformed/legacy/duplicate/extra-field row rejection, orphan/duplicate/non-outbox dispatch rejection and invalid receipt refusal;
- serialized transitions, stale revision rejection, exact duplicate idempotence, concurrent writer race;
- spawn auto-executes launch → initial delivery → start-turn; duplicate spawn does not repeat ports; host turn completion derives and delivers completion mail and starts the parent turn once; interrupt executes `interruptTurn` and reports interrupted/not-interrupted; read-only wait does not consume pending mail; port failure/invalid receipt becomes ambiguous and is never retried;
- crash recovery at each dispatch boundary (event persisted, before/after intent, after port/before result, after result/before fact, after fact/before later effects) for launch, delivery, turn start and interrupt, asserting call counts never duplicate and recovered receipts commit only host-attested input/turn/session ids.
