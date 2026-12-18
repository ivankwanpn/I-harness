# GA3 public provider protocol disposition

日期：2026-12-18（research sources as found this round）。狀態：**正式 GA 處置，不是宣稱所有供應商 native wire 已實作**。目標允許可證實實作，或清楚列明不適用／未實作與 canonical host fallback。本文件唔係官方文件全文；每次 live integration／upgrade 前要重查官方版本同帳戶 eligibility。

## 決策摘要

| Surface | 官方 wire（研究所見） | Neo GA 支援 | Fallback／fail-closed |
| --- | --- | --- | --- |
| Host discovery／invocation | MCP progressive disclosure／Programmatic Tool Calling 係 architecture guidance，唔係單一 universal model wire | canonical host tools `tool_search`、`get_tool_details`；mcp profile alias `search_tools`；legacy history `find_tools` input only | Host metadata search 只 loads authorized schemas，未命中如實空；唔執行 deferred handler |
| OpenAI Responses hosted tool search | `{"type":"tool_search"}` + authorized functions `defer_loading:true`；hosted `tool_search_call`／`tool_search_output.tools` | **已實作、default-off、double-gated**：official direct API-key responses route listed models，provider settings explicit `nativeToolSearch:{mode:"hosted",models:[...]}`；durable opaque continuation replay | 未列出 model／custom／Codex subscription／disabled：normal ordinary function tools；opaque continuation 只在原 route/model/native replay，跨 route portable fallback |
| OpenAI client-executed tool search | 官方 documented mode：setup `type:"tool_search", execution:"client"` with schema；emits `tool_search_call`，application lookup 後送回 `tool_search_output {type,execution:"client",call_id,status:"completed",tools:[...]}` | **已實作、default-off、雙閘門、受控 fake SSE 驗證**：direct official API-key Responses、provider settings `nativeToolSearch:{mode:"client",models:[...]}` 加 host/core 明選；request 送 client setup 及 authorized deferred functions；model call 只經 host authorized catalog metadata search，送回 host-held 定義，再以 ordinary `function_call` 走既有授權／執行。不接納 provider/model schema 作 handler；raw call/output 保留原次序，同 route durable replay；跨 route／disabled 剝除 opaque items。**未做 live OpenAI 呼叫** | 未列 model／custom gateway／Codex subscription／任何未明選：ordinary function tools；canonical host `tool_search` fallback 不變 |
| OpenAI programmatic tool calling | 官方 hosted `{"type":"programmatic_tool_calling"}`，functions／deferred tools 可帶 `allowed_callers:["programmatic"]` 給 provider runtime 編排 | **未實作**。Neo OpenAI adapter 不送 hosted programmatic tool／allowed_callers | Ordinary functions + canonical host PTC 分開；host QuickJS run_code 不是 OpenAI hosted JS runtime |
| Anthropic Messages tool search | Official versioned server tools `tool_search_tool_regex_20251119`、`tool_search_tool_bm25_20251119`；all defs sent，deferred defs `defer_loading:true`；`tool_reference` 內容 blocks；provider compatibility limited newer Claude models | **未實作**。model-anthropic adapter request translation 只送 client function `{name,description,input_schema}`，不發 server tool／defer_loading／tool_reference | Canonical host fallback；provider-native code path 永不冒充 Anthropic tool search |
| Anthropic Programmatic Tool Calling | Official provider tool `{"type":"code_execution_20260120","name":"code_execution"}`（docs 亦提 `code_execution_20260521`）＋tool `allowed_callers`；provider-hosted code execution calls client tools through caller/result protocol | **未實作**。Neo Messages adapter 未送 code_execution／allowed_callers，亦未 render/provider-execute its Python runtime | Canonical host PTC opt-in QuickJS（能力隔離、inner tools host-brokered）；架構相似但**不是** Anthropic Programmatic Tool Calling 等價 |

## 可證實的 Neo 範圍（code／tests）

- OpenAI G2：`model-openai-responses/src/request/body.ts` 只在 host capability explicit hosted 時 emit hosted `tool_search` + `defer_loading`；`validate.ts`／stream fold 只授權 hosted items；`model-wire/native-tool-search.ts` bounded validation；`provider-config` strict nativeToolSearch normalizer；`local-session` durable providerContinuation replay route/model-bound；recording fetch／SSE production-path tests 覆蓋 request body、durable reopen、fallback、tamper fail closed。
- OpenAI fallback：沒有設定或 disabled 時功能 default-off；canonical host `tool_search` 仍然提供，唔依賴 provider native tool。
- Anthropic：`packages/model-anthropic/src/request/body.ts` 只用 `request.tools.map(...)` 建 ordinary wire tools；沒有 server tool injection。Canonical host fallback 與 OpenAI native 無關，所有 providers 共用 host metadata discovery。
- PTC：`docs/ptc-host-brokered.md`、`local-session/src/ptc-runs.mjs`、live QuickJS SDK tests。Host-side programmatic calling 係獨立 Neo 能力，不列作 OpenAI／Anthropic 原生 wire 已實現。

## 為何唔在 GA 這輪硬加 Anthropic／client wire

- Provider-native server tools 係 versioned／model-route eligibility，唔可以用 generic function tool 改名模擬；需要新 flags、stream control blocks、continuation/history 投影、caller outputs、provider sandbox receipts。未有可驗 live Anthropic account（用戶只授權現有 DeepSeek；OpenAI live 因代理暫時不做）。只用 synthetic fixture 而稱 live production 相容會誤導。
- OpenAI client-executed search 的手動 host round-trip、host-held schema 邊界及 durable replay 已以 controlled tests 接上；仍未有 live account 驗證。programmatic calling 要 provider hosted JS runtime 的 caller lifecycle，維持非目標。
- 因此 GA3 用「清楚限制＋canonical fallback」路線：支援矩陣外面嘅 requests 不會被廣告或誤報成功；provider response 未經授權 native item 不會變成 host tools。

## Live untested（誠實）

- OpenAI live account：**未測**，因需網絡代理，用戶明確暫時不做。G2 證據限 production recording fetch/SSE adapter＋durable fake/host tests，不是 live OpenAI account acceptance。
- Anthropic live：未測，未實作 native wire。普通 Messages function calling 仍按既有 adapter 測試／provider 設定；本文件不新增 live claim。
- 官方 docs 在 2026-12-18 經 web search snippets取證；部分 direct fetch 被 403／redirect，implementation 前應由 account-enabled environment重新核對 exact beta headers、model list、stream item schema。未在 code 自創/發送未驗 names。

## Sources

- Anthropic Tool search tool — https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
- Anthropic Programmatic tool calling — https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling
- Anthropic Tool reference — https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-reference
- OpenAI tools tool search guide — https://developers.openai.com/api/docs/guides/tools-tool-search
- OpenAI programmatic tool calling guide — https://developers.openai.com/api/docs/guides/tools-programmatic-tool-calling
- MCP Client Best Practices — https://modelcontextprotocol.io/docs/2026-07-28/develop/clients/client-best-practices
- Neo standards matrix — [tool-discovery-invocation-standards.md](tool-discovery-invocation-standards.md)

## GA3 verdict

GA advertises verified, default-off OpenAI Responses hosted and client-executed tool search on eligible explicit routes (both controlled-test verified, no live OpenAI claim) plus canonical host discovery/PTC for all providers. OpenAI hosted programmatic calling、Anthropic native tool search／PTC remain explicit non-goals for this GA slice.
