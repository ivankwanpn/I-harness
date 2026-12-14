# @ih-neo/token-meter

保留原生請求的輸入 token 估算分項，核對估算與供應商實報，並在證據齊備時估算下一次請求的輸入。三個函式均為同步 ESM，執行期零依賴。會話、派送、用量正規化及前綴比對由呼叫端負責。

```ts
import {
  sanitizeInputBreakdown,
  compareEstimate,
  projectNextInput,
  type InputSnapshot,
  type InputAnchor,
  type InputContinuity,
} from '@ih-neo/token-meter'
```

## 原生分項與誤差

將原生 measurement 的 `input` 傳給 `sanitizeInputBreakdown(raw)`。它只讀 `coverage` 與下列 `components[name].heuristicTokens`，只輸出公用的 coverage 值、固定的分項名稱及對應數字。計數接受非負安全整數，包含明確的零。

`system`、`toolSchemas`、`visibleText`、`toolArguments`、`toolResults`、`replayedReasoning`、`opaqueContinuation`、`images`、`otherInput`、`framing`。

- `coverage` 保留 `complete`、`incomplete`、`neutral-only`，其他值歸為 `unknown`。
- `missing` 依上述順序列出缺漏或無效的項目。
- `knownSubtotal` 只加總有計數的項目。沒有已知分項時，空集合的小計為零。小計超出安全整數範圍時省略。
- `total` 只在原生資料宣告 `complete`、十項均有效且小計安全時提供。缺漏可由 `missing` 得知，即使來源宣告 `complete`。

```ts
const breakdown = sanitizeInputBreakdown({
  coverage: 'incomplete',
  components: { system: { heuristicTokens: 12 }, images: { heuristicTokens: 0 } },
})
// breakdown.knownSubtotal === 12; breakdown.total === undefined

compareEstimate(90, 100) // { estimated: 90, reported: 100, errorTokens: -10, relativeError: -0.1 }
compareEstimate(9, 0)    // { estimated: 9, reported: 0, errorTokens: 9 }
compareEstimate(null, 0) // { reported: 0 }
```

`compareEstimate(estimated, reported)` 獨立保留兩邊有效的原數。兩邊均有效時，`errorTokens = estimated - reported`。實報大於零時，`relativeError = errorTokens / reported`，例如 `-0.1` 代表低估 10%。缺漏或無效的值以及無法計算的誤差欄位會省略。

## 估算下一次輸入

`projectNextInput(current: InputSnapshot, anchor: InputAnchor | null | undefined, continuity: InputContinuity | null | undefined)` 接受以下證據。

| 參數 | 呼叫端提供的資料 |
| --- | --- |
| `current` | 即將派送的實體請求快照。含 `routeKey`、`estimatorVersion`、`sessionBirth`、`sequence`、`attemptId`、`breakdown`、`hasImages`、`hasOpaqueContinuation`。 |
| `anchor` | 上一次實體請求的 `{ request, report }`。在實際派送時擷取 `request`。從同一次成功結束的請求取得 `report: { attemptId, outcome, inputTokens }`，其中 `outcome` 可為 `end` 或 `tools`。 |
| `continuity` | `{ anchorAttemptId, currentAttemptId, prefix }`。主機確認這一對請求的完整模型可見輸入完全相同時用 `identical`。完整舊前綴原樣保留且只有尾部新增時用 `append-only`。 |

- `routeKey` 辨識實際供應商、協議、模型及有效路由設定。兩端都要有相同的 `routeKey` 和 `estimatorVersion`。身份欄位使用呼叫端的不透明識別碼。
- `sessionBirth` 辨識該會話的出生實例。`sequence` 是該實例內連續的實體派送順序，每次重試和失敗都佔一個位置。每個實體嘗試用不同的 `attemptId`，實報與前綴證據均綁定該 ID。
- `report.inputTokens` 傳單次實體嘗試的完整輸入實報，含快取命中及寫入。接 Neo 時可使用 `@ih-neo/model-usage` 的 `observedInputTokens` 正規化。遇到缺報、無效樣本或來源無法綁定時，省略這個欄位。
- 前綴證據涵蓋實際準備派送的輸入，包括 system、工具定義和其他影響輸入的封裝設定。依完整內容的比對結果建立證據。訊息數、heuristic token 數和協議中立歷史本身不足以證明這個前綴。
- 兩端的圖片與 opaque 續接旗標都須明確為 `false`，對應的兩個估算分項也都須為零。這兩個旗標來自實際請求的內容證據。

成功的回傳為 `{ kind: 'estimate', estimatedInputTokens, deltaTokens }`，其中 `estimatedInputTokens = report.inputTokens + (current.breakdown.total - anchor.request.breakdown.total)`。兩端的 `total` 都要能由分項重算。任一分項縮減、相同前綴的估算數字不一致、證據不足或加法溢位時，回傳 `{ kind: 'unavailable', reason }`，不提供投影值。

**投影僅供估算顯示和診斷。** 供應商實報才可用於計費，硬性拒絕使用已確認的限制與證據。

## 獨立驗證與離線安裝

在套件目錄執行。型別檢查使用開發環境已備妥的 TypeScript。

```sh
npm test
npm run typecheck
npm pack --offline
```

將產出的 `ih-neo-token-meter-0.1.0-dev.0.tgz` 帶到離線專案。以 Node 24 或更新版本安裝，並從 `@ih-neo/token-meter` 匯入。

```sh
npm install --offline ./ih-neo-token-meter-0.1.0-dev.0.tgz
```

## 參考

DSH `da0d984` 的 `packages/llm/token-meter/src` 將分項估算、請求時的用量錨點和派送嘗試結算分開。Pi `582e60b` 的 `packages/coding-agent/src/core/compaction/compaction.ts` 使用最近的有效用量加後續估算，並在較晚的 context edit 或 compaction 後放棄該樣本。此套件採用原生請求的既有估算，以含快取輸入為錨點，並把外推限於已證明保留的前綴。
