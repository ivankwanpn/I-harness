# 工作台使用者介面對照

> 這份表格記錄 2026-12-04 的介面。Team、代理偏好、PTC、Code Mode 和 Git 檢閱後續已有調整，請另看[2026-12-19 的驗收與參考版本](desktop-acceptance-2026-12-19.md)。

2026-12-04 對照官方 ZCode、OpenCode 與 DeepSeek Harness（DSH）的公開原始碼，範圍是桌面或網頁工作台。每列是一項使用者可完成的操作。選單、輸入框、可發現的命令或設定都可構成入口。後端 API、終端專用命令、測試、概念稿及第三方外掛沒有計入。隨產品提供的 GUI 模組可以計入；實驗套件另行標示。此表涵蓋本輪選定的 35 項工作台操作，未涵蓋所有擴充、生態或行動版。

**判定方式**　「有」代表能完成該列的操作，即使入口位置不同。「近似」代表目的相關但操作或保證不同。「選裝」有可核對的實驗入口。「未見」表示本輪檢閱沒有找到證據。後三者均不投多數票。數字是產品介面對照，不能用來推算實際使用者比例。

核對版本為 [ZCode a4b44451](https://github.com/zai-org/ZCode/tree/a4b4445141eb7d3b3e99eada9292775383bfc44e)、[OpenCode 3fed2773](https://github.com/anomalyco/opencode/tree/3fed2773f14e5985c36dbfaacff08177ecf29a69)、[DSH 841f76d3](https://github.com/deepseek-ai/deepseek-harness/tree/841f76d3c51966375ebed9b25512ebce4ac02079)。OpenCode 使用官方倉庫。Neo 欄是 2026-12-04 初次盤點的快照，先於後續新增的設定和功能。

## 目前的設定入口

九個設定頁的現行操作與作用範圍見[工作台設定](workbench-settings.md)。用量統計可按供應商、模型、日期與會話追查個別請求。[統計範圍](usage-overview.md)

### 2026-12-15 工作區工具與開關

本次核對 [v0.2.0](releases/v0.2.0.md) 的桌面入口。詳見[目標列、網頁搜尋與工具開關](goal-web-and-tool-settings.md)。

| 功能 | 已有入口與限制 | 設定狀態 |
|---|---|---|
| [Code Mode](../packages/local-session/src/read-plan.mjs) | 對話紀錄顯示「批次讀取檔案」。可將搜尋、找檔和讀檔排成有順序的步驟。只提供已掛載的唯讀工具。 | 可搜尋 Code Mode，從「設定 → 擴充管理 → 已安裝 → 工作區工具」切換。預設開啟，下次載入工具時生效。 |
| [待辦、專案技能與提案驗證](../packages/local-session/src/workspace-extensions.mjs) | 已安裝的工作區工具清單。 | 三個獨立開關。 |
| [工作區筆記、會話目標、工具輸出](../packages/local-session/src/index.mjs) | 各自有工作台檢視。目標列可直接暫停、恢復、修改或移除。 | 共用 `workspace-context`，無法單獨停用其中一項模型工具。 |
| [模型分工和歷史摘要](../packages/local-session/src/model-work.mjs) | 角色模型偏好與模型工作面板可操作。 | 模型工具共用 `model-work`。 |
| [網頁搜尋](../packages/local-session/src/search-provider.mjs) | 「設定 → 擴充管理 → 網頁搜尋」分別選擇搜尋與讀頁服務和計費連線。 | 兩者預設停用。啟用後仍受 `connected-services` 控制。 |
| [代理預設](../apps/cli/src/preset.mjs) | CLI 的 `preset` 可預覽及確認工具範圍。 | 桌面沒有同等的預設匯入入口。設定內的角色模型偏好處理另一項需求。 |
| [本機事件報告](../apps/cli/src/telemetry.mjs) | CLI 的 `telemetry` 可按需匯出。 | 桌面會話診斷已有檢視，可評估增加本機匯出。 |
| [重複工具提醒](../packages/local-session/src/tool-repetition.mjs) | 一般回合提醒，目標自動回合可暫停。 | 由執行規則控制，保留預設防護。 |

Code Mode 仍須通過[工具發現](../packages/local-session/src/deferred-tools.mjs)與回合授權檢查。開啟後，模型只在「依已授權範圍執行」和「寫入或執行前詢問」模式下按需選用。停用不影響單次搜尋和讀檔。工作區工具開關控制模型能否取得工具，原有紀錄仍保留。

## 開發順序與完成範圍

1. 先完成已決定要交付的套件。逐項核對獨立套件的公開入口和 Neo 的實際使用路徑；另列的延後項目、不做項目不算本輪交付。最新缺口見[套件盤點](legacy-package-inventory.md)及[待補清單](package-decisions.html)。
2. 已決定的套件接妥後，按實際版本重新盤點設定頁、子頁與入口。交互設計參考 ZCode、OpenCode、DSH 與舊 IH 的操作和原始碼。舊 IH 可參考其設定導覽、視覺風格及 Coding Plan 的操作。資料來源、權限和生命週期仍由 Neo 自己的套件負責。
   [設定導覽](../apps/desktop/src/WorkbenchSettings.jsx)提供九個入口，包括一般、外觀與主題、專案與工作區、供應商與模型、Coding Plan 訂閱、用量統計、擴充管理、排程與自動化、關於 I-Harness。代審模型位於一般，操作範圍與沙箱從對話輸入框旁的盾牌查看。
3. 改版維持既定圓角風格、分組與鍵盤操作的一致性。以真實 Dev 和同版本可攜版確認現有設定值能讀回、能修改、重開後仍生效。設定留在設定區，右欄保留會話中的檢閱及工作工具。

獨立計畫模式已撤下。一般對話仍可規劃，待辦、會話目標、工具核準和 Git 提案維持各自的用途。Coding Plan 管理訂閱連線，保留在設定中。下表保留當時盤點到的參考專案行為。

## 結果

| 直接提供入口的參考專案 | 項數 | Neo 已有直接入口 |
|---|---:|---:|
| 3／3 | 26 | 20 |
| 2／3 | 3 | 3 |
| 1／3 | 2 | 2 |
| 0／3 | 4 | 4 |

多數專案提供的 **29 項**列入產品基線。盤點當時 Neo 已提供 **23 項**，餘下 **6 項**為設定供應商或模型連線、選擇介面外觀或主題、自訂鍵盤快速鍵、管理擴充或外掛、建立與管理排程或自動化、獨立的計畫模式或計畫核准。設定供應商這項已有模型選擇器，建立或修改連線仍須使用既有供應商設定。固定快捷鍵可以使用，重新綁定尚無入口。

## 逐項證據

點選各欄文字即可開啟對應元件或操作命令。使用者可以在哪裡完成操作，與必須新增多少頁面，分開判斷。

### 工作台與對話

| 操作 | ZCode | OpenCode | DSH | 直接提供 | Neo | 建議入口或差異 |
|---|---|---|---|---:|---|---|
| 工作區與會話清單 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/WorkspaceSidebar.tsx#L2) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/home/sessions/view.tsx#L141) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx#L142) | 3／3 | [有](../apps/desktop/src/ProjectSidebar.jsx#L15) | 左側導覽 |
| 搜尋並回到既有對話 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/command-center/CommandCenterDialog.tsx#L462) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/shell/commands/session-search.tsx#L11) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-workspace/src/client/shortcuts.ts#L85) | 3／3 | [有](../apps/desktop/src/ConversationSearch.jsx#L13) | 搜尋入口 |
| 從既有對話分支 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/SessionPane.tsx#L6839) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/session/commands/fork-dialog.tsx#L42) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-workspace/src/client/session-actions/context-menus.tsx#L10) | 3／3 | [有](../apps/desktop/src/SessionBranch.jsx#L4) | 會話動作 |
| 挑選本次模型 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/chat-input-toolbar/ComposerModelMenu.tsx#L54) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/providers/models/select-dialog.tsx#L306) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-model-selection/src/client/ModelSelect.tsx#L76) | 3／3 | [有](../apps/desktop/src/ModelPicker.jsx#L7) | 輸入框 |
| 調整思考強度 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/chat-input-toolbar/ComposerEffortHeading.tsx#L4) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/providers/models/select-dialog.tsx#L510) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-model-selection/src/client/ModelSelect.tsx#L4) | 3／3 | [有](../apps/desktop/src/ModelPicker.jsx#L104) | 輸入框 |
| 加入檔案或圖片 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/composer/ContextAttachmentPill.tsx#L27) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/composer/attachments/uploads.tsx#L109) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-attachment/src/AttachmentRail.tsx#L56) | 3／3 | [有](../apps/desktop/src/FileComposer.jsx#L14) | 輸入框附件 |
| 忙碌時查看待送佇列 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/ConversationQueuePanel.tsx#L88) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/session/composer/queue-panel.tsx#L38) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-conversation/src/client/queue/QueueDock.tsx#L67) | 3／3 | [有](../apps/desktop/src/renderer.jsx#L1452) | 輸入框附近 |
| 不打斷主要工作的旁問 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/app-shell/SelectionSideChatPane.tsx#L9) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/gui-plugins/src/btw/panel.tsx#L15) | [選裝](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/experimental/client-ui-sidechat/src/client/views.tsx#L26) | 2／3 | [有](../apps/desktop/src/SideQuestions.jsx#L4) | 會話動作，DSH 證據為實驗套件 |
| 一次允許或拒絕工具 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/PermissionDialog.tsx#L155) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/session/requests/session-permission-dock.tsx#L13) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-approval/src/client/ApprovalCard.tsx#L14) | 3／3 | [有](../apps/desktop/src/ToolApproval.jsx#L277) | 等待核準時顯示 |
| 調整預設核準行為 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/composer/V4ComposerModeControls.tsx#L77) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/settings/workspaces/project.tsx#L168) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-permission-presets/src/client/PermissionSelect.tsx#L79) | 3／3 | [有](../apps/desktop/src/ToolApproval.jsx#L50) | 核準選單及設定 |

### 檔案與工作

| 操作 | ZCode | OpenCode | DSH | 直接提供 | Neo | 建議入口或差異 |
|---|---|---|---|---:|---|---|
| 瀏覽工作區檔案 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/workspace-file-tree/WorkspaceFileTree.tsx#L83) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/gui-plugins/src/file/view.tsx#L49) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-sidebar-files/src/client/FileTree.tsx#L130) | 3／3 | [有](../apps/desktop/src/SidebarFiles.jsx#L88) | 右欄 |
| 檢閱檔案變更 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/MessageChangeSummaryPanel.tsx#L22) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/gui-plugins/src/review/panel.tsx#L100) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-deliverables/src/client/ReviewTab.tsx#L55) | 3／3 | [有](../apps/desktop/src/ReviewPanel.jsx#L7) | 右欄 |
| 手動使用終端機 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/terminal/TerminalSession.tsx#L90) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/gui-plugins/src/terminal/tab.tsx#L13) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-sidebar-terminal/src/client/terminal.tsx#L24) | 3／3 | [有](../apps/desktop/src/ManualTerminal.jsx#L6) | 右欄 |
| 手動開啟瀏覽器 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/browser-use/HumanBrowserView.tsx#L29) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/gui-plugins/src/browser/panel.tsx#L103) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-sidebar-browser/src/client/view/BrowserBody.tsx#L23) | 3／3 | [有](../apps/desktop/src/ManualBrowser.jsx#L4) | 右欄 |
| 查看執行中的背景工作 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/ConversationStatusPanel.tsx#L68) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/session/composer/activity-chips.tsx#L110) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-jobs/src/client/JobsSection.tsx#L193) | 3／3 | [有](../apps/desktop/src/BackgroundJobs.jsx#L17) | 執行中提示及工作清單 |
| 查看子代理的工作或結果 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/SubagentDrilldown.tsx#L18) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/session/composer/subagent-bar.tsx#L15) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-subagent/src/client/SubagentCatalog.tsx#L57) | 3／3 | [有](../apps/desktop/src/ModelWork.jsx#L39) | 會話或工作列。Neo 的子代理僅支援唯讀審閱 |
| 使用會話壓縮或歷史摘要 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/ConversationComposer.tsx#L512) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/session/commands/use-session-commands.tsx#L62) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-chat/src/client/chat/CompactionCommandCard.tsx#L14) | 3／3 | [有](../apps/desktop/src/ModelWork.jsx#L305) | 會話動作。各家的切點與重用契約不同 |
| 查看回合待辦或進度 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/TodoPanel.tsx#L43) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/session/composer/todo-pill.tsx#L14) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-conversation/src/client/skeleton/TodoPanel.tsx#L65) | 3／3 | [有](../apps/desktop/src/SessionTodos.jsx#L10) | 會話或右欄 |
| 查看或控制會話目標 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/ConversationGoalBanner.tsx#L14) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/gui-plugins/src/goal/renderer.tsx#L287) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-goal/src/client/GoalBar.tsx#L43) | 3／3 | [有](../apps/desktop/src/SessionGoal.jsx#L3) | 會話或右欄。[可明確啟動持續工作](goal-continuation.md) |
| 選用或瀏覽專案技能 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/settings/SkillsSection.tsx#L85) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/composer/editor/interaction.ts#L332) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-skill/src/client/SkillReference.tsx#L11) | 3／3 | [有](../apps/desktop/src/ProjectSkills.jsx#L4) | 實際選用的入口。管理與本次使用分開 |
| 檢視上下文或 token 快取用量 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/settings/usage-stats/CodingPlanUsagePanel.tsx#L938) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/gui-plugins/src/context/tab.tsx#L128) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-chat/src/client/chat/TurnUsagePanel.tsx#L77) | 3／3 | [有](../apps/desktop/src/UsageStatistics.jsx#L15) | 會話看本次，設定看累計。統計口徑各自不同 |
| 在會話中檢視生效指令來源 | [近似](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/settings/PersonalizationSection.tsx#L128) | [近似](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/gui-plugins/src/sources/panel.tsx#L2) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-chat/src/client/chat/ContextBody.tsx#L181) | 1／3 | [有](../apps/desktop/src/ProjectInstructions.jsx#L17) | 上下文內按需展開。編輯規則或開啟一般來源另計 |
| 管理工作區記憶或筆記 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/settings/MemorySettingsViewer.tsx#L30) | 未見 | 未見 | 1／3 | [有](../apps/desktop/src/WorkspaceNotes.jsx#L4) | 工作區內容。ZCode 的記憶與 Neo 的人工筆記有用途重疊 |

### 設定與擴充

| 操作 | ZCode | OpenCode | DSH | 直接提供 | Neo | 建議入口或差異 |
|---|---|---|---|---:|---|---|
| 設定供應商或模型連線 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/settings/ModelProviderSection.tsx#L87) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/settings/providers/providers.tsx#L48) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-settings-models/src/client/CustomProviderCard.tsx#L115) | 3／3 | [近似](../apps/desktop/src/ModelPicker.jsx#L7) | 應放設定。Neo 桌面只選擇既有連線 |
| 管理或切換 MCP 服務 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/settings/McpSettingsSection.tsx#L100) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/settings/workspaces/project-extensions.tsx#L18) | 未見 | 2／3 | [有](../apps/desktop/src/ServiceSettings.jsx#L21) | 持久設定從齒輪進入，會話只操作已選服務 |
| 選擇介面外觀或主題 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/settings/settingsPageConfig.ts#L72) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/settings/appearance/theme-picker.tsx#L44) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-theme/src/client/AppearanceRow.tsx#L42) | 3／3 | 未見 | 應放設定。Neo 目前提供既定外觀 |
| 自訂鍵盤快速鍵 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/settings/ShortcutSettingsSection.tsx#L39) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/settings/keybinds/keybinds.tsx#L272) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-shortcuts/src/client/Editor.tsx#L25) | 3／3 | 未見 | 應放設定。Neo 有固定快捷鍵 |
| 管理擴充或外掛 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/settings/InstalledPluginManagement.tsx#L25) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/settings/workspaces/project-extensions.tsx#L494) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-plugin-market/src/client/DiscoverSection.tsx#L46) | 3／3 | 未見 | 應放設定。Neo 程式能掛載套件，尚無使用者管理入口 |
| 建立與管理排程或自動化 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/settings/AutomationsSection.tsx#L177) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/automations/view.tsx#L11) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-schedule/src/client/TaskManagerPage.tsx#L68) | 3／3 | 未見 | 使用者明確建立，集中管理 |
| 查看或選擇子代理的預設模型 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/settings/SubagentsSection.tsx#L115) | [近似](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/session/composer/subagent-bar.tsx#L14) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-settings-subagent/src/client/SubagentModelSelectionFields.tsx#L49) | 2／3 | [有](../apps/desktop/src/WorkControls.jsx#L121) | 設定保留偏好。當次工作仍顯示接收模型 |
| 獨立的計畫模式或計畫核准 | [有](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/composer/V4ComposerModeControls.tsx#L46) | [有](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/composer/commands.tsx#L158) | [有](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-plan/src/client/PlanModeControl.tsx#L19) | 3／3 | 未見 | 會話入口。待辦清單不當作計畫模式 |

### Neo 的特定操作

| 操作 | ZCode | OpenCode | DSH | 直接提供 | Neo | 建議入口或差異 |
|---|---|---|---|---:|---|---|
| 調整本機價目並回算既有用量 | [近似](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/settings/UsageStatsSection.tsx#L9) | [近似](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/gui-plugins/src/context/indicator.tsx#L87) | [近似](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-chat/src/client/chat/TurnUsagePanel.tsx#L31) | 0／3 | [有](../apps/desktop/src/UsagePricing.jsx#L5) | 價格輸入放用量設定。觀測到成本不代表可自行回算 |
| 同一 Git 提案版本的型別檢查與依賴指紋收據 | [近似](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/MessageChangeSummaryPanel.tsx#L22) | [近似](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/gui-plugins/src/review/panel.tsx#L100) | [近似](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-deliverables/src/client/ReviewTab.tsx#L55) | 0／3 | [有](../apps/desktop/src/ToolSidebar.jsx#L374) | 留在檢查詳情，需要追溯時才看雜湊 |
| 以原操作身分離線查回已派送的子模型工作 | [近似](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/SubagentDrilldown.tsx#L18) | [近似](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/session/composer/subagent-bar.tsx#L15) | [近似](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-subagent/src/client/SubagentCatalog.tsx#L57) | 0／3 | [有](../apps/desktop/src/ModelWork.jsx#L318) | 復原及收據詳情。日常使用者無須輸入操作 ID |
| 手選歷史切點、重用指定摘要並切回原歷史 | [近似](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/ConversationComposer.tsx#L512) | [近似](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/session/commands/use-session-commands.tsx#L62) | [近似](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-chat/src/client/chat/CompactionCommandCard.tsx#L14) | 0／3 | [有](../apps/desktop/src/ModelWork.jsx#L167) | 摘要詳情。通用壓縮能力已在上方獨立計入 |

## 哪些值得占一個入口

| 使用者正在做的事 | Neo 放置位置 | 判斷依據 |
|---|---|---|
| 改變以後工作的偏好、成本或連線 | 齒輪中的一般、本機服務、執行權限、用量統計。供應商設定、外觀、快捷鍵、外掛管理是後續缺項。 | ZCode 有設定分類，OpenCode 將一般及專案範圍分開，DSH 有專屬的模型與子代理設定。 |
| 查閱這段對話的檔案、變更、網頁、終端、待辦與目標 | 沿用右側分頁。標籤切換與右欄「＋」維持 OpenCode 的操作。 | 這些內容會隨會話變化，也需要和對話並排查看。 |
| 叫出可用工具 | 舊 IH 式分組、雙欄、圖示加文字的選單。開啟後直接進對應分頁。 | 此處採用使用者已熟悉的舊 IH 入口。舊 IH 不參加三個參考專案的投票。 |
| 追查哪份指令生效、某筆模型工作是否派送、來源版本或 token 差異 | 放在上下文、該筆工作或用量統計的詳情。 | 一般操作先顯示結果。需要釐清費用、來源或回覆遺失時，再顯示原始收據與雜湊。 |
| 只想知道哪些分頁已開啟 | 既有右欄標籤列 | 工具選單移除重複的「已開啟」名單，檔案與工作資料都保留。 |

**Neo 的四項特定操作**都有相鄰的成熟產品設計。此次可確認的差別是本機價目回算、鎖定版本的型別檢查收據、離線找回原本的付費工作，以及可逆的精確歷史摘要選取。這些保證可以保留在產品中，日常操作不需要為每項保證新增一頁。

OpenCode 的 Plan 是內建可切換的主要 agent，見[官方 Plan 說明](https://opencode.ai/docs/agents/#plan)及表內的 agent 切換命令。DSH 逐回合用量和 OpenCode 當前上下文 token 的畫面均可查看快取，但不等同 Neo 的本機跨會話價目回算。設定、執行與診斷的實際分工另見[工作台說明](desktop.md)。
