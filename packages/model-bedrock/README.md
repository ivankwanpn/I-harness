# @ih-neo/model-bedrock

Neo 自有的 AWS Bedrock ConverseStream 協議 adapter。它在 `@ih-neo/model-wire` 的公開契約上移植舊 `@i-harness/llm-bedrock` 的請求、原生續寫、串流、驗證與 prepared evidence 行為，並以真正的 `@aws-sdk/client-bedrock-runtime` 建立 production client，或接受注入的假 runtime 作離線測試。

**交付狀態（2026-12-17，P5 Bedrock production 接線完成）：** 此套件可獨立建置、測試、打包與從公開入口消費；套件數 **80**、workspace manifests **82**。**已接入 `local-session` production**：`legacy-model-bridge.mjs` 只映射 `BedrockConfig` 欄位（`model`／`providerId`／`executionIdentity`／`options`／`inputModalities`／`region`／`profile`／`runtimeOptions`）並以真正 AWS SDK 建立 client，direct `bedrock` 路由也使用本套件，兩者都不注入 host `systemFetch`／global fetch。舊 `llm-bedrock` 已退出 `runtimeEntries`／`protocolAdapters` 並列入 `retiredEntryIds`，legacy debt **2→1**；P5 Responses production 接線再以 Neo `@ih-neo/model-openai-responses` 退役 `llm-openai` 後降至 **0**，registry `entries`、`runtimeEntries`、`protocolAdapters` 為空，production 不載入任何 legacy adapter。依 baseline 重算的歷史閉包仍列舊 `llm-openai`／`llm-seam`／`core-session`／`http-transport`／`image-validation`／`token-meter` 共 **6 個 legacy 元件**，但僅為 archived 原始碼／舊 gateway fixture，未刪除、無 production caller，待 dormant P6 清理。host-owned SDK lifecycle 已端到端接線：builder／bridge waiting-retry wrapper／`model-runtime` binding／`selectModel` facade 皆轉送不可變 `dispose`，binding 於 rebuild 安全等待 in-flight stream 並 dispose 舊 generation，facade 每次操作完成／error／abort／retry 最終結束／abandon 自動 finalize，後續操作重建新 owner 而不重用已 disposed SDK；model-work／workflows／session 明確 dispose 丟棄、背景與路由 proof client。舊 gateway／`.tmp/gateway` 與 baseline 僅作為唯讀 oracle，不被套件 import 或當作 runtime 依賴。

## 安裝、建置與入口

```powershell
pnpm --filter @ih-neo/model-bedrock build
pnpm --filter @ih-neo/model-bedrock test
```

工作區從 `src/index.ts` 載入（Node 24 型別剝除模式可直接執行）；發佈入口為 `dist/index.js` 與 `dist/index.d.ts`，慣例為 `private: true`、`0.1.0-dev.0`、ESM、`engines.node >= 24`。

直接依賴：

- `@ih-neo/model-wire: workspace:*` — 共用型別、prepared evidence、投影、正規化、原生 witness gate 與安全錯誤分類。
- `@aws-sdk/client-bedrock-runtime: 3.1123.0` — 真正的 AWS SDK（`BedrockRuntimeClient`、`ConverseStreamCommand`、EventStream 解碼）。精確版本對齊本機 pnpm store 已快取版本與舊 gateway oracle 的 3.1123.0；宣告為一般 dependency，**不是** inject／global，也不使用舊 gateway 的 `node_modules`。離線以 store 快取與 `--frozen-lockfile` 安裝。

```ts
import { createBedrockClient, resolveBedrockRegion, translateReasoning } from '@ih-neo/model-bedrock'
import type { BedrockConfig, BedrockRuntimeFace, BedrockReasoningFields } from '@ih-neo/model-bedrock'

const client = createBedrockClient({ model: 'anthropic.claude-sonnet-4-6', region: 'us-east-1' })
// 測試可注入 fake runtime：{ send(command, options): Promise<{ stream: AsyncIterable<member> }>, destroy() {} }
```

## 公開契約

- `createBedrockClient(config, runtime?) => ModelClient`：沒有 `runtime` 時用 `runtimeOptions`（`credentials`／`endpoint`／`requestHandler`）、`region`、`profile` 建構真正的 `BedrockRuntimeClient`；`region` 鏈為 `config.region → AWS_REGION → AWS_DEFAULT_REGION → us-east-1`，`profile` 原樣交給 SDK 憑證鏈，`maxAttempts: 1`，並安裝 request-local `generationHandlerExtension()`。有 `runtime` 時不建立 SDK client、不解析憑證／端點，也不呼叫 global fetch。
- `BedrockConfig`：`model`（必填）、`providerId`、`region`、`profile`、`options`（額外參數 → `additionalModelRequestFields`）、`inputModalities`、`executionIdentity`、`runtimeOptions`。
- `BedrockRuntimeFace`：`Pick<BedrockRuntimeClient, 'send' | 'destroy'>`。adapter 只呼叫 `send`；注入的 runtime 由呼叫端擁有，adapter 永不呼叫其 `destroy`。`createBedrockClient` 一律暴露不可列舉、唯讀、不可重設的冪等 `dispose(): Promise<void>`：呼叫時只 `destroy` adapter 自己以 `runtimeOptions` 建構的真正 `BedrockRuntimeClient`（呼叫一次，重複呼叫為 no-op）；注入 runtime 路徑為安全 no-op。**production 主機已在每次使用後自動／明確呼叫 `dispose()`**：`model-wire` 與 local-session bridge 的 waiting／retry wrapper、`model-runtime` binding 與 `selectModel` facade 皆以綁定不可變屬性轉送；binding 追蹤 in-flight stream 與 rebuild generation，facade 每次選定操作（normal／error／abort／retry 完成／withOutputCap／多次 stream）自動 finalize，後續操作建立新 owner，未串流的 inspection／被丟棄 client 由下一次操作或 facade 的冪等 `dispose()` 回收。
- `BedrockReasoningFields`、`translateReasoning(model, effort)`：Claude 4.6+ 使用 `thinking: {type:'adaptive'}` + `output_config.effort`；Claude 舊代使用 `thinking: {type:'enabled', budget_tokens:N}`；Nova 使用 `reasoningConfig.maxReasoningEffort`；`off`／未指定回 `undefined`；未知家族在本地拋錯。保留舊實作的 generation regex（含 dated `claude-...-4-2025...` 被歸為 adaptive 的既有行為），以維持 oracle 對等。
- `resolveBedrockRegion(region, env)`：純函式區域鏈。
- `ModelClient` 上的 `validateBeforeSnapshot`（不可列舉、唯讀、不可重設）在 wrapper 快照前呼叫 `model-wire` 的 `assertNativeRequestIngress(request, 'bedrock')`；`executionIdentity` 於設定時以可列舉、唯讀、不可重設的 descriptor 暴露（與其他 Neo adapter 相同）。

## 協議行為

- **請求**：Converse `modelId`、系統訊息（非空白才送）、`messages`、`toolConfig`、`additionalModelRequestFields`、`inferenceConfig.maxTokens`。M14/M15 的 text-only 路徑在送往 wire 前投影 images 為文字佔位並遮蔽 tool-role 字串內的 canonical base64；vision 路徑用 Neo `@ih-neo/image-validation` 驗證，無效圖片降級為有界文字佔位。
- **訊息／工具／圖片**：assistant `toolCalls` → `toolUse`；tool result 合法 JSON 物件 → `{json}`，其餘 → `{text}`；custom endpoint（非 native）把 `isError` 以 `{json:{isError:true}}` annotation 表示、把 tool result images 移到 label + user image companion，並在必要時加 adapter representation 文字；native endpoint 的官方模型表才啟用 `status:'error'` 與 tool-result 內圖片。
- **推理**：request-level `reasoningEffort` 覆蓋 `config.options`；legacy enabled thinking 的預設輸出上限為 8192 且須 >1024；`capBody` 依 effort 重算 `budget_tokens` 與 `maxTokens`；`outputFacts` 回報真實 cap／minimumCap／reasoningBudget／source。
- **原生續寫與 raw ingress**：`providerContinuation.kind==='bedrock'` 的 reasoning blocks（含紅化內容）依 `contentOrder` 與目前 toolCalls 重建，並在 model/provider 不符時回退；closed data-only `producerWitness`（v1：`messagesPrefixId`、`inputSurfaceId`、`callsId`、`callCount`）由 `converseInputWitness`／`completeConverseWitness` 計算，最終驗證比對前綴、surface、calls 與 replay bytes，回報 `preserved`／`unverified`／`incompatible`。`model-wire` 的 `assertNativeRequestIngress` 在快照前以 raw descriptors 遞迴檢查並複製整個 continuation 資料圖（含 `reasoningBlocks`／`contentOrder`／entries／nested objects 與 arrays）：不呼叫任何 getter、不讀 inherited carrier；accessor、繼承欄位、non-enumerable、symbol key、稀疏陣列、自訂 prototype 一律固定 `INVALID_ARGUMENT`／`native-replay` 拒絕。plain／frozen 資料照常接受，循環參照以共享身分安全複製；因此 stateful nested getter 無法在驗證與快照間切換 signed／empty blocks。
- **串流**：ConverseStream members 折疊為 `reasoning`／`text/chunk`／`tool_call`／`usage`／`end`／`error`；tool arguments 分段累積並在 block stop 解析；`max_tokens`／`model_context_window_exceeded` → `truncated:true`，`guardrail_intervened`／`content_filtered` → `refused:true`，各自獨立；`malformed_model_output`／`malformed_tool_use` 與未完成／重用 tool block 為固定安全錯誤；missing `messageStop` → `TRANSPORT` error。metadata usage 在 `messageStop` 後仍保留並映射（cacheDetails TTL 聚合、invalid counters、`inputTokenSemantics:'excludes-cache'`）。成功串流可產生含 reasoning blocks／contentOrder／producerWitness 的 continuation。stream acquisition（`output.stream` getter／`Symbol.asyncIterator` factory）與 fold 建立都在安全 try 邊界內；getter／factory 的原始錯誤（含 message／cause／headers／body）不會外洩，正規化為固定安全 transport error event。
- **Prepared evidence**：`createPreparedPayload({kind:'sdk-command-estimate', ...})`，`measurement.packet.sizeKind`／`payloadIdentity.kind` 為誠實的 `sdk-command-estimate`，`sdkCommandBytesEstimate` 是 `encodeSdkCommandData` 的長度估計而非 HTTP bytes；`bodyBytes` 不存在。`withOutputCap` 從原始 command 快照衍生、重新驗證與計量，不 mutate 原件。
- **驗證**：`validationCollector('bedrock')`／`bedrockValidator` 產生 `bedrock-v1` final-protocol 報告；content 驗證 Converse messages、tool ids／groups、圖片格式／bytes／media limits、reasoning replay 形狀；native 驗證 replay 與 witness；generation 驗證 maxTokens、temperature/topP、stopSequences 與 native endpoint 的 extended-thinking minimum cap。`textOutput` 觀察 `output_config.format.type==='json_schema'`（structured-output blocked）、forced-tool、未知選項。
- **執行、取消與資源生命週期**：注入 runtime 路徑在送 `ConverseStreamCommand` 前呼叫 `execution.reserve()`／confirm（並拒絕帶 `generation` 的能力，與舊 `fetchOverride`／injected 路徑一致），把 `abortSignal` 放入 send options。真實 SDK 路徑以 request-local symbol 隨 options 傳遞 before-issue callback；`generationHandlerExtension` 包裝 SDK HTTP handler，在實際 `target.handle` 之前才 `reserve`／confirm（帶 `executionIdentity`），已 abort 時不送出；payloadKind 為 `sdk-command-estimate`。stream 讀取以 abort-aware race 關閉 iterator；`close()` 為冪等並共享同一 promise，正常完成、提早退出、error、abort 都會 **await** `iterator.return()` 完成後才讓 generator 結束／拋出／送出終端事件，沒有 fire-and-forget。主機須呼叫 `client.dispose()` 釋放 adapter 自建的 SDK client（含透過 guarded／retrying wrapper 呼叫）；注入 runtime 永不 destroy。
- **安全錯誤**：SDK send rejection、broken stream read 以 `describeTransportError(..., {remediation:'none'})` 正規化；provider stream exception 以 `normalizeStreamError` 正規化，只留 canonical code／allowlisted facts／固定訊息，不回傳原始 message、cause、stack、headers、body 或憑證。caller abort（prepare 前、send 中、stream 等待中）一律固定 `AbortError`／`code:'ABORTED'`，不保留 caller reason。驗證錯誤不重述原始 witness／工具名稱內容。

## 與舊 `llm-bedrock` 的差異與刻意省略

- **未移植 legacy owned-terminal／passive-observation branding**：舊 `createBedrockTerminalPayload` 使用 `llm-seam` 私有 owned terminal、owner-confirmation registry 與 passive execution；Neo `model-wire` 已明確省略這些私有 API（見其 README）。`model-bedrock` 直接使用公開 `createPreparedPayload`，不偽造 owned 或 passive evidence。真實 SDK 路徑仍以公開 `PreparedExecutionContext` 完成 generation reserve／confirm；`retryPolicy` 為 `{mode:'off',maxRetries:0}`，Neo wrapper 不要求 owned terminal。
- **provider stream exception 正規化**：舊 fold 把 stream exception 的 message 原文放進 error；Neo 版本改走 `markSafeModelError`／`normalizeStreamError`，因此此錯誤路徑不是逐 byte 舊向量，而是有意的安全強化；其餘 11 組凍結 legacy oracle 向量（命令、body、events、validation、measurement、capped）皆完全相符。
- **無 global fetch fallback**：Bedrock 經 AWS SDK／注入 runtime，不使用 `fetch`；套件不解析 process-global fetch。
- **無新 auth／provider 廣度**：只用既有 AWS SDK credential chain API（`runtimeOptions.credentials`、`profile`、env／shared config）；沒有自製憑證流程或新 provider 模式。
- **生命週期差異**：舊 `ModelClient` 沒有 dispose，舊 adapter 不釋放自建 SDK client；Neo `ModelClient` 增加可選 `dispose?(): Promise<void> | void`，Bedrock client 實作冪等 `dispose()` 並只 destroy adapter 自有 SDK client；注入 runtime 仍永不 destroy。`translateReasoning` 的 dated 4.x adaptive 分類保留以維持 parity。**production `local-session` bridge／`model-runtime` binding／`selectModel` facade 已轉送並實際呼叫 dispose**（見上與 [neo-bedrock-wiring.test.mjs](../local-session/test/neo-bedrock-wiring.test.mjs)、[model-runtime lifecycle.test.mjs](../model-runtime/test/lifecycle.test.mjs)）；只有 adapter 自建真正 SDK 會 destroy，caller 注入 runtime 永不 destroy。

## 驗證

- [`test/request.test.mjs`](test/request.test.mjs)：11 組凍結 legacy gateway oracle 向量（`text-basic`、`tools-reasoning-native`、`legacy-thinking-cap`、`nova-tool-images`、`text-only-image-projection`、`interleaved-tools-order`、`truncated`、`refused`、`malformed-tool-args`、`missing-terminal`、`native-replay`），以及 region／reasoning helper、body／圖片／工具／native replay／投影計量與 usage 測試。
- [`test/validation.test.mjs`](test/validation.test.mjs)：final-protocol 報告、textOutput、工具與輸出上限、media limit、native replay／witness 拒絕與 canary、cap 衍生與錯誤訊息不重述原文。
- [`test/client.test.mjs`](test/client.test.mjs)：注入 fake runtime（無 fetch／無網路）、快照與 callback 順序、確認 identity、generation 拒絕、stream fold／終端 flags／例外正規化、stream getter／iterator factory 取得錯誤遮罩（raw／guarded／retrying）、send 錯誤分類與遞迴 canary redaction、waiting／retry wrapper。
- [`test/lifecycle.test.mjs`](test/lifecycle.test.mjs)：不可變冪等 `dispose` 經 raw／guarded／retrying wrapper 轉送且不 destroy 注入 runtime；`iterator.return` 共享 promise 與 awaited cleanup（提早退出、讀取錯誤、caller abort、正常 terminal end 完成前）。
- [`test/real-sdk.test.mjs`](test/real-sdk.test.mjs)：真正 AWS SDK ＋ fake `requestHandler`（離線、無真實憑證）：簽署 ConverseStream、`maxAttempts=1`、EventStream 解碼、env region ＋ profile 憑證檔、endpoint／nativeEndpoint capability 差異、官方 thinking minimum cap、generation before issue 順序與 unsent settle、真實 SDK abort／modeled HTTP error 遮罩、`dispose()` 只 destroy adapter 自建 SDK 一次並經 wrapper 轉送。
- [`test/ingress.test.mjs`](test/ingress.test.mjs)：raw／guarded／retrying 的不可列舉唯讀 hook、accessor／inherited／non-enumerable／非封閉／缺失 witness 拒絕、合法 witness through wrappers、stateful `providerContinuation`／`messages`／nested `reasoningBlocks`／`contentOrder` getter 不讀取且 fetch0。
- [`test/entrypoints.test.mjs`](test/entrypoints.test.mjs)：raw Node 24 載入、dist 與宣告、依賴清單、dist 無舊 `@i-harness/`。[`local-session/test/types/model-bedrock/compat.test.mjs`](../local-session/test/types/model-bedrock/compat.test.mjs)＋[`runtime-compat.mts`](../local-session/test/types/model-bedrock/runtime-compat.mts)：跨套件型別 fixture 由 consumer 端 `local-session` 擁有（adapter 不宣告 `ih-text-model`／`model-runtime` 相依），驗證 raw／guarded／retrying client 與 `BuildModelClient` 可賦值 `ModelClient`／`model-runtime`／`ih-text-model`。
- [`local-session/test/neo-bedrock-wiring.test.mjs`](../local-session/test/neo-bedrock-wiring.test.mjs)（18 例）與 [`model-runtime/test/lifecycle.test.mjs`](../model-runtime/test/lifecycle.test.mjs)（10 例）：真正 AWS SDK ＋ mock `requestHandler` 與 direct loopback HTTP/2 驗證 profile／bridge／direct mapping、`sdk-command-estimate`、stream events／usage、raw native witness stateful getter 拒絕、safe SDK error／abort、normal／error／abort／abandon／withOutputCap／retry／rebuild disposal 各一次、注入 runtime 不 destroy、binding rebuild/in-flight／reacquire race 安全、partial identity 與 API-key 固定路由重取、facade active stream dispose 等待，以及 model-work background review／stage failure／abort-before-launch／no-runner 與 workflow step owner 清理。

所有測試只使用合成資料、注入 fake runtime 或真正 SDK 的 mock `requestHandler`；不連真實 AWS 端點、不解析真實憑證、不使用舊 `@i-harness/*` 套件。
