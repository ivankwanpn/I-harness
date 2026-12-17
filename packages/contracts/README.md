# @ih-neo/contracts

Neo 的模型輸入格式是 `ih-neo/model` v1。訊息使用 `user`、`assistant`、`tool` 三種角色。助理保留原工具呼叫的 ID、名稱和 JSON 參數字串，工具結果以 `callId` 對回該呼叫。`ToolOutput` 與 `tool` 訊息可選填 `images?: readonly InputImage[]`，文字 `content` 維持不變；`tool` 訊息也可用 `imageDelivery: 'reference'` 表示只保留繼承歷史的圖片參照。模型、工具與歷史套件可以直接依賴這裡的公開型別。

```js
import { modelInput } from '@ih-neo/contracts'

const body = modelInput({ messages: [{ role: 'user', content: '說明這個函式' }] })
console.log(body.format, body.version)
```

`modelInput` 投影已驗證的 Neo 訊息和模型選項。訊號、回呼與供應商專屬續接物件由單次執行持有。

`ModelRequest.onRetryWait?: (attempt: number) => void | false | Promise<void | false>` 讓主機在重試前確認用量。參數是剛失敗的實際請求序號，從 1 起，與 `onUsage` 使用同一個序號。此回呼不會進入 `modelInput`。

選填的 `beforeRetry(nextAttempt)` 在等待結束、實際重送前再次核准，接收下一次嘗試序號。這個檢查可以拒絕等待期間已失效的核准。它不重寫前一次用量，也不傳往模型。

轉接器會等待回呼完成。省略回呼或完成時沒有回傳值，轉接器才通知 `retry-wait` 並繼續讀取串流。回傳 `false` 表示已確認前次嘗試，但主機拒絕再送出。拋錯或 Promise 遭拒代表確認失敗。後兩種情況都停止重試。
