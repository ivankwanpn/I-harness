# 舊 IH 與 Neo 功能及套件對照

> **歷史紀錄提示**　本頁保留各開發階段的當時結論，不是目前能力清單；舊表所述的「待接入」可能已被後續提交取代。現況請以 [套件用途](neo-package-roles.md)、[舊套件對照](legacy-package-inventory.md) 與分支原始碼為準。

**v0.2.0 發佈版**　[下載與更新說明](releases/v0.2.0.md) · [從原始碼建置](build.md) · [各套件的用途](neo-package-roles.md)。舊版的完整目錄盤點及開發階段版本號保留在下方，公開版本只附上執行和建置所需的保留來源。

**2026-12-14 本機預覽**　`3da5f3d8` 有 66 個獨立套件與兩個應用。舊 IH 的 81 個套件已逐項比對。核准模式可在回合中切換，Windows 原生專案隔離仍在驗證。請以[套件現況](legacy-package-inventory.md)、[執行權限](sandbox-and-approval.md)和[本機預覽驗收](portable.md#2026-12-14-本機預覽)核對目前的範圍。下文保留各階段當時的結論。

**2026-12-04 的交接判斷**　Neo 的事件驅動回合、共用資料格式及套件掛載介面已可供其他開發者實作獨立套件。會改變持有人、跨程序恢復、共用權限及核心事件格式的設計仍需要核心維護者審查。正式發行還有獨立的整合驗收。[核心責任](core-design.md) · [如何掛載](packages.md#如何掛載)

| 快照 | 目錄與核對方式 |
|---|---|
| 舊 IH 正式版 `v0.1.18`，`e7461923` | Git 標籤的 `packages/` 有 81 個套件，含 Desktop；CLI 位於 `apps/cli`。[發布版套件樹](https://github.com/ivankwanpn/I-harness/tree/e74619234fefd1af48e5943031042e8ce304f245/packages) |
| Neo 最初保留的舊 IH 原始碼 | 當時的 `baseline/packages/` 與正式版的 81 個目錄名稱相同。快照取自舊 A 線 `1b9c86fe`，另保留一份已說明的本機檔案差異。舊測試矩陣的 82 個項目包含 CLI，數字僅適用於當時受測的組態。[現行建置輸入](build.md) · [逐包舊版審核](package-audit.md#逐包結果) |
| Neo 已提交基線 | 產品程式 `9b4dee73`，對應驗收文件 `a3605782`。13 個 `packages/` 套件均有獨立安裝收據，另有 `apps/cli` 與 `apps/desktop`。本輪另接入下列七個套件。[13 份套件收據](evidence/project-instructions-2026-12-04.json) · [套件公開介面](packages.md) |
| Neo 本輪交接版 `c30595aa` | 20 個獨立套件及兩個應用。7 個新套件共 62 個新案例。完整 Neo 測試通過 359 例。獨立安裝、開發版與同源可攜版收據包含套件及驗證輸入摘要。[本輪驗收](evidence/independent-features-2026-12-04.json) |
| Neo 本機服務版 `41a3fcaf` | 原始碼共有 24 個獨立套件，22 個已接入。MCP 工具呼叫和 LSP 定義定位都已在真實的本機服務、Dev、可攜版和 CLI 驗收。唯讀委派子會話及歷史摘要已通過獨立安裝，當時待主機接入。[工作台驗收](evidence/local-services-2026-12-04.json) · [套件分工](packages.md#已獨立驗收的協議與會話套件) |
| Neo 工作台 `605813c1` | 24 個獨立套件已接上應用。子模型預算、可分享的檔案與歷史範圍都由呼叫者選擇。完成的工作可在原會話核對模型、用量和來源。[原生實測與長對話](evidence/model-work-2026-12-04.json) · [操作方式](desktop.md#子會話與歷史摘要) |

## 2026-12-13 工作台與模型用量

程式提交 `df013b82` 有 46 個獨立套件及 Desktop、CLI 兩個應用。[同源驗收與套件收據](evidence/usage-workbench-2026-12-13.json)記錄了實際核對範圍。[工作台設定](workbench-settings.md)整理十頁的操作和設定生效範圍。[用量統計](usage-overview.md)支援依供應商連線、協議、模型、會話及本機日期核對快取讀取量，並能從每日未命中排行打開原收據。使用者尚未選擇的舊套件延伸功能仍保留在[待決清單](package-decisions.html)。

## 2026-12-06 重複工具結果

Neo 有 31 個可獨立安裝的套件。新增的工具防護留在原回合的工作紀錄，支援普通對話的提醒及持續目標的停止條件。真實背景工作較晚完成時，使用原收據獨立結算。[設計與驗收](repeated-tool-results.md)

## 2026-12-05 工作台新增項目

以下記錄當時的工作台版本。現行版已撤下獨立計畫模式，保留一般規劃對話及 Coding Plan 訂閱設定。當時有 30 個獨立套件。新增的是計畫、排程、擴充選擇、市集格式、使用者提問與審查策略。桌面已接入本機 API 連線、Coding Plan 訂閱管理、外觀、擴充、排程及計畫模式。完整存取在標準 Windows 主機仍不可用，自訂快捷鍵延後。實際操作規則見[工作台互動](workbench-interactions.md)和[核準範圍](sandbox-and-approval.md)。下表的舊 IH 對照保留原盤點時點。[30 個套件、Dev 與可攜版收據](evidence/neo-workbench-2026-12-05.json)

## 舊 IH 的 81 個套件在 Neo 的位置

最新逐包盤點以 v0.1.18 與 Neo 的 Git 原始碼為準。10 項尚缺入口，9 項部分完成。另有測試替身與依產品決定不提供的項目各 1 項。這些項目用於比較與取捨。以下分組提供架構背景，個別狀態、沿用範圍與兩端來源請看[81 項套件對照表](legacy-package-inventory.md)。

舊目錄各列一次。右欄列出從 Neo 的 CLI、桌面或公開主機實際可用的功能，並指出各組仍待接入的範圍。此階段當時列有十三個直接選取的舊 runtime 入口；其後 P1／P2 已把 `http-transport`、`image-validation`、`fs-lock`、`session-commit-log` 的直接呼叫換成 Neo 自有套件，P4a 再把憑證與 Coding Plan 帳戶呼叫切到 Neo `credential-refs` 與 `codex-subscription`。P4b 第一部分把 settings 路徑解析與 llm 設定寫入（模型編輯、移除）切到 Neo `provider-config`，並移除舊 `settings` 註冊入口；P4b 第二部分再接線 Neo `@ih-neo/model-runtime`（`createFileModelRuntime`）並移除舊 `provider-runtime/file` 入口；P5 第一 production 接線把 Chat 改由 Neo `@ih-neo/model-openai-compatible` 承接（host 注入 Neo `systemFetch`），舊 `llm-openai-compatible` 退出 registry；P5 Messages production 接線再把 Messages 改由 Neo `@ih-neo/model-anthropic` 承接並退役 `llm-anthropic`；P5 Gemini production 接線把 Gemini 改由 Neo `@ih-neo/model-gemini` 承接（profile、direct 與 context-reference，host 注入 fetch）並退役 `llm-gemini`；P5 Bedrock production 接線把 Bedrock 改由 Neo `@ih-neo/model-bedrock` 承接（profile、direct，真正 AWS SDK、主機所有 SDK lifecycle）並退役 `llm-bedrock`；P5 Responses production 接線再以 Neo `@ih-neo/model-openai-responses` 承接 Responses（profile、direct、host 注入 fetch、runtime Codex callback）並退役 `llm-openai`，現行註冊表 `entries` 為空、`runtimeEntries`／`protocolAdapters` 為空，legacy runtime debt 0，production 不載入任何 legacy protocol adapter。依 baseline 來源重算的歷史閉包仍列舊 `llm-openai`／`llm-seam`／`core-session`／`http-transport`／`image-validation`／`token-meter` 共 6 個 legacy 元件，但那些只是保留的 archived 原始碼／舊 gateway fixture，不是 production runtime 依賴；舊檔案未刪除，剩餘舊 gateway 檔案與 fixture 僅待 dormant P6 清理。實際清單與退場階段見 `packages/local-session/src/legacy-runtime-debt.json`。間接隨包安裝的依賴，其可用範圍取決於主機提供的入口。[執行時清單](../packages/local-session/src/runtime-modules.mjs)

| 能力 | 舊 IH 套件目錄 | Neo 現況 |
|---|---|---|
| 回合與工具調度 | `core-agent`、`core-session`、`core-tools`、`session-executor` | Neo 的 `core` 依提交事件喚醒，保存輸入、工具請求、核準、結果與回合結束。`contracts` 定義公開格式，`local-session` 負責組裝。已能排隊、引導、旁問、取消及重播。[回合引擎](event-turn.md) · [輸入生命週期](live-input.md) |
| 工作台與外部協定 | `desktop`、`desktop-gateway`、`sdk`、`acp` | 舊版提供桌面、Gateway、外部 SDK 與 ACP 服務。Neo 的 `apps/desktop` 和 `apps/cli` 已能共用會話。可用桌面左側導覽、右側工具分頁、聊天搜尋、檔案預覽與設定。對外 SDK 及 ACP server 仍待接入。[桌面](desktop.md) · [CLI](../apps/cli/src/cli.mjs) |
| 會話持久化與歷史 | `session-commit-log`、`session-persistence`、`session-persistence-jsonl`、`session-query`、`session-title`、`rewind` | Neo 的 `commit-log-journal` 接收呼叫端注入的 `@ih-neo/session-commit-log` 公開模組保存 JSONL；`local-session`、桌面與 CLI 的 production caller 已不使用舊 `session-commit-log` runtime 入口。`session-fork` 支援在提問前或已完成回答後分支、首份回覆遺失後承接；可跨程序重開與查閱。會話相容範圍是 Neo 自身建立的資料。通用 rewind 與顯式移交持有人仍是後續項目。[分支](session-fork.md) · [儲存驗收範圍](core-design.md) |
| 模型協議 | `llm-seam`、`llm-openai`、`llm-openai-compatible`、`llm-anthropic`、`llm-gemini`、`llm-bedrock`、`llm-mock` | 五條實際路由是 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Gemini 和 AWS Bedrock。Neo 的 `ih-text-model` 對接自己的 `ih-neo/model` 格式；Chat、Responses、Messages、Gemini 與 Bedrock 已全部由 Neo `@ih-neo/model-openai-compatible`、`@ih-neo/model-openai-responses`、`@ih-neo/model-anthropic`、`@ih-neo/model-gemini` 與 `@ih-neo/model-bedrock` 承接（P5 production 接線；Chat／Responses／Messages／Gemini host 注入 fetch，Responses 無 dispose，Bedrock 使用真正 AWS SDK 且主機擁有 dispose lifecycle；舊 `llm-openai`／`llm-openai-compatible`／`llm-anthropic`／`llm-gemini`／`llm-bedrock` 已退役，debt 0）。各協定有本機傳輸對照，真實 DeepSeek 使用另有紀錄。[Neo Chat adapter](../packages/model-openai-compatible/README.md) · [Neo Messages adapter](../packages/model-anthropic/README.md) · [Neo Bedrock adapter](../packages/model-bedrock/README.md) · [協定表](packages.md) · [換線測試](../apps/cli/test/protocol-interchange.test.mjs) |
| 供應商、帳號與連線 | `provider`、`provider-runtime`、`credentials`、`coding-plans`、`http-transport` | Neo 可使用 IH 已設定的供應商與帳號，也可選直接路由。P4a 起憑證 refs 與 Codex 訂閱帳戶的 production caller 已直接使用 Neo `credential-refs` 與 `codex-subscription`（舊 `credentials`／`coding-plans` gateway 入口移除）；P4b 第一部分起 settings 路徑解析改用 `@ih-neo/provider-config` 的 `resolveSettingsPath`，provider-settings 的模型編輯與供應商移除直接以 Neo `ProviderConfigStore` 讀寫同一份 `settings.json`（舊 `settings` 入口移除）。P4b 第二部分起 provider CRUD、目錄、模型解析與 selectModel 皆由 Neo `@ih-neo/model-runtime` 承接，local-session 以窄 host bridge 延遲載入其餘 legacy 協議 adapter 並保留等價 modelWait／retry；P5 第一 production 接線以 Neo `@ih-neo/model-openai-compatible`（host 注入 Neo `systemFetch`）承接 profile 與 direct Chat，P5 Messages 接線再以 Neo `@ih-neo/model-anthropic` 承接 profile 與 direct `messages`，P5 Gemini 接線再以 Neo `@ih-neo/model-gemini` 承接 profile、direct `gemini` 與 context-reference（host 注入 fetch、只 prepare 不送出）；P5 Bedrock 接線以 Neo `@ih-neo/model-bedrock` 承接 profile 與 direct `bedrock`（真正 AWS SDK、自有的 SDK dispose 經 bridge／binding／facade 轉送，每次操作完成、abort／error、abandon 與 rebuild 都安全 finalize）。舊 `llm-openai`／`llm-openai-compatible`／`llm-anthropic`／`llm-gemini`／`llm-bedrock` 已全部退出 registry 並列入 retired（debt 0、`runtimeEntries`／`protocolAdapters` 為空）；P5 Responses 接線後五個 protocol 都由 Neo adapters 承接，active `closeLegacyHttpTransport` 鉤子及呼叫點已移除，關閉只呼叫 Neo `closeSystemFetch()`。baseline 重算的歷史閉包仍列 6 個舊元件，但僅為 archived 原始碼／舊 gateway fixture，無 production caller，未刪除，待 dormant P6 清理。已有模型選單、按協定的思考強度、ChatGPT 訂閱專用的快取鍵及回合狀態。[模型組裝](../packages/local-session/src/model.mjs) · [訂閱與快取](prompt-cache.md) |
| 用量與快取 | `token-meter`、`usage-stats` | Neo 的 `model-usage` 從每次實際模型請求彙總。設定頁可按會話和模型看輸入、快取讀取、未命中、輸出與資料覆蓋率，供應商未回報的數字顯示未知。`usage-pricing` 可依本機明確選定的價目回算每種幣別的已知費用和計價覆蓋率。[用量與真實快取](prompt-cache.md) · [設定頁驗收](evidence/usage-settings-2026-12-04.json) |
| 檔案、搜尋與差異 | `fs`、`fs-search`、`code-retrieval`、`text-diff` | `workspace-tools` 可依名稱或內容搜尋、依版本分頁讀檔；`git-workspace` 支援獨立提案、跨檔編輯與移動、檢閱及確認後套用。文字搜尋和版本化 diff 已可用。舊 `code-retrieval` 的索引服務有另外的 API 和生命週期。[檔案與搜尋](coding-tools.md) · [提案交付](git-proposals.md) |
| 程式語言與工具發現 | `lsp`、`code-mode`、`tool-search` | 舊版有 LSP、Code Mode 與工具搜尋。`tool-discovery` 讓模型搜尋可用工具，下一步取得完整工具描述。`typescript-check` 以 TypeScript 5.9.3 檢查指定 Git commit。本機 LSP 已支援版本化文件、診斷和前往定義。Code Mode 仍待接入。[工具掛載](../packages/local-session/src/index.mjs) |
| 檔案監視與鎖 | `fs-lock`、`fs-watch` | 舊版提供鎖檔與檔案變更監視。Neo 在連線設定寫入時使用檔案鎖，側欄由獨立的 [workspace-watch](../packages/workspace-watch/README.md) 接收變更。[儲存接入](../packages/commit-log-journal/src/index.ts) |
| 圖片與附件 | `attachment`、`image-validation`、`media` | Neo Desktop 支援貼上或選取圖片、在目前視窗保留附件、核對原始位元組，並按模型能力送出。圖片解碼由 Neo `@ih-neo/image-validation` 承接（Neo Chat、Responses、Messages、Gemini 與 Bedrock adapter 全部經 `model-wire` 使用）；舊 gateway transitive 舊解碼器只可能存在於 archived baseline／fixture，無 production caller，debt 0，待 dormant P6 清理。程式檔可用 `@` 引用。其他媒體類型另有各自的接入工作。[圖片與檔案引用](desktop.md) · [Dev 與可攜版圖片收據](evidence/deepseek-image-input-2026-12-03.json) |
| 終端、網頁與背景工作 | `exec`、`shell`、`terminal`、`web`、`jobs` | 右側已有使用者操作的真實終端與瀏覽器。模型可在符合環境條件時啟動 `proposal-verifier` 的隔離 Node 測試，或以獨立執行緒檢查 TypeScript。背景工作可從收據核對版本、結果及退出狀態。模型端的一般 shell、網頁工具和跨主機工作承接仍待接入。[手動工作台](desktop.md) · [背景驗證](proposal-tests.md) |
| 工具權限與防護 | `guard-approval`、`guard-repeat-tool`、`guard-retry`、`guard-timeout` | Neo 有三種逐筆輸入綁定的核準方式，可查一次允許或拒絕的收據。工作台可使用代審。重複工具結果現在有獨立套件，通用工具重試與逾時仍待評估。[核準範圍](projects-and-approvals.md) |
| 平台沙箱 | `sandbox`、`sandbox-local`、`sandbox-policy`、`sandbox-windows-acl`、`sandbox-windows-psec`、`sandbox-wsl` | 舊版含本機、Windows ACL／PSEC、WSL 等隔離後端。Neo 的實測執行環境是 Git 提案的固定 Node 測試，在 Linux 或 Windows 的 WSL2 內隔離執行。通用、多後端的代理工具沙箱仍待接入。[隔離條件與實測範圍](proposal-tests.md) |
| 上下文與輸出 | `compaction`、`context-engine`、`context-output`、`output-retention`、`runtime-context` | Neo 的 `history-context` 選取完整交換、控制請求大小，讓模型按需取回歷史原文與完整工具收據。這條路已支援長對話；也可明確選擇模型建立歷史前綴摘要，套用後保留切點後的原文。[上下文視窗](context-window.md) |
| 規則與記憶 | `instructions`、`memory` | `project-instructions` 會在第一筆請求讀取根目錄規則，並在成功操作檔案後帶入其目錄指引。舊 `memory` 提供 SQLite 筆記。Neo 的 `workspace-memory` 透過獨立 commit-log 儲存使用者明確建立的工作區筆記，可跨同一工作區的會話查閱。[規則來源](project-instructions.md) · [舊筆記實作](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/packages/memory/src/index.ts) |
| 擴充與 MCP | `core-plugin`、`hooks`、`plugin-registry`、`skills`、`mcp-client` | Neo 的 `package-host` 已支援宣告依賴、按需掛載、取消與卸載。已知的本機套件能提供工具。`project-skills` 可依資料夾列出技能，選定後才讀取本文。MCP 用戶端可連上操作者啟動的本機服務，呈現工具並記錄實際呼叫結果。Hooks 與通用外掛註冊表仍待接入。[套件掛載](packages.md) · [工具註冊入口](../packages/local-session/src/tool-profile.mjs) |
| 任務與協作 | `goal`、`interaction`、`plan-mode`、`schedule`、`subagent`、`todo`、`workflow` | Neo 已可建立獨立會話分支、開唯讀旁問及處理一次工具核準。`session-todos` 持久化任務清單。`session-goal` 支援使用者明確建立、暫停、恢復和附依據完成會話目標。目標可帶入輸入框。使用者可直接發起唯讀子會話，模型也可在逐次核準後委派審閱。會話目標現在可[持續執行與核對完成依據](goal-continuation.md)。計畫模式與排程已接入；可寫入的多步子代理及一般工作流仍待接入。[分支所有權](session-fork.md) · [旁問及背景工作](live-input.md) |
| 工作區與偏好 | `workspace`、`workspace-runtime`、`harness-home`、`preset`、`settings` | Neo 有實體工作區、專案分組、各會話的模型／核準偏好及 `.ih-neo` 資料目錄。主機沿用 `settings` 讀取 IH 設定；完整舊偏好、preset 與跨版本設定搬遷需逐項確認。[專案和工作區](projects-and-approvals.md) · [主機入口](../packages/local-session/src/runtime-modules.mjs) |
| 診斷與遙測 | `diagnostics`、`telemetry` | Neo 已顯示每筆回合、工具、模型用量、終止與來源收據。獨立診斷平台或通用遙測輸出仍待接入。[執行結果與故障](coding-tools.md) · [桌面來源檢閱](desktop.md) |

## 可以怎樣分工

- **已接入的獨立套件**　本輪七個套件包括用量計價、會話待辦、專案技能、工作區筆記、會話目標、按需工具查找，以及 TypeScript 型別檢查。套件維護者負責自己的公開 API 和新測試，主機維護者負責儲存、核準、模型接線與桌面介面。[各套件入口](packages.md)
- **後續可接手的能力**　工作流、外部 ACP 或 SDK 可先從成熟專案比較所需的協議和責任。每個功能接入前核對它何時讀寫資料、如何停止，以及哪些行為能從產品入口觀測。[接入審查](package-audit.md#每個套件的接入審查)
- **由核心維護者先定介面**　顯式移交持有人、子代理的建立與停止、MCP 連線關閉、通用沙箱權限及跨程序工作承接都涉及同時操作或資源釋放。模型、工具與儲存可以從公開介面掛載。接入時用 Neo 的新測試資料和公開入口驗證，由組裝端接線。[公開契約](../packages/contracts/src/index.ts) · [掛載與清理](../packages/package-host/README.md) · [接入前原始碼審查](package-audit.md#每個套件的接入審查)

此次核心核對在 Windows、Node 24.22.3 重跑 8 個測試檔，73 例通過。其中回合引擎自身 49 例，其餘覆蓋契約、掛載清理、依賴邊界、背景工作與分支。工作區 TypeScript 檢查通過，靜態套件邊界違規為零。舊 IH 全套的結果另見原始審核紀錄。[回合測試](../packages/core/test/event-turn.test.mjs) · [工具回合測試](../packages/core/test/tool-turn.test.mjs) · [背景期間的普通對話](../apps/desktop/test/background-jobs.test.mjs) · [舊版測量範圍](package-audit.md#證據範圍)
