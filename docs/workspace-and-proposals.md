# Neo 的對話、工作目錄與版本

2026-12-20 更新。以 `feat/codex-tool-output` 的 `1ed61628b` 為本輪修改前的基準。

**日常編程只需要一種對話。** 使用者選定實際的工作目錄，在同一段對話中查閱、修改、測試、檢閱及復原。對話儲存過程，工作目錄決定會改到哪份檔案，核準策略決定哪些操作須經人同意。三者不應互相代替。

## 先確認 Neo 已做過的修正

`ba3cd41c2` 已移除桌面新對話的唯讀與提案二選一，從主導覽、專案及側欄建立的新對話都進一般工作區。`1e1b8b13c` 補了普通回合的編輯紀錄，`eacac9acb` 補了前景受管理命令。因此原來對「建立對話」的批評只適用較早版本。殘留差距主要出現在進入對話之後。

| 參考 | 對話操作的對象 | 隔離、復原及保留 | 對 Neo 的啟示 |
| --- | --- | --- | --- |
| Codex App 與開源核心 | 本機目錄或另一個可供 IDE 與測試工具使用的 checkout | [工作樹與交接](https://learn.chatgpt.com/docs/environments/git-worktrees)使用分離的 HEAD，支援帶入本機變更。[回合差異](https://github.com/openai/codex/blob/def35dcf1e9d26e96d542cbe87d9db15d088cb6b/codex-rs/core/src/turn_diff_tracker.rs)與[儲存庫檢閱](https://learn.chatgpt.com/docs/code-review?surface=app)分開。 | 清楚標明本次實際修改位置，也要分得出這輪改動與整個專案的變更。 |
| DSH 加六角色配置 | 一般檔案操作透過[工作目錄檔案工具](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/fs/tool-fs/src/index.ts)完成。角色決定工具範圍。 | [工作樹服務](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/docs/subsystems/worktrees.zh.md)由選裝的實驗功能提供，預設未啟用。從固定提交建立分支及 checkout，未提交內容不會自動帶入。退出可保留工作樹。 | 一般改碼不要求先建提案。角色、PTC、Team 也不應決定檔案儲存模式。 |
| OpenCode v2.6.5 | 代理直接操作當前目錄，另有[Git 工作樹](https://github.com/anomalyco/opencode/blob/224ee6e2b793f63aec5e52a31f3a96ae7349a738/packages/core/src/worktree/git.ts) | [快照](https://github.com/anomalyco/opencode/blob/224ee6e2b793f63aec5e52a31f3a96ae7349a738/packages/core/src/snapshot.ts)與[回滾](https://github.com/anomalyco/opencode/blob/224ee6e2b793f63aec5e52a31f3a96ae7349a738/packages/core/src/session/revert.ts)獨立。按對話界線選受影響路徑。[官方說明](https://opencode.ai/docs/snapshots/)區分撤回訊息和回復檔案，也提醒有未提交改動時的風險。 | 撤回訊息與復原檔案要讓使用者明白影響。保留後來的手動修改比自動覆蓋重要。 |
| Pi v1.10.0 | [edit](https://github.com/earendil-works/pi/blob/23b38e60d3506a7fefc2b31db65e680f4d7a8350/packages/coding-agent/src/core/tools/edit.ts) 和 [write](https://github.com/earendil-works/pi/blob/23b38e60d3506a7fefc2b31db65e680f4d7a8350/packages/coding-agent/src/core/tools/write.ts)以目前目錄選定實際檔案 | [Git checkpoint](https://github.com/earendil-works/pi/blob/23b38e60d3506a7fefc2b31db65e680f4d7a8350/packages/coding-agent/examples/extensions/git-checkpoint.ts)是擴充範例。不能把它算作每個對話內建的自動檔案復原。 | 無 Git 的資料夾也應支援日常修改。 |
| ZCode v4.0.0 | [工作樹控制](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/managed-worktrees/WorktreeComposerControls.tsx)決定工作的位置 | [Git 工作樹](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/services/src/git/managed-worktree/gitWorktreeRepo.ts)可明確帶入修改。[回合檔案追蹤](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/services/src/session/fileChangeTracker.ts)保存同檔第一次修改前和最後一次修改後的內容。 | 工作目錄與復原依據分開管理，不要求每份改動先形成提案。 |

這些實作都能直接在實際目錄改碼。四個有工作樹路徑，其中 DSH 是選裝功能。對未提交內容是否帶入、工作樹是否建立新分支以及檔案復原機制，各專案做法不同。不能把其中一種細節當成通用規則。對照依據為指定提交的原始碼與產品文件，沒有宣稱逐一登入這些產品完成相同實驗。

## 本輪實機重現

用 ChatGPT 訂閱的 GPT-6.3 Astra Max 修正結帳程式。普通工作區應讀到已儲存的本機修改。為核對舊路徑，另以既有的 `--propose` 明確啟動提案。模型修改三個檔案，回合卡顯示新增 23 行、移除 4 行。此時儲存庫的 main 和原目錄仍是有錯的版本。模型如實指出未執行 Node 原生測試。

將提案 `9cf2ef4` 另取出後，三項原測試和四項新測試均通過。操作「復原」後新增提案版本 `a53e29e`，內容樹與原始 `fc43093` 相同，暫存區與工作目錄也沒變。原畫面仍顯示三檔編輯及原差異，缺少歷史狀態說明。

## 已落地的處理

- **讓新對話直接在工作目錄開始。** 新建對話不帶類型參數。檔案來源和核准策略分開處理，是否需要核准由操作與當前策略決定。普通資料夾、Git 根目錄和實體工作樹都能使用 Team、PTC 和目標。範圍受限的範本與明確以 `--propose` 開啟的隔離快照仍採各自的檔案邊界。桌面沒有建立「提案對話」的選項。本次沒有遷移既有對話。
- **在標題選擇工作位置。** 純資料夾無需初始化 Git，能直接修改、檢閱及復原。對有提交的 Git 根目錄，可另選「建立並開啟工作樹」。先顯示來源、分支、基準提交、已暫存／未暫存／未追蹤狀態及目標路徑，再由主機從已核對的提交建立分離 HEAD 的工作樹。在原目錄的未提交內容不會自動帶入，兩地共用 Git 物件資料庫。新目錄會出現在專案清單內，初次對話沿用可用的模型與思考強度。關閉程式不會刪除工作樹。要保留新提交，請在工作樹建立分支。
- **分岔對話不切換工作位置。** [OpenCode](https://github.com/anomalyco/opencode/blob/224ee6e2b793f63aec5e52a31f3a96ae7349a738/packages/core/src/session/projector.ts#L194) 和 [Pi](https://github.com/earendil-works/pi/blob/23b38e60d3506a7fefc2b31db65e680f4d7a8350/packages/coding-agent/src/core/session-manager.ts#L1719) 都會在分岔時保留目錄。Neo 的新分支保留已驗證的工作目錄能力，沿用指定對話歷史。兩段對話共用檔案。原對話的核准、Team 執行狀態和操作權限不會複製。若要隔離檔案，應從工作位置建立工作樹。
- **將回合編輯和整個儲存庫分開檢閱。** 本回合編輯卡保留依歷次收據加總的行數。檢閱頁另列 Git 狀態，支援逐檔查看工作檔和暫存內容，也能直接開未追蹤的檔案。檔名由 Git 的 NUL 分隔紀錄取得，保留空格及非英文字元。單檔狹窄檢閱會上下排列檔案清單與差異，可展開 Git 標頭、調整換行。沒有 Git 時直接顯示最近一輪編輯。
- **單檔復原只依據直接編輯證據。** 預覽使用回合內成功的建立、編輯收據重建反向差異。使用者確認後再次核對路徑、目錄身分、版本與完整內容。若預覽不完整、檔案已被別人改過或仍有工作執行中，會停下來。復原只處理該檔案，不改其他檔案、Git 索引或對話歷史。命令、外部編輯器或未產生完整收據的操作不屬於這個復原功能。它沒有提供全目錄任意時間點回滾。
- **資料夾中的命令共用同一份檔案。** 一般回合能按核准策略使用 `run_command` 執行專案自己的測試。執行結果、模型推斷和額外人工驗證要分別呈現。Git 隔離快照的檢查仍需對應的隔離執行環境，不能偷偷改在來源目錄執行。

## 進度與檢閱的分工

[DSH 的會話浮窗](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-session-panel/README.zh.md)依空間選擇停靠或按需浮出，[子代理入口](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-subagent/README.zh.md)支援打開子會話。ZCode v4 的[狀態摘要](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/conversationStatusPanelModel.ts)保留原待辦順序，Git 摘要只在有行數變更時顯示，另有[子代理分頁](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/app-shell/SubagentSessionSidePane.tsx)。[OpenCode 的桌面待辦](https://github.com/anomalyco/opencode/blob/224ee6e2b793f63aec5e52a31f3a96ae7349a738/packages/desktop/features/timeline-extras/src/todos.rs)有收合入口及目前步驟。

右上角的「進度」和「團隊」面板浮在對話上方。各區有獨立的高度上限與捲動條，捲動清單時，主對話和其他區域會留在原位。窄視窗按需開啟，可用 Esc 或點外面收起。寬視窗自動開啟的進度面板在工作完成後仍可查看，也可隨時收起。

待辦保留這個對話最後保存的清單，直到代理更新或清空它。完成項依原順序顯示，收到子代理回報後也能回看。每頁最多五項，預設跟隨進行中的步驟，手動翻頁後會留在所選頁面。先前回合的清單不會計入新回合的執行進度。

點任一面板中的子代理，都會在右側打開對應分頁。不同成員各有分頁，同一人從不同入口開啟仍回到原頁。分頁只讀取已有回報、工作紀錄及當時模型，不啟動新的工作。共享任務的詳情也在獨立分頁查看。檔案來源可從原回合打開，暫存區回到 Git 檢閱，避免將整個儲存庫的變更誤算為代理工作量。

## 本輪複測界線

- 使用真實 ChatGPT 訂閱的 GPT-6.3 Astra Max，在工作樹中檢閱結帳規則及測試。模型讀到乾淨的分離 HEAD，正確指出折價後 4900 分應加上 600 分運費。從已完成的回答分岔，仍能開啟工作位置、Team 及相同模型。共享任務建立成功。這次啟動子代理的核准未完成，該回合已停止。
- 另以先前完成的真實 GPT 子代理紀錄驗證兩個浮窗的跳轉。移動到架構分析報告中段後換頁，再從另一個入口開啟，仍在原閱讀位置。獨立複核的七次工具操作可核對。
- 本機測試模型在隔離測試目錄建立可重複的成功編輯收據，實際操作打包版確認無 Git 單檔復原、新建檔移除預覽與取消、原有暫存內容保留、手動改檔的衝突保護，以及 13 項待辦、7 位子代理、18 項共享任務的分區捲動。這部分驗證的是產品流程，不計入模型能力成績。
