# I-Harness

[English](README.en.md) · [下載 Windows x64 安裝程式](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.0/I-Harness-Setup-0.2.0.exe) · [v0.2.0 更新紀錄](docs/releases/v0.2.0.md) · [使用手冊](docs/desktop.md)

I-Harness 是開源的 AI 程式開發工作台。你可以先讓模型讀懂專案，再在獨立的 Git 提案裡改碼、執行測試。代理修改檔案後，會在該輪回答下方列出變更。檢閱差異後，由你選擇哪些變更要套用到工作區。

![I-Harness 工作台。左側是專案與會話，中間是本輪修改，右側可以逐檔檢閱 Git 差異。](docs/images/workbench.png)

## 開始使用

### 下載 v0.2.0 · Windows x64

| 版本 | 使用方式 |
| --- | --- |
| **[安裝程式](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.0/I-Harness-Setup-0.2.0.exe)** | 第一個畫面可選 **繁體中文、简体中文或 English**。安裝後從開始功能表開啟 I-Harness。 |
| [免安裝 ZIP](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.0/I-Harness-0.2.0-windows-x64-portable.zip) | 完整解壓到新資料夾，執行 `I-Harness.exe`。請將 `resources` 留在執行檔旁。 |

[SHA-256 校驗碼](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.0/SHA256SUMS.txt) · [發佈清單](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.0/release-manifest.json) · [所有版本](https://github.com/ivankwanpn/I-harness/releases)

兩種版本都已附 Node.js 和所需執行環境。工作台首次啟動會沿用安裝時的語言。你可以在「設定 → 外觀與主題」更改，手動選擇會優先保留。免安裝版初次使用預設繁體中文。

**已安裝 0.2.0？** 這次更新沿用原版本號和檔名。請重新下載並核對校驗碼。安裝版請先關閉 I-Harness，再執行新安裝程式。免安裝版請解壓到新資料夾。[更新內容與安裝說明](docs/releases/v0.2.0.md)

### 第一次開啟專案

1. **開啟專案。** 啟動後直接進入工作台。從左側「專案 → 建立」命名並加入來源資料夾，或按「開啟工作區」加入一個資料夾。無須先選資料夾即可開啟全部設定。
2. **連接模型。** 使用 API 時，在「設定 → 供應商與模型」新增連線，手動填入模型 ID，或按「取得模型清單」再「加入所選模型」。按模型旁的「編輯」可修改 ID、名稱、上下文視窗和輸出上限。使用訂閱時，在「設定 → Coding Plan 訂閱」選「使用 ChatGPT 繼續」，完成授權後選「把可用模型加入選單」。回到輸入框選擇模型。
3. **選擇工作方式。** 從左側新增對話。想先理解程式就選「唯讀對話」。需要修改時，選「建立 Git 提案對話」。提案需要安裝 Git，並從目前的 `HEAD` 建立，因此不包含尚未提交的修改。
4. **檢閱結果。** 點回覆下方的「查看變更」或開啟右側「檢閱」，逐檔查看差異。提案可單獨復原。若要改動工作區，先預覽選取的檔案，再確認套用。

每個專案可以有多個來源。新對話從主要資料夾開始，其他來源按會話權限開放。每個 Git 儲存庫有自己的提案，請在「檢閱」選擇要套用的來源。切換專案不會重新載入工作台。從「設定 → 專案與工作區」也能管理同一份清單。[多來源與封存操作](docs/projects-and-approvals.md)

> **從 0.1.x 升級**　新版獨立安裝。請勿用 ZIP 覆蓋舊目錄。新版不會移除舊程式或匯入舊 IH 會話。要查看舊會話，可繼續使用 [v0.1.18](https://github.com/ivankwanpn/I-harness/releases/tag/v0.1.18)。本版未進行 Windows 程式碼簽署。

### 試著給代理一項具體任務

> 找出快取統計在哪裡計算。先用測試證明「命中數為 0」和「沒有回報命中數」目前怎樣處理，再做最小修改。告訴我測的是哪一筆提交，哪些結果仍未驗證。

工作台會列出讀過的檔案、工具操作和每輪修改。測試在背景執行時，你仍可繼續提問。Windows 的隔離專案驗證需要 WSL2 和 Linux 版 Node.js，設定方法見[執行專案測試](docs/project-tests.md)。

## 工作台

- **長對話。** 隨時停止、引導當前回合，或將下一個問題排隊。從指定訊息[建立會話分支](docs/session-fork.md)，可保留原討論並試另一條路。用 [Goal](docs/goal-continuation.md) 追蹤跨回合目標、預算和進度。
- **右側分頁。** 一邊對話，一邊查看檔案、Git 差異、待辦、來源與背景工作。將滑鼠移到模型左側的圓環可查看上下文，點擊可開啟詳細分頁。
- **角色分工。** 在「設定 → 一般」分別指定架構分析、編輯建議、測試檢視、獨立複核及問題診斷的模型和思考強度。需要唯讀分工時，可先選「寫入或執行前詢問」再開新回合。同一次分工請求中的任務會整批核准，請先核對每個收件模型及可能的用量。[角色與交接](docs/agent-teams.md)
- **工具與擴充。** 在輸入框輸入 `/` 查找命令，用 `@` 引用檔案。「設定 → 擴充管理」可管理技能、外掛、MCP 及語言服務。工作台支援繁體中文、簡體中文、英文及深淺色主題。

## 模型與用量

支援 OpenAI Responses、OpenAI 相容的 Chat Completions、Anthropic Messages、Google Gemini API 和 AWS Bedrock Converse。模型、額度和可用能力由你連接的服務決定。ChatGPT／Codex 訂閱使用單一登入帳號。Gemini 使用一般 API。

「設定 → 用量統計」可以按供應商、模型、會話及日期查看輸入、快取命中、未命中與輸出 token。沒有回報快取資料的請求會單獨標示。點進明細可以核對每次嘗試和重試，另可依設定的 API 價目試算費用。[用量計算方式](docs/usage-overview.md)

<details>
<summary>查看用量統計畫面</summary>

![用量統計示例，分列快取命中、未命中、未回報和每日輸出。](docs/images/usage.png)

</details>

## 權限與資料

輸入框的盾牌可在回合中切換核准模式。尚未派送的操作會按新選擇重新判定，排隊訊息及 Goal 下一輪會在開始前再核對。撤回授權後，已啟動的程序可能繼續執行。 從同一選單的「會話權限」可查看沙箱與提案範圍，也能撤回記住的核准。「代我核准」使用「設定 → 一般」裡獨立指定的代審模型。

**完整存取權會讓本機指令以目前的系統帳號執行，可直接改動工作區內外的檔案及使用網路。** 須在桌面確認框中明確同意，授權只對當前視窗的這個會話有效。復原 Git 提案無法撤銷指令造成的直接變更。[各核准模式與執行範圍](docs/sandbox-and-approval.md)

會話和桌面偏好預設保存在 `~/.ih-neo`。供應商連線預設使用 `~/.i-harness`，同一部電腦的既有連線可能會沿用。要分開使用，可在啟動前設定 `IH_CONFIG_DIR`。送往遠端模型的內容可能包括提示詞、適用的 [AGENTS.md](docs/project-instructions.md)、附件和工具讀到的程式碼。

## 開發與回報

- [從原始碼建置桌面與 CLI](docs/build.md) · [套件索引](docs/neo-package-roles.md) · [核心設計](docs/core-design.md)
- [回報問題](https://github.com/ivankwanpn/I-harness/issues/new)時，請附「關於 I-Harness」顯示的版本、作業系統、協議和重現步驟。請先移除金鑰、登入資訊與私人專案內容。

[Windows 安裝與解除安裝](apps/desktop/installer/README.md) · [MIT 授權](LICENSE) · [第三方聲明](THIRD_PARTY_NOTICES)
