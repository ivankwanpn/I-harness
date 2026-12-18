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

The actor host uses the real `localWorkspace.location(...).writer()/execute()` and `openTextSession` path. **C6c least-privilege mapping:** the actor host exports `TEAMMATE_ACTOR_CAPABILITIES = ['read', 'search', 'edit']`, the concrete capability domains it can enforce today. At launch it filters `config.availableCapabilities` to that set before deriving effective capabilities, so abstract `testExecute`/`command`/`delegate`/`interrupt` are never recorded or advertised as executable child capabilities even if a host passes them. Desktop's `teammateConfig` also passes only `read`, `search`, `edit` as root-authorized and available capabilities.

Both mounted built-ins and per-input operator tools pass through `loc.execute(... toolFilter)`, allowing only the concrete tools mapped from effective capabilities:

| Effective capability | Concrete tools |
| --- | --- |
| `read` | `read_file`, `read_git_changes` |
| `search` | `find_files`, `search_text` |
| `edit` (`canEdit`) | `create_workspace_file`, `edit_workspace_file`; child `workspaceEdits:true` |
| task board (separate, when `taskBoard` service injected) | `team_task_create`, `team_task_list`, `team_task_get`, `team_task_update` regardless of capability ceiling—board operations mutate shared coordination state, not product files or a workspace capability |

Everything else from `mountSessionTools` (web/services/reference/model-work/todo/test/command/typecheck/goal/plan/PTC/extension tools) is not offered to child actors. `test_engineer`, `diagnostician`, `architect`, and `reviewer` effective capabilities are `read`,`search` only; their real model request frames contain exactly the four read/search tools plus injected board tools when configured, with no write tools. `test_engineer` remains non-editable even when rootAuthorized/available include `edit`; its role ceiling is `read`,`search`,`testExecute`, and `testExecute` is not concrete yet. `implementer` gets read/search/edit when root-authorized and available; withholding `edit` produces no write tools and no `workspaceEdits`.

### Child tool-call budget (host-owned, not model/pure policy)

`createTeammateActorHost(options)` accepts optional `maxToolCalls` (positive safe integer; `0`, negatives, fractions, `NaN`, `Infinity`, strings, `null` throw `TypeError` during construction before any actor/child session is opened). Export `TEAMMATE_DEFAULT_MAX_TOOL_CALLS = 40` and `normalizeTeammateMaxToolCalls(value)`; when omitted the actor host uses 40. The normalized limit is passed as `loc.execute(log, model, { maxToolCalls, ... })` so core enforces it per child turn (same `SessionTools` budget / `TOOL_CALL_LIMIT` failure path as ordinary sessions). It is a host resource/transport option only: not a model tool argument, not part of the pure teammates config/ledger policy, and never writable/increasable by root or child models. `actorHost.maxToolCalls` exposes the effective value for host diagnostics/tests. Direct `localWorkspace.execute` callers are unchanged and still get core defaults unless they pass their own cap.

When a child model keeps requesting tools past the cap, core hides tools on the next request and a further tool call fails the turn with `TOOL_CALL_LIMIT`; the actor watcher reports one truthful terminal fact whose receipt has `status:'failed'` and bounded summary `{"status":"failed","answer":null,"usage":{...}}` instead of hanging. `testExecute`/`command`/workspace checks authority and read/search/edit filtering above are independent of this budget. Tests: real child loop with cap 2 → three model requests (third tools `[]`), failed receipt/summary, child session input `{status:'failed',code:'TOOL_CALL_LIMIT'}`; invalid constructor options reject with `/maxToolCalls/`; Desktop budget tests below.

**GA1 output token option:** `createTeammateActorHost(options)` also accepts optional `maxOutputTokens` (positive safe integer; invalid values reject `TypeError`/`/maxOutputTokens/` at construction before actors/ledger; omitted preserves `undefined` and existing model default). When supplied it is passed to child `loc.execute` as `maxOutputTokens`, included in `modelFactory` context, and wrapped on the child model's effective binding/`generate` request (`request.maxOutputTokens`, `binding.maxOutputTokens`) without changing root settings; exposed as `actorHost.maxOutputTokens`. Not persisted in pure policy/bindings. Tests cover configured 123 (context/request both 123), omission undefined, invalid values.

**GA1 board approval matrix:** `TEAM_BOARD_READ_TOOL_NAMES = ['team_task_list','team_task_get']` (tool effect `read`) and `TEAM_BOARD_MUTATE_TOOL_NAMES = ['team_task_create','team_task_update']` (effect `execute`). Actor host default approval and Desktop `desktopTeammateApprove` allow `team_task_list`/`team_task_get` only when effect is `read`, and `team_task_create`/`team_task_update` only when effect is `execute`; any effect/name mismatch is denied. This fixes `TOOL_APPROVAL_DENIED` for offered board reads without weakening mutation policy (execute-only) or introducing generic read-by-name allowlists. Tests: Desktop reviewer child calls `team_task_list` (read), `team_task_create` (execute), `team_task_get` (read) through real approvals and completes; no `TOOL_APPROVAL_DENIED`.

**GA1 typed failure visibility:** `summarizeTeammateTurn` includes `code` in bounded failed summaries when `settled.code` is present (e.g. `MODEL_TRUNCATED`, `TOOL_CALL_LIMIT`) with status `failed` and `answer:null` unchanged. Service `agentView` (list_agents/wait_agent/inspect) includes `lastReceipt: {turnId,status,failureCode,summary}` and top-level `failureCode`; acknowledged completions/failures remain visible in agent status via `lastReceipt` even when `messages` is empty. Tests: reviewer child throwing `MODEL_TRUNCATED` yields failed receipt summary with `code:'MODEL_TRUNCATED'`, `wait_agent`/`list_agents` expose `lastReceipt.status:'failed'`/`failureCode:'MODEL_TRUNCATED'` after mail acknowledgement. Tool descriptions explain this; guidance additionally says wait_agent/messages are real completion/failure deliveries, not hangs/missing results.

### Natural role guidance (truthful, non-forcing)

`TEAMMATES_POLICY_PROMPT` and the `subagent` tool/role description now state: architect/reviewer are read-only (reviewer is static review and cannot run commands/tests); implementer has read/search and can edit workspace files when edit is granted (prefer implementer for actual workspace edits); test_engineer/diagnostician have read/search and can run only operator-configured checks when the host offers `run_workspace_check`, otherwise they have read/search only; when executable checks are available, use test_engineer for executable verification. Prompts explicitly say never to ask a teammate to bypass approvals or grants. This is natural guidance only—no tool forcing, no claims that test_engineer generally has shell/tests without host-configured checks, and no full-access/confirm-bypass instructions. Tests assert prompt/tool/role-schema wording.

- **edit capability present** (for example `implementer` with root-authorized + available `edit`): `workspaceEdits` is true, child frames include `read_file`, `read_git_changes`, `find_files`, `search_text`, `create_workspace_file`, `edit_workspace_file` (plus board tools if injected), and host approval permits `effect:'write'` only for those two edit tools when `info.canEdit` is true.
- **edit capability absent** (for example `reviewer`, `test_engineer`, or an implementer whose root ceiling withholds `edit`): `workspaceEdits` is absent/false, no write tool is offered, and a model-invented `edit_workspace_file` fails as unavailable before any approval or write; the file stays unchanged.

Admission is explicitly host-owned: inputs are submitted with `approval: 'ask-all'`, `allowLiveTools: true`, and origin `{kind:'host', purpose:'teammate'}`. `loc.execute` receives `claimApproval: () => 'ask-all'` and the actor host's `requestApproval` callback. The default callback allows read effects and allows write effects only for `create_workspace_file`/`edit_workspace_file` when `info.canEdit` is true; everything else is denied. Callers may inject `approveTool(call, ctx, effect, info)` to layer their own policy/UI. No human-origin grant is reused. The host still owns approvals; this slice implements the concrete role-scoped workspace approval path, not a general approval UI.

In this slice only `read`, `search`, and `edit` have actual concrete child tool mappings. **No approved test runner, shell command, delegation, or teammate-interrupt tool family is implemented for child actors**; `testExecute` remains an abstract future ceiling for `implementer`/`test_engineer`/`diagnostician`, and `command` remains an abstract future implementer ceiling only. The real `read_file`/`edit_workspace_file` tools enforce workspace-relative paths and file versions as usual. `read_git_changes` requires `read`; omitting `read` or `search` from effective capabilities omits their tools even if other tools remain.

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

## E1 optional ordinary-workspace check pilot

`createTeammateActorHost` accepts an optional `workspaceChecks: { runner, catalog?, roles?, approve? }` object, where `runner` is created by the separate zero-dependency `@ih-neo/workspace-checks` package for the same canonical ordinary workspace and `catalog` (when supplied) must exactly equal `runner.catalog()`. Without that option, or with an empty catalog/role list, capability derivation and model tool frames are unchanged: `run_workspace_check` and `testExecute` do not appear.

When enabled, only a child whose effective capabilities include `testExecute` (root-authorized ∩ role allowlist ∩ available; `testExecute` is treated as enforceable only while this pilot is active) and whose role is listed in `workspaceChecks.roles` receives the `run_workspace_check` tool. Its schema accepts only `{ checkId }` from the operator catalog; no command, args, env, cwd, timeout or shell field exists. The tool is `effect: 'execute'`, `confirmEachCall: true`, goes through core's normal `requestApproval`, and enriches `approveTool` info with `workspaceCheck` (id/title/argv/cwd/warning). The default child approval denies workspace checks; only an explicit host approval (`approveTool`, or `workspaceChecks.approve` when no `approveTool` is supplied) returning fresh consent allows the tool layer. The runner also invokes its own `approve` callback for every actual invocation.

This pilot is **explicitly unconfined** and can read/write files, use the network, spawn processes and change the OS outside the workspace. It is not safe containment and not the Git-proposal isolated tester. Desktop now has an **explicit startup-config opt-in** only (default absent = read/search/edit and no `testExecute`); CLI and other production hosts still do not wire it. Desktop startup config supplies the immutable catalog/roles to the host, which passes a per-root `workspaceChecks` runner through `createTeammatesService`; every actual invocation requires a fresh main-process native confirmation bound to exact check ID/title/argv/cwd/timeout/UNCONFINED warning. Renderer/full-access/remembered approvals cannot bypass it. Details, hidden main-only RPCs, cancel/timeout/replay invariants and what was/was not exercised are documented in [workspace-checks README](../workspace-checks/README.md#e3-desktop-主程序-opt-in-與逐次原生確認).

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
