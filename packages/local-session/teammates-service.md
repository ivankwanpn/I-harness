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
- `createTeammateActorHost` with `reportFact` that calls `supervisor.report({...fact, expectedRevision: current})`; real child terminal facts and cumulative usage come back through the watcher.
- A separate read-only ledger wrapper for `listAgents` and `waitAgent`, so those reads do not block behind an in-flight supervisor pump or consume mail.

On construction the service rehydrates every launched non-dead child:
1. reads the durable supervisor state;
2. calls `actorHost.ports.launchMember` with the member's durable spawn fields (this validates the actor binding journal, reopens the same child session and writer, and reconstructs role-scoped tools/permissions);
3. runs `supervisor.execute()` to pump any outstanding durable effects. Existing dispatch intents/results/ambiguous records prevent already-confirmed or ambiguous work from repeating.

`service.restored` lists `{memberId,sessionId}` for the children reopened during construction. Tests reconstruct a new service from the same ledger/bindings after closing the first one and verify revision, receipts, completion mail count, dispatch count, root status, agent list, root sink inputs/turns and model generation calls are unchanged; a subsequent host-origin message to the resumed child still runs a new real turn.

## Service methods

- `service.root`, `service.rootActor`, `service.restored`
- `service.listAgents() -> {root, agents, revision}` — read-only non-dead member views (`id,name,role,status,parentId,depth,isRoot,description,activeTurnId`); root is included as `isRoot:true`.
- `service.inspect() -> supervisor.inspect() + {root, agents}` — read-only full state/events/effects/dispatches/ambiguous/unresolved plus views.
- `service.spawn({role, description, prompt, name?, operationId})` — host-authenticated root `spawn` with `kind:'fresh'`, `brief:prompt`; omitted `name` gets the first unused `<role>-<n>` active name. Returns the supervisor result plus `member` view. Durable acceptance, not completion.
- `service.send({target, message, messageId})` — resolves `target` against current non-dead names/ids and dispatches root `send`; returns result plus `targetMember`. Durable acceptance, not delivery/completion.
- `service.interrupt({target, requestId})` — dispatches root `interrupt` on a running child; through the actor host this calls real `session.cancel`, the supervisor records the host-attested `interrupt-result`, and the result includes `interrupt` state and `targetMember`.
- `service.waitAgent({targets?, timeoutMs?}, timing?) -> {timedOut, messages, agents, revision}`:
  - default `timeoutMs` 30000, max 300000, default poll 10ms; `sleep`/`now`/`pollMs` are injectable for deterministic tests.
  - `targets` are current teammate names or ids. If provided, waits until at least one matching pending root message exists **or** every selected target is no longer `running`/`accepted` (`idle`, `offline`, `dead`); unknown target → `TEAMMATE_TARGET_NOT_FOUND`.
  - without `targets`, waits for any pending root mail; if none by deadline returns `timedOut:true`.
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

Combined teammates local-session test count after C5a: ledger 8 + supervisor 4 + crash 10 + actor host 2 + service 2 = **26 tests**. Root `tsc`, local-session declaration build and `scripts/check-boundaries.mjs .` passed after adding the service/tools (re-run before final report).

## Exact remaining wiring and limits

C5b subsequently added the opt-in Desktop production wiring, durable mode journal, real Desktop rootSink, provider-model child factory and approval integration; see [teammates-desktop.md](teammates-desktop.md). The C5a standalone slice itself remains unmounted and fake-model tested as described here.

- **No production catalog mount / Desktop host:** tools are not placed in `sessionToolCatalog`, CLI/Desktop main profiles or workspace tool settings. The root session in tests is represented by the injected `rootSink`; production must provide a real root-session delivery adapter that commits root input and start-turn against the real root session and returns host-attested receipts. No fake root ack is built into the service.
- **Rehydration limitations:** service rehydration handles launched children that are `idle`/`offline`/`interrupted` (reopens binding/session and runs any fresh durable effects). If a child was `running` when the previous process died, the new actor host has no live watcher for its old in-flight input; production needs an orphan-turn reconciliation/cancel policy (reuse core `acknowledgeInterruption`/session recovery) before treating such a child as idle. Service tests restart after all children are quiescent.
- **One input per pure child turn:** inherited from C4 actor host; sequential root message/wait flows are tested. Multiple queued inputs in one running child are not each mapped to distinct pure turn facts.
- **wait_agent semantics:** waits for pending root mail or target quiescence (not strict DSH parity verification against upstream schema); pending mail may be observed before the asynchronous root sink commits its ack. No mail consumption, acknowledgement, wake or timer scheduling is done by wait_agent. `timeoutMs` defaults 30000; zero timeout is an immediate snapshot.
- **Root running state in tests:** first completion notification starts a root turn via `rootSink.startTurn`, leaving root `running`; subsequent child completions are delivered to root without starting another root turn. There is no root model loop/user interface in this slice.
- **Approval/model scope:** same as C4—`'ask-all'` admission with injected role approval policy, workspace edit tools only for edit-capable roles, no general human approval UI, no provider selection UI, no task board, forks, nested teammates or production secrets/credentials. `service.spawn` auto-generates `<role>-<n>` when name is omitted; duplicate explicit names are rejected by the pure domain.
- **Service concurrency:** service mutating methods serialize locally and retry `stale-revision` up to six times for concurrent actor-fact appends; pure/supervisor journaling remains the durable authority. Read-only wait/list use the independent ledger reader and remain transparent while a rootSink delivery is in flight.
