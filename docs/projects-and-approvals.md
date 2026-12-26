# 專案、工作區與工具核準

> 本頁說明目前桌面版的核准模式。舊版建立的唯讀與提案會話保留原本的操作範圍。[v0.2.0 的專案與對話說明](releases/v0.2.0.md#專案與對話)

I-Harness 在一個工作台管理多個專案。左側「專案」與「設定 → 專案與工作區」使用同一頁，會保留搜尋文字和排序。按「建立」即可先取名，或一次選取多個來源資料夾。可從來源列切換主要資料夾，從專案列的「⋯」新增對話、釘選、編輯、封存對話或移除專案。

尚未選擇工作區時，先從側欄按「開啟工作區」。選好後，按一下「新對話」、主導覽的「新增會話」或專案旁的「新增對話」，都會直接建立普通對話，預設「要求核准」。新對話從主要資料夾開始，舊對話保留原來的起點。

多個來源共用專案下的對話清單。相同名稱或會話 ID 仍以儲存位置、實體目錄與會話身分區分。[介面與操作測試](../audit/probe-project-navigation.cjs)

## 各項操作影響什麼

| 使用者的操作 | 保存位置與生效範圍 |
| --- | --- |
| 建立或編輯專案 | 一個來源只屬於一個專案。沒有本機來源時可先整理清單，從專案新增對話時再加入資料夾。 |
| 開啟工作區 | 選取本機實體資料夾後在原視窗切換，取消或讀取失敗會留在原頁。執行中的其他對話仍由原主機處理。 |
| 選擇會話 | 合併顯示各來源的對話，核准和 Git 提案各有自己的歸屬。重新指定主要資料夾只改變未來新對話的起點。 |
| 封存對話 | 隱藏選中的紀錄。從「⋯ → 封存對話 → 已封存」可以還原。 |
| 移除專案或來源 | 從清單撤下，不刪除檔案或對話紀錄。再次選取資料夾可找回原有會話。 |
| 設定側欄會話順序 | 此桌面設定檔的顯示偏好。會話目錄和已提交的訊息維持各自的時間順序。 |
| 核准普通對話的檔案寫入 | 工具核對來源、路徑及檔案狀態後直接寫入本機。每筆核准只涵蓋這次操作。 |
| 核准普通對話執行本機指令 | 工作區主代理可在獲授權的回合使用 `run_command`。預設由你逐次確認原始指令、工作目錄及逾時。選「代我核准」可交由指定模型審查，已生效的「完整存取權」可自動核准。 |
| 在既有 Git 提案的「檢閱」或「會話權限」啟用提案編輯 | 此視窗後續送出的輸入可使用提案寫入工具。寫入仍需符合原提案、檔案版本和 Git 前置條件。 |
| 選擇工具核准方式 | 送出時記錄原始選擇。切換模式會重新核對尚未派送的操作，排隊訊息和 Goal 續輪在開始前再核對。完整存取權只限原工作區的原會話。 |
| 按下「允許一次」或「拒絕」 | 作用在一筆已提交的工具請求中的單一呼叫。先寫入決定收據，再交給原工具。工具結果另外記錄。 |

## 多來源對話

普通對話讀取實際工作區，包含磁碟上尚未提交的修改。一般檔案工具以對話開始時的主要資料夾為起點。模型可用 `list_project_sources` 查詢這段對話已綁定且仍有效的其他來源，再按來源 ID 和相對路徑操作。**主要資料夾和這些來源適用相同的核准規則**，都可以讀取、搜尋、建立和編輯文字檔，無須安裝 Git。

在專案編輯器儲存來源後，新對話只會綁定當時可核對的資料夾。加入新資料夾不會擴大舊對話範圍。移除來源、變更歸屬或更換實體目錄後，跨來源工具會拒絕對該來源的後續操作。日後重新加入也不會恢復原有的跨來源權限。舊版僅用於分組的紀錄不會授予額外存取權。[來源綁定](../packages/local-session/src/project-sources.mjs) · [跨來源工具](../packages/local-session/src/project-source-tools.mjs)

### 核對一次檔案寫入

預設模式下，一般讀取與搜尋可直接進行。核准寫入前，請看清楚卡片上的來源資料夾、檔案路徑與完整請求。不同來源即使有同名檔案，也要分別讀取和核對版本。

| 操作 | 寫入條件 |
| --- | --- |
| 建立檔案 | 目標路徑尚未使用；缺少的父目錄會在來源工作區內逐層建立。工具不會覆蓋同名檔案或既有目錄。 |
| 精確修改檔案 | 先讀取同一來源的檔案。工具核對讀取時的版本，只替換逐字相符、非空且只出現一次的原文。版本已變更時，先重讀並核對新內容。 |

檔案必須是有效的 UTF-8 文字，原檔與寫入結果各自最多 2 MiB。**寫入成功就會直接改動該來源的本機檔案**，無須另行套用或開啟完整存取權。若工具回報無法確認結果，請先檢查檔案再決定是否重試。[工作區文字寫入](../packages/workspace-tools/README.md#工作區文字寫入)

### 按需查詢 Git

Git 是可選的外部工具。若起始資料夾包含 Neo 的私人狀態或設定目錄，請改開與這些目錄分開的專案，才能使用整個儲存庫的狀態與差異檢閱、Git 提案及建立工作樹等功能。當 Git 可用且對話的起始資料夾是儲存庫根目錄時，模型可用 `read_git_changes` 查詢狀態（`status`）、已暫存差異（`staged`）或未暫存差異（`unstaged`）。未追蹤檔案列在狀態中。普通對話的「檢閱」提供狀態、未暫存和已暫存三個檢視。需要操作時，可在終端機的 Git 選單選取指令，確認後自行執行。建立普通對話、查詢 Git 與直接寫入文字檔都不會自動初始化儲存庫、暫存變更、建立分支、建立 Git 提案或提交。[Git 工具](../packages/git-workspace/src/index.ts)

### 接續既有會話

舊唯讀會話維持唯讀。既有 Git 提案沿用原來的快照和編輯範圍。多來源提案中，各儲存庫有自己的提案，未綁定提案的其他來源維持唯讀。從「檢閱」選擇來源後，預覽、套用、收據和原檔都只屬於該來源。一次套用一個儲存庫。需要新提案時，仍可在 CLI 用新的會話 ID 明確選用 `ih-neo ask --propose`。提案從 `HEAD` 開始，不含未提交的修改。[提案交付與復原](git-proposals.md) · [主機整合測試](../test/project-sources-host.test.mjs)

專案目錄沿用已有的本機 commit-log 元件。註冊工作區使用主機實際開啟的目錄，編輯專案時比對使用者看到的版本。選回已移動或被替換的工作區會要求重新選取。新舊會話都優先使用原本的儲存位置。當該位置的會話同名而目錄身分不同，新會話才使用獨立位置。舊版 Neo 對此獨立位置及含核準紀錄的會話沒有向前相容保證。[專案目錄](../apps/desktop/src/project-navigation.mjs) · [工作區綁定](../packages/local-session/src/index.mjs)

有舊會話紀錄可核對時，桌面會將對應的偏好綁回原工作區，不會匯入舊版本的本機草稿；未送出的輸入只存在目前視窗的目前對話。[偏好的相容處理](../apps/desktop/src/workspace-preferences.mjs)

## 左側導覽與設定

收合專案樹後，最左側仍有 48 px 寬的主導覽列。可從這裡開啟會話、專案、搜尋、擴充管理和用量統計，設定固定在底部。首頁可以固定或收合專案樹。寬視窗收合時，把滑鼠移到首頁能暫時查看工作區。窄視窗從首頁打開抽屜。專案樹內可以篩選名稱，固定列的放大鏡可搜尋對話原文及會話 ID。Esc 關閉搜尋。從另一個工作區返回時，原會話仍保留進行中的工作。[舊 IH 主導覽](../baseline/packages/desktop/src/renderer/shell/NavigationRail.tsx) · [Neo 專案樹](../apps/desktop/src/ProjectSidebar.jsx)

[設定](workbench-settings.md)依偏好設定、模型與用量、代理設定分組。輸入框的「核准模式 → 會話權限」列出檔案來源、模型寫入範圍與沙箱設定。開啟設定、專案或會話搜尋時，左側圖示列與視窗控制持續可用。按首頁會返回原會話、還原專案樹先前的展開狀態，並保留目前輸入與右側工具分頁。返回按鈕或 Esc 會把鍵盤焦點交回對應的導覽按鈕。左側拼圖按鈕直達擴充管理，市集和 MCP 服務都在此頁。[設定](../apps/desktop/src/WorkbenchSettings.jsx) · [導覽操作驗收](../audit/probe-project-navigation.cjs)

## 沙箱與核準的執行次序

輸入框的盾牌可開啟「核準模式」選單。用上下鍵移動焦點、Enter 選擇，或按 Esc 收起。若盾牌顯示「完整存取權 · 待驗證」，這個視窗仍未取得授權。可在「會話權限」核對目前範圍。[選單元件](../apps/desktop/src/ToolApproval.jsx)

主機決定會話有哪些工具。核心先檢查這筆輸入能否使用工具，再依核准模式決定是否等候核准。核准後，工具仍要核對來源、路徑、版本與執行環境。工作區文字寫入、Git 提案編輯、隔離驗證與本機指令各有自己的範圍。手動終端及瀏覽器由使用者操作，與模型工具分開。[核心與套件的邊界](core-design.md) · [工具派工](../packages/core/src/tools.ts) · [沙箱的掛載、網路及退出收據](proposal-tests.md)

| 核准模式 | 何時詢問 |
| --- | --- |
| 要求核准（`ask-changes`） | 新普通對話的預設模式。一般讀取、搜尋、更新待辦和共享任務進度免問。改檔、執行指令和控制電腦前先由你核准。 |
| 代我核准（`delegate`） | 一般讀取和會話進度免問，也不呼叫代審模型。合格的工作區文字寫入、`run_command`、子代理操作和部分 Git 提案修改可由指定模型審查。電腦控制仍由你逐次決定。[代審可見的資料及限制](sandbox-and-approval.md#neo-的合約) |
| 完整存取權（`full-access`） | 另經桌面確認後，主機可自動核准已授權的改檔、`run_command`、`run_local_command` 及電腦觀察與控制工具。應用程式和系統輸入仍須獨立同意。 |

桌面只提供以上三個選項。舊會話可沿用內部模式 `ask-all`（一般讀取也須核准）或 `scoped`（只開放已授權的操作，停用逐次確認工具），直到你另選模式。舊 `ask-all` 的行為與現在選單的「要求核准」不同。

核准卡顯示操作指向的實體工作區、工具及完整參數。跨來源操作會列出來源資料夾，提案操作會列出提案來源。切換會話後可以從側欄的盾牌找回原請求。停止回合使待處理決定失效。取得決定後若收據無法提交，工具保持未派工。冷開只重播紀錄，對執行中的回合保留中斷狀態。無人值守的主機若接手已要求逐次核準的排隊輸入，會對需要核準的呼叫交回 `TOOL_APPROVAL_UNAVAILABLE`。

當 `run_command` 需要人工核准，卡片會顯示完整原始指令、固定工作目錄與逾時（預設 120 秒），只提供「拒絕」與「允許一次」。指令以目前系統帳戶執行，沒有沙箱隔離，可以讀寫工作區外可存取的檔案及使用網路。標準輸入已關閉。逾時或停止時會嘗試終止程序樹，仍可能有子程序繼續執行。

執行中切換模式後，原卡失效，主機會重新核對未派送的操作。已在等候核准的寫入或執行不會因切到「完整存取權」而自動放行。符合範圍的一般讀取可在確認完整存取權後直接繼續。從舊 `ask-all` 切到「要求核准」時，待決讀取會換發新卡，後續的一般讀取才免問。

若本輪曾使用 `scoped`，逐次確認工具會繼續停用至本輪結束。需要直接寫入工作區、發起分工或使用已配置的 MCP 工具時，可選「要求核准」，再另送一輪。撤回完整存取權後，已啟動的程序仍可能繼續，請另按停止並核對結果。[模式切換與權限限制](sandbox-and-approval.md#完整存取權與執行中切換) · [核心](../packages/core/src/session.ts) · [桌面核准收據](../apps/desktop/src/tool-approvals.mjs)

核對系統架構、檢視 [AGENTS.md](project-instructions.md) 和安排[多代理分工](agent-teams.md)都可按任務需要選用。開啟普通對話無須先建立指引檔或設定角色。適用的指引可成為模型的上下文，不會擴大讀寫範圍或代替核准。

## 參考專案與採用的取捨

2026-12-03 在 Windows 上實際對照了舊 IH、Neo Dev 與同源 portable。兩套 Gateway runtime 的完整回歸分別通過 35 檔、213 例。經使用者指定的長對話完成兩次新回合，原本 192 筆實體紀錄的位元組前綴 SHA-256 保持一致。[驗收收據](evidence/workspace-navigation-approval-2026-12-03.json)

2026-12-03 從各官方 GitHub 倉庫核對 HEAD。OpenCode、Codex 與 Pi 的原碼均以當次上游提交讀取。

| 參考 | 核對到的行為 | Neo 的選擇 |
| --- | --- | --- |
| OpenCode | Project 可把多份 checkout 歸入同一身分。Workspace 有獨立的 driver 綁定。核準 fallback 只能處理原本要求詢問的操作。 | 目錄分組由人指定，核準無法擴張工具原本的範圍。[Project](https://github.com/anomalyco/opencode/blob/439402a1f40b82acb9148be6ab18215db164293c/packages/core/src/project.ts) · [Workspace](https://github.com/anomalyco/opencode/blob/439402a1f40b82acb9148be6ab18215db164293c/packages/core/src/workspace.ts) · [PermissionPolicy](https://github.com/anomalyco/opencode/blob/439402a1f40b82acb9148be6ab18215db164293c/packages/core/src/permission/policy.ts) |
| ZCode | 專案儲存負責導覽歸屬，會話的執行目錄有獨立約束。遠端與本地專案的 roots 規則不同。 | 對話有固定的起始目錄，額外來源需在建立專案時明確選取。[專案儲存](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/services/src/project-storage/project-repository.ts) · [已整合的規則](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/docs/superpowers/specs/2026-10-10-session-manage-upstream-integration.md) |
| Codex | 設定信任用規範化的 cwd 及 repo 路徑查找，工作區的可寫 roots 另有執行測試。 | 分開保存導覽身分、實體目錄與實際寫入授權。[ProjectTrust](https://github.com/openai/codex/blob/4321dc5d261b8e331186fee4b468a0ec04f7b918/codex-rs/config/src/project_trust.rs) · [執行範圍測試](https://github.com/openai/codex/blob/4321dc5d261b8e331186fee4b468a0ec04f7b918/codex-rs/core/tests/suite/workspace_roots.rs) |
| DSH | 主機提供可用預設目錄，沙箱與核準各自執行。代審選項需要已組裝的服務。 | 只顯示可執行的核準方式，沙箱狀態由主機回報。[預設契約](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/interaction/permission-presets/src/types.ts) · [沙箱與核準](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/subsystems/permission-presets.md) |
| Pi | 會話可以按 cwd 尋找，設定有獨立的全域與專案來源。 | 導覽顯示偏好放在桌面設定檔，會話與偏好綁回原工作區。[會話來源](https://github.com/earendil-works/pi/blob/9f9eb42d977966e375cc42ec8cf432b32012dab3/packages/coding-agent/src/core/session-manager.ts) · [設定來源](https://github.com/earendil-works/pi/blob/9f9eb42d977966e375cc42ec8cf432b32012dab3/packages/coding-agent/src/core/settings-manager.ts) |
