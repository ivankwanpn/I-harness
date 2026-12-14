# @ih-neo/history-context

從已提交的回合挑選模型上下文，並提供讀回原始工具結果的分頁工具。套件接受 `@ih-neo/contracts` 的對話與工具資料。

```js
import { boundedHistory, openToolResultPages } from '@ih-neo/history-context'

const selectHistory = boundedHistory(96 * 1024, { stablePrefix: true })
const pages = openToolResultPages(owner)
```

`owner` 包含原會話、輸入、開始 revision、取消訊號和 `isActive`。分頁讀取會核對這些身分。

## 已完成回合的穩定前綴

`boundedHistory(bytes, { stablePrefix: true })` 在已完成歷史超過有效上限時，依原對話順序重建 checkpoint。明訂 `bytes` 時，有效上限取它與呼叫方 `maxHistoryBytes` 的較小值。省略 `bytes` 時先採用 96 KiB。只有主機明確提供 `expandHistory: true` 和有效 `maxHistoryBytes`，這次選取才能提高預設上限。`configuredBytes` 保留原設定，`budgetBytes` 顯示實際上限，兩者單位都是 bytes。完整歷史在上限內時回傳 `undefined`，由呼叫方送原始歷史。`stablePrefix: false` 或省略選項會使用一般 selector，適用於沒有 cache 重用需求的路由。

有容量壓力時，優先保留原始任務與最新 handoff，只要兩者的 dialogue 能一起放進硬上限。仍有容量時再保護前一個 handoff，以及從最早保留的連續前段。一般 checkpoint 目標為可用容量的四分之三。重建後可依序追加至八分之七。Planner 以觸發點前最多四個原始回合的大小預留追加空間，預留量介於容量的十六分之一與四分之一之間。較大的受保護 dialogue 可使用硬上限。Dialogue 保留 operator 原文、applied steer、圖片引用及最終回答，其餘原始證據可透過既有歷史工具查回。

換窗後的原始追加量到達容量的一半，或近期區段已出現無法容納的回合時，下一次壓力會用較新的連續區段換掉舊前段。換代時原始任務只保留成本較低的完整回合或 dialogue，其餘舊前段會淘汰。一次較大的 handoff 若暫時擠出原始任務，往後遇到兩者能一起放入的請求便恢復原始任務。重建只依提交歷史、計價與有效上限，冷選擇器及暖選擇器得出同樣的切點，當前查詢文字的變動也不影響切點。

每次選擇線性走訪回合的價格。重播期間每個回合只會作為新回合處理一次，最多再作為前一個 handoff 放入一次。換段轉交陣列參考，移除只處理被移走的項目。暖選擇器重用不可變回合的價格。`retention` 只報告數字，`leadingTurns` 與 `recentTurns` 是換窗後的前段及近期段計數。對非空的選取歷史，`leadingBytes + recentBytes + 1` 等於 `selectedBytes`。空陣列計為 2 bytes。計價包含 JSON 和內嵌圖檔的 base64 容量，外接的 host 摘要有獨立計價。`headroomBytes` 是有效歷史上限與所選歷史的差。`checkpoint` 指向觸發檢查點的完成回合 revision，在其後追加期間維持同一值。

實作參考 Pi `38884a8` 的有效切點與近期保留、OpenCode `f1e5f7b` 的有界 tail 和 overflow 餘裕、以及 DSH `da0d984` 的對話順序與工具配對邊界。

The public entry also exports `decodeRecordedSource` and `recordedExcerpt` for recorded `read_file`, `search_text`, `find_references`, and `read_references` replies. The helpers work entirely from the recorded JSON and arguments.

```js
import { decodeRecordedSource, recordedExcerpt } from '@ih-neo/history-context'

const source = decodeRecordedSource({ tool, argumentsJson, content, proposal, platform })
if (source?.kind === 'references') {
  const excerpt = recordedExcerpt(source, { index: 0 })
  // excerpt.offset is the absolute UTF-8 byte offset of the captured preview.
}
```

Completed schema-1 symbol reference pages decode to `kind: 'references'` with the recorded `source`, proposal `revision` when applicable, `id`, `engine`, `query` (`RecordedReferenceQuery`), `total`, `start`, `cursor`, `nextCursor`, and `items` (`readonly RecordedReferenceItem[]`). Items use page-local indices and preserve the recorded range, UTF-8 byte offsets, and exact preview. When an empty page or a continuation produces a `RecordedSearchNote`, its `pattern` is the recorded query path.

`find_references` pages must match the requested path and position on the first page. `read_references` pages must match the requested ID and cursor. Each cursor encodes its page start and the result ID. Running acknowledgments and malformed pages decode to `undefined`. A TypeScript proposal page can carry a compact `RecordedReferenceCoverage` with the selected config, graph counts and digest. Older receipts keep their original shape with no inferred scope. Project inventory pages contain configuration metadata and do not decode as symbol locations.

Read selections use absolute UTF-8 byte positions inside the recorded result. Search and reference excerpts select a captured preview by `index`. Search previews report `offset: null`, while reference previews report `previewOffset`. Excerpts default to a 2048-byte budget capped at 8192 bytes, with truncation at Unicode scalar boundaries.

## 背景摘要切點

從公開入口呼叫純函式 `planHistoryCheckpoint`。傳入目前 session，以及從會話開頭起按對話順序排列的完整 `CompletedTurn` 和各回合的價格。Fork 繼承的回合沿用自己的 `sourceSessionId` 和原 revision，本機回合預設使用目前的 `sessionId`。若 session ID 可以重用，請同時傳入穩定的 `sessionBirth`。

```js
import { planHistoryCheckpoint } from '@ih-neo/history-context'

const plan = planHistoryCheckpoint({
  sessionId,
  sessionBirth,
  completed: completedTurns.map((turn, index) => ({
    turn,
    recentCost: { unit: 'bytes', value: rawHistoryBytes[index] },
    summaryInputCost: { unit: 'tokens', value: transcriptTokens[index] },
  })),
  previous: lastSummary?.source,
  keepRecent: { unit: 'bytes', value: 8_192 },
  availableSummaryInput: { unit: 'tokens', value: 12_000 },
  pressure: {
    provider: {
      input: { unit: 'tokens', value: comparableInputTokens },
      threshold: { unit: 'tokens', value: backgroundThresholdTokens },
    },
    // localHistory: { sessionId, sessionBirth, displaced: { sourceSessionId, inputId, end } },
  },
})

if (plan.kind === 'plan') {
  const { fromIndex, toIndexExclusive, through } = plan.summarize
  const delta = completedTurns.slice(fromIndex, toIndexExclusive)
  // delta 交給摘要器接續上一次摘要，through 是本批的包含式結束錨點。
}
```

- `previous.through` 由 `sourceSessionId`、`inputId` 和 `end` 精確定位。只傳已驗證有效的摘要來源。若提供的 session、session birth 或切點對不上，會回傳 `invalid-previous-through`，由呼叫者決定如何處理。既有摘要覆蓋的前綴不會再被選為本批輸入。
- `keepRecent` 是保留量下限。從最新完整回合往回保留，直到達到下限或用完尚未摘要的回合。即使下限為零，或最新回合獨自就超過下限，也會保留整個最新回合。沒剩可摘要的舊回合時回傳 `no-eligible-prefix`。正在進行的回合應留在這份輸入之外。
- `provider` 和 `localHistory` 可個別省略。Provider 訊號以目前路由可比較的 input tokens 達到明示的背景門檻為準。Local 訊號需要相同的 session 和 session birth，以及同一份歷史快照中被本機 history budget 省略或縮減的回合錨點，且該回合必須落在尚未摘要、也未受近期保護的範圍。兩者都缺乏正面證據時回傳 `no-pressure-evidence`。本機擠出只表示本機預算有壓力。
- `availableSummaryInput` 是扣除舊摘要、固定提示、框架及其他必要預留後，可以用於新回合的容量。每組價格必須與對應容量同單位，且所有量值必須是非負安全整數。混用單位、負值或非整數會丟出 `RangeError`。價格由呼叫者提供，應能在各自的預算內相加。
- `summarize` 從上次 `through` 之後取預算容許的最長完整前綴。索引為左閉右開，`first` 和 `through` 都是包含式錨點。`retained` 是本次切點後的全部原始回合，`protectedRecent` 是其中依近期保留量保護的尾段。若第一個舊回合單獨也超過可用輸入，回傳 `exchange-exceeds-summary-input` 和該回合的錨點、價格及容量。若已有可用批次，且下一個被擋住的舊回合單獨也超量，plan 會附上 `nextOversized`。
- Planner 以一趟掃描核對回合順序、邊界與工具配對，再向後找保護尾段、向前找可負擔的前綴。回傳範圍和錨點，不重排、不複製訊息。主機負責 opt-in、精確 wire 計量、CAS、工作調度、避免重複付費，以及依實際路由組裝可重用快取的請求。

此設計採用 OpenCode `e065beb` 的背景壓力門檻與既有摘要錨點、Pi `582e60b` 的近期保留量和增量摘要、以及 DSH `da0d984` 的連續穩定區間與工具配對原則。連續的切點讓主機能按原順序重建請求前綴。實際快取重用取決於路由和請求內容。

## 進行中回合的工具歷史

每個活躍輸入建立一次 `openActiveTurnWindow(owner)`，沿用分頁工具的 `ResultOwner`。每步傳入從正規歷史取得的當前原生回合，以及既有模型請求使用的 `step` revision。

```js
import { openActiveTurnWindow } from '@ih-neo/history-context'

const { prepare, reader } = openActiveTurnWindow(owner)
const prepared = prepare({ step, entries, sampledThrough })
const candidate = prepared?.project(2, 'exchanges')
// 呼叫方可用 candidate.messages 和 reader 組裝及計量投影請求。
```

每個 `entries` 項目提供 `{ revision, message, originalResult? }`，按對話順序排列，起點是最初 operator 訊息的 admission。保留所有 steer 和圖片，並傳入成對的 assistant request 和依該 request 順序提交的工具結果。Steer 使用自己的 admission revision，所以對話順序可以跨越 revision 的先後。若原生 tool message 已經過分頁或加入顯示資料，請在該項目提供正規歷史中的 `originalResult: { request, callId, content, errorCode? }`。省略時使用該 tool message 的內容及錯誤狀態。`request` 是配對的 assistant revision，結果 revision 來自項目本身。`step` 必須涵蓋所有傳入的 revision。

`prepare` 成功時回傳 `{ step, batchCount, maxCoveredBatches, project }`。批次從 1 起算，每批包含一則 assistant 工具請求及其全部結果。`batchCount` 計入所有完整批次，`maxCoveredBatches` 是保護規則允許的前綴上限。資料破損、配對未完成、沒有配對完整的歷史，或找不到能縮減的前綴時回傳 `undefined`。

`sampledThrough` 可省略。傳入時使用上一個已成功採樣的模型步效果 revision，範圍從 `owner.start` 到目前的 `step`。包含 `read_turn_evidence` 或明確要求 `whole: true` 的 `read_tool_result` 批次，只要最後一個結果的 revision 大於 `sampledThrough`，就保留整批。模型收到整批結果並產生下一批工具請求後，呼叫方可隨下一步更新 `sampledThrough`，讓先前的讀取批次進入可縮減範圍。省略時則各自保護兩類讀取的最新批次。前綴止於最早的受保護批次之前。

| 模式 | 投影方式 |
| --- | --- |
| `outputs` | 保留原生 assistant/tool 配對和完整 args，將較長的舊 tool message 內容換成帶來源、錯誤狀態及顯示摘錄的記號。若涵蓋最後一批，該批必須也有可縮減的結果，並留較長的首尾摘錄。 |
| `exchanges` | 用一則普通 assistant 歷史記號取代每段相鄰的已覆蓋批次。記號含可查回的批次範圍、來源 revision 和錯誤數。後續原生批次完整保留。若涵蓋最後一批，記號保留該批的近期 assistant 文字及至多兩個結果的摘錄。當投影以這則記號收尾時，附上與 `detached` 相同的固定續接提示，並將提示計入候選的 bytes。 |
| `detached` | `count === batchCount` 時可用。用歷史記號取代全部原生工具語法，依序保留 operator 原文、圖片及 steer。若結尾需要續接，加入 `source: 'turn-checkpoint'` 的固定 `[Active-turn projection]` 提示。提示屬於投影，文字完全固定。 |

`project(count, mode)` 從最舊批次算起。回傳 `{ messages, step, mode, throughRevision, coveredBatches, coveredCalls, coveredErrors, originalBytes, projectedBytes, savedBytes }`，或在切點無效、碰到受保護批次或沒有節省時回傳 `undefined`。`throughRevision` 是所覆蓋的最後一批中最後一個結果的 revision，`coveredCalls` 和 `coveredErrors` 計算整段覆蓋的原始紀錄。Bytes 是公開 `Message[]` JSON 的 UTF-8 長度，實際模型請求仍由呼叫方依路由計量。`prepare` 一次驗證配對及計量完整訊息，後續候選重用這些數字和結果摘錄。

### `read_turn_evidence`

Reader 是 `effect: 'read'`、`requiresLiveAdmission: true` 的 `SessionTool`。它核對 `sessionId`、`inputId`、`start`、取消訊號身分及 owner 的存活狀態。查回範圍來自最新已核對的快照，包含仍以原生方式顯示的批次。即使沒有節省空間的候選，完整快照仍可查回。過期 step 的 prepare 不會取代目前快照，同一步或更新 step 的破損輸入會清除目前快照。

| 操作 | 參數 | JSON 回傳 |
| --- | --- | --- |
| 按範圍列舉 | `{ kind: 'list', fromBatch, throughBatch, cursor?, limit? }` | `{ step, fromBatch, throughBatch, cursor, nextCursor, records }`。範圍包含兩端。`cursor` 是範圍內從 0 起算的 call 位置。每頁預設 12 筆，最多 32 筆。`nextCursor: null` 表示到達末尾。 |
| 查回原文 | `{ kind: 'read', request, field, callId?, offset?, limit?, find?, whole? }` | `{ step, batch, request, field, totalUnits, offsetUnit, offset, text, nextOffset, ... }`。`field` 是 `assistant`、`arguments` 或 `result`，後兩者必須提供 `callId`，並回傳對應 call 的紀錄欄位。 |

`records` 的欄位是 `{ batch, request, resultRevision, callId, tool, isError, errorCode? }`。同一個 `callId` 在不同批次可由 `request` 區分。`isError` 記錄歷史中的錯誤狀態。歷史工具的錯誤碼在 JSON 內容中，查回服務本身的拒絕則使用外層 `ToolOutput.errorCode`。

文字頁從 0 起算，使用 UTF-16 單位，預設 2048、最多 4096，頁界保留 surrogate pair。`nextOffset: null` 表示到達末尾。`find` 從 `offset` 起找區分大小寫的字面文字，命中回 `found: true` 和 `matchOffset`，找不到回 `found: false`。`whole: true` 可直接取出完整欄位，搭配 `ToolOutput.inline` 交付，與分頁和查找參數互斥。

實作參考固定提交 DSH `da0d984` 的 surface-order tool pairing、Pi `0cee95f` 的 split-turn 切點、ZCode `a4b4445` 的 grouped microcompact、OpenCode `4069bf1` 的多級 shortening，以及 Codex `4a7cc49` 的 compaction replacement history。這個服務從已提交的公開訊息和結果建立可查回的投影，供主機在模型請求組裝時使用。

## 回合結束後查回原始證據

`readRecordedTurnEvidence(scope, entryAt, query, signal?)` 同步回傳結構化頁面，供操作介面使用。`scope` 由呼叫端選定的已結束回合與投影紀錄組成，包含 `inputId`、`start`、`throughRevision`、`step`、`coveredBatches`、`coveredCalls` 和 `coveredErrors`。`entryAt(revision)` 使用同一 journal 的不可變快照，可直接傳入該快照的 point lookup。它回傳 `{ record: { revision, fact }, anchor? }` 或 `undefined`。

```js
import { readRecordedTurnEvidence } from '@ih-neo/history-context'

const first = readRecordedTurnEvidence(scope, journal.entryAt, {
  kind: 'list', fromBatch: 1, throughBatch: scope.coveredBatches, limit: 12,
}, signal)
if (first.kind === 'list' && first.nextCursor !== null) {
  const next = readRecordedTurnEvidence(scope, journal.entryAt, {
    kind: 'list', fromBatch: 1, throughBatch: scope.coveredBatches, cursor: first.nextCursor,
  }, signal)
}
```

查詢欄位、批次座標、UTF-16 字面查找及分頁規則沿用 `read_turn_evidence`。`kind: 'list'` 頁面提供 `records` 和 `nextCursor`。`kind: 'read'` 頁面提供 `request`、`field`、`totalUnits`，以及命中時的 `text`、`offset`、`nextOffset`。Args 和結果頁面也帶 `callId`、`resultRevision` 和原始錯誤狀態。收到 `revision.digest` 形式的 journal anchor 時，一併回傳 `requestAnchor`、`requestDigest` 及對應結果的 `resultAnchor`、`resultDigest`。

每次 `kind: 'read'` 也回傳 `fieldBytes` 與 `fieldSha256`，分別是所選完整原始欄位的 UTF-8 byte 數與 SHA-256 十六進位字串。分頁與查找共用該完整欄位的值，查找未命中時也會回傳。`requestDigest` 和 `resultDigest` 仍對應 journal 紀錄。每次查回只以固定大小的緩衝區掃描所選欄位，耗時與該欄位長度成正比。列舉頁只回傳紀錄資料。

函式只查閱 `start` 至 `throughRevision`。`start` 必須是該輸入的 `turn/start`，`throughRevision` 必須是覆蓋前綴最後一個完整批次的結果，且不大於 `step`。函式先核對起點及終點，再掃描這段連續 revision，驗證 request/result 配對、來源和三個覆蓋計數，完成後才回傳頁面。掃描只保留當前批次及本頁的資料，文本分頁直接切原始字串。呼叫端以已結束回合的快照提供查回範圍，回合的終止紀錄可位於範圍之外。

掃描遇到 `turn/approval-policy` 時，會核對 `inputId` 和 `start`，不符即回傳 `record-mismatch`。政策切換不產生模型訊息或可查回的工具證據，也不改變待處理的呼叫、已記錄的審批決定或覆蓋計數。core 在回放 journal 時驗證政策版本和切換條件。

拒絕時回傳 `{ kind: 'unavailable', reason }`，其中 `reason` 是 `invalid-scope`、`invalid-query`、`record-mismatch` 或 `out-of-range`。取消時由 `AbortSignal.throwIfAborted()` 拋出取消原因，`entryAt` 回報的讀取例外也直接傳回呼叫方。

## 已提交工具輸出目錄

`createRecordedOutputIndex({ sessionId, birth, headAnchor, records }, signal?)` 非同步驗證主機已授權的不可變記錄，保留傳入順序，回傳 `{ page, describe, dispose }`。`birth` 是 journal 世代 digest，`headAnchor` 是該觀察範圍包含式的 `revision.digest`。主機先核對 journal、工具請求與結果配對，並按操作者或模型的權限決定能傳入哪些記錄。模型查回的範圍由主機限於當前 actor 的讀取切點。索引對來源世代、配對座標和 alias 做一致性檢查，資料不一致會丟出 `INVALID_RECORDED_OUTPUT`。

每筆輸入為 `{ sourceSessionId, sourceBirth?, inputId, start, request, revision, requestAnchor?, resultAnchor?, callId, tool, content, errorCode?, provenance, viewId? }`。`native` 使用目前 scope 的來源身分，允許從 scope 補入 `sourceBirth`，結果須在 `headAnchor` 內。`inherited-original` 需要原始 `sourceBirth` 與 `resultAnchor`。這兩種記錄都使用 `recordedOutputRef(sourceBirth, resultAnchor)`，同一原始結果在合法的來源與 fork 之間沿用同一 ref。`inherited-view` 的 ref 依 child birth 與保存的 view 身分產生。後續追加工具結果或冷開同一 child 時沿用該 ref。View 標記為 `exact: false`，並省略原始請求與結果的 anchor 欄位。主機可以用 `viewId` 區分同一 child 內的多份繼承 view。

`inputId` 和 `callId` 沿用 native journal 的字串規則，去除首尾空白後須有內容。目錄保留 ID 原文，並以完整字串比對 `inputId` 篩選。

```js
import { createRecordedOutputIndex, recordedOutputCursorScope } from '@ih-neo/history-context'

const index = await createRecordedOutputIndex(scope, signal)
try {
  const page = await index.page({ kind: 'find', query: 'compiler error', tool: 'read_job', limit: 5 }, signal)
  if (page.kind === 'find' && page.rows.length) {
    const { ref, offset } = page.rows[0]
    const passage = await index.page({ kind: 'read', ref, offset, limit: 1024 }, signal)
    const resume = page.nextCursor ? recordedOutputCursorScope(page.nextCursor) : undefined
  }
} finally {
  index.dispose()
}
```

| 查詢 | 參數 | 回傳 |
| --- | --- | --- |
| `list` | `ref?`、`tool?`、`inputId?`、`cursor?`、`limit?` | `{ kind: 'list', rows, nextCursor }`。Rows 為公開記錄欄位，包含 `ref`、`exact`、`status`、`totalUnits`，並省略原文與 `viewId`。`status` 是 `recorded` 或 `error`。 |
| `find` | `list` 參數加 `query` | `{ kind: 'find', rows, nextCursor }`。每次字面命中一列，附 `offset`、`line`、`snippet` 和 `snippetOffset`。匹配區分大小寫並包含重疊命中。搜尋字面長度為 1 至 256 UTF-16 units，每則摘錄最多 320 units。 |
| `read` | `ref`、`offset?` 或 `line?`、`limit?`、`tool?`、`inputId?` | `{ kind: 'read', record, text, offset, nextOffset, offsetUnit, totalUnits, pageBytes, fieldBytes, fieldSha256, contentJsonSha256, fingerprintScope }`。 |

列舉與查找預設 12 列、最多 32 列。讀取預設 2048 units，允許 `limit` 最小 2、最多保留 4096 units。Offsets 是從 0 起算的 UTF-16 位置，行號從 1 起算，LF 和 CRLF 各計一個換行。讀取正常分頁會保持 surrogate pair 和 CRLF 完整。`pageBytes` 是回傳片段的 UTF-8 長度。`fieldBytes` 與 `fieldSha256` 是保存的完整欄位經 UTF-8 編碼後的 byte 數與 SHA-256，與 journal anchor 的 digest 各有用途。Text 保留原始 UTF-16 字串中的 lone surrogate，其 UTF-8 計價及 SHA-256 依 Node 的標準 UTF-8 取代規則。

`contentJsonSha256` 計算完整 `JSON.stringify(content)` 的 UTF-8 SHA-256，包含外層引號與逸出字元，沿用 live 結果摘錄的計價。這個 digest 可區分 UTF-8 會以同一替代字元編碼的 lone surrogate。兩種 digest 都由同一次分段掃描計算。`fingerprintScope` 為 `original` 或 `view`。繼承 view 的 digest 只對保存的 view 文字有效。

`recordedOutputCursorScope(cursor)` 回傳 `{ birth, headAnchor }` 或 `undefined`。它只提供查詢提示。跨進程續頁時，主機必須核對該世代及 head anchor、重建原可見範圍，再傳入原查詢與 cursor。Cursor 繫結可見記錄、觀察 head、查詢種類、篩選和查找字面，續頁可改 `limit`。查找續頁會依保存文字驗證 cursor 的行號，每筆記錄可重用一個曾從原文算出的行號座標。格式或位置錯誤回 `invalid-cursor`，快照或查詢不符回 `stale-cursor`。已找到記錄但指定的行號或 offset 無效時回 `invalid-query`，缺失或不在可見範圍的 ref 回 `unavailable`。所有拒絕均包在 `{ kind: 'unavailable', reason }`。`describe(ref)` 只回可見的公開欄位或 `undefined`。

索引借用原始字串，一次建立可見資料的 metadata。列舉只計量字串長度。查找與首度回傳完整欄位 digest 的工作依區段執行，可由 `AbortSignal` 取消。`dispose()` 取消進行中的頁面工作，並釋放索引與 digest 快取。這個介面沒有 producer、磁碟或模型呼叫。參考 Pi `38884a8` 與 OpenCode `38432af` 的有界輸出讀取、以及 DSH `da0d984` 將投影與來源事件分開的做法。Neo 的原文來自既有已核對的 journal 或 fork 證據。
