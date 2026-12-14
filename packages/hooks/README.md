# @ih-neo/hooks

讓工作區選擇由主機註冊的本機通知回調。每個 `createSessionHooks` 實例只接收一個會話世代的事件。Node 24 ESM，無執行期相依。工作區入口為 `src/index.ts`，發行入口為 `dist/index.js` 與 `dist/index.d.ts`。

## 公開入口

以下範例把回合完成、等待回覆及中斷通知交給同一個回調。主機可以用自己的通知函式取代 `console.log`。

```js
import { createSessionHooks } from '@ih-neo/hooks'

const hooks = createSessionHooks({
  workspaceId: 'demo',
  afterRevision: 7,
  handlers: {
    notify(event, signal) {
      if (!signal.aborted) console.log(event.type)
    },
  },
  grants: [{
    workspaceId: 'demo',
    name: 'notify',
    events: ['turn/end', 'question/pending', 'approval/pending', 'turn/interrupted'],
  }],
})
try {
  await hooks.pending('question/pending', true)
  await hooks.pending('question/pending', false)
  const result = await hooks.committed({ revision: 8, fact: { type: 'turn/end' } })
  // [{ name: 'notify', status: 'completed' }]
} finally {
  hooks.dispose()
}
```

### 主機接線

| 來源 | 呼叫 | 回調收到的凍結物件 |
| --- | --- | --- |
| `TextSession.subscribe` 中的 `notice.type === 'committed'` | `hooks.committed(notice.record)` | `{ type, revision }`。只選 `turn/end`、`turn/failed`、`turn/stopped`、`turn/interrupted`，分別代表完成、失敗、停止、中斷。 |
| 主機顯示或撤下人工問題 | `hooks.pending('question/pending', item !== null)` | `{ type: 'question/pending' }` |
| 主機顯示或撤下人工核准 | `hooks.pending('approval/pending', item !== null)` | `{ type: 'approval/pending' }` |

主機持有訂閱與取消訂閱函式。在訂閱裡可用 `if (notice.type === 'committed') void hooks.committed(notice.record)`。`turn/end` 只表示該回合已提交回答。主機決定是否還要等候佇列清空或子工作完成。

會話切換、關閉或撤銷授權時，主機解除訂閱並呼叫 `dispose()`。若在回合完成後立即關閉且需要最後的通知，請保留該次 `committed` 的 Promise，等待它結算再釋放。撤銷授權時直接釋放，尚未開始的回調也會取消。

### 重開與等待

- **只接新提交**　把 `afterRevision` 設為 `session.snapshot().revision`，隨即同步掛上訂閱。
- **補送**　把 `afterRevision` 設為該會話世代已保存的游標（非負安全整數）。按序交入 `session.eventsAfter(cursor)` 的每筆紀錄，並確保補送和接上新訂閱之間沒有漏接。
- **去重**　主機驗證來源、順序與完整性。套件只讀自有資料欄位 `revision`（正安全整數）和 `fact.type`（非空字串）。即使沒有符合的回調，`hooks.revision` 也會在派送前前進。相同或更舊的修訂號一律略過，跳號不補洞。失敗或取消不重試。游標表示已觀察，無法保證通知送達或跨程序恰好一次。
- **等待**　兩種等待各自從 `false` 轉為 `true` 時通知一次。延長期限等持續的 `true` 會合併。`false` 或任一回合終態會釋放相關等待並取消仍在進行的通知。主機要送出解除狀態，新實例從沒有等待開始。只有實際等待才傳 `true`，勿傳入問題、核准內容或 token。工具請求、核准或拒絕收據均無法證明正在等人回覆。

### 授權與生命週期

主機從可信來源分別取得目前的 `workspaceId`、已核准的 `grants` 和受信任的具名函式表 `handlers`。工作區設定只能選擇名稱及事件。主機負責核對操作者授權、綁定實際會話與回調版本，勿直接信任專案檔宣稱的授權。`Committed` 不含會話身分，不能混用不同會話、分支或世代的紀錄。

- 每筆 `HookGrant` 只含 `{ workspaceId, name, events }`。工作區識別字非空、無首尾空白且須完全相符。名稱符合 `[A-Za-z][A-Za-z0-9._-]{0,63}`，區分大小寫，每個名稱限一筆，事件清單非空且不可重複。空授權清單停用全部回調。建立時複製選擇並固定函式參照，變更授權要釋放後重建。
- 設定與授權用普通資料物件和稠密陣列，拒絕額外欄位、存取器或代理。建立失敗會同步拋出 `HookError`，`code` 為 `INVALID_OPTIONS`、`INVALID_GRANT`、`WORKSPACE_MISMATCH`、`UNKNOWN_HANDLER` 或 `CANCELLED`。任一筆無效，整次建立失敗。
- `committed` 和 `pending` 回傳 `Promise<readonly HookResult[]>`。回調在微任務中獨立啟動，結果依授權順序列出 `{ name, status }`。狀態為 `completed`、`failed`、`cancelled` 或 `timed-out`。未選取、重複、無效或已釋放時回傳空陣列。同步拋錯、拒絕及延遲拒絕均由套件處理，結果不含原始錯誤或回傳值。
- 可在建立時傳入主機的 `signal` 以及每次回調的 `timeoutMs`（預設 5,000，範圍 1 至 2,147,483,647 的整數毫秒）。中止主機訊號或重複呼叫 `dispose()` 都會關閉實例、解綁監聽並清除計時器。每次回調有獨立的 `AbortSignal`，不轉傳主機取消原因。取消或逾時會停止等待回調。回調須配合訊號，套件無法強制中止同步程式碼或撤回已送出的通知。

只在記憶體內分派，沒有 shell、外部程式、腳本載入、工具參數改寫、核准攔截或日誌寫入。套件不發送內建事件或 telemetry，不向回調提供會話物件、原文、工具資料、識別字或路徑。回調與主機同程序執行，主機須限制註冊來源和閉包持有的權限。

## 本機參考

| 版本 | 位置與取捨 |
| --- | --- |
| Neo | `packages/core/src/ports.ts` 的 `Committed`、`SessionNotice` 與 `packages/core/src/session.ts` 的 `receive`。等待依據為 `apps/desktop/src/host.mjs` 的兩個 pending 通知和 `packages/local-session/src/operator-questions.mjs` 的 `reset`、`clear`。 |
| Pi `8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2` | `packages/coding-agent/examples/extensions/notify.ts` 52–56、`packages/coding-agent/test/suite/regressions/6363-agent-settled-event.test.ts` 29–61。採用明確結束點，略過執行中的模型步驟。 |
| OpenCode `7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385` | `packages/core/src/plugin/hooks.ts` 75–94 的註冊與釋放、`packages/cli-rs/crates/tui/src/plugins/notifications.rs` 82–118、315–346 的等待去重。此處只保留兩種等待狀態。 |
| DSH `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90` | `packages/experimental/hook-protocol/src/runner.ts` 30–31、76–100。沿用取消和失敗隔離，執行範圍限於已註冊的記憶體內回調。 |
