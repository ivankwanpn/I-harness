# @ih-neo/model-usage

彙總、模型、供應商、日期及會話分組若含待確認的重試，會帶有 `pendingRetrySteps`。這是尚無最終收據的請求數，只加總各次已回報的用量。終單核對後就改用終單。

以供應商回報的實際 token 數計算快取命中率。一次模型步驟可以包含多次傳輸嘗試。同一次嘗試內的串流用量以累計值合併，重試另外記錄。可核對的嘗試按輸入 token 加權。缺少分母時仍可顯示已回報的快取讀取量。

```js
import { createUsageSummary } from '@ih-neo/model-usage'
const meter = createUsageSummary()
meter.add({ version: 1, sessionId: 'work', inputId: 'first', start: 2, step: 2,
  purpose: 'turn', outcome: 'end', attempts: [
    { inputTokens: 1000, cacheReadTokens: 750, inputTokenSemantics: 'includes-cache' }
  ] })
console.log(meter.snapshot().cacheHitRate) // 0.75
```

`meteredModel` 能包裝任意 Neo `TextModel`。呼叫端提供 `record` 與 `recordError`。報表含 `knownInputTokens`、`cacheReadTokens`、`cacheMissTokens`、`cacheWriteTokens`、`outputTokens` 與 `totalTokens`，各自附上回報次數。未命中包含新寫入。總 token 只加總同時回報輸入和輸出的嘗試。只準備候選請求時不產生收據。費率、訂閱額度和供應商帳單由各自的產品決定。

`readUsageReceipt` 要求 `attempts` 至少有一項，且每個索引都必須有自己的用量物件。以 `{}` 表示一次未回報用量的嘗試。缺項、`null`、陣列或非物件項目都會在正規化前觸發 `MODEL_USAGE_INVALID`。`createUsageSummary()` 和 `createUsageBreakdown()` 的 `add` 會在更新任何計數前拒絕這類收據。一般終單的物件內若有無效計數，仍會標記 `measurementValidity: 'invalid'`。

## 等待傳輸重試時記錄用量

主機可在 `meteredModel` 選項提供 `recordRetry(observation)`。供應商決定重試後，需在等待或再派送前檢查 `await request.onRetryWait?.(attempt)` 的結果。序號從 1 起，指剛失敗的實體嘗試。

主機可選用 `reserveAttempt(coordinate, signal)`，在第一次呼叫模型及通過重試檢查後，先保存請求座標和從 1 起算的嘗試序號。只準備候選請求時不預留。核對原模型時沿用本次請求的取消訊號。若這個函式回傳解除預留的函式，量測器只會在確認交付前已取消時呼叫它。預留本身無法證明服務已收件或回報用量。

- `recordRetry` 或原請求的 `onRetryWait` 同步或非同步回傳 `false`，表示進度已確認，但主機否決再次派送。供應商收到 `false` 必須停止重試。重複等待同一次嘗試會沿用決定，進度只寫一次。
- 寫入失敗，或已送交確認的嘗試收到矛盾計數，等待回呼會拒絕。供應商須停止重試並回報 `MODEL_RETRY_UNCONFIRMED`。晚到的用量按原嘗試序號核對，重播相同計數不影響下一次嘗試。

重試等待期間，操作者仍可能撤回授權。主機可在 `recordRetry` 之外提供 `beforeRetry(pending)`，讓支援重試閘門的轉接器在下一次送出前重新讀取政策。它會收到同一個請求已封存的計數快照。回傳 `false` 可拒絕重送，不會重寫用量。未能對應已寫入的嘗試序號時，量測器會拒絕核准。

量測器會等供應商關流與進度寫入結束。若只有進度寫入失敗，計數仍一致，就以 `record` 結算已知用量。只準備候選請求、未發生重試或未提供 `recordRetry` 時，不會寫入重試進度。

若封存後的計數發生矛盾，量測器會保留已寫入的前綴，依序用 `recordRetry` 補寫後續由 `onUsage` 實際觀察到、計數無爭議的嘗試，再透過 `recordError` 回報 `MODEL_RETRY_UNCONFIRMED` 和 `retry-pending` 投影。補寫不會呼叫原請求的 `onRetryWait` 或觸發派送。即使供應商回傳成功，也不會推算下一次嘗試、寫入終單或確認輸入比較。

例如第一筆已封存 12 個 token，第二筆已回報 5 個，這時第一筆才收到矛盾計數。主機只需追加第二筆，便能還原 17 個 token 的下限。該步仍計入 `missing`，總數仍為 `null`。若前綴寫入未確認、後續計數無效或補寫失敗，量測器會在缺口處停止追加。補寫失敗的原因保留在 `recordError` 所收錯誤的 `cause` 中。回報的投影含已觀察到的用量，主機能還原的下限以實際寫入的記錄為準。

每次只保存一筆 `RetryUsage`，包含派送時的收據身分、`attempt` 及該次合併後的 `usage`。未回報計數時用 `{}`，明確的零會保留。用 `readRetryUsage` 驗證並選取白名單欄位。進度不含請求原文、憑證、推理文字、`inputComparison` 或先前的嘗試陣列。儲存位置與寫入確認由主機負責。

```js
import { assertRetryPrefix, extendRetryUsage, readRetryUsage } from '@ih-neo/model-usage'

// 從同一請求的逐次記錄還原目前可確認的用量。
let pending
for (const raw of entries) {
  const observation = readRetryUsage(raw)
  pending = extendRetryUsage(pending, observation)
}
if (pending && terminal) assertRetryPrefix(pending, terminal)
const receipt = terminal ?? pending
```

`extendRetryUsage` 從序號 1 依序累積，允許重播計數相同的最新一筆。它與 `assertRetryPrefix` 都核對 `sessionId`、`usageId` 的全部欄位（含 `contextRetry`）、`profile`、`protocol`、`model` 和 `billingKind`。終單必須保留已確認的每次計數。等待時失敗或取消可以等長，成功則必須包含後續嘗試。身分、順序或計數不符時會拋出 `MODEL_USAGE_INVALID`。

只將上例選出的單一收據交給統計器。尚無終單時，`readUsageReceipt` 接受 `outcome: 'retry-pending'` 的投影。`goalUsageAttribution` 將可確認的用量計入 `knownTokens`，該步仍算入 `missing`。即使每次計數都齊全，`complete` 仍為 `false`，`tokens` 仍為 `null`。

## 同時按會話、供應商和日期統計

`createUsageBreakdown()` 每次 `add(receipt, day)` 只驗證一次收據，按 `[sessionId, profile, protocol, model, day]` 累計。記憶體只保留分組資訊和精確計數，不保存收據或各次嘗試。呼叫端提供已驗證的日期字串，日期不明時傳 `null`。套件不讀取時鐘或換算時區。

`add` 會回傳該筆收據的 `cacheMissTokens` 和 `cacheMissReports`。前者為已知未命中量，後者為提供有效計數的嘗試次數。未回報或 Token 計數超過安全整數範圍時，前者是 `null`，可用後者區分兩種情況。只有單筆收據合計超出安全整數範圍時，另附十進位字串 `cacheMissExact`，方便精確排序。費用仍需另行核對計價方式與價目。

```js
import { createUsageBreakdown } from '@ih-neo/model-usage'

const meter = createUsageBreakdown()
for (const { receipt, day } of records) meter.add(receipt, day)
const { usage, sessions, providers, days } = meter.snapshot()
const selected = meter.snapshot((bucket) => bucket.day === '2026-06-02' && bucket.profile === 'east')
const undated = meter.snapshot((bucket) => bucket.day === null)
```

`snapshot(include?)` 省略條件時選取全部分組。有條件時，每個不同的分組只呼叫一次 `include`，回傳 `true` 才計入。套件入口匯出的 `UsageBucket` 是唯讀型別。回呼收到的物件已凍結，只含上述五個欄位，缺少的 profile、protocol 和 model 為 `null`。每次快照都重新合併選中的精確計數，最後才計算命中率和檢查溢出。修改快照不影響後續篩選。

`include` 可以讀取巢狀快照。篩選期間對同一個統計器呼叫 `add` 會拋出 `MODEL_USAGE_REENTRANT_WRITE`。最外層篩選結束後即可再次寫入，即使回呼拋出例外也一樣。

- `usage` 和 `createUsageSummary().snapshot()` 對同一批選中收據的結果相同，包含 `models`。
- `sessions` 每列為 `{ sessionId, usage }`。同一會話跨日期或切換路由仍合併為一列，`usage.models` 依 profile、protocol 和模型名稱區分。
- `providers` 每列為 `{ profile, protocol, usage }`，依 `[profile ?? null, protocol ?? null]` 合計不同模型的用量。
- `days` 每列為 `{ day, usage }`。所有日期不明的收據歸入同一個 `day: null` 分組。

各陣列依分組首次出現的順序排列。`providers` 與 `days` 的 `usage` 只含計數、回報次數和加權命中率，省略 `models`。各組都保留明確回報的零，缺值或加總超出安全整數範圍時該數值為 `null`。

## 同一個 step 的超窗恢復請求

主機確認原請求在輸出前因輸入超窗遭拒，並以較小的已核對視窗在同一個已提交的 turn step 發出另一筆請求時，僅在後一筆請求加上 `contextRetry: 1`。`meteredModel` 的 `generate` 和 `prepare` 都接受此欄位。欄位只適用於 turn（`ModelRequest.purpose` 省略），序號只接受數字 `1`。

`readUsageReceipt` 和 `describeUsageReceipt` 會保留恢復請求上的欄位。`usageId` 對原請求仍回傳 `[inputId, start, step, purpose]` 的 JSON 字串，對恢復請求則在陣列尾端加上 `1`。每份收據各自記錄傳輸嘗試，兩份收據都可加入用量總計。原拒絕若無用量回報，明細為 `missing`、數值為 `null`，總計只加總有回報的數值並保留各項覆蓋次數。

輸入比較依原請求、同一步的恢復請求、下一步的順序推進。`InputCoordinate` 和 `InputComparison.previous` 保留可選的 `contextRetry: 1`。主機可用 `sameInputCoordinate` 核對同一 session 和 purpose 內的精確派送位置，並用 `isInputCoordinateOutOfOrder` 檢查交易順序。`readInputBaseline(value, expectedCoordinate)` 會核對持久 witness 的座標，包括恢復序號。已知有前一筆但 witness 無法核對時，傳 `null` 給 `compareInputBaselines`，可取得 `unavailable` 和 `advance: false`。

`describeCacheEvidence` 會在涉及恢復請求的有效比較中提供 `local.previous`。若標記指出不可能的前序關係，收據讀取和快取明細只保留 `unavailable`。主機仍需依已確認的收據核對上一筆身分。

## Attributing work to one goal

Use `goalUsageAttribution(expectedSteps, receipts)` with the session, input, start, step and purpose actually dispatched. The result includes known tokens, partial attempts, missing steps and an observation ID. The exact total remains null until all requested work has usable receipts. Equal duplicate observations count once, and inconsistent observations fail.

When both the original turn request and its recovery were dispatched, pass both coordinates and include `contextRetry: 1` on the recovery coordinate. Each coordinate counts toward `expectedSteps`. A missing receipt or missing usage for the original request leaves the exact goal total unknown even when recovery usage is available.

Use `describeUsageReceipt` for a per-attempt view with explicit coverage and nullable measurements. `createInputComparisonTracker` compares public Neo messages, tool definitions and instructions within an explicitly supplied scope. Pass it to `meteredModel` through `compareSelectedInput` when those inputs are ready for execution. Only derived counts and change indicators may accompany the receipt. Provider cache tokens remain independent observations. See [cross-process comparisons](BASELINES.md) for the detached keyed witness and [cache evidence](CACHE-EVIDENCE.md) for interpreting receipt coverage. Optional dispatch observers can provide a bounded asynchronous comparison and confirm it after the native receipt is committed.

## Prepared history-window comparison

Create one `createHistoryWindowTracker()` per workspace. From the selected issue callback, such as `beginPreparedInput`, call `tracker.begin(request, { sessionBirth, routeKey, historySource, privacyKey })`. Pass the native birth. The other keys are optional, opaque host evidence. Use the effective `routeKey` already available to the host, including its account or route binding where verified. Forward the matching durable receipt to `ticket.confirm(receipt)`, or call `ticket.abandon()` if the write or confirmation fails. Read the local result from `ticket.comparison`. Keep it separate from the existing v1 `inputComparison` receipt field. Call `clear()` when disposing of the workspace observer.

The tracker compares `messages[historyMessageOffset ?? 0 .. historyMessageCount)`, where `historyMessageCount` is the exclusive end. The selected history can be unwindowed when its boundaries are known. Messages before the offset count toward separate `preamble` evidence. The current exchange is outside the history slice. Both the old and new section sizes count the exact UTF-8 JSON arrays, including delimiters and serialized attachment references. `commonMessages` counts complete, byte-identical leading messages. `commonBytes` includes the opening bracket and separators between matching messages. It includes the closing bracket only when both arrays are identical. Each section's suffix counts describe what remains after that boundary. These are Neo projection bytes.

`kind: 'compared'` provides those counts, a relation (`identical`, `append`, `shorter` or `different`), and change evidence for source, route, summary, fit, epoch, instructions, preamble, tools and privacy. Known changes can coexist with factual local counts. `localFullInputEligibility` is `blocked` when the local evidence rules out using the comparison for full-input continuity, and `unknown` otherwise. The comparison provides no finding about provider cache reuse, partial hits or billed cost.

Summary evidence uses the verified effective record and source cut. Reselecting the same record at a different `selectionVersion` leaves it `same`. A legacy summary with only a matching key stays `unknown` unless both prepared histories witness the exact summary text. The tracker can witness it when the recorded `messageBytes` matches the leading summary assistant message in the dialogue slice. The public result exposes the summary change state only.

Call `begin` for every issued foreground request. Candidates rejected during prepare never enter the tracker. Requests with neither a window nor a history end produce no ticket and invalidate the previous baseline. Non-turn requests leave the tracker alone. Cold start, changed native birth, empty prior history, invalid boundaries and unconfirmed predecessors yield `kind: 'unknown'`. A baseline needs a matching, terminal `end` or `tools` receipt for a single attempt. A failed stream and ambiguous transport retry leave the previous output unknown. The tracker retains one workspace snapshot of packed process-keyed digests and byte lengths in chunks allocated as dense messages are validated. Long histories remain eligible for exact comparison within runtime and safe-integer limits. Sparse or unrepresentable data yields `unknown`. The ticket exposes counts and status only, and the tracker has no persistence or wire hooks.

### Restored protected checkpoints

`restoreHistoryWindowCount(request, evidence)` is a fallback for the existing opt-in protected comparison. Pass `{ verified: true, previousBirth, previousReceipt, previousRange, currentBirth, currentReceipt, live? }` only after the host has verified the protected checkpoint and same workspace and privacy scope. The host must bind `previousRange` to the exact prior receipt, including the context-retry position, and use the current receipt that carries the verified `inputComparison`. Pass the exact live observation as `live` when available. A live `compared` observation takes priority.

`previousRange` is `{ sectionVersion: 2, offset, count }` from the selected prior dispatch. The v1 checkpoint proves a count in its canonical public-message projection. It carries neither the history boundaries nor original serialized bytes, and the comparison alone cannot prove the receipt, birth or privacy binding. The helper requires aligned offsets, a canonical prefix reaching the history start, and matching single-attempt `end` or `tools` receipts for both requests, with the route, instructions and tools verified as unchanged. Aborted current requests, older ranges, unconfirmed checkpoints and missing proof return `undefined`.

The result has `kind: 'restored-count'`, `scope: 'protected-checkpoint'`, `commonMessages`, and `currentCommonJsonBytes`. The byte count is the UTF-8 size of the shared slice as a standalone JSON array on the current side. Canonical message agreement does not establish serialized equality across requests or provide the prior suffix bytes.

A host that has verified a subscription route at dispatch may supply `billingKind: "subscription"` to `meteredModel`. The receipt retains this hint without storing an account or any credentials. Absence leaves the billing kind unspecified. Reading an older receipt does not infer a billing kind.

## OpenAI Responses 影片用量

`videoUsage(response: unknown): ModelTokenUsage` 接受一份 Response。串流時傳入該次請求的最終 Response 物件。即使回應只有讀取呼叫，或後續處理影片時失敗，也應在收到回應時先記下用量。

若 JSON 或 SSE 解析拋出 `VideoResponseError` 且 `error.usage` 有值，請呼叫 `videoUsage(error)`。錯誤本身的 `invalidUsage: true` 會使這次嘗試標記為 `measurementValidity: 'invalid'`，即使過濾後只剩合法計數或空物件 `{}`。只傳 `{ usage: error.usage }` 會遺失此標記。

```js
import { videoUsage } from '@ih-neo/model-usage'

// 在 meteredModel 包裝的轉接器中，attempt 是本步從 1 起算的傳輸嘗試序號。
request.onUsage?.({ attempt, usage: videoUsage(response) })
```

依 [Responses 用量欄位](https://developers.openai.com/api/reference/resources/responses/methods/create) 與[快取指南](https://developers.openai.com/api/docs/guides/prompt-caching)，`input_tokens` 已包含快取讀寫量。

| `response.usage` 欄位 | `ModelTokenUsage` 欄位 |
| --- | --- |
| `input_tokens` | `inputTokens` 原值及 `inputTokenSemantics: 'includes-cache'` |
| `output_tokens` | `outputTokens` |
| `input_tokens_details.cached_tokens` | `cacheReadTokens` |
| `input_tokens_details.cache_write_tokens` | `cacheCreationTokens` |

明確的 0 會保留，缺欄不補值。沒有用量時回傳 `{}`，仍算一次嘗試。`total_tokens`、推理量和不同保存期限的快取寫入明細只供核對。無效計數、快取讀寫合計超過輸入或總數與明細矛盾時會標記 `measurementValidity: 'invalid'`，該次數字不計入統計。

依[影片指南](https://developers.openai.com/api/docs/guides/tools-video-understanding#estimate-cost)，同一回應可含多次讀取。只採用該回應的 `usage` 一次，無需按影格、音訊時長或呼叫數估算。重播舊結果所佔輸入由新回應回報，舊讀取不再入帳。

主機若已核准多步背景審閱（`scopedReview`），可沿用原會話和路由，固定 `purpose: 'review'`、`inputId` 為工作 ID、`start: 1`。每次新派送使用從 1 遞增的 `step`。續讀以 `tools` 結束本步，確認收據並核對剩餘嘗試額度後才送下一步，正常完成以 `end` 結束。

以同一個 `summary = createUsageSummary()` 逐步呼叫 `summary.add(receipt)`，每步只加入一次。同一步的傳輸重試才放在同一份 `attempts` 中。`mergeModelUsage` 只合併同一次嘗試的更新。
