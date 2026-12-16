# @ih-neo/compaction

針對 Neo 已完成回合的上下文壓縮策略。它只依賴 `@ih-neo/contracts` 的公開型別，不連線、不讀寫檔案、也不直接呼叫模型；主機提供模型摘要 callback 與儲存方式。

這個套件的基準是 `D:\ih-reference-project\pi-1.7.0` 的 compaction。選擇它是因為它是最新的穩定發佈版本（v1.7.0），而且壓縮流程是純函式、文件與測試完整、沒有背景預生成或快取推算。這是一份簡化移植：只保留門檻判斷、近期回合保留、切點、序列化及結構化摘要；不包含 Pi 的 split-turn、branch summarization、extension hook 或檔案操作追蹤。

## 使用方式

```ts
import {
  DEFAULT_COMPACTION_SETTINGS,
  compact,
  prepareCompaction,
  shouldCompact,
  turnBoundary,
} from '@ih-neo/compaction'

// completed = 本次會話已提交的 CompletedTurn[]，依對話順序排列。
if (shouldCompact(contextTokens, contextWindow, DEFAULT_COMPACTION_SETTINGS)) {
  const preparation = prepareCompaction({
    completed,
    settings: DEFAULT_COMPACTION_SETTINGS,
    previous: savedCheckpoint, // { summary, firstKept }
  })

  if (preparation) {
    const result = await compact(preparation, {
      signal,
      summarize: async (request) => {
        // request.system 放進 instructions，request.prompt 放進一則 user 訊息。
        // 回傳完整摘要文字；未完成時回傳 undefined。
        return model.summarize(request)
      },
    })

    // 保存 result.summary、result.firstKept、result.tokensBefore 及 result.coveredTurns。
  }
}
```

## 公開 API

- `DEFAULT_COMPACTION_SETTINGS` — `enabled: true`、`reserveTokens: 16384`、`keepRecentTokens: 20000`，與 Pi 1.7.0 的預設值一致。
- `compactionThreshold(contextWindow, settings)`、`shouldCompact(contextTokens, contextWindow, settings)` — 只有在 `contextTokens > contextWindow - reserveTokens` 且 `enabled` 時為 true。`contextTokens` 應使用供應商實報或呼叫端量測值。
- `estimateTokens(message)`、`estimateTurnTokens(turn)`、`estimateConversationTokens(messages)` — 本機 chars/4 估算；一個圖片以 `IMAGE_TOKEN_ESTIMATE = 1200` 計。這些數字只用來決定切點，不是帳單數字。
- `findCutPoint(turns, keepRecentTokens, startIndex?)` — 由最新回合往前累加，回傳第一個原樣保留的回合索引 `firstKeptIndex`。切點只在完整回合邊界，因此工具呼叫與結果不會被拆開。`startIndex` 可略過上一次壓縮已摘要的回合。
- `prepareCompaction({ completed, settings?, previous? })` — 計算本次要摘要的回合與訊息。若全部回合已裝得下 `keepRecentTokens`，或上次切點之後沒有新的前綴可摘要，回傳 `undefined`。有 `previous` 時，只會摘要上次 `firstKept` 之後到新切點之前的回合，並把 `previous.summary` 交給更新提示；上次已摘要過的回合不會重新送出。
- `serializeConversation(messages)` — 轉成 `[User]:`、`[Assistant]:`、`[Assistant tool calls]:`、`[Tool result]:` 文字。工具結果超過 2000 個 UTF-16 code units 會截斷並標明截去數量；不更動代理對。
- `buildCompactionSummaryRequest(preparation, { signal, customInstructions? })` — 產生 `{ system, prompt, transcript, previousSummary?, customInstructions?, signal }`。首次與增量更新使用不同的結構化摘要提示（Goal / Constraints & Preferences / Progress / Key Decisions / Next Steps / Critical Context）。
- `compact(preparation, { summarize, signal, customInstructions? })` — 呼叫注入的 `summarize(request)`；`signal` 在呼叫前後都會核對。摘要未完成（`undefined`）回傳 `COMPACTION_SUMMARY_INCOMPLETE`，空白摘要回傳 `COMPACTION_SUMMARY_EMPTY`。
- `turnBoundary(turn)` — 取出 `{ sourceSessionId?, inputId, end }`，作為 `firstKept` 與之前檢查點的穩定對照。
- `compactionSummaryMessage(summary)`、`COMPACTION_SUMMARY_PREFIX`／`SUFFIX` — 產生帶 `<summary>` 的 user 摘要訊息，與 Pi 的 `compactionSummary` 轉換一致。
- `applyCompaction(completed, checkpoint)` — 把 `{ summary, firstKept }` 投影成 `[摘要訊息, ...firstKept 之後的全部完整回合]`；`firstKept: null` 代表摘要涵蓋全部回合。切點邊界不在歷史中時回傳 `undefined`。
- `summaryPrompt`／`automaticSummaryPrompt`／`summaryInstructions(limit?, automatic?, instructions?)` — 手動與增量摘要的結構化提示；可選附加輸出位元組上限與操作者的 `Additional focus` 指示。
- `summaryTranscriptPrompt(transcriptJson)` — 把已核對的歷史摘要 transcript 轉成模型用的 `<conversation>`／`<previous-summary>` 文字；工具結果同樣在 2000 code units 截斷。
- `prepareHistorySummary`、`prepareIncrementalHistorySummary`、`rebindHistoricalSummary` — 從 `CompletedTurn[]` 擷取精確前綴、計算來源 SHA-256、建立增量摘要請求與可核對的摘要紀錄。來源核對、條件發布及摘要紀錄 key 都留在本套件；主機只負責模型派送、儲存與選取。

目前 `local-session` 的自動摘要規劃與手動摘要使用此套件的 `shouldCompact`／`prepareCompaction` 決定門檻、切點與需更新的回合範圍；摘要模型訊息由 `summaryTranscriptPrompt` 與結構化提示組成，摘要採用的模型訊息使用 `applyCompaction` 投影。摘要紀錄的來源核對與 key 來自本套件，工作與選取流程仍由主機持有。

## 設計邊界

- 本套件只切完整 `CompletedTurn`。最新一個回合若單獨超過 `keepRecentTokens`，仍會原樣保留並摘要更早的回合；若單一回合本身就超過模型視窗，這不是本套件能壓縮的範圍。
- 不建立或保存摘要紀錄到磁碟；主機提供儲存與工作流程，保存 `summary`、`firstKept`、來源 digest 與必要用量資訊。
- 不包含 Pi 的 branch summarization、`/tree`、extension 攔截點、檔案操作累計、split user-message span。這些是後續按需再加入的部分。
- 依賴只有 `@ih-neo/contracts`；測試用 `vitest`。
