# @ih-neo/ih-text-model

將既有 IH 協定套件的公開模型 client 接成 Neo 的 `TextModel`。上層送入 Neo 訊息，下層協定套件負責實際 HTTP 或 SDK 命令。公開文字會逐段交付，工具呼叫、完成與錯誤各有獨立結果。

```js
import { ihTextModel } from '@ih-neo/ih-text-model'

const model = ihTextModel(client)
const outcome = await model.generate(request, text => process.stdout.write(text))
```

第四個參數可提供 `{ namespace, disabled }`。同一工作區及會話的原生請求使用穩定路由 key，每個活回合有獨立的暫態作用域。用量以 `request.onUsage` 傳回實際嘗試。`client` 由主機傳入。供應商專屬的簽章及續接資訊保存在原 adapter 的活回合內。

## 使用者與工具圖片投影

`ihTextModel(client, systemPrompt, loadImage)` 會在 `client.imageInput === true` 且有 `loadImage` 時，把目前使用者輸入與工具結果的 `InputImage` 參照載入為原生圖片內容。工具結果保留原始文字；adapter 依各協議將圖片放在 `tool_result`、`function_call_output`、`functionResponse` 或其後的具名圖片訊息。文字模型、沒有載入器、`imageDelivery: 'reference'`、錯誤結果及逾時／拒絕結果只會看到不含位元組的歷史圖片參照文字。每次請求依「目前輸入、最新工具結果優先」的固定順序套用 200 張與 200 MiB 投影預算，同一 SHA-256 只傳送一次，其餘出現位置標成參照；`imageInputs` 分別回報 `sent`、`references` 與 `unavailable`。模型與歷史中的原始訊息不會被改寫。

## Responses 訂閱的工具參數

當 `client.protocol === 'openai-responses'` 且 `client.billingKind === 'subscription'`，轉接器會將支援的可省略欄位投影為可填 `null` 的必填欄位。交給工具執行和記錄的 `calls[].argumentsJson` 只省略這些欄位的 `null`，保留原本就允許的 `null` 和其他值。

下一步請沿用同一個 adapter、回合、`signal` 和訊息前綴，並傳回上一個工具回覆的 `continuation`。即使 Gateway 沒有原生續接資訊，轉接器也可用這個不透明 handle 在送出時還原各次呼叫的原參數。呼叫順序、ID、名稱或執行參數有變時，沿用 handle 會收到 `MODEL_CONTINUATION_MISMATCH`。本回合省略 handle 時使用公開歷史的參數。Gateway 提供已解析的 `args`，因此重播能保留欄位與 `null`，原始 JSON 的空白及數字寫法則取決於重新序列化的結果。

主機可在第四個參數提供 `subscriptionHistory`，為已完成回合的公開欄位補回已驗證的空值位置。這只適用於啟用提示快取的訂閱主會話。`record(coordinate, entries)` 接收同一批工具呼叫的索引、數字位置、完整工具定義的摘要和內容摘要。主機只應保留已正常完成回合的項目。`lookup(call)` 只能依主機核對過的原呼叫物件查回對應的 `SubscriptionShape`。轉接器重建順序後，會再經同一套規則解碼，確認結果逐字等於原始的公開執行參數。缺失、無法核對或超限時使用公開版本。正在執行的回合仍採用既有的 continuation。

若主機限制請求大小，請同時傳入第四個參數的 `maxRequestBytes` 並使用 `prepare`。補回歷史欄位後若請求超出該值、缺乏所需的位元組數或完整估計超出模型輸入上限，轉接器會在本機以公開的歷史參數重新準備一次。主機仍須核對最後交回的測量並決定是否派送。每次派送只使用選定的一份請求。

## 比對每一步的系統指令

`effectiveInstructions(base, request)` 回傳與 `prepare` 和 `generate` 交給 client 的 `systemPrompt` 逐字相同的字串。比對快取輸入時，`base` 請使用建立 `ihTextModel(client, base)` 時的第二個參數，省略時傳入空字串。每一步都傳入該步的原始請求，也可只傳 `purpose`、`instructions`、`historyWindow` 和 `toolBudgetExhausted`。

一般請求在歷史視窗需要回查時附加封存說明，僅含輸出引用時略過。工具額度用盡時，只有 `systemPrompt` 會追加該步的限制，`baseInstructions` 保留共同前綴。旁問一律使用固定的旁問指令。

## 重試前確認用量

直接呼叫 `generate` 和使用 `prepare` 取得的 handle 都支援選填的 `request.onRetryWait(attempt)`。收到 `retry.phase === 'waiting'` 時，轉接器只傳入剛失敗的請求序號，從 1 起。只有 `attempting` 會遞增序號。省略回呼時沿用原有流程，供應商收到的提示和請求欄位不變。

主機可提供 `request.beforeRetry(nextAttempt)`。供應商交回 `attempting` 後，轉接器先等主機重新核對目前的授權，再遞增序號和讀取下一幀。第二次實際請求傳入 2。停用目標或調低預算後，等待前的核准無法延用。啟用任一檢查後，未收到對應 `waiting` 的重試會以 `MODEL_RETRY_UNCONFIRMED` 停止。

轉接器會等待同步或非同步回呼的結果。

- 完成時沒有回傳值，才發出 `retry-wait` 活動及讀取下一幀。
- 回傳 `false` 代表已確認前次嘗試，但主機拒絕再送出。`generate` 回報 `MODEL_RETRY_DECLINED`。
- 拋錯或 Promise 遭拒代表確認失敗。`generate` 回報 `MODEL_RETRY_UNCONFIRMED`，不附帶原始錯誤。

兩種停止情況都會等串流關閉才回報錯誤，期間不再拉取下一幀。兩個錯誤碼皆可從本套件匯入。確認或關流期間取消時，優先保留 `signal.reason`。設定回呼後，同一個請求物件在執行中重入會收到 `MODEL_STEP_ALREADY_USED`。已派送的 prepared handle 也不能再次使用。

## 回合內更換活躍上下文

`ModelRequest.activeContextEpoch?: number` 是活回合的正安全整數，與 `sessionId`、`inputId`、`start`、`purpose` 及同一個 `signal` 一起識別活躍上下文。省略時沿用原請求格式及回合作用域。主機決定何時遞增 epoch、選取證據和建構新的 `messages`，並於該 epoch 首次生成時省略 `continuation`。Detached 首筆的活躍區段只含中立對話及以文字呈現的證據。沿用的完整歷史由 `historyMessageCount` 標示其訊息數，省略時整個視窗都視為活躍區段。首筆之後可附加此 epoch 的原生工具交換，使用相同 epoch、signal 及未改動的訊息前綴傳回此 epoch 的 handle。

Stateless 路由的 `activeContext.mode` 為 `outputs` 或 `exchanges` 時，可保留完整的標準工具呼叫及結果，並可省略 `activeContextEpoch` 以沿用 wire scope。這類局部投影在沒有 `continuation` 時，無論是否帶 epoch 都會驗證實際 prepared input。一般工具交換由協議 validator 檢查配對。Gateway 的 `validation.native`、簽名字節和不確定性用於核對私有續接與遠端內容。

主機須按實際路由設定 `IhStreamClient.activeContextReset?: 'stateless' | 'request-scope'`。

- `stateless` 適用於每次從送出的完整輸入建立上下文的 client。已確認沒有在請求外隱式續接，且配置沒有額外注入舊輸入、遠端會話或續接 ID，才可使用。保留既有的 wire 路由與快取 affinity。
- `request-scope` 適用於所有可續接的狀態均能以新 scope 隔離的 client。每個 epoch 使用新的 wire `sessionId`、`requestScope.sessionId`、`requestScope.turnId` 和 scope 物件。有 cache namespace 時仍沿用同一個 `promptCache.key`。本機 Gateway 的 Codex Responses 將 `x-codex-turn-state` 存在該 scope 物件，`thread-id` 來自 scope session ID。根請求以快取 key 作為 session affinity，子代理的 session header 隨 thread ID 輪替。
- 省略此欄位代表尚無安全重置的證據。自訂 SDK、可覆寫原生 payload 的設定，以及在這些 scope 之外保留會話的中介層，都由主機確認。Gateway 的公開 Responses 設定可以傳入 `previous_response_id` 或 `conversation`。採用此類設定前，需要有可驗證的重新起始路徑。

`ihTextModel(...)` 回傳 `ActiveContextTextModel`，提供可選的 `activeContextReset` 及 `isContextRejection(cause: unknown): boolean`。有已知 protocol、相符的 opt-in 和 `client.prepare` 時，host/core 可從回傳物件讀到 reset 能力。每個新 epoch 仍須通過首筆的準備驗證。

```ts
import { activeContextResetForGateway } from '@ih-neo/ih-text-model'

// Host 呼叫已知 Gateway factory 後，使用同一條路由的 protocol。
const direct = activeContextResetForGateway({ source: 'direct', protocol })

// Host 使用已驗證的 named profile 綁定。
const named = activeContextResetForGateway({
  source: 'named-profile',
  protocol: bound.protocol,
  budgetBinding: bound.budgetBinding,
})
```

將選出的值放入既有的 `IhStreamClient.activeContextReset`。當呼叫端已確認上述來源及路由設定時，helper 可辨識以下公開 v1 能力。它接受的是已知 factory 的來源宣告或實際 binding 的 budget 資料。任意 client 宣告的 protocol、profile 名稱、model alias 或 token 上限無法提供這項來源證據。配置 headers、外部 proxy 或 SDK 若能在 body 以外續接，主機需先驗證其作用域行為。

| `protocol` | `capability.route` | `packetKind` | `outputParameter` | Reset |
| --- | --- | --- | --- | --- |
| `openai-compatible` | `openai-compatible` | `http-json-body` | `optional` | `stateless` |
| `openai-responses` | `openai-responses` | `http-json-body` | `optional` | `stateless` |
| `anthropic-messages` | `anthropic-messages` | `http-json-body` | `required` | `stateless` |
| `gemini` | `gemini` | `http-json-body` | `optional` | `stateless` |
| `bedrock` | `bedrock` | `sdk-command-estimate` | `optional` | `stateless` |
| `openai-responses` | `openai-responses-subscription` | `http-json-body` | `unsupported` | `request-scope`，named profile |

Named profile 要求 `budgetBinding.version === 1`、`capability.version === 1`，以及 `evidenceId === 'adapter-budget-v1:' + capability.route`。Route、packet kind 和 output parameter 也須與表中數值相符。

首筆的 `prepare()` 及直接 `generate()` 都會驗證同一個 native prepared handle。它要有相符的 v1 measurement 與 final-protocol validation、完整輸入 coverage、無輸入覆寫及無 native replay。只接受 `limit-unverified` 這個 validation gap 和已知的本地圖片計價／輸出下限不確定性。Gateway 會把 Responses 的遠端 ID 及 prompt reference 標成 `remote-input-unavailable`，未知 extra 即使有完整 token coverage 也會留下 `extension-unchecked`。Gemini 的外部 cached content、Bedrock managed prompt ARN、舊 Gateway 缺少報告、無法驗證的 model contract 及新的未知 gap 也會以 `MODEL_ACTIVE_CONTEXT_RESET_UNVERIFIED` 拒絕。Bedrock 的 `additionalModelRequestFields`，包含部分 reasoning 設定，在這版 Gateway 也會標成 extension。

建立 prepared handle 只配置候選 scope。呼叫驗證過的 handle 的 `generate` 開始使用選中的 scope，並使同一回合較舊的 epoch 失效。其他錯誤代碼包括 `MODEL_ACTIVE_CONTEXT_RESET_UNSUPPORTED`、`MODEL_ACTIVE_CONTEXT_EPOCH_INVALID`、`MODEL_ACTIVE_CONTEXT_EPOCH_STALE`、`MODEL_ACTIVE_CONTEXT_WINDOW_INVALID` 及既有的 `MODEL_CONTINUATION_MISMATCH`。

### Messages 和 Gemini 的 v2 payload 證據

對受主機控制的 direct `anthropic-messages` 或 `gemini` factory，可設定 `IhStreamClient.prepareActiveContextReference?: PrepareActiveContextReference`。這個本機 callback 接收 `ActiveContextReferenceRequest`，欄位為 `systemPrompt`、`messages`、`tools`、`signal`，並回傳參考 Gateway handle 的 `{ measurement, validation }`。主機從相同的已核對 model 和公開 factory 建立封閉的參考 client，從本機配置綁定同一個普通輸出 cap 及需要的快取策略。參考 client 使用空憑證、沒有 raw options 或任意 headers、沒有遠端 prompt/cache/continuation、沒有私有推理設定，而且只呼叫 `prepare`。Named profile 缺少獨立可信來源時應省略此 callback。

第一筆比對需要整個 wire projection 都是文字，且以 user 訊息開頭及結尾，結尾可使用主機的 checkpoint nudge。可用的情境包括 `detached`、`exchanges`，以及擴大過預設歷史的首筆請求遭確認拒絕後重新量測的較小版本。這種歷史重送限 `contextRetry: 1`、`activeContextEpoch: 1`，不能有舊 continuation。

後續請求須使用同一個 adapter、回合、`signal`、epoch 及已驗證的歷史切點，保留完整訊息前綴。依照上一筆實際完成的回覆，可接續下列內容。

- 工具回覆須保留 assistant 原文和整批呼叫，依序附上逐一對應的結果，之後可接使用者引導。
- 純文字回答期間收到插話時，核心會在 `steer/applied` 保留前一個回答。轉接器只在收到正常 `end` 且串流成功關閉後，才用公開的 `text/chunk` 依序拼出原文。下一步須逐字帶回這則非空的 assistant 訊息，再接一則或多則非空白的 user 引導。缺漏、改寫、額外的 assistant 或工具訊息，以及帶有私有續接或思考區塊的回覆，都無法透過這條路徑續送。

每一步都要重新比對參考 client 準備的封包。參考請求使用新建的訊息及基本具名 JSON Schema 工具。原請求與參考請求的 `measurement.payloadIdentity` 都須是 v2 `http-json-body`，且完整 JSON 的 ID 和 `packet.bodyBytes` 必須相符。兩邊還須有相符的 route/model、完整的本機輸入、無覆寫及零私有 replay／簽章。相符的 packet 可澄清 Gateway 的 model capability gap 和 Gemini 的工具 schema gap。額外欄位即使產生相同的 gap，也會因 packet 不同而被拒絕。缺少獨立證據時仍會拒絕這類請求。只有原 prepared handle 可以派送一次。詳見[恢復驗收](test/history-retry-reference.test.mjs)。

## 輸出前的輸入長度拒絕

`generate` 與 prepared handle 的 `generate` 都可拋出帶有 `code === MODEL_CONTEXT_REJECTED_BEFORE_OUTPUT` 的 `Error`，並以 `cause` 保留接到的原始錯誤。主機依 `model.isContextRejection(error)` 判斷是否有經驗證的拒絕，再決定是否改用更短的證據視窗。此方法核對套件私有的錯誤物件身分。Wrapper 轉接時應將捕捉到的同一個錯誤物件交給 predicate。供應商自行填入相同的 code、複製的錯誤及重新包裝的錯誤都回傳 `false`。套件使用同一套規則處理 provider error frame 與串流拋出的錯誤。

- OpenAI Responses 與 Chat 相容路由使用精確的 provider input/context code。Gateway 的共用 HTTP 錯誤附有 `httpStatus` 及 `modelFailure`，其中的通用 `CONTEXT_WINDOW_EXCEEDED` 也可能來自文字推斷，因此須另有保留下來的 provider code。
- Anthropic 的 HTTP validation 與 Bedrock 的 SDK validation 須同時保有狀態、validation 身分與超限的輸入 token 數。Anthropic 的 SSE 會保留 `invalid_request_error` 和完整診斷，有完整串流可觀測性時可辨認精確的 `prompt is too long` 數字格式。Bedrock 的串流 `validationException` 沒有同等的結構化狀態和計數。
- Gemini 需有 validation 身分、狀態與超限計數。實測 Gateway 對標準 Gemini HTTP JSON 會保留 HTTP 狀態及數字，卻丟失數值 `error.code` 旁的 RPC `status`。Gemini SSE 也未完整保留原始狀態組合。這些形狀會保留原錯誤。
- 只有完整揭露產出起點的 client 才可設 `reportsAllOutputBeforeError: true`。這涵蓋公開文字、推理、封裝推理和未完成工具呼叫。可用既有的 `reasoning` frame 或 `onStreamActivity('tool-arguments')` 表達尚無可顯示內容的開始。已安裝的 Gateway 0.1.18-rc5 SSE 有在錯誤前暫存、未公開的產出，例如 Responses 的加密 reasoning 和初始工具宣告，適用的證據限於進入生成串流前的結構化拒絕。

可設定 `IH_TEXT_MODEL_FIXTURE_GATEWAY` 為本機 Gateway 根目錄，再執行套件測試。額外的 fixture 會載入公開 adapter，將 HTTP fetch 替換為記憶體回覆，並提供注入式 Bedrock SDK。
