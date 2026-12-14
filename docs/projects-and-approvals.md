# 專案、工作區與工具核準

I-Harness 在一個工作台管理多個專案。左側「專案」與「設定 → 專案與工作區」使用同一頁，會保留搜尋文字和排序。按「建立」即可先取名，或一次選取多個來源資料夾。可從來源列切換主要資料夾，從專案列的「⋯」新增對話、釘選、編輯、封存對話或移除專案。

新對話從主要資料夾開始，舊對話保留原來的起點。多個來源會共用專案下的對話清單。相同名稱或會話 ID 仍以儲存位置、實體目錄與會話身分區分。[介面與操作測試](../audit/probe-project-navigation.cjs)

## 各項操作影響什麼

| 使用者的操作 | 保存位置與生效範圍 |
| --- | --- |
| 建立或編輯專案 | 一個來源只屬於一個專案。沒有本機來源時可先整理清單，從專案新增程式對話時再加入資料夾。 |
| 開啟工作區 | 選取本機實體資料夾後在原視窗切換，取消或讀取失敗會留在原頁。執行中的其他對話仍由原主機處理。 |
| 選擇會話 | 合併顯示各來源的對話，草稿、核准和 Git 提案各有自己的歸屬。重新指定主要資料夾只改變未來新對話的起點。 |
| 封存對話 | 隱藏選中的紀錄。從「⋯ → 封存對話 → 已封存」可以還原。 |
| 移除專案或來源 | 從清單撤下，不刪除檔案或對話紀錄。再次選取資料夾可找回原有會話。 |
| 設定側欄會話順序 | 此桌面設定檔的顯示偏好。會話目錄和已提交的訊息維持各自的時間順序。 |
| 在檢閱或「會話權限」啟用 Git 提案編輯 | 此視窗後續送出的輸入可使用提案寫入工具。寫入仍需符合原提案、檔案版本和 Git 前置條件。 |
| 選擇工具核準方式 | 送出時記錄原始選擇。切換後立即重判尚未派送的操作，已排隊的訊息和 Goal 下一輪在開始時再核對。完整存取權限於目前視窗內的原會話。 |
| 按下「允許一次」或「拒絕」 | 作用在一筆已提交的工具請求中的單一呼叫。先寫入決定收據，再交給原工具。工具結果另外記錄。 |

## 多來源對話

一般檔案工具使用對話的起始資料夾。模型可透過 `list_project_sources` 取得這段對話可用的其他來源，再按來源 ID 讀取、搜尋或編輯。唯讀對話只能讀取。建立 Git 提案對話時，具備有效提交的其他 Git 根會各有獨立提案。非 Git 來源維持唯讀。從「檢閱」選擇來源後，預覽、套用、收據和原檔都只屬於該來源。一次套用一個儲存庫。[主機整合測試](../test/project-sources-host.test.mjs)

舊版僅用於分組的紀錄不會授予額外存取權。從編輯器明確儲存來源後，只有新對話能取得當時可核對的資料夾。加入新資料夾不會擴大舊對話範圍。移除來源、變更歸屬或更換實體目錄後，跨來源工具會拒絕後續操作。日後重新加入也不會恢復原有的跨來源權限。這些限制適用於專案來源工具，完整存取權的本機指令可直接使用系統帳戶的權限。

專案目錄沿用已有的本機 commit-log 元件。註冊工作區使用主機實際開啟的目錄，編輯專案時比對使用者看到的版本。選回已移動或被替換的工作區會要求重新選取。新舊會話都優先使用原本的儲存位置。當該位置的會話同名而目錄身分不同，新會話才使用獨立位置。舊版 Neo 對此獨立位置及含核準紀錄的會話沒有向前相容保證。[專案目錄](../apps/desktop/src/project-navigation.mjs) · [工作區綁定](../packages/local-session/src/index.mjs)

有舊會話紀錄可核對時，桌面會將對應的草稿和偏好綁回原工作區。只留下文字草稿而從未送出的舊資料，可以在「設定 → 一般 → 取回未歸屬的文字草稿」按原路徑及會話名稱手動取回。檢視這些文字不會送出訊息。[草稿的相容處理](../apps/desktop/src/workspace-preferences.mjs)

## 左側導覽與設定

收合專案樹後，最左側仍有 48 px 寬的主導覽列。可從這裡開啟會話、專案、搜尋、擴充管理和用量統計，設定固定在底部。首頁可以固定或收合專案樹。寬視窗收合時，把滑鼠移到首頁能暫時查看工作區。窄視窗從首頁打開抽屜。專案樹內可以篩選名稱，固定列的放大鏡可搜尋對話原文及會話 ID。Esc 關閉搜尋。從另一個工作區返回時，原會話仍保留草稿和進行中的工作。[舊 IH 主導覽](../baseline/packages/desktop/src/renderer/shell/NavigationRail.tsx) · [Neo 專案樹](../apps/desktop/src/ProjectSidebar.jsx)

[設定](workbench-settings.md)依偏好設定、模型與用量、代理設定分組。輸入框的「核准模式 → 會話權限」列出檔案來源、提案寫入範圍與沙箱設定。開啟設定、專案或會話搜尋時，左側圖示列與視窗控制持續可用。按首頁會返回原會話、還原專案樹先前的展開狀態，並保留草稿與右側工具分頁。返回按鈕或 Esc 會把鍵盤焦點交回對應的導覽按鈕。左側拼圖按鈕直達擴充管理，市集和 MCP 服務都在此頁。[設定](../apps/desktop/src/WorkbenchSettings.jsx) · [導覽操作驗收](../audit/probe-project-navigation.cjs)

## 沙箱與核準的執行次序

輸入框盾牌會開啟沿用舊 IH 樣式的「核準模式」選單。每列提供模式名稱、用途和目前選取的勾號。鍵盤可用上下鍵切換焦點，Enter 選擇，Esc 收起後回到盾牌。並排檢閱使輸入框變窄時，盾牌保留相同的選單和無障礙名稱。[選單元件](../apps/desktop/src/ToolApproval.jsx) · [桌面互動驗收](../audit/probe-approval-menu.cjs)

主機先授予特定工具。核心檢查這筆輸入能否取得該工具，接著依核準方式決定是否暫停。核準後工具仍執行原來的路徑、工作區、版本與執行環境檢查。唯讀工作區、獨立 Git 提案、隔離驗證及已授權的本機指令各有不同的執行範圍。手動終端及瀏覽器由使用者操作。模型工具目錄獨立於這兩個介面。[工具派工](../packages/core/src/tools.ts) · [沙箱的掛載、網路及退出收據](proposal-tests.md)

| 核準方式 | 何時詢問 |
| --- | --- |
| 依已授權範圍執行 | 只開放已授予的操作。模型發起的團隊分工與 MCP 呼叫等逐次確認工具不可用，不會跳出核准卡。 |
| 寫入或執行前詢問 | 一般讀取可直接執行。寫入、執行及尚未分類的工具需要核准。 |
| 要求核准 | 每次工具操作都要核對，包括讀檔與讀取歷史。支援的相同操作可在會話內記住決定。 |
| 代我核准 | 由你選擇的模型審查符合條件的工作區操作。無法由模型決定時交回給你。 |
| 完整存取權 | 在獨立的確認框核對風險與對話範圍。允許的本機指令可直接使用目前系統帳戶的檔案及網路權限，無須逐次確認。 |

待核準的卡片顯示會話綁定的實體工作區、提案來源、工具和完整參數。切換會話後可以從側欄的盾牌找回原請求。停止回合使待處理決定失效。取得決定後若收據無法提交，工具保持未派工。冷開只重播紀錄，對執行中的回合保留中斷狀態。無人值守的主機若接手已要求逐次核準的排隊輸入，會對需要核準的呼叫交回 `TOOL_APPROVAL_UNAVAILABLE`。執行中切換會撤回舊卡並重新判定。從「要求核准」切到「寫入或執行前詢問」或「依已授權範圍執行」時，若原本有一般讀檔操作正在等候核准，這筆讀檔仍要在新卡上決定。下一筆一般讀取才會直接執行。MCP 資源讀取等逐次確認工具切到「依已授權範圍執行」後會停用，待決操作不再發卡。

若本輪曾使用「依已授權範圍執行」，逐次確認工具會繼續停用到本輪結束。需要模型發起團隊分工或 MCP 呼叫時，先選適合的詢問模式，再另送一輪。無須為此開啟完整存取權。撤回完整存取權無法保證已啟動的程序停止，需另按停止並核對結果。[模式切換與權限限制](sandbox-and-approval.md#完整存取權與執行中切換) · [核心](../packages/core/src/session.ts) · [桌面核準收據](../apps/desktop/src/tool-approvals.mjs)

## 參考專案與採用的取捨

2026-12-03 在 Windows 上實際對照了舊 IH、Neo Dev 與同源 portable。兩套 Gateway runtime 的完整回歸分別通過 35 檔、213 例。經使用者指定的長對話完成兩次新回合，原本 192 筆實體紀錄的位元組前綴 SHA-256 保持一致。[驗收收據](evidence/workspace-navigation-approval-2026-12-03.json)

2026-12-03 從各官方 GitHub 倉庫核對 HEAD。OpenCode、Codex 與 Pi 的原碼均以當次上游提交讀取。

| 參考 | 核對到的行為 | Neo 的選擇 |
| --- | --- | --- |
| OpenCode | Project 可把多份 checkout 歸入同一身分。Workspace 有獨立的 driver 綁定。核準 fallback 只能處理原本要求詢問的操作。 | 目錄分組由人指定，核準無法擴張工具原本的範圍。[Project](https://github.com/anomalyco/opencode/blob/439402a1f40b82acb9148be6ab18215db164293c/packages/core/src/project.ts) · [Workspace](https://github.com/anomalyco/opencode/blob/439402a1f40b82acb9148be6ab18215db164293c/packages/core/src/workspace.ts) · [PermissionPolicy](https://github.com/anomalyco/opencode/blob/439402a1f40b82acb9148be6ab18215db164293c/packages/core/src/permission/policy.ts) |
| ZCode | 專案儲存負責導覽歸屬，會話的執行目錄有獨立約束。遠端與本地專案的 roots 規則不同。 | 對話有固定的起始目錄，額外來源需在建立專案時明確選取。[專案儲存](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/services/src/project-storage/project-repository.ts) · [已整合的規則](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/docs/superpowers/specs/2026-10-10-session-manage-upstream-integration.md) |
| Codex | 設定信任用規範化的 cwd 及 repo 路徑查找，工作區的可寫 roots 另有執行測試。 | 分開保存導覽身分、實體目錄與實際寫入授權。[ProjectTrust](https://github.com/openai/codex/blob/4321dc5d261b8e331186fee4b468a0ec04f7b918/codex-rs/config/src/project_trust.rs) · [執行範圍測試](https://github.com/openai/codex/blob/4321dc5d261b8e331186fee4b468a0ec04f7b918/codex-rs/core/tests/suite/workspace_roots.rs) |
| DSH | 主機提供可用預設目錄，沙箱與核準各自執行。代審選項需要已組裝的服務。 | 只顯示可執行的核準方式，沙箱狀態由主機回報。[預設契約](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/interaction/permission-presets/src/types.ts) · [沙箱與核準](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/subsystems/permission-presets.md) |
| Pi | 會話可以按 cwd 尋找，設定有獨立的全域與專案來源。 | 導覽顯示偏好放在桌面設定檔，會話與草稿綁回原工作區。[會話來源](https://github.com/earendil-works/pi/blob/9f9eb42d977966e375cc42ec8cf432b32012dab3/packages/coding-agent/src/core/session-manager.ts) · [設定來源](https://github.com/earendil-works/pi/blob/9f9eb42d977966e375cc42ec8cf432b32012dab3/packages/coding-agent/src/core/settings-manager.ts) |
