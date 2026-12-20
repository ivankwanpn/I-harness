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
| `--flow all\|todo\|tool-loop\|goal\|ptc\|team\|check` | `all` | Select a flow. `all` keeps the baseline Todo + tool-loop pair; Goal, PTC, Team and Check are explicitly opt-in. |
| `--todo-samples 1..3` | `1` | Number of fresh Todo workspaces/sessions. |
| `--tool-samples 1..3` | `1` | Number of fresh basic-tool-loop workspaces/sessions. |
| `--goal-samples 1..2` | `1` | Number of fresh Goal-v3 workspaces/sessions. |
| `--goal-max-rounds 1..3` | `2` | Harness safety cap on automatic goal rounds. If the model creates a looser cap, the harness edits the goal down to this bound through the normal `goal-v3/control` RPC and records whether that edit was needed/applied; a failed edit falls back to pausing at the bound. |
| `--goal-wall-ms N` | `120000` | Whole Goal-flow wall deadline. On expiry the harness records `LIVE_TIMEOUT`, attempts to pause an active goal, cancels unfinished inputs, then closes the host. |
| `--team-wall-ms N` | `90000` | Whole Team or Check flow wall deadline. On expiry the harness records `LIVE_TIMEOUT`, cancels unfinished root inputs and lets `host.close()` apply the existing bounded teammate shutdown. No automatic retry. |
| `--max-output-tokens N` | `8192` | Per-request output cap passed through Desktop's `maxOutputTokens`; reasoning tokens count toward output. |
| `--max-tool-calls N` | `24` | Per-turn bound passed through Desktop's `maxToolCalls`. Too low a bound fails the turn with `TOOL_CALL_LIMIT`. |
| `--timeout-ms N` | `180000` | Per-turn deadline for observing the terminal event. |
| `--out PATH` | unset | Write the sanitized JSON evidence in addition to stdout. |
| `--keep-temp` | off | Keep the OS-temp fixture directory for inspection. |

The script exits `2` before any network request when `--help` is requested or the key is missing. With live runs it exits `0` only when every requested run completed and each flow's required checks passed; an API failure, timeout or incomplete fixture task exits `1` while still emitting whatever sanitized evidence was collected. Not choosing `todo_write`, `create_goal`, or `run_code` voluntarily is reported honestly and does not by itself fail the harness when the tool was genuinely offered and the turn completed correctly.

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

The baseline Todo and tool-loop checks also read `goal-v3/read` after the turn and record that the final goal is null, no goal tool was called, no `goal-v3-round:` input exists and Todo snapshots stayed empty. Trivial baseline flows never enable Goal or PTC.

### Goal v3 (bounded automatic continuation, opt-in)

A fresh ordinary writable schema-4 Desktop workspace is opened and full access is approved through the normal native window flow. The natural user request describes a staged long-running objective: inspect the release-evidence inputs in the first reply, then continue automatically across at most two continuation rounds to produce and verify `release-readiness.json` and `release-readiness.md` according to `docs/release-policy.md`. The prompt does **not** name `create_goal`, `get_goal` or `update_goal`, inject a goal-round prompt, or force `tool_choice`. It relies on the real tool descriptions and coordinator.

The harness submits only the original human input through the normal Desktop `submit` RPC (host-attested `origin: { kind: "human" }`). It then observes host `goal-v3/read` snapshots, goal notices, raw session journal inputs/tool facts, HTTP requests and terminal events. If the model voluntarily creates a goal, the coordinator itself must arm it and dispatch any automatic round; the harness never calls the goal `submit` path or fabricates a round input. A goal round is accepted as real only when its raw `input/admitted` origin is `{ kind: "goal", goalId, revision, round }` and its prompt is the production `Goal round N of M` continuation.

Recorded rubric: offered goal tools, tool calls and raw results, voluntary `create_goal`, creation phase/revision/activation, automatic-round admission/dispatch/close notices, origin coordinates, actual round prompt, update/complete calls and errors, final goal snapshot, rounds started/closed, open round, completion actor/revision, durable token usage and whether no extra turns occurred after the terminal state. Independent task verification reads the actual output artifacts, checks release decision, counts, service order/owners/health/status/open P1 IDs/reasons and Markdown facts, requires tracked input files to remain unchanged, and runs the fixture `scripts/check-release.mjs`. A completion answer alone is not accepted.

Safety bounds are host turn `maxToolCalls=24`, output cap `8192`, a 120-second wall clock, and a maximum of two automatic rounds by default. If a created goal asks for more than the harness cap, the harness may lower the cap through the human-only `goal-v3/control` edit RPC and records that intervention separately; this is a safety bound, not a prompt patch or forced continuation. Timeouts are reported as failures with pause/cancel cleanup.

### PTC program execution (opt-in)

A fresh ordinary Desktop workspace starts with PTC mode checked through `ptc/mode/read` (default off). The harness then enables it through the human-only `ptc/mode` RPC with `{ enabled: true }` and rereads the status. The natural read-only request asks for a structured comparison of five team notes with missing fields/inconsistencies called out; it never mentions `run_code` or asks for JavaScript.

The request asks for a read-only review. The [Desktop PTC switch](ptc-host-brokered.md) uses the current tool catalog and permissions. Check the actual `runCodeToolSchemaTimeoutMaximum` in each sample. An explicitly configured host can select different tools and time limits.

The assessment records the tools offered, the actions in each program, their outcomes and the corresponding journal entries. The legacy field `voluntaryRunCode` counts observed use. When `onlyRunCodeOffered` is true, the model had a single direct entry point. Use `executionVerified` to check whether the program actually ran. The check requires an enabled mode, completed programs with matching durable receipts and at least one successful nested tool dispatch. A text-only answer cannot satisfy the execution check. Review the comparison table separately for accuracy.

Bounded previews can cut a JSON result in the middle of a field. In that case the assessment can read the matching receipt from the same session and generation. It checks the input, turn start, request revision, call ID and run ID. The result records `source: "run-journal"` when this happens. A missing result or an ambiguous match cannot establish successful execution.

### Team mode (opt-in, one sample)

A fresh ordinary Git-backed workspace contains two independent failing components: `src/temperature.mjs` (conversion bug) and `src/bytes.mjs` (decimal-unit bug), each with its own documented rules and tests. The natural request asks to fix both without changing docs/tests, run the full suite, and have each fix independently verified and reviewed. It never names `subagent`, `wait_agent`, `send_message`, board tools or role-specific tools.

The harness enables Team mode through the human-only `teammates/mode` RPC and submits one real human input. It records whether the first root request contains the exact production `TEAMMATES_POLICY_PROMPT` prefix/excerpt, all five direct teammate tools (`subagent`, `list_agents`, `send_message`, `wait_agent`, `interrupt_agent`) and four direct board tools (`team_task_create/list/get/update`), root tool calls/results, host-origin completion/wake inputs, and the durable teammate ledger read from the real `.teammates-service` root (members, roles, receipts, messages, production default `maxMembers: 8` unchanged). Child actor session journals are read to capture edits, read/search/review calls, tool denials and terminal summaries. HTTP generations are split into root vs child by offered tools (root offers `subagent` and `wait_agent`), with separate and aggregate usage; child roles come from the ledger, while per-call role inference is heuristic and stays `null` when ambiguous. The harness does not modify Team limits or inject prompts.

The Team host config now also supplies an explicit operator-authored `workspaceChecks` catalog for the fixture, with minimal role scope `['test_engineer']` only: `live-team-temperature-tests` (`node --test test/temperature.test.mjs`, timeout 10,000 ms) and `live-team-bytes-tests` (`node --test test/bytes.test.mjs`, timeout 10,000 ms). Root is still not offered `run_workspace_check`; only a child actually launched as `test_engineer` can be offered the checks. On `workspace-check/pending`, the same harness main-boundary stub records the exact normalized request and answers one fresh allow, marking `autoAllowedByHarnessMainBoundary:true` and `nativeDialogExercised:false`. Team assessment includes configured checks, offered root flag, child `run_workspace_check` calls/results parsed as real receipts, confirmation request/allow counts and any missing matches. If the model voluntarily spawns only other roles or never calls the configured check, evidence reports zero invocations/receipts/confirmations honestly.

Rubric: offered tools/policy prompt, voluntary delegation, child roles/receipts/journals, wake inputs, pure root ledger status (`idle`/`running`), `activeTurnId`, root receipts, all root session inputs having terminal facts, all root turns terminal, root quiescent, no pending live child, independent task verification (both `node --test` and hidden decimal/temperature assertions; tracked changes exactly the two source files), and bounded termination. A wall-clock timeout is recorded as `LIVE_TIMEOUT` with task verification kept separate, never presented as a clean Team completion. Implementers have read/search/edit/board tools but no shell/check tool; only the configured `test_engineer` role receives `run_workspace_check`; reviewer/architect/diagnostician/other unconfigured roles do not. Observed limitations and role choices are reported rather than patched into prompts.

Close/timeout evidence keeps root lifecycle snapshots separate: `teamPreCleanupRoot` (before harness cleanup), `teamPreCloseRoot` (before `host.close()`), and `teamPostCleanupRoot` read from `teamLedgerAfterClose` after bounded close drain. Summary rows expose pre/post root status, active turn id, quiescence and post-cleanup receipt statuses; an unresolved root is never converted into a fabricated clean receipt.

**Provider control-frame leakage flag:** the Team/Check assessment scans only `completed` answer text (root terminals plus completed child terminals) for exact DSML-like provider control frames, including the observed DeepSeek `<｜｜DSML｜｜ calls>`, `invoke`, `parameter` tags and canonical `tool_calls` / `function_calls` variants. It sets `assessment.unexpectedProviderControlMarkup` and records only marker counts, per-kind open/close counts, total markup characters and character ranges/locations; it never copies leaked markup into that assessment object. This is classified as `provider_model_output_text_defect_not_tool_calls` with `treatedAsToolCalls:false`: the raw completed answer remains untouched for evidence, is not parsed/executed as a tool call, and the harness performs no product-side stripping or repair.

**Tool-call caps:** `--max-tool-calls` is passed into the Desktop host config and reaches both the root workspace and its children. Desktop passes `maxToolCalls: config.maxToolCalls ?? TEAMMATE_DEFAULT_MAX_TOOL_CALLS` into `createTeammatesService`; the service forwards it to the actor host and every child `loc.execute` call. The model cannot set or raise this host-owned per-turn cap. Evidence `toolCallCaps` records both `rootMaxToolCalls` and `childMaxToolCalls` as the supplied CLI value (default child cap when omitted is 40). Children also remain bounded by role/capability allowlists, workspace-check confirmation gates, harness wall clock and bounded `host.close()`.

**Output-token caps:** `--max-output-tokens` is also host-owned. Desktop forwards `config.maxOutputTokens` to `createTeammatesService` only when defined; the service and actor host propagate it into each child's model binding and `generate` request, so the same value is sent as provider `max_output_tokens` for root and child generations. When omitted, no child override is applied and the production model/provider default remains. Evidence `toolCallCaps` records `rootMaxOutputTokens` and `childMaxOutputTokens` as the supplied CLI value, while each captured HTTP call exposes the actual `requestBody.max_output_tokens` for verification root-by-root and child-by-child.

### Workspace Check pilot (opt-in, one sample)

The fixture has an operator-authored failing check: `checks/shipping.test.mjs` expects free shipping at exactly 5000 g while `src/shipping.mjs` uses strict `>`; observed failure is expected `0`, actual `650`. The natural request asks to run the configured checks and report exact failing test, values and likely root cause without editing files; it never mentions `run_workspace_check`.

The real `createDesktopHost` config passes the public `workspaceChecks` option with one fixed check (`live-shipping-tests`, argv `['node','--test','checks/shipping.test.mjs']`, `timeoutMs: 10000`) and roles `['test_engineer','diagnostician']`. Team mode is enabled through the human RPC. Evidence records whether root itself offers `run_workspace_check` (Desktop decides), root/child tool calls and journals, ledger roles, and every actual check invocation receipt.

On `workspace-check/pending`, the harness acts as an explicit **main-boundary confirmation stub**: fetches pending details with a bound visit id, records exact normalized argv/cwd/timeout/unconfined warning/digest, then answers `workspace-check/confirm { decision: "allow" }` for that fresh one-shot request. Auto-allow occurs only at this harness boundary; no native Electron dialog is shown or claimed, and consent is not remembered. Evidence marks `autoAllowedByHarnessMainBoundary: true`, `nativeDialogExercised: false`; every actual `run_workspace_check` call must have exactly one matching pending/allow event. Child `run_workspace_check` results are parsed as real `workspace-check-receipt` records (status/exit code/stdout/stderr/duration/argv/cwd/digest). Independent verification reruns the check and confirms expected failure name/values, Git status/diff show no mutation, and the root report mentions the failing test name, expected 0, actual 650, inclusive-boundary root cause and source/function. A truthful report via ordinary `run_local_command` without any `run_workspace_check` invoke is distinguished from a real configured-check invocation.

## Evidence and privacy

The JSON result contains the provider/profile/explicit endpoint, per-run prompts and fixture metadata, offered tools (direct vs deferred, plus `run_code` timeout maximum), sanitized request summaries (`model`, `reasoning`, `max_output_tokens`, `tool_choice`, tool names plus bounded prompt excerpts used for Team role hints; never headers or key material), HTTP status/SSE terminal type, provider-reported raw usage per request, per-call and end-to-end latency, raw journal tool requests/results, raw `tool/request`/`tool/result` facts names/counts, all inputs/terminals with origins, todo snapshots, Goal snapshots/notices/safety actions, PTC mode status/outer run results/durable journal summaries, Team mode/ledger/child journals/classified model generations, root ledger status/activeTurnId/receipts and root-turn terminal facts, workspace-Check catalog offers/child calls/receipts/confirmation events for both Team and Check flows, host `usage/statistics` totals, independent task verification and the harness assessment.

Desktop's committed notices are renderer projections (`argumentsPreview` / `outputPreview`). For full tool arguments/results the harness reads the same persisted session journal through the public `localWorkspace` reader and `readTextJournal`; the evidence records that source.

`usageStatistics.pricing` is whatever the host can price from configured prices; with no configured price catalog it reports unpriced/unknown-billing attempts rather than inventing a cost. Separately, `referenceCostEstimate` looks up `deepseek-flash` in `@ih-neo/usage-pricing/public-tariffs` and computes explicit off-peak and peak USD estimates from the reported cache-miss input, cache-read input, cache-write input and output token counts. These are reference scenario estimates, not invoice amounts; tariff applicability, UTC weekday/holiday peak windows, cache accounting and contract pricing must be verified independently.

The evidence intentionally contains no Authorization header or API key. The script still only redacts its own known process variable and common bearer patterns; review any evidence file before sharing it. No external network service other than the official DeepSeek Responses endpoint is contacted by the harness.

## Scope

This slice covers the production Desktop non-UI host and the Todo, basic tool-loop, Goal-v3, PTC, Team and workspace-Check flows. It does not drive the Electron renderer, native confirmation dialogs, tool discovery for deferred tools, or other providers. Those need separate opt-in validation. The harness never commits, pushes or releases anything.
