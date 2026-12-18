# RC4 expansion verification log — production hosted-programmatic E2E

Date: 2026-12-19. Baseline: 0a196d399 plus next commit.

## New verified production-layer evidence

New `packages/local-session/test/native-programmatic-e2e.test.mjs` (12 tests) uses real openTextSession, provider-config, runtime, legacy bridge, ihTextModel, core and commit-log with controlled fake SSE/recording fetch (no live provider network/key). It covers OpenAI hosted programmatic and Anthropic hosted code execution:

- Explicit configured opt-in produces official hosted wire and host-owned allowed_callers; absent/wrong mode/unlisted model stays ordinary even if session opt-in.
- Only ordinary authorized host handlers execute; raw provider program is never run locally. Program-origin caller enters/exits correctly; OpenAI function_call_output carries matching caller; Anthropic preserves server_tool_use, tool_use caller, container and tool result.
- Close/reopen durable log and next user turn preserves opaque fingerprint/program/container/callers and sends valid same-route follow-up.
- Cross-route fallback strips provider opaque items/container/callers/allowed_callers retaining portable calls/results/text.
- Malformed/missing provider outputs fail turn before handler/next fetch; tamper/missing container/unknown caller/fingerprint changes reject native-replay before fetch.

## Real integration bugs found and fixed

1. Anthropic adapterConfig omitted nativeProgrammatic pass-through; wrapper chain and metered adapter capability restored.
2. Opaque continuation canonical JSON key order changed across commit-log reopen, causing false native-replay prefixFingerprint rejection next turn. ih-text-model/core now canonicalize captured and charged opaque continuation without changing model usage.

## Root verification (bundled Node24 direct)

- New E2E plus native-client-search, native-anthropic-search, native-durable-replay and tool-discovery: 5 files / 26 tests PASS.
- Root tsc and boundaries clean.
- Earlier broader R3 regression on correct bundled Node24: 45 files / 477 tests PASS. The mkdtempDisposable failures were system Node22 misuse by pnpm exec, not product defects; root direct Node24 tool-discovery 7/7 passed.

## Still open

- No live provider account calls.
- Full host container expiry/pending-call timeout/error surfacing orchestration is not implemented; adapter controlled lifecycle validation only.
- No new packaged Desktop provider E2E for these modes.
- Other expansion gaps retained: R1 per-call native dialog/platform breadth; R4 offline race/crash-proofing and non-bound journals; R5 rc4 only after all gates complete.
