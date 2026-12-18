# C5b Desktop opt-in Team mode wiring

Desktop now exposes a minimal real opt-in Team mode on the ordinary workspace root session. The production model tool catalog is still unchanged: teammate tools are mounted per root request only while Team mode is enabled for that session-birth. CLI/other hosts are intentionally omitted.

## Durable opt-in

[`src/teammates-mode.mjs`](src/teammates-mode.mjs) exports `teammatesMode(storage, root, sessionId, birth, authorize)` and `TEAMMATES_MODE_JOURNAL_KIND = 'ih-neo/teammate-mode'`.

- A separate feature journal binds `{kind, schema:1, sessionId, birth}` and stores `{version:1, sessionId, birth, enabled}` revisions.
- Default is **off** when no row exists; reading creates no files. `set(enabled)` is idempotent, validates boolean, and only host code calls it.
- Desktop human RPC `teammates/mode` (`{sessionId, enabled}`; allowlisted in `apps/desktop/src/desktop-requests.cjs`) reads the existing session log, requires an ordinary workspace session (`schema === 4`, `workspaceEdits === true`, no proposal/preset), rejects a busy actor, writes the human opt-in, and releases the idle root actor so the next admission opens with/without Team wiring. There is no model tool or teammate command that can toggle the mode.
- Existing sessions without a mode journal row remain off and keep their existing catalog/prompt behavior; disabling restores plain workspace behavior.

## Real rootSink and tool/prompt mounting

`apps/desktop/src/host.mjs` lazily creates one per-root `createTeammatesService` for a team-enabled root birth under `<ws.root>/.teammates-service/<birth16>/{ledger,actors}`.

- **Root identity:** host-authenticated `{sessionId:id, birth, memberId:id}`, pure `rootId === rootSessionId === id`. Child spawn/send/interrupt tools never supply actor/owner/grants.
- **Real rootSink:** `deliverMessage(effect)` calls Desktop's internal human-independent `submit` with a reserved host input id `teammate:<messageId>`, `mode:'workspace'`, `origin:{kind:'host', purpose:'teammate'}` (never human). Desktop's own input path commits the root journal fact and returns its exact `inputId`; only that committed receipt is returned to the supervisor. `startTurn(effect)` returns the exact root turn id (`turnId === inputId`) of the queued/started host-origin root input. If no queued input exists, it submits a host-origin `teammate-wake:<wakeId>` input. Root input admission automatically runs through the existing root model loop; the queued teammate completion is processed on the next root request.
- **Child models:** service `modelFactory` calls Desktop `selectedClient(selection, false)` with the foreground root binding selection (`choiceOf(client.binding)`), returning the real selected provider/model stream client. `createTeammateActorHost` accepts either a TextModel with `generate()` or a stream client (localWorkspace adapts stream clients). Child role capability ceilings come from the pure catalog with all root capabilities available; no roll/route elevation is added.
- **Mounting:** when a root actor opens with durable mode enabled, `location.execute` receives `extraInstructions = TEAMMATES_POLICY_PROMPT`, and `operatorTools` appends the five tools from `createTeammatesTools(service)` for every root input (including queued host-origin teammate turns). Since live-admission tools require admission to allow live tools, rootSink host inputs are admitted in workspace mode. The tools therefore appear non-deferred in the primary model request, not only through `tool_search`.
- **Stable prompt:** `TEAMMATES_POLICY_PROMPT` is a fixed host constant appended to the foreground system prompt only while Team mode is enabled. It states shared workspace/mail/roles, role capability ceilings, durable acceptance vs completion, host-origin completion inputs, and explicitly says task-board tools are not enabled by Team mode alone.
- **Shutdown (G3 Phase3b):** host close immediately starts bounded `service.shutdown({deadlineMs:3000})` for cached teammate services (`Promise.allSettled`) before workspace targets/jobs cleanup and awaits it later in the close sequence. Live started child flights are cancelled with real `session.cancel`, child core queues are paused so queued follow-ups do not auto-start, truthful terminal receipts are persisted with `pump:false` (no rootSink completion delivery or new paid root turn during shutdown), and stubborn models time out leaving pure `running` for next-start quarantine. Repeated shutdown is idempotent; no unhandled rejection blocks Desktop close. Test: `apps/desktop/test/teammates-shutdown.test.mjs`.

## Approval integration

- `createTeammatesTools` marks the three control tools `subagent`, `send_message`, `interrupt_agent` as `confirmEachCall: true`; `list_agents` and `wait_agent` are read-only.
- `apps/desktop/src/window-approvals.mjs` adds `list_agents` and `wait_agent` to the built-in read allowlist. It explicitly permits the three control tools only when `source.teamMode === true`, non-proposal and non-project-source, before the generic `confirmEachCall` rejection. Host `requestApproval` populates `source.teamMode` only for a team-enabled ordinary workspace root actor.
- Under **full-access**, the root lead's teammate control tools are allowed by this rule (validated in Desktop E2E); under ask-all they go through the normal explicit `approvals.ask` confirmation path; under scoped, core `confirmEachCall` handling keeps them unavailable rather than silently executing. Child tools use the C4 actor-host host role approval policy: edit-capable roles may create/edit workspace files, reviewer gets no write tools and an invented write is `TOOL_UNAVAILABLE`.
- No new approval UI, human dialog, mode toggle button, renderer controls, or CLI wiring was added in this slice.

## Verification

New [apps/desktop/test/teammates-mode.test.mjs](../../apps/desktop/test/teammates-mode.test.mjs) uses real `createDesktopHost`, real RPC requests, real `localWorkspace` child sessions, real commit-log ledgers, and the local SSE model-server fixture (`audit/local-model-server.mjs`) as the model provider for both root and children.

1. **Opt-in/default/off test**
   - Creates an ordinary workspace session, enables full-access via human RPC, turns Team mode on only via human RPC.
   - Before enabling, the primary model request does **not** offer `subagent`/`list_agents`.
   - After `teammates/mode {enabled:true}`, the next primary request offers all five `subagent/list_agents/send_message/wait_agent/interrupt_agent`.
   - After `teammates/mode {enabled:false}`, the next request no longer offers `subagent`/`wait_agent`.
2. **Full fake-model Desktop E2E + quiescent reopen**
   - Human RPC: create workspace session → open → `approval/native-full` → `teammates/mode enabled:true` → `submit` human task with full-access.
   - Root request frame offers all five teammate tools (and `create_workspace_file`/`edit_workspace_file`); fake root calls `subagent` implementer `alpha`.
   - Child `modelFactory` uses the real selected stream client; child request frame offers `edit_workspace_file`; fake implementer reads and edits fixture `task.txt` through real localWorkspace; file becomes `world\n`.
   - Completion receipt/report reaches supervisor; real Desktop rootSink commits completion as root journal input `teammate:~tm-c-...` with `origin:{kind:'host', purpose:'teammate'}` and, when root is active, queues it; wait_agent returns child idle; initial root turn ends; queued teammate input wakes a new root model request containing completion summary `{"status":"completed","answer":"edited task.txt",...}` and full teammate tool list.
   - Root sees completion, calls `subagent` reviewer `beta`. Reviewer frames never include `edit_workspace_file`; fake reviewer's invented edit returns `TOOL_UNAVAILABLE`; reviewer returns `findings: task.txt approved`.
   - Reviewer completion is delivered as a second host-origin root input; root model request sees findings and completes `Review findings received. Team workflow complete.`; file remains `world\n`.
   - Root session journal has exactly two teammate inputs, both `origin:{kind:'host', purpose:'teammate'}`, and human input retains `origin:{kind:'human'}`.
   - Quiescent reopen: close/reopen Desktop host on same workspace/home; session inputs, packet count (no new model request), and file remain unchanged—no duplicate completion delivery/effects. Durable mode remains enabled in the journal for future turns.

Commands run after edits:
- `vitest run apps/desktop/test/teammates-mode.test.mjs` — 2 passed.
- Combined C5a/C5b checks: see final report for full test/type/boundary results.

## Remaining gaps / limits

## C6a human-facing status read and Tools-menu control

- Host read RPC `teammates/mode/read` (`{sessionId}`) returns `{enabled, eligible, busy, reasonCode?}` for ordinary schema-4 workspace sessions. It is allowlisted alongside `teammates/mode` in `apps/desktop/src/desktop-requests.cjs`.
- Reads are passive: `teammatesMode.read()` decodes the mode journal directly without acquiring a commit-log snapshot lease/lock, and `localWorkspace.passiveSessionHeader(id)` uses the diagnostic generation reader instead of opening a session lease. A read therefore creates **no files/directories**, including lock files.
- Safe read results: missing/invalid session ID → `{enabled:false, eligible:false, busy:false, reasonCode:'invalid-session'}`; unknown session → `'not-found'`; legacy schema2/3, preset, read-only/proposal or corrupt header → `'unsupported-session'`; corrupt mode journal → `'mode-invalid'`; active root input → eligible with `busy:true, reasonCode:'busy'`. Set rejects unavailable sessions with `TEAMMATES_MODE_UNAVAILABLE` and busy with `TEAMMATES_BUSY`; missing set session returns `TEAMMATE_SESSION_REQUIRED`.
- Successful set emits a workspace notice `{type:'teammates/mode/changed', sessionId, enabled, birth}` after closing/releasing the idle actor, and still returns `{enabled, birth}`.
- New `apps/desktop/src/TeamModeControl.jsx` renders a localized `role="switch"` in the existing Tools menu (above the tool groups), labelled **即時隊友 / Live teammates**, with explicit `預設關閉` default state and wording distinguishing it from the read-only **手動分工** batch. The control is disabled while loading/saving/not eligible/busy/ineligible view; displays localized busy, not-found, unsupported, invalid, read-failure and toggle-failure messages (`role="status"`/`role="alert"` with `aria-checked`, `aria-labelledby`, `aria-describedby`, `aria-busy`). Only a human click calls `teammates/mode` with `{sessionId, enabled:!enabled}`; no model tool can reach the toggle.
- State reloads on session/birth change, module remount/reopen, response, and matching `teammates/mode/changed` event; events for other sessions/births are ignored. CSS lives in `apps/desktop/src/tool-sidebar.css` using existing theme variables.
- Localization entries were added to `packages/ui-language/src/messages/common.json` for zh-Hans and en; the new control uses `uiText`/`useLanguage` and was tested in zh-Hant, zh-Hans and en. `renderer-language` build reports no missing labels for any new string (remaining missingLabels are pre-existing computer-use strings).

Tests for C6a: `apps/desktop/test/teammates-mode-control.test.mjs` (2 passed: passive/no-file read, default off, set/read/event round trip, read-only/legacy-schema3/preset unavailable, missing/invalid safe, busy read/reject), `apps/desktop/test/team-mode-control.test.mjs` (3 passed in JSDOM: accessible default-off control + click-only set RPC + response/event/session filtering, busy/unavailable/read-error/busy-rejection states, three-language localization). C5b E2E and existing window-approvals/localized-messages/interface-language suites remain green; Desktop `buildDesktop()` completed (workbench bundle emitted, no new missing labels).

## C6c capability truthfulness

- Desktop `teammateConfig` now advertises only `TEAMMATE_ACTOR_CAPABILITIES` = `read`, `search`, `edit` for both root-authorized and available capabilities. Abstract `testExecute`, `command`, `delegate`, and `interrupt` are **not** advertised as executable Desktop teammate capabilities; no approved child test-runner, shell command, delegation, or teammate-interrupt tool family exists yet.
- Pure role ceilings: `test_engineer` = `read`,`search`,`testExecute` (no `edit` or `command`; test engineers must not alter product files); `diagnostician` = `read`,`search`,`testExecute` (no `edit` or `command`); `architect`/`reviewer` remain `read`,`search`; `implementer` keeps abstract `edit`,`testExecute`,`command` ceilings but Desktop availability makes only `read`,`search`,`edit` effective.
- The actor host filters `availableCapabilities` to its concrete mapped set before derivation and filters all mounted model tools through `loc.execute(... toolFilter)`. Concrete tool mapping: `read` → `read_file`,`read_git_changes`; `search` → `find_files`,`search_text`; `edit` → `create_workspace_file`,`edit_workspace_file`; injected `taskBoard` → four `team_task_*` tools independent of capability ceiling (coordination state only). Test engineer, diagnostician, architect, and reviewer real child frames contain only read/search plus board tools; a test-engineer invented edit returns unavailable and leaves the workspace unchanged. Implementer with edit gets write tools and `workspaceEdits:true`; without edit it gets neither.
- **Gap:** an approved real test runner (and command capability) is not implemented in this milestone; `testExecute` remains an abstract ceiling only. Existing pre-C6c Desktop Team actor bindings/ledgers created with the wider advertised capability set may fail binding/config reconciliation after this least-privilege change; fresh C6c sessions are tested. No migration was added.

- **No renderer/UI toggle:** human RPC `teammates/mode` is allowlisted and callable by the main/renderer bridge, but no settings control, menu, or visible indicator was added. CLI/other hosts are omitted.
- **RootSink rehydration with pending root effects:** natural Desktop rootSink handles fresh deliveries and a quiescent reopen without duplicates. A crash while a root-bound supervisor dispatch is ambiguous/unconfirmed still follows C5 supervisor fencing and is not auto-healed by this slice; reopening with pending root effects that need `submit` during service rehydration was not exercised and remains a known integration point for production hardening.
- **Child running across restart:** normal Desktop close now gracefully cancels live child flights within the bounded Phase3b shutdown window and records truthful terminal facts; process death/kill recovery is handled by the Phase2 passive prepass + Phase3a kill proof (quarantine uncertain orphans, recover committed terminals). This C5b/C6 Desktop E2E itself still reopens after quiescence.
- **Root pure turn state:** Desktop host does not report ordinary human root turn-started/completed facts back to the teammate supervisor; the pure root actor may therefore remain `running` after its first host-origin completion and rootSink delivers later completions without emitting another `startTurn` wake effect (the root session queue still starts the queued host input through core automatically). For full multi-turn status parity, Desktop should report root turn facts to the supervisor or scope root lifecycle explicitly.
- **Root host-origin input approvals:** teammate completion inputs use the current full-access window grant when present; other root approval policies and confirmation UI flows for host-origin wake turns were not part of the E2E. Teammate control prompts under ask-all were not E2E-tested (full-access auto-allow was).
- **`wait_agent` default polling** uses real timers (10ms); root fake model waits up to 8s in E2E. No cancel/abort of root wait on host shutdown beyond existing signal handling was added.
- **Provider/model inheritance:** childModelFactory captures the foreground root selection at service creation; changing the root model mid-service or per-role model overrides are not applied to already-created service children (each new child/resume gets a fresh client for the captured route).
- No task-board tools, no teammate UI visibility, no human-approval card flow specifically for teammate tools, no CLI/profile mount, and no production external provider calls were added/tested beyond the local SSE fixture.
