# @ih-neo/workflow

把固定、可重用的步驟依序交給同一個既有會話。每次明確開始、繼續或重試，最多提出一筆普通使用者輸入。套件只做同步決定與事件投影，沒有模型、工具、腳本執行器、儲存、計時器或輪詢。長期目標的判斷由 `session-goal` 負責。

Node.js 24 ESM，無執行期依賴。從 `@ih-neo/workflow` 匯入，工作區入口為 `src/index.ts`，發行入口為 `dist/index.js` 和 `dist/index.d.ts`。

## 主機接線

主機保存或登記 `WorkflowDefinition`。流程和各步驟都要有非空白名稱，`steps` 是非空、連續的陣列，沒有預設步數上限。步驟的 `text` 必須是非空白使用者指引，送出時逐字保留。名稱可以重複，順序以位置為準。只接受指定的純資料欄位，開始時複製並凍結定義。

以下可在獨立 ESM 消費端執行。範例用記憶體陣列模擬一次成功的條件寫入，沒有付費請求。

```js
import { replayWorkflow, transitionWorkflow } from '@ih-neo/workflow'

const scope = { sessionId: 'docs', birth: 'generation-1', runId: 'review-1' }
const definition = {
  name: '檢查文件',
  steps: [
    { name: '盤點', text: '列出指南中已過時的選項。' },
    { name: '建議', text: '根據上一則清單，逐項提出修改建議。' },
  ],
}
const events = []
function commit(state, command) {
  const result = transitionWorkflow(state, { ...command, expected: state.ref })
  if (result.kind !== 'applied') throw new Error(result.reason)
  if (events.length !== state.ref.revision) throw new Error('stale writer')
  events.push(result.event)
  return result
}

const first = commit(replayWorkflow(scope), { type: 'start', definition })
const { inputId, text } = first.input // 取得提交權的主機呼叫 session.submit(inputId, text)

// 模擬重開後從同一會話查回已提交的完成回執。
const waiting = replayWorkflow(scope, JSON.parse(JSON.stringify(events)))
const ready = commit(waiting, { type: 'receipt', inputId, text, status: 'completed' })
console.log(ready.state.phase, ready.input) // ready, null

// 僅在使用者看過此版本並明確要求繼續時呼叫。
const second = commit(ready.state, { type: 'continue' })
console.log(second.input.name, second.input.stepIndex) // 建議, 1
```

## 決定與重播

- `replayWorkflow(scope, events?)` 從單次執行的版本 1 JSON 事件陣列還原 `WorkflowState`。初始為 `idle`、修訂號 0。完全相同的重疊事件只計一次。範圍錯誤、缺號、同號衝突或不合法轉換會拋出 `TypeError`。只持久化事件，狀態須使用此套件實例回傳的投影。
- `transitionWorkflow(state, command)` 接受帶 `expected: state.ref` 的 `WorkflowCommand`。保留使用者作決定時看到的 ref。結果 `applied` 帶待提交的 `event`、新 `state` 及 `input` 或 `null`。`ignored` 和 `rejected` 都只有原因，不寫入、不送出。重複控制指令用原 ref 重送時會因版本過期被拒絕。

| 指令 | 條件與結果 |
| --- | --- |
| `start` + `definition` | 只可從 `idle` 預留第一步，進入 `waiting`。 |
| `receipt` + `inputId, text, status` | 從原會話已提交的輸入只取這三欄。`waiting` 只接受當前 ID 及完全相同的原文。ID 不符、重複、延遲、`queued` 或 `started` 均忽略。相同 ID 但原文不同會拒絕。 |
| `receipt` 的終態 | 只有 `completed` 增加 `state.completed`，進入 `ready` 或最後的 `completed`。`interrupted`、`failed`、`stopped`、單筆 `cancelled` 或確定未接納的 `rejected` 進入 `blocked`。回執永遠不產生下一筆輸入。 |
| `continue` | 只可從 `ready` 預留下一步。 |
| `retry` | 只可從 `blocked` 明確重試同一步，增加嘗試次數並換新 ID。中斷時遠端結果可能未知，重試可能再次計費。 |
| `cancel` | 從 `waiting`、`ready` 或 `blocked` 終止整次流程。保留最後觀測，後續回執無效。已接納的輸入由主機另行取消。`cancelled` 與 `completed` 均為終態。 |

## 持久性與恢復

1. 主機認證使用者和回執來源，綁定 `sessionId`、`birth`（原會話世代，例如首筆紀錄摘要）與每次執行唯一的 `runId`。同一份定義要再跑時換新 `runId`。輸入 ID 由此範圍、從 0 起的 `stepIndex`、從 1 起的 `attempt` 確定性產生，不能當作權限。
2. 按原修訂號條件追加事件，成功後才採用新狀態。只有成功提交該預留的持有人能派送，派送前再確認尚未取消、原會話及授權仍有效。沿用既有輸入的費用、核准、佇列和 ID 去重規則。主機須保護包含指引原文的事件。
3. 重開或寫入結果不明時先重播。`waiting` 時用 `state.latest.inputId` 查原會話。已有終態就補記回執，在途則等會話通知。無法確定是否接收時保留等待，不能當成拒絕。只有確認原持有人已停止、輸入確實未接收且使用者再次授權時，才可用同一筆 `latest.inputId` 和 `latest.text` 補送。重播本身不授權派送。

## 設計參考

- DSH `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90`，`packages/workflow/workflow/src/index.ts` 第 59–88 行及 `packages/workflow/tool-workflow/src/record.ts` 第 37–65 行。以執行識別和序號配對事件，結束後停止接收通知。這裡由固定資料順序決定步驟。
- OpenCode `7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385`，`packages/app/src/session/composer/queue-machine.ts` 第 598–601 行。核對當前嘗試，隔離舊通知。
