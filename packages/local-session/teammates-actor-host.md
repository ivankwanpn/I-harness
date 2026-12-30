# C4 teammate actor host (real child sessions, not a pure supervisor stand-in)

[`src/teammates-actor-host.mjs`](src/teammates-actor-host.mjs) turns the durable supervisor's four host ports (`launchMember`, `deliverMessage`, `startTurn`, `interruptTurn`) into real child actor execution over the existing Neo `localWorkspace` / `openTextSession` / model / tool loop machinery. It is exported as `createTeammateActorHost` from `@ih-neo/local-session`.

This is a bounded vertical slice, not Desktop/CLI wiring: there is no Desktop host integration, model/provider configuration UI, main/root actor agent loop, task-board integration or real human approval UI. `createTeammateActorHost` is not called by `localWorkspace` or `host.mjs`; a caller must construct it, supply the model factory and wire its ports (including routing root-target effects). Tests use deterministic fake `TextModel`s but exercise the real core session, real tool dispatch, real approval callback path and real workspace file edit. No fake no-op child is used.

## API

```js
import {
  createTeammateActorHost,
  createTeammatesSupervisor,
} from '@ih-neo/local-session'

let supervisor
const actorHost = createTeammateActorHost({
  workspace, // localWorkspace facade: location(), workspaceChatTools(), storage, root
  root: { sessionId: rootSessionId, birth: rootBirth },
  config, // pure teammates config (also carries rootAuthorized/available capabilities + limits)
  modelFactory: async ({ memberId, name, role, capabilities, sessionId, description, brief, operationId, kind }) =>
    childTextModel, // TextModel with generate(); host supplies provider/model choice
  reportFact: async (fact, info) => {
    const revision = (await supervisor.replay()).revision
    return supervisor.report({ ...fact, expectedRevision: revision })
  },
  actorRoot, // optional binding journal root; default <workspace.root>/.teammate-actors
  approveTool, // optional (call, ctx, effect, info) => 'allow' | 'deny'
})
```

Returned object:

- `ports`: `{ launchMember, deliverMessage, startTurn, interruptTurn }` — drop-in `host` for `createTeammatesSupervisor`, with root-target effects specially routed by the caller.
- `waitForTurns(memberId?) -> { terminalRecords, errors }` — awaits active watcher turns and returns terminal records (pure host fact + `status`, `answer`, `origin`, `usage`). Useful for tests/operators because `startTurn` returns its receipt before the async child turn completes.
- `terminalFacts()` — frozen completed terminal records observed through the normal watcher path.
- `sessionIdFor(memberId)` — active child session id, if launched/resumed.
- `readBinding(member) -> {status:'valid',binding} | {status:'missing'} | {status:'invalid',reason?}` — passive recovery helper. Reads only the actor binding feature journal and never opens the child session, creates an actor, acquires a writer or calls `modelFactory`.
- `shutdown({deadlineMs?}) -> Promise<{timedOut, requestedTurns, finishedTurns, pendingTurns}>` — bounded graceful shutdown (default 3000ms, clamped 0..60000). Rejects new port calls, aborts each child core queue (per-actor `queueSignal` passed to `loc.execute`) so queued follow-ups cannot auto-start, cancels only live `started` inputs owned by actor turns (never root inputs or queued unstarted work), awaits watcher terminal publication up to the deadline, and abandons unfinished turns at timeout without fabricating a receipt. Abandoned turns ignore late settlement for pure reporting and close their actor resources in the background only if the model eventually settles. Idempotent.
- `errors()` — actor-side errors collected by watchers (e.g. rejected report facts).
- `close()` — closes child executions and writer logs; idempotent. Normally waits active turns; after `shutdown()` awaits the bounded shutdown and any abandoned-turn cleanup.

Additional exported pure helpers used by the service recovery prepass: `teammateChildSessionId(root, memberId)` derives the deterministic child session id from only root identity and member id; `TEAMMATE_ACTOR_TERMINAL_FACTS` maps committed child input statuses (`completed`, `failed`, `stopped`, `cancelled`, `interrupted`) to pure terminal fact types; `summarizeTeammateTurn(settled, usage, limits)` builds the same bounded `{status,answer,usage}` terminal summary for live watchers and passive recovery. `actorHost.readBinding` is implemented with the same role-capability/canEdit derivation as `launchMember`, so a missing, corrupt or mismatched binding is honestly reported instead of opening an actor.

`reportFact` is required and must report a pure host fact without `expectedRevision` by adding the current supervisor revision. This avoids the actor host reaching into supervisor internals. The watcher calls it outside of any host port, so normal completion reports do not re-enter the supervisor while a port is awaited.

## Durable binding and child session creation/resume

For a `launch-member` effect, the actor host derives the effective capability set from the *root-supplied* config ceilings/availability and the trusted pure role catalog:

```js
capabilities = deriveCapabilities({
  role: effect.role,
  rootAuthorized: config.rootAuthorizedCapabilities ?? [],
  available: config.availableCapabilities ?? [],
})
canEdit = capabilities.includes('edit')
```

A deterministic child session id is derived from `[root.sessionId, root.birth, memberId]` (`teammates-<32 hex>`). A separate feature journal `kind: 'ih-neo/teammates-actor'`, `schema: 1`, under `actorRoot`, persists the binding:

```js
{
  kind: 'ih-neo/teammates-actor', schema: 1,
  rootSessionId, rootBirth, memberId, role,
  capabilities: [...], childSessionId, canEdit,
}
```

The binding header includes all of those fields, so reopening the same root/member with a different role, capability set, root identity or edit authority fails closed with `FEATURE_JOURNAL_INVALID`. On first launch the binding is appended before the child session is created. On resume the existing binding is checked; `launchMember` opens the existing child commit log with `writer(true)` and reuses the same child session id. It never creates a second session for the same binding. A binding with a missing child session, or a child session with no binding, is refused (`TEAMMATE_ACTOR_SESSION_MISSING` / `TEAMMATE_ACTOR_SESSION_EXISTS`).

The child location is opened with `{ workspaceEdits: canEdit }`. On resume the actor host verifies the child journal's `workspaceEdits` header matches `canEdit` before executing. The child session is a real schema-4 local session; no direct-human grants, inputs or origin are inherited.

## Role-scoped real tools and approval

The host uses `localWorkspace.location(...).writer()/execute()` and `openTextSession`. The base `TEAMMATE_ACTOR_CAPABILITIES` are `read`, `search` and `edit`. The host can additionally offer `testExecute` when a configured check catalog and role allowlist are present. The root authorization and role ceiling still apply.

Both mounted built-ins and per-input operator tools pass through `loc.execute(... toolFilter)`, allowing only the concrete tools mapped from effective capabilities:

| Effective capability | Concrete tools |
| --- | --- |
| `read` | `read_file`, `read_git_changes` |
| `search` | `find_files`, `search_text` |
| `edit` (`canEdit`) | `create_workspace_file`, `edit_workspace_file`; child `workspaceEdits:true` |
| task board (separate, when `taskBoard` service injected) | `team_task_create`, `team_task_list`, `team_task_get`, `team_task_update` regardless of capability ceiling—board operations mutate shared coordination state, not product files or a workspace capability |

A test engineer, diagnostician or implementer can receive workspace checks, snapshot checks or snapshot commands only for IDs offered to that role. Each invocation requires approval. The underlying workspace program can have side effects. Execution authority does not grant file editing, a general shell or delegation.

### Child turns and tool calls

The actor host runs each child turn without a tool-call count limit. Role capabilities, per-call approval, interruption and shutdown still apply. The active-subagent setting controls how many teammates can work concurrently.

`teammates-actor-host.test.mjs` runs 81 workspace reads in a single reviewer turn, including a batch starting after call 39. Separate cases cover completion, interruption and model failure, followed by reopening and a new message to the same reviewer. Each case checks the journal for duplicate or missing results.

**GA1 output token option:** `createTeammateActorHost(options)` also accepts optional `maxOutputTokens` (positive safe integer; invalid values reject `TypeError`/`/maxOutputTokens/` at construction before actors/ledger; omitted preserves `undefined` and existing model default). When supplied it is passed to child `loc.execute` as `maxOutputTokens`, included in `modelFactory` context, and wrapped on the child model's effective binding/`generate` request (`request.maxOutputTokens`, `binding.maxOutputTokens`) without changing root settings; exposed as `actorHost.maxOutputTokens`. Not persisted in pure policy/bindings. Tests cover configured 123 (context/request both 123), omission undefined, invalid values.

The actor host and Desktop both check the tool name and effect. The board uses `read` for `team_task_list` and `team_task_get`, and `write` for `team_task_create` and `team_task_update`. These permissions are separate from file editing.

**GA1 typed failure visibility:** `summarizeTeammateTurn` includes `code` in bounded failed summaries when `settled.code` is present (e.g. `MODEL_TRUNCATED`) with status `failed` and `answer:null` unchanged. Service `agentView` (list_agents/wait_agent/inspect) includes `lastReceipt: {turnId,status,failureCode,summary}` and top-level `failureCode`; acknowledged completions/failures remain visible in agent status via `lastReceipt` even when `messages` is empty. Tests: reviewer child throwing `MODEL_TRUNCATED` yields failed receipt summary with `code:'MODEL_TRUNCATED'`, `wait_agent`/`list_agents` expose `lastReceipt.status:'failed'`/`failureCode:'MODEL_TRUNCATED'` after mail acknowledgement. Progress can arrive before completion. Match the terminal receipt to the requested turn.

### Assigning verification

The lead checks current edit grants and eligible check IDs before assignment using `list_agents({includeCapabilities:true})`. Use a reviewer for static review and an eligible test engineer for independent checks. A teammate who writes tests cannot claim they ran without execution receipts. Where no relevant check is offered, the lead can verify within its own permissions and approvals. Report who ran each check and why any checks remain unrun. Respect a denied operation.

- **edit capability present** (for example `implementer` with root-authorized + available `edit`): `workspaceEdits` is true, child frames include `read_file`, `read_git_changes`, `find_files`, `search_text`, `create_workspace_file`, `edit_workspace_file` (plus board tools if injected), and host approval permits `effect:'write'` only for those two edit tools when `info.canEdit` is true.
- **edit capability absent** (for example `reviewer`, `test_engineer`, or an implementer whose root ceiling withholds `edit`): `workspaceEdits` is absent/false, no workspace file edit tool is offered, and a model-invented `edit_workspace_file` fails as unavailable before any approval or write; the file stays unchanged.

The host submits child inputs with `approval: 'ask-all'`, `allowLiveTools: true` and origin `{kind:'host', purpose:'teammate'}`. The default callback checks each tool against its role and expected effect. Only `create_workspace_file` and `edit_workspace_file` use the file edit grant. Board operations and configured checks have separate approval rules. Hosts may inject `approveTool(call, ctx, effect, info)`. No human-origin grant is reused.

For `test_engineer`, the terminal summary can include `verification` derived from trusted check receipts in the same turn, including checks nested in an authorized program. The host keeps the last eight and reports the number omitted. A test may fail even if the model finished normally. An interrupt preserves earlier results. The model report and task board are separate from this evidence. A diagnostician can also report verification when a check has a recorded process exit. Other diagnostic replies retain their ordinary summaries.

## Ports, host-origin input, completion and usage

- **`launchMember(effect)`**: validates root binding, derives capabilities, persists/checks the actor binding, creates/resumes the child session and writer, calls `modelFactory(context)`, starts `loc.execute(...)`, keeps the execution/log open, and returns `{ sessionId }`. Duplicate calls for an already active member return the same session id.
- **`deliverMessage(effect)`**: finds the active child actor by `toMemberId` and checks its session binding. Input id is `effect.messageId`. If that input is already in the real session history it is not submitted again. Otherwise it calls `run.submit(inputId, effect.body, undefined, true, undefined, undefined, 'ask-all', undefined, undefined, false, {kind:'host', purpose:'teammate'})` — a host-origin, role-approval-scoped input to the child session. Returns `{ inputId }`; the supervisor records `message-acked` from this host-attested committed input id. Inputs delivered to a running child follow normal core queue semantics; this slice's `startTurn` consumes one unstarted input per pure turn (see limits).
- **`startTurn(effect)`**: pops the delivered but unstarted child input, uses `turnId = inputId`, starts an asynchronous watcher, and returns `{ turnId }`. The watcher awaits `run.session.settled(inputId)`, reads actual session usage via `loc.usage(log)`, builds the summary JSON `{status, answer, usage:{knownInputTokens, outputTokens, totalTokens}}` within the configured summary/message limits, records a terminal fact, and calls `reportFact({type:'turn-completed'|'turn-failed'|'turn-stopped'|'turn-interrupted', memberId, turnId, summary}, info)`. `info` carries `{memberId, role, turnId, inputId, status, answer, origin, usage}` from the real settled input and usage ledger. The supervisor turns this into its durable receipt and parent completion notification.
- **`interruptTurn(effect)`**: resolves the child actor and its real active input, marks the turn as interrupt-requested so the watcher will not emit a duplicate terminal fact, and calls `run.session.cancel(inputId)`. Core aborts the live model/tool turn; `cancel` joins the settled state. A stopped/cancelled/interrupted real outcome maps to `{outcome:'interrupted', summary:'Cancelled child actor turn.'}` and the supervisor records the pure interrupted receipt (and completion mail). A non-cancellable/already-ended turn returns `{outcome:'not-interrupted'}`; a normal-completion race schedules its terminal fact asynchronously instead of re-entering the supervisor during the port call.

Core's `session.cancel` is the real cancellation path; no fake timer or no-op interrupt is used.

## Tests and evidence

[`test/teammates-actor-host.test.mjs`](test/teammates-actor-host.test.mjs) runs three Node-24 Vitest integration cases through the public export and real `localWorkspace`/commit-log/workspace tools (deterministic fake `TextModel`s; temporary workspace, real disk file write):

1. **Implementer and reviewer vertical slice**
   - Alpha (`implementer`) request frames include `read_file`, `find_files`, `search_text`, `edit_workspace_file`, `create_workspace_file`; real `read_file` result supplies the version; `edit_workspace_file` goes through the host approval callback and writes `task.txt` from `hello\n` to `world\n`.
   - Origin on the settled input/terminal record is `{kind:'host', purpose:'teammate'}` (not human). Approval records show read/edit permissions only for `implementer` with `canEdit:true` and edit capability.
   - Completion fact reaches the supervisor: receipt summary JSON carries `answer:'edited task.txt'` and real usage `{knownInputTokens:30, outputTokens:6, totalTokens:36}` over 3 model steps; supervisor state records the completed receipt and its completion notification; a test root sink receives the completion delivery and root turn-start effect.
   - Closing and recreating the actor host and calling `launchMember` with the same binding reopens the same `teammates-…` child session id (header `workspaceEdits:true`, schema 4) without creating another.
   - Beta (`reviewer`): child header has no `workspaceEdits`; both model request frames omit `edit_workspace_file`/`create_workspace_file`; the model's attempted edit is unavailable without a write approval call and the file remains `world\n`. Its completion fact and usage (2 steps, 20 input, 4 output, 24 total) reach the supervisor; because root is already running after Alpha, Beta's completion is delivered to the root sink without a second root turn-start.
2. **Real interrupt/cancel**
   - A fake model holds an active promise until `request.signal` aborts. `supervisor.dispatch(root, interrupt)` calls `actorHost.ports.interruptTurn` → real `session.cancel`; the model abort signal fires once, the child becomes idle, the pure interrupt/terminal receipt is `interrupted` with summary `Cancelled child actor turn.`, exactly one completion notification is produced, and `terminalFacts()` has no duplicate watcher report.
3. **Strict capability/tool truthfulness (C6c)**
   - Real child sessions for `test_engineer`, `diagnostician`, `architect`, and `implementer` run with a mounted shared task board and a host config that even advertises all abstract capabilities. ModelFactory context and request frames show read-only roles receive effective `['read','search']` and exactly `read_file`, `read_git_changes`, `find_files`, `search_text`, plus the four `team_task_*` board tools; none receives edit/write, test-runner, typecheck, command, todo, web, or goal tools.
   - `test_engineer` model attempt to call `edit_workspace_file` returns unavailable/not available in the tool result; `task.txt` stays `hello\n`; its child header has no `workspaceEdits`.
   - `implementer` effective capabilities are `['read','search','edit']` with the two write tools added and child `workspaceEdits:true`.
   - Pure `roles.test.mjs` asserts effective capabilities for all five child roles and coordinator under Desktop-like availability `read/search/edit`; none contains `testExecute`, `command`, `delegate`, or `interrupt`. `test_engineer` stays non-editable under rootAuthorized-all, and implementer `edit` requires both root authorization and availability.

Combined local-session teammates tests: `teammates-ledger.test.mjs` (8), `teammates-supervisor.test.mjs` (4), `teammates-supervisor-crash.test.mjs` (10), `teammates-actor-host.test.mjs` (2) = **24 tests passing** on Node 24. Root and local-session type checks and `check:boundaries` were rerun after the actor-host module.

## Native test requests

Desktop injects `confirmNativeWorkspaceCheck` only for eligible ordinary workspaces. Without a custom workspace catalog or a confined snapshot configuration, a test engineer or diagnostician with read and search grants can request an individual Node test or a direct Vitest run. The request is scoped to one child input. The actor admits only the host's own tool object and a matching check ID. The runner rechecks the recorded entry versions before and after the approval decision. A missing, denied or stale decision never starts the test. The existing ledger and actor binding retain their original capability sets. On restart, the actor rechecks the host origin, body and ID of each previously verified queued assignment under the writer lock. It rebuilds only the current native request tools before the queue can drain. No previous decision is reused.

Desktop can supply `captureLeadCheck(ctx)` to the teammates service. In an active full-access lead turn, use `list_agents({includeCapabilities:true})` first, then pass one listed built-in ID as `approveWorkspaceCheck` on `subagent` or `send_message`. The service binds the decision to the initial operation or message and the discovered entry, not the prompt. It is consumed once; it cannot follow another input, a policy change, or a restart. Without a matching live decision the host requests human confirmation. Custom catalogs and snapshot execution are unchanged.

Discovery reads the root manifest and a bounded selection of test files. It examines up to 1,024 entries per directory, the first 64 matching file names and at most 16 supported Vitest scripts. The combined catalog contains at most 32 entries. It does not evaluate project code. The version checks cover the selected entry points rather than every imported dependency. Treat the entire project as executable when approving.

The raw workspace-check receipt separates the observed versions (`observedFileVersions`, with the legacy `checkedFiles` alias when pinned) from `testEntryPoints`. An explicitly named Node test can be identified from the actual command. An unstarted check has an empty list; unknown or framework-discovered entries are `null`. These are not dependency lists or proof of line coverage. `coverage: null` means not measured.

## Operator workspace checks

`createTeammateActorHost` accepts an optional `workspaceChecks: { runner, catalog?, roles?, approve? }` object. The runner comes from `@ih-neo/workspace-checks` for the same canonical ordinary workspace. A supplied catalog must exactly equal `runner.catalog()`. A declared empty catalog or role list disables ordinary checks.

When enabled, only a child whose effective capabilities include `testExecute` (root-authorized ∩ role allowlist ∩ available; `testExecute` is treated as enforceable only while this pilot is active) and whose role is listed in `workspaceChecks.roles` receives the `run_workspace_check` tool. Its schema accepts only `{ checkId }` from the operator catalog; no command, args, env, cwd, timeout or shell field exists. The tool is `effect: 'execute'`, `confirmEachCall: true`, goes through core's normal `requestApproval`, and enriches `approveTool` info with `workspaceCheck` (id/title/argv/cwd/warning). The default child approval denies workspace checks; only an explicit host approval (`approveTool`, or `workspaceChecks.approve` when no `approveTool` is supplied) returning fresh consent allows the tool layer. The runner also invokes its own `approve` callback for every actual invocation.

Ordinary workspace checks are **unconfined**. Project code can read and write files, access the network, spawn processes and affect the OS outside the workspace. Desktop requires fresh main-process confirmation for each invocation, including under full access. See the [workspace check runner](../workspace-checks/README.md) for the checks on identity, cancellation, timeout and replay.

Regression tests: [teammates-workspace-checks.test.mjs](test/teammates-workspace-checks.test.mjs) exercises real child sessions, fake model frames, actual fixture execution, invented arguments rejected before approval/spawn, default-deny and missing-capability/role cases. Existing [teammates-actor-host.test.mjs](test/teammates-actor-host.test.mjs) verifies unchanged frames without the option.

## Remaining production wiring and exact limits

- **No root/main actor or Desktop/CLI wiring:** `createTeammateActorHost` handles child actors only. Root-target effects from the supervisor (completion notifications delivered to root, root wake/start) must be routed by the host to the real root session; the tests use a deterministic `rootSink` that records root deliveries/turn-starts and returns host receipts. No `localWorkspace`/`host.mjs` production call site exists yet.
- **Recovery and shutdown limits:** the passive prepass covers child `running` members only (root running state is owned by the root host). Started/queued/missing/corrupt/ambiguous child states and queued inbound-mail residue are quarantined rather than cancelled or acknowledged through core interruption machinery. G3 Phase3a proves real OS-level forced kill of a helper child process (started pending model turn and already-committed terminal turn) followed by a fresh service over the same file-backed journals. G3 Phase3b adds bounded graceful `shutdown({deadlineMs?})` (wired into Desktop close) which pauses child core queues with per-actor `queueSignal`, cancels only live owned `started` turns, lets watchers report truthful terminal facts without pumping root delivery, preserves completion-race wins, and abandons stubborn turns at timeout with no fabricated receipt; real remote provider/network failure remains not proven. See [teammates-service.md](teammates-service.md#g3-phase2-passive-orphan-recovery) and its Phase3a/Phase3b subsections.
- **Actor rehydration after supervisor restart (G3 Phase2 update):** `createTeammatesService` now performs a passive recovery prepass before opening any actor/model: running children are classified from pure state, actor bindings and committed child text logs. Clean idle/offline children are rehydrated as before; running children with a safe committed terminal fact are reported without opening the actor, and uncertain running children are quarantined (`recover-quarantine`) and never opened. The service host additionally performs lazy `launchMember` activation when new intentional work is later dispatched to a recovered member. `createTeammateActorHost.ports` itself still does not lazily resume an unknown actor; direct users of the actor host must construct/resume actors themselves.
- **One unstarted input per pure turn:** `startTurn` consumes one delivered input and watches it. Sequential turns (wait for completion, then send/start next) work as tested. Multiple inputs queued into a running real session may be auto-processed by core independently of the actor host's one-turn watcher; mapping every queued input to separate pure `turn-started`/terminal facts is not complete. Hosts should dispatch sequentially for now.
- **Partial launch repair:** binding persistence precedes child session creation; a failure between them leaves a binding whose session is missing, which is refused on retry (`TEAMMATE_ACTOR_SESSION_MISSING`) rather than silently recreated. Supervisor ambiguity/repair for that partial failure still needs a production reconciliation policy.
- **Interrupt race outside the tested path:** the cancel-abort path is tested. If cancel happens after normal completion, `interruptTurn` returns `not-interrupted` and schedules the terminal report asynchronously; this race path is not covered by an integration test.
- **Model/provider/approval policy:** `modelFactory` is injected; no provider selection or model client lifecycle beyond the local-session execution close. `approveTool` defaults to role-scoped automatic allow/deny; wiring a human approval UI or restrictive host policy is left to the caller. `testExecute`/`command` tool families, non-workspace tools, plan/todo restrictions, task board, forks, nested teammates and Desktop/CLI UI are not mapped in this slice.
- **Usage summary:** usage in the terminal receipt is the child session's real cumulative `loc.usage(log)` snapshot projected to `knownInputTokens/outputTokens/totalTokens`; full pricing/detailed usage receipts stay in the existing model usage store and are not copied into the pure teammates ledger.
