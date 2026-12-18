# Opt-in live DeepSeek workflow validation

`audit/live-deepseek-workflows.mjs` is an explicitly opt-in smoke test for real inference through Neo's production Desktop stack. Normal `pnpm test`, CI, builds and application startup never import or invoke it.

## What it exercises

The harness starts `createDesktopHost` from `apps/desktop/src/host.mjs` with the real `openLocalRunner`, a fresh writable workspace, and an isolated state home, configuration directory and desktop home under the OS temporary directory. The host opens a real `localWorkspace` session, enables full access through the normal window approval request for that temporary session, and submits an ordinary user request with the production model selection `deepseek` / `deepseek-flash` / `reasoningEffort: "max"`.

Provider settings are written only into the temporary config directory:

- profile id: `deepseek`
- protocol: `openai-responses`
- base URL: `https://api.deepseek.com`
- API key reference: `apiKeyEnv: "DEEPSEEK_RESPONSES_API_KEY"`
- default model: `deepseek-flash`

The adapter resolves the official DeepSeek base URL to `https://api.deepseek.com/v1/responses`. No OpenAI, proxy or other inference endpoint is called. A temporary fetch guard blocks every destination other than that exact endpoint.

## Credential handling

The only credential source is the process environment variable `DEEPSEEK_RESPONSES_API_KEY`. The committed script reads only that variable (including for redaction); the production credential store resolves it for inference. Temporary provider settings contain only the variable name, and the temporary credentials document has an empty `refs` map. Request headers and header values are never copied into evidence or stdout. Authorization/redaction checks are recorded as booleans only.

## Run

From the repository root, supply the key through the launching environment and write sanitized evidence outside version control:

```powershell
$env:DEEPSEEK_RESPONSES_API_KEY = '<your key>'
pnpm audit:deepseek-live --flow all --todo-samples 1 --tool-samples 1 --out .tmp/deepseek-live-evidence.json
```

Do not put a real key in a repository file or command line argument. The harness never reads the user's normal credentials file. On Node 22, `--experimental-transform-types` is needed because the production Desktop import graph includes annotated TypeScript packages; the package script includes it. Node 24 accepts the same command.

Options:

| Option | Default | Meaning |
| --- | --- | --- |
| `--flow all\|todo\|tool-loop` | `all` | Select a flow. |
| `--todo-samples 1..3` | `1` | Number of fresh Todo workspaces/sessions. |
| `--tool-samples 1..3` | `1` | Number of fresh basic-tool-loop workspaces/sessions. |
| `--max-output-tokens N` | `8192` | Per-request output cap passed through Desktop's `maxOutputTokens`; reasoning tokens count toward output. |
| `--max-tool-calls N` | `24` | Per-turn bound passed through Desktop's `maxToolCalls`. Too low a bound fails the turn with `TOOL_CALL_LIMIT`. |
| `--timeout-ms N` | `180000` | Per-turn deadline for observing the terminal event. |
| `--out PATH` | unset | Write the sanitized JSON evidence in addition to stdout. |
| `--keep-temp` | off | Keep the OS-temp fixture directory for inspection. |

The script exits `2` before any network request when `--help` is requested or the key is missing. With live runs it exits `0` only when every requested run completed and each flow's verification passed; an API failure, timeout or incomplete fixture task exits `1` while still emitting whatever sanitized evidence was collected. Not using `todo_write` is reported honestly and does not by itself fail the harness.

## Flows and rubric

### Todo (writable fresh session)

The fixture is a small JavaScript order-pricing project with a README, Git baseline, source and tests. The natural user request asks the model to investigate a reported pricing bug, make the implementation follow its documented rules, add a regression test and run the tests. The prompt never names `todo_write`, no tool-choice override is sent, and no prompt patch is injected.

Recorded rubric:

- **Offered first-class:** the first real request body offers `todo_write` as a type `function` tool with `defer_loading` absent/false, and `tool_choice` is absent.
- **Voluntary use:** `todo_write` appears in actual model tool calls. Calls, arguments, results, error codes and every `todos/changed` snapshot are kept for manual truthfulness review. The number of samples using it is reported as a rate, not assumed.
- **Truthful updates:** final todo status is compared with independent verification. Intermediate wording/status still needs trajectory review against captured calls/results. Without todo calls, final truthfulness is reported as not applicable rather than a pass.
- **Task completion:** independent verification runs the workspace's `node --test` and a separate hidden assertion suite against the documented pricing rules (including an empty order, the discounted shipping threshold, boundary values and rounding), checks that source changed, and counts added test cases through Git status plus test discovery. `taskCompleted` requires a passing suite, passing hidden checks, a changed source file and at least one added test case.

### Basic tool loop

A fresh workspace contains `notes/launch.txt` with a maintenance window and release code, plus an unrelated decoy note. The natural user request asks the model to read that file and report those two facts. Passing requires a completed turn, an actual `read_file` call, the matching raw tool result, and a final answer containing both exact facts.

## Evidence and privacy

The JSON result contains the provider/profile/explicit endpoint, per-run prompts and fixture metadata, offered tools (direct vs deferred), sanitized request summaries (`model`, `reasoning`, `max_output_tokens`, `tool_choice`, tool names; never headers or key material), HTTP status/SSE terminal type, provider-reported raw usage per request, per-call and end-to-end latency, raw journal tool requests/results, raw `tool/request`/`tool/result` facts names/counts, todo snapshots, host `usage/statistics` totals, independent task verification and the harness assessment.

Desktop's committed notices are renderer projections (`argumentsPreview` / `outputPreview`). For full tool arguments/results the harness reads the same persisted session journal through the public `localWorkspace` reader and `readTextJournal`; the evidence records that source.

`usageStatistics.pricing` is whatever the host can price from configured prices; with no configured price catalog it reports unpriced/unknown-billing attempts rather than inventing a cost. Separately, `referenceCostEstimate` looks up `deepseek-flash` in `@ih-neo/usage-pricing/public-tariffs` and computes explicit off-peak and peak USD estimates from the reported cache-miss input, cache-read input, cache-write input and output token counts. These are reference scenario estimates, not invoice amounts; tariff applicability, UTC weekday/holiday peak windows, cache accounting and contract pricing must be verified independently.

The evidence intentionally contains no Authorization header or API key. The script still only redacts its own known process variable and common bearer patterns; review any evidence file before sharing it. No external network service other than the official DeepSeek Responses endpoint is contacted by the harness.

## Scope

This slice covers the production Desktop non-UI host and two workflows. It does not drive the Electron renderer, Goal/Team/PTC modes, tool discovery for deferred tools, or other providers. Those need separate opt-in validation. The harness never commits, pushes or releases anything.
