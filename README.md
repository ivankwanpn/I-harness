# I-Harness

[English](README.en.md) · [下載 Windows x64 安裝程式](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1/I-Harness-Setup-0.2.1.exe) · [v0.2.1 更新紀錄](docs/releases/v0.2.1.md) · [使用手冊](docs/desktop.md)

> **Windows x64 正式版 v0.2.1**　[更新內容與下載](docs/releases/v0.2.1.md)。Windows 執行檔未簽章，安裝前請核對 SHA-256。

> [v0.2.2-neo-rc.14 候選版草稿](docs/releases/v0.2.2-neo-rc.14.md)　**本機試用**：上一筆訊息送出成功、回合仍在進行時，直接附圖即可用 `Ctrl+Enter` 把這一筆從排隊改為引導，或從引導改為排隊，不必先輸入再刪字。草稿另列模型支援條件與受阻 Goal 面板自動更新的實機回歸步驟。

I-Harness 是開源的 AI 程式開發工作台。你可以在對話中請代理查找程式碼、解釋行為或修改檔案，並在右側查看原文和工具結果。

> 用 `/btw` 在右側另開對話，主回合可繼續工作。在進度浮窗查看背景命令與 Computer Use 紀錄，或從頂欄「工具」旁開啟 Team，讓主代理安排分工。[工作台操作](docs/workbench-interactions.md)

![I-Harness 工作台。左側是專案與會話，中間是本輪修改，右側可以逐檔檢閱 Git 差異。](docs/images/workbench.png)

## 開始使用

### 下載 v0.2.1 · Windows x64

| 版本 | 使用方式 |
| --- | --- |
| **[安裝程式](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1/I-Harness-Setup-0.2.1.exe)** | 第一個畫面可選 **繁體中文、简体中文或 English**。安裝後從開始功能表開啟 I-Harness。 |
| [免安裝 ZIP](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1/I-Harness-0.2.1-windows-x64-portable.zip) | 完整解壓到新資料夾，執行 `I-Harness.exe`。請將 `resources` 留在執行檔旁。 |

[SHA-256 校驗碼](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1/SHA256SUMS.txt) · [發佈清單](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1/release-manifest.json) · [所有版本](https://github.com/ivankwanpn/I-harness/releases)

兩種版本都已附 Node.js 和所需執行環境。工作台首次啟動會沿用安裝時的語言。你可以在「設定 → 外觀與主題」更改，手動選擇會優先保留。免安裝版初次使用預設繁體中文。

**從 0.2.0 或 0.2.1 候選版升級**　請先完成執行中的工作，從系統匣結束程式。安裝版請在原安裝位置執行新版安裝程式，免安裝版請解壓到新資料夾。[升級說明](docs/releases/v0.2.1.md)

> **從 0.1.x 升級**　新版獨立安裝。請勿用 ZIP 覆蓋舊目錄。新版不會移除舊程式或匯入舊 IH 會話。要查看舊會話，可繼續使用 [v0.1.18](https://github.com/ivankwanpn/I-harness/releases/tag/v0.1.18)。本版未進行 Windows 程式碼簽署。

### 第一次開啟專案

1. **開啟專案。** 啟動後可直接開啟本機資料夾、從最近專案接續工作或設定模型。從左側「專案 → 建立」命名並加入來源資料夾，或按「開啟工作區」加入一個資料夾。無須先選資料夾即可開啟全部設定。
2. **連接模型。** 使用 API 時，在「設定 → 供應商與模型」新增連線，手動填入模型 ID，或按「取得模型清單」再「加入所選模型」。按模型旁的「編輯」可修改 ID、名稱、上下文視窗和輸出上限。使用訂閱時，在「設定 → Coding Plan 訂閱」選「使用 ChatGPT 繼續」，完成授權後選「把可用模型加入選單」。回到輸入框選擇模型。
3. **開始對話。** 按一下側欄的「新對話」或專案旁的「新增對話」即可提問。所有入口都直接建立普通對話。代理從主要資料夾開始，讀取工作區現有的檔案，包含尚未提交的修改。
4. **核對寫入。** 新的普通對話預設「要求核准」。代理可直接讀取、搜尋主要資料夾與本會話仍有效的其他來源，更新待辦及共享任務進度也免問。改檔或執行指令前會先詢問你。

經核准後，代理可建立檔案（必要時在工作區內補建缺少的父目錄），或精確替換檔案中只出現一次的原文；既有檔案與目錄不會被覆蓋。檔案須為 UTF-8，大小最多 2 MiB。工具會在編輯前核對讀取時的版本。**變更直接寫入本機，無須再套用。**

**Git 是可選的外部工具。** 沒有 Git 也能讀寫檔案。若主要資料夾是儲存庫根目錄且本機可用 Git，模型可按需使用 `read_git_changes` 查看 Git 狀態、已暫存或未暫存的差異。在「檢閱」切換狀態、未暫存和已暫存，或從終端機的 Git 選單填入常用指令，確認後按 Enter。普通對話不會自動初始化儲存庫、暫存變更、建立分支、建立 Git 提案或提交。

既有 Git 提案可繼續檢閱和套用，舊唯讀會話維持唯讀。需要獨立提案時，仍可在 CLI 使用新的會話 ID 和 `ih-neo ask --propose`。切換專案不會重新載入工作台。從「設定 → 專案與工作區」也能管理來源或封存對話。[多來源與核准方式](docs/projects-and-approvals.md)

### 試著給代理一項具體任務

> 找出快取統計在哪裡計算，確認「命中數為 0」和「沒有回報命中數」能否區分。如果兩者混在一起，請做最小修改並補上測試。告訴我改了哪些檔案，哪些結果仍未驗證。

展開工作過程可查看讀過的檔案和工具操作。若使用 Git 提案的背景測試，執行期間仍可繼續提問。Windows 的隔離專案驗證需要 WSL2 和 Linux 版 Node.js，設定方法見[執行專案測試](docs/project-tests.md)。

## 工作台

- **長對話。** 隨時停止、引導當前回合，或將下一個問題排隊。從指定訊息[建立會話分支](docs/session-fork.md)，可保留原討論並試另一條路。用 [Goal](docs/goal-continuation.md) 追蹤跨回合目標、預算和進度。
- **右側分頁。** 一邊對話，一邊查看檔案、Git 差異、待辦、來源與背景工作。將滑鼠移到模型左側的圓環可查看上下文，點擊可開啟詳細分頁。
- **團隊協作。** 在頂端「工具」旁開啟 Team，直接描述目標，主代理會依任務需要分工。點會話右上方的雙人圖示查看成員、共享任務和回報。「設定 → 代理偏好」可指定各角色的模型和思考強度。[角色與交接](docs/agent-teams.md)
- **工具與擴充。** 在輸入框輸入 `/` 查找命令，用 `@` 引用檔案。「設定 → 擴充管理」可管理技能、MCP、語言服務，以及已審閱外掛目錄的版本與授權資料；目錄中的第三方外掛不會自動安裝、載入或執行。已核准的外掛腳本只可在提案工作區內經隔離驗證手動執行。工作台支援繁體中文、簡體中文、英文及深淺色主題。

## 模型與用量

支援 OpenAI Responses、OpenAI 相容的 Chat Completions、Anthropic Messages、Google Gemini API 和 AWS Bedrock Converse。模型、額度和可用能力由你連接的服務決定。ChatGPT／Codex 訂閱使用單一登入帳號。Gemini 使用一般 API。

「設定 → 用量統計」可以按供應商、模型、會話及日期查看輸入、快取命中、未命中與輸出 token。沒有回報快取資料的請求會單獨標示。點進明細可以核對每次嘗試和重試，另可依設定的 API 價目試算費用。[用量計算方式](docs/usage-overview.md)

開發者可用 `pnpm audit:deepseek-live` 選擇性對正式 Desktop 主機執行真實、會計費的 DeepSeek 驗證；一般測試和 CI 不會呼叫。它需要 `DEEPSEEK_RESPONSES_API_KEY`，只使用作業系統暫存目錄的工作區與供應商狀態，不強制工具選擇，並可要求輸出已去識別化的證據。流程、用量上限、費用估算及隱私規則見[選擇性真實 DeepSeek 驗證](docs/live-deepseek.md)。

<details>
<summary>查看用量統計畫面</summary>

![用量統計示例，分列快取命中、未命中、未回報和每日輸出。](docs/images/usage.png)

</details>

## 權限與資料

輸入框的盾牌提供「要求核准」「代我核准」和「完整存取權」。切換時主機會重新核對待決操作，也會在排隊訊息或下一輪 Goal 開始前核對授權。從「會話權限」可核對目前範圍和撤回記住的核准。選「代我核准」時，符合條件的操作會交給「設定 → 代理偏好」指定的模型，可能產生費用。代審模型會收到有限的使用者指示、操作範圍與參數，可能包括程式碼或指令。無法核對時會請你決定。

**完整存取權可讓已啟用的改檔、指令及電腦控制工具免逐次核准。** 指令以目前的系統帳戶執行，沒有沙箱隔離，可讀寫工作區外的檔案及使用網路。復原 Git 提案無法撤銷指令直接造成的變更。電腦控制仍須另行取得應用程式及系統輸入同意。舊版確認不涵蓋新範圍，首次使用時須重新確認。重開後須驗證原工作區與原會話的確認紀錄。切換模式可撤回，已啟動的程序可能繼續執行。[核准、撤回和背景指令](docs/sandbox-and-approval.md#完整存取權與執行中切換)

會話和桌面偏好預設保存在 `~/.ih-neo`。供應商連線預設使用 `~/.i-harness`，同一部電腦的既有連線可能會沿用。要分開使用，可在啟動前設定 `IH_CONFIG_DIR`。若工作區包含 Neo 的私人狀態或設定目錄，請改開較小的專案資料夾，才能使用代理指令及需要檢查整個目錄的 Git 功能。送往遠端模型的內容可能包括提示詞、適用的 [AGENTS.md](docs/project-instructions.md)、附件和工具讀到的程式碼。

## 離線狀態日誌搬移（CLI）

`ih-neo relocate journals --source-home DIR --target-home DIR --journal <area>:<relativePath> [--journal ...]` 只搬移明確列出的八類已綁定日誌：`ptc-runs`／`goal-v3-runs`／`goals-v3`、工作區模式 `sessions/<workspaceKey>/.ptc-mode/<birth>`／`.teammates-mode/<birth>`，以及明確的隊友服務角色 `teammates-events`／`teammates-dispatch`（`sessions/<w>/.teammates-service/<birthPrefix>/ledger/<hash>`）和 `teammates-actor`（`.../actors/<hash>`）。只複製精確允許清單檔案，絕不複製其他 session logs/history、board、locks 或未列出的服務子樹。來源需有效的 state-root manifest，目標需不存在或為空目錄。舊有未綁定日誌會被拒絕而不自動收編。成功輸出一行 JSON receipt；用法錯誤回傳 `CLI_RELOCATE_JOURNAL_USAGE`，遷移錯誤保留 `STATE_MIGRATION_*` 代碼並以非零狀態結束。操作前須停止所有 writer；詳見 [state-root.md](packages/local-session/state-root.md)。

**明確保留清理：** `ih-neo relocate journals-retain --source-home DIR --target-home DIR --journal ... [--apply]` 預設唯讀 dry-run；只有明確 `--apply` 才在來源 revoked marker 與目標 active stateId 相符、目標綁定有效且逐檔 SHA-256/大小完全相同時，重新驗證後 ordinary unlink 精確重複的來源 generation 檔。永不刪除 target、revoked marker、目錄或其他 session logs；沒有按年齡自動清理；重複 `--apply` 冪等回報 already-retained。API 為 `planStateJournalRetention`／`applyStateJournalRetention`（需明確 confirm）。

**原生 writer lease 協調：** Neo 日誌本來已用 kernel writer leases 與 handle fsync；離線遷移及 retention apply 會先按排序取得所有來源 journal 的 exclusive `acquireCommitLease`，持有至 target publish／來源 manifest revoke 或全部 unlink 完成後 finally 釋放。合法 writer 持有鎖時 fail-closed `STATE_MIGRATION_SOURCE_BUSY`／`STATE_RETENTION_SOURCE_BUSY`，不發佈/不部分刪除；writer 退出後可重試成功。Retention dry-run plan 仍唯讀且不建立鎖；不保護繞過 lease 的 raw writers，亦不新增目錄 fsync 保證。

**Crash-recoverable 遷移：** 完整驗證暫存後先持久化來源 `.ih-neo-state.migration-intent.json`，再先撤銷來源 manifest、最後才把 staging rename 成 target，任何 crash 點最多只有一個 active manifest。重跑相同 `relocate journals`／API 會自動恢復並輸出 `recovered:true,recovery:'resumed'|'alreadyPublished'`；若 target 未發佈且 staging 缺失/損壞會回滾來源並報 `STATE_MIGRATION_RECOVERED_ROLLBACK`。舊式無 intent 的雙 active 同 stateId 會被 `RECOVERY_DUAL_ACTIVE` 拒絕，需人工處理；目錄 fsync 仍屬 best effort。

## 開發與回報

- [從原始碼建置桌面與 CLI](docs/build.md) · [套件索引](docs/neo-package-roles.md) · [核心設計](docs/core-design.md)
- [回報問題](https://github.com/ivankwanpn/I-harness/issues/new)時，請附「關於 I-Harness」顯示的版本、作業系統、協議和重現步驟。請先移除金鑰、登入資訊與私人專案內容。

[Windows 安裝與解除安裝](apps/desktop/installer/README.md) · [MIT 授權](LICENSE) · [第三方聲明](THIRD_PARTY_NOTICES)
