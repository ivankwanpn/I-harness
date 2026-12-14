# @ih-neo/session-fork

建立者在送出請求前持有 32-byte 隨機秘密。公開 operation 指定新會話、來源、切點和方向。儲存 adapter 在同一筆出生提交中保存已授權快照、內容摘要和綁定資料。包本身只透過傳入的儲存介面操作，另有供本機呼叫者使用的 `/tickets` 子入口。

```js
import { newForkRequest, openFork } from '@ih-neo/session-fork'
import { saveForkTicket, readForkTicket } from '@ih-neo/session-fork/tickets'

const ticket = await saveForkTicket(file, newForkRequest(sourceId, sourceAnchor, 'before'))
const lease = await openFork(storage, ticket.operation, ticket.proof, captureAuthorizedSource)
try {
  const receipt = lease.ready()
  // The exclusive child writer is live here.
} finally { await lease.close() }

const saved = await readForkTicket(file)
const recovered = await openFork(storage, saved.operation, saved.proof)
await recovered.close()
```

`ForkStorage.observe` 是被動讀取。`create` 必須原子發布並交回自己的獨占 writer。`acquire` 在維護檔案之前執行持有人檢查。成功回覆前會再從儲存讀回出生資料並核對仍持有原 writer。缺少有效證明時拒絕承接，已由其他呼叫者占用 writer 時回 `FACT_OWNER_UNSUPPORTED`。公開收據只傳 operation 與內容摘要。CLI 將私人票據寫在使用者指定的檔案，Desktop 另用作業系統加密。

## 讀取會話分支來源

`isForkTargetId(id)` 可在讀取前篩選符合 v1 命名的候選會話 ID。實際分支來源與快照完整性由讀取標頭後的 `readForkLineage` 核對。

`readForkLineage(header, expectedTargetSessionId)` 接收儲存讀者已核對的出生標頭及呼叫者預期的目標會話 ID。它核對分支版本、操作、目標及快照摘要，並回傳凍結的 `ForkLineage`，包含 `sourceSessionId`、`sourceBirth`、`sourceAnchor`、`boundary` 和選用的 `sourceInputId`。普通標頭與只有舊 origin 或 parent 註記的標頭回傳 `undefined`。分支欄位不完整、格式有誤、目標不符或內容摘要不符時拋出 `FORK_SNAPSHOT_INVALID`。

這是對可信儲存標頭的被動讀取。來源會話若可查閱，呼叫者可用來源出生和切點摘要核對是否仍是同一份紀錄。承接 writer 或由一個分支再建立新分支仍須由既有所有權流程核對私人證明。

[工作台、CLI 與參考設計](../../docs/session-fork.md)
