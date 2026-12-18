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
- `ptc` must be an object with a non-empty unique allowlist. Invalid shape,
  unknown options/limits, unavailable runtime module, unknown tools, write or
  execute tools, unclassified tools, `deferred` tools, tools with
  `confirmEachCall`, `requiredApprovalPolicy`, or a dynamic
  `concurrencySafe` classifier are rejected at `localWorkspace` open or at
  session composition (`INVALID_PTC_CONFIG`, `INVALID_PTC_TOOL`,
  `PTC_RUNTIME_UNAVAILABLE`).
- Phase 1 mounts `run_code` only for ordinary workspace sessions and only
  mounts tools declared by workspace `toolPackages` plus the built-in
  `get_tool_details`. Presets, Git proposals, Desktop/CLI default surfaces and
  other built-in domain tools are outside this slice.

## Runtime and per-call policy

`run_code` accepts only `{ code, description?, timeoutMs? }` (unknown fields
are rejected before any worker starts). Guest code is the body of an async
function in QuickJS-ng WASM with only `tools` and ECMAScript intrinsics. No
Node/host APIs, filesystem, network, timers, modules, MCP, CUA, secrets or
writes are exposed.

Each guest `tools.<name>(args)` call is validated by the strict protocol broker
(descriptor schema, closed objects, forbidden keys, frame/output/call limits)
and dispatched through a bounded host scheduler (default 2 concurrent calls,
configurable 1–8). Only descriptors attested `effect: 'read'` and
`concurrencySafe: true` are admitted, so only those safe reads may overlap.
There are no write or exclusive nested tools in this slice; the outer
`run_code` body is itself marked non-concurrency-safe so it never overlaps a
sibling tool body.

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
  and `read` effect;
- execution only after allowance, with the nested call's combined abort signal.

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
