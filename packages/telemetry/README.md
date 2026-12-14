# @ih-neo/telemetry

以一次使用者要求為範圍，逐筆產生本機執行問題報告。Node 24 ESM，無執行期相依。工作區入口為 `src/index.ts`，發行入口為 `dist/index.js` 與 `dist/index.d.ts`。

## 主機接入

`createTelemetryReport()` 建立單一會話、單一世代的報告。每次呼叫同步處理一筆，回傳的 JSONL 已含一個 LF。主機可只取 `summary()`，也可將它序列化為最後一行。以下的 `write` 由主機提供，寫入完成才履行 Promise。

```js
import { createTelemetryReport } from '@ih-neo/telemetry'

export async function exportReport({ events, jobs = [], diagnostics }, write) {
  const report = createTelemetryReport()
  for await (const event of events) {
    const line = report.event(event)
    if (line !== undefined) await write(line)
  }
  for await (const job of jobs) await write(report.job(job))
  if (diagnostics !== undefined) await write(report.diagnostics(diagnostics))
  const summary = report.summary()
  await write(JSON.stringify(summary) + '\n')
  return summary
}

// history 為主機已核驗的 openTextEventHistory 快照。
export function* committedEvents(history) {
  for (let i = 1; i <= history.headRevision; i++) yield history.entryAt(i).record
}
```

| 入口 | 接收的公開資料 | 輸出 |
| --- | --- | --- |
| `event(value)` | `@ih-neo/core` 的 `Committed`（`{ revision, fact }`）、`{ type: 'committed', record }`、`model/activity`、`fault`，或主機的 `{ type: 'job', job }` | 一行 JSONL。重疊提交、旁問、引導、政策變更及未投影的通知回傳 `undefined`。 |
| `job(value)` | `jobs.list(sessionId)` 的一筆或公開工作收據 | 工作狀態、停止請求及未確認時的最後觀測階段。 |
| `diagnostics(value)` | `ws.diagnostics(id)` 的結果，或 `@ih-neo/session-diagnostics` 的證據物件 | 觀測來源、排隊數、佇列休眠、回合狀態、等待、模型階段與故障分類。 |
| `summary()` | 無參數，可重複呼叫 | 凍結的 `TelemetrySummary` 快照，含 `schema: 1` 和 `type: 'summary'`。報告型別為 `TelemetryReport`。 |

## 證據與計數

- 傳入同一份經核驗的歷史，從 revision 1 遞增。可直接傳 `history.page().events` 中的單筆，跨頁時先送舊頁。已讀到的 revision 或更早的提交會略過。重開後另建報告重播，毋須保存游標。報告只留固定分類計數、配對所需的數字和最近一次診斷，無歷史筆數上限。
- `history` 為 `prefix` 表示觀測到連續前綴，無法保證已達最新提交。無提交時為 `unknown`。缺號、未知事實或無法配對的回合與工具紀錄會標為 `partial`。`turn` 從 1 依觀測到的開始順序編號，無法連到開始紀錄時為 `null`。
- `inputs` 分開計入列及取消。`turns` 分別計開始、完成、失敗、停止和中斷。`turns.withoutEnd` 與 `tools.withoutResult` 計算缺少終止或結果收據的數量，證據不足時為 `null`。缺少收據無法證明執行中、失敗或外部操作生效。
- `tools.requests` 計批次，`calls` 計呼叫，`results` 計結果。`decisions.deny` 與 `outcomes.denied` 可來自同一次拒絕，兩者分開讀。`returned` 代表結果沒有錯誤碼，`unconfirmed` 表示外部效果待核對。逾時、核准不可用、工具不可用、其他錯誤分開計數。工具錯誤不會自動增加回合失敗數。
- `jobs.statuses`、`jobs.stopsRequested`、`modelActivity`、`faults`、`holds` 計觀測次數。重複取樣會重複計入。需要工作數時，每個工作只傳一筆。`stopRequested` 不代表已停止。重開後的 `unconfirmed` 另按 `lastObservedStatus` 計入 `jobs.unconfirmedAfter`，缺少階段時為 `unknown`。即時故障通知與 `turns.failures` 可能描述同一故障。
- 分類計數只列曾觀測的項目。零次觀測無法證明事情從未發生。`diagnostics` 保留最後一次取樣，未提供或不適用的欄位為 `unknown` 或 `null`。排隊數 99 代表 99 筆以上。只有 `live` 且 `active: 'started'` 會顯示模型階段。歷史與診斷取樣的時間點由主機核對。

## 責任與隱私

主機負責使用者同意、工作區與會話世代、日誌與呼叫配對驗證、資源關閉、取消讀取及本機輸出位置。報告不開啟檔案、請求網路、訂閱、輪詢、執行工具或保存歷史。停止供應資料即可結束。不同報告之間沒有共享進度。

輸入視為不可信，只取指定的自有資料欄位。所有輸出字串均來自固定詞彙，計數鍵也受同一限制。原文、回答、工具名稱、參數與輸出、檔名、路徑、模型內容、憑證、各種 ID、雜湊、時間及錯誤原文均不會輸出。請只寫出套件回傳的行與摘要，勿附加原始紀錄或例外。

## 本機參考依據

| 專案與版本 | 位置 | 採用方式 |
| --- | --- | --- |
| DSH `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90` | `packages/session/session-telemetry/src/coordinator.ts` 145–170 | 按要求重播提交，讀取與交付由主機負責。 |
| ZCode `82a618d43999f50b22115cfba5d602ec2c6b9e8b` | `apps/zcode-cli/packages/telemetry/src/agent-metrics.ts` 97–110、225–245 | 限定欄位與分類。此處再限制允許的值，省略工具名稱。 |
| OpenCode `7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385` | `packages/core/src/session/stats.ts` 222–236 | 分開計算工具結果與缺少終態的呼叫。 |
