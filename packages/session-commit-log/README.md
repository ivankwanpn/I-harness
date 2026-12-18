# @ih-neo/session-commit-log

Neo 自有的 standalone 會話提交日誌。保留舊 IH v15 的磁碟格式、canonical JSON、SHA-256 digest 鏈、目錄鍵、sidecar、writer lease 與錯誤身分；不依賴 `@i-harness/*`、舊 `core-session` 或舊 runtime。唯一執行時依賴是 [`@ih-neo/fs-lock`](../fs-lock/README.md)（連同其 `koffi`）。

日誌把每一筆 entry 當成 opaque JSON 物件保存與 fold，不解讀 Neo 回合事實的欄位。`CommitRecord.entries` 的型別是 `CommitEntry = Readonly<Record<string, unknown>>`，呼叫者可以放入自己的事實格式。

## 安裝與入口

工作區直接從 `src/index.ts` 載入；`prepack` 執行 `tsc -p tsconfig.build.json`，發布入口為 `dist/index.js` 與 `dist/index.d.ts`，`files` 只含 `dist`。執行時只宣告 `@ih-neo/fs-lock: workspace:*`；`@types/node`、`typescript`、`vitest` 為開發依賴。

```powershell
pnpm --filter @ih-neo/session-commit-log build
pnpm --filter @ih-neo/session-commit-log test
```

## 使用方式

```ts
import {
  createCommitLog,
  openCommitLog,
  CommitLogConflictError,
  COMMIT_LOG_GENERATION,
} from '@ih-neo/session-commit-log'

const writer = await createCommitLog({ root: sessionRoot, sessionId }, {
  header: { kind: 'my-session', schema: 1, sessionId },
  entries: [{ type: 'note', text: 'start' }],
  ops: [{ kind: 'meta', patch: { phase: 'open' } }],
})
try {
  const doc = await writer.writeSidecar(new Uint8Array([1, 2, 3]))
  const record = await writer.append((current) => ({
    entries: [{ type: 'note', text: `after ${current.entryCount} entries` }],
    ops: [{ kind: 'doc', key: 'evidence', side: doc }],
  }))
  console.log(record.seq, record.digest)
} finally {
  await writer.close()
}

const reader = await openCommitLog({ root: sessionRoot, sessionId }, 'read')
try {
  console.log(reader.header(), reader.metadata(), reader.entryCount())
} finally {
  await reader.close()
}
```

`createCommitLog(options, first)` 以獨佔 writer lease 建立 `root/sessionId/session.v15.jsonl`。`openCommitLog(options, 'write')` 取得 writer lease 後可 append；`'read'` 取得共享 snapshot lease，回傳一個隔離快照，直到 `refresh()` 才看到後續提交。`append`、`writeSidecar`、`readSidecar`、`refresh`、`close` 經同一佇列序列化；關閉後的操作拋出 `CommitLogClosedError`。物件輸入在呼叫時捕獲，callback 形式在輪到執行時觀察已排入的狀態。

## 公開介面

- 建立與開啟：`createCommitLog`、`openCommitLog`、`COMMIT_LOG_GENERATION`（15）、`CommitLogOptions`、`CreateInput`、`CommitInput`、`CommitLog`、`CommitLogMode`。
- 錯誤：`CommitLogConflictError`（`COMMIT_LOG_EXISTS`）、`CommitLogNotFoundError`（`COMMIT_LOG_NOT_FOUND`）、`CommitLogClosedError`（`COMMIT_LOG_CLOSED`）、`CommitLogReadOnlyError`（`COMMIT_LOG_READ_ONLY`）、`CommitLogCleanupError`（`COMMIT_LOG_CLEANUP_REQUIRED`）、`CommitFormatError`（`version`／`digest`／`shape`／`ops`／`chain`／`corrupt`）。
- 格式與驗證：`COMMIT_FORMAT_VERSION`、`GENESIS_PREV`、`commitDigest`、`encodeCommit`、`decodeCommit`、`parseOps`、`parseOp`、`CommitRecord`、`CommitPayload`、`CommitOp`、`CommitEntry`、`CommitView`、`CommitDocument`、`CommitSeed`、`foldCommits`、`documentCheckpoint`、`scanCommitLog`、`sameCommitGenerationVersion`、`usableGeneration`。
- Canonical JSON：`canonicalJsonData`、`freezeJsonData`、`UnsupportedJsonData`、`JsonPrimitive`、`JsonValue`、`JsonObject`。
- 路徑與 I/O：`nodeIo`、`CommitLogIo`、`OpenFlags`、`isNotFound`、`isAlreadyExists`、`assertSafeSessionId`、`sessionDirectory`、`generationFileName`、`generationPath`、`sidecarDirectory`、`sidecarPath`、`temporaryPath`。`CommitLogIo.durablePublish` 是選用注入點；`nodeIo` 接入 `@ih-neo/fs-lock` 的 `durablePublish`。
- 租約：`acquireCommitLease`、`acquireCommitSnapshotLease`、`CommitLease`、`CommitLeaseOptions`。

`CommitLogOptions` 支援 `root`、`sessionId`、選用的 `io`、`recreateDeleted`、`compactDocuments`、`preflightWrite(view)`、`now()`、`lockRoot`、`lease: { retryMs?, deadlineMs? }`。writer lease 的鍵是 `commit-log:<sessionId>`，snapshot lease 的鍵是 `commit-log-snapshots:<sessionId>`，都經 `@ih-neo/fs-lock` 的公開 `lockPathFor` 置於 `<lockRoot>/.i-harness-locks`；`lockRoot` 預設為 `root`。

`CommitLog` 欄位與方法：`sessionId`、`mode`、`open`、`header()`、`metadata()`、`view()`、`records()`、`refresh()`、`append()`、`entryCount()`、`entryAt()`、`lastBatchDigest()`、`writeSidecar()`、`readSidecar()`、`close()`。

## v15 相容性

- 位置：`<root>/<sessionId>/session.v15.jsonl`，sidecar 在 `<root>/<sessionId>/side/<sha256>`，暫存檔在 session 目錄下 `.tmp-<tag>-<pid>-<time>`。
- 行：canonical JSON + `\n`；`v` 固定 15；`seq` 由 1 連續遞增；`prev` 第一筆為 64 個 `0`，其後為前一筆 `digest`；`digest` 是對不含 `digest` 的 payload 的 canonical JSON 取 lowercase hex SHA-256。
- Ops：`header`、`meta`、`doc`、`doc-clear`、`intent`、`intent-done`、`batch`、`seed`、`rewind`、`delete`。fold 的行為、rewind 上限、`deleted` 狀態、`seed` 保留第一個值與 `batch` 最後 digest 都和舊實作相同。
- 建立：先寫入暫存檔、`fsync`，再呼叫耐久發佈原語。新會話以 `{ replace: false }` 不覆寫發佈（Windows `MoveFileExW` 寫穿；POSIX `link` 後同步父目錄），既有目標回報 `EEXIST` 並轉成 `CommitLogConflictError`。`recreateDeleted` 只在現有 fold 後 `deleted === true` 時允許，透過帶原內容檢查的 `{ replace: true }` 原子替換（Windows `MoveFileExW` 寫穿並允許取代；POSIX `rename` 後同步父目錄），Windows 對 `EPERM`／`EBUSY` 保留有限重試。目錄同步失敗會向外拋出，不再默默吞掉；替換在進入重新命名前失敗時，暫存檔會被清理、舊世代維持不變。自訂 `io` 若沒有 `durablePublish`，POSIX 適配器會以自身的 `link`／`rename` 加嚴格的父目錄 `fsync` 後備；Windows 適配器則拋出 `DurablePublishUnsupportedError`，不會退化為未寫穿的重新命名。
- 開啟 writer 時先跑 `preflightWrite`；之後才嘗試獨佔 snapshot lease 做文件 checkpoint 與 orphan sidecar 回收。若仍有 reader 持有共享 snapshot lease，維護會延後且不影響開啟。
- `compactDocuments` 僅在 header `kind === 'document-store'`、所有紀錄都沒有 entries 且只有 `doc`／`doc-clear`（除 header）時，等冗餘更新達門檻才壓成一筆 checkpoint；保留最後值與 clear tombstone。其他 session 的紀錄不會被壓縮。
- 寫入 append 使用 currently held file handle 的 positional write + `fsync`；寫入或同步失敗會截斷回原長度；若 rollback 也失敗，writer 進入 poisoned 狀態，之後 append 要求重開。開啟 writer 時會截去 torn tail，read 不會修改檔案。
- sidecar 以內容位址命名；重寫相同 digest 必須位元組相同，`readSidecar` 會核對 SHA-256 及已提交 `doc` 的位元組長度。writer open 只回收 sidecar 目錄中未被任何完整紀錄引用的 64-hex 孤兒檔，不刪其他檔案。
- `deleted` 只代表 fold 狀態，不會自動刪除原 generation；必須用 `recreateDeleted: true` 明確重建。

## Canonical JSON

`canonicalJsonData` 是舊 `core-session` data-only canonical encoder 的 Neo 重寫，對 legacy 接受的 plain JSON 資料域輸出逐位元組相同（因此 v15 行與 digest 完全相容）。Neo 額外以 `types.isProxy` 拒絕透明 Proxy；舊 encoder 對部分透明 Proxy 可能成功，但 v15 檔案由 `JSON.parse` 產生，不會含 Proxy，不影響已落盤資料相容性：

- 只接受 plain object（`Object.prototype` 或 `null` prototype）與陣列；拒絕其他 prototype、Proxy、native raw JSON、accessor、`toJSON` serializer、function、symbol、bigint。
- 非有限數字輸出 `null`，`-0` 輸出 `0`；物件中 `undefined` 值省略，陣列中 `undefined` 輸出 `null`；物件 key 以 JavaScript 預設 UTF-16 code-unit 排序；字串使用 `JSON.stringify` escaping（含 lone surrogate）；循環參照拋出 `TypeError('Converting circular structure to JSON')`。共用但非循環的參照允許重複輸出。
- 迭代實作不受遞迴深度限制；`freezeJsonData` 同樣以顯式 stack 深度凍結 nested arrays/objects，回傳同一個值，略過已凍結節點。

## 驗證

- [`test/canonical-json.test.mjs`](test/canonical-json.test.mjs)：frozen legacy vectors（nested、unicode、escaping、numeric、undefined）、UTF-16 key sort、長字串 chunk escaping、strict rejections、circular、深層 canonical/freeze。
- [`test/format.test.mjs`](test/format.test.mjs)：frozen v15 行、digest、整檔 SHA-256、每種 op、strict decode failure codes、scanner torn tail／chain、document checkpoint 門檻與 tombstone。
- [`test/store.test.mjs`](test/store.test.mjs)：真實暫存目錄上的 create/open/read/append/refresh/header/meta/view/entry、records 凍結、writer 與公開 fs-lock 衝突、snapshot 可見性、自訂 lockRoot、sidecar 寫入/重用/tamper、delete/recreate、document checkpoint 與 orphan sidecar 回收、torn tail 修復、耐久發佈模式與失敗注入（不覆寫衝突清理、替換前失敗保留舊世代並清理暫存、Windows `EPERM`／`EBUSY` 重試與期限、缺少原生原語時 fail-closed）、一般 append 僅同步檔案句柄、append rollback/poison、路徑安全與租約選項。
- [`test/resources.test.mjs`](test/resources.test.mjs)：`CommitLogCleanupError`、資源關閉順序、重試能力、失敗保留、公開 lease namespace 的 shared/exclusive 行為。
- [`test/dist-import.test.mjs`](test/dist-import.test.mjs)：建置後直接 import `dist/index.js`，以真實檔案完成 create/append/sidecar/read/close。
- [`test/fixtures/v15-oracle.json`](test/fixtures/v15-oracle.json) 是從本機舊 gateway 產生的凍結向量；套件測試不載入任何舊 runtime 或 baseline 模組。

## 邊界與歸屬

本套件只負責提交日誌的儲存格式、digest 鏈、fold、文件 checkpoint、sidecar、租約與清理；不負責 Neo 回合事實的解讀、歷史分頁（已依架構計畫省略未使用的 `history-pages`）、provider 設定或 UI。production caller 已全數切換：`local-session` 靜態匯入本套件，經 `ws.storage`／`local.storage` 提供桌面主機與設定路由使用；`commit-log-journal` 由呼叫端注入同一公開模組；relocation 的 transfer／verify 不再需要 legacy runtime。舊 gateway runtime 仍保留其他入口，但不再註冊或由 Neo production 程式載入舊 `@i-harness/session-commit-log`。

程式碼改寫自 I-Harness 舊 `packages/session-commit-log` 與 `core-session` 的 canonical data 語意（MIT，見倉庫 `THIRD_PARTY_NOTICES` 與 `baseline/THIRD_PARTY_NOTICES`）。
