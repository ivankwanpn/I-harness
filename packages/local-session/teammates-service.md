# C5a root-facing teammate service and model tools

[`src/teammates-service.mjs`](src/teammates-service.mjs) and [`src/teammates-tools.mjs`](src/teammates-tools.mjs) are the root-facing vertical slice over the pure teammates protocol, durable ledger/supervisor and real child actor host. They are exported as `createTeammatesService`, `createTeammatesTools` and `TEAMMATE_TOOL_NAMES` from `@ih-neo/local-session`.

This slice is **not mounted in a production model tool catalog** and has no Desktop/CLI/main host wiring. It is a concrete service + model-tool adapter tested with deterministic fake `TextModel`s over real `localWorkspace` child sessions, real core tools/approval/workspace writes and real commit-log ledgers.

## Service

```js
const service = await createTeammatesService({
  workspace, // localWorkspace facade
  root: { sessionId, birth, memberId? }, // memberId must equal config.rootId when supplied
  config, // pure teammates config; config.rootSessionId must equal root.sessionId
  ledgerRoot,
  actorRoot?, // optional actor binding root forwarded to actor host
  modelFactory, // required child TextModel factory (see actor host)
  rootSink: {
    // Concrete root delivery adapter. Must commit the input into the root's real/durable
    // session history and return the host-attested committed input id. Must not be a
    // fabricated ack from the teammate service.
    async deliverMessage(effect) { return { inputId } }, // optional turnId
    async startTurn(effect) { return { turnId } },
    // optional interruptTurn for completeness; root is not interruptible by descendants
  },
  approveTool?, // optional child tool approval policy
})
```

`rootActor = {kind:'member', id: config.rootId}` and `root = {sessionId, birth, memberId: config.rootId}` are host-authenticated values frozen by the service. Model arguments never supply actor, ownerId, grants, expectedRevision, raw command shape, messageId, operationId or requestId. Model callers only choose allowed tool fields; the tool adapter builds ids deterministically from the host execution context `(sessionId,inputId,start,request,callId)` and calls service methods.

The service composes:

- `createTeammatesSupervisor` with a host adapter that routes child effects to `createTeammateActorHost.ports` and root effects (`sessionId === root.sessionId` and `toMemberId/memberId === config.rootId`) **only** to `rootSink`. Root completion notifications accept the rootSink's committed receipt through normal supervisor dispatch; the service does not fabricate `message-acked`.
- `createTeammateActorHost` with the service's host-only `reportFact` port: real child terminal facts and cumulative usage come back through the watcher. `reportFact` retries stale revisions (bounded), treats an identical already-durable receipt/marker as idempotent `{status:'duplicate'}` success, and lets conflicting facts be rejected, so concurrent child completions are not lost and are never appended twice.
- A separate read-only ledger wrapper for `listAgents` and `waitAgent`, so those reads do not block behind an in-flight supervisor pump or consume mail.

On construction the service performs a **passive recovery prepass before opening any actor or model**, then rehydrates only clean children:
1. reads/inspects the durable supervisor state and dispatch records;
2. for each child that is pure `running`, classifies it read-only from the pure member `activeTurnId`, the actor binding journal (`actorHost.readBinding`) and the child's committed text journal opened read-only (`workspace.location(childSessionId).read(true)` + `openTextEventHistory`). No writer, actor, `loc.execute`, `modelFactory` or model call is made during classification;
3. opens/rehydrates only non-running, non-flagged children via `actorHost.ports.launchMember` (validates binding, reopens child session/writer, reconstructs role-scoped tools);
4. reports host-attested recovery outcomes: a committed terminal child input matching the active turn with no pending inbound-mail residue and no unresolved/ambiguous dispatch is reported as the truthful `turn-completed`/`turn-failed`/`turn-stopped`/`turn-interrupted` fact with the same bounded `{status,answer,usage}` summary (or `null` usage when unreadable); every other running case is marked with host `recover-quarantine` (`orphan-running` or `dispatch-ambiguous`) before any fresh effects. Quarantined children are never opened or auto-woken;
5. runs `supervisor.execute()` to pump outstanding durable effects against rehydrated actors and root routing. Existing dispatch records and pure planner suppression prevent already-confirmed, ambiguous or quarantined work from repeating.

`service.restored` lists `{memberId,sessionId}` only for clean children whose actors were reopened during construction. `service.recovery` is a frozen per-child recovery summary (`action:'terminal-recovered'|'quarantined'|'already-quarantined'|'terminal-rejected'|'quarantine-rejected'`, the fact/code/reason and final revision). A recovered terminal child is deliberately not opened during that construction (zero `modelFactory`/`generate` calls); new intentional host work later lazily calls `launchMember` for it. Tests reconstruct a new service from the same ledger/bindings after closing the first one and verify ordinary quiescent restart behavior is unchanged; a subsequent host-origin message to the resumed child still runs a new real turn.

## Service methods

- `service.root`, `service.rootActor`, `service.restored`, `service.recovery`
- `service.reportFact(fact)` — host-only fact reporting port (also passed to the actor host; never mounted as a model tool and never accepts model arguments in this adapter). Supports terminal turn facts and `recover-quarantine`. Stale revisions are retried against fresh replay state; an identical existing receipt/marker returns `{status:'duplicate',state,revision,effects}` without appending; conflicting facts are rejected by the pure protocol. Hosts use this for an explicit late verified terminal report on a quarantined member.
- `service.listAgents() -> {root, agents, revision}` — read-only non-dead member views (`id,name,role,status,parentId,depth,isRoot,description,activeTurnId,blocked,recovery`); root is included as `isRoot:true`. Healthy agents keep their lifecycle status with `blocked:false,recovery:null`; a member with a pure recovery marker is projected as `status:'blocked'`, `blocked:true`, `recovery:{code,turnId}` and is never presented as live/`running`.
- `service.inspect() -> supervisor.inspect() + {root, agents}` — read-only full state/events/effects/dispatches/ambiguous/unresolved plus views.
- `service.spawn({role, description, prompt, name?, operationId})` — host-authenticated root `spawn` with `kind:'fresh'`, `brief:prompt`; omitted `name` gets the first unused `<role>-<n>` active name. Returns the supervisor result plus `member` view. Durable acceptance, not completion.
- `service.send({target, message, messageId})` — resolves `target` against current non-dead names/ids and dispatches root `send`; returns result plus `targetMember`. Durable acceptance, not delivery/completion.
- `service.interrupt({target, requestId})` — dispatches root `interrupt` on a running child; through the actor host this calls real `session.cancel`, the supervisor records the host-attested `interrupt-result`, and the result includes `interrupt` state and `targetMember`.
- `service.waitAgent({targets?, timeoutMs?}, timing?) -> {timedOut, messages, agents, revision, blocked, blockedAgents}`:
  - default `timeoutMs` 30000, max 300000, default poll 10ms; `sleep`/`now`/`pollMs` are injectable for deterministic tests.
  - `targets` are current teammate names or ids. If provided, waits until at least one matching pending root message exists **or** every selected target is quiescent: no longer `running`/`accepted`, or quarantined/blocked. A blocked target is reported immediately in `agents` (`status:'blocked'`, `blocked:true`, `recovery`) and `blockedAgents`, with top-level `blocked:true` and `timedOut:false`, and is never waited on as live until timeout; unknown target → `TEAMMATE_TARGET_NOT_FOUND`.
  - without `targets`, waits for any pending root mail; if every selected live non-root member is blocked it returns immediately with the blocked projection, otherwise if no pending root mail arrives by deadline returns `timedOut:true`. Retained pending mail addressed to root is still returned read-only; mail queued to a blocked member is not delivered/consumed.
  - `messages` are the current pending root-targeted messages (optionally filtered by sender) read from transparent state. The method never acknowledges, consumes, wakes or mutates mail; `timedOut` is true only when neither pending mail nor target quiescence was observed before the deadline/zero timeout. A zero timeout is an immediate snapshot.
  - Because pending mail is returned as soon as it is durable, a caller may observe `messages` before an asynchronous root sink commit/ack finishes; the supervisor later records `message-acked` only from the sink's committed input id.
- `close()` — closes the actor host/child writers; idempotent.

Root-target delivery is routed only through `rootSink.deliverMessage`/`startTurn`; no root model or human-approval path is invented by this module. In tests `rootSink` records committed inputs with host input ids; the supervisor's completion message becomes `acknowledged` with that id, and a second `waitAgent` sees no pending mail. A held-delivery test pauses the sink before commit and proves pending completion mail is visible repeatedly without being consumed, then becomes `message-acked` once the sink releases the committed receipt.

## Tools

`createTeammatesTools(service, {sleep?, pollMs?, now?})` returns the five frozen `SessionTool`-shaped adapters (`definition`, `effect`, `requiresLiveAdmission`, `execute(args, ctx)`):

| Tool | Effect / live admission | Input schema (additionalProperties:false) | Result |
| --- | --- | --- | --- |
| `subagent` | `execute`, live admission, `confirmEachCall:true` | required `role` (architect\|implementer\|test_engineer\|reviewer\|diagnostician), `description`, `prompt`; optional `name` | `{accepted:true,status,member,revision,eventRevision,note}` — durable acceptance only; note explicitly says not a completion claim. |
| `list_agents` | `read`, no live admission | `{}` | `{root,agents:[...],revision}`. |
| `send_message` | `execute`, live admission, `confirmEachCall:true` | required `target`, `message` | `{accepted:true,status,messageId,target,revision,eventRevision,note}`; never claims receipt/processing/completion. |
| `wait_agent` | `read`, no live admission | optional `targets:[string]`, `timeoutMs:integer 0..300000` | JSON `{timedOut,messages,agents,revision}`. Never consumes mail. |
| `interrupt_agent` | `execute`, live admission, `confirmEachCall:true` | required `target` | `{accepted:true,status,requestId,target,interrupt,revision,eventRevision,note}` durable request; actual interrupted receipt is visible via state/list/wait. |

All tools:

- require `ctx.sessionId === service.root.sessionId` (else `TEAMMATE_SESSION_MISMATCH`) and a non-aborted `ctx.signal` (else `TEAMMATE_ABORTED`);
- strictly validate their own argument keys and types; unknown fields such as `actor`, `ownerId`, `grants`, `expectedRevision` are rejected before any command (`INVALID_TEAMMATE_ARGUMENT`);
- derive model-facing operation/message/request ids from host tool-call coordinates (`teammate-<tool>-<32hex>`), so retries at the same host call coordinates are idempotent at the pure domain; without coordinates a random id is generated;
- turn host-service errors with `TEAMMATE_*` codes into `{errorCode,content}`; storage failures propagate. Service pure-domain rejections become `TEAMMATE_COMMAND_REJECTED` with no changed state.
- descriptions instruct the root model to observe completion with `wait_agent`/`list_agents` rather than assuming `subagent`/`send_message` completed work.

The tool adapter does not add an actor/owner/grant field, does not accept an arbitrary command object, and does not mount itself in `sessionToolCatalog` or any Desktop/CLI profile.

## Tests and evidence

[`test/teammates-service.test.mjs`](test/teammates-service.test.mjs) contains two Node-24 Vitest integration cases using real `localWorkspace`, real core model/tool/approval/workspace files, real commit-log ledgers and deterministic fake `TextModel`s:

1. **Full root tool workflow + restart**
   - Tool names/schema: exact five names, subagent schema required fields, no actor field, descriptions state acceptance-not-completion.
   - Spoofed `actor/ownerId/grants` args → `INVALID_TEAMMATE_ARGUMENT` before any command; wrong tool ctx session → `TEAMMATE_SESSION_MISMATCH`.
   - `subagent` implementer `alpha` → accepted; wait_agent target alpha → idle; real workspace `task.txt` changes `hello\n`→`world\n`; implementer request frames include edit/create tools; approval spy records role-authorized edit; rootSink receives committed completion input `root-input-1`; supervisor completion message becomes `acknowledged` with that input id and receipt summary carries `{answer:'edited task.txt', usage:{knownInputTokens:30, outputTokens:6, totalTokens:36}}`.
   - `list_agents` includes running root lead and idle implementer.
   - `send_message` to alpha → accepted; wait_agent → idle; follow-up real model turn completes, rootSink committed second input; result is `follow-up handled`.
   - `subagent` reviewer `beta` → initial ready turn; `send_message` review task; reviewer request frames never include `edit_workspace_file`/`create_workspace_file`, model-invented edit is unavailable with no reviewer write approval; findings answer `findings: task.txt is world and approved` reaches rootSink committed input; file stays `world\n`.
   - `subagent` slow architect `slow` holds model promise; `interrupt_agent` target slow → real `session.cancel` aborts model once; interrupt state `interrupted`, target idle, receipt summary `Cancelled child actor turn.`, one completion notification and one `interrupt-turn` dispatch; no unresolved effects.
   - Restart: close first service, reconstruct service from same durable ledger/bindings. `service.restored` has all three child session ids; revision, receipts, completion count, dispatch count, root status, agent list, rootSink inputs/turns and model generation calls are unchanged; pending effects/unresolved empty. A post-restart `send_message` to the resumed alpha completes a new real turn and reaches rootSink.
2. **wait_agent timeout and non-consuming mail**
   - Immediate `wait_agent({timeoutMs:0})` with no mail → `{timedOut:true,messages:[]}`.
   - RootSink holds the next delivery before commit. Child completes; `service.waitAgent({timeoutMs:0})` returns `{timedOut:false,messages:[completion pending],agents:[alpha idle]}` twice with the same revision/message and zero root inputs committed — pending mail is observed but not consumed/acknowledged.
- Release sink → root input committed; supervisor records `message-acked` with `inputId:'root-input-1'`; next waitAgent has no messages, inspect shows acknowledged completion, one receipt, no outstanding effects.

### G3 Phase2 passive orphan recovery

[`test/teammates-recovery.test.mjs`](test/teammates-recovery.test.mjs) adds four real commit-log / real child-session / fake-model integration cases. They build a previous host over the same real `localWorkspace`, actor binding journal, supervisor journals and child text logs whose `reportFact` port is a controlled capture/no-op, so a crash between child journal commit and pure fact append (or an unresolved started child) is represented without editing journals by hand; a fresh production `createTeammatesService` is then constructed on that state with a spy `modelFactory`/`generate`:

1. **Committed terminal child recovered without paid work** — child journal is committed `completed` with real answer and usage (`7/3/10` tokens), pure member is still `running`, no pure receipt/completion exists. The new service reports the truthful host `turn-completed` fact once with the same bounded summary as the live watcher, derives exactly one parent completion, delivers it once through `rootSink.deliverMessage`, starts the root turn once, and leaves member `idle`/`recovery:null`, no effects/unresolved. `modelFactory` and `generate` spy counts are zero, `service.restored` is empty and `service.recovery` records `terminal-recovered`. Re-reporting the identical fact returns `duplicate` with no new receipt/completion/root input. A later intentional `send` lazily reopens the actor once (spy factory/generate each 1), runs one new turn and delivers the second completion.
2. **Unresolved started child quarantined before open, blocked projection, persisted restart, late settlement** — previous host's fake model holds the child turn started. New service calls no `modelFactory`/`generate`, records `service.recovery` `quarantined` with `code:'orphan-running'` and reason `started`; pure member stays `status:'running'` with `recovery:{code:'orphan-running',turnId}`; no receipts, no completion messages, no rootSink inputs/turns, `effects:[]`, `unresolved:[]`. `listAgents`/`inspect` project `status:'blocked'`, `blocked:true`, marker; `waitAgent` targeted and untargeted returns immediately (`sleeps===0`, `timedOut:false`, `blocked:true`, `blockedAgents`) instead of waiting 60s; `send` rejects `target-quarantined` (`TEAMMATE_COMMAND_REJECTED`) with no model call. Another new service over the same ledger reports `already-quarantined` with unchanged revision, zero model calls and the same blocked projection. An explicit host `reportFact({type:'turn-completed',memberId,turnId,summary})` for the matching active turn clears the marker atomically, appends one receipt and delivers exactly one completion to rootSink with zero child model calls; an identical duplicate is `duplicate` with no second delivery; a conflicting summary for the same turn is rejected `turn-not-active` with no mutation.
3. **Queued residue + ambiguous dispatch quarantines as `dispatch-ambiguous`** — child journal is terminal but pure member still has pending inbound mail and a supervise delivery dispatch recorded `ambiguous` after the previous actor closed. New service records `dispatch-ambiguous` before effects, keeps the mail pending/unacknowledged with `effects:[]`, delivers no completion/wake, makes zero model calls and projects blocked.
4. **Concurrent completions do not lose facts** — two real children hold model turns, then both are released in the same tick so both watchers race `reportFact` on the same revision. Both `turn-completed` receipts, both idle member transitions and both completion messages/rootSink deliveries exist exactly once; re-reporting either identical fact is `duplicate`.

Verification run on Node v24.22.3 from the DSH runtime: teammates local-session tests (ledger, workspace-checks, supervisor, supervisor-crash, actor-host, service, recovery) = **34 tests passed across 7 files**; root `tsc -p tsconfig.json`, `tsc -p packages/local-session/tsconfig.build.json --noEmit` and `node scripts/check-boundaries.mjs` passed. The previous C5a docs counted 26 tests before the third actor-host/workspace-check files were added; this Phase2 count is the current measured result.

## Exact remaining wiring and limits

C5b subsequently added the opt-in Desktop production wiring, durable mode journal, real Desktop rootSink, provider-model child factory and approval integration; see [teammates-desktop.md](teammates-desktop.md). The C5a standalone slice itself remains unmounted and fake-model tested as described here.

- **No production catalog mount / Desktop host:** tools are not placed in `sessionToolCatalog`, CLI/Desktop main profiles or workspace tool settings. The root session in tests is represented by the injected `rootSink`; production must provide a real root-session delivery adapter that commits root input and start-turn against the real root session and returns host-attested receipts. No fake root ack is built into the service.
- **G3 Phase2 recovery scope and limits:** clean `idle`/`offline` children still rehydrate normally; child `running` members are now handled by the passive prepass described above. The slice is deliberately fail-closed: only a committed terminal child input matching the active turn with no pending inbound-mail residue/unresolved dispatch is reported as terminal; started/queued/missing/corrupt bindings or logs/ambiguous dispatches/queued residue are quarantined. Quarantine does not attempt risky core `acknowledgeInterruption`/`session.cancel` on an old orphan claim, does not auto-resume/auto-wake a quarantined child and does not force-offline/dispose it; an explicit verified host terminal fact for the exact active turn is required to clear it. Root pure `running` state is owned by the root host and is not classified/quarantined by this child prepass. A terminal-recovered child is not opened during that construction (lazy activation happens only on later intentional host work); a fresh construction after pure settlement is clean idle and follows ordinary rehydration. Real cross-process kill/restart and graceful Desktop shutdown/cancel draining are **not implemented or proven** here: tests use a previous host process abstraction/controlled fact port over real durable journals, not OS-level process kill, and no Desktop main/host shutdown code was changed. Ambiguous old intents still fence in the supervisor as before; the recovery prepass reads them and quarantines affected pure-running members.
- **One input per pure child turn:** inherited from C4 actor host; sequential root message/wait flows are tested. Multiple queued inputs in one running child are not each mapped to distinct pure turn facts.
- **wait_agent semantics:** waits for pending root mail or target quiescence (not strict DSH parity verification against upstream schema); pending mail may be observed before the asynchronous root sink commits its ack. No mail consumption, acknowledgement, wake or timer scheduling is done by wait_agent. `timeoutMs` defaults 30000; zero timeout is an immediate snapshot.
- **Root running state in tests:** first completion notification starts a root turn via `rootSink.startTurn`, leaving root `running`; subsequent child completions are delivered to root without starting another root turn. There is no root model loop/user interface in this slice.
- **Approval/model scope:** same as C4—`'ask-all'` admission with injected role approval policy, workspace edit tools only for edit-capable roles, no general human approval UI, no provider selection UI, no task board, forks, nested teammates or production secrets/credentials. `service.spawn` auto-generates `<role>-<n>` when name is omitted; duplicate explicit names are rejected by the pure domain.
- **Service concurrency:** service mutating methods serialize locally and retry `stale-revision` up to six times for concurrent actor-fact appends; pure/supervisor journaling remains the durable authority. Read-only wait/list use the independent ledger reader and remain transparent while a rootSink delivery is in flight.
