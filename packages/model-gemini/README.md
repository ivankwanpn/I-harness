# @ih-neo/model-gemini

Neo 自有的 Gemini Developer API GenerateContent 協議 adapter。它移植基準 `@i-harness/llm-gemini` 套件的全部 22 個檔案行為（21 個 `src` 來源檔全數對應，manifest 由 Neo 版本取代）到共用 Neo 契約 [`@ih-neo/model-wire`](../model-wire/README.md) 上：URL／headers、body 與 ProtoJSON 解讀、messages／內容／tools／functionDeclarations／systemInstruction、圖片與 text-only 投影、thinking 設定、native thought signature 與 `providerContinuation` 回放、final validation／text output／measurement、prompt cache off 行為、SSE 折疊／usage／錯誤／refusal／truncation、abort 與資源清理。它只使用一般 Gemini API key 與呼叫端注入的 fetch：**不**實作 Google 訂閱登入、取得或轉用訂閱憑證，**不**導向 Google／Antigravity 訂閱額度，也不新增 auth 模式、provider 設定或帳號管理。

**交付狀態（2026-12-17，P5 獨立協議移植；本輪未接線 production）：** 本套件已可獨立建置、測試、打包及從公開入口使用，執行時唯一依賴 Neo `@ih-neo/model-wire`（transitive 使用 Neo `image-validation`），沒有任何 `@i-harness/*` 依賴。**本輪沒有修改 production wiring、`local-session`、bridge、legacy debt registry 或 registry**：舊 `llm-gemini` 仍登記在 legacy runtime debt，debt 維持 **3**（Responses／Gemini／Bedrock，待另一輪逐一接線）；host 共用 `systemFetch` 注入、profile／direct route 與退役動作留待接線輪。套件不持有或關閉 transport，也不自行建立 system fetch。

## 安裝、建置與入口

```powershell
pnpm --filter @ih-neo/model-gemini build
pnpm --filter @ih-neo/model-gemini test
```

`prepack` 執行 `tsc -p tsconfig.build.json`。工作區 `exports` 指向 `src/index.ts`（Node 24 可直接載入）；發佈入口為 `dist/index.js`、`dist/index.d.ts`。版本慣例為 `private: true`、`0.1.0-dev.0`、ESM、`engines.node >= 24`。

## 公開 API

```ts
import {
  createGeminiClient,
  geminiModelsURL,
  translateReasoning,
  parseSSE,
  type GeminiConfig,
} from '@ih-neo/model-gemini'
```

- `createGeminiClient(config): ModelClient`：回傳形狀為 `{ executionIdentity?, validateBeforeSnapshot?, prepare(request), stream(request) }` 的 Neo `ModelClient`。`validateBeforeSnapshot` 是不可列舉、唯讀且不可重設的純 ingress hook（`model-wire` 契約），由 raw prepare 直接呼叫，也由 waiting guard／retrying wrapper／`prepareModelRequest` 在快照前轉送呼叫；它呼叫 model-wire 共用 raw-descriptor gate `assertNativeRequestIngress(originalRequest, 'gemini')`，在原始物件被 `snapshotModelData` 正規化前以 descriptor／prototype 查找檢查 request.messages、每則 message 的 role／content／providerContinuation、continuation 的 kind／producerWitness，絕不呼叫 getter。accessor、繼承而來的 carrier、non-enumerable metadata 或稀疏 messages 陣列在快照與 fetch 前以固定 `INVALID_ARGUMENT`／`native-replay` 拒絕；stateful getter 無法在檢查與快照之間切換值。若 `config.executionIdentity` 存在，回傳 client 的 `executionIdentity` 是可讀屬性；prepare 的 confirmation capability 會帶上同一 identity。`stream(request)` 由 `preparedModelClient` 產生：本地 prepared validation 錯誤以 error 事件回報，直接 `prepare` 則 reject 同一個錯誤。client 接受 `model-wire` 的 `ModelRequestInput`（強型別 `LLMRequest` 或 runtime 寬鬆 `RuntimeModelRequest`），進入 adapter 前以 `normalizeModelRequest` 正規化；明確錯誤型別的 messages／tools／systemPrompt 仍 fail-closed。
- `GeminiConfig` 保留舊欄位：`apiKey`、`fetch?`、`baseUrl?`、`model`、`providerId?`、`options?`、`promptCache?`、`inputModalities?`、`headers?`、`executionIdentity?`。`fetch` 在型別上保持可選以相容舊 caller config 形狀，但 **construction 時缺少函式會立即 `TypeError`**；本套件永不 fallback 到 `globalThis.fetch`。`fetch` 形狀相容 `@ih-neo/http-transport` 的 `SystemFetchFunction`，adapter 只以 `(url, init)` 呼叫，不關閉它。
- `geminiModelsURL(base = "https://generativelanguage.googleapis.com")`：移除尾端斜線；base path 已以 `/v1beta` 結尾時回 `<root>/models`，否則回 `<root>/v1beta/models`。
- `translateReasoning(model, effort)`：`undefined` 回 `undefined`；Gemini 2.5 家族回 `{ thinkingConfig: { thinkingBudget } }`（`off=0`、`low=4096`、`medium=8192`、`high=16384`、`xhigh=min(24576,cap)`、`max=cap`，Flash 家族 cap `24576`、Pro 家族 `32768`；`gemini-2.5-pro` 與 Gemini 3 Pro 不允許 `off`，擲出固定訊息）；其他世代（包含未知模型）回 `{ thinkingConfig: { thinkingLevel } }`（`off→minimal`、`low/medium/high` 原樣、`xhigh/max→high`，Gemini 3 Pro 的 `medium→high`）。`off` 在 3 Pro 與 2.5 Pro 會拋出 `${model} cannot disable thinking`。
- `parseSSE(text)`：公開保留的舊版解析 helper，回傳 `Record<string, unknown>[]`；支援 CRLF／多行 data／註解／`[DONE]` sentinel `{ type: "[DONE]" }`；`event: error` frame 會包成 `{ error: ... }`（無效或 null payload 轉為 `{ error: {} }`）；無 SSE frame 但內容是裸 JSON error 物件時回 `[value]`；一般裸 JSON 物件回 `[]`。無效 JSON 或非物件 JSON 拋出 `SSEParseError("malformed SSE chunk")`，不帶 payload、cause 或原始文字。actual adapter 以 model-wire `decodeModelSse` 串接它。

直接依賴：`@ih-neo/model-wire`。host 可傳任意 trusted function，但必須自行處理 proxy／TLS／owned close。

```ts
import { createGeminiClient } from '@ih-neo/model-gemini'

const client = createGeminiClient({
  apiKey: 'sk-gemini-synthetic',
  model: 'gemini-3.8-flash',
  providerId: 'route',
  inputModalities: ['text', 'image'],
  promptCache: { mode: 'off' },
  headers: { 'x-gateway-feature': 'one' },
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

- **Endpoint 與 headers**：collection URL 由 `geminiModelsURL(config.baseUrl)` 計算；模型資源去除開頭 `models/` 後以 `encodeURIComponent` 編碼，送到 `${modelsURL}/${model}:streamGenerateContent?alt=sse`。`init` 為 `POST`、JSON body、`redirect: "error"`、注入 transport 的 signal。adapter 自有 headers 為 `Content-Type: application/json`、`x-goog-api-key: <apiKey>`；`config.headers` 的 key 轉小寫後合併在下面，與自有欄位大小寫不敏感碰撞者丟棄。
- **Body 與 ProtoJSON**：body 依序寫入 `contents`、非空 `systemInstruction`（`systemPrompt.trim() !== ""` 才送）、非空 `tools: [{ functionDeclarations: [{ name, description, parameters }] }]`，再展開 `config.options`，最後在需要 generation 控制時覆寫 `generationConfig`（或 options 使用 `generation_config` 時的 `generation_config`）。`request.maxOutputTokens` 優先於 route generation 設定；`request.reasoningEffort` 以 `translateReasoning(config.model, effort)` 覆寫 thinking，`off` 時 `includeThoughts: false`。頂層 legacy `options.thinkingConfig` 會被移出 body 並與 `generationConfig.thinkingConfig` 合併；camelCase／snake_case ProtoJSON 別名、整數／浮點 numeric string、特殊浮點與開放 numeric enum 由 `request/protojson.ts` 做 scoped 讀取（不遞迴解讀 Struct／schema／tool args）。同一欄位同時出現 camel 與 snake 別名時擲 `TypeError("Ambiguous protocol aliases")`。`options.contents`／`options.tools`／`options.systemInstruction` 等原始覆寫維持舊版可觀察行為，validator 會把它們視為 extension／raw override。
- **Prompt cache**：`resolvePromptCacheMode(config.promptCache, request.promptCache)` 任一方 `off` 即 `off`；只有 `off` 會同時移除手動 `cachedContent` 與 `cached_content`。`automatic` 不產生 cache key／metadata；未設定的手動 `cachedContent` 原樣送出，validation／measurement 以 `external-cached-content`／`server-referenced-context-unavailable` 標示不完整，不假裝本地可計價。
- **內容映射**：文字 part 轉 `{ text }`；image part 轉 `{ inlineData: { mimeType, data } }`。連續 tool 訊息合併為 user 角色的 `functionResponse` parts；tool result 內容為 JSON object 時原樣作為 `response`，其他 JSON 值包成 `{ output: value }`，非 JSON 包成 `{ output: text }`，`isError` 包成 `{ error: response }`，response 本身含 `error` 鍵時包成 `{ output: response }`。tool call 名稱由前一個 model call 的 id 對應；舊世代（官方 `gemini-2.5-*` 或官方未知世代）平行 tool results 會依 assistant 序列化位置排序。官方 generation 3+ 且結果含 PNG／JPEG／WebP 圖片時放進 `functionResponse.parts`；其他情況圖片另送一則 user 訊息，帶 `Images from tool call "<id>":` 標籤與 inlineData。
- **Images／vision 與 text-only 負能力**：`inputModalities` 缺少 `"image"` 時，`projectImagesForProvider` 將 image part 換成 deterministic 文字 placeholder（保留 base64 前 8 字元作關聯提示），並遮蔽 tool-role 字串中的 canonical `"dataBase64":"..."`；有 `"image"` 時以 Neo `@ih-neo/image-validation` 驗證，非 abort 的無效圖片轉成含原因、SHA-256 前 16 字元與原附件提示的文字，原始 session 資料不變；非 abort 基礎設施錯誤照常拋出。caller abort（包含 uncached decode 或 validation 排隊期間）一律以固定安全 `AbortError`（`code: "ABORTED"`、message `"Model request aborted"`）拒絕，不保留原因或 cause。
- **Thinking／capabilities**：官方 `https://generativelanguage.googleapis.com` 路由上的封閉 capability 表（2026-10-16）：`gemini-3.8-flash` 要求 native call signature、不支援 `minimal`；`gemini-4-argon` 要求 signature、不支援 `minimal` 且 `thinkingBudget` 與 `thinkingLevel` 不可並存；`gemini-2.5-flash` 不要求 signature。自訂 `baseUrl` 不推測 Google 模型能力；官方 generation 由模型名稱 `gemini-N` 判定（3+ 支援 native tool media）。
- **Native thought signature／`providerContinuation` 回放**：stream 折疊保留 `callSignatures`、`thoughtParts`（text + optional signature）、`textSignature`、`emptyTextSignatures`、實際 provider `partOrder`（在非 canonical 次序時）與工具 `callBindings`。回放只接受 `kind: "gemini"` 且 `canReplayContinuation` 的 model／providerId 核對通過；`callBindings` 的 name／argsJson／id 與目前 toolCalls 完全相符時，有 `partOrder` 就以 `replayBlockOrder` 按原始 signed parts 次序重建（thoughts、text、calls 可交錯），否則沿用簽名與 visible 次序；來源不符、tool args 被改寫、`partOrder` 過期或不完整時丟棄 native metadata，改用 unsigned 投影；若 continuation 被判定不可 replay 但請求仍帶 `partOrder`，會以 `replayVisibleToolOrder` 保留可辨識的 visible tool／text 順序，但不帶任何簽名。純文字 assistant 可只保留 `thoughtParts`／`textSignature`／`emptyTextSignatures`；有 `partOrder` 但無效時退回一般文字。
- **Native witness ingress**：prepare 入口（及轉送 `validateBeforeSnapshot` 的 guarded／retrying／`prepareModelRequest`）在快照前以 model-wire 共用 `assertNativeRequestIngress(request, "gemini")` 執行 raw-descriptor 檢查：原始 request.messages、messages 陣列元素、每則 message 的 role／content／providerContinuation、continuation 的 kind／producerWitness 必須是 own、enumerable、data property（或不存在），任何 accessor／繼承 carrier／non-enumerable metadata 均在**不呼叫 getter**的情況下以固定 `INVALID_ARGUMENT`／`native-replay` final validation error 拒絕。這封閉 stateful `providerContinuation`／`messages` getter 在檢查與快照之間切換值的 bypass，並拒絕繼承或非列舉 carrier。通過 raw gate 後才以安全資料視圖交給 `assertNativeProducerWitnesses(messages, "gemini")`：Gemini continuation 沒有合法 `producerWitness` 欄位，任何自有資料（包含繼承、accessor、非列舉）都會以固定 `INVALID_ARGUMENT`／`native-replay` 拒絕，錯誤不帶原始 witness 內容；合法的純資料 continuation（無 `producerWitness`，例如 `textSignature`）維持 preserved／unverified 的 native validation 結果。`validateGeminiNative` 以 `encodeSdkCommandData` 綁定簽名到原本的完整 part 與位置，並逐一核對 assistant 的 native obligation；來源有簽名但被降級成無 native 資料時標 `unverified`，完全沒有可見文字／工具可支撐且簽名遺失時標 `incompatible` 並拒絕 `native-replay`。

## Prepared measurement、validation、text output 與 cap

adapter 透過 model-wire `createPreparedHttpPayload` 固定每次 prepared request：

- **真實 bytes／payload hash**：body 以 model-wire `stringifyJsonData` 序列化一次；`measurement.packet.bodyBytes` 與 `measurement.payloadIdentity.id = encodedProjectionDigest("http-json-body", serializedBody)` 都來自實際送出的字串。`measurement.projectionId = measurement.input.inputFingerprint`（v2 投影下等於 `semanticIdentity.semanticId`）。
- **投影**：`ProjectionCounter("projected-pricing-v2", ...)` 依序分析 `system`（`systemInstruction`）、`toolSchemas`（`tools`）、每個 content（`model→assistant`、全部為 `functionResponse` 的 user→`tool`、其他→`user`）；part 的 thought text 計為 `replayedReasoning`，可見文字 `visibleText`，`functionCall` 計 `toolArguments`，`functionResponse` 扣掉巢狀 media 後計 `toolResults`，image inlineData 計 `images` 與 `inlineBinaryBytes`，簽名／`thoughtSignature` 計 `signatureBytes` 與 `opaqueContinuation` 並加入 `signature-token-cost`。遠端 `fileData` 加入 `server-referenced-context-unavailable`、非 image media 加 `inline-media-unpriced`；兩者與 `cachedContent` 參照都令 coverage 為 `incomplete`。其他頂層欄位（含非 cap 的 generation 選項）計入 `otherInput`；`options` 明確覆寫 `model`／`systemInstruction`／`contents`／`tools` 時 `overriddenInputFields` 對應標記。
- **Validation**：`geminiValidator(config, mappedContents, sourceMessages)` 只宣稱實際檢查的語法：route／contract 為 `gemini`／`gemini-v1`、`coverage: "final-protocol"`。固定記 `limit-unverified` gap（不捏造 32 MB 上限）；沒有官方 capability row 時記 `protocol-contract-unavailable`；未知欄位／schema／behavior 等記 `extension-unchecked`／`native-contract-unavailable`。檢查 request 已知欄位、model binding、`cachedContent`／labels／safetySettings、systemInstruction、contents role／parts／data arms／functionCall／functionResponse 配對與順序、tool-group 與 tool-id、native replay signature obligation、functionDeclarations 封閉欄位、parameters vs parametersJsonSchema／response vs responseJsonSchema 衝突、behavior NON_BLOCKING 拒絕、generation 欄位與 ProtoJSON int32／float32／enum 範圍、temperature [0,2]、stopSequences ≤5、responseSchema／responseJsonSchema 與 plain MIME 衝突、thinkingBudget ≥ -1、thinkingLevel 封閉集合、capability minimal／exclusiveBudgetLevel 限制、toolConfig functionCallingConfig mode／allowedFunctionNames。任何解讀例外在 validator 內轉成 `parameter-type`／`generation` issue。問題依 first-issue 原因轉成 `schema`／`message-order`／`unsupported-parameter`／`binding`／`native-replay`／`output-limit` 等 `modelFailure.reason` 與帶 rule／site 的 validation report。
- **Text output**：`observeTextOutput` 回報 `allowed/ordinary-text`、`blocked/structured-output`（`responseMimeType` 為 `application/json`／`text/x.enum`，或有 `responseSchema`／`responseJsonSchema`）、`blocked/forced-tool`（`toolConfig.functionCallingConfig.mode` 為 `ANY`／`2`）或 `unknown/unsupported-output-options`（未知欄位、非法 thinking／toolConfig 形狀、未知 MIME／mode 等）。
- **輸出上限與 cap**：`measurement.output` 回報 `capSupport: "supported"`、`configuredCap`（request → route generationConfig.maxOutputTokens）、`effectiveCap`（最終 body generationConfig.maxOutputTokens）、`minimumCap: 1`、`reasoningBudget`（thinkingBudget ≥0 才回報）與 `source`（`request`／`route`／`provider-default`）。`withOutputCap(cap)` 從原始 body 快照衍生新 body：移除 generation 的 `maxOutputTokens`／`max_output_tokens` 與 `generation_config` 別名，寫入指定 cap 或 route `generationConfig.maxOutputTokens`，保留其他 generation 欄位（含 thinking）；重新序列化、驗證與量測，原始 prepared 不變。小於 1、非整數、非安全整數的 cap 以 final validation error `INVALID_ARGUMENT`／`output-limit`（issue `output-range`／`generation`）拒絕；`withOutputCap(undefined)` 依原 request／route 設定重算（request 有值時移除 request cap 並退回 route cap 或 provider default）。

## 執行控制、SSE、usage 與錯誤

- **執行順序／callbacks**：`prepare` 快照 request 與 config（`baseUrl`、`fetch` 以 captured identity 保存），原始 request／config 在 prepare 後被修改不影響已備妥 payload；保留 signal、回呼與 opaque refs。`prepared.stream(control)` 以 model-wire `preparedControls` 合成 request 與 control 的 callback：
  1. `confirmExecution(confirmation)` 在 fetch 前收到 `{ version: 1, sendId, semanticId, payloadId, payloadKind: "http-json-body", identity? }`；identity 來自 `config.executionIdentity`。
  2. `validateBeforeTransport()` 在確認後、送交 transport 前同步呼叫；拋錯阻止 fetch，保留 control error。
  3. `onTransportIssue()` 在驗證通過、實際 invoke transport 前以隔離方式通知。
  4. 取得 response 後回報 `onStreamActivity("response-start")`；累積非空 tool args 片段時回報 `"tool-arguments"`。
  5. caller abort 以固定安全 `AbortError`（`code: "ABORTED"`）向外傳；transport reject 轉安全 error 事件。缺少 `config.fetch` 或任何 generation control（本套件不支援 managed generation admission）都不呼叫網路。
- **SSE 折疊／events**：`decodeGeminiStream` 以 model-wire `decodeModelSse` 逐 block 解析，折疊 primary candidate（index 0 優先，其次無 index）的 thought text、visible text、text signature、empty-text signature、functionCall 增量；`thought: true` 產生 `reasoning` event（`blockId` 為 thoughtParts index 字串），可見文字產生 `text/chunk`。functionCall 以 name 開始新 pending call、有 args 的片段累積到對應 id 或最後一個 call，支援同一 chunk 的多個 fragment；args JSON 拼接解析失敗時合併 rawArgs pieces；所有 pending calls 在 `end` 前以 `tool_call` events 發布。usageMetadata 可在任何 frame 出現，含最終 frame。
- **終端**：只有候選 `finishReason` 或 `promptFeedback.blockReason`（非 `BLOCK_REASON_UNSPECIFIED` 字串）才算 terminal；EOF 前沒有 terminal 轉 `{ type: "error", code: "TRANSPORT", message: "Gemini stream ended without a finishReason" }`。`MAX_TOKENS`／`CONTINUATION` 設 `truncated: true`；candidate content-block reasons `SAFETY`／`RECITATION`／`BLOCKLIST`／`PROHIBITED_CONTENT`／`SPII`／`IMAGE_SAFETY`／`IMAGE_PROHIBITED_CONTENT`／`IMAGE_RECITATION` 或 input `promptFeedback.blockReason` 設 `refused: true`，兩者可同時成立，其他 reason 不寫欄位。`MALFORMED_FUNCTION_CALL`／`UNEXPECTED_TOOL_CALL`／`TOO_MANY_TOOL_CALLS`／`MISSING_THOUGHT_SIGNATURE`／`MALFORMED_RESPONSE` 立即產生固定 `Gemini response failed: <reason>` error 並抑制已緩衝 tool calls。finishReason 缺 terminal 前仍可能先送 usage；`providerContinuation` 只在有任一 signature、thoughtParts、textSignature、emptyTextSignatures 或非 canonical `partOrder` 時附在 `end`（包含 kind、model、providerId、callSignatures、選用 thoughtParts／textSignature／emptyTextSignatures／partOrder／callBindings）。
- **Usage**：`createGeminiUsageMapper` 保留候選與 thinking 兩個累積元件：`promptTokenCount`→`inputTokens` + `inputTokenSemantics: "includes-cache"`，`cachedContentTokenCount`→`cacheReadTokens`（cache > input 標 invalid），`candidatesTokenCount`→visible、`thoughtsTokenCount`→reasoning、`toolUsePromptTokenCount` 為 provider 內部工具提示，`totalTokenCount` 核對 components；只有非負安全整數有效，有限的小數／負數仍保留 raw 欄位並標 `measurementValidity: "invalid"`。稍後只提供部分元件時保留另一元件，輸出為 candidates + thoughts；thinking-only 完成若 `input + toolPrompt + reasoning === total` 可推導 `outputTokens = reasoning`；Cache 已包含於 input，不重複計入輸出。
- **錯誤安全邊界**：HTTP 非 2xx／無 body 以 model-wire `describeHttpError` 轉成安全 error 事件（固定訊息 `gemini request failed: <status>`、`code`、`httpStatus`、allowlisted `modelFailure`、capacity／`retryAfterAt`；4xx 已知 terminal 狀態先呼叫 `onTerminalResponse`）。fetch reject 以 `describeTransportError` 分類，輸出固定訊息（含 host／proxy／CA 提示、canonical code、安全 facts／status／retryAfter／capacity），**不**附帶原始 Error、message、stack、headers、apiKey 或 cause。SSE JSON 格式錯誤由 model-wire 正規化為 `SSEParseError("malformed SSE chunk")`，不洩漏 payload；inline／`event: error` frame 由 `geminiStreamError` 將 Google status／numeric code 對到 canonical code（例如 `RESOURCE_EXHAUSTED`→`RATE_LIMIT`、`UNAUTHENTICATED`→`AUTH`、`CANCELLED`→`ABORTED`、`INTERNAL`→`SERVER`、`DEADLINE_EXCEEDED`→`TIMEOUT`）並只保留 `safeModelFailureFacts` 的固定訊息／facts；固定 facts error 以 `markSafeModelError` 保留安全分類，不保留 provider 原文。broken response reader 以安全 `TRANSPORT`「Model transport failed.」回報；caller abort 以 `AbortError` 重新拋出。`decodeModelSse` 在早退、terminal error、abort 時取消 owned reader、移除 listener 並釋放 lock；waiting guard timeout 經 signal 取消 pending reader。

## 與 model-runtime／ih-text-model 的形狀相容

- 回傳 client 可直接嚴格賦值給 `@ih-neo/model-runtime` 的 `ModelClient`（以及由它回傳的 `BuildModelClient` 工廠），也可直接賦值給 `@ih-neo/ih-text-model` 的 `IhStreamClient`／`ihTextModel(client)`，不需要 cast 或 any。`model-wire` 的 `ModelClient` 接受 `ModelRequestInput = LLMRequest | RuntimeModelRequest`；adapter 在 prepare 正規化為強型別 request，同時保留直接呼叫時的強型別檢查。`createWaitingGuard`／`createRetryingClient` 回傳 wrapper 同樣可直接賦值；`prepare` 的 `measurement`／`validation`／`textOutput`／`retryPolicy`／`withOutputCap`／`stream(control?)` 與 runtime `PreparedModelRequest` 及 `ih-text-model` 所消費欄位相容。
- `ModelRequest`／`LLMStreamEvent`／`ProviderContinuation`（含 Gemini 分支）／相關型別由 `@ih-neo/model-wire` 擁有；adapter 不 import `@ih-neo/contracts`、`@ih-neo/ih-text-model` 或 `@ih-neo/model-runtime`，以保持只依賴 `model-wire`。

## 刻意改動／省略與殘留

- **強制注入 fetch**：舊 adapter 缺省時使用 process-global fetch；Neo 版本在 construction 時 fail-closed，永不解析 global fetch。`fetch` 欄位保持可選僅為結構相容，缺少時立即 `TypeError`。這是產品邊界要求，不是 wire 行為差異。
- **共用 helper 重用**：`resolvePromptCacheMode`、`ProjectionCounter`、`encodeSdkCommandData`、`createPreparedHttpPayload`、`preparedModelClient`、`snapshotModelData`、`normalizeModelRequest`、`projectImagesForProvider`、`assertNativeProducerWitnesses`、`canReplayContinuation`、`replayBlockOrder`、`replayVisibleToolOrder`、`stringifyJsonData`、`toolResultImageLabel`、`reportStreamActivity`、`streamEndedBeforeTerminal`、`decodeModelSse`、`parseSseFrames`／`SSEParseError`、`markSafeModelError`、`modelFailureFacts`／`safeModelFailureFacts`、`throwIfAborted` 等皆為既有 `@ih-neo/model-wire` 公開契約；本輪未新增 `model-wire` 原始碼 helper，也未新增其公開 export。Gemini 專用 ProtoJSON、capability 表、validator、fold、usage mapper、headers、URL 與 request mapping 留在本套件。
- **安全錯誤邊界較保守**：raw fetch／body／SSE／provider message 與 cause 不再直接出現在公開 Error，而由 model-wire 固定訊息／canonical facts 取代；`geminiStreamError` 與 fold 的固定 protocol errors 以 `markSafeModelError` 標記（訊息本身來自 allowlisted facts／固定 finishReason，不含 provider payload），讓安全正規化保留原有分類訊息與 legacy 向量。caller abort 固定為安全 `AbortError`。這是安全邊界要求，正常 wire body／headers／events／validation／measurement 仍與凍結 legacy oracle 向量一致。
- 不移植 passive observation、owned terminal、legacy generation admission、舊 Session log 驗證、舊 provider runtime／模型探索／憑證或帳號管理；`fetch` 已注入時 generation control 一律不支援（只是 Neo model-wire 的邊界，沒有 legacy owned generation branding）。不新增 provider／auth 模式；**沒有** Google 訂閱登入／憑證重用／Antigravity 配額或路由。只移植既有一般 API-key 的公開 Gemini API 介面與行為。
- **尚未 production 接線**：`local-session` 的 profile／direct route、host `systemFetch` 注入、context-reference 或 legacy debt registry 不在本輪範圍；舊 `llm-gemini` 仍為 runtime debt 3 的一員，直到獨立接線輪把 host 共用 fetch 注入與退役一起完成。

## 驗證

- [`test/request.test.mjs`](test/request.test.mjs)：公開 `geminiModelsURL`／`translateReasoning`／`parseSSE` 邊界；對 **15 組凍結 legacy gateway oracle 向量**（text、tools/signatures、native replay、vision、text-only、generation alias／cap、usage partial/invalid、refusal、truncation、inline stream error、bare JSON error、HTTP error、malformed SSE、incomplete stream、invalid finish）深層比對 URL／method／headers／redirect／serialized+parsed body／stream events／validation／textOutput／retryPolicy／measurement／projection／payload hash／providerContinuation／capped body 與 evidence；另驗 options 優先序、prompt cache、images／vision／text-only／invalid degradation、tool result 包裝／排序／圖片、native replay 與 provenance／binding／order 降級。
- [`test/validation.test.mjs`](test/validation.test.mjs)：真實 prepared validation、official capability row／custom route 差異、textOutput blocked／unknown／allowed、request／contents／tools／generation 參數拒絕、remote／inline-media projection uncertainty、raw override native unverified、native incompatible 拒絕且不洩漏 signature canary、producerWitness ingress 拒絕、`withOutputCap` 重新驗證／重設計量／非法 cap 拒絕／原 prepared 不變、validation error 不含 raw canary。
- [`test/client.test.mjs`](test/client.test.mjs)：注入 fetch fail-closed（global fetch 不被呼叫）、snapshot／callback 順序／confirmation identity／executionIdentity、cap derivative、generation control 拒絕、tool-arguments activity／平行 fragmented calls／orphan fragment 安全錯誤、incomplete／invalid finish reasons、refusal／truncation 載體、cumulative／partial／invalid／thinking-only usage、HTTP 狀態／retry-after／capacity／context 分類、broken body／reader、SSE malformed／event error／inline error／bare JSON error、transport reject／upstream abort／caller abort、pending reader abort／early exit／error frame cancel／waiting guard timeout、raw／guarded／retried wrapper。
- [`test/ingress.test.mjs`](test/ingress.test.mjs)：raw／guarded／retrying client 的不可列舉唯讀 `validateBeforeSnapshot`、accessor／inherited／non-enumerable／自有資料 `producerWitness` 全部在快照前以 `INVALID_ARGUMENT`／`native-replay` 拒絕（prepare 與 stream error event，fetch 未呼叫）、stateful `providerContinuation` 與 `request.messages` getter 在三種 wrapper 都不被呼叫且 fetch 為 0、合法 Gemini continuation 經 wrapper 保留 preserved 與 execution callbacks；uncached／queued 圖片驗證 abort 的 canary reason redaction 與非 abort `InvalidImageError` 文字降級。
- [`test/compat.test.mjs`](test/compat.test.mjs)＋[`test/types/runtime-compat.mts`](test/types/runtime-compat.mts)：以 strict TypeScript consumer fixture 正向驗證 raw／waiting guard／retrying client／`BuildModelClient` 工廠／`ihTextModel(client)` 對 `@ih-neo/model-runtime`／`@ih-neo/ih-text-model` 的賦值，並以 `@ts-expect-error` 確認強型別 request、inputModalities、fetch 型別與 prompt cache retention union。
- [`test/entrypoints.test.mjs`](test/entrypoints.test.mjs)：原始 Node 24 載入、建置後 dist 與宣告、四個執行期公開 export、依賴僅 `@ih-neo/model-wire`、dist JS／宣告無 `@i-harness/`。
- [`audit/standalone-consumer.mjs`](../../audit/standalone-consumer.mjs) 與 [`audit/probe-independent-packages.mjs`](../../audit/probe-independent-packages.mjs) 新增本套件的獨立 consumer 與公開型別示例；根 `devDependencies` 與 frozen lockfile 已加入 workspace 套件。

全部使用合成 key、注入假 fetch 與記憶體 SSE／Response，沒有真實網路、帳號或付費 API。`check:packages` 仍受已知上游 tar prepare 工具問題阻塞；本套件的獨立測試不能當成整庫套件稽核已成功重跑。
