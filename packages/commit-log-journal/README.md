# @ih-neo/commit-log-journal

將已開啟的 commit-log 接到 Neo 的會話日誌。觀察歷史只需要讀取介面。掛接執行器時需要獨佔 writer。

```js
import { openTextEventHistory, commitLogJournal } from '@ih-neo/commit-log-journal'

const latest = openTextEventHistory(reader).page({ limit: 20 })
const journal = commitLogJournal(writer)
```

`reader` 與 `writer` 由呼叫端取得並關閉。adapter 會核對 Neo 標頭、事實格式與 revision，再傳遞提交事件。

Use `readSelectedTextRecords(log, {inputIds, after})` to read original facts from an authenticated native snapshot. The optional cursor is exclusive and bound to its native record digest. The result includes the birth and head anchors. This read operation does not create a session owner or perform full execution replay.

## 回合內的核准政策

Schema 2 和 3 可直接讀寫 `turn/approval-policy`。Schema 1 在寫入前及解碼時都會拒絕政策變更與工具核准紀錄。首次變更的 `previousRevision` 指向 `turn/start`，後續變更指向同一回合上次政策變更的 revision。選用的 `call` 記錄受影響的 `request`、`callId` 和階段（`pending` 或 `dispatched`）。

回合首次變更政策後，`tool/approval` 會一併記錄 `policy` 和 `source`（`responder` 或 `policy`）。舊收據可保留原格式。重開後可用 `openTextEventHistory(reader).page()` 或 `readSelectedTextRecords` 查閱原始事件。輸入的 `approval` 仍代表提交時的政策。這兩類事件各自佔用一個 revision，不會結束工具批次或回合，也不會產生模型訊息、搜尋段落或分支切點。

## No-create diagnostic text snapshots

```js
import { readDiagnosticTextGeneration } from '@ih-neo/commit-log-journal'

const reader = await readDiagnosticTextGeneration(sessionRoot, sessionId, 15, { signal })
if (reader) {
  // The caller verifies the selected workspace, directory ID and expected birth.
  const history = reader.history()
}
```

`readDiagnosticTextGeneration(root, sessionId, generation, { signal?, acceptBirth? }?)` returns `undefined` for an absent or out-of-scope generation. An existing generation is opened with an OS read-only descriptor, without creating a lock, writer, repair, or transcript copy. The descriptor is closed before returning. The detached reader exposes `sessionId`, `open: true`, `mode: 'read'`, `header()`, `records()`, and `history()`. Its native records and nested values are frozen. `history()` returns the same immutable `openTextEventHistory` snapshot built during validation.

The optional synchronous `acceptBirth(header, digest)` receives the frozen Neo header and its verified native birth digest before later records are decoded. Returning `false` ends capture without projecting history. Accepted generations still need the complete chain and replay checks. Callers checking ownership conflicts between locations should compare workspace and directory identity independently of a requested birth.

The supported subset is canonical, LF-terminated native format 15 with a Neo text-session schema 1, 2 or 3 header, followed by text-fact commits. The format version, generation file name, genesis digest, decoding, digest check and exact canonical re-encoding come from the public `@ih-neo/session-commit-log` contract. Capture checks canonical encoding, SHA-256 payload digests, genesis and previous links, and consecutive sequences. Neo's existing decoder and replay verify the facts and transitions. A torn tail and other unsupported or corrupt data fail closed. Capture compares the identities of the root and session directory and checks the full file version on both the selected path and open descriptor. Unrelated sibling changes allow a successful capture when those identities and the selected file version agree. A detected append, replacement, or other unstable capture is unavailable to the diagnostic caller.

The diagnostic reader still owns its narrower validation layer: it accepts only the text-ledger subset (empty `entries`, exactly one `header` in the birth commit and one `meta` in each later commit), maps public format errors to its own failure codes, streams bounded chunks, and checks path and descriptor stability. Those rules are not delegated to the commit-log decoder.

Use a trusted root path. Detected symbolic roots, session directories, and generation files are rejected. The final open uses `O_NOFOLLOW` where Node exposes it. Node lacks portable atomic no-follow traversal of a parent directory, so the path checks are an observation of stability and the caller must keep the directory hierarchy trusted. The observer retains the verified records and replay in memory. It reads with a reusable 64 KiB block and buffers only the current LF-delimited record before parsing. The caller owns workspace and birth checks and must project shareable diagnostic fields before export.

Session IDs use the native path-segment grammar on POSIX, with NUL also rejected. Names such as `report:v1?`, `ending.`, and `AUX` are valid there. Windows additionally rejects device names, alternate data stream syntax, forbidden filename characters, and trailing dots or spaces.

Failures use `DIAGNOSTIC_GENERATION_UNSUPPORTED`, `DIAGNOSTIC_GENERATION_INVALID`, `DIAGNOSTIC_GENERATION_UNSTABLE` or `DIAGNOSTIC_GENERATION_UNAVAILABLE`. Cancellation propagates the signal reason.

## Inspect a published fork cut

`inspectForkSourceCut(reader, reference)` checks a cut against an open, native-verified Neo text-session reader. Pass `sourceSessionId`, the unprefixed native `sourceBirth` digest, `sourceAnchor` as `revision.digest`, `boundary`, and any recorded `sourceInputId`. A `before` cut requires the named `input/admitted` fact. A `through` cut requires a `turn/end` fact and checks the input ID when supplied. The result is `{ sourceAnchor, boundary, sourceInputId? }` and includes the observed input ID for either fact. Invalid or mismatched references return `undefined`.

A `through` cut at `0.<sourceBirth>` with no input ID denotes the original empty native prefix. It remains valid after later commits. The inspector indexes the reader's current snapshot to check its birth and the selected revision, then decodes at most that one fact. The caller owns the reader and decides when to refresh it. The returned metadata contains only the cut coordinates.

## Read committed tool outputs

```js
import { enumerateCommittedOutputs, readCommittedOutputAt } from '@ih-neo/commit-log-journal'

const { sourceBirth, headAnchor, throughAnchor, rows } =
  await enumerateCommittedOutputs(reader, { throughAnchor: expectedCut, signal })
const output = readCommittedOutputAt(reader, resultRevision, { sourceBirth, resultAnchor })
```

Use a native-verified, open reader for the original session. Enumeration captures one head and returns its exact `revision.digest` anchor alongside the inclusive cut anchor. Omit the cut for the whole captured head, or pass `throughRevision`, `throughAnchor`, or both matching values. `sourceBirth` is the bare native birth digest. Each row carries native session, input, turn, request and result coordinates. The `content` is exactly the original committed result string. Supplemental `modelContext` and `errorCode` are separate fields. Failed, stopped and interrupted turns retain their committed results. A live prefix can end with pending calls.

`readCommittedOutputAt` verifies the prefix through that result revision and returns `undefined` when the revision has no output or lies outside the selected cut. It reuses a per-reader prefix index. An attached live reader that already uses `trackTextRecords` also reuses its tracked tail. The caller owns reader lifetime and refresh. Neither method opens an execution or storage writer.

Invalid cut syntax or disagreeing cut selectors throw `INVALID_OUTPUT_CUT`. A missing cut, changed birth, or mismatched anchor throws `STALE_OUTPUT_CUT`. Invalid text-journal metadata or malformed, duplicate, out-of-order, or unpaired lifecycle facts throw `INVALID_OUTPUT_JOURNAL` for the inspected prefix. Cancellation propagates the signal's reason. Inherited fork messages and producer data beyond the committed result string are outside this API.

## 複製完整的原生 generation

`copyCommitGeneration` 接收主機已驗證且仍開啟的 native reader 和它的實際儲存位置。主機注入 `@ih-neo/session-commit-log` 的公開模組，提供新位置與完整目標標頭。

```js
import * as storage from '@ih-neo/session-commit-log'
import { copyCommitGeneration, toolContextJournalHeader } from '@ih-neo/commit-log-journal'

const reader = await storage.openCommitLog({ root: sourceRoot, sessionId: sourceId }, 'read')
try {
  const receipt = await copyCommitGeneration(storage, {
    source: { root: sourceRoot, reader },
    target: {
      root: targetRoot,
      sessionId: targetId,
      header: { ...toolContextJournalHeader(targetId), workspace, directoryId },
    },
    stagingRoot: privateStageRoot,
  })
  console.log(receipt)
} finally {
  await reader.close()
}
```

- `source.root` 是 reader 的 native 儲存根目錄。若主機開啟 reader 時指定了 `lockRoot`，請一併傳入 `source.lockRoot`。原語會另開 native reader，比對完整記錄及標頭，檢查檔案尾段，並在發佈前再次比對來源檔案版本和 caller reader。若主機需要在整段搬移及後續切換期間凍結寫入，由主機維持來源靜止。
- `target.root` 可以新建。其下的 `target.sessionId` 必須全新。可傳入同一檔案系統上、已存在的私有 `stagingRoot`。預設在目標根目錄下建立獨立暫存目錄。generation 名稱取自 `@ih-neo/session-commit-log` 的 `generationFileName`，暫存 generation 經 native writer 寫入與同步，關閉後以 native reader 重開核對，最後以 `@ih-neo/fs-lock` 的 `durablePublish({ replace: false })` 一次發佈：POSIX 先 hard link 再 fsync 目標父目錄；Windows 使用不帶 `REPLACE_EXISTING` 的 `MoveFileExW` 與 `WRITE_THROUGH`。暫存區須與目標位於同一檔案系統，且平台須支援相應的持久發佈。Windows 發佈會移動暫存檔，POSIX 則保留暫存 hard link 至清理。程序在發佈前中斷時，可能留下暫存目錄或空的目標保留目錄，native reader 對後者會回報 generation 不存在。
- 發佈遇到獨佔衝突時回報 `COPY_TARGET_EXISTS`，既有最終檔案保持不變。若 POSIX hard link 已建立但隨後目錄 fsync 失敗，原語只會在其他 writer 尚未取代、追加或移除該名稱，且最終名稱仍與原暫存檔同 inode、大小、mtime 和 birthtime 時，移除本次建立的最終名稱（建立 hard link 會更新 ctime，因此不以其判斷）。若該名稱已由其他 writer 擁有，則保留其內容並回報原始錯誤；無法移除本次名稱時回報 `AggregateError`，原始錯誤位於 `cause`。發佈前的失敗會關閉自身開啟的控制代碼、清除暫存目錄，並只在目標保留目錄仍為空時移除它。
- 每筆記錄的序號、`at` 和 `entries` 都會核對。第一筆使用呼叫者提供的標頭，其餘 ops 預設原樣複製。`doc`、`doc-clear` 及未知 op 會令搬移失敗。來源 reader 由主機關閉，原語關閉自己開啟的 reader、writer 和檔案。
- 收據的 `source` 和 `target` 各有 `birth`、`head`，格式是 `revision.digest`，birth 的 revision 為 0。`records` 包含 birth。`checks` 記錄已核對的 `timestamps`、`entries` 和 `ops`，以及實際套用的 `reboundFields` 數量。若已完整發佈但無法移除暫存目錄，收據另外帶有 `stagingCleanup` 的路徑及原因。

### 明確重綁台帳欄位

選用的同步 `transformOps({ seq, ops })` 按 commit 順序呼叫，包含 birth。傳入的 `ops` 省略標頭。回傳欄位修改清單或 `undefined`。每個項目的 `opIndex` 指向該筆 commit 的 `meta` op，`path` 從 `patch` 開始。預設可通過已有的物件欄位，重綁既有的字串 `sessionId`、`birth`、`directoryId` 或 `workspace`。事件 `neoTextFact` 全部保留。

```js
const receipt = await copyCommitGeneration(storage, {
  source: { root: sourceLedgerRoot, reader: verifiedUsageReader },
  target: { root: targetLedgerRoot, sessionId: targetLedgerId, header: targetLedgerHeader },
  transformOps({ ops }) {
    const opIndex = ops.findIndex((op) => op.kind === 'meta' && op.patch.modelUsage)
    if (opIndex >= 0) return [{ opIndex, path: ['modelUsage', 'sessionId'], value: targetSessionId }]
  },
})
```

主機負責選擇目標身分、核對標頭與台帳綁定、授權搬移，以及安排多份 generation 的發佈與切換。原語只操作原生 commit storage。

#### 衍生識別欄位

主機可用非空的 `explicitDerivedFields` 啟用指定欄位。來源與目標標頭須有相同的 `kind`，且該 generation 須是只有 `meta` ops 及空 `entries` 的台帳。`ih-neo/text-session` 一律拒絕此 opt-in。原對話換物理綁定時，主機只須提供新的目標標頭。

啟用後，每項 edit 都必須提供 `expected`，包括原本四個欄位。它須和該筆原始記錄的既有字串完全一致。每個欄位每筆 commit 可編輯一次。路徑支援 JSON 自有欄位及已有的陣列索引，例如數字 `0` 或字串 `'0'`。`__proto__`、`constructor`、`prototype` 和 `neoTextFact` 禁止出現在路徑。任何不符會在發佈前回報 `COPY_INVALID_REBIND`。未提供此選項或傳入空陣列時，仍使用原有四個欄位的規則，`expected` 選用。

- 工作與摘要識別欄位包括 `jobId`、`originalJob`、`owner`、`summaryKey`、歷史摘要物件的 `key`、`sessionBirth`、`sourceSessionId`、`sourceSha256`、`source.sha256` 和 `recordSha256`。Operator 用量收據可明確重綁 `neoJob.receipt.inputId` 所記的工作 ID。
- 背景工作收據的 `neoJob.receipt.inputComparison` 內只有 `previous.inputId` 可重綁。來源與目標標頭的 `kind` 均須為 `ih-neo/background-job`，`meta` patch 的 `neoJob.type` 須為 `model-usage`。在 `explicitDerivedFields` 啟用 `inputId` 後，若收據有 `previous`，重綁時須在同一筆 commit、同一個 `opIndex` 同時提交 `neoJob.receipt.inputId` 和 `neoJob.receipt.inputComparison.previous.inputId`，順序不限。沒有 `previous` 時只需重綁收據本身。
  - 本筆的 `expected` 和 `value` 須分別符合來源與目標標頭的 `id`，且兩者不同。同一工作內的前筆必須使用相同的 ID 對應，並滿足 `previous.step < receipt.step`。
  - 跨工作比較須另傳 `verifiedJobIds?: ReadonlyMap<string, string>`。主機先核驗前筆收據、會話、原生 birth 和用途，再提供本次搬遷的工作 ID 對應。原語在呼叫開始時擷取映射，要求兩個舊 ID 各自對應到不同的新 ID。例如 B 的第 1 步參照 A 的第 1 步，傳入 `new Map([[oldA, newA], [oldB, newB]])`，本筆重綁 `oldB` 到 `newB`，前筆重綁 `oldA` 到 `newA`。省略映射只允許同工作比較。
- 目標台帳支援 `reviewJob`、`evidence` 物件或陣列元素及 `completion.facts` 元素內的 `id`、`digest`，以及 `newEvidence` 陣列內既有的 digest 字串。文字、模型回覆、數量及陣列長度均保留。

```js
const receipt = await copyCommitGeneration(storage, {
  source: { root: sourceLedgerRoot, reader: verifiedGoalReader },
  target: { root: targetLedgerRoot, sessionId: targetLedgerId, header: targetLedgerHeader },
  explicitDerivedFields: ['reviewJob', 'digest'],
  transformOps({ seq }) {
    if (seq === phaseCommitSeq) return [
      {
        opIndex: 0,
        path: ['goalRun', 'last', 'reviewJob'],
        expected: oldReviewJobId,
        value: newReviewJobId,
      },
      {
        opIndex: 0,
        path: ['goalRun', 'evidence', 0, 'digest'],
        expected: oldEvidenceDigest,
        value: newEvidenceDigest,
      },
    ]
  },
})
```

### 原生儲存測試

在倉庫根目錄執行 `pnpm --filter @ih-neo/commit-log-journal test`。測試透過 `IH_NEO_COMMIT_LOG_ENTRY` 指定 native 套件的絕對入口檔案，或用 `IH_NEO_RUNTIME` 指定包含該套件的 gateway 根目錄。Windows 預設查找已安裝的 I-harness Desktop gateway。未提供 native storage 時，測試會略過這組整合案例。案例使用測試專屬的暫存資料。

`durable-publication.test.mjs` 在 Node 24 上驗證最終 generation 經真實 `durablePublish` 發佈的位元組、收據與不可覆蓋性；失敗與競爭注入只攔截最終發佈呼叫，暫存 generation 仍由 native writer 實際寫入。
