# 工具探索與程式化呼叫：公開命名與協議對照

> 查證日期：2026-12-18。這是 host 設計對照，不是把某一家供應商的 wire 名稱當成跨供應商規範。

## 結論

1. 工具探索有公開模式名稱，但沒有一個跨供應商的單一萬用 `tool_search` 協議。MCP 協議固定的是 `tools/list` 與 `tools/call`；漸進式發現是 host 指引。
2. Anthropic、OpenAI 的原生 tool search 是供應商 wire contract；Neo adapter 未真正發出該結構前，不可只改名稱宣稱 native 相容。
3. Host fallback 的模型 meta-tool 建議以 `tool_search` 為主，提供 optional profile alias `search_tools`；schema 檢視用 `get_tool_details`。這兩個是 MCP 官方指南的慣例或 OpenAI／Anthropic 公開詞彙，不宣稱強制規範。
4. 原生多工具呼叫已是各家 tool-calling 協議的一部分；不需要發明 `batch_tools`。Neo 接受 batch，但目前 core 逐個執行。真正並行需要 concurrency-safe metadata 與 scheduler，不可只設 provider `parallel_tool_calls`。
5. Anthropic 官方稱 **Programmatic Tool Calling**；MCP 官方指引稱 **Programmatic Tool Calling / Code Mode**；DSH 稱 PTC，模型入口是 `run_code`。Neo 現有 `code_mode` 是封閉、順序、唯讀 JSON dataflow，不是這個模式，不應以同名冒充。

## 公開名稱矩陣

| 層次 | 公開名稱 | 類型 | 對 Neo 的意義 |
| --- | --- | --- | --- |
| MCP 協議 | `tools/list`、`tools/call` | 規範 primitive | Transport／server discovery 與呼叫介面，不是模型 tool-search function |
| MCP 官方指引 | Progressive Tool Discovery；例子 `search_tools`、`get_tool_details` | 非規範、官方建議 | Host fallback 可用名稱；分開 metadata 搜尋與完整 schema inspect |
| Anthropic wire | `tool_search_tool_regex_20251119`、`tool_search_tool_bm25_20251119`；`defer_loading: true`；`tool_reference` | 供應商版本化 server tool | 只能在真正支援對應 protocol 的 adapter 使用 |
| OpenAI Responses | `type: "tool_search"`；function／namespace `defer_loading: true`；`tool_search_call`、`tool_search_output.tools` | 供應商 tool type／stream items | Hosted 或 client-executed 兩模式要分清 |
| Codex | `tool_search` 與 dynamic tool `deferLoading` | 官方產品實作命名 | 可作 host fallback 主名稱的業界辨識依據 |
| OpenAI／Anthropic batch | `parallel_tool_calls`／`disable_parallel_tool_use` | Provider 請求欄位 | 控制模型生成多 calls；不保證 host 有並行 body 執行 |
| Anthropic PTC | Programmatic Tool Calling；`code_execution_20260120+`；`allowed_callers` | 供應商程式化呼叫協議 | Native adapter 需驗證版本、caller allowlist 及 sandbox receipts |
| MCP 官方指引 | Programmatic Tool Calling / Code Mode | 架構模式 | Host 生成 typed SDK，sandbox 經 broker 發正常授權的 tools/call |
| DSH | PTC；模型入口 `run_code`；程式呼叫 SDK `tools.*`；`maxParallelSubCalls` | DSH runtime 命名 | 可沿用 `run_code`；並行需 exclusive barriers、ordered commit、per-run cap |
| Neo 現況（D2a） | `tool_search`、`get_tool_details`；optional profile `search_tools`；legacy 輸入 `find_tools`；`deferred`；`code_mode` JSON steps | Host fallback、已接線 | 新會話預設廣告 `tool_search`；`search_tools` 由主機注入 profile；`find_tools` 僅歷史輸入／重播。順序唯讀 plan 仍不冒充完整 Code Mode |

## D2 命名及相容方向

- Canonical host fallback：`tool_search`（metadata 搜尋、只回名稱／描述或評分理由）。輸入可接受精確名稱及關鍵詞；未命中要如實回空，不載入或執行任何 deferred handler。
- Optional profile aliases：`search_tools`（MCP 官方例子）接受同一參數契約；舊 `find_tools` 只作 legacy input alias，不再與新名稱同時廣告，避免模型見到重複能力。
- `get_tool_details`：取得一個目前受權工具的完整 schema 及 deferred 狀態，不代表呼叫或預先核准。Never allow arbitrary registry dump. Discovery 是 filtered read-only catalog。
- Metadata 推薦 `defer_loading` 表達何時注入模型 context；內部 queue 解讀為 activation，不由模型自行授予工具。已選新工具最早已於下一 model request 使用，不假稱同一 response 可使用。
- 原有 saved tool calls／歷史顯示不能因改名缺失；維持舊 wire alias 讀取，明確測試 history replay。
- Provider native tool search 是獨立 adapter 工作；未符合 wire 時 fallback 名稱不能冒充 native。

## D3 安全並行方向

- 保留並驗證 native batch 的 call IDs、provider 次序、逐結果配對、最後結果才 commit batch policy。
- 只有明確 proven concurrency-safe 的工具 body 才可 overlap；effect 為 read 單獨不足。未知／分類失敗／寫入／confirmEachCall 都是 exclusive barrier。
- 數量有上限；開始前依賴、授權與配額檢查；排程提交與結果仍按模型次序。
- Abort 後不可再開始新 calls；已開始 body 必須有取消／完成／unknown receipts；不可把取消未執行結果偽造成功。
- 需用 barrier-controlled fake tools 同時證明 overlap、exclusive 不 overlap、order、cancel、approval、repeat policy 與 crash/history replay。

### D3a 已實作範圍（opt-in）

- 預設行為不變：`SessionOptions.maxParallelToolCalls` 省略或為 `1` 時走原本完全序列的 dispatch 路徑。只有 host 明確設為大於 `1` 的整數，core 才對單一 native batch 啟用 bounded rolling pool；非法值以 `INVALID_TOOL_PARALLELISM` 拒絕。
- `SessionTool.concurrencySafe` 是 host 註冊時的明確信任聲明：只接受 literal `true` 或 `(args, context) => boolean` classifier 回傳嚴格 `=== true`。缺省、`false`、非 boolean truthy、accessor 或 classifier throw 一律 exclusive。classifier 收到 arguments 的 frozen 淺拷貝；排程在 queued call 真正 launch 前、已進入 core serial action 時再次呼叫 classifier，若不再為 true 就退回 exclusive barrier，不執行 body。
- 即使 classifier 回傳 true，仍必須同時滿足：`effect === 'read'`、非 `confirmEachCall`、無 `requiredApprovalPolicy`、非 `deferred`、當下 policy 不需逐次核准（`scoped`，或 `ask-changes` 的唯讀非確認工具）、approval policy revision 自 turn start 未變。寫入／執行／未分類／deferred dynamic／confirmEachCall／approval-required 工具即使標記 true 也是 exclusive。
- 排程以模型次序逐一處理准入／核准：需核准或核准政策已變更的 call 不會 lookahead；只有當下已隱式核准的 safe read 可在前面結果尚未 commit 時先核准並跑 body。核准回執、tool request、tool result 仍全部經 core serial queue 按模型次序 commit；後完成結果先留在記憶體，直到前面結果 commit，batch observer 亦只在該次序看到結果。
- Bounded pool：最多 `maxParallelToolCalls` 個 safe body 同時執行；有 safe body 完成即釋放 slot 讓下一個 call 開始。Exclusive call 等所有 running body 結束且前面結果 commit 後獨自執行；下一 call 等 exclusive body 完成並 commit 後才可准入。安全測試以 barrier 控制見證 slot release／exclusive drain。
- 取消／中止：`cancel`、`close` 或 controller abort 後不再 launch 新 call；已開始 body 透過既有 `context.signal` 收到 abort。runner 會等待 started bodies 結束，按模型次序提交實際結果、`TOOL_CANCELLED`（已派發但未回結果）或 `TOOL_CANCELLED_BEFORE_DISPATCH`（未派發），最後才交回 turn/stopped（close 時保留最後 tool/result）。豁免這兩個 truthful cancellation code 的 tool/result 在 history 驗證不需核准回執；預設序列路徑不變。Fatal tool failure 先 abort siblings、drain 後依既有 `turn/failed` 結束；outcomeUnknown 沿用既有 hold／fault（不額外重寫成成功），runner 在回傳前 drain started siblings。
- 執行期間切換 approval policy：核心在 serial queue 外等待 running parallel bodies drain 並提交舊 policy 下的結果，之後才 commit `turn/approval-policy` 並恢復後續 queued calls；避免 in-flight 隱式核准 read 的 receipt 在 policy 變更後變成無效歷史。
- 排程不持有 core serial queue 等待 body；因此 cancel、steer、setApproval、journal commit 可持續進入。Steer 仍在整個 committed batch 後才 `steer/applied`，下一模型請求看到原次序結果再看到 steering；batch policy stop 亦在最後結果 commit 後生效且不再呼叫模型。
- Host opt-in 接線：`localWorkspace(directory, { maxParallelToolCalls: N })` 已驗證並傳入 `openTextSession`；預設 `1`。真實 local-session fake model 路徑（model 在單一 native reply 回傳兩個 `fixture_read` calls）以 barrier 證明 N=2 時兩個 body 同時在跑、預設 N=1 時序列。
- 目前只標記 `local-session` 的 `get_tool_details` 為 `concurrencySafe: true`（純 metadata/schema 查詢、未變更 selection）。`tool_search` 會修改本回合 selection 狀態，保持序列；file readers、workspace tools、MCP 工具、其他 builtin 及 dynamic deferred 工具全部未標記，仍是最保守的 exclusive。
- 已加測試：core `tool-parallel.test.mjs`（safe overlap、cap、slot release、exclusive drain/next wait、reverse completion 但 ordered commit/model result、serial default、缺省／false／非 true／throw classifier、deferred、unclassified、classifier re-read fallback、confirmEachCall、ask-all approval、steer、policy switch drain、cancel actual/TOOL_CANCELLED/skipped receipts、cancel pending approval、policy stop、fatal failure drain、unknown hold、replay）；local-session `tool-parallel.test.mjs`（opt-in 與預設的真實 request 路徑）及 discovery metadata 斷言。
- D3a 尚未做／已知限制：Desktop、CLI 或設定頁尚未把 `maxParallelToolCalls` 暴露成使用者設定，需 host 明確呼叫 `localWorkspace` 選項；其他工具尚未逐一證明並標記，因此一般會話啟用後只有 `get_tool_details` 可重疊，其他 calls 仍形成 exclusive barriers。Fatal failure 與 outcomeUnknown 保留既有 `turn/failed`／hold 語義，未派發的尾隨 calls 不另行補結果（與既有序列失敗一致）；只有取消／中止路徑保證每個 submitted call 都有 truthful receipt。此工作沒有改動 provider wire protocol，也沒有把 `code_mode` 變成 D4 runtime。

## D4 真正 PTC／Code Mode 邊界

- 不是把 JSON plan 改成 eval。需要隔離 worker 與 typed SDK；sandbox 不可直接 network 或取得 credentials，只能透過 host broker。
- 每次 brokered call 仍經正常授權；核准 script 不是 blanket approve 所有 nested calls。Categorical grant 可以減少提示，但 broker 仍逐個核對。
- 限制時間、memory、輸出／結果大小、子呼叫數、並行數；錯誤轉為可 catch 的 typed throw，最後必須回報已發生的 partial side effects。
- Bounded rolling pool；只有 proven safe bodies 可重疊，writes／敏感核准 exclusive，ordered commit，head-of-line model result。
- 需要真實模型請求工具清單、fake adapter 併發證明、structured/image results、cancel、limits、replay 和信任邊界測試。

## 官方來源

- MCP Client Best Practices（Progressive Tool Discovery、Programmatic Tool Calling / Code Mode）：https://modelcontextprotocol.io/docs/2026-07-28/develop/clients/client-best-practices.md
- MCP Server Tools（tools/list、tools/call）：https://modelcontextprotocol.io/specification/2026-07-28/server/tools
- Anthropic Tool search tool：https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
- Anthropic Programmatic tool calling：https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling
- Anthropic Tool reference（版本化工具名稱）：https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-reference.md
- OpenAI Tool search：https://developers.openai.com/api/docs/guides/tools-tool-search
- OpenAI Agents SDK hosted tool search：https://openai.github.io/openai-agents-python/tools/
- AWS Bedrock Claude 文件（Anthropic tool search 的託管命名對照）：https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-anthropic-claude-messages-tool-use.html
- DSH 0.3.0-rc.3 installed bundled PTC docs／source：`dsh-tool-registry-ptc` README 與 scheduler；`dsh-tools` batch policy。屬本地安裝參考，不是網路公開標準。

## 已知限制

D2a 已實作 host fallback 命名與 schema 檢視，範圍如下：

- `@ih-neo/tool-discovery` 的 `toolDiscoveryNames(profile)` 回傳單一 search 名稱、`details: 'get_tool_details'` 與 input-only aliases。`canonical` 廣告 `tool_search`；`mcp` profile 廣告 `search_tools`；兩者永不一起廣告。`get_tool_details` 只對目前 allowlist 的 deferred catalog 回傳凍結、去除 handler／私有欄位並拒絕非 JSON 值的公開定義與 schema；未知與未授權名稱同為 `undefined`，也不排入 activation。
- `local-session` 的 `sessionToolCatalog` 使用同一 contract 建立 `tool_search`（或 profile alias）與 always-nondeferred、唯讀的 `get_tool_details`。搜尋只讀授權 metadata；精確 `names`、關鍵詞 `query`、`offset` 與空白查詢語義沿用 catalog。搜尋到的工具只在下一模型請求加入 handler；`get_tool_details` 只回 schema，不核准、不選取、不執行。候選 lazy tools 仍為 deferred。
- 新一般前景會話的模型請求廣告 `tool_search` 與 `get_tool_details`，不再廣告 `find_tools`。`localWorkspace(..., { toolDiscoveryProfile: 'canonical' | 'mcp' })` 由主機在開啟工作區時注入；預設 canonical，不讀可變 process environment。Preset 仍只提供明選唯讀工具，不加入 discovery 控制。
- `find_tools` 是隱藏 input alias：新模型若沿用舊名，core 把它解析至目前 profile 的 search handler，但不增加模型可見 definition。新一般會話由模型使用 canonical 名並原樣記錄；既有 journal 的 `find_tools` 呼叫與結果不搬家、不改寫，重播照原樣顯示。舊紀錄不因升級丟失。
- `get_tool_details` 範圍是當前 authorized deferred catalog；初始 baseline tools 已完整在模型請求中，不重複納入 deferred catalog。未授權／未掛載工具即使猜到精確名稱也與不存在相同。
- 已驗證實際 provider 請求的工具清單（desktop `read-plan` local chat fixture）包含 canonical 控制且不含 legacy／alias 重複名稱；local-session core frame 測試驗證搜尋後下一請求才出現所選工具、同 response 提前呼叫為 `TOOL_UNAVAILABLE`、schema inspect 不執行 handler、舊 `find_tools` 輸入可解析。

上述是預設的 host fallback。`code_mode` 仍是封閉順序唯讀 plan，不是 D4 的 sandbox typed SDK／broker PTC。D4 尚待獨立工作。

## G2 已實作切片：只有 OpenAI Responses hosted native tool search

- **範圍**：只支援 direct official OpenAI Responses API-key 路線（`isOfficialOpenAIResponses`），provider-hosted、server-executed：request 送 `{type:"tool_search"}` 加 ordinary top-level function definitions；被明選的 authorized deferred candidates 帶 `defer_loading:true`，不強制 `tool_choice`。不送 provider server tool 作為 ordinary function，也不允許 raw `config.options.tools` 覆寫此契約。
- **兩個明選、預設全關**：adapter profile `nativeToolSearch:{mode:"hosted",models:[...]}` 宣告已驗證模型；request `nativeToolSearch:{mode:"hosted",candidates:[...]}` 宣告完整 authorized candidate 子集（所有 schema 已在 request.tools 中）。Host 另以 `SessionOptions.nativeToolSearch:{mode:"hosted"}`（`localWorkspace` 選項）讓 core 從 authorized deferred catalog 加入 handlers 並產生 request capability。缺少任何一個、subscription／Codex、xai、DeepSeek、custom base URL、或未列於 models 的模型都維持原本 bytes；adapter 不枚舉 registry、不由工具名稱推斷。
- **選用與授權**：只有當下 authorized 的 deferred subset 會成為 candidates；opt-in 時 core 才提早掛載同一批 normal handlers，因此 provider 選中並回傳 ordinary `function_call` 時仍走正常 prepare／授權／核准／取消／用量路徑。未登錄／未授權工具維持正常 `TOOL_UNAVAILABLE` 拒絕；`tool_search_output` 只保留為 opaque provider data，不安裝 handler、不授權、也不變成 normalized `tool_call`。沒有 opt-in 時，host fallback 同一個 response 內提早呼叫 deferred 工具仍不可用。
- **串流與 native replay**：fold 只把 ordinary `function_call` 轉成既有 normalized `tool_call`；驗證 hosted `tool_search_call`／`tool_search_output` 必須 `execution:"server"`、`call_id:null`、completed status、相鄰 call→output 配對、output tools 只引用 authorized candidates，且前後事件／final snapshot 不可改寫內容。合法 hosted items 以 plain data 存入 `providerContinuation.nativeItems`，以 `ProviderBlockOrderEntry {kind:"native"}` 保留與文字／ordinary calls 的原始相對位置；hosted-search-followed-only-by-text 也保留，`ih-text-model` 在沒有 pending host calls 時同樣保留 live native handle。同一 route／model／provider／native-enabled／endpoint fingerprint 重播時缺項、次序或 shape 不符即 explicit `native-replay` fail-closed；跨 route 或 non-native offering 只重播 portable ordinary calls／results／text，絕不攜帶 opaque hosted items。
- **G2b durable cross-user-turn（明選 native turn）**：`ih-text-model` 只把帶 `kind:"openai-responses"` + `nativeToolSearch.mode:"hosted"` 的 validated provider continuation 以 clone 回傳到 `ModelReply.providerContinuation`（tools 或 end）；其他 protocol continuation 不持久化。Core journal fact `tool/request` 與 `turn/end` 可選保存這個 opaque plain data（`providerContinuation`），舊 journal 無此欄位完全相容；`TextHistory` 重建 assistant message metadata，不改可見文字。新 fact 的 metadata 經 `copyFact` bounded plain-data 驗證（只接受 plain object/array、finite number、可列舉 own data、無 cycle/accessor，depth ≤ 64、nodes ≤ 50,000、total chars ≤ 16 MiB）並凍結；`sameFact` 以深層內容比較，journal record digest 校驗改寫。`ih-text-model.wireMessage` 把 assistant metadata 原樣帶到 adapter；下一 user turn 在相同 official OpenAI Responses route／model／providerId／native profile＋request opt-in／endpoint fingerprint 下由 `mapMessages` 重建 hosted items 原相對位置，再跟 portable ordinary calls／results／text。`local-session` real commit-log 測試覆蓋 hosted-only final text 與 hosted-before-ordinary-call 經 host result／第二模型回覆、turn 完成、下一 user input、關閉重開後實際 HTTP request；跨 route／native disabled 僅 portable fallback；journal file digest 改寫被打開時拒絕。Fork 的 `publicMessage` 只投影 portable assistant content/toolCalls（不複製 continuation）；steering 仍清空 native exchange；compaction 的 `omitToolBatch` 投影亦丟棄關聯 native metadata；dialogue-only 歷史只保留最終 assistant metadata，被移除的 ordinary tool batch 不會攜帶其 hosted items。Token／cache evidence 仍以實際 wire body 計量，metadata 不會出現在可見文字、assistant chunks 或工具結果。
- **G2c production provider-config wiring（明選、雙閘門）**：operator 在 settings `llm.providers.<id>` 加入 `nativeToolSearch: { mode: "hosted", models: ["<verified model id>", ...] }`（同時 `protocol: "openai-responses"`、direct official `https://api.openai.com` 或省略官方預設 baseURL、API-key 非 Codex 訂閱；模型須列入 `models`）。`provider-config` 只保留符合形狀且 models 非空唯一的 hosted 值，`setLlm`／`mutateLlm` 以既有 schema 原子驗證；`model-runtime` 只把此設定放入 `ProviderProfile`／binding 的明選 capability，並僅在 protocol、非訂閱、models 清單、官方 endpoint 全部符合時宣告 `nativeToolSearch: {mode:"hosted"}`（同時寫入 route identity fingerprint；未設定者 fingerprint 不變）。`legacy-model-bridge` 把它接到 `OpenAIConfig.nativeToolSearch`。Host 必須另外明選 core capability：Desktop `createDesktopHost({..., nativeToolSearch: {mode:"hosted"}})`、程式化 `localWorkspace(dir, { nativeToolSearch: {mode:"hosted"} })` 或 core `SessionOptions.nativeToolSearch`；core 只在「host 明選」且「已解析模型 binding/client 宣告 capability」兩者同時成立時才掛載 `nativeCandidates` 並送出 request capability／`tool_search` + `defer_loading`。任一缺席、未列模型、失效/未知設定、custom URL、xAI、DeepSeek 或訂閱都維持舊 ordinary tools bytes，不推斷模型名稱或顯示名稱。此能力穿過 `ih-text-model`、`meteredModel`、model-presentation、guides 與 goal wrapper，仍由實際 OpenAI Responses adapter 以官方 endpoint／native profile／模型再驗一次。沒有新增 UI toggle、CLI flag 或獨立設定頁；operator 以 settings 檔＋ host 明選 API 啟用。真實設定檔→`createModelRuntime`→production `createLegacyModelClientBuilder`→`ihTextModel`→core→recording fetch 的整合測試驗證官方 `/v1/responses` body 的 hosted `{type:"tool_search"}`、authorized candidate `defer_loading:true` 與下一 user turn durable hosted replay；其他路徑維持 fallback。尚未以真實 OpenAI 帳號呼叫網路 API。
- **Anthropic R3（明選、雙閘門、controlled-test）**：settings `nativeToolSearch:{mode:"anthropic-server-regex"|"anthropic-server-bm25",models:[...]}` 只對 official direct `https://api.anthropic.com`、API-key route、明列 model 宣告 capability；host/core 另明選相同 mode 才掛 authorized `nativeCandidates` 並送 request `{mode,candidates}`。Adapter 自己送 versioned server tool（`tool_search_tool_regex_20251119`／`tool_search_tool_bm25_20251119`）、全部 ordinary definitions，只把 candidates 標 `defer_loading:true`，不 defer search tool，不送 model-supplied `allowed_callers`／`code_execution`。Fold 把 `server_tool_use`＋`tool_search_tool_result` pairs 保留為 opaque `providerContinuation.nativeItems`，references 只可指名 authorized candidates；只輸出原本 ordinary `tool_use` 為 host `tool_call`，不本地執行 provider search、不偽造 `tool_search_output`。同一 route/model/providerId/mode 下以 fingerprint＋canonical item hash 驗證 exact replay；tamper／malformed fail-closed `native-replay`；跨 route／disabled strip opaque items 並 fallback canonical host search。消息 validator 亦檢查 native mode 下嵌套 client `tool_result.content.tool_reference` 的形狀及授權，但中立 host tool encoder 不會自行產生這種 client block；provider error-result stream 尚未支援。證據限 fake SSE／recording fetch、durable 下一 user turn，**未做 live Anthropic**。
- **Anthropic R3b（明選、雙閘門、controlled-test）**：`nativeProgrammatic:{mode:"anthropic-hosted-code-execution",models:[...]}` 只在 official direct `https://api.anthropic.com` API-key route＋明列 model 生效；adapter 自己送 `code_execution_20260120` server tool，host 分類 authorized candidates 的 `allowed_callers`（both `["direct","code_execution_20260120"]`／programmatic-only `["code_execution_20260120"]`／非 candidate 省略或 explicit direct），與 native server tool search 衝突 fail closed，拒絕 raw options.container／不支援的 tool_choice。Fold 嚴格接納 provider `server_tool_use` code execution、`container`、`tool_use.caller`（direct 或 code_execution_20260120＋tool_id 對應 active code run）、`code_execution_tool_result`（result／encrypted result／error）並保留 raw items／callers／container／order；不本地執行 provider Python、不偽造 container 或 output。paused continuation 於同一 route/model/providerId replay 時帶回 container、相同 tools、原始順序與 caller；缺 container／tamper／malformed fail closed；跨 route／disabled strip opaque items＋caller 保留 portable calls/results。Host program-origin function call 仍以自己 call_id 走 ordinary authorization；`allowed_callers` 只係 presentation guidance，唔當 hard enforcement／approval UI。見 [slice note](ga3-anthropic-hosted-programmatic-slice.md)。**未做 live Anthropic；非完整 host container lifecycle/orchestration**（無 expiry／timeout 管理或 provider output 錯誤轉發，request 固定 20260120），亦無新 mode 的 dedicated local-session/provider-config E2E。
- **未實作**：Anthropic client `tool_reference` host-originated emission／error-result stream、namespace 內的 defer_loading 與其他供應商 native protocol 仍未實作；`docs/packages.md` 的 canonical host fallback 仍是預設。Desktop／CLI 沒有 native opt-in 設定頁或 CLI flag；direct `IH_NEO_*` 環境路線不讀 settings provider profile，故仍需經 named provider profile 的 explicit config 路徑。
