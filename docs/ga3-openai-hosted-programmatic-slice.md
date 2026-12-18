# OpenAI hosted Programmatic Tool Calling — controlled wire slice

Baseline: d2c309b0d. Added default-off explicit `nativeProgrammatic.mode:'openai-hosted'` only for official direct API-key Responses route plus pinned verified model/config opt-in and host-owned tool classification. This is NOT Neo QuickJS host PTC or OpenAI hosted PTC equivalence beyond the controlled wire described here.

## Implemented and controlled-test verified

- Request emits hosted `{type:'programmatic_tool_calling'}`; host classifies eligible tools `allowed_callers` both `['direct','programmatic']`, programmatic-only `['programmatic']`, direct-only omitted or `['direct']`. Conflicts with nativeToolSearch fail closed. Raw config options cannot override host classification.
- Strict validators for opaque provider `program`{`id,call_id,code,fingerprint`} / `program_output`{`id,call_id,result,status`} and `function_call.caller`{`type:'program',caller_id`}. Unknown/malformed shapes fail closed. Adapter never runs provider V8 code locally and never fabricates provider `program_output`.
- Program-origin function calls carry their own call_id and pass existing ordinary host authorization/execution. Caller is wire-event/replay metadata only; no separate caller-aware approval UI and no claim that allowed_callers hard-enforces host direct invocation. Official docs describe allowed_callers as presentation guidance.
- Continuation stores raw provider items, caller map, opaque fingerprint and output order. Same-route replay validates sequence/callers/fingerprint/order then reconstructs function_call + function_call_output with matching official caller shape. Tamper/malformed reject native-replay; cross-route strips opaque program items and callers while retaining portable calls/results.
- Plumbing passes through contracts/core session options/ih-text-model durability/provider-config normalization+mutation/model-runtime route+model profile/local-session optional wiring.

## Verification actually obtained

- Root Node24 independent: programmatic-tool-calling.test.mjs + OpenAI hosted/client native search + local-session native client/anthropic durable search regressions = 5 files / 17 tests PASS; root tsc and 91-package boundaries clean.
- Agent broader reported: model-openai-responses 8 files/97 tests pass including new 5; model-wire + ih-text-model + provider-config targeted 20 files/266 pass via scripts/test-env.mjs; existing local-session native search regression3 files/11 pass; core history-continuation2 pass. Environment lacks fs.mkdtempDisposable causing unrelated helper failures in broader runtime/provider-config suites; not fixed or counted as pass.

## Honest gaps

- No live OpenAI account call; official docs fetch was 403, shapes rely on official generated SDK types/guided snippets plus controlled fake SSE. Actual model availability/provider V8 output variations remain untested.
- No dedicated new programmatic local-session/provider-config production end-to-end test; new mode has adapter/contract/wire tests plus plumbing typecheck/existing search regressions only.
- Caller is not a separate host ToolCall public identity for caller-aware approvals; existing authorization still applies independently to each program-origin call.
- Anthropic Programmatic Tool Calling remains unimplemented; canonical host QuickJS PTC is the honest alternative. Provider code execution/sandbox lifecycle and output equivalence are not claimed.
