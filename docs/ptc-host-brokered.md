# Programmatic tool calling

Desktop can present one `run_code` tool to the model. The program uses the tools already available to the current agent. A host embedding the library can also register a fixed, explicitly selected set of tools.

## Desktop

In **Settings → Manage extensions → Installed → Current conversation**, enable **PTC**. The switch starts off. A new workspace conversation can enable it before the first message. A running turn must finish before a change. The choice belongs to the conversation and survives a restart. Presets and legacy Git proposal sessions keep their own interfaces. Code Mode is a separate workspace extension for batched file reads.

With the switch enabled, the model receives a typed SDK and the `run_code` entry point. The host keeps the original tool handlers. At each step, core first filters the catalog for live admission, the selected role, the input and its references, the current approval policy and any tools selected by discovery. Only those bindings can be called inside this program. A name in the SDK cannot be invoked through a separate direct provider call. Newly selected tools appear on the next step. A malformed third-party schema is excluded and reported in the program description. The host does not widen its argument schema.

```ts
const file = await tools.read_file({ path: 'src/fee.ts' })
const values: number[] = file.content.split('\\n').map((row: string) => row.length)
inspect(values.length)
```

A later program within the same turn can reuse the results.

```ts
inspect(Math.max(...values))
```

Top-level declarations, destructured bindings and helper functions can survive between successful programs. Each execution gets the current SDK. Redeclaring a name is allowed. A helper retains its lexical bindings. A fresh input, a policy revision, disposal, interruption, failure or an undrained worker can clear the state. No source code runs a second time to restore a binding. Treat missing variables as a reason to retrieve the relevant input again.

The model sees inspected values and call statuses. A JSON return value is also accepted if the program used no explicit output. Project instructions and goal evidence remain host observations. The journal records the original arguments, results and decisions for local review. Reading history, viewing a source or opening the work log only reads the existing records. A file edit followed by a script error remains visible in the review. Single-file restoration checks the current file against the original receipts again before applying the preview.

## Permissions

The program executes inside a QuickJS worker. File access, commands and other external operations go through the host. Starting a program grants none of its child operations. Under `ask-changes`, searches, reads and session bookkeeping proceed under the same rules as direct calls. The normal approval card displays the specific write or execution request. A denied call rejects in the program. Requests that require explicit confirmation still follow the normal Desktop decision path under full access. An existing restricted, read-only or role-specific selection stays restricted.

## Scheduling and waits

The Desktop registry runs up to ten independent, concurrency-safe reads at once. Use `Promise.all` for reads such as `read_file`, `find_files` and `search_text`. Writes and foreground commands run one at a time, even inside `Promise.all`. The host treats shell commands as execution regardless of the command text. Each call goes through the current permission checks.

When the host offers `run_in_background` and `check_local_command`, independent commands can run as background jobs. The host launches them in order. The processes can overlap once started. A command that finishes immediately may already have an exit receipt. Check each returned `jobId` before relying on its output. For example, in a workspace with two independent checks, the following program starts both and reads their current states.

```ts
const launches = await Promise.all(['node check-a.cjs', 'node check-b.cjs'].map(command =>
  tools.run_local_command({ command, run_in_background: true })))
for (const launch of launches) {
  inspect(launch.jobId ? await tools.check_local_command({ id: launch.jobId }) : launch)
}
```

If a registry program fails after calling tools, the model-facing result includes a `recovery` breakdown (succeeded, failed, notStarted, running and uncertain). The runtime's `partial` flag is not a rollback indicator. When `recovery.find` is present, pass it to `read_saved_output` and verify the run ID before reading a matching record. Never retry an uncertain write automatically. Recovery does not restore guest memory or lift any approval requirement.

For a short delay, use `await new Promise(resolve => setTimeout(resolve, 100))`. QuickJS provides `setTimeout`, `clearTimeout`, `setInterval` and `clearInterval`. A timer accepts a function, a delay in milliseconds and optional callback arguments. It returns a numeric id. Up to 256 timers may be pending. Timers count toward the active deadline. They are cleared when the program ends, even if the next step reuses the same QuickJS scope. Use a job or agent's own status or wait tools to track work.

The default active budget is 120 seconds and a caller may request at most 300 seconds. The call allowance scales with the selected time at 1,024 calls per minute, with a minimum of one and an upper bound of 2,048. Invalid attempts count. The script limit is 64 KiB. A frame is limited to 256 KiB and one JSON argument object or value to 192 KiB. Desktop also limits each string to 163,840 UTF-16 code units. These are transport limits, separate from the 2 MiB workspace file limit. Prefer small versioned edits. Typed program traffic has a 16 MiB aggregate limit. Human approval waits and host persistence of per-call intents and receipts pause the active deadline. Target execution remains timed, and cancellation still applies during a wait.

The reference for this scheduling rule is DSH `0.3.0-rc.4` (`22a53e17`). Its `packages/core/tool-registry-ptc/src/ptc.ts` asks the tool pipeline for each call's execution mode. In `packages/core/tools/src/pipeline.ts`, only an explicit `isConcurrencySafe()` result of `true` permits overlap. The Bash and PowerShell tools omit this declaration. DSH's `packages/ptc-runtime/ptc-runtime-node/src/node-api-policy.ts` also retains the four timer functions when Node APIs are disabled. Neo implements those functions in QuickJS and clears timers after each program.

## Embedding

`localWorkspace(projectDir, { home, ptc: { mode: 'registry' } })` selects the scoped entry. A host may supply `ptcGate({ sessionId, birth, header })` to opt in individual conversations. Desktop persists that choice in the session's `ptcMode` journal. `ptc/mode/read` reports `inheritsTools: true` in registry mode. The set request accepts `sessionId` and `enabled`. It cannot supply a different tool list. Excluding PTC from the host options leaves the normal direct surface unchanged.

The fixed catalog API below remains available to library consumers. Specify exactly one of `mode: 'registry'` or the explicit `tools` list with optional `writeTools`.

## Fixed catalog for embedded hosts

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
  `get_tool_details`. Presets, Git proposals, CLI default surfaces and
  other built-in domain tools are outside this slice.

### Activation and recording

Use the gate to decide whether a given workspace conversation may start programs. The host rechecks the session identity before storing the setting. A switch while a turn is still running is rejected. Only a human request may change the switch.

### Compatibility for deployments with a restricted catalog

An operator starting the trusted Desktop host process may explicitly set
`IH_NEO_DESKTOP_PTC_WRITE_TOOLS` to a comma-separated list of exact built-in
write tool names. `desktopPtcOption(env = process.env)` in
`apps/desktop/src/host.mjs` is parsed once by `createDesktopHost` before any
workspace, runtime or other host resource is created:

- An unset environment variable selects the scoped registry described above.
- An explicitly empty value selects four read bindings. The host supplies
  `read_file`, `find_files`, `search_text` and `get_tool_details`.
  Fixed Desktop bindings use a 1,500 ms ceiling and up to two concurrent safe reads.
- A nonempty value accepts `create_workspace_file` and/or
  `edit_workspace_file`, comma-separated, nonempty, unique and canonical with
  no whitespace or empty entries. Any other name (including `apply_patch`,
  `run_code`, execute or unknown tools), duplicate, malformed value or
  non-string fails startup with `INVALID_DESKTOP_PTC_WRITE_TOOLS` and a clear
  message naming `IH_NEO_DESKTOP_PTC_WRITE_TOOLS`, before side effects.
- Only this trusted host-process startup environment can add `writeTools`. No
  renderer UI, RPC, model request, tool argument or `config.ptc` field can set
  or extend it; `createDesktopHost` always supplies its own parsed option to
  `localWorkspace`. In this compatibility configuration the read tools, timeout and concurrency
  stay unchanged. The PTC switch only changes the durable session mode and
  reflects the host-reported capability; it cannot enable or alter write tools.
  There is no dedicated write approval panel.
- Configuring the environment still does not enable PTC. A human must opt the
  ordinary schema-4 workspace session in through the existing human-only
  `ptc/mode` RPC for that session birth, exactly as in read-only mode.
- Nested writes use the **existing normal approval card**. Each concrete call
  is requested separately with its exact tool name and arguments, effect
  `write`, `confirmEachCall`, `workspaceEdits: true`, `repeatable: false` and
  the current normal policy (for example `ask-changes`). The renderer receives
  it as the usual `approval/pending` item and answers with the usual
  `approval/decide` `allow`/`deny` (repeat `once`). No PTC-specific approval
  panel, menu or RPC is added. Outer `run_code` approval never grants any
  nested write; every nested call, including a second edit after an approved
  edit, asks fresh. `deny` returns a catchable `denied` guest error and no
  handler/file effect. Nested approvals never create remembered/session
  grants.
- Core marks only genuine host-brokered nested contexts with the trusted
  `ToolContext.nestedCall: true` marker. Desktop passes `{ nested: true }` to
  its normal `toolApprovals.ask` only from that marker, never by inspecting a
  model-chosen call id or arguments. A nested card resolves its RPC and clears
  the pending approval as soon as the human answers, because nested calls
  deliberately have no top-level durable `tool/approval` fact; its outcome
  stays truthful in the outer `ptc/run` receipt. Top-level approval cards keep
  their existing durable-commit wait, idempotent receipt, repeated-session
  grants and revocation behavior unchanged, even if a model supplies an id
  that looks like a PTC nested id.

Threat/readiness boundary: this opt-in widens the PTC guest capability from
read-only tools to two guarded built-in workspace write tools only for an
operator who explicitly configured the startup environment. It adds no new
guest API, filesystem/network primitive, arbitrary package write, execute or
MCP/CUA tool, and keeps the read-only sandbox, protocol schema validation,
live-admission checks, approval policy/revision re-evaluation, scheduler
barriers and limits. The guest still has a capability, not authority: a
renderer/model/RPC cannot enable the env, bypass the durable PTC mode opt-in,
reuse an outer approval, skip a nested card, remember a nested grant, or reach
a write handler after denial. Where the session's normal core policy permits a
top-level write without an extra prompt (for example an explicitly granted
  full-access policy), the nested call follows the same normal core policy; PTC
  adds no separate bypass. Desktop renders/approves nested writes through the
  ordinary card only; it does not add a dedicated PTC approval UI, a second approval
channel, durable top-level ghost facts for nested calls or new rollback
semantics. The operator remains responsible for deciding whether to grant this
startup opt-in.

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
execute, unclassified or unknown metadata) runs alone. It waits for earlier
reads to settle and blocks later reads until it finishes. Independent reads
can finish out of order. The broker lists receipts in admission order.
Aborted queued entries are removed and never
launch. Each runtime run gets a fresh scheduler, so a late abandoned handler
from a timed-out run cannot block a later run.

The broker sets `dispatched` when it admits a call to host execution, including
time spent waiting behind a barrier. The durable `ptc/run` record distinguishes
entry into the adapter (`handlerInvoked`) from the start of the target operation
(`started`). A queued write cancelled before approval has both flags set to
`false`. A call cancelled while awaiting approval has `handlerInvoked: true`
and `started: false`. Both carry `notStarted: true` and an `errorCode`.
The scheduler can acknowledge a queued cancellation during cleanup with
`status: 'settled'` and `outcome.kind: 'cancelled'`.

`started: true` records a confirmed dispatch or target receipt. An explicit
non-start receipt, such as a failure to spawn a process, takes precedence.
If an older invoker supplies neither dispatch information nor a conclusive
receipt, `started` is `null`. An operation can start and still have an unknown
outcome. Check `outcomeUnknown` before retrying an effect. Older records
mirrored `handlerInvoked` into `started` and replay unchanged. For those
records, an explicit `notStarted` is authoritative. Cancellation cannot undo
earlier effects. A late reply cannot rewrite a settled program record.

Write failures returned by the real workspace tool (for example stale
`version` → `FILE_CHANGED`, missing match → `EDIT_NOT_FOUND`) remain structured
per-call receipts: `{ kind: 'error', error: { code: 'tool-error', message:
'FILE_CHANGED: …' } }`, catchable in the guest, with the file unchanged.
Durable evidence stays in the outer `tool/request` and `tool/result`
(`ptc/run`) facts; there are no top-level ghost calls/approvals/results for
nested calls and no rollback journal. Reopening a workspace replays the stored
`ptc/run` record without starting QuickJS or re-executing any read/write
handler.

## Runtime and per-call policy for fixed bindings

`run_code` accepts only `{ code, description?, timeoutMs? }` (unknown fields
are rejected before any worker starts). Guest code is the body of an async
function in QuickJS-ng WASM with `tools`, ECMAScript intrinsics and the
per-program timers described above. The guest has no direct Node, filesystem,
network, module or process access. Without the F2 `writeTools` opt-in there are no write descriptors at
all; with it, only the opted real built-in workspace file write tools are
reachable through the broker.

Each guest `tools.<name>(args)` call is validated by the strict protocol broker
(descriptor schema, closed objects, forbidden keys, frame/output/call limits)
and dispatched through a bounded host scheduler (default 2 concurrent calls,
configurable 1–10). Only descriptors attested `effect: 'read'` and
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
`requestApproval` callback. Desktop's existing normal `ApprovalRequest` card
shows and answers them through `approval/pending` / `approval/decide`; there
is no new Desktop approval panel or PTC-specific UI.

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
      "status": "settled | abandoned",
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
without starting a guest. With the F3 recorder, a persistence failure replaces
the outer code with `PTC_RECORD_UNCONFIRMED` while keeping the actual runtime
outcome in the content described above. The turn stays valid for subsequent
inputs. At timeout the supervisor stops the guest immediately and signals
outstanding calls. Handlers can return cleanup receipts during the configured
termination grace period. A confirmed shell termination can therefore appear
as a cancelled command inside a timed-out program. Unresolved dispatched
calls are abandoned and make the program partial. An unconfirmed effect
can set the outer error to `TOOL_EXECUTION_OUTCOME_UNKNOWN` while the
program record retains `reason: 'timeout'`. Verify external state before
retrying the operation.

Replay is plain core history replay: reopening the workspace re-renders the
stored `tool/request` and `tool/result` content without starting the PTC
runtime or invoking any handler. `readRecordedPtcRun(content)` exported by
`@ih-neo/local-session` is a pure reader for that stored evidence. F3 below
adds an *additional*, independent evidence journal; the outer `ptc/run` result
and its replay remain the primary model-visible record and stay compatible.

## F3 independent durable PTC run journal

Every `run_code` mounted by `localWorkspace` (read-only or F2 write-enabled)
also records each structured `ptc/run` result after the runtime settles in a
separate commit-log feature journal. This is host-wired automatically for the
opt-in PTC mount; standalone `createPtcRunCodeTool` callers may omit the
recorder, and injection for failure tests is via `recordRun`.

- Module: `createPtcRunJournal(storage, root, sessionId, birth, assertWorkspace)`
  exported from `@ih-neo/local-session` (implementation
  `packages/local-session/src/ptc-runs.mjs`). `localWorkspace` exposes the
  bound reader as `workspace.ptcRuns(sessionId, birth)`.
- Storage: a real commit-log `featureJournal` (`kind: 'ih-neo/ptc-runs'`,
  `schema: 1`, header binds `sessionId` and `birth`), journal id `birth`, under
  `<home>/ptc-runs/<workspaceKey>/<directoryId>/<birth>/…`. It is completely
  separate from the turn journal and from `tool/result`. Constructing the
  journal or calling `read`/`list`/`replay` on a missing journal creates no
  directory or file; only a confirmed `append` creates state. Ordinary
  non-PTC sessions and opted-in workspaces with no executed `run_code` produce
  no PTC run journal files.
- Entry: `{ version: 1, kind: 'ih-neo/ptc-run', binding, result }`. `binding`
  is `{ sessionId, birth, inputId, start, request, callId, descriptorDigest,
  tools, runId, scriptDigest, scriptBytes }`: the outer core call coordinate,
  the canonical descriptor/tool allowlist digest (names, descriptions,
  effects, concurrency metadata and schemas), and the run's script digest/size.
  `result` is the strict canonical `ptc/run` record with the exact same
  `runId`, status/value/error/reason, `partial`, and nested call records
  (including `args`, bounded outcomes, `handlerInvoked`/`started`) as the outer
  result. The raw script source/argv is **not** stored in the journal—only its
  digest and byte count; nested evidence is already bounded by the protocol
  limits and contains workspace args/outputs, not a secret store. Callers must
  not put secrets in tool args/outputs.
- API: `append(record, metadata)` validates and canonically stores; `read(runId)`
  returns the entry or `null`; `list()` returns all entries in append order;
  `replay(runId)` returns the validated `result` or `null`. `read`/`list`/
  `replay` are pure data reads: no QuickJS runtime, handler, approval or
  authorization side effect, and no runtime module is loaded on reopen.
- Integrity: append serializes through the `featureJournal` commit-log writer
  lease and validates every existing row first. The same `runId` with a
  canonically identical record and metadata is idempotent (no new row); the
  same `runId` with any different evidence is rejected with
  `PTC_RUN_JOURNAL_CONFLICT` and never overwrites. Malformed records/metadata
  are `PTC_RUN_JOURNAL_INVALID`; wrong/tampered header identity is
  `FEATURE_JOURNAL_INVALID`; modified rows or broken commit-log chains fail
  closed on read/list/replay/append. Duplicate `runId` rows or binding/result
  disagreement are rejected. `canonicalPtcRunRecord(record)` is exported as a
  pure validator.
- Persistence ordering and failure: after `runtime.run` returns its structured
  outcome (completed, failed, cancelled/timeout, partial, denied or zero calls),
  `ptc-host` awaits the recorder before returning the outer result. If the
  recorder throws/rejects or returns `false`/`{confirmed:false}`, the outer
  result carries `errorCode: 'PTC_RECORD_UNCONFIRMED'` and its content is the
  actual `ptc/run` record verbatim plus
  `recording: { status: 'unconfirmed', errorCode: 'PTC_RECORD_UNCONFIRMED',
  message, runtimeErrorCode? }`. The actual runtime status/value/calls/partial
  side effects are preserved and never relabelled as recorded or successful;
  `readRecordedPtcRun` still parses the record and sees `recording`. A confirmed
  append leaves the successful outer content byte-for-byte unchanged. Invalid
  outer requests and infrastructure failures before a structured `runtime.run`
  result exists are not appended.

### Limits of F3

Run recording adds evidence after a program finishes. A crash between a file change and journal append can leave a changed file without a receipt. Review the working directory in that case. The relocation protocol includes explicitly listed, bound PTC journals. The inspector reads committed receipts, including successful direct workspace edits in a program that subsequently failed. Restoration requires complete evidence and an unchanged target. Command side effects require their own verification.

## Human approval wait is excluded from the guest timeout

The wall deadline covers guest execution and host tool work. The host pauses
it while a person reads and answers an approval card. Without this distinction a
normal PTC nested write (`run_code` → `create_workspace_file` → native
approval card) could hit `PTC_RUN_TIMEOUT` while the card was still waiting for
a human, abandoning the dispatched handler before any file was written.

- `@ih-neo/ptc-quickjs` exposes `runtime.pauseTimeout()`: pauses nest, the
  returned release is idempotent, and release adds only the elapsed paused time
  to the parent-owned hard deadline before re-arming the timer. It also sends a
  validated internal deadline update to the worker so QuickJS's soft interrupt
  backup moves with the parent deadline. CPU time spent before or after the
  wait is still bounded; an infinite loop still times out and can be terminated.
- `local-session` registers an approval pause for the exact internally generated
  `ptc:<runId>:<callId>` while its real `invokeNestedTool` is pending. Its
  `requestApproval` wrapper pauses only when core marks the context with the
  trusted `nestedCall: true` marker and that exact call id is registered.
  The host separately pauses while writing per-call intents and receipts.
  Slow target handlers and time spent in the scheduler queue do not request
  a pause. No pause grants or caches permission.
- Explicit turn cancellation, `AbortSignal`, runtime `dispose()` and close
  still abort and clean pending approvals immediately, including while paused.
  The fixed Desktop catalog has a 1,500 ms ceiling. The scoped Desktop registry
  uses 120,000 ms by default. Approval waiting can exceed the active budget.

Regression coverage uses real QuickJS and the Desktop host.
`packages/ptc-quickjs/test/runtime.test.mjs` checks long approval waits, CPU
timeouts after a pause, timer cleanup across programs and cancellation.
`packages/local-session/test/ptc-host.test.mjs` drives two 1,250 ms approval
waits under a 1,000 ms run budget. The allowed call executes and the denied
call never reaches the target handler. The Desktop guarded-write E2E
waits 1000 ms on each of two native cards under a 700 ms timeout: allow creates
the file, deny leaves the second file absent and returns `denied`, with normal
receipts and no lingering approvals or grants. Existing slow-host-handler and
queued-behind-barrier timeout tests remain in place.

## Limits and tests

The library defaults to a 750 ms active wall timeout (the fixed Desktop catalog uses
1500 ms max override; explicit host configuration may request up to 300000 ms),
6 calls, 8 KiB frame/output, an 8 MiB QuickJS memory setting, a 128 KiB guest
stack, a 4,096-byte script and 2 concurrent safe reads. All are configurable
through the host opt-in object. The [QuickJS memory setting](../packages/ptc-quickjs/README.md#isolation-and-threat-model)
can reject an oversized allocation while smaller allocations together exceed it.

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

F3 tests in the same file use real QuickJS, real `localWorkspace`, real disk
commit-log state and a real workspace file. They cover: a read/write run
persisted independently with exact outer-call/descriptor/script binding and
same nested records, raw journal containing digest/bytes but no script source;
reopen without PTC config reading the stored entry and replaying outer history
with zero runtime/handler execution; timeout, cancel and approval-denied runs
stored truthfully including `partial:true`, abandoned receipts and denied
outcomes; exact duplicate append idempotent with no second row and different
evidence for the same `runId` rejected as conflict; malformed canonical rows,
wrong birth/session headers and raw row tampering rejected fail-closed;
injected failing/false recorder producing `PTC_RECORD_UNCONFIRMED` with the
actual runtime record preserved and no fabricated recording success; and
ordinary/unexecuted opt-in workspaces creating no `ptc-runs` files.

### Desktop checks

- `apps/desktop/test/ptc-mode-host.test.mjs` checks availability, persistence, busy-state handling and the explicitly restricted catalog.
- `apps/desktop/test/ptc-write-tools-host.test.mjs` covers one-shot decisions, denied edits, nested commands, restoration after failure, scoped reads, project instructions, and tools selected on a later step.
- `apps/desktop/test/teammates-mode.test.mjs` runs a reviewer and a shared board through both direct and program calls.
- `apps/desktop/test/goal-citations.test.mjs` and `apps/desktop/test/sidebar-conversations.test.mjs` check source provenance and the lifetime of an explicit reference.
- `audit/workbench-ui/ptc-native.cjs` runs the settings, handoff note, single approval, work log and restore path in the development and portable desktop applications.

## Reading large web results

In Desktop registry mode, selecting `web_fetch` also binds `read_saved_output` when the current tool catalog permits both. Short responses still have their original shape. A response exceeding the guest string or JSON byte limit returns an initial `content` page and a local `ref`. Each page uses UTF-16 offsets and keeps surrogate pairs intact.

```ts
const first = await tools.web_fetch({url: 'https://example.org/guide'})
let text = first.content
for (let offset = first.nextOffset; offset != null;) {
  const page = await tools.read_saved_output({kind: 'read', ref: first.ref, offset})
  text += page.text
  offset = page.nextOffset
}
inspect(text.length, first.sourceTruncated ?? first.truncated)
```

Use `Promise.allSettled` for independent fetches if a failed request should leave the program running. When a batch fails, successful fetches in its call list have a reference. Read them from offset zero in a later program. After a restart, select the reader again in the same conversation. The reference is checked against the actual fetch receipt. Reading it never repeats the original requests or edits. A new explicit write is a separate action.

The first page has `truncated: true` while more local pages remain. `sourceTruncated` reports whether the provider itself returned only a prefix. Paging cannot recover data the provider omitted. The guest receives at most 16,384 units per page. The host retains up to 4 MiB of additional oversized JSON per program in the existing journal. Responses exceeding this budget still go through normal validation. The fixed embedded catalog and the shared protocol limits are unchanged.
