# @ih-neo/model-openai-responses

Neo 自有的 OpenAI Responses 協議 adapter。它在 `@ih-neo/model-wire` 的公開契約上移植舊 `@i-harness/llm-openai` 17 個 src 來源檔（18 檔含 manifest）的請求、Codex 帳戶綁定訂閱、原生 reasoning 續寫、串流、驗證與 prepared evidence 行為，要求主機注入 fetch，永不回退 process-global fetch。

**交付狀態（2026-12-17，P5 Responses production 接線完成）：** 此套件可獨立建置、測試、打包與從公開入口消費；套件數 **81**、workspace manifests **83**、`check:boundaries` packages **83**、violations **0**、legacy runtime debt **0**。**已接入 `local-session` production**：[`model.mjs`](../local-session/src/model.mjs) 的 direct `responses` 路由（`IH_NEO_PROTOCOL=responses`）以 host `systemFetch` 建構本套件；[`legacy-model-bridge.mjs`](../local-session/src/legacy-model-bridge.mjs) 的 profile builder 把 `openai-responses` 映射為 Neo config（`apiKey`／`baseUrl`／`model`／`providerId`／`executionIdentity`／`options`／`inputModalities`／`codexSubscription`／`resolveCodexAuth`／`promptCache`／`headers`／host-injected `fetch`），runtime 建立的 Codex `resolveCodexAuth` callback 在每個物理請求與重複 prepared stream 即時解析 token／authEpoch／account，waiting／retry wrapper 留在 adapter 外，`validateBeforeSnapshot` 與 `executionIdentity` getter 保留，Responses adapter 沒有 `dispose`。舊 `llm-openai` 已退出 `runtimeEntries`／`protocolAdapters` 並列入 `retiredEntryIds`，`runtime.load('llm-openai')` 以 `RUNTIME_ENTRY_UNQUALIFIED` 拒絕；registry `entries` 為空、`debtCeiling` 0。舊 gateway 目錄與 baseline 仍保留舊原始碼作歷史對照（未刪除；依 baseline 重算歷史閉包仍列 6 個 legacy 元件），但無 production caller，剩餘舊 gateway 檔案／fixture 僅待 dormant P6 清理。`model-wire` 亦修正注入 HTTP abort 邊界：平台 `DOMException` AbortError identity 保留供 core 取消辨識，自訂 reason 仍遮罩為固定安全錯誤。

## 安裝、建置與入口

```powershell
pnpm --filter @ih-neo/model-openai-responses build
pnpm --filter @ih-neo/model-openai-responses test
```

工作區從 `src/index.ts` 載入（Node 24 型別剝除模式可直接執行）；發佈入口為 `dist/index.js` 與 `dist/index.d.ts`，慣例為 `private: true`、`0.1.0-dev.0`、ESM、`engines.node >= 24`。

唯一執行時依賴：`@ih-neo/model-wire: workspace:*`（共用型別、prepared evidence、projection、route/message helper、注入 fetch 的 HTTP／SSE、安全錯誤分類與 waiting／retry wrapper）；Node builtins 用於 `node:crypto`、`node:util`。沒有舊 `@i-harness/*` 依賴。

```ts
import { createOpenAIClient, translateReasoning, parseSSE } from '@ih-neo/model-openai-responses'
import type { OpenAIConfig } from '@ih-neo/model-openai-responses'

const api = createOpenAIClient({
  apiKey: 'sk-...',
  model: 'gpt-5.2',
  fetch: hostOwnedFetch, // mandatory; SystemFetchFunction fits directly
})

const subscription = createOpenAIClient({
  apiKey: '',
  codexSubscription: true,
  model: 'gpt-5.1-codex',
  baseUrl: 'https://chatgpt.com/backend-api/codex',
  resolveCodexAuth: (signal) => codexAccount.authorize(accountId, signal),
  fetch: hostOwnedFetch, // receives final headers only
})
```

## 公開契約

- `createOpenAIClient(config: OpenAIConfig): ModelClient`：`config.fetch` 必填；缺少、`null` 或非函式時建構即拋 `TypeError`。不解析 `globalThis.fetch` 或 legacy `systemFetch`。`ModelClient` 可賦值至 `@ih-neo/model-runtime` 的 `ModelClient`／`BuildModelClient` 與 `ih-text-model`；接受 loose `RuntimeModelRequest`（缺省 messages/tools/systemPrompt、未知 `requestScope` 等）。
- `OpenAIConfig`：沿用舊公開形狀 `apiKey`、`baseUrl`、`model`、`providerId`、`options`、`promptCache`、`inputModalities`、`headers`、`executionIdentity`、`codexSubscription`、`resolveCodexAuth`；新增 `fetch?: ModelFetch` 以維持舊 caller 結構相容並在缺席時 fail-closed。
- `translateReasoning(model, effort)`：`undefined` 回 `undefined`；`off` → `{ reasoning: { effort: 'none' } }`；其餘 → `{ reasoning: { effort, summary: 'auto' } }`。
- `parseSSE(text)`：正規化 CRLF／CR、多行 `data`、comments、`[DONE]`；非 JSON、非物件或陣列 payload 拋 `SSEParseError("malformed SSE chunk")`，不回述原始 payload。
- `client.executionIdentity`：設定時以可列舉、唯讀、不可重設 descriptor 暴露。`client.validateBeforeSnapshot`（不可列舉唯讀）在 wrapper 快照前以 raw descriptors 檢查 native continuation ingress，不呼叫 getter。沒有 `dispose`（adapter 不擁有外部 transport／憑證檔案）。

## 協議行為

- **端點與路由**：`responsesEndpoint(baseUrl, subscription)`：官方 OpenAI `https://api.openai.com/v1/responses`；官方 DeepSeek `https://api.deepseek.com/v1/responses`；官方 xAI global／US `https://api.x.ai/v1/responses`／`https://us.api.x.ai/v1/responses`；自訂 gateway `<base>/responses`（`/v1` 結尾）或 `<base>/v1/responses`；Codex 訂閱固定 `https://chatgpt.com/backend-api/codex/responses`。`redirect: "error"` 用於 Codex、xAI、DeepSeek 及含 native reasoning item 的重放；官方 OpenAI 普通請求保留 Fetch 預設 redirect 行為，`response.redirected` 時以 final `response.url` 計算 replay endpoint fingerprint。
- **Headers**：configured headers 以小寫合併在 adapter-owned headers 下；大小寫不敏感碰撞由 adapter 勝出（`Authorization`、`Content-Type` 等）。Codex headers：`Authorization: Bearer <resolved accessToken>`、`ChatGPT-Account-Id`、`originator: i-harness`、`User-Agent: I-harness`、`Accept: text/event-stream`、`Content-Type: application/json`、`thread-id`、可選 `session-id`／`x-codex-turn-state`。API-key 路徑使用 `apiKey`；Codex 路徑即使 `apiKey` 非空也只使用 resolver token。
- **Request body**：API-key 路線保留 `options` 先後覆蓋順序、request-level reasoning／`maxOutputTokens` 優先；`gpt-6.2-astra`／`gpt-6.2-sol` 的 first-party developer instructions 拆分（`baseInstructions` 前綴）並在 cache off／native body options 下停用；reasoning 翻譯與 DeepSeek 刪 `summary`；xAI 自動 `store:false`、`include:["reasoning.encrypted_content"]`；prompt cache automatic key、cache off 移除 `prompt_cache_key`／`prompt_cache_retention`／`prompt_cache_options` 與內容區塊 `prompt_cache_breakpoint`（不碰 opaque tool arguments／tool text／native reasoning）。Codex body 以 allowlist 過濾欄位，強制 `store:false`、`stream:true`、`tool_choice ?? "auto"`、`parallel_tool_calls ?? true`、`include` 去重併入 `reasoning.encrypted_content`、工具包成 `{type:"namespace", name:"ih", ...}`；request 的 `max_output_tokens` 不送。
- **Messages／tools／images**：user/tool content 映射 `input_text`／`input_image`；tool result 為全文字時保留字串串接，圖文混排保留有序 `function_call_output.output` 陣列；assistant `toolCalls` → `function_call`（Codex `namespace:"ih"`）；native `providerContinuation` 依 `outputOrder` 交錯重建 reasoning／tool／text，並以 model／providerId／endpoint fingerprint／xAI origin／DeepSeek fingerprint 驗證 provenance；stale 或缺 provenance 回退 legacy 文字順序且不重播 reasoning。DeepSeek 舊 `openai-compatible.reasoningContent` 僅在相符 provider/model 轉成 plain reasoning item。text-only 能力於 mapping 前以共用 `projectImagesForProvider` 投影圖片為有界文字（`[image omitted: ...]`）；vision 以 `@ih-neo/image-validation` 驗證後才送 bytes。
- **Prepared evidence**：`createPreparedHttpPayload` 建立誠實的 `http-json-body` measurement／payload identity；validator 對最終實際 body 與 bytes 執行（`responses-v1`／`subscription-v1`），另計 projected input／output cap；不偽造 legacy owned terminal、owner-confirmation 或 passive observation branding。`withOutputCap` 從原始 body snapshot 衍生，重新驗證／計量；Codex 保持 body 不變、回報 cap 不受支援；官方 OpenAI minimum cap 16，其他路線 1。
- **Validation**：content／message／tool envelope、order 與 tool call/output 配對（orphan、重複、取消的 async 等）、known native parts、`item_reference` 與 hosted items 的 coverage gap、input model binding、output range、parameter type／conflict／unsupported、subscription allowlist／store／stream／include；native replay 檢查 reasoning summary/content/encrypted shapes、Codex namespace、plain DeepSeek reasoning 例外，fail-closed。final validation 只在 local 執行，回傳固定 rejection reason 與 sanitized report，不回述原始值。`observeTextOutput` 標記 structured-output／forced-tool blocked，未知選項為 unknown。
- **Stream**：SSE JSON events 經 model-wire `decodeModelSse`（reader 擁有、UTF-8／跨 chunk／CRLF／多行 data、錯誤正規化）折疊成 `reasoning`／`text/chunk`／`tool_call`／`usage`／`end`／`error`。支援 output text delta／done／content part／final snapshot suffix 補齊、reasoning summary 與 reasoning_text、encrypted reasoning 的 first-valid 捕獲、並行 function calls 的身分合併／arguments delta／done／final snapshot recovery、assistant phase、refusal part／reason、`max_output_tokens` truncation、incomplete、completed、`[DONE]`（public 容忍、Codex 仍需 `response.completed`）、`response.failed`／bare `error`；`usage` 對 `input_tokens_details.cached_tokens`、`cache_write_tokens` 及 TTL split 一致性驗證，invalid 保留 `measurementValidity:"invalid"`，不把缺席當零。`providerContinuation` 只含實際捕獲的 reasoning items／outputOrder／DeepSeek fingerprint／endpoint fingerprint。
- **Codex 訂閱**：`codexSubscription:true` 僅允許官方 Codex backend（`undefined` 或 `https://chatgpt.com/backend-api/codex`，可有單一結尾斜線）；其他 URL（含 query／額外路徑／http／相似主機）建構即拒絕；任何可設定 headers 建構即拒絕，後續 config 突變也在 prepare 前拒絕。`resolveCodexAuth(signal?)` 於**每個** physical request 的 `prepare`（含 retry／第二個 `prepared.stream()`／continuation）立即呼叫，不在 `client.prepare` 提前取 token；缺 resolver 或 `accessToken`／`accountId` 不是 header-safe 可見 ASCII（禁止 CR/LF/tab/NUL／控制字元／非 ASCII／邊緣空白；允許 interior SP）時回固定 `AUTH`，在 fetch 前拒絕。resolver 提供 `authEpoch` 且 config 有 `executionIdentity` 時，confirmation identity 以 config identity 為底覆寫 `authEpoch`，否則省略 identity（不猜測）。adapter 不讀寫憑證檔，不保留 token 在 client state／measurement／validation／events／errors；注入 fetch 只收到最終 URL 與 headers／init。
- **Per-client affinity**：只有 Codex subscription client 持有 bounded `WeakMap<scope, state>`（不存 request／events／usage／disk）。`thread-id` 為 sessionId（合法可列印識別直接使用，否則 `ih_` + SHA-256 前 48 hex）；root `session-id` 與 generated `prompt_cache_key` 為 `hash(sessionId)`，subagent 的 `session-id` 為 threadId；`cache off` 移除 `session-id` 與 generated key（仍保留 `thread-id`）；response 的 `x-codex-turn-state` 只接受第一次有效值（≤4096、可列印 ASCII、非空白邊緣），無效值忽略；新 turn scope 重置；不同 account 的 `owner` 切換會使舊帳號 in-flight capture 失效且不重用 token；同一 scope 同帳號並行請求由第一個有效 response 捕獲；sessionId／turnId 必須是 own enumerable data 的非空、無空白／控制字元字串，`isSubagent` 只能 absent 或 own data boolean；任何 accessor／inherited／non-enumerable／malformed scope fail-closed 為無 affinity（不呼叫 getter、不序列化 scope，fetch headers／body 完全無 affinity 欄位）。
- **錯誤與取消**：HTTP error 經 `describeHttpError`（bounded body、allowlisted provider code／request id、retry-after）；transport rejection 經 `describeTransportError`（固定訊息只含 host，不洩 URL credentials／headers／body／cause）；共享 classifier 對 rejected Error 的 throwing getters 與 hostile Proxy（getPrototypeOf／get／getOwnPropertyDescriptor／ownKeys trap）逐次安全讀取，hostile 值一律回固定安全 `TRANSPORT`／`Model transport failed.`，不逃逸 canary。SSE malformed 為固定 `SSEParseError`；reader 錯誤經 `normalizeStreamError`；provider `response.failed`／`error` 經 `describeChatStreamError` 的分類與固定訊息（不回述 provider payload）；resolver reject（含撤銷、巢狀 cause／headers／token）一律固定 `AUTH`；caller abort 一律固定 `AbortError`／`code:"ABORTED"`，不保留 caller `AbortSignal.reason`。model-wire 保證 pending reader 在 abort 時被取消、early exit 取消自有 reader 並釋放 lock；HTTP error body reader 亦在 abort 時取消。

## 與舊 `llm-openai` 的差異與刻意省略

- **Host-injected fetch 必要**：舊 `createOpenAIClient` 對 API-key 使用 global fetch、Codex 使用 legacy `systemFetch` proxy 路徑；Neo 版兩者都只走 `config.fetch`，由 host 決定 proxy／transport 與關閉，adapter 不解析 global fetch。
- **Provider SSE 錯誤安全強化**：舊 fold 把 `response.failed`／bare `error` 的 provider code／message 原文直接放進 Error；Neo 版以共用 classifier 轉為固定 canonical code/message 與 allowlisted facts（如 `server_error` → `SERVER` / `Model service failed.`）。其餘 24 組 legacy oracle 向量（wire、headers、serialized body、events、validation、textOutput、measurement、payload hashes、continuation、cap）與 legacy gateway 完全一致；provider error 兩組的其餘部分一致，raw provider 文字差異為刻意 redaction。
- **未移植 legacy owned-terminal／passive-observation branding**：沿用 Neo `model-wire` 公開 `createPreparedHttpPayload`，不造假 owned／passive evidence；注入 fetch 路徑 generation capability 不支援（沿用其他 Neo HTTP adapter 的 model-wire 邊界）。
- **取消與錯誤遮罩**：沿用 model-wire abort-aware SSE reader 與安全錯誤分類；raw request 的 native continuation 資料圖以 raw descriptors 先 fail-closed 檢查（accessor／inherited／non-enumerable／symbol／sparse／custom prototype 一律固定 `INVALID_ARGUMENT`／`native-replay`），但**沒有**新增 producer witness（舊 Responses 不使用）。
- **無新 auth／provider 廣度**：維持既有 API-key Responses 與 account-bound Codex 單一訂閱路徑；不新增 Google／Grok 易封號方法或帳號流程；不改 OAuth issuer／client／scope，不碰憑證檔。host 後續以既有 Neo Codex 帳戶服務的 authorize／token 接上 `resolveCodexAuth`。

## 驗證

- [`test/request.test.mjs`](test/request.test.mjs)：26 組凍結 legacy gateway oracle 向量（official／DeepSeek／xAI／custom／subscription；text／tools parallel／multi-turn encrypted reasoning replay／vision／text-only／tool images／cache evidence／capped；HTTP auth／rate-limit、provider stream errors 安全差異、malformed SSE、malformed tool args、truncated、refused、incomplete、missing terminal、Done marker、usage invalid），以及 routing／headers collision／developer split／cap precedence／cache off／subscription body 測試。
- [`test/validation.test.mjs`](test/validation.test.mjs)：binding／output range／tool order／media／tool envelope／native plain reasoning 與 schema 驗證、coverage gap、textOutput observation、canary 不回述。
- [`test/client.test.mjs`](test/client.test.mjs)：注入 fetch 必要與 global fetch 不觸碰、snapshot／callback order／confirmation identity、Codex endpoint／headers 限制、resolver 每 physical request 呼叫（含 prepared 重用與 retry 旋轉 authEpoch）、缺／invalid resolver 與 reject 遞迴 redaction、token 不入 state／evidence／errors、13 步凍結 affinity sequence（key、turn token、subagent、account isolation、cache-off、unscoped）、並行 first-valid token／account capture、malformed／accessor scope、HTTP／transport／SSE／reader／provider error redaction、pre-abort／parked fetch／parked resolver／parked SSE reader abort 與早退 cancel、continuation provenance／stale order／malformed native reasoning／raw descriptor ingress fail-closed（含 waiting／retry 轉送）、retry 每 attempt auth 與 identity。
- [`test/entrypoints.test.mjs`](test/entrypoints.test.mjs)、[`test/compat.test.mjs`](test/compat.test.mjs)：raw Node 24 與 dist 入口、宣告、依賴清單、dist 無舊 `@i-harness/` 或 global fetch；嚴格型別 fixture 驗證 raw／guarded／retrying client、`BuildModelClient` 可賦值 `model-wire`／`model-runtime`／`ih-text-model`、loose runtime request 形狀。
- [`test/legacy-vectors.json`](test/legacy-vectors.json)、[`test/affinity-vectors.json`](test/affinity-vectors.json)：由 scratch built legacy gateway 捕獲的凍結向量；測試不 import baseline／runtime。全部使用合成 token／圖片／SSE，注入 fake fetch，無真實網路／帳號。
- [`local-session/test/neo-responses-wiring.test.mjs`](../local-session/test/neo-responses-wiring.test.mjs)：空 `runtimeEntries`／`protocolAdapters` 與 `runtime.load('llm-openai')` 拒絕（含舊 gateway fixture）、direct API-key loopback streaming（reasoning／tools／text／usage／headers／body／cache）、direct DeepSeek／xAI 官方路由與 cache 政策、production profile API-key mapped settings／retry／abort／redaction、injected profile Codex 每物理請求與重複 prepared stream 的 resolver token／authEpoch／account／turn-state／account 隔離／無 token 洩漏，以及 real runtime profile subscription 經真實 codex callback 輪替 live token；fresh-like 空 gateway 執行不依賴舊 `@i-harness/*`。
- 獨立 consumer 與公開型別示例：[`audit/standalone-consumer.mjs`](../../audit/standalone-consumer.mjs)、[`audit/probe-independent-packages.mjs`](../../audit/probe-independent-packages.mjs)。
