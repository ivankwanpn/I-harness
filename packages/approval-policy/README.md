# @ih-neo/approval-policy

Standalone ESM package for routing an exact tool call in a local coding workbench. It accepts host-authenticated metadata, returns an auditable disposition, and exposes metadata-only prompt templates. The parent owns the pending-request ledger, evidence authentication, operator settings, native prompts, execution, and capability enforcement.

## Host contract

1. Resolve tool registration, workspace identity, and the exact effect using the host's tool semantics. Include all execution-affecting inputs in the call envelope or in the host-resolved effect ID. Account for implicit inputs such as the working directory, destination, and execution settings. Supply opaque, nonsecret IDs. Storing or logging canonical input arguments is unnecessary.
2. Create unique pending request, session, and start IDs and a finite validity window. Store the result of `bindApprovalRequest` in a host-owned ledger as the active binding. Use trusted wall-clock milliseconds for `now`, the window, and evidence timestamps. The start ID represents a particular workbench/session start, and the policy revision must change when approval settings or relevant policy change, even if settings are later restored.
3. Build `HostApprovalState` from that ledger, the operation registry, the operator selection, and the host's current capability assessment for the bound call. A positive scope assessment means this operation fits the host's existing capability scope. It is independent of whether approval is needed. Mark new destinations, disclosure, and consent-bound effects with `requiresExplicitHuman: true` in host-resolved operation metadata. Keep `allowsModelReview` an explicit opt-in per operation.
4. Populate each evidence slot only from its corresponding authenticated host channel. For a grant, consult the current grant ledger. For full access, attest the currently applicable host capability after checking the exact workspace, tool, operation, and effect. For native decisions, obtain the receipt from the host's confirmation channel for the displayed action. For model decisions, the host must have issued the review for the same binding, operation, and selected reviewer, and verified the receipt against that dispatch. Treat reviewer output as the verdict only. The host supplies the binding, reviewer ID, evidence ID, and timestamp from its own records. A parsed object, matching digest, claimed source, or matching model name alone offers no authentication.
5. Immediately before use, recheck that the request and evidence are current and that the capability is still available. Atomically consume the pending request for a terminal decision and use the same resolved call envelope for execution. Preserve audit metadata if execution fails. Issue a fresh request if the call, resolved effect, reviewer selection, or policy changes. The host owns atomicity, revocation, deduplication, and the prevention of replay.

The package expects JSON data from the host's normal decoding process. It hashes the entire supported call envelope with versioned SHA-256, sorting object keys by UTF-16 order and preserving array order, string values, and numeric values including negative zero. Reject duplicate object keys at decode time if the transport accepts raw JSON and duplicates have different semantics. Unsupported values, sparse arrays, accessors, proxies, extra envelope properties, and excessively nested containers cannot produce a call digest. The host must resolve filesystem and tool-specific aliases before deriving the effect identity. Keep digests local when the payload could be guessed from a small set of possibilities. Send only metadata that the host has cleared for a review destination.

## Routing

| Condition | Outcome |
| --- | --- |
| Invalid, closed, or expired request, mismatched active binding, unknown scope or operation | `ask` with `unresolved` and a reason |
| The action requires escalation | `deny` from policy |
| Explicit human consent is required for the supported, in-scope action | Native confirmation regardless of selection, grants, or review |
| Current prior host grant matches the session, start, revision, workspace, tool, operation, and effect | `allow` from the host grant |
| Operator selected full access and the host attestation matches the same scope | `allow` from the full access attestation |
| Operator selected model review for an eligible operation | Issue the metadata-only review template for the selected reviewer |
| Native selected, full access absent or mismatched, prior grant mismatched, or operation ineligible for model review | Native confirmation |

A verified native receipt yields `allow` or `deny` attributed to `native-user`. A verified model receipt yields `allow` or `deny` attributed to `model-review`, or `ask` for a fresh native response linked to the exact review receipt. A review allow settles the approval gate only inside the existing host scope. The native template carries the binding and optional review receipt ID. The parent presents the exact action and effect from its pending ledger.

Unknown or mismatched review decisions and unexpected evidence combinations surface as unresolved with a machine-readable reason. Leave the action pending or close it. To proceed through native confirmation following an invalid model response, issue a fresh request through the native route. A mismatched native receipt surfaces a native prompt with an explicit mismatch reason. Unresolved templates carry a diagnostic reason and no answer options.

## One-shot nested PTC approvals

Host-brokered nested calls (for example a PTC guest calling another session tool) are not top-level tool calls. They have no durable top-level `tool/request`, `tool/approval`, or `tool/result` fact. This package therefore exposes a separate explicit contract instead of applying top-level grants, full access, repeat choices, or model review to them:

1. Build a `NestedApprovalRequest` from trusted host context only: a unique `requestId`, `sessionId`, outer PTC `inputId`, outer turn start revision (`start`), outer PTC tool-request revision (`request`), the enclosing PTC model call id when observed (`outerCallId`, otherwise `null`), exact nested `callId`, a finite `[startedAt, expiresAt)` window, and the exact nested `ToolCall` envelope (workspace, tool, operation, effect, parsed arguments). Never take these fields from model arguments.
2. Call `bindNestedApprovalRequest(request, policyRevision)`. It returns a `NestedApprovalBinding` with `kind: "nested-tool"`, `version: 1`, `repeat: "once"`, the exact outer scope and `callDigest`, or `null` for malformed input. The revision must change whenever the host's approval policy or relevant settings change.
3. Before presenting or deciding, call `evaluateNestedApproval(request, host)`. `NestedApprovalHostState` only has `now`, `policyRevision`, `requestStatus`, `activeBinding`, and an optional verified `decision`; it deliberately has no grant, full-access, or review slots. A pending request routes to `native-user` with `reason: "nested-one-shot"`. A missing, expired, closed, or mismatched binding returns `ask` with `unresolved`. Evidence with any other kind or a mismatched binding is never accepted.
4. After the operator chooses, issue host evidence through `issueNestedApprovalDecision(request, host, verdict, { evidenceId, issuedAt })`. The host supplies a unique evidence ID and trusted wall-clock timestamp; the function validates the pending binding and time window, creates a `NestedApprovalDecision` with `kind: "nested-native-user"`, evaluates it, and returns `{ decision, result }`, or `null`. Only a matching native allow/deny with `repeat: "once"` is returned. Re-evaluating after the host closes the request returns `request-closed`, and a second issuance on the same host state returns `null`.

`nestedApprovalTemplate(result)` exposes a metadata-only prompt template (binding and digest, never raw arguments). `matchesNestedApprovalRecord` and `matchesNestedApprovalBinding` are exact metadata checks for audit and in-memory receipts. The host owns evidence ID uniqueness, atomic consumption/removal of the pending entry, abort/timeout cleanup, and any sanitized durable audit copy. Evidence may remain host-side in memory; it must not be represented as a top-level durable approval fact or grant.

The Desktop bridge in `apps/desktop/src/tool-approvals.mjs` uses this public API for every nested card. It binds on enqueue using core's trusted `nestedCall` marker, outer context, exact call, the enclosing call id observed from the host's top-level request for the same input/start/request, and the latest committed approval revision; keeps one presented card per session with FIFO waiters and fresh tokens; expires queued and presented bindings; and issues the decision/receipt through `issueNestedApprovalDecision` before resolving the card. Its RPC receipt stays `{ token, decision }`; the evidence decision is attached non-enumerably in memory and a sanitized `nested-one-shot-decision` audit row carries the binding and evidence reference without raw arguments. No grant is created and no top-level approval fact is fabricated.

## Audit and replay

Persist the value returned by `evaluateApproval` in the host journal alongside its outstanding request and evidence references. A verified same-scope pass is recorded as `outcome: "allow"` with its actual source. Record denials and asks as well, including the verified model review reference for a model ask and the reason for an unresolved action. The binding includes request/session/start, validity window, selected policy revision, workspace, tool, operation, exact effect, and whole-call digest. Model resolution includes the selected reviewer ID. The evidence references are identifiers and timestamps.

`matchesApprovalRecord(record, pendingRequest, verifiedHostState)` recomputes the disposition and checks all metadata for exact agreement. The host reauthenticates the evidence through its trusted records before this check. Audit records can be read after expiry or consumption for history. Using one to resolve a pending action requires a live matching request and evidence. Prevent reuse by consuming the request in the host ledger. A previously recorded ask requires further routing, and a recorded denial must stay attributed to its source. Surface both unresolved and human-required asks to the parent UI.

## Build and use offline

With the pinned development dependencies already available, run `npm run build` and `npm test` under Node 24. The installed ESM package and declarations resolve through the root export and have no npm runtime dependencies.

```ts
import { approvalTemplate, evaluateApproval } from '@ih-neo/approval-policy'

const result = evaluateApproval(pendingRequest, verifiedHostState)
const pendingTemplate = approvalTemplate(result)
```

## Reference semantics

- Keep tool access, approval, and execution under host control. [OpenAI Codex platform architecture](https://developers.openai.com/blog/codex-as-a-platform)
- Bind approval to the exact tool arguments and re-check after changes. [OpenAI guardrails and human review](https://developers.openai.com/api/docs/guides/agents/guardrails-approvals)
- Route mandatory human approval through the user channel and retain the decision source. [OpenAI Codex approval source](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/approvals.rs)
