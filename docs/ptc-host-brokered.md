# Host-brokered PTC Phase 1 vertical slice (D4c)

This slice wires the real hardened `@ih-neo/ptc-quickjs` guest runtime and
`@ih-neo/ptc-protocol` broker into an **explicit, fail-closed opt-in** on
`localWorkspace`. There is no default `run_code` advertisement and no fallback
to `eval`, `vm`, or a non-isolated runtime.

## Host opt-in

```js
const workspace = await localWorkspace(projectDir, {
  home,
  toolPackages: [readOnlyFixturePackage],
  ptc: {
    // Explicit allowlist. Domain tools must be declared by a workspace tool
    // package with effect: 'read' and concurrencySafe: true.
    tools: ['get_tool_details', 'fixture_read'],
    // Optional F2 host opt-in; omitted/empty keeps the guest read-only.
    // Only the real built-in workspace write tools may be named here.
    // writeTools: ['create_workspace_file', 'edit_workspace_file'],
    maxTimeoutMs: 1500,
    maxConcurrentCalls: 2,
    limits: { maxCalls: 6, maxOutputBytes: 8192 },
    execution: { timeoutMs: 750, maxScriptBytes: 4096 },
  },
})
```

- Without `ptc` (or with `ptc: false`) `run_code` is not composed into the
  catalog or model frames, `SessionOptions.nestedToolCalls` is not set, and the
  QuickJS runtime module is never imported.
- `ptc` must be an object with a non-empty unique read allowlist (`tools`).
  Invalid shape, unknown options/limits, unavailable runtime module, unknown
  tools, write or execute tools named in `tools`, unclassified tools, `deferred` tools, tools with
  `confirmEachCall`, `requiredApprovalPolicy`, or a dynamic
  `concurrencySafe` classifier are rejected at `localWorkspace` open or at
  session composition (`INVALID_PTC_CONFIG`, `INVALID_PTC_TOOL`,
  `PTC_RUNTIME_UNAVAILABLE`).
- Phase 1 mounts `run_code` only for ordinary workspace sessions and only
  mounts tools declared by workspace `toolPackages` plus the built-in
  `get_tool_details`. Presets, Git proposals, Desktop/CLI default surfaces and
  other built-in domain tools are outside this slice.

### D4d Desktop opt-in gate (additive)

`localWorkspace` also accepts an optional host-only
`ptcGate({ sessionId, birth, header }) => boolean | Promise<boolean>`. The
explicit `ptc` production configuration remains mandatory: with no `ptc`
option a gate can never mount `run_code`. When both are supplied, the gate is
re-read for every actor/session open and only literal `true` enables mounting;
throws, rejections and other return values fail closed (no `run_code`).

`@ih-neo/local-session` exports the durable per-session-birth mode store
`ptcMode(storage, root, sessionId, birth, authorize)` (`kind:
'ih-neo/ptc-mode'`), default off, with a passive `read()` that creates no
lock/state files and a `set(boolean)` usable only by a human host path. The
mutation is separate from the turn journal; no model tool, tool argument or
guest program can change it. A new session/birth always starts off.

The Desktop host wires this as a human-only Tools-menu switch:

- Production config (`DESKTOP_PTC_OPTION`) explicitly exports only
  `get_tool_details`, `read_file`, `find_files` and `search_text`. The three
  workspace tools carry `concurrencySafe: true` at their trusted
  `@ih-neo/workspace-tools` registration after audit (read_file: per-call
  read-only handle closed in finally, no shared cache, abort-checked;
  find_files/search_text: fresh per-call scan/index or isolated search worker,
  no shared result/cursor state). The local-session proposal wrapper explicitly
  overrides its cached find_files/search_text readers to non-overlapping; PTC
  remains limited to ordinary nonproposal workspace sessions. No write/edit,
  execute, MCP, CUA, deferred or dynamically classified tool is exposed.
  Desktop limits are low but practical for `read_file`'s default 16 KiB page
  and JSON search results (8 calls, 32 KiB frame/output, 20,000-char strings).
- `ptc/mode/read` returns `{ enabled, eligible, busy, reasonCode? }` passively
  for ordinary schema-4 nonpreset/nonproposal workspace sessions; legacy,
  preset, proposal, read-only/non-workspace and unknown sessions are
  ineligible, and missing/invalid ids are safe reads.
- `ptc/mode { sessionId, enabled }` is the only toggle. It rejects while a
  turn is active (`PTC_MODE_BUSY`), persists to the mode journal, releases any
  cached actor so the next request re-runs the gate (off => no `run_code`,
  on + explicit host config => `run_code`), and emits
  `ptc/mode/changed`.
- On a normal Desktop host restart the durable opt-in is read again: it remains
  on only if the human had enabled it for this birth, and is never
  auto-enabled. Toggling off releases the actor and the next request omits
  `run_code`; active turns cannot be toggled underneath a running guest.
- The renderer `PtcModeControl` is an accessible `role="switch"` inside the
  Tools menu, clearly labelled 程式化工具（唯讀） / Programmatic tools
  (read-only) with zh-Hant, zh-Hans and English strings; it disables for
  unsupported, busy, loading and failed-read states.

  Desktop E2E coverage uses the real Desktop RPC bridge, fake local model
server request frames, and real QuickJS on a fixture workspace: default-off
request omits `run_code`; human enable makes the next request offer `run_code`;
the model calls `run_code` with `Promise.all` of `read_file`, `search_text`,
`find_files` and `get_tool_details`, then a paged large `read_file` and a
structured binary/image read error. It verifies actual outputs and six nested
receipts, that the guest SDK exposes only those four read tools (no
create/edit tool), that disable omits `run_code` on the next request, and that
  the durable opt-in persists across a normal host reopen.

## F2 explicit host opt-in: controlled nested writes

The default remains the read-only slice above. The **only** way guest code can
reach a write is an explicit host-supplied `ptc.writeTools` allowlist; the
production Desktop option (`DESKTOP_PTC_OPTION` in
`apps/desktop/src/host.mjs`) intentionally does **not** include it. Desktop
stays read-only with no write approval UI.

```js
const workspace = await localWorkspace(projectDir, {
  home,
  ptc: {
    tools: ['read_file', 'find_files', 'search_text', 'get_tool_details'],
    // Optional and distinct from `tools`. Only these real built-ins qualify:
    writeTools: ['create_workspace_file', 'edit_workspace_file'],
  },
})

// The real workspace edit tools must also be live-mounted by the host for the
// input, using the ordinary workspace edit registration:
location.execute(log, model, {
  operatorTools: () => workspace.workspaceChatTools(),
  requestApproval, // normal host per-call approval responder
})
```

- `writeTools` is an optional array of unique canonical lowercase names,
  disjoint from `tools`. Omitted or `[]` keeps the exact read-only behavior
  (descriptors, SDK surface, outer effect, validation and rejections); naming a
  write in `tools` is still `INVALID_PTC_TOOL`. Unknown config keys, duplicates,
  non-array values, forbidden names and overlap are `INVALID_PTC_CONFIG`.
- Only `create_workspace_file` and `edit_workspace_file` are eligible. Early
  `validatePtcToolDeclarations` rejects any other name and any tool package that
  declares/shadows one of those reserved names (`INVALID_PTC_TOOL`).
  `createPtcRunCodeTool` additionally builds write descriptors only from the
  trusted, real `workspaceEditTools(workspace, info)` instances passed by
  `localWorkspace` as `trustedWriteTools`; the candidate must have
  `effect: 'write'`, `confirmEachCall: true`, `requiresLiveAdmission: true`, a
  closed object schema and no `requiredApprovalPolicy`/`deferred`/overlap.
  Arbitrary package writes, execute/terminal/MCP/CUA/dynamic tools are never
  accepted.
- The generated guest SDK (`tools.*`) contains the opted reads plus only the
  opted built-ins. Opted-out writes remain `undefined` in the guest. The outer
  `run_code` descriptor reports `effect: 'write'` only when `writeTools` is
  non-empty and `concurrencySafe: false` always; the read-only configuration
  keeps `effect: 'read'` and the original description.
- The guest gets a capability only; it does not get authority. Each nested
  call, including every write, is re-entered through core
  `ToolContext.invokeNestedTool` against the live session tool registry. The
  concrete arguments are first validated by the protocol broker against the
  trusted descriptor's closed schema, then core re-checks the live-registered
  tool, `requiresLiveAdmission`, `operatorTools`, `toolFilter`/role allowlists,
  current approval policy and revision, `confirmEachCall`, and the host
  `requestApproval` responder for that exact invocation.
- The outer `run_code` approval is never a blanket grant for nested work.
  Approval is requested per concrete nested call with its exact name and args;
  nothing is cached between calls or across runs, and a policy/revision change
  is observed through core's normal per-call re-evaluation. A denial returns a
  catchable `denied` guest error and a `{ kind: 'denied' }` durable receipt
  without invoking the target handler. A missing live tool (for example one
  filtered out for a child teammate) remains unavailable and never executes.
  Where the session's normal core policy/host responder allows a top-level
  write without an extra prompt (for example a host responder configured for
  full-access operation), the nested call follows that same normal core policy
  decision; PTC adds no separate bypass or UI, and this slice adds no approval
  panel. Tests use an explicit `requestApproval` callback returning
  `allow`/`deny`.
- Write tools must also be live-mounted through the ordinary host
  `operatorTools` path (for example `workspace.workspaceChatTools()`). If they
  are not mounted for the current input, core returns unavailable, the target
  handler never runs and the guest receives a catchable `tool-error`.

### Scheduler barrier and truthful receipts

The per-run host scheduler (`createBoundedPtcScheduler`) is a FIFO
reader/writer barrier. Only descriptors explicitly attested
`effect: 'read' && concurrencySafe: true` are shared, up to
`maxConcurrentCalls`. Every other call (writes, reads without the attestation,
execute, unclassified or unknown metadata) is exclusive: it cannot start until
all earlier running reads have fully settled, it runs alone in admission order,
and no later read may enter while it is active or queued ahead of it. Reads and
writes mixed in one `Promise.all` therefore drain and commit in model-visible
request order even when the guest awaits them in reverse; the broker records
receipts in admission order. Aborted queued entries are removed and never
launch. Each runtime run gets a fresh scheduler, so a late abandoned handler
from a timed-out run cannot block a later run.

The broker's `dispatched` field means a call was admitted to host execution
(including waiting behind the barrier). To keep abandoned queued calls
unambiguous, the outer durable `ptc/run` record adds `handlerInvoked` and
`started` (both booleans) to every call receipt: `true` only when the adapter
handler for that call was actually entered. A write queued behind a read and
aborted by timeout/cancel has `dispatched: true` (admitted), `status:
'abandoned'`, `outcome.kind: 'abandoned'`, `handlerInvoked: false`,
`started: false`, no approval question and **no file effect**. An in-flight
write awaiting approval or executing that is abandoned has `handlerInvoked:
true`; its side effects are not rolled back and `partial: true` records that
uncertainty. Late guest/handler/approval settlement after abandonment changes
neither the file nor the durable record.

Write failures returned by the real workspace tool (for example stale
`version` → `FILE_CHANGED`, missing match → `EDIT_NOT_FOUND`) remain structured
per-call receipts: `{ kind: 'error', error: { code: 'tool-error', message:
'FILE_CHANGED: …' } }`, catchable in the guest, with the file unchanged.
Durable evidence stays in the outer `tool/request` and `tool/result`
(`ptc/run`) facts; there are no top-level ghost calls/approvals/results for
nested calls and no rollback journal. Reopening a workspace replays the stored
`ptc/run` record without starting QuickJS or re-executing any read/write
handler.

## Runtime and per-call policy

`run_code` accepts only `{ code, description?, timeoutMs? }` (unknown fields
are rejected before any worker starts). Guest code is the body of an async
function in QuickJS-ng WASM with only `tools` and ECMAScript intrinsics. No
Node/host APIs, filesystem, network, timers, modules, MCP, CUA or secrets are
exposed. Without the F2 `writeTools` opt-in there are no write descriptors at
all; with it, only the opted real built-in workspace file write tools are
reachable through the broker.

Each guest `tools.<name>(args)` call is validated by the strict protocol broker
(descriptor schema, closed objects, forbidden keys, frame/output/call limits)
and dispatched through a bounded host scheduler (default 2 concurrent calls,
configurable 1–8). Only descriptors attested `effect: 'read'` and
`concurrencySafe: true` share slots, so only those safe reads may overlap.
Explicitly opted writes (F2) and any non-attested kind are exclusive barriers
as described above; the outer `run_code` body is itself marked
non-concurrency-safe so it never overlaps a sibling tool body.

The adapter handler calls `ToolContext.invokeNestedTool`, a new core capability
present only when the host sets `SessionOptions.nestedToolCalls: true`. Core
re-resolves the live registered tool and applies the normal per-call policy to
each nested call:

- current approval policy and revision, including revocation when policy
  changes while a nested question is pending;
- `requiredApprovalPolicy`, `confirmEachCall` and live-admission checks;
- the host `requestApproval(call, context, effect, info, approvalSignal)`
  responder with the exact nested tool name, concrete JSON args, derived
  `request`/`callId` identity (`ptc:<runId>:<callId>` in the approval context)
  and its real effect (`read`, or `write` for an opted workspace write);
- execution only after allowance, with the nested call's combined abort signal.
- for opted writes the same branch additionally enforces `confirmEachCall` and
  `requiresLiveAdmission` on the live built-in, and returns the real workspace
  tool's versioned JSON receipt (`path`, `version`, `totalBytes`, and `line` for
  edits) as validated structured output.

A denial is returned to the broker as an explicit policy denial: the target
handler is never invoked, the guest receives a catchable `PtcToolCallError`
with code `denied`, and the durable receipt outcome is `{ kind: 'denied' }`.
Nested calls never write top-level `tool/request`, `tool/approval` or
`tool/result` facts, so they are never confused with model-issued tool calls
and the parent session's serialized journal is not mutated concurrently.
Existing host approval responders receive nested questions through the normal
`requestApproval` callback; Phase 1 covers that contract and tests, not a new
Desktop approval panel.

## Durable result and replay

Core records the outer exchange normally:

- `tool/request` stores the complete `run_code` arguments, including the raw
  script text.
- `tool/result` stores one JSON document (`content`) of type `ptc/run`
  version 1:

```json
{
  "type": "ptc/run",
  "version": 1,
  "runId": "run-...",
  "scriptDigest": "sha256:...",
  "scriptBytes": 123,
  "description": "optional",
  "status": "completed | failed | cancelled",
  "value": "present only when completed",
  "error": { "code": "...", "message": "..." },
  "reason": "timeout | cancelled | runtime-closed (when cancelled)",
  "partial": false,
  "calls": [
    {
      "callId": "c1",
      "tool": "fixture_read",
      "args": { "id": "a" },
      "effect": "read",
      "concurrencySafe": true,
      "status": "settled | abandoned | pending | submitted",
      "dispatched": true,
      "handlerInvoked": true,
      "started": true,
      "outcome": { "kind": "success | error | denied | cancelled | abandoned", "...": "..." },
      "ignoredSettlement": false
    }
  ]
}
```

Runtime failures/timeouts/cancellations return structured tool results with
outer `errorCode` `PTC_RUN_FAILED`, `PTC_RUN_TIMEOUT`, `PTC_RUN_CANCELLED` or
`PTC_RUNTIME_FAILED`; invalid outer requests return `PTC_INVALID_REQUEST`
without starting a guest. The turn stays valid for subsequent inputs. On wall
timeout or cancellation the QuickJS worker is terminated, in-flight dispatched
calls are recorded `abandoned` with `partial: true` where applicable, and any
late handler settlement is ignored by the runtime and never changes the durable
record.

Replay is plain core history replay: reopening the workspace re-renders the
stored `tool/request` and `tool/result` content without starting the PTC
runtime or invoking any handler. `readRecordedPtcRun(content)` exported by
`@ih-neo/local-session` is a pure reader for that stored evidence. Phase 1 does
not add a separate nested run journal; structured nested receipts live in the
durable outer result.

## Limits and tests

Defaults are intentionally low: 750 ms wall timeout (1500 ms max override),
6 calls, 8 KiB frame/output, 8 MiB guest heap, 128 KiB guest stack, 4096-byte
script and 2 concurrent nested calls. All are host-configurable through the
opt-in object.

Tests in `packages/local-session/test/ptc-host.test.mjs` use a fake streaming
`TextModel` with real model request frames through `localWorkspace`, real
QuickJS workers, real protocol broker and barrier-controlled read handlers.
They cover: absent vs explicit opt-in frame advertisement; loops/conditionals,
`get_tool_details`, `Promise.all` overlap of safe reads; per-call approval and
denial with zero denied-handler invocations; infinite-loop timeout bounds;
wall timeout with in-flight abandonment, late result ignored and durable partial
truth; turn cancellation; syntax/runtime/stack/memory failures; closed guest
surface (unknown tools, invalid args, prototype attempts, no writes); replay
from a reopened workspace with zero handler calls; scheduler bound and aborted
queued work; and fail-closed configuration validation.

F2 write tests use the real QuickJS runtime, real `localWorkspace`, real
`workspaceChatTools` write handlers and a real workspace fixture file. They
cover: read-only default and invalid/non-built-in/shadowed `writeTools`
rejection; create plus versioned edit with a separate `requestApproval`
question per call and real receipt versions; denying the first and a later
edit without changing the file (catchable `denied`) while an intervening
approved edit succeeds and no approval is reused; a mixed `Promise.all` of
gated reads, one write and a later read proving bounded read overlap (max
active 2), exclusive write barrier, ordered receipts and that the later read
observes the committed edit; timeout with a write queued behind a read showing
`handlerInvoked:false`/`started:false`, no approval, no target-handler
invocation and no file effect; cancel while a write awaits approval with a late
`allow` ignored and `partial:true`; write failure as structured receipts; a
filtered live allowlist keeping the write unavailable; and reopen replay with
zero handler executions.
