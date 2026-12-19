# @ih-neo/model-anthropic

Neo 自有的 Anthropic Messages 協議 adapter。它把舊 `@i-harness/llm-anthropic` 的 19 個原始檔行為移植到共用 Neo 契約 [`@ih-neo/model-wire`](../model-wire/README.md) 上：Messages body／messages／tools／images、native thinking／工具續寫回放、prompt cache 標記與 cache evidence、capabilities／validation／prepared measurement、SSE 折疊與 usage、headers 與注入 fetch 的 HTTP 終端。不新增 provider 或 auth 廣度；API-key 認證方式不變，也不選 profile、讀 settings／金鑰或管理帳號。

**交付狀態（2026-12-17，P5 Messages production 接線）：** 本套件已可獨立建置、測試、打包及從公開入口使用，執行時唯一依賴 Neo `@ih-neo/model-wire`（transitive 使用 Neo `image-validation`）；沒有任何 `@i-harness/*` 依賴。**已接入 `local-session` production**：`model-runtime-host.mjs` 把 host 共用的 Neo `@ih-neo/http-transport` `systemFetch` 經 `legacy-model-bridge.mjs` 的 profile builder 注入 `createAnthropicClient`，`model.mjs` 的 direct `messages` 路由（`IH_NEO_PROTOCOL=messages`）也直接注入 `systemFetch`；`context-reference.mjs` 的 Messages 本機 encoder 同樣使用本套件並注入 `systemFetch`（只 prepare，不送出）。builder 只映射本套件 `AnthropicConfig` 接受的欄位（`executionIdentity`／`apiKey`／`baseUrl`／`model`／`providerId`／`options`／`inputModalities`／`promptCache`／`headers`／`fetch`），不傳 `maxTokensField`／`usageInStream`；waiting／retry wrapper 留在 adapter 外，`model-runtime` binding 與 bridge wrapper 在快照前轉送 `validateBeforeSnapshot`，invalid native producer witness 在 fetch 前 fail-closed。舊 `llm-anthropic` 已退出 `runtimeEntries`／`protocolAdapters` 並列入 `retiredEntryIds`（舊 gateway fixture 仍留有模組時 `runtime.load` 以 `RUNTIME_ENTRY_UNQUALIFIED` 拒絕），legacy debt 由 **4 降至 3**；其後 Gemini、Bedrock 與 Responses production 接線陸續退役 `llm-gemini`、`llm-bedrock`、`llm-openai`，目前 **0**（所有 legacy protocol adapters 已退役，`runtimeEntries`／`protocolAdapters` 為空；Responses 由 Neo `@ih-neo/model-openai-responses` 承接；舊 gateway 檔案僅 archived／dormant P6 清理）。本套件不持有或關閉 transport，也不自行建立 system fetch。

## 安裝、建置與入口

```powershell
pnpm --filter @ih-neo/model-anthropic build
pnpm --filter @ih-neo/model-anthropic test
```

`prepack` 執行 `tsc -p tsconfig.build.json`。工作區 `exports` 指向 `src/index.ts`（Node 24 可直接載入）；發佈入口為 `dist/index.js`、`dist/index.d.ts`。版本慣例為 `private: true`、`0.1.0-dev.0`、ESM、`engines.node >= 24`。

## 公開 API

```ts
import {
  createAnthropicClient,
  translateReasoning,
  parseSSE,
  type AnthropicConfig,
} from '@ih-neo/model-anthropic'
```

- `createAnthropicClient(config): ModelClient`：回傳形狀為 `{ executionIdentity?, validateBeforeSnapshot?, prepare(request), stream(request) }` 的 Neo `ModelClient`。`validateBeforeSnapshot` 是不可列舉、唯讀且不可重設的純 ingress hook（`model-wire` 契約），由 raw prepare 直接呼叫，也由 waiting guard／retrying wrapper／`prepareModelRequest` 在快照前轉送呼叫；它呼叫 model-wire 共用 raw-descriptor gate `assertNativeRequestIngress(originalRequest, 'anthropic-messages')`，在原始物件被 `snapshotModelData` 正規化前以 descriptor／prototype 查找檢查 request.messages、每則 message 的 role／content／providerContinuation、continuation 的 kind／producerWitness，絕不呼叫 getter。accessor、繼承而來的 carrier、non-enumerable metadata 或稀疏 messages 陣列在快照與 fetch 前以固定 `INVALID_ARGUMENT`／`native-replay` 拒絕；stateful getter 無法在檢查與快照之間切換值。若 `config.executionIdentity` 存在，回傳 client 的 `executionIdentity` 是可讀屬性；prepare 的 confirmation capability 會帶上同一 identity。`stream(request)` 由 `preparedModelClient` 產生：本地 prepared validation 錯誤以 error 事件回報，直接 `prepare` 則 reject 同一個錯誤。client 接受 `model-wire` 的 `ModelRequestInput`（強型別 `LLMRequest` 或 runtime 寬鬆 `ModelRequest`），進入 adapter 前以 `normalizeModelRequest` 正規化；明確錯誤型別的 messages／tools／systemPrompt 仍 fail-closed。
- `AnthropicConfig` 保留舊欄位：`apiKey`、`fetch?`、`baseUrl?`、`model`、`providerId?`、`options?`、`promptCache?`、`inputModalities?`、`headers?`、`executionIdentity?`。`fetch` 在型別上保持可選以相容舊 caller config 形狀，但 **construction 時缺少函式會立即 `TypeError`**；本套件永不 fallback 到 `globalThis.fetch`。
- `translateReasoning(model, effort)`：`undefined`／`off` 回 `undefined`（不送 thinking／output_config）；4.6+ 及 5+ 世代（含 `-4.6` 點號與 `-4-6-日期` 後綴）回 `{ thinking: { type: "adaptive" }, output_config: { effort } }`；較舊世代回 `{ thinking: { type: "enabled", budget_tokens } }`，`low/medium/high/xhigh/max` 分別為 `2048/8192/16384/32768/65536`。
- `parseSSE(text)`：公開保留的舊版解析 helper，回傳 `Record<string, unknown>[]`、`[DONE]` sentinel `{ type: "[DONE]" }`；支援 CRLF／多行 data／註解；JSON 無效時拋出 `SSEParseError("malformed SSE chunk")`（不帶 payload、cause 或原始文字）。actual adapter 以 model-wire `decodeModelSse` 串接它。

直接依賴：`@ih-neo/model-wire`。`fetch` 函式形狀相容 `@ih-neo/http-transport` 的 `SystemFetchFunction`（第三個 `beforeTransport` 參數可省略），adapter 只以 `(url, init)` 呼叫。host 可傳任意 trusted function，但必須自行處理 proxy／TLS／owned close；adapter 不關閉它。

```ts
import { createAnthropicClient } from '@ih-neo/model-anthropic'

const client = createAnthropicClient({
  apiKey: 'sk-ant-synthetic',
  model: 'claude-sonnet-4-6',
  providerId: 'route',
  inputModalities: ['text', 'image'],
  promptCache: { mode: 'automatic', retention: '1h' },
  headers: { 'anthropic-beta': 'interleaved-thinking-2025-05-14' },
  fetch: hostFetch, // 必須注入
})
const prepared = await client.prepare({
  systemPrompt: 'You are concise.',
  tools: [],
  messages: [{ role: 'user', content: 'Hello' }],
  reasoningEffort: 'high',
  maxOutputTokens: 2048,
  signal: controller.signal,
})
const events = []
for await (const event of prepared.stream()) events.push(event)
```

## 請求 wire 行為

- **Endpoint 與 headers**：URL 為 `${baseUrl ?? "https://api.anthropic.com"}/v1/messages`（保留舊版直接串接，不重寫已含路徑的 `baseUrl`）。adapter 自有 headers 為 `Content-Type: application/json`、`x-api-key: <apiKey>`、`anthropic-version: 2023-06-01`；`config.headers` 的 key 轉小寫後合併在下面，與自有欄位大小寫不敏感碰撞者丟棄（`anthropic-beta` 等其餘 headers 原樣以小寫傳出）。
- **Body**：先展開 `config.options`，再以不可被覆寫的 adapter 欄位依序寫入 `model`、`system`（request.systemPrompt）、`messages`（映射後）、`tools`（`name`／`description`／`input_schema`）、`stream: true`、思考設定（`translateReasoning(config.model, request.reasoningEffort)`）、`max_tokens`。options 可提供 `temperature`／`top_p`／`top_k`／`metadata`／`stop_sequences`／`service_tier`／`tool_choice`／`output_config`／`thinking`／`cache_control` 等；request 的 `reasoningEffort` 會覆寫 options 的 thinking（`off`／未設定時不插入覆寫欄位，沿用舊行為）。
- **max_tokens**：Messages 必須提供 `max_tokens`；順序為 request `maxOutputTokens` → `config.options.max_tokens` → `ANTHROPIC_MAX_TOKENS_FALLBACK`（128,000）。`measurement.output.source` 分別為 `request`／`route`／`adapter-default`。
- **Thinking 與 capabilities**：legacy enabled 模式若 `max_tokens <= 1024` 在 prepare 以 `INVALID_ARGUMENT`（`modelFailure.reason: "output-limit"`）拒絕；較大值會把 `budget_tokens` 夾到 `max_tokens - 1`。官方 `https://api.anthropic.com`（根路徑、無 query/hash）上的封閉 capability 表（2026-10-16 核對）決定 `enabled`／`adaptive`／`disabled`／`between_tools` 模式、manual interleaving、limited disabled 與 forced adaptive 限制；不推測其他 family／版本。`headers` 最後一個大小寫不敏感的 `anthropic-beta` 若含 `interleaved-thinking-2025-05-14` 即視為 interleaved beta。
- **Prompt cache**：`resolvePromptCacheMode(config.promptCache, request.promptCache)`：任一方 `off` 即 off，否則跟隨 config 的 `automatic`；`undefined` 不更動 body。`off` 會移除 body 頂層、system blocks、tools、messages blocks（含 tool_result 巢狀 blocks）的 `cache_control`。`automatic` 會以最多 4 個 slot 為最後一個 tool、最後一個合格 user block（tool_result／image／非空 text）、非空字串 system 加上 `{ type: "ephemeral", ...(retention ? { ttl: retention } : {}) }` 標記；既有頂層 `cache_control`（manual wire option）也佔一個 slot，且其 `ephemeral` TTL 優先於 `config.retention`。只訪問實際 cache-control 位置，tool schema 或 tool argument 名為 `cache_control` 的資料不被改寫。
- **Cache evidence 與 logical turn**：`CacheEvidence`（`adapter: "anthropic-messages"`、`revision: "anthropic-cache-v1"`、私有 edits）只由 cache insertion 產生。`describeCachedBody` 會以 `semanticProjectionDigest("unit", ...)` 核對每個 edit 後還原語意 body（移除產生的 marker／還原 system 字串包裝），量測、prefix fingerprint、native replay 與 projection identity 都使用還原後的語意內容；被 caller 改寫過而不再匹配的 edit 不會被強行移除。因此同一請求的 automatic 與 off 有相同 `projectionId`／input fingerprint，但 `payloadIdentity` 與 `cacheMetadataBytes` 不同。
- **Messages**：text／image content parts 轉為 Anthropic blocks；tool 訊息連續合併成同一 user message 的 `tool_result` blocks，tool error 帶 `is_error: true`；tool_result 內的 image part 轉為原生 base64 image block。assistant 有 `toolCalls` 或 `thinkingBlocks` 時以 content array 表示：工具呼叫為 `tool_use`、文字為 `text`、thinking／redacted_thinking 原樣回放。`providerContinuation.kind === "anthropic"` 只在 `canReplayContinuation` 的 model／providerId 核對通過、`prefixFingerprint` 與目前前綴相符、`toolBindings` 的 name／inputJson／id 與目前工具呼叫相符時保留 native thinking；新的 `contentOrder` 依 provider 區塊次序重建（含 `tool_use` 與文字交錯、重排工具呼叫），並在工具重排時把可辨識的 call id 綁回 contentOrder 條目（`bindVisibleToolIds`）。無效或過期的 `contentOrder` 會退回可見文字／工具順序或 canonical 順序；來源不符且 thinking 丟棄時仍可用 `replayVisibleToolOrder` 保留可見工具順序；`thinkingBlocks` 空白的內容不產生 text block。
- **Image projection**：`inputModalities` 沒有 `"image"` 時，`projectImagesForProvider` 把 image part 換成含 base64 前 8 字元的 deterministic placeholder，並遮蔽 tool-role 字串中的 canonical `dataBase64`；有 `"image"` 時以 Neo `@ih-neo/image-validation` 驗證，非 abort 的無效圖片（`InvalidImageError`）換成包含原因、SHA-256 前 16 字元與原附件提示的文字，原始 session 資料不變；非 abort 的基礎設施錯誤照常拋出。caller abort（包含 uncached decode 進行中或 validation 排隊期間）一律以固定安全 `AbortError`（`code: "ABORTED"`、message `"Model request aborted"`）拒絕，不保留 raw `AbortSignal.reason` 或 cause。

## Prepared measurement、validation 與 native witness

adapter 透過 model-wire `createPreparedHttpPayload` 固定每次 prepared request：

- **真實 body/bytes**：body 以 model-wire `stringifyJsonData` 序列化一次；`measurement.packet.bodyBytes` 與 `measurement.payloadIdentity.id = encodedProjectionDigest("http-json-body", serializedBody)` 都來自實際送出的字串。`measurement.projectionId = measurement.input.inputFingerprint`，v2 投影下等於 `semanticIdentity.semanticId`。
- **投影**：`ProjectionCounter("projected-pricing-v2", typeof config.options?.toJSON === "function" ? undefined : "one-unit-per-assistant")` 分析還原 cache edits 後的語意 body：system blocks、tool schemas、messages（assistant／user／全 tool_result 的 user 為 tool unit、其他 user）、visibleText、toolArguments、toolResults（含 tool_result 內 images）、replayedReasoning（thinking text）、opaqueContinuation（redacted thinking data 與 signatures）、images、framing、otherInput。`cacheMetadataBytes` 包含 insertion edits 的 marker bytes 與手動 cache metadata；`signatureBytes` 計入 signature；`inlineBinaryBytes` 計入 base64 image；images／signature／opaque 會加入相應 uncertainty（如 `image-token-cost`／`signature-token-cost`／`opaque-continuation-token-cost`）。
- **上限**：`output` 回報 `capSupport: "supported"`、`configuredCap`、`effectiveCap`、`minimumCap`、`reasoningBudget` 與 `source`。minimum 規則：無 reasoning budget 為 1；有 budget 且 request 是 managed effort（非 `undefined`／`off`）為 1025；普通手動 thinking（例如 options 提供 enabled budget）為 `budget + 1`；官方 manual-interleaving 模型帶 interleaved beta 時 ordinary manual 則為 1。`withOutputCap(cap)` 從原始 body 快照衍生新 body（`capBody` 套用 cap 並把 managed enabled budget 夾到 `cap - 1`），重新序列化、重新 validate／measurement；低於 minimum、非正整數或非安全整數的 cap 以 final validation error `INVALID_ARGUMENT`／`output-limit` 拒絕；`withOutputCap(undefined)` 回到 route options 或 adapter fallback。
- **Validation**：`anthropicValidator(config, sourceMessages, cacheEvidence)` 只宣稱它真的有檢查的語法：route／contract 為 `anthropic-messages`／`anthropic-v1`、`coverage: "final-protocol"`；`stream === true`、`max_tokens` 正整數、model binding、已知欄位封閉清單（未知欄位只記 `extension-unchecked` gap）、32 MB 上限未捏造（固定 `limit-unverified` gap）、model capability 不存在時記 `protocol-contract-unavailable` gap。Messages grammar 檢查 role／content 形狀、text／image media、tool_use 與 tool_result 配對與順序（tool group、重複／孤兒／缺失 id）、tool schema（name／description／input_schema／type／strict／cache_control）、thinking 區塊簽名／redacted data 與 assistant-only native replay、未知 server tool 區塊等。參數檢查涵蓋 metadata user_id 長度與未知欄位、system 形狀、temperature／top_p／top_k／stop_sequences／service_tier／output_config（effort 封閉集合，null 視為 tagged present）／tool_choice／thinking（mode 支援、預算下限 1024、adaptive／between_tools 不得帶 budget、enabled budget 必須小於 max_tokens 除非官方 manual interleaving + beta、limited disabled 的高 effort 限制、forced tool 與 thinking 模式衝突、進行中工具回合第一 block 必須是 thinking／redacted_thinking）。問題依 first-issue 原因轉為 `schema`／`message-order`／`native-replay`／`output-limit` 等 `modelFailure.reason` 與帶 rule／site 的 validation report。
- **Native producer witness**：prepare 入口（以及轉送 `validateBeforeSnapshot` 的 guarded／retrying／`prepareModelRequest` 路徑）在快照前以 model-wire 共用 `assertNativeRequestIngress(request, "anthropic-messages")` 執行 raw-descriptor 檢查：原始 request.messages、messages 陣列元素、每則 message 的 role／content／providerContinuation、continuation 的 kind／producerWitness 必須是 own、enumerable、data property（或不存在），任何 accessor／繼承 carrier／non-enumerable metadata 均在**不呼叫 getter**的情況下以固定 `INVALID_ARGUMENT`／`native-replay` final validation error 拒絕；這封閉「getter 第一次回安全值、快照第二次回惡意值」的 stateful bypass，也拒絕繼承或非列舉的 carrier。通過 raw gate 後才以安全資料視圖交給 `assertNativeProducerWitnesses(messages, "anthropic-messages")` 驗證 assistant `providerContinuation` 的 `producerWitness` 封閉形狀（禁止額外欄位、繼承／accessor、非列舉屬性、錯誤 digest、非 manual 的 budgetTokens、>512 bytes）；無效時同樣以固定 `INVALID_ARGUMENT`／`native-replay` 拒絕，不把 witness 原始內容放進錯誤，且原始 descriptor／prototype 不會被 wrapper 快照抹平。合法的純資料 witness 可通過 raw、guarded（waiting）與 retrying wrapper，confirmation／callbacks／stream 行為不變。`anthropicWitness(body, config)` 只摘要最終 wire 的 thinking 設定、effort 設定、interleaved beta 與 capability 推得的 interleaving；fold 僅在完整、未截斷／未拒絕、無 pending thinking／tool、工具綁定完整時把 witness 放進 continuation。`validateAnthropicNative` 比對來源 assistant 的 `thinkingBlocks` 是否被保留、replay 順序是否等於預期（`replayBlockOrder`），並只在進行中的工具回合比較 producer mode 與 effective beta；結果為 `preserved`／`unverified`／`incompatible`。非官方 gateway 或無 capability 時不做 family 推測。
- **Text output**：`observeTextOutput` 回報 `allowed/ordinary-text`、`blocked/structured-output`（`output_config.format.type === "json_schema"`）、`blocked/forced-tool`（`tool_choice.type` 為 `any`／`tool`）或 `unknown/unsupported-output-options`（未知欄位、非法 thinking／output_config／tool_choice 形狀）。

### 執行時控制與 callback

`prepare` 快照 request 與 config，保留 AbortSignal、回呼與 opaque refs；原始 request／config 在 prepare 後被呼叫端修改不影響已備妥 body。`stream(control)` 以 model-wire `preparedControls` 合成 request 與 control 的 callback（WeakMap flatten／dedup）：

1. `confirmExecution(confirmation)` 在 fetch 前收到 `{ version: 1, sendId, semanticId, payloadId, payloadKind: "http-json-body", identity? }`；identity 來自 `config.executionIdentity`。
2. `validateBeforeTransport()` 在確認後、送交 transport 前同步呼叫；拋錯會阻止 fetch，錯誤保持 control error，不會被誤分類成 transport failure 或重試。
3. `onTransportIssue()` 在驗證通過、實際 invoke transport 前以隔離方式通知；觀察者拋錯不阻止送出。
4. 成功取得 response 後呼叫 `onStreamActivity("response-start")`；工具參數增量（非空 `input_json_delta`）呼叫 `onStreamActivity("tool-arguments")`。
5. caller abort（prepare 前、fetch 中或串流 pending read）以固定安全 `AbortError`（`code: "ABORTED"`，不攜帶 caller reason／raw cause）向外傳，不包成 error 事件；transport reject 才轉成安全 error 事件。

缺少 `config.fetch`、或任何 generation control（本套件不支援 managed generation admission；owned／lookalike 都會被 `GENERATION_UNSUPPORTED` 拒絕）都不會呼叫網路。

## SSE 折疊、usage 與錯誤

- **Messages 事件**：`message_start` 的 usage（input 與兩種 cache counts）與 `message_delta` 的 stop_reason／usage 各轉成 `usage` 事件，由 consumer 合併。counters 只在非負安全整數時有效；快顯 `null` 的 input／cache 計數保持缺項（不捏造 0）；`output_tokens: null` 保留 invalid；`cache_creation` breakdown 非物件／陣列、部分 lifetime 而無 aggregate、subtotal 超過 aggregate 或完整 pair 不等於 aggregate 時標 `measurementValidity: "invalid"`，原始有限數字仍保留；完整 pair 且無 aggregate 時加總為 `cacheCreationTokens`；有效非負 inputTokens 標 `inputTokenSemantics: "excludes-cache"`。
- **Thinking**：`content_block_start` 的 thinking block 立即產生 `reasoning` 事件（含初始文字，即使為空字串，blockId 為 index 字串）；`thinking_delta` 產生 `reasoning`；`signature_delta` 累積 signature；`content_block_stop` 時只有具 signature 的 thinking 才進入 `thinkingBlocks`／contentOrder；`redacted_thinking` 在 start 且 data 為字串時進入 `thinkingBlocks`／contentOrder。
- **Text 與工具呼叫**：text start 非空文字與每個 `text_delta` 產生 `text/chunk`。tool_use 在 start 時記錄 id／name 與 inline input（非空 input 直接序列化），`input_json_delta` 累積 partial_json 並回報 tool-arguments 活動；`content_block_stop` 時解析 JSON（空 buffer 為 `{}`），成功才發布 `{ type: "tool_call", call: { id?, name, args } }` 並加入 `toolBindings`（inputJson 為重新序列化結果）。重排的工具區塊依 provider 區塊位置排序組成 `contentOrder`，在重排時以完成順序的 toolBindings id 綁定原始呼叫；`hasReorderedTools`／rank 檢查（reasoning < text < tool）決定是否帶 `contentOrder` 與 `interleaved`。`end` 只在有 `thinkingBlocks` 或 interleaved 時帶 `providerContinuation`（kind、model、可選 providerId、contentOrder、在有 thinkingBlocks 時帶 prefixFingerprint 與符合條件的 producerWitness、及 toolBindings）。
- **終端**：`message_delta` stop_reason `"max_tokens"`／`"model_context_window_exceeded"` 設 `truncated: true`；`"refusal"` 設 `refused: true`；可同時成立。`message_stop` 才設定 terminal 並讓 decoder 停止讀取、取消未讀 body；缺少 `message_stop` 的 EOF 轉為 `{ type: "error", code: "TRANSPORT", message: "Anthropic stream ended without message_stop" }`（model-wire `streamEndedBeforeTerminal`）。未截斷／未拒絕時，重複使用工具 block index、畸形 tool_use JSON、關閉時仍有未完成 tool_use 會轉為固定 error 事件；截斷／拒絕可保留部分輸出而越過這些錯誤。明確 SSE `error` 事件不處理後續內容，由 model-wire `normalizeStreamError` 正規化為安全 canonical code／固定訊息（保留 allowlisted facts，不帶 provider message／cause）。
- **SSE 格式錯誤**：`parseSSE` 對無效 JSON 拋 `SSEParseError`；`decodeModelSse` 以 `normalizeStreamError` 固定為 `SSEParseError("malformed SSE chunk")` error 事件，不洩漏 payload 文字、SyntaxError message 或 cause；caller abort 則重拋固定安全 `AbortError`。SSE framer 支援 CRLF／CR、多行 data、殘餘末 frame；早退、終端或 abort 會取消 owned reader、移除 listener 並釋放 lock（pending read 由 abort 喚醒）。
- **HTTP／transport**：非 2xx 或無 body 以 model-wire `describeHttpError` 轉成安全 error 事件（固定訊息 `anthropic request failed: <status>`、`code`、`httpStatus`、allowlisted `modelFailure`、capacity／`retryAfterAt`；4xx 的已知 terminal 狀態先呼叫 `onTerminalResponse`）；若 error body 讀取失敗，仍依 status／headers 安全分類，不外洩 read failure。fetch 拒絕以 `describeTransportError` 分類，輸出固定訊息（含 proxy／CA 提示、安全 canonical code／facts、safe status／retryAfter／capacity），**不**附帶原始 Error、message、stack、headers、API key 或 cause。caller abort 轉固定 `AbortError`，不保留 caller reason。`waiting guard` 屬 model-wire 外層 wrapper；其 timeout 會 abort signal，讓 pending response reader 被取消。`decodeModelSse` 的 response body pending read 失敗以 `normalizeStreamError` 變成安全 `TRANSPORT`（"Model transport failed."）或其他 canonical classification。

## 與 model-runtime／ih-text-model 的形狀相容

- 回傳 client 可直接嚴格賦值給 `@ih-neo/model-runtime` 的 `ModelClient`（以及由它回傳的 `BuildModelClient` 工廠），也可直接賦值給 `@ih-neo/ih-text-model` 的 `IhStreamClient`／`ihTextModel(client)`，不需要 cast 或 any。`model-wire` 的 `ModelClient` 接受 `ModelRequestInput = LLMRequest | RuntimeModelRequest`（runtime 寬鬆欄位可選、`requestScope` / `generation` unknown）；adapter 在 prepare 正規化為強型別 request，同時保留直接呼叫時的強型別檢查。`createWaitingGuard`／`createRetryingClient` 回傳的 wrapper 同樣可直接賦值；`prepare` 的 `measurement`／`validation`／`textOutput`／`retryPolicy`／`withOutputCap`／`stream(control?)` 與 runtime `PreparedModelRequest`／`ModelStreamEvent` 及 `ih-text-model` 所消費欄位相容。
- `ModelRequest`／`LLMStreamEvent`／`ProviderContinuation`／`AnthropicProducerWitnessV1` 型別由 `@ih-neo/model-wire` 擁有；adapter 不 import `@ih-neo/contracts`、`@ih-neo/ih-text-model` 或 `@ih-neo/model-runtime`，以保持只依賴 `model-wire`。

## 刻意改動／省略

- **強制注入 fetch**：舊 adapter 缺省時使用 process fetch；Neo 版本改為 construction 時 fail-closed，永遠不解析 global fetch。`fetch` 型別欄位保持可選僅為結構相容，缺少時立即 `TypeError`。這是產品邊界要求，不是 wire 行為差異。
- **共用 helper 由 model-wire 擁有**：`ANTHROPIC_MAX_TOKENS_FALLBACK`、`assertNativeProducerWitnesses`／`validNativeProducerWitness`、`AnthropicProducerWitnessV1`／`BedrockProducerWitnessV1` 型別與既有 prepared／transport／SSE／錯誤／native replay helper 都是 `@ih-neo/model-wire` 的 Neo 公開契約；adapter 不 import 舊 `llm-seam`／`token-meter`／`core-session`／`http-transport`／`image-validation`。
- 不移植 passive observation、owned terminal、舊 generation admission、舊 Session log 驗證與舊 provider runtime；`fetch` 已注入時 generation control 一律不支援（這只是 Neo model-wire 的邊界，沒有 legacy owned generation branding）。不新增 provider／auth／模型探索，也不改變 API-key 認證廣度；沒有 Google 或任何訂閱行為。production 接線只接到 `local-session` 的 `AnthropicConfig` 映射、host `systemFetch` 注入、direct `messages` 路由與 context-reference Messages encoder；本套件接線時 legacy debt 由 4 降至 3，隨後 Gemini 與 Bedrock 接線再退役相應 adapter，其後 Responses 亦已接線退役，目前 legacy debt 為 0。
- 錯誤邊界比舊版更保守：raw fetch／body／SSE／provider message 與 cause 不再直接出現在公開 Error，而由 model-wire 固定訊息／canonical facts 取代；這是安全邊界要求，正常 wire body／headers／events／validation／measurement 仍與舊版向量一致。

## 驗證

- [`test/request.test.mjs`](test/request.test.mjs)：公開 helper、四組凍結 legacy gateway oracle（URL／headers／serialized body／events／validation／measurement／withOutputCap hash 全部 deep-equal）、推理世代轉換、options／headers 優先序、max_tokens 鏈、prompt cache automatic／off／manual retention／slot／semantic projection、vision／text-only／invalid image 投影、tool result 分組與圖片、assistant thinking 計數、provider／prefix mismatch 的 native thinking 降級。
- [`test/validation.test.mjs`](test/validation.test.mjs)：真實 prepared validation 與 textOutput 觀察、capability／extension gaps、grammar／message order／tool schema／參數拒絕、thinking 模式與 effort 衝突、native witness ingress／replay mode 衝突與遞迴 canary redaction、output cap 最低值／managed thinking minimum／`withOutputCap` 重新驗證與計量、失效 contentOrder 回退。
- [`test/client.test.mjs`](test/client.test.mjs)：注入 fetch fail-closed（global fetch 不被呼叫）、snapshot／callback 順序／confirmation identity／cap derivative、thinking 簽名與重排工具折疊、usage 邊界與 cache lifetime reconcile、文字與 inline／delta 工具呼叫、truncated／refused／兩者、incomplete stream／unfinished／malformed／duplicated tool blocks、HTTP 狀態與 retry-after／capacity／context 分類、broken error body、transport reject／upstream abort／caller abort、SSE 格式錯誤與明確 error frame、遞迴秘密 canary redaction、pending reader abort／early exit／terminal frame 取消、waiting guard timeout 取消、raw／guarded／retried wrapper 執行。
- [`test/ingress.test.mjs`](test/ingress.test.mjs)：raw／guarded／retrying client 的不可列舉唯讀 `validateBeforeSnapshot` hook、accessor／inherited／non-enumerable 無效 producer witness 全部在快照前以 `INVALID_ARGUMENT`／`native-replay` 拒絕（prepare 與 stream error event）、stateful `providerContinuation` 與 `request.messages` getter 在三種 wrapper 都不被呼叫且 fetch 為 0、合法資料 witness 經三種 wrapper 保留 native preserved 與 execution callbacks、uncached／queued 圖片驗證 abort 的 canary reason redaction（raw／guarded／retrying）及非 abort `InvalidImageError` 文字降級。
- [`local-session/test/types/model-anthropic/compat.test.mjs`](../local-session/test/types/model-anthropic/compat.test.mjs)＋[`runtime-compat.mts`](../local-session/test/types/model-anthropic/runtime-compat.mts)：跨套件型別相容 fixture 由 consumer 端 `local-session` 擁有（adapter 不宣告 `ih-text-model`／`model-runtime` 相依）；以 strict TypeScript consumer fixture 正向驗證 raw adapter、waiting guard、retrying client、`BuildModelClient` 工廠與 `ihTextModel(client)` 對 `@ih-neo/model-runtime`／`@ih-neo/ih-text-model` 的賦值，並以 `@ts-expect-error` 確認強型別 request、inputModalities、fetch 型別與 prompt cache retention union。
- [`test/entrypoints.test.mjs`](test/entrypoints.test.mjs)：原始 Node 24 載入、建置後 dist 與宣告、僅匯出三個 runtime 公開函式、依賴僅 `@ih-neo/model-wire`、dist 無 `@i-harness/`。
- [`@ih-neo/model-wire`](../model-wire/test/helpers.test.mjs) 新增 native witness／fallback 常數 helper 測試；[`audit/standalone-consumer.mjs`](../../audit/standalone-consumer.mjs) 與 [`audit/probe-independent-packages.mjs`](../../audit/probe-independent-packages.mjs) 新增本套件的獨立 consumer 與公開型別示例。
- [`local-session/test/neo-messages-wiring.test.mjs`](../local-session/test/neo-messages-wiring.test.mjs)：真實 loopback 驗證 direct Messages（Neo adapter + host `systemFetch`）與 profile Messages（settings 映射、headers／cache／apiKey env、`maxTokensField` 不送到 Anthropic wire）streaming thinking／tool_use／usage／cache、profile runtime 的 native thinking continuation replay、waiting／retry wrapper 外層重試、invalid native producer witness 在快照前 fail-closed（direct builder 與 profile runtime guarded／retrying 路徑）、caller abort 取消 host fetch，以及 HTTP 500／缺少 `message_stop`／malformed SSE 的安全 error 事件。`@ih-neo/model-runtime` 的 [`binding-ingress.test.mjs`](../model-runtime/test/binding-ingress.test.mjs) 驗證 binding 對原始 request 呼叫並以不可列舉唯讀屬性轉送 `validateBeforeSnapshot`，包括 live wait／limit 重建 client。

全部使用合成 key、注入假 fetch 與記憶體 SSE，沒有真實網路、帳號或付費 API。
