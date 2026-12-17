# @ih-neo/model-wire

Neo 自有的模型協議共用介面與執行期工具。這個套件把舊 `llm-seam`、`token-meter` 投影子集、SSE 框架、HTTP 失敗分類、等待／重試 wrapper 與官方路由判斷整理成沒有舊 `@i-harness/*` 依賴的公開契約，供 Neo 協議 adapter 使用。它**不**讀取設定、憑證、provider 目錄或網路；HTTP 必須由主機注入。

**交付狀態（2026-12-17，P5 Chat、Responses、Messages、Gemini 與 Bedrock production 接線；legacy debt 0）：** 此套件已可獨立建置、測試、打包與從公開入口使用；[`@ih-neo/model-openai-compatible`](../model-openai-compatible/README.md)、[`@ih-neo/model-openai-responses`](../model-openai-responses/README.md)、[`@ih-neo/model-anthropic`](../model-anthropic/README.md)、[`@ih-neo/model-gemini`](../model-gemini/README.md) 與 [`@ih-neo/model-bedrock`](../model-bedrock/README.md) 已於 production 接線：`local-session` 的 profile builder 與 direct `chat`／`responses`／`messages`／`gemini`／`bedrock` 路由使用這五個 adapter（Chat／Responses／Messages／Gemini 由 host 注入 `systemFetch`，Responses 無 `dispose`，Bedrock 使用真正 AWS SDK、不注入 host 或 global fetch；Gemini 只接受一般 API key，context-reference 的 Messages／Gemini encoder 也只 prepare 不送出，Bedrock 不提供 reference encoder）。舊 `llm-openai`、`llm-openai-compatible`、`llm-anthropic`、`llm-gemini`、`llm-bedrock` 已退出 `runtimeEntries`／`protocolAdapters` 並列入 legacy `retiredEntryIds`；registry `entries` 為空、`debtCeiling` 0、`runtimeEntries`／`protocolAdapters` 為空，production 不載入任何 legacy protocol adapter。依 baseline 重算的歷史閉包仍列舊 `llm-openai`／`llm-seam`／`core-session`／`http-transport`／`image-validation`／`token-meter` 共 6 個 legacy 元件，但只是保留的 archived 原始碼／舊 gateway fixture，未刪除、無 production caller，僅待 dormant P6 清理。注入 HTTP adapter 的 abort 邊界保留平台 `DOMException` AbortError identity 供 core 以 `controller.signal.reason` 辨識取消，自訂 caller reason 仍正規化為固定安全 AbortError（`code: ABORTED`）。`model-runtime` binding 與 `local-session` bridge 保留自有等價 waiting／retry wrapper，均會把 adapter 的 `validateBeforeSnapshot` hook 在快照前轉送並以不可列舉唯讀屬性保留，並轉送不可變 `dispose`；`model-runtime` binding 追蹤 active／retired generation 與 in-flight stream、暴露不可變冪等 `dispose`，`selectModel` facade 自動 finalize 每次操作並以新 owner 重建，model-work／workflows／session 明確 dispose（`model-wire` 的 `withPreparedRequests`／waiting／retrying wrapper dispose 轉送契約同步保留）。

## 安裝、建置與入口

```powershell
pnpm --filter @ih-neo/model-wire build
pnpm --filter @ih-neo/model-wire test
```

工作區從 `src/index.ts` 載入，Node 24 型別剝除模式可直接執行（本套件原始碼只使用可剝除的 TypeScript 語法）。發佈入口是 `dist/index.js` 與 `dist/index.d.ts`；版本慣例為 `private: true`、`0.1.0-dev.0`、ESM、`engines.node >= 24`。

直接依賴只有 Neo `@ih-neo/image-validation`（用於 `projectImagesForProvider` 的圖片驗證）；另外使用 Node 內建 `node:crypto`、`node:timers/promises`。它不 import `@ih-neo/model-runtime`、`ih-text-model`、`local-session` 或任何舊套件。

```ts
import {
  createPreparedHttpPayload,
  preparedModelClient,
  snapshotModelData,
  ProjectionCounter,
  type ModelClient,
  type ModelRequest,
  type PreparedModelRequest,
  type PreparedStreamControl,
} from '@ih-neo/model-wire'
```

## 核心契約

- `ModelRequest`（別名 `LLMRequest`）：`messages`、`tools`、`systemPrompt`，加上 `model`、`reasoningEffort`、`promptCache`、`maxOutputTokens`、`signal` 及主機控制回呼。`requestScope`、`generation`、`sessionId` 等只供主機使用，協議 adapter 不得序列化到 provider body。
- `LLMMessage` / `LLMContentPart`：`user`、`assistant`、`tool` 訊息；`text` / `image` 內容元件；工具呼叫 `{ id, name, args }`；assistant 可帶不透明 `providerContinuation` 與 `thinkingBlocks`。形狀與 `@ih-neo/model-runtime` 的 `ModelRequest`、`LLMUsage`、`ModelStreamEvent` 及 `@ih-neo/ih-text-model` 的 `WireRequest` / `WireFrame` 所消費欄位相容。
- `LLMUsage`：`inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheCreationTokens`、`inputTokenSemantics`、`measurementValidity`；缺項不等於零。
- `LLMStreamEvent`：`activity`、`retry`、`text/chunk`、`reasoning`、`tool_call`、`usage`、`end`（`truncated` / `refused` / `thinkingBlocks` / `providerContinuation`）、`error`。
- `ModelClient`：可選 `executionIdentity`、可選 `dispose?(): Promise<void> | void`（adapter 自有資源的釋放鉤子；host 建立 client 後負責呼叫）、必要 `stream(request)`、可選 `prepare(request)`；`prepare` 回傳 `PreparedModelRequest`（`measurement`、可選 `validation` / `textOutput` / `retryPolicy` / `localExecutionIdentity`、`withOutputCap(cap)`、`stream(control?)`）。可選 `validateBeforeSnapshot?(request)` 是純 adapter ingress 檢查：讓協議在 wrapper 快照前觀察 caller 的原始物件（property descriptor／prototype 等，例如 native producer witness）。`withPreparedRequests` 先對原始 request 呼叫 hook 再快照，並把同一 hook 與來源 client 的 `dispose`（bind 後以不可列舉、唯讀、不可重設的屬性）轉送到 wrapped client；`createWaitingGuard` 與 `createRetryingClient` 逐層保留檢查、`dispose` 與屬性（無 dispose 的來源不新增屬性）；`prepareModelRequest` 也在正規化／快照前呼叫。hook 為純檢查（通過時不改變 request／execution 行為），可安全重入驗證快照後的一般資料。`request` 的公開輸入型別是 `ModelRequestInput = LLMRequest | RuntimeModelRequest`：`LLMRequest` 保留強型別（必要 `messages` / `tools` / `systemPrompt`），`RuntimeModelRequest` 則結構相容 `@ih-neo/model-runtime` 的寬鬆 `ModelRequest`（欄位可選、`requestScope` / `generation` 為 unknown）。`normalizeModelRequest` 在協議使用前把 runtime 形狀正規化為強型別 request（明確傳入的錯誤型別仍 fail-closed）。因此 raw client、`createWaitingGuard`、`createRetryingClient` 可直接賦值給 `@ih-neo/model-runtime` 的 `ModelClient` / `BuildModelClient` 回傳型別，也可直接交給 `ih-text-model` 的 `IhStreamClient`；不需要 cast 或 any。`model-runtime` 的公開 `ModelClient` 型別已宣告可選 `dispose?()`；binding 對可 dispose client 轉送並追蹤 rebuild／in-flight 串流與 prepare reservation，`selectModel` facade 與 local-session callers 已實際在每次操作完成、error、abort 與背景工作／session 關閉時 dispose，並於下一次操作或明確 `dispose()` 回收 abandoned／僅 inspect client。自訂 caller abort reason 會正規化為固定安全 `AbortError`（`code: ABORTED`）；平台 `DOMException` `AbortError` 保留 identity 供 core 取消比對。
- `PreparedStreamControl`：每次執行的 `signal`、`validateBeforeTransport`、`confirmExecution`、`onTransportIssue`、`onStreamActivity`、`onTerminalResponse` 與不透明 `generation`。

## Prepared 證據與驗證

`createPreparedPayload(options)` 與 `createPreparedHttpPayload(options)` 將一次請求的 body、最終驗證器、投影計量、輸出上限與執行終端固定在同一個 prepared request：

1. body 以 `stringifyJsonData` 序列化一次；送出的是同一份已量測字串。
2. `validate(actualBody, { kind: 'http-json-body', bodyBytes })` 回傳 `{ kind: 'accepted', report }` 或 `{ kind: 'rejected', reason, report }`；`report` 必須通過 `sanitizePreparedValidation`。本地拒絕在 `prepare` 期間以 `INVALID_ARGUMENT` 拋出（帶 `legacyErrorEvent: true` 與 `modelFailure.validation`），`preparedModelClient.stream()` 會把它轉成 error 事件。
3. `describe()` 回傳真實的 `ProjectedInputFacts` 與 packet facts；`measurement.payloadIdentity.id` 是實際序列化 bytes 的 `encodedProjectionDigest('http-json-body', serialized)`，`packet.bodyBytes` 是同一字串的 UTF-8 長度。遠端伺服器參照（`remote-input-unavailable`）會把 coverage 降為 `incomplete` 並加 `server-referenced-context-unavailable`，不假裝完整。
4. `output()` 回傳 `capSupport`、`configuredCap`、`effectiveCap`、`minimumCap`、`source` 等真實上限資訊。
5. `withOutputCap(cap)` 從**原始 body 快照**衍生新 body，重新序列化、重新驗證、重新計量；原 prepared request 與其 body 不變。非法 cap 以 final validation error（`output-limit`）拒絕。

`validationCollector(route)` 產生有界、凍結的 `PreparedValidation`（版本 1；`route`、`contract`、`status`、`coverage`、`native`、`issues` 最多 12 條、`gaps`、`omittedIssueCount`）。`readPreparedValidation` 在沒有 Explicit report 時只宣告 `unvalidated-protocol`，不捏造 verified 結果。`assertPreparedValidation`、`preparedBindingError`、`finalValidationError`、`coherentRejection` 保留相同錯誤形狀。

`createPreparedHttpPayload` 固定 HTTP 終端流程：`terminal.prepare` → 執行 `execution.reserve()`／確認（呼叫 `confirmExecution`、`validateBeforeTransport`、`onTransportIssue`）→ 呼叫注入的 `terminal.fetch(url, init)` → 失敗時以 `describeTransportError` / `describeHttpError` 產生安全 error 事件 → 成功時回報 `response-start` 並把 response 交給 `terminal.read`。它**不**解析 process-global fetch。

```ts
const prepared = createPreparedHttpPayload({
  body: { model: 'demo', messages: [{ role: 'user', content: 'hi' }] },
  request,
  validate: (body, packet) => {
    const check = validationCollector('openai-compatible')
    check.gap('limit-unverified')
    if (typeof (body as any).model !== 'string') check.issue('shape', 'model')
    return check.finish()
  },
  describe: (body) => {
    const counter = new ProjectionCounter('projected-pricing-v2', 'one-unit-per-assistant')
    counter.text('visibleText', JSON.stringify(body))
    return {
      input: counter.finish({ protocol: 'demo', modelId: 'demo' }, body, body),
      packet: { sizeKind: 'http-json-body', inlineBinaryBytes: 0, cacheMetadataBytes: 0, signatureBytes: 0 },
    }
  },
  output: () => ({ capSupport: 'supported', minimumCap: 1, source: 'route' }),
  cap: (body, cap) => ({ ...body, max_tokens: cap }),
  transport: {
    label: 'demo',
    fetch: hostFetch, // 必要；SystemFetchFunction 或相容函式
    prepare: () => ({ url: 'https://gateway.example.test/v1/chat', init: { headers: {} }, state: undefined }),
    async *read(response) {
      yield { type: 'end' }
    },
  },
})
```

### 上游相容與刻意省略

舊 `llm-seam` 的 `preparedExecution`、`preparedModelClient`、`preparedControls`、callback flatten／dedup（WeakMap）與 `createPreparedPayload` 契約已移植；v2 投影欄位、pricing 版本、digest domain 與 legacy 向量一致，讓既有 `ih-text-model` / `model-usage` 所讀數字可直接使用。但**沒有**移植：

- 舊 core-session 的 `Session`、`assertMessagesFromLog`、`createStableModelClient`、`observeModelClient`、passive observation、owned terminal 確認 registry、Anthropic/Bedrock terminal witness 與 generation admission 私有 API。
- 舊 `@i-harness/http-transport` 的 `systemFetch` singleton 或 proxy 行為；`fetch` 完全由呼叫端注入。`ModelFetch` 與 Neo `@ih-neo/http-transport` 的 `SystemFetchFunction` 形狀相容。
- 舊 generation control 的弱集合 branding：本套件以**自己的 WeakSet** 建立 `createGenerationControl` / `isGenerationControl`。只有本套件建立的控制才是 owned；任何外形相似的 `{ signal, reserve }` 物件都以 `GENERATION_UNSUPPORTED` 拒絕。`preparedControls` 只驗證 branded control，合併 signal；注入 fetch 的 HTTP terminal 與 fallback client 不支援 generation，遇到 owned control 仍會以 `GENERATION_UNSUPPORTED` 拒絕（與舊 `fetchOverride` 路徑一致）。這是誠實的能力界線，不是 legacy admission 的替代品。
- `prepared.retryPolicy` 使用本套件的 `GenerationRetry` 形狀 `{ mode, maxRetries }`；`wrapPreparedRequest` 不要求 legacy owned terminal。

## 請求資料快照與 canonical JSON

- `snapshotModelData(value, exclude?)`：深層複製一般資料、`Date`、`Uint8Array`（轉為 `Buffer`）與循環參照；保留 `AbortSignal`、函式、`requestScope` 與 owned generation capability 的 identity；可排除指定 key。adapter 在 `prepare` 期間用它固定 request、config 與 callback。
- `stringifyJsonData(value)`：原生 JSON 語意（`undefined` / function / symbol at root 回 `undefined`），adapter 的 wire body 與量測共用同一序列化。
- `canonicalJsonData(value)` / `canonicalJsonFingerprint(value)`：依 key 排序的穩定 JSON／SHA-256，供設定或 evidence 的確定性比較（非 wire 序列化）。
- `projectionFingerprint(value)`：舊 `token-meter` 的順序敏感 SHA-256 指紋；`deepSeekCallFingerprint`、`responsesEndpointFingerprint` 以此為基礎。
- `encodeSdkCommandData(value)`、`encodedProjectionDigest(domain, encoded)`、`semanticProjectionDigest(domain, value)`、`semanticInputIdentity(...)`：v2 投影 tag 編碼與 digest。保留 legacy domain 字串 `i-harness:projection:v2:*` 以維持相同量測向量（這是證據格式相容，不是舊套件依賴）。

## 投影與用量

`ProjectionCounter` 是純 JS／Node 計算，保留 legacy `projected-pricing-v2` 的元件名稱、UTF-8 bytes、CJK 密度 heuristic、image／opaque counter、assistant ordinal 與 semantic unit identity。`input` facts 的 `components`、`units`、`heuristicTokens`、`uncertainties`、`overriddenInputFields`、`coverage` 與 `finish` 欄位都與 `ih-text-model/src/measurement.ts` 所讀相容。`normalizeInputUsage`、`mergeUsageReport`、`hasConflictingUsage` 保留未知與衝突的區分。`describeRouteBudgetCapability` 可供路由 evidence 使用。

## HTTP 注入、錯誤與 SSE

- 注入型別 `ModelFetch(input, init?, beforeTransport?) => Promise<Response>`；**所有** transport 路徑都要求明確 `fetch`。`createPreparedHttpPayload` 在缺少函式時立即 `TypeError`；沒有 process-global fallback。
- 請求 signal 由 `PreparedStreamControl` 合併並傳入 `init.signal`；caller abort 以固定且不含原始 reason 的 `AbortError`（`code: "ABORTED"`）向外傳，transport 或 stream 錯誤則以安全 error 事件回報。`throwIfAborted` / `modelAbortError` 提供同一個安全 abort 形狀。adapter／等待 wrapper 的 deadline 是獨立的 `createWaitingGuard`。
- `SSEParseError`（不保留 payload 文字）、`decodeModelSse`、`readSseBlocks`、`forwardSseEvents`、`parseSseBlock`、`parseSseFrames`：處理 CRLF／CR、多行 data、殘餘末 frame、utf-8 分段；`readSseBlocks(source, signal?)` 與 `decodeModelSse` 在 `complete()`、終端錯誤、提早退出或 signal abort 時取消 owned body reader、移除 listener 並釋放 lock（即使 `reader.read()` 正在等待不相容的 body 也會由 abort 喚醒）。`decodeModelSse` 會以 `normalizeStreamError` 正規化非 abort 的串流 read／parse／decode 例外；只有 package 固定建立的 protocol error 可用 `markSafeModelError` 保留特定固定訊息（例如 adapter 折疊器的 `MALFORMED_RESPONSE` 或 `insufficient_system_resource`），未標記的 raw error message／cause 永不直接輸出。
- `retryErrorCode`、`normalizedCode`、`isModelCapacityError`、`errorChain`、`errorRecord`、`terminalErrorCodes`、`canonicalErrorCodes`、`streamEndedBeforeTerminal`、`describeHttpError`（最多讀 8192 bytes；abort 時取消；error-body 讀取失敗時仍依 status／headers 安全分類）、`describeChatStreamError`、`describeTransportError`（只在內部走 cause chain 分類，輸出固定訊息、canonical code／allowlisted facts、安全 status／retryAfter／capacity 與 fetch proxy/CA 固定提示；**不**把原始 message、stack 或 cause 放進公開 Error）、`normalizeStreamError`、`modelFailureFacts`、`safeModelFailureFacts`、`providerFailureFacts`、`contextMessage`：保留有用的安全分類，同時在 transport／stream 邊界遮罩原始文字與秘密。`describeHttpError` 與 `describeChatStreamError` 的固定訊息也不附帶原始 body 或 provider message。
- `reportStreamActivity(request, kind)`：只回報 payload-free `response-start` / `tool-arguments`，觀察者例外不破壞解析。

## 共用請求與訊息 helper

- `resolvePromptCacheMode(config, intent)`、`validatePromptCacheConfig(value, path?)`。
- `officialXaiRoute(baseUrl)`、`resolveXaiEffort(baseUrl, model, requested, configured)`：只匹配官方 HTTPS `api.x.ai` / `us.api.x.ai`，保留 region；已知 Grok 型號才映射最大 effort，未知值 fail-loud。
- `isOfficialDeepSeekApi(baseUrl)`、`isOfficialOpenAIResponses(baseUrl)`、`responsesEndpoint(baseUrl, subscription)`、`responsesEndpointFingerprint(endpoint, subscription)`（拒絕含 credentials、query、hash 的目的地，回 `null`）。
- `textProtocolToolResult`、`toolResultImageLabel`、`canReplayContinuation`、`replayBlockOrder`、`hasTextAfterTool`、`hasReorderedTools`、`bindVisibleToolIds`、`replayVisibleToolOrder`：工具錯誤前綴、native replay 次序與模型／provider provenance 核對。
- `projectImagesForProvider(messages, vision, signal?)`：text-only 路徑把 image part 轉為 deterministic 文字佔位並遮蔽 tool-role 字串內的 canonical base64；vision 路徑使用 Neo `@ih-neo/image-validation` 的 `validateImage`，非 abort 的 `InvalidImageError` 轉為帶 SHA-256 前綴與原附件保存提示的文字；非 abort 的基礎設施錯誤照常拋出。caller abort（包含 pre-aborted、正在進行 uncached decode 或排隊 validation 期間）一律轉為固定安全 `AbortError`（`name: "AbortError"`、`code: "ABORTED"`、`message: "Model request aborted"`），不保留 `AbortSignal.reason`、原始 reject 值或 cause；原始 messages 不變，圖片數量／bytes 上限為 200 張、200 MiB。
- `validNativeProducerWitness(continuation, visibleText)`、`assertNativeProducerWitnesses(messages, route)`：資料限定的 native producer witness 驗證（Anthropic／Bedrock 封閉形狀、digest 格式、涵蓋順序與原型／accessor 拒絕）；`ProviderContinuation` 的 Anthropic／Bedrock `producerWitness` 型別為公開的 `AnthropicProducerWitnessV1`／`BedrockProducerWitnessV1`。`assertNativeProducerWitnesses` 在 route 入口以固定 `INVALID_ARGUMENT`／`native-replay` final validation error 拒絕無效 metadata，錯誤不帶原始 witness 內容。此 helper 驗證已具體化的 messages；原始 caller 物件入口應使用下方 raw gate。
- `assertNativeRequestIngress(request, route)`：供 protocol adapter 的 `validateBeforeSnapshot` hook 使用的 raw-descriptor native ingress gate。它在**不呼叫任何 getter** 的前提下，以 `Object.getOwnPropertyDescriptor` 與 prototype-chain 查找檢查原始 `request.messages`、messages 陣列每個元素、每則 message 的 `role`／`content`／`providerContinuation`：只接受 own、enumerable、data property（或不存在）；受檢 carrier 的 accessor、繼承而來的 carrier、non-enumerable metadata 與稀疏 messages 陣列都會在快照前以固定 `INVALID_ARGUMENT`／`native-replay` final validation error 拒絕，錯誤不帶 witness 或 getter 值。**完整 continuation 資料圖**以 raw descriptors 遞迴複製並驗證（objects／arrays／entries／nested fields 如 `reasoningBlocks`、`contentOrder`、witness）：每個 own key 必須是字串、enumerable、data property（拒絕 accessor／non-enumerable／symbol）；objects 只接受 plain（`Object.prototype` 或 null）prototype，arrays 只接受 `Array.prototype` 且無 hole／多餘鍵（拒絕 inherited／自訂 prototype／稀疏陣列）；合法 plain／frozen 資料照常接受，循環參照以共享身分安全複製。通過 raw gate 後才以複製的安全資料視圖交給 route 的 `assertNativeProducerWitnesses`：Anthropic 合法純資料 witness 仍接受，Gemini 合法的無 `producerWitness` continuation（例如 `textSignature`）仍接受，Gemini 自有 `producerWitness` 仍拒絕。一般 plain／frozen request 不受影響；與 native carrier 無關的 accessor 不會被讀取或拒絕。此 gate 封閉「第一次讀 getter 回安全值、快照第二次讀回惡意值」的 stateful bypass（含 nested `reasoningBlocks`／`contentOrder` getter），`createWaitingGuard`／`createRetryingClient`／`prepareModelRequest` 會把 adapter 的 hook 在快照前逐層轉送。
- `ANTHROPIC_MAX_TOKENS_FALLBACK`（`128_000`）：Messages 協議在 request 與 route options 皆未提供 `max_tokens` 時使用的舊有預設上限；同時供路由 budget evidence 與 Anthropic adapter 使用。

## 等待與重試 wrapper

- `createWaitingGuard(client, { firstResponseMs, progressMs })`：以 `AbortController` 包裝每次 physical attempt，發出 `activity`（`connecting` / `streaming` / `quiet` / `settled`，含 `waitingFor`、`startedAt`、`lastProgressAt`、`outcome`）；first-response／progress deadline 到期以 `{ code: 'TIMEOUT', phase }` 拒絕；已知 terminal HTTP 提示（`AUTH`、`QUOTA`、`INVALID_ARGUMENT` 的 4xx 非 408/429）可作為失敗訊息；清理 timer、listener、controller 與 iterator。abort 會傳到 signal-aware 的 SSE decoder，因此 pending body reader 會被取消；以 adapter／等待 guard 的 timeout 回歸測試確認。
- `createRetryingClient(client, policy, metadata?)`、`resolveRetryPolicy(config?, path?)`、`backoffDelay(policy, attemptNo)`：只重試模型請求；`retry` 事件的 `waiting` / `attempting` / `recovered`、usage 保留、`retryOutput: 'discard'`、terminal codes 不重試、capacity 等待與 server `retryAfterAt`（>60 秒不重試）皆沿用舊契約。`retainRetryFailure` / `consumeRetryFailure` 以 WeakMap 保留診斷身分。
- wrapper 以 `withPreparedRequests`／`wrapPreparedRequest` 包住 prepared evidence；callback 透過 `preparedControls` 的 flatten／dedup 保持一次呼叫。`withPreparedRequests`、`createWaitingGuard` 與 `createRetryingClient` 會把來源 client 的 `dispose` bind 後以不可變屬性轉送（detached 呼叫仍有效，無 dispose 則不新增）。沒有 passive observation 或 legacy owned-generation admission。

## 可獨立消費的公開型別示例

```ts
import * as wire from '@ih-neo/model-wire'

const request: wire.ModelRequest = {
  messages: [{ role: 'user', content: 'hello' }],
  tools: [],
  systemPrompt: 'You are helpful.',
  signal: new AbortController().signal,
}
const snapshot: wire.ModelRequest = wire.snapshotModelData(request)
const guarded: wire.ModelClient = wire.createWaitingGuard(
  {
    async *stream() {
      yield { type: 'text/chunk', text: 'ok' }
      yield { type: 'end' }
    },
  },
  { firstResponseMs: 1000, progressMs: 1000 },
)
const retrying: wire.ModelClient = wire.createRetryingClient(
  guarded,
  wire.resolveRetryPolicy({ mode: 'normal', maxRetries: 1 }),
)
const prepared = await retrying.prepare!(snapshot)
const facts: wire.PreparedRequestMeasurement = prepared.measurement
const controls: wire.PreparedStreamControl = wire.preparedControls({ signal: request.signal }, {})
for await (const event of prepared.stream(controls)) {
  if (event.type === 'text/chunk') console.log(event.text)
}
void facts
```

## 驗證

- [`test/prepared.test.mjs`](test/prepared.test.mjs)：快照、callback flatten／dedup／隔離、generation WeakSet branding、fallback prepared 與控制轉交、canonical／投影向量、usage 正規化、validation report 與安全失敗 facts。
- [`test/http.test.mjs`](test/http.test.mjs)：SSE framing／取消／abort pending read、圖片 text-only／vision／invalid 投影、prepared payload 真實 bytes 與 payload identity、`withOutputCap` 衍生、final validation、transport／abort／generation 邊界、安全錯誤正規化與 canary 遞迴 redaction（fetch reject／cause、body read、SSE parse、error body 讀取失敗）、SDK estimate、waiting／retry wrapper 與 callback 單次呼叫。
- [`test/entrypoints.test.mjs`](test/entrypoints.test.mjs)：原始 Node 24 載入、建置後 dist 與宣告、依賴僅 Neo `image-validation`、dist 無 `@i-harness/` 匯入。
- [`test/helpers.test.mjs`](test/helpers.test.mjs)：原生 producer witness 的封閉資料驗證、Bedrock 順序覆蓋、route ingress 拒絕（含 nested continuation stateful getter、accessor／inherited／non-enumerable／symbol／稀疏／custom prototype 與 frozen／cyclic 合法資料）、`ANTHROPIC_MAX_TOKENS_FALLBACK`、`validateBeforeSnapshot` 與綁定不可變 `dispose` 經 prepared／waiting／retry wrapper 轉送，以及圖片驗證 caller abort 的安全 `AbortError` 邊界。

所有測試只使用合成密鑰、注入假 fetch 與 loopback／記憶體 Response，不連真實網路。
