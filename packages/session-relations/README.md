# @ih-neo/session-relations

從主機已核對的會話世代、fork 切點及唯讀 review 工作建立不可變的關聯清單。套件接受結構型資料，所有頁面都來自呼叫時提供的快照。

```js
import { buildSessionRelations } from '@ih-neo/session-relations'

const relations = buildSessionRelations({ root, source, children, reviews, incomplete })
const first = relations.page({ limit: 20 })
if (first.nextCursor !== null) {
  const next = relations.page({ cursor: first.nextCursor, limit: 20 })
}
```

## 輸入

| 欄位 | 契約 |
| --- | --- |
| `root` | `{ sessionId, birth, title?, createdAt?, fork? }`。`birth` 是 64 位小寫十六進位的世代 digest。 |
| `source?` | `{ sessionId, birth, title?, createdAt? }`。主機查實際 journal、核對存下來的 cut 後才提供。套件會再核對 `root.fork.sourceSessionId` 與 `sourceBirth`。 |
| `children` | `readonly { sessionId, birth, title?, createdAt?, fork?, verified? }[]`。只採用 `verified: true` 且 `fork` 同時指向 root 的 ID 與世代的直接 fork。 |
| `reviews` | `readonly SessionReviewRelation[]`。主機完成唯讀 review receipt 驗證後，標上 `verified: true` 及 `readOnly: true`，並提供 `jobId`、`parentSessionId`、`parentBirth`、`status` 和 `trigger`。 |
| `incomplete?` | 主機知道關聯枚舉不完整時傳入 `true`。 |

`fork` 的欄位是 `{ sourceSessionId, sourceBirth, sourceAnchor, boundary, sourceInputId? }`。`sourceAnchor` 沿用 Neo 的 `revision.digest`。`boundary` 是 `before` 或 `through`。Revision 0 表示以來源的 birth digest 為切點的 `through`。

Review 的 `status` 接受 `accepted`、`running`、`output`、`draining`、`completed`、`failed`、`stopped`、`incomplete`、`unconfirmed`，`trigger` 接受 `operator`、`approved-tool`、`approval-review`、`goal-review`。主機已核對該工作與某次輸入的關聯時，可提供 `relatedInputId`。

`createdAt` 是可選的原生建立時間，格式為 `YYYY-MM-DDTHH:mm:ss.sssZ`。主機以會話世代或 job 的第一筆原生紀錄為準。時間缺失或格式無效時，列仍保有其身分，列出的時間欄位會省略。

對於 `approved-tool` review，主機核對該會話與世代的實際 parent journal call 後，可傳入 `relatedAnchor` 和 `relatedAnchorVerified: true`。Anchor 格式為正整數 revision 加 `.digest`。單獨的 `relatedInputId` 仍可用於標示關聯輸入。

Review 可附上 `evidence: { kind: 'proposal', revision, comparison }` 或 `evidence: { kind: 'workspace' }`。`revision` 是 review 當時取得的完整 Git OID，必須為 40 或 64 位小寫十六進位。主機以同一次取得的目前 proposal revision 進行比較，傳入 `same`、`different` 或 `unknown`。這個狀態只反映 commit 身分。檔案或 blob 是否變更需要各自的證據。Workspace 只提供來源類別。輸出只帶上述欄位，格式無效時省略 evidence。

## 頁面

`page({ cursor?, limit? })` 回傳 `{ sessionId, birth, source, rows, nextCursor, total, incomplete }`。有效的 `source` 採 fork 列的格式，沒有 fork 記錄時為 `null`。若原來源缺失、已被另一個世代取代，或 cut 資料無效，回傳中立的 `{ kind: 'unavailable' }`。

- Fork 列為 `{ kind: 'fork', sessionId, birth, title?, createdAt?, sourceAnchor, boundary, sourceInputId? }`。
- Review 列為 `{ kind: 'review', jobId, status, trigger, createdAt?, relatedInputId?, relatedAnchor?, evidence? }`。

`total` 只計入 `rows`。先列 fork，再列 review。Review 中有 proposal 證據且比較結果為 `same` 的已核對列優先。依此分組後，按原生建立時間由新到舊排列，無有效日期的列排在後面。日期相同或都缺失時依 `sessionId` 或 `jobId` 升序。相同列會合併，只有一筆帶有效原生時間時保留該時間。同一個 fork ID 或 job ID 存在相互衝突的已核對列時，略過該 ID 並標記 `incomplete`。其他世代、其他來源及未驗證的資料不進入結果。預設每頁 50 列，`limit` 可指定任意正安全整數，`nextCursor: null` 表示已到末頁。

Cursor 以摘要繫結 root 的 ID 與世代、公開的來源與列、完整性狀態，以及上一頁最後一列的位置。輸入順序、相同重複列、journal head、訊息數或修改時間的變動都不影響 cursor。可見內容或世代改變後，舊 cursor 會回報 `STALE_RELATIONS_CURSOR`。格式或位置驗證失敗會回報 `INVALID_RELATIONS_CURSOR`。根或頁面參數無效會回報 `INVALID_SESSION_RELATIONS`。三者皆由 `SessionRelationsError.code` 提供。

設計沿用 OpenCode `4e0645a` 在 session schema 中明列 fork 來源與切點的做法，參考 Pi `2989ae1` 用持久 fork 來源作為導覽依據，以及 DSH `da0d984` 對 side fork 與 subagent 所有權的區別。Neo 使用 host 已驗證的 birth 與 cut 作為導覽座標。
