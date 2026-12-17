# @ih-neo/compaction

Neo 的訊息層上下文壓縮套件，依 DSH `compaction-basic` 的策略重寫：壓力門檻與近期保留量隨路由模型容量縮放，切點可落在回合同一則訊息之後並對齊工具呼叫／結果配對，摘要紀錄與既有歷史綁定且可增量延伸。僅依賴 `@ih-neo/contracts` 的公開型別，不呼叫模型、不存取檔案。

## 設定

在套件目錄執行 `npm pack`，於另一個專案 `npm install /path/to/ih-neo-compaction-0.1.0-dev.0.tgz`，再從 `@ih-neo/compaction` 匯入。打包產物包含 ESM 與 TypeScript 宣告。套件目錄執行 `npm test` 可跑內建測試。

## 使用範例

```ts
import {
  DEFAULT_COMPACTION_POLICY,
  prepareCompaction,
  prepareHistorySummary,
  resolveCompactionBudgetForCapacity,
  shouldCompact,
} from '@ih-neo/compaction'

const budget = resolveCompactionBudgetForCapacity(DEFAULT_COMPACTION_POLICY, {
  contextWindow: 1_048_576,
  reservedCompletionTokens: 16_000,
})

if (shouldCompact(contextTokens, budget)) {
  const selection = prepareCompaction({
    sessionId,
    completed: turns, // CompletedTurn[]
    retainTokens: budget.retainTokens,
  })
  if (selection) {
    const prepared = prepareHistorySummary({
      sessionId,
      sessionBirth: birth,
      completed: turns,
      through: selection.through,
      recipeId: 'my-summary-recipe',
    })
    const result = await prepared.generate({
      summarize: async ({ transcriptJson, signal }) => {
        // 將 transcriptJson 交給模型；失敗或未完整時回傳 { complete: false }。
        void [transcriptJson, signal]
        return { complete: true, text: '...' }
      },
    })
  }
}
```

## 契約

- `DEFAULT_COMPACTION_POLICY`：`enabled: true`、`thresholdRatio: 0.8`、`headroomTokens: 65_536`、`retainRatio: 0.16`、`maxSummaryTokens: 20_000`。`resolveCompactionBudget()` 以 `messageBudget = contextWindow − reservedCompletionTokens` 計算 `thresholdTokens = floor(min(contextWindow × thresholdRatio, messageBudget − headroomTokens))` 與 `retainTokens = floor(messageBudget × retainRatio)`（明確的 `retainTokens` 覆寫比例）；有效的 `retainTokens` 不得大於等於門檻。`retainRatio < thresholdRatio` 只在未提供 `retainTokens`、實際使用比例時驗證。`resolveCompactionBudgetForCapacity()` 以同一 `messageBudget` 計算 `headroomTokens = min(policy.headroomTokens, messageBudget − ceil(messageBudget × thresholdRatio))`：固定 headroom 會把門檻壓到低於訊息預算乘 `thresholdRatio` 時即縮小 headroom，保留輸出會從訊息預算扣除，壓力門檻仍為 `floor(min(contextWindow × thresholdRatio, messageBudget − headroomTokens))`；縮放區間的壓力預算為 `ceil(messageBudget × thresholdRatio)`，因此不再有小型視窗的拋錯帶或門檻懸崖（預設無保留輸出時縮放區間門檻為訊息預算的 80%）。`shouldCompact(contextTokens, budget)` 在達到門檻且政策啟用時為真。
- `completedSurface(completed)` 將已完成回合攤平成一則一則訊息，每筆保有 `turnIndex`、`messageIndex`、原 revision 與公開訊息；會先驗證每回合以 user 開始、以無工具呼叫的 assistant 結束，且工具呼叫與結果配對完整。`validateCompletedTurn(s)`、`estimateTokens`（chars/4；圖片以 `IMAGE_TOKEN_ESTIMATE = 1200` tokens 計）、`estimateConversationTokens`、`estimateTurnTokens` 為公開輔助。
- `turnBoundary(turn)` 與 `messageBoundary(turn, messageIndex?)` 產生 `{ sourceSessionId?, inputId, end, messageIndex? }`；`messageIndex` 只在切點落在回合最後一則訊息之前時出現，代表該回合第 0..messageIndex 則訊息被涵蓋。`boundaryToFlatIndex` 定位被涵蓋的最後一則訊息，`firstKeptAfter` 與 `suffixTurnsFrom` 由切點還原保留尾段（可從單一回合中途開始）。
- `toolPairingBalancedBefore(surface, index)`／`toolPairingBalancedAfter(surface, index)` 檢查切點兩側沒有未配對的工具呼叫；`prepareCompaction({ sessionId, completed, retainTokens, previous? })` 由最新訊息往回累積至保留量，再往左對齊至工具平衡邊界。`previous` 為上次的 `{ summary, through }`：只摘要上次切點後的新訊息，並把舊摘要計入邏輯表面。保留量為 0 時只保留最後一則訊息（手動 `/compact` 使用），全部內容都放得進保留量時回傳 `undefined`。
- `applyCompaction(completed, { summary, through }, sessionId)` 將涵蓋區段換成一則帶 `CHECKPOINT_PREAMBLE` 與 `<compacted-summary>` 標籤的 user 訊息，後接切點後的原文訊息；找不到切點時回傳 `undefined`。
- `DEFAULT_TOOL_RESULT_PRUNING`：`thresholdChars: 8_192`、`headChars: 4_096`、`tailChars: 1_024`。`pruneToolResultText` 以 Unicode code point 切出首尾並插入 `TOOL_RESULT_PRUNE_MARKER`，未超限回傳 `undefined`；`pruneToolResults` 只更換 tool 訊息的內容並回報 `pruned` 與 `charsRemoved`。`resolveToolResultPruningPolicy` 拒絕未知設定與無法容納首尾加標記的門檻。
- `summaryInstructions(limit?, automatic?, instructions?)`：DSH 的 `CONTEXT CHECKPOINT COMPACTION` 指示，可加 UTF-8 位元組上限與 `Additional focus`；`serializeConversation(messages, policy?)` 將公開訊息轉成 `[User]`／`[Assistant]`／`[Assistant tool calls]`／`[Tool result]` 文字，過大工具結果使用上述 pruner 縮短；`summaryTranscriptPrompt(transcriptJson)` 還原完整或增量 transcript（`historical-transcript`／`historical-transcript-delta`），增量格式帶 `<previous-summary>`。`compactionSummaryMessage(summary)` 產生模型訊息。
- `prepareHistorySummary`／`prepareIncrementalHistorySummary` 以 `capturePrefix` 擷取 `through` 涵蓋的完整或部分回合（部分回合只取 0..messageIndex 並標記 `partial`），形成含 SHA-256 的不可變摘要紀錄；`generate({ summarize, cache?, signal? })` 先讀快取、呼叫 `summarize({ source, recipeId, maxSummaryBytes?, transcriptJson, signal })`，再於快取條件成立時發布。`restore(record)` 核對紀錄與目前前綴，任一不符回傳 `undefined`。`rebindHistoricalSummary({ record, sessionId, oldBirth, newBirth, originalTurns, relocatedTurns })` 在搬遷後核對來源並重新綁定出生識別，失敗回傳 `undefined`。

## 限制

- 摘要品質取決於呼叫端選用的模型；本套件只決定哪些訊息被涵蓋、保存原文尾段並核對摘要紀錄，不產生摘要文字。
- 單一不可分割的訊息或工具交換若自身超過保留預算，切點只會落在其前方；沒有更早的平衡切點時不壓縮（回傳 `undefined`）。摘要呼叫端可先以 `pruneToolResults` 縮短大型工具結果。
- 訊息 token 估算固定使用 chars/4 與圖片常數，只用於切點與保留量決策，不是供應商計費或精確 tokenizer。
- 切點一旦套用，舊的供應商前綴快取自摘要位置起失效；摘要紀錄保存原文字與切點供還原或查核，但本套件不提供跨會話的檔案格式遷移。
