# @ih-neo/model-openai-compatible

Neo 自有的 OpenAI-compatible Chat Completions 協議 adapter。它把舊 `@i-harness/llm-openai-compatible` 的 15 個來源檔行為移植到共用 Neo 契約 [`@ih-neo/model-wire`](../model-wire/README.md) 上：Chat body／messages／tools／images／reasoning、DeepSeek 與 XAI 官方路由、串流折疊、usage、validation、measurement 與 prepared evidence。不新增 provider 或 auth 廣度，也不選 profile、讀 settings／金鑰或管理帳號。

**交付狀態（2026-12-17，P5 第一 production 接線）：** 本套件已可獨立建置、測試、打包及從公開入口使用，執行時唯一依賴 Neo `@ih-neo/model-wire`（transitive 使用 Neo `image-validation`）；沒有任何 `@i-harness/*` 依賴。**已接入** `local-session`：`model-runtime-host.mjs` 把 host 共用的 Neo `@ih-neo/http-transport` `systemFetch` 注入 `legacy-model-bridge.mjs` 的 profile builder，`model.mjs` 的 direct Chat 路由也直接注入 `systemFetch`（測試可注入 host fetch）；adapter 本身仍要求顯式 `fetch`，永不回退 global fetch。`llm-openai-compatible` 已列入 legacy `retiredEntryIds` 並自 `runtimeEntries`／`protocolAdapters` 移除，legacy debt 由 5 降至 4；其後 P5 Messages production 接線把 `@ih-neo/model-anthropic` 接入 Messages 並將 debt 再降至 3，P5 Gemini production 接線再把 `@ih-neo/model-gemini` 接入 Gemini 並降至 2，P5 Bedrock production 接線再把 `@ih-neo/model-bedrock` 接入 Bedrock 並降至 **1**，P5 Responses production 接線以 Neo `@ih-neo/model-openai-responses` 接入 profile／direct Responses 並退役 `llm-openai` 後降至 **0**（`runtimeEntries`／`protocolAdapters` 為空；舊 gateway 檔案僅 archived／dormant P6 清理）；`ih-text-model` 經 local-session 模型組裝取得 prepared client。本套件不持有或關閉 transport，也不自行建立 system fetch。

## 安裝、建置與入口

```powershell
pnpm --filter @ih-neo/model-openai-compatible build
pnpm --filter @ih-neo/model-openai-compatible test
```

`prepack` 執行 `tsc -p tsconfig.build.json`。工作區 `exports` 指向 `src/index.ts`（Node 24 可直接載入）；發佈入口為 `dist/index.js`、`dist/index.d.ts`。版本慣例為 `private: true`、`0.1.0-dev.0`、ESM、`engines.node >= 24`。

## 公開 API

```ts
import {
  createOpenAICompatibleClient,
  translateReasoning,
  parseSSE,
  type OpenAICompatibleConfig,
} from '@ih-neo/model-openai-compatible'
```

- `createOpenAICompatibleClient(config): ModelClient`：回傳形狀為 `{ executionIdentity?, prepare(request), stream(request) }` 的 Neo `ModelClient`。若 `config.executionIdentity` 存在，回傳 client 的 `executionIdentity` 是可讀屬性；`prepare` 期間的 confirmation capability 會帶上同一 identity。`stream(request)` 由 `preparedModelClient` 產生：直接 `prepare` 的本地 validation 錯誤會以 error 事件回報，`client.prepare` 本身則 reject 同一個錯誤。client 的請求參數接受 `model-wire` 的 `ModelRequestInput`（強型別 `LLMRequest` 或 runtime 的寬鬆 `ModelRequest`），進入 adapter 時以 `normalizeModelRequest` 正規化；明確錯誤型別的 messages／tools／systemPrompt 仍 fail-closed。
- `OpenAICompatibleConfig` 保留舊欄位：`apiKey`、`fetch?`、`baseUrl?`、`model`、`providerId?`、`options?`、`promptCache?`、`inputModalities?`、`maxTokensField?`、`usageInStream?`、`headers?`、`executionIdentity?`。`fetch` 在型別上保持可選以相容舊 caller config 形狀，但 **construction 時缺少函式會立即 `TypeError`**；本套件永不 fallback 到 `globalThis.fetch`。
- `translateReasoning(model, effort)`：`undefined` 不送欄位；`off` → `{ reasoning_effort: "none" }`；其他 effort（含未知值）原樣 pass-through，交給 provider fail-loud。
- `parseSSE(text)`：公開保留的舊版解析 helper，回傳 `Record<string, unknown>[]`、`[DONE]` sentinel `{ type: "[DONE]" }`；具名 `event: error` 可解析 envelope 或 flat diagnostic；JSON 無效／非 object 拋出 `SSEParseError("malformed SSE chunk")`（不帶 payload）。`actual adapter` 使用 model-wire 的 `decodeModelSse` 串接它。

直接依賴：`@ih-neo/model-wire`。`fetch` 函式形狀相容 `@ih-neo/http-transport` 的 `SystemFetchFunction`（第三個 `beforeTransport` 參數可省略），adapter 只以 `(url, init)` 呼叫。host 可傳任意 trusted function，但必須自行處理 proxy／TLS／owned close；adapter 不關閉它。

```ts
import { createOpenAICompatibleClient } from '@ih-neo/model-openai-compatible'

const client = createOpenAICompatibleClient({
  apiKey: 'sk-synthetic',
  baseUrl: 'https://gateway.example.test/v1',
  model: 'model-a',
  providerId: 'route',
  inputModalities: ['text', 'image'],
  maxTokensField: 'max_completion_tokens',
  usageInStream: true,
  promptCache: { mode: 'automatic' },
  headers: { 'x-gateway-feature': 'one' },
  fetch: hostFetch, // 必須注入
})
const prepared = await client.prepare({
  messages: [{ role: 'user', content: 'Hello' }],
  tools: [],
  systemPrompt: 'You are concise.',
  maxOutputTokens: 256,
  signal: controller.signal,
})
const events = []
for await (const event of prepared.stream()) events.push(event)
```

## 請求 wire 行為

- **Endpoint**：官方 XAI 使用 `https://api.x.ai` 或 `https://us.api.x.ai` 加 `/v1/chat/completions`；官方 DeepSeek（`https://api.deepseek.com` 或 `/v1`、`/`）正規化到 `https://api.deepseek.com/v1/chat/completions`；其餘使用 `baseUrl ?? "https://api.openai.com"` 加 `/v1/chat/completions`（與舊 adapter 相同，`baseUrl` 已含 `/v1` 時仍直接接上，不另行去重）。官方 XAI／DeepSeek 的 fetch init 帶 `redirect: "error"`。
- **Headers**：`Content-Type: application/json`、`Authorization: Bearer <apiKey>` 為 adapter 自有欄位；`config.headers` 的 key 轉小寫後合併在下面，與自有欄位大小寫不敏感碰撞者丟棄（避免覆寫或重複 auth）。
- **Body**：依序為 `model`、messages（非空白 `systemPrompt` 作為首個 system message，再接投影後 messages）、`tools`（`function` wrapper）、`stream: true`、預設 `stream_options: { include_usage: true }`、`options` 原樣覆寫（更具體設定優先）、`translateReasoning` 結果、request 的 `maxOutputTokens` 以 `maxTokensField`（預設 `max_tokens`）寫入。`usageInStream: false` 完全不送 `stream_options`。request-level `reasoningEffort` 優先於 `options.reasoning_effort`；官方 XAI 已知型號由 `resolveXaiEffort` 映射 `max` 至其上限並拒絕不在清單的 effort。
- **Prompt cache**：只有 `resolvePromptCacheMode(config.promptCache, request.promptCache) === "off"` 會從最終 body 刪除 `prompt_cache_key`、`prompt_cache_retention`、`prompt_cache_options`；automatic 模式不為 Chat gateway 生成 key。手動 options 在非 off 時保留，request off 可覆寫 config automatic。
- **Messages**：tool 錯誤結果加上 `"Tool returned an error.\n"` 前綴；assistant tool calls 序列化為 `tool_calls`，arguments 為 JSON 字串；assistant 的 `providerContinuation` 僅在 `canReplayContinuation` 的 model／provider 核對通過時回放 `reasoning_content`（`openai-compatible` kind 直接 replay；`openai-responses` kind 僅限官方 DeepSeek、plain `reasoning_text`、fingerprint／endpoint 都核對通過的已驗證 replay）。空 `toolCalls: []` 不產生 `tool_calls`。
- **Tool images**：tool 結果內的 image parts 會轉成放在同一 tool batch 末尾的 user companion message（label `Images from tool call "<id>":`）；文字部分留在 tool message 的 content array，若無文字則用 `"See attached tool images."`。即使原來源分組不完整也會保留圖片，由 final validator 回報 `tool-group` 錯誤，不悄悄修補來源。
- **Image projection**：`inputModalities` 沒有 `"image"` 時，`projectImagesForProvider` 把 image part 換成含 base64 前 8 字元的 deterministic placeholder，並遮蔽 tool-role 字串中的 canonical `dataBase64`；有 `"image"` 時以 Neo `@ih-neo/image-validation` 驗證。無效圖片（`InvalidImageError`）換成包含原因、SHA-256 前 16 字元與原附件提示的文字，原始 session 資料不變；基礎設施錯誤／abort 照常拋出。

## Prepared measurement 與 validation

adapter 透過 `createPreparedHttpPayload` 固定每次 prepared request：

- **真實 body/bytes**：先序列化 body 一次；`measurement.packet.bodyBytes` 與 `measurement.payloadIdentity.id = encodedProjectionDigest('http-json-body', serializedBody)` 都由實際送出的字串計算。`measurement.projectionId = measurement.input.inputFingerprint`，v2 投影下等於 `semanticIdentity.semanticId`。
- **投影**：`ProjectionCounter("projected-pricing-v2", "one-unit-per-assistant")`（若 `options.messages` 存在或 options 有 `toJSON` 則不假設 assistant ordinal）依實際 wire body 分類 system／toolSchemas／visibleText／toolArguments／toolResults／replayedReasoning／images／otherInput／framing；`model`／`messages`／`tools` 被 options 覆寫時列在 `overriddenInputFields`；external image URL 或 assistant audio 等未完整計價輸入把 coverage 設為 `incomplete` 並列對應 uncertainties。
- **上限**：`output` 回報 `capSupport: "supported"`、`effectiveCap`（body 上實際上限欄位）、`configuredCap`（request 或 route options）、`minimumCap: 1` 與 `source`（request／route／provider-default）。`withOutputCap(cap)` 重新套用 `maxTokensField` 並重新驗證／計量；`cap: undefined` 會移除 request cap 並回到 `config.options[field]`（若有）。
- **Validation**：`chatValidator(config)` 只宣稱它真的有檢查的事：route／contract 為 `openai-compatible` / `chat-v1`、`coverage: "final-protocol"`；正常請求是 `partial`（`gaps` 至少含 `limit-unverified`，因為 adapter 不猜測後端／模型能力上限）；有 `reasoning_content` replay 時另加 `native: "unverified"`、`native-origin-unknown`；tool group 開合、重複／缺失 tool id、未知 tool calls、參數型別衝突、`max_tokens` / `max_completion_tokens` 範圍、tool_choice／response_format／stream_options／prompt_cache_options 等皆轉成帶 rule／site 的 issue。未檢查的 extension 只記 `extension-unchecked` gap；schema 本身不被推斷。本地拒絕在 prepare 以 `INVALID_ARGUMENT` + `modelFailure.reason`（`output-limit`、`message-order`、`binding`、`schema` 等）與 `validation` 拋出，不送出 fetch。
- **Text output**：`observeTextOutput` 回報 `allowed/ordinary-text`、`blocked/structured-output`、`blocked/forced-tool` 或 `unknown/unsupported-output-options`；只觀察最終 generation controls，不把 schema／cache data 當成文字輸出。

### 執行時控制與 callback

`prepare` 快照 config 與 request，保留 `AbortSignal`、回呼與 opaque refs；原始 request/config 在 prepare 後被呼叫端修改不影響已備妥 body。`stream(control)` 以 `preparedControls` 合成 request 與 control 的 callback（WeakMap flatten／dedup）：

1. `confirmExecution(confirmation)` 在 fetch 前收到 `{ version: 1, sendId, semanticId, payloadId, payloadKind: "http-json-body", identity? }`。
2. `validateBeforeTransport()` 在確認後、送交 transport 前同步呼叫；拋錯會阻止 fetch，錯誤保持 control error，不會被誤分類成 transport failure 或重試。
3. `onTransportIssue()` 在驗證通過、實際 invoke transport 前以隔離方式通知；觀察者拋錯不阻止送出。
4. 成功取得 response 後呼叫 `onStreamActivity("response-start")`，工具參數增量呼叫 `onStreamActivity("tool-arguments")`。
5. caller abort（prepare 前或 fetch 中）以固定安全 `AbortError`（`code: "ABORTED"`，不攜帶 caller reason／raw cause）向外傳，不包成 error 事件；transport reject 才轉成安全 error 事件。

缺少 `config.fetch`、或任何 generation control（本套件不支援 managed generation admission；owned／lookalike 都會被 `GENERATION_UNSUPPORTED` 拒絕）都不會呼叫網路。

## SSE 折疊與錯誤

- **Text／reasoning**：`delta.reasoning_content` 先以 `reasoning` 事件推送並累積到 `end.providerContinuation`（`kind: "openai-compatible"`，附 model／providerId）；`delta.content` 推為 `text/chunk`。文件化的 trailing usage-only chunk（`choices: []`）與任何帶可辨識 usage 的 frame 都會產生 `usage`；`prompt_cache_hit_tokens` 優先於 `prompt_tokens_details.cached_tokens`，原始數字照抄、不捏造 0；`inputTokenSemantics: "includes-cache"` 只在安全非負整數時標記，否則 `measurementValidity: "invalid"`。
- **Tool calls**：依 index 累積 id／name／arguments 片段，完整測試 `primaryFinish` 後一次排序驗證再發布 `tool_call`；缺少／空白 name、重複或衝突 id、非 function type、非正整數 index、args 非字串或 JSON 無效等以固定 `MALFORMED_RESPONSE` error 事件結束，不發布部分 call。這些固定 protocol error 由 adapter 以 `markSafeModelError` 標記，stream 邊界會保留其固定訊息。`stop` 與 `tool_calls` 可作為有效 tool finish；`finish_reason` 已出現後再來 tool call 或衝突 finish reason 會判為 malformed。
- **終端**：`finish_reason: "length"` → `end.truncated: true`；`"content_filter"` 或字串型 `delta.refusal` → `end.refused: true`（refusal 文字不併入 assistant text；`null` 不觸發）；`"insufficient_system_resource"` → 先 usage（若有）再固定 error code `insufficient_system_resource`，不發布同 frame 的 choices；HTTP/SSE 明確 error frame 不處理 choices，usage 先送出，再以 `describeChatStreamError` 安全分類（固定解釋，不附 raw provider message 或 cause）。收到 `[DONE]` 或 error/terminal 後停止折疊，SSE reader 早退、終端或 signal abort 會取消並釋放；即使 body reader 正在 pending，waiting guard 的 signal abort 也會觸發取消。
- **串流早關**：未見 finish reason 或 `[DONE]` 即 EOF → `{ type: "error", code: "TRANSPORT", message: "Chat stream closed before a finish reason or [DONE]" }`（model-wire `streamEndedBeforeTerminal`）。
- **SSE 格式錯誤**：`parseSSE` 拋 `SSEParseError`，`decodeModelSse` 以 `normalizeStreamError` 轉成固定 `SSEParseError("malformed SSE chunk")` error 事件（不把 payload 文字、SyntaxError message 或 cause 放進公開 Error）；caller abort 則重拋固定安全 `AbortError`。
- **HTTP／transport**：非 2xx 或無 body 以 model-wire `describeHttpError` 轉成安全 error 事件（固定訊息、`code`、`httpStatus`、allowlisted `modelFailure`、capacity／`retryAfterAt`；4xx 的已知 terminal 狀態會先呼叫 `onTerminalResponse`）；若 error body 的讀取本身失敗（broken body／reader reject），仍依 status／headers 安全分類，不把 read failure 的 message 或 cause 外洩。fetch 拒絕以 `describeTransportError` 分類，輸出固定訊息（含 fetch proxy／CA 提示、安全 canonical code／facts、safe status／retryAfter／capacity），**不**附帶原始 Error、message、stack 或 cause，也不輸出 headers／API key。`decodeModelSse` 的 response body pending read 失敗以 `normalizeStreamError` 變成固定 `TRANSPORT`（"Model transport failed."）或其他 canonical classification，原始 read error 不直接拋出；error body 原文與 provider 文字不進入 facts 或 Error message，request id 只接受驗證過的格式。

## 與 model-runtime／ih-text-model 的形狀相容

- 回傳 client 可直接嚴格賦值給 `@ih-neo/model-runtime` 的 `ModelClient`（以及由它回傳的 `BuildModelClient` 工廠），也可直接賦值給 `@ih-neo/ih-text-model` 的 `IhStreamClient`／`ihTextModel(client)`，不需要 cast 或 any。`model-wire` 的 `ModelClient` 接受 `ModelRequestInput = LLMRequest | RuntimeModelRequest`（runtime 寬鬆欄位可選、`requestScope` / `generation` unknown）；adapter 在 prepare 正規化為強型別 request，同時保留直接呼叫時的強型別檢查。`createWaitingGuard` / `createRetryingClient` 回傳的 wrapper 同樣可直接賦值；`prepare` 的 `measurement` / `validation` / `textOutput` / `retryPolicy` / `withOutputCap` / `stream(control?)` 與 runtime `PreparedModelRequest` / `ModelStreamEvent` 及 `ih-text-model` 所消費欄位相容。
- `ModelRequest` / `LLMStreamEvent` 型別由 `@ih-neo/model-wire` 擁有；adapter 不 import `@ih-neo/contracts`、`@ih-neo/ih-text-model` 或 `@ih-neo/model-runtime`，以便保持只依賴 `model-wire`。
- Host 接線已完成 profile 與 direct Chat 的 config／profile 對應（含 executionIdentity）及 `systemFetch` 注入；本套件仍不處理 generation admission，waiting／retry wrapper 留在 host bridge 外層，與 adapter 分開。

## 刻意改動／省略

- **強制注入 fetch**：舊 adapter 在 `fetch` 缺省時使用 process fetch（或舊 llm-seam 的 systemFetch）；Neo 版本改為 construction 時 fail-closed，永遠不解析 global fetch。這是產品邊界要求，不是 wire 行為差異。
- 不含舊 `@i-harness/llm-seam`／`token-meter`／`http-transport`／`image-validation`／`core-session`；shared 子集由 `@ih-neo/model-wire` 擁有，圖片驗證呼叫 Neo `@ih-neo/image-validation`。
- 不移植 passive observation、owned terminal、舊 generation admission、Session log 驗證與舊 provider runtime；`fetch` 已注入時 generation control 一律不支援。
- 不新增 provider／auth／模型探索；不把 Gemini 或 OpenAI Responses 的 provider 行為帶進此套件（Gemini 由獨立 `@ih-neo/model-gemini` 承接；Responses 由 `@ih-neo/model-openai-responses` 承接）。

## 驗證

- [`test/request.test.mjs`](test/request.test.mjs)：公開 helper、凍結 legacy oracle（body／headers／events／validation／measurement hash）、官方 DeepSeek／XAI route 與 headers、`maxTokensField`、`usageInStream`、options 覆寫、promptCache、reasoning 優先序、tool／image messages、DeepSeek Responses replay 指紋正反例、最後 validation 與 binding 錯誤。
- [`test/client.test.mjs`](test/client.test.mjs)：完整串流折疊、reasoning／text／tools／usage／end、truncated／refused／refusal／insufficient resources／error frame、malformed fold 分類、host-injected fetch（故意覆寫 global fetch 證明未用）、execution 順序與 confirmation、`validateBeforeTransport` 阻止 transport、`withOutputCap` 與 max field、HTTP 狀態與 retry-after／capacity 分類、canary 遞迴 redaction（fetch reject／cause、abort reason、body read error、SSE parse error、broken error body）、abort、SSE 錯誤與 reader 取消、waiting guard 逾時時取消 pending reader 的回歸測試。
- [`local-session/test/types/model-openai-compatible/compat.test.mjs`](../local-session/test/types/model-openai-compatible/compat.test.mjs)＋[`runtime-compat.mts`](../local-session/test/types/model-openai-compatible/runtime-compat.mts)：跨套件型別 fixture 由 consumer 端 `local-session` 擁有（adapter 不宣告 `ih-text-model`／`model-runtime` 相依）；以 strict TypeScript consumer fixture 正向驗證 raw adapter、waiting guard、retrying client、`BuildModelClient` 工廠與 `ihTextModel(client)` 對 `@ih-neo/model-runtime`／`@ih-neo/ih-text-model` 的賦值，並以 `@ts-expect-error` 確認強型別 `LLMRequest` 仍要求 messages／tools／systemPrompt 與正確 content 型別。
- [`test/entrypoints.test.mjs`](test/entrypoints.test.mjs)：原始 Node 24 載入、建置後 dist 與宣告、dist 無 `@i-harness/`、依賴僅 `@ih-neo/model-wire`。
- [`local-session` 接線測試](../local-session/test/neo-chat-wiring.test.mjs) 與 [`legacy-model-bridge.test.mjs`](../local-session/test/legacy-model-bridge.test.mjs)：以 loopback／注入 host fetch 驗證 profile 與 direct Chat 的串流 prepared events、promptCache scoped key、圖片、取消，以及 `runtime.load('llm-openai-compatible')` 遭拒。

全部使用合成 key、注入假 fetch 與記憶體 SSE，沒有真實網路、帳號或付費 API。
