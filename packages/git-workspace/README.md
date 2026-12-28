# @ih-neo/git-workspace

## 操作者圖片與 PDF 預覽

建立會話前，`await initialProposalFileBytes(workspace, { path }, signal)` 讀取初始 Git 基準。提案建立後，`await proposal.readFileBytes({ path, revision?, version? }, signal)` 只讀取提案樹的普通 blob。回傳 `{ path, revision, version, totalBytes, content }`，其中 `version` 是目標 blob ID，`content` 是獨立的 `Uint8Array`。

未同時提供兩個版本欄位時，請求必須與目前提案相符。歷史檔案須同時提供該次提交的 `revision` 和該檔的 `version`。主機核對提交位於提案基準和目前版本之間，再核對路徑、物件 ID、大小與讀回的 blob。提案沒有這個檔案時不會改讀工作目錄。

PNG、JPEG、GIF、WebP 上限 10 MiB，PDF 上限 20 MiB。檢查副檔名、大小和檔頭後，顯示端仍須驗證完整格式。此入口不加入模型工具。

## 可導覽的變更清單

`await readDirectoryStatus(workspace, assertWorkspace, signal)` 給桌面檢閱使用。一次讀取以 NUL 分隔的 Git 狀態，包含未追蹤檔案。回傳的 `text` 用來顯示，`entries` 依相同順序包含 `display` 及可安全使用的 `path`。改名記錄只以新路徑作為跳轉目標。不支援的名稱只能顯示。不要把格式化過的狀態文字轉回檔案路徑。模型的 `read_git_changes` 維持原來的文字上限。

## 在獨立目錄工作

`prepareGitWorktree(workspace, root, signal)` 由主機傳入目前 Git 根目錄及放置新工作樹的絕對目錄。預覽只讀取目前提交、分支與變更統計，不會建立檔案或更新索引。回傳 `source`、`target`、`head`、`branch`、`changes`、`digest` 和一次性 `create(digest, signal)`。變更按已暫存、未暫存、未追蹤及衝突計數，同一檔案可能同時有兩類修改。

確認後，主機使用同一份預覽的 `create` 建立分離 HEAD 的 Git 工作樹，回傳 `{ path, directoryId, head, digest }`。只從已核對的提交檢出，不複製原目錄未提交的內容，不切換原分支，不啟動子模組或執行專案 hook。只允許新的空目錄。預覽後分支或變更清單不同時，請重新預覽。自訂檢出處理器、非根目錄和沒有提交的儲存庫不支援此操作。

工作樹獨立於對話，關閉視窗後會保留。主機可將它當成一般工作目錄開啟，檔案操作、測試及檢閱均使用這個路徑。若收到 `WORKTREE_UNCONFIRMED`，先核對目標位置及 Git 工作樹清單。套件不會自動清除新目錄或覆寫已有檔案。

提供按需查詢 Git 變更、版本化讀取、差異檢閱與獨立提案功能。一般桌面對話可直接使用工作區檔案工具，無須先建立提案。

## 查詢工作區

`trackedAndUnignoredFiles(workspace, signal)` 使用 Git 的索引和忽略規則列出可搜尋的路徑。從子目錄查詢只會傳回該範圍內的相對路徑。Windows 上，若工作樹根目錄超過 Git 可切換的路徑長度，只對這次列檔建立暫時的短目錄。子目錄使用目錄連接，根目錄的一般檔案僅保留名稱，只有根目錄的 `.gitignore` 需要複製內容。結束時逐項移除暫存項目。工作區檔案工具仍會在原目錄檢查檔案是否存在及可供讀取。

`gitChangesTool(workspace, assertWorkspace)` 建立唯讀工具 `read_git_changes`。主機提供實體目錄及重新核對其身分的非同步函式。只有模型呼叫工具時才查詢 Git。`view` 可選 `status`、`staged` 或 `unstaged`，可另傳相對路徑 `path`。未追蹤檔案可在狀態清單中看到。這個工具不建立儲存庫、不執行暫存或提交。Git 不可用或所選目錄不是儲存庫根目錄時，回傳 `available: false`。

## 獨立提案

明確指定提案的主機可在有初始提交的本機 Git 工作樹中建立獨立提案。

```js
import { newProposalBinding, openGitProposal } from '@ih-neo/git-workspace'

const binding = await newProposalBinding(workspace)
const proposal = await openGitProposal(workspace, binding)
console.log((await proposal.status()).revision)
```

模型寫入取得提案專屬的提交。實體工作區交付另有預覽與確認收據。補丁語法的上游授權隨套件放在 `src/patch/LICENSE`。

實體工作檔的交付保留 Git 補丁預檢、原檔備存、提案版本與索引核對。確認後逐檔交由 `@ih-neo/workspace-tools` 固定父目錄、核對移出的原檔並獨佔發佈，防止預檢後的外部儲存被覆寫。遇到衝突會停止後續寫入，保留先前已發佈的檔案，按實測分列 `not-applied`、`partial` 或 `unconfirmed`。能重新核實文字時，收據的 `conflict` 提供相對路徑與首處差異。若復原遭第三方佔位阻擋，請同時檢查 `recoveryPath`。多檔交付不保證全部成功或全部回滾。

## 檢閱變更與統計

```js
import { stagedWorkspaceDiff } from '@ih-neo/git-workspace'

const summary = await proposal.review({ statistics: true }, signal)
const { files, insertions, deletions, binary } = summary.statistics
const staged = await stagedWorkspaceDiff(workspace, { statistics: true }, signal)
```

- `proposal.review` 比較此提案的 `base` 與本次讀取的提案版本。`stagedWorkspaceDiff` 比較普通 `HEAD` 與本次讀取的 Git index，只計已暫存內容。尚無初始提交時以空樹為基準。讀取暫存區摘要或明細前後的 `HEAD` 提交若不同，包含期間建立初始提交，會得到 `REVIEW_CHANGED`。
- 傳入空的 `ReviewRequest` 會取得含 `source`、`revision`、`version`、`files`、`skippedNames` 的摘要。只有摘要請求明確指定 `statistics: true` 才附加 `statistics`。原有的 `files` 清單仍只含 `{ path, status }`。
- `ReviewStatistics` 中的 `files` 是變更路徑總數，含二進位檔和只改權限的檔案。改名沿用檢閱清單的刪除與新增兩筆。`insertions`、`deletions` 是文字增刪行數，`binary` 是 Git 判定的二進位檔數。
- 同一次 Git diff 讀取原始清單與統計，逐筆核對路徑。檢閱不執行外部 diff 或 textconv，不更新 index、Git 物件、refs 或工作樹。未合併項目、無法解碼的檔名或無法核對的統計會得到 `REVIEW_INVALID`。超出 Git 輸出上限會得到 `GIT_OUTPUT_TOO_LARGE`。失敗時應省略統計，只有成功讀取的空清單才顯示全零。
- 普通清單的 `version` 沿用來源、比較範圍與原始 Git 差異清單計算，未包含行數與二進位判定。傳入 `{ version }` 可核對清單，傳入 `{ path, version }` 可取得該版本的單檔 `diff`。版本不符會得到 `REVIEW_CHANGED`。
- 提案與 index 都不計入工作樹未暫存的編輯或未追蹤的檔案。統計與 patch 由本次執行的 Git 依目前倉庫設定及屬性規則產生，包含工作樹中的 `.gitattributes`。未暫存的屬性變更或 `core.bigFileThreshold` 調整都可能在清單版本相同時改變行數和二進位判定。即時概覽應重新請求 `{ statistics: true }`，不可只按普通清單的 `version` 快取數字。
- 檔案與同名目錄互換時，單檔明細只包含指定路徑。極長檔名可列入摘要與統計，若超出系統的 Git 命令列參數預算，單檔檢閱會得到 `REVIEW_PATH_TOO_LONG`。回合與撤回檢閱也沿用這項限制。

## 檢閱單一回合

主機先從該回合已核實的工具請求與成功提交的收據，按發布順序建立 `steps`。每個 `ProposalTurnStep` 包含原父提交 `parent`、新提交 `revision` 和收據的 `operation`。主機負責確認回合歸屬與清單完整性。Git 只能驗證這串提交是否連續且屬於目前提案。請勿直接採用介面傳入的提交範圍。

`proposalOperationId(binding, ctx)` 使用發布時相同的函式，從 `binding.ref` 和原呼叫的 `sessionId`、`inputId`、`start`、`request`、`callId` 推導操作 ID。它不讀寫 Git，也不驗證收據。即使兩個提案共用提交歷史，主機仍須核對原始提案、呼叫與首次發布結果，排除撤回提交與跨回合重播。

```ts
import { proposalOperationId } from '@ih-neo/git-workspace'

// create_file、edit_file 的 ctx 和 request 來自已核實的原始工具呼叫。
if (
  receipt.ref !== binding.ref ||
  receipt.path !== request.path ||
  receipt.operation !== proposalOperationId(binding, ctx)
) {
  throw new Error('無法確認這筆編輯的歸屬')
}
const step = { parent: request.revision, revision: receipt.revision, operation: receipt.operation }
```

補丁可使用 `observePatch` 核對完整請求與發布結果。符號改名使用 `observeTextEdits` 核對原始文字編輯請求、摘要與操作收據，取收據的 `base` 作為該步的 `parent`。

```ts
const turn = await proposal.reviewTurn({ steps }, signal)
const file = turn.files[0]
if (file) {
  const detail = await proposal.reviewTurn({ steps, path: file.path, version: turn.version }, signal)
  console.log(detail.diff)
}
```

- `reviewTurn(request, signal?)` 只讀取綁定提案的歷史。`ProposalTurnReviewRequest` 要求非空的 `steps`，提交 ID 須為完整 SHA-1 或 SHA-256，操作 ID 為 64 位小寫十六進位字串。每筆原始提交都必須只有一個父提交，且父提交與 `IH-Neo-Operation` 必須符合該步證據。
- `ProposalTurnReviewSummary` 含 `source: 'proposal'`、最後一步的 `revision`、`version`、`statistics`、`files` 和 `skippedNames: 0`。從首步的 `parent` 到末步的 `revision` 計算一次淨差異。同檔多次修改只列一次，已抵銷的修改不列入。每個 `ReviewFileStatistics` 含 `path`、`status`、`insertions` 和 `deletions`，二進位檔的兩個行數均為 `null`。
- 回合的 `version` 綁定實體庫、提案、提交序列與逐檔差異，包含增刪行數與二進位判定。正常追加提交或撤回後，仍可檢閱留在提案歷史中的原回合。
- 提案歷史以串流核對至 `base`，完整歷史的輸出不受一般 Git 緩衝上限限制。同一個已開啟的提案只在 tip 和全部步驟相同時重用最近一次成功的父鏈驗證摘要。每次檢閱都會重新核對操作、讀取全回合統計並確認目前提案版本。
- 單檔檢閱須提供相同 `steps`、摘要的 `version` 與清單中的完整 `path`。`ProposalTurnReviewDetail` 含 `source`、`revision`、`version`、`path` 和 `diff`。產生 patch 時會一併核對該檔案的模式、物件 ID、狀態、路徑與增刪行數。若 Git 改判為二進位檔或統計有變，會拒絕明細並回傳 `REVIEW_CHANGED`。
- 無效識別碼或空清單會得到 `INVALID_TURN_REVIEW_REQUEST`。跳過提交、父提交或操作不符、合併歷史或無法證明屬於提案時會得到 `TURN_REVIEW_UNCONFIRMED`。路徑或版本不符會得到 `REVIEW_CHANGED`，讀取中提案前進會得到 `STALE_PROPOSAL`。此方法不會寫入 Git，撤回仍須另走預覽與確認流程。

## 撤回提案編輯

主機從已開啟的提案取得預覽，顯示原版本、目標及受影響的檔案。操作者選取檔案時再讀取該檔案的差異，確認這份預覽後才呼叫 `applyRewind`。這些方法不會加入模型工具清單。

```ts
const { revision } = await proposal.status()
const preview = await proposal.previewRewind({ revision }, signal)
const proof = { revision: preview.revision, target: preview.target, digest: preview.digest }
// 以選取清單第一筆為例。每次切換檔案沿用同一份預覽證據。
const selected = preview.files[0]!
const detail = await proposal.reviewRewind({ ...proof, path: selected.path }, signal)
console.log(detail.diff)
// 取得操作者對整份預覽的確認後再套用。
const receipt = await proposal.applyRewind(proof, signal)
// 要還原這次撤回，需再次預覽及確認。
const restore = await proposal.previewRewind({ revision: receipt.revision, target: receipt.parent }, signal)
```

- `ProposalRewindRequest` 的 `revision` 是目前提案完整 commit ID。省略 `target` 時選上一個提交，也可提供已知祖先的完整 commit ID。範圍從原始 `base` 到目前版本的父提交，拒絕名稱、縮寫、其他分支與夾有合併提交的提案歷史。
- `ProposalRewindPreview` 含 `base`、`revision`、`target`、`digest` 和 `files`。每筆 `{ path, status }` 採從目前版本到目標的 Git 差異方向。預覽只讀，摘要綁定實體倉庫、提案 ref、base、兩個版本和完整差異清單。無法顯示所有檔名時拒絕整次操作。
- `reviewRewind(request, signal?)` 接受 `ProposalRewindReviewRequest`，須提供預覽的 `revision`、`target`、`digest` 與清單中的完整 `path`。回傳 `ProposalRewindReview`，形狀為 `{ source: 'proposal', revision, version, path, diff }`。`diff` 只包含該檔從目前提案退回目標的 Git patch。`version` 是 Git 差異清單版本，檢閱其他檔案和套用時仍使用原預覽的 `digest`。
- 檢閱會重驗祖先和摘要，核對 Git 回傳的路徑與物件，再確認目前提案版本。路徑按字面精確比對，清單外路徑會得到 `REVIEW_CHANGED`。省略路徑或目標會得到 `INVALID_REWIND_REQUEST`。檢閱不會寫入 Git 物件、refs、index 或工作樹。
- `applyRewind` 以 `ProposalRewindConfirmation` 重驗預覽，使用目標 tree 建立一個新提交，並在同一個 ref transaction 比對 base 和原 tip。`ProposalRewindReceipt` 包含原 tip `parent`、新提交 `revision`、`target`、`digest`、`files` 和 `operation`。原歷史、普通 HEAD、index 和實體檔案維持原狀。已交付到工作樹的變更需另走交付流程。
- 沒有可撤回的編輯或兩個版本的內容相同時會得到 `NO_CHANGE`。目標不在範圍內會得到 `REWIND_TARGET_UNAVAILABLE`，摘要不符會得到 `REWIND_DIGEST_MISMATCH`，提案已前進會得到 `STALE_PROPOSAL`。三個方法都可省略 `signal`。取消會阻止尚未發出的發布，已發出的原子更新會等待結果，競爭或取消可能留下未被引用的 Git 物件。

## 比對儲存版本的檔案

```ts
const snapshot = await proposal.fileSnapshot(signal, expectedRevision)
const blobs = await snapshot.blobs(['src/example.ts', 'read me.txt'], signal)
```

`blobs(paths, signal)` 回傳 `Promise<ReadonlyMap<string, string>>`，把 `snapshot.revision` 中存在的一般檔案路徑對應到完整 Git blob ID，包含可執行檔。遺失路徑、目錄、符號連結和 submodule 不會出現在結果。用於查詢任意 tree entry 是否存在的 `snapshot.existing` 也涵蓋這些非一般檔案的項目。兩個方法共用路徑檢查及分批的 Git tree metadata 查詢。

## 搬移指定的 Git 提案

主機以 operator 已選定的根對話取得原本的 `ProposalBinding`，並在暫停該對話寫入後固定來源的普通 `HEAD^{commit}` 和提案 `status().revision`。目的應由呼叫者在最終路徑預先用 `git init` 建立，使用和來源相同的 `--object-format=sha1` 或 `--object-format=sha256`。呼叫者獨占目的庫，並保持來源的 Git 狀態及工作樹穩定，直到上層驗證和切換完成。

```ts
import { materializeGitProposal, openGitProposal } from '@ih-neo/git-workspace'

const imported = await materializeGitProposal({
  sourceWorkspace,
  destinationWorkspace,
  binding: sourceBinding,
  expectedTip: pinnedProposalTip,
  expectedHead: pinnedSourceHead,
})
const proposal = await openGitProposal(destinationWorkspace, imported.binding)
```

- `expectedTip` 與 `expectedHead` 都是完整 commit OID。來源 binding 沿用實體庫身分、base anchor 和 tip 檢查。pin 不符會得到 `PROPOSAL_RELOCATION_STALE`。未發布過變更的提案以原 base 作為 tip。
- 回傳 `binding`、`tip`、`head`、`headRef` 和 `objectFormat`。目的庫的初始分支指向原本的普通 HEAD，checkout 和 index 都是該 HEAD 的內容。提案仍以原 base 與原 tip 檢閱及編輯。新 binding 使用 `newProposalBinding` 同一套實體身分計算及新的提案 ref。舊 binding 在目的庫仍會拒絕。
- pack 只帶入指定 HEAD、base、tip 可達的 Git 物件，目的庫自行保存並驗證其完整性。來源 Git 物件、refs、HEAD、index 和工作樹只讀。搬移不建立 alternates，也不匯入原 refs、reflogs、設定或操作收據。原 commit 訊息的操作 trailer 仍和 commit 位元組一起保留，可能出現在 `status().operation`，其值是歷史資訊。目的庫的操作驗證仍要求新 binding 名下的操作 ref。
- 來源必須是完整的獨立 checkout，來源 index 和實體檔案都必須符合指定 HEAD。未追蹤檔、忽略檔和額外空目錄也會被檢出並得到 `PROPOSAL_SOURCE_DIRTY`。符號連結、submodule、連結工作樹、獨立 Git metadata 目錄、shallow／partial clone、sparse checkout、grafts、alternates 和進行中的 Git 操作都不支援。checkout 有換行或其他轉換而無法逐位元組核對時會拒絕。目的庫必須是空的、具有未建立的初始分支及標準 `git init` 設定，否則會拒絕。
- 目的 pack、index 和檔案先寫入並驗證，普通分支與提案的兩個 refs 再用一個 Git ref transaction 發布。若 API 失敗或程序中斷，目的庫可能已有部分檔案、Git 物件、index 或已發布的 refs。呼叫者負責丟棄這個獨占的目的庫，並在新建的目的庫重試。檔案驗證涵蓋 Git 路徑、內容與可執行模式。主機若需要保全檔案系統另存的資料，例如 ACL、extended attributes 或 NTFS alternate data streams，須另外檢查及搬移，再寫入對話的新工作區與 binding。目的根目錄的路徑和實體識別屬於 binding，切換時應使用建立 binding 的路徑。

此流程採用 Git 完整 bundle 的物件閉包概念，以固定 OID 建立 self-contained pack。DSH 把工作目錄切換交由 Host，OpenCode 將 worktree 建立與 checkout 分成各自的步驟。Neo 的新提案需要獨立的 Git 物件庫及新實體 binding。參考 [Git bundle](https://git-scm.com/docs/git-bundle)、[Git fetch](https://git-scm.com/docs/git-fetch)、[Git clone](https://git-scm.com/docs/git-clone)、[Git pack-objects](https://git-scm.com/docs/git-pack-objects)、[DSH working directory](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/working-directory.md) 及 [OpenCode worktree](https://github.com/anomalyco/opencode/blob/dev/packages/opencode/src/worktree/index.ts)。

## 原子文字範圍編輯

對現有提案檔案的多筆編輯可先預覽，再以同一份請求發布成一個提交。

```ts
import type { ProposalTextEditRequest } from '@ih-neo/git-workspace'

const request: ProposalTextEditRequest = {
  revision: snapshotRevision,
  files: [{
    path: 'src/example.ts',
    version: originalBlobId,
    edits: [{ line: 1, column: 7, endLine: 1, endColumn: 10, oldText: 'old', newText: 'new' }],
  }],
}
const preview = await proposal.previewTextEdits(request, signal)
// 取得對這份預覽的確認後，使用同一個 request 和原工具呼叫的 context。
const receipt = await proposal.applyTextEdits(request, preview.digest, context)
const recovered = await proposal.observeTextEdits(request, preview.digest, context)
```

- `previewTextEdits` 回傳 `ProposalTextEditPreview`，包括每個檔案的原始和預計 blob ID、Git mode、範圍證據及總編輯數。預覽只讀取目前提案版本，並在回傳前再次確認版本。預覽不寫入 Git 物件、refs、index 或工作樹。
- `applyTextEdits` 回傳 `ProposalTextEditReceipt`，其 `base` 是本次提交的父版本。發布會比對整個 tree 差異，並以同一個 ref transaction 更新提案和操作記錄。摘要綁定提案、版本及原始請求，檔案和編輯陣列的順序也是摘要的一部分。
- 需要判斷是否由本次呼叫發布時，改用 `publishTextEdits(request, preview.digest, context)`，回傳 `{ receipt: ProposalTextEditReceipt, created: boolean }`。兩個入口共用發布流程，擇一呼叫即可。只有本次 ref transaction 回報成功，且獨立讀回核實同一提交和完整差異時，`created` 才為 `true`。重取舊收據、其他呼叫先發布同一操作，或交易結果不明但能讀回收據時，`created` 均為 `false`，此時不可據此撤銷該提交。
- `observeTextEdits` 使用原始請求、預覽摘要和相同的 `ToolContext` 呼叫識別資料驗證收據。操作記錄不存在時回傳 `undefined`。提案後續有新提交時，仍可查回原始收據。重用呼叫識別資料提交不同請求會得到 `TEXT_EDIT_ID_CONFLICT`。版本競爭會得到 `STALE_PROPOSAL`，摘要不符會得到 `TEXT_EDIT_DIGEST_MISMATCH`，無法驗證操作記錄會得到 `TEXT_EDIT_RECEIPT_UNCONFIRMED`。
- `SourceTextChange` 使用從 1 開始的 UTF-16 行列，結束位置為開區間，行列略過開頭的 UTF-8 BOM。`SourceEditEvidence` 提供從 0 開始的原始 UTF-8 位元組位移、長度及前後內容。相同的範圍編輯只計一次。每個原始和編輯後的檔案上限為 2 MiB，檔案數沒有固定上限。
- 路徑採 Git tree 中的 UTF-8 拼法，拒絕重複路徑、大小寫或 Unicode NFC 別名、符號連結和 submodule。支援 SHA-1 與 SHA-256，以及 Git index 可表示的長路徑和特殊檔名。發布保留 Git mode，並直接存放 UTF-8 位元組。實體工作樹的交付仍使用既有的交付預覽與確認流程。
