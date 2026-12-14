# 本機 Git 提案

`ih-neo ask --propose` 可在新會話建立時選擇 Git 提案模式。輸入、模型工具請求、執行結果與回答由原 Neo 核心提交。模型工具寫入本機 Git 物件與會話專屬提案 ref。使用者檢閱後，可另外確認將選取的變更套用到實體工作區。

## 復原上次編輯

在提案的「變更」檢閱區按「復原上次編輯」，逐檔核對差異後才確認。操作會建立一筆向前的提交。原始提交、會話、HEAD、暫存區和工作檔都保留。再次復原可以取回前一個提案狀態。若已經將變更套用至工作區，仍要另外檢閱和確認是否交付新的提案。

CLI 可以指定同一條提案歷史中的祖先，省略 `--target` 會選取上一筆提交。以下的 `HEAD_ID`、`TARGET_ID` 和 `DIGEST` 請使用第一次預覽回傳的完整值。

```powershell
pnpm neo rewind --session sum-fix --json
pnpm neo rewind --session sum-fix --revision HEAD_ID --target TARGET_ID --show src/sum.ts
pnpm neo rewind --session sum-fix --revision HEAD_ID --target TARGET_ID --confirm DIGEST
```

不同倉庫、非直系祖先、合併分支、檔案清單不完整、過期摘要、唯讀會話和仍有未完成輸入的提案都不能直接套用。[實作](../packages/git-workspace/src/rewind.ts) · [CLI 與桌面交叉驗收](../apps/desktop/test/proposal-rewind.test.mjs)

## 子工作編輯建議

在可編輯的 Git 提案開啟子工作，選「編輯建議」。選取要交給模型的完整檔案和模型。送出前確認說明與檔案都可交給該供應商處理。主機會拒絕部分常見的敏感檔名、私鑰標記與截斷的檔案，這不能保證辨識所有秘密。

子模型收到任務說明與選定版本的檔案，沒有執行工具。回覆只能指定檔號、可唯一定位的原文和新文字。主機核對完整回覆、檔案版本和重疊範圍，再將建議保存到獨立的提案 ref。工作完成僅代表建議可供檢閱。父提案會保留原狀，直至使用者在工作收據核對差異並按「採納到父提案」。

採納前重驗父會話世代、工作、兩份提案與新舊 blob。舊版本的建議只供檢閱，失去採納回覆可以使用原摘要查回同一筆提交。套用到工作區仍需另外確認。[編輯格式](../packages/delegated-sessions/README.md) · [權限及跨版本驗收](../apps/desktop/test/child-proposal.test.mjs)

## 使用方式

在已配置模型的終端執行。Workspace 須選本機 Git 工作樹的根目錄，且 HEAD 已有提交。提案以建立會話當刻的 HEAD 為基底；尚未提交的工作檔屬於使用者原工作區。

```powershell
pnpm neo ask --workspace C:/path/to/project --session sum-fix --propose "找出 sum 的錯誤，修正並加入測試"
pnpm neo diff --workspace C:/path/to/project --session sum-fix
pnpm neo history --workspace C:/path/to/project --session sum-fix --events --json
```

讀取檔案與列目錄會回傳當前提案 revision。編輯還需要原檔的 blob version 與唯一匹配的原文；建立檔案要求目標不存在。每個成功工具結果都有新 commit、blob、路徑與操作識別。工具可以在同一個回合接著讀取剛建立的版本。

在同一提案會話再次執行 `ask` 時，只有明確附加 `--propose` 的新輸入可使用寫入工具。一般 `ask` 可以閱讀提案。CLI 會輸出專用的 `refs/ih-neo/proposals/…`。可以用回傳的 revision 進行審查，或由使用者另建一般 Git 分支。預設工作區的唯讀會話維持原模式；要建立不同模式可選新的 session ID。

## 權限與提交

### 一次提交多個檔案

重新命名函式時，模型可以把實作、呼叫端及測試放進同一次 `apply_patch`。請求帶上讀取時的提案 revision、完整補丁，以及選用的 `versions` 對照表（來源路徑對應 Git blob ID）。每個更新區塊以原始快照的行文字比對，重複命中時會要求補足上下文。移動檔案會保留執行位元，更新會保留原有的 BOM、行尾及末行狀態。[補丁格式與授權來源](../packages/git-workspace/src/patch/SOURCES.md) · [內容比對](../packages/git-workspace/src/patch/text.ts)

Desktop 在寫入前詢問時，一張核準卡涵蓋一次呼叫所列的所有檔案。核准後，Git 先在私人 index 建立並核對完整樹，再以同一筆 ref transaction 推進提案並記錄這次操作的 commit。任一檔案版本過期、上下文有歧義或另一個寫入先推進提案，整份補丁都會拒絕。工作區交付仍由下節的獨立確認操作負責。[發布交易](../packages/git-workspace/src/patch/publish.ts) · [桌面核準驗收](../apps/desktop/test/approval-menu.test.mjs)

如果程序在 Git 提交與回寫工具結果之間結束，可以從歷史找到原本的 `tool/request` revision 與 call ID，離線查詢發布結果。命令會核對操作身分、原請求摘要、父提交、提案歷史，以及每個變更的路徑、檔案模式和 blob ID。輸出的 `publication` 說明 Git 交易，`turnStatus` 和 `resultRecorded` 說明對話進度。即使發布已確認，未結束的回合仍需依原本的中斷流程處理。[恢復查詢](../packages/local-session/src/patch-status.mjs) · [實際程序中斷驗收](../audit/probe-atomic-patch.mjs)

```powershell
pnpm neo history --workspace . --session sum-fix --events --json
pnpm neo patch-status --workspace . --session sum-fix --request 7 --call-id batch --json
```

### Windows 長路徑

Neo 讓每個 Git 子程序帶上 `-c core.longpaths=true`。這涵蓋檔案路徑，也涵蓋 Git 為提案及操作收據建立的鎖檔。OpenCode 的工作區 Git adapter 使用相同的命令層級設定。[OpenCode](https://github.com/anomalyco/opencode/blob/2bd7b0a1379794d95e5c95e9cb0780acf7f238ad/packages/core/src/plugin/vcs/git.ts#L173) · [Git for Windows 的說明](https://gitforwindows.org/git-cannot-create-a-file-or-directory-with-a-long-path.html)

當本機工作區根目錄本身很深，Windows 或 Git 可能在載入此設定前就無法啟動。Neo 以短暫的本機目錄連接點啟動 Git，並用相對路徑指定 worktree 及 Git 管理目錄。連接點指向的實體目錄會在啟動前核對，每次呼叫結束時逐一解除。會話與提案持續使用實體目錄身分。Codex 也在建立基準 index 時使用相對 Git 路徑。Pi 則在 Windows 自我更新的原生套件搬移處使用 `toNamespacedPath`，DSH 在呼叫 Win32 檔案替換 API 時轉換路徑。[Neo 的 Windows 驗收](../test/integration/windows-long-paths.test.mjs) · [Codex](https://github.com/openai/codex/blob/9a02cfab4a2dfc574174b9b4ceff7aa2e6943575/codex-rs/git-utils/src/baseline.rs#L213) · [Pi](https://github.com/earendil-works/pi/blob/1259fabcfaac9b7bed5414a0ed42033c64b12b13/packages/coding-agent/src/utils/windows-self-update.ts#L8) · [DSH](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/fs/fs-local/src/win32.ts#L122)

Pi 的啟動策略取決於工具是否需要工作區。剪貼簿程式從磁碟根目錄啟動，外部編輯器則繼承專案目錄，讓相對路徑保持可用。Neo 會以 Git 的根目錄、共用物件目錄與 worktree 身分確認縮短後的位置，並保留這些身分供下次重開核對。[Pi 剪貼簿](https://github.com/earendil-works/pi/blob/1259fabcfaac9b7bed5414a0ed42033c64b12b13/packages/coding-agent/src/utils/clipboard-command.ts#L13) · [Pi 外部編輯器](https://github.com/earendil-works/pi/blob/1259fabcfaac9b7bed5414a0ed42033c64b12b13/packages/coding-agent/src/modes/interactive/external-editor.ts#L28)

### 將選取的變更套用到工作區

Desktop 的「檢閱 → 套用到工作區…」會先選取目前的檔案。可勾選其他檔或全選，再逐檔切換預覽。差異的左側是當下的工作檔，右側是實際預計寫入的內容。本機與提案在同一檔的獨立修改可以三方合併。相同行衝突、同名但內容不同的新檔、未合併索引或不支援的檔案類型會阻止該次選取。可以單獨選擇其他可用檔案。確認後產生一般未暫存修改，現有分支和 Git index 由原工作區持有。[檢閱介面](../apps/desktop/src/ProposalDelivery.jsx) · [交付實作](../packages/git-workspace/src/delivery.ts)

CLI 使用同一份預覽和收據。以下範例在 Neo 根目錄執行，預覽時會顯示所選檔案的工作區差異。

```powershell
$cli = 'apps/cli/src/cli.mjs'
$selection = @('--workspace', 'C:/path/to/project', '--session', 'sum-fix', '--all')
$preview = node --no-experimental-sqlite $cli apply @selection --show src/math.mjs --json | ConvertFrom-Json
$preview.detail.diff
```

確認差異後，出示完整識別碼。`--path` 可重複使用以選擇部分檔案。若工作檔、選取項目的索引狀態、目標分支或提案已變更，請重新預覽。已完成的識別碼重送時只讀回原收據。

```powershell
node --no-experimental-sqlite $cli apply @selection --confirm $preview.id --json
node --no-experimental-sqlite $cli apply --workspace C:/path/to/project --session sum-fix --receipt $preview.id --json
```

### 原檔、完成收據與中斷

刪除從該工作檔的實體父目錄執行。即使選到資料夾裡的最後一個檔案，原有的空資料夾也會保留。新增檔案所需的子目錄會在確認後建立。

確認時，Neo 先在本機儲存區保存本次要修改或刪除的工作檔原始位元組。副本包含當時尚未提交的使用者內容，並按會話、套用識別碼、路徑及 SHA-256 綁定。新檔的預期原狀記為不存在。來源與目標使用獨立的 Git 物件庫在私人暫存區產生整檔補丁，Git 比對完整原始內容後才向工作樹寫入。模型工具清單沒有套用或讀取這些備份的入口。[本機交付紀錄](../packages/local-session/src/deliveries.mjs)

「已套用並核對」需要原生退出碼 0、選取檔案逐一符合預期結果、目標分支與相關索引符合預覽，以及已提交的完成收據。多檔寫入由原生 Git 逐檔完成，外部編輯器與 Git 程序仍可同時操作這個工作區。若程序在中途結束，重新開啟收據會分別顯示最後的持久化事實與目前實測雜湊。僅有派發意圖時，檔案即使已相符也保留未確認狀態。部分已相符或有其他變更時，重新預覽剩餘檔案即可決定下一步。Desktop 的「另存原檔」只建立新檔，CLI 的 `--receipt ID --original PATH` 則將核對過的原始位元組送到 stdout。[實際程序中斷驗收](../test/integration/delivery-recovery.test.mjs)

此次支援一般 UTF-8 檔案的新增、修改與刪除。現有 CRLF 工作檔會依實測換行與 Git checkout 設定預覽。含自訂內容轉換、目錄連結、巢狀儲存庫或特殊檔案中繼資料的路徑會標示衝突。Windows 使用系統 PowerShell 讀取 ACL 與額外資料流，POSIX 使用系統 Python 3 核對一般權限與延伸屬性。原生 Git 寫入使用獨立設定，預覽或套用都不會啟動專案的內容過濾器。[檔案資格與位元組核對](../packages/git-workspace/src/delivery-files.ts)

Codex 將預檢與實際 Git 套用分成兩個步驟。ZCode 在攜帶工作區變更時分別處理已暫存與未暫存的內容。Neo 採取顯式預覽與確認，並另存原工作檔，使中斷後仍能查核實體結果。[Codex](https://github.com/openai/codex/blob/113012ddfc2eaedf216227253a0d9881b4fd4a67/codex-rs/git-utils/src/apply.rs) · [ZCode](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/services/src/git/managed-worktree/gitWorktreeRepo.ts) · [Git 合併](https://git-scm.com/docs/git-merge-file) · [Git 補丁](https://git-scm.com/docs/git-apply)

### 提案本身的寫入

建立 Neo 會話時，同一筆 header 寫下工作區身分、原始 Git 儲存庫身分、base 及專屬 ref。新建提案只需取得原始 commit，第一次確實有變更時才透過 Git ref 交易同時發布 base 指標與提案指標。之後以 compare-and-swap 核對原始 base 與目前 tip。工具使用自己的暫存 index，逐次核實新樹只變更要求的單一檔案，保留其可執行模式及指定範圍外的原始位元組。Git 子程序只使用本機物件，執行時停用 hooks、內容轉換及自動網路取得。

核心將嘗試寫入的資格綁在這一個 host 實際接納的新 input ID。冷啟動讀回的舊入列項目只能取得 host 明列可用於這種情況的工具。這項限制同時用於廣告給模型的工具清單和實際工具分派。重送既有 input ID 只回原收據。

若 Git 已發布，但程序在 `tool/result` 寫入前中斷，原始回合保留為結果未確認。`diff --json` 可核對提案實際的 revision 與最後一筆操作。操作識別用於關聯收據，執行權仍由 workspace、會話與當次 host 授權決定。核對完成後可明確承認該回合中斷。重開不會重做原寫入。

## 驗收範圍

Windows 的同源可攜版實際套用了兩個選取檔案，保留同一檔內的已暫存設定和未暫存註解。獨立 CLI 讀回收據及原檔，並以隨包 Node 通過新測試。另在第二個原生寫入前模擬編輯器更新另一個目標，收據正確列出部分完成，原檔仍可取回。兩套 Gateway runtime 各通過 38 檔、225 例。[交付、原生中斷與平台收據](evidence/worktree-delivery-2026-12-04.json) · [部分寫入驗收](../audit/probe-delivery-partial.mjs)

端到端案例建立有未提交改動的真實 Git 倉庫。受控 Responses 對端指示真正的 CLI 讀取 `sum`、修正減號、建立驗證程式。產生兩個本機提案 commit，將已核對的兩個檔案另行取出，實際用 Node 執行，驗證退出碼為零。原工作檔、HEAD 與 index 的保存另有逐項檢查。也覆蓋同版競爭、過期版本、路徑衝突、Git 物件身分，以及已發布變更與 JSONL 收據之間的中斷。[Git 套件驗收](../packages/git-workspace/test/proposal.test.mjs) · [CLI 端到端驗收](../apps/cli/test/coding-session.test.mjs)

模型可以精確修改或建立每檔最多 2 MiB 的 UTF-8 提案文字檔。隔離 Node 測試已有獨立的背景工作收據。Desktop 與 CLI 提供人工確認的工作樹交付。[隔離驗證](proposal-tests.md) · [CLI 到 Desktop 的交付驗收](../apps/desktop/test/proposal-delivery.test.mjs)

此檢查點全包 80/80，架構與 TypeScript 檢查退出 0。CLI 在實際安裝版與 v0.1.16 公開元件均通過提案驗收。v0.1.16 的舊 writer 會在開啟時處理半行尾端，因此 CLI 先用唯讀句柄核對模式與工作區，再要求寫入。實測拒絕把舊唯讀會話轉為提案後，帶半行的原檔雜湊保持相同。[原生結算與提案收據](evidence/git-proposals-2026-12-03.json)
