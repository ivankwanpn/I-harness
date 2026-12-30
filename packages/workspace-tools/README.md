# @ih-neo/workspace-tools

對指定工作區內的 UTF-8 檔案做版本化讀取、檔名搜尋及內容搜尋。主機也可以為已核准的操作掛載建立及編輯工具。

```js
import { workspaceFileReader } from '@ih-neo/workspace-tools'

const read = await workspaceFileReader(workspace)
const page = await read({ path: 'README.md' }, new AbortController().signal)
console.log(page.content)
```

下一頁可帶回 `nextOffset` 與 `version` 核對同一份來源。搜尋使用套件宣告的 RE2JS。

## 操作者預覽與檔案位置

`await workspaceFileByteReader(workspace, original)` 回傳限定格式的唯讀函式。呼叫 `await read({ path, version? }, signal)` 取得 `{ path, version, totalBytes, content }`，其中 `content` 是整份檔案的獨立 `Uint8Array`。工作區身分、排除目錄與版本沿用文字讀取器。只接受 PNG、JPEG、GIF、WebP（每檔至多 10 MiB）或 PDF（至多 20 MiB）。副檔名不分大小寫。

主機讀取器和 Git 提案共用 `readPreviewBytes(path, totalBytes, signal, fill)`。呼叫端先核對檔案身分。此函式檢查副檔名和大小，再將已配置的陣列交給 `fill` 填入。該回呼須回傳實際寫入的位元組數。長度和檔頭符合才交付內容。格式不支援、檔頭不符、過大分別回報 `UNSUPPORTED_PREVIEW_FORMAT`、`INVALID_PREVIEW_FORMAT`、`FILE_TOO_LARGE`。顯示端仍須完整解碼和驗證格式。

`await workspaceItem(workspace, original, { path, kind, version? }, signal)` 核對既有實體位置，回傳 `{ path, kind, version }`。輸入為工作區相對路徑，回傳絕對路徑。`kind` 為 `file` 或 `folder`，資料夾可帶一個結尾斜線。只查中繼資料，拒絕連結、多重硬連結檔案、非一般項目、私有目錄與過期版本。主機須於使用者明確操作時重新核對，並自行決定允許的系統動作。這些函式不會開啟應用程式，也不加入模型工具。

若工作區涵蓋主機私有目錄，主機可在 `WorkspaceIdentity` 的 `dev`、`ino` 以外傳入 `excludedRoots`，列出要排除的絕對路徑及其實體路徑。檔名搜尋不會進入這些目錄，檔案讀取及全文搜尋也會核對連結解析後的位置。為避免多重硬連結指向私有資料，有排除規則的工作區只列出和讀取單一連結的檔案。建立、編輯及單檔復原沿用同一組排除規則。

## 批次讀取

`await workspaceBatchReadTool(workspace, original)` 建立唯讀的 `read_files`，僅接受 `{ paths: string[] }`。以 `/` 分隔的工作區相對路徑限 1–6 個，每個最多 2048 個 UTF-16 單位，`paths` 陣列的 JSON 最多 4 KiB。逐檔核對實體路徑、工作區身分與排除規則，取消會停止整批。

解析 `content` 得到 `{ files }`，每個位置對應原請求的同一個位置。同批內只有字串完全相同的路徑共用一次讀取，不會因為內容相同而合併不同路徑。

- 首次成功的項目含 `path`、`content`、`version`、`totalBytes`。若有 `nextOffset`，用 `read_file({ path, offset: nextOffset, version })` 續讀。位移以原檔 UTF-8 位元組計算。
- 同一路徑後續的成功項目只有 `{ path, duplicateOf }`。`duplicateOf` 是該路徑在原請求中首次出現的索引（從 0 起算）。例如 `["a", "a", "b", "b"]` 都成功時，第二項指向 `files[0]`，第四項指向 `files[2]`。從被指向的項目取得內容、版本及續讀位置。
- 失敗項目即使重複也各自保留 `path`、`errorCode` 和 `guidance: { nextAction, retrySameRequest: false, message }`。缺檔時用 `find_files` 定位，檔案已變動時用 `read_file` 重讀，拒絕存取或越界時 `stop`。建議不含主機錯誤原文，也不會自動重試。

每檔第一頁最多 2 KiB。整批 JSON 最多 7 KiB，先計入路徑、引用、錯誤建議及其他欄位，再由各個不同的成功路徑分享剩餘空間。若跳脫後超出預算，會在完整字元處截斷並回傳 `nextOffset`。

## 工作區文字寫入

`workspaceEditTools(workspace, original)` 回傳兩個 `SessionTool`。主機傳入工作區的實體絕對路徑，以及**綁定時**由 `stat(workspace, { bigint: true })` 取得的 `{ dev, ino }`。兩個工具都宣告 `effect: 'write'`、`requiresLiveAdmission: true` 和 `confirmEachCall: true`，由主機與核心處理掛載及核准。工具直接操作工作區檔案，無需 Git。

```js
import { workspaceEditTools, workspaceReadTool } from '@ih-neo/workspace-tools'

const files = [
  await workspaceReadTool(workspace, original),
  ...workspaceEditTools(workspace, original),
]
```

- `create_workspace_file({ path, content })` 以相對於工作區根目錄的 `/` 路徑建立新檔，允許空內容；缺少的父目錄會在工作區內逐層建立，既有目錄直接沿用。每次新增目錄前會核對親目錄的實體身分，建立後固定新目錄；若父層是檔案則回報 `WORKSPACE_PARENT_NOT_DIRECTORY`，是連結、名稱別名或權限不足則分別拒絕或回報 `FILE_ACCESS_DENIED`。使用最終父目錄的獨佔暫存檔，透過檔案系統的硬連結操作建立新名稱，再移除自己的暫存名稱。若已有同名檔案或目錄，保留原項目，不覆寫。確定失敗或發佈前取消時，只移除本次建立且仍為空、身分未變的目錄；已被其他項目佔用或無法確認的目錄會保留。
- `edit_workspace_file({ path, version, oldText, newText })` 使用 `read_file` 的版本。非空的 `oldText` 優先逐字匹配且只可出現一次，重疊也計數。完全找不到時才嘗試單一 LF 與 CRLF 等價匹配；此時統一換行的替換文字會沿用匹配段的換行格式。混合換行的搜尋文字仍須逐字匹配。`newText` 可為空。替換範圍以外的 BOM、換行及其他位元組保持原樣，保留一般權限位元。
- 路徑以 `/` 分隔，限工作區內的實體目錄和一般檔案；`create_workspace_file` 不會沿連結或 `..` 在另外的位置建立目錄。拒絕絕對路徑、走訪、連結、junction、多重硬連結、VCS 中繼資料、裝置名稱與路徑別名。檔案輸入和結果上限均為 2 MiB（透過 PTC 傳遞時另受字串及訊框大小限制），須為不含 NUL 的有效 UTF-8。唯讀檔及帶特殊權限位元的檔案不可編輯。
- 成功後實際讀回核對，`content` 是含 `path`、`version`、`totalBytes` 的 JSON。`edit_workspace_file` 另含 `line`，是 `oldText` 在修改前檔案中的起始行號（1 起始），供差異預覽標示行號。發佈前取消會清理可確認身分的暫存檔。若無法確認發佈或清理結果，回傳 `outcomeUnknown: true` 與錯誤碼，請先檢查工作區再決定後續操作。

### 預覽與復原單一檔案

成功的編輯收據另含 `restore.offset` 和 `restore.original`，分別是替換起點的 UTF-16 位移及修改前檔案原始位元組的 SHA-256。主機可由已提交的呼叫和成功收據重建 `WorkspaceEditStep[]`，依發生順序呼叫公開的 `prepareWorkspaceRestore(workspace, original, path, steps, signal)`。這是主機操作，不會註冊模型工具。資料只可來自經主機核對的日誌。

預覽回傳 `action`、`currentBytes`、`restoredBytes`、`digest` 和一次性的 `apply(digest, signal)`。主機展示反向差異並取得確認後才執行。第一步為新增、內容和所有版本均與收據吻合時，`remove` 只移除該新檔。其餘 `restore` 只還原該檔內容，保留原有編碼、換行與一般權限。檔案版本、內容或父目錄變動時會拒絕。若同一工具模組正在寫入該檔，`apply` 回傳 `errorCode: 'FILE_BUSY'`，此次復原尚未派送。工具不操作 Git 索引或其他檔案，亦不刪除父目錄。

### 競寫與復原

編輯前先確認檔案系統支援硬連結。工具在同一父目錄建立獨佔的 `.ih-edit-XXXXXX` 復原目錄，將目標按原檔名移入，再核對移出的檔案身分、大小、修改時間、權限、擁有者及完整位元組。核對相符才用硬連結發佈新版，目標位置若被搶先佔用，連結操作會失敗。讀回新版並再次核對移出的檔案後，才移除舊檔。清理只移除已核對的項目及空目錄。

- 若其他程序在移出前更換了目標，工具只在原位置空缺時將移出的安全一般檔案連結回去，回報 `FILE_CHANGED`。移動及連結可能改變 `ctime`，請重新讀取版本。移出後、發佈前收到取消也會嘗試復原。
- 若第三方已佔用目標或無法安全清理，工具會保留衝突項目，回傳 `outcomeUnknown: true`。解析 `content` 的 `recoveryPath` 可取得相對於工作區的復原檔或目錄位置。請核對兩邊內容後再處理，避免直接覆蓋任一版本。
- 移出與發佈之間，其他程序可能短暫看不到目標。若程序中斷，請到原檔的父目錄檢查 `.ih-edit-XXXXXX/<原檔名>` 與目標。若目標仍空缺，核對復原檔後再放回。工具不會自動清除先前中斷留下的目錄。

同一個工具模組會拒絕同一路徑的並行寫入。這套流程無法鎖住其他程序持有的檔案控制代碼，也無法在單次系統呼叫中完成整個替換。它不保證斷電後的目錄持久性，或保留自訂 ACL、延伸屬性及額外資料流。

若收到編輯要求時版本已過期，錯誤訊息會列出要求的版本與當前版本。主機可傳入 `workspaceEditTools(workspace, original, reviewedFile)` 的第三個參數。發生版本衝突時，`reviewedFile(path, version, context)` 只可回傳同一會話、檔名及版本已提交的 `read_file` 首頁 `{ content, totalBytes }`。缺乏可信紀錄時回傳 `undefined`。最多採用 64 KiB，截短時明示只比對先前讀過的前段。這份資料只供展示，不會放行寫入。

主機可傳入第四個參數 `authorizeWrite(context, phase, path)`，用同一筆原始呼叫核對當前執行權。在新增父目錄（`mkdir`）、移出原檔（`capture`）及發佈新檔（`publish`）前會各自查驗。只有回傳或非同步解析為 `true` 才繼續。權限失效或無法核實時停止寫入，安全復原已移出的原檔。若復原也受阻，回報結果未知並保留復原位置。

已有原始讀取或在準備編輯後才發生衝突時，`workspaceConflictDiff(reviewed, current)` 比對兩份已核實的 UTF-8 位元組，只列首處有差異的文字行，每邊節錄最多 240 個 UTF-16 單位。無法安全讀取現況時省略文字節錄。

主機可使用 `publishWorkspaceFile(workspace, change, signal)` 交付已檢閱的單檔變更。此入口不會掛載為模型工具。呼叫方須先取得授權，並固定 `change.path`、從工作區根目錄開始的實體父目錄 `parents`（各自的 `dev` 和 `ino`）、原檔 `before: { info, bytes }` 和結果 `after`。其中 `info` 是對應原檔的 bigint stat，兩份內容均用 Buffer。新增檔案時 `before` 為 null，可選 `executable`。移除時 `after` 為 null。套用時重驗版本和原始位元組，使用上述復原目錄與獨佔發佈流程，回傳 ToolOutput。

## 來源文字座標

`indexSourceText(text)` 在記憶體中為一份原始 UTF-8 文字建立索引。呼叫端保留該份文字對應的版本，並可重複使用索引查詢該版本的座標與預覽。解碼時須保留前置 BOM，例如用 `new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`。

```js
import { indexSourceText } from '@ih-neo/workspace-tools'

const source = indexSourceText('\uFEFFA😀\r\nB')
source.positionAtByte(4) // { line: 1, column: 3 }
source.offsetAt(2, 1) // 10
source.range({ line: 1, column: 3, endLine: 1, endColumn: 5 }, 4)
// {
//   line: 1, column: 3, endLine: 1, endColumn: 5,
//   offset: 4, lineOffset: 0, matchBytes: 4, previewOffset: 4, preview: '😀'
// }
```

- 行與欄從 1 起算，欄以 UTF-16 code unit 計算。CRLF、LF、CR 各算一次換行。行尾座標在換行符號前，尾端換行後保留空白行。BOM 佔一欄及三個 UTF-8 位元組。
- `range` 的結束座標為半開區間的右端點，可跨行或等於起點。`offset`、`lineOffset` 與 `previewOffset` 分別是區間起點、起始行行首及預覽起點在原文中的絕對位元組偏移，從 0 起算。`matchBytes` 是整段區間的位元組數。
- `previewBytes` 預設為 384，可指定 0 至 8192 的整數。`preview` 是原文中連續的 UTF-8 內容，優先保留完整的起始行。預覽涵蓋起點，並在預算足夠時納入從起點開始的第一個完整 Unicode scalar。起點位於換行符號時，預覽可包含該符號。若 scalar 超出預算，起點可恰好落在預覽尾端。預覽大小與 `matchBytes` 各自獨立。
- 非字串來源或非物件的區間參數會丟出 `TypeError`。未配對的 surrogate、非整數或越界數值、切開 scalar 或 CRLF 的座標，以及反向區間會丟出 `RangeError`。驗證依序檢查起點、終點、區間順序及預覽預算。

## PTC 唯讀可信標記

本套件的 `read_file`、`read_files`、`find_files`、`search_text` 四個唯讀工具明確標記 `concurrencySafe: true`，並公開其 frozen `*Definition` 供主機驗證。`create_workspace_file`/`edit_workspace_file` 維持 write、confirmEachCall 且不標記；local-session 的 proposal 分支會把帶共享 cursor cache 的 readers 覆寫為非並行。PTC 的 `ptc.tools` 只接受實際掛載且具備 read + concurrencySafe:true 中繼資料的工具；F2 的 `ptc.writeTools` 是另一個明確的 host opt-in，只接受這兩個真實內建 write＋confirmEachCall workspace 工具（加上 requiresLiveAdmission 與封閉 schema），且排程上為排他屏障、逐次經 core 審批；Desktop 預設仍只設唯讀 `ptc.tools`；operator startup env `IH_NEO_DESKTOP_PTC_WRITE_TOOLS` 可明選 F2 builtins，仍逐次經 normal approval card，並無 PTC 專用 UI。
