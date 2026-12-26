# 目標列、網頁搜尋與工具開關

I-Harness v0.2.0 · 2026-12-15 · [English summary](#english-summary)

**一項操作應該放在哪裡？** 要在執行中查看或暫停的工作，放在輸入框旁。涉及傳出資料、選擇服務或費用的決定，放在設定裡。只做一次的動作，放在相關對話的工具選單。這也是本次比較四個參考專案時採用的標準。

## 本版操作

### 會話目標

1. 在一般工作區的對話輸入 `/goal` 加上要完成的工作，再送出。也可從「＋ → 目標」或「工具 → 會話目標」在空白草稿加入指令。主代理接到需要持續處理的工作時也能自行建立目標。
2. 長條只顯示狀態、單行目標和可用操作。鉛筆可修改全文，暫停和繼續沿用目前目標，垃圾桶會清除目標並保留對話。
3. 目標受阻時，將游標移到目標文字上查看原因。再次輸入 `/goal` 可查目前狀態、輪數和原因。受阻時仍可按恢復。若已達上限，長條提示原因，不會再啟動回合。
4. 模型回報完成或受阻，由主機核對。完成後長條自動隱藏。

採用輸入框上方的目標列，讓使用者關閉工具側欄後仍能控制工作。[DSH 的目標列](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-goal/src/client/GoalBar.tsx)把狀態、編輯與暫停放在一起，[OpenCode 的目標提示](https://github.com/anomalyco/opencode/blob/a29a8102675217a409d779891014c3cf83bb6016/packages/tui/src/feature-plugins/prompt/goal.tsx)提供輸入區附近的會話狀態，[Codex 終端的狀態計算](https://github.com/openai/codex/blob/1df7f6d42bbd503a21da85e3af91d60e497921d3/codex-rs/tui/src/chatwidget/goal_status.rs)可用來核對計時。IH 的桌面位置依使用者提供的畫面調整，執行仍沿用原會話的授權與用量規則。

### 網頁搜尋

開啟「設定 → 擴充管理 → 網頁搜尋」，確認要設定的工作區。**搜尋網頁、讀取網址預設都關閉，可只開其中一項。** 儲存不會送出查詢。模型下次載入工具後生效。若停用了已連接的服務，請依畫面提示先啟用對應的工作區工具。

| 想做的事 | 選擇 | 傳送內容及費用 |
| --- | --- | --- |
| 依關鍵字找來源 | 搜尋網頁 → 自動選擇或 DeepSeek Search API | 查詢送往 DeepSeek。可設定 1–50 筆，預設 10 筆。 |
| 沿用輔助模型搜尋 | 搜尋網頁 → DeepSeek Messages（舊版） | 使用 deepseek-v4-flash，另計模型用量。每次請求的搜尋上限為 1–10 次，預設 5 次。 |
| 讀取已知的公開網址 | 讀取網址 → 本機直接讀取 | 本機匿名連線至目標網站，無須 API 金鑰。限公開 HTTPS、同源轉址最多三次、15 秒及 2 MiB。 |
| 請服務代讀網頁 | 讀取網址 → DeepSeek Fetch API | 完整網址及查詢參數會交給 DeepSeek，可能計費。避免提交含私人資料的連結。 |

搜尋和代讀可以各選計費連線。在「供應商與模型」設定 DeepSeek 官方 API 後，可指定連線。自動選擇會依序檢查該次會話使用的合資格官方連線、可用的 `DEEPSEEK_API_KEY`、唯一可用的官方連線。多條連線仍無法判斷時，請手動指定。ChatGPT 訂閱不提供這兩項服務的金鑰。核准前可查看查詢或網址與計費來源。若核准後原設定或連線失效，尚未送出的舊請求會停止。

[DSH 的設定頁](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-settings-web-search/src/client/WebSearchCard.tsx#L73-L130)將兩項工作和相關欄位分開。IH 沿用此操作方式，改編 [Search](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/web/web-deepseek-api/src/search.ts)、[Fetch](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/web/web-deepseek-api/src/fetch.ts)、[舊版搜尋](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/web/web-search-deepseek/src/provider.ts)及[本機讀頁規則](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/web/web-fetch-http/src/policy.ts)，保留 MIT 授權及出處。API 行為可對照 [DeepSeek 搜尋文件](https://api-docs.deepseek.com/guides/search/)。桌面模型工具不再讀取 `IH_NEO_SEARCH_ENDPOINT`。獨立命令列的舊搜尋介面僅供相容使用。

### PTC 程式化工具

在「設定 → 擴充管理 → 已安裝 → 目前會話」開啟 PTC。新對話預設關閉，開關會隨對話保留。若回合正在執行，請等它結束再切換。

當程式等待本機命令結束時，即使退出碼非零，模型還是能檢查 `exitCode`、`stdout`、`stderr` 和 `truncated`。啟動失敗、拒絕核准及結果不明仍按錯誤處理。已結束的程式和命令會收進「工作過程」，展開後可查看每一步的狀態。尚未確認結果的操作仍會保留在外面。

開啟後，模型可在一段程式裡找檔、讀取、編輯、執行測試及整理結果。Team 開啟時也能使用角色分工和共享任務工具。可用項目取決於對話原有的權限。每項操作仍按原來的核准方式處理。「寫入或執行前詢問」會顯示個別寫入和命令的請求，更新待辦與共享任務無須逐筆確認。

同一回合中，模型可以沿用先前算出的值，只送回需要的結果。開啟「工作過程」再展開程式，可以核對呼叫、檔案及執行狀態。程式中途出錯時，已完成的編輯仍然有效。具備完整紀錄的檔案可從回合檢閱逐檔復原。請勿把程式變數當成長期筆記，下一則訊息不會繼承這些變數。

### Code Mode

「設定 → 擴充管理 → 已安裝 → 工作區工具」可切換 Code Mode。這個開關只控制預先定義的批次讀取功能，和 PTC 可分別設定。預設開啟。模型可在授權範圍內將找檔、搜尋和讀取排成多步批次。停用後，單次讀檔及搜尋仍可使用。切換不會改動過往工具紀錄。

## 其他功能研究

以下只記錄可觀察的操作與設計建議，本次沒有新增這些開關。連結固定在核對過的原始碼版本。

| 項目 | 參考專案的做法 | 給 IH 的建議與理由 |
| --- | --- | --- |
| 子代理模型 | [DSH](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-settings-subagent/src/client/SubagentModelSelectionFields.tsx#L56-L97)提供繼承和候選模型選項。 | 保留一般設定裡逐角色的選擇，顯示繼承來源。模型與強度由使用者決定。 |
| 代理預設 | [DSH](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-agent-preset/src/client/seat-store.ts#L224-L244)只在空白狀態套入預設。 | 若加入匯入功能，先預覽會改動的角色及工具，避免覆蓋自訂分工。 |
| 重複工具提醒 | [DSH](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/guard/repeat-tool-reminder/src/index.ts#L57-L63)按重複次數分級處理。 | 在當下說明重複了什麼、怎樣恢復。保留既有提醒，避免以總開關關掉防護。 |
| 壓縮對話 | [OpenCode](https://github.com/anomalyco/opencode/blob/a29a8102675217a409d779891014c3cf83bb6016/packages/app/src/session/commands/use-session-commands.tsx#L568-L576)將壓縮放在會話命令。 | 放在對話選單，操作前交代保留的內容以及如何回看原文。一次性動作無須常駐開關。 |
| MCP 服務 | [OpenCode](https://github.com/anomalyco/opencode/blob/a29a8102675217a409d779891014c3cf83bb6016/packages/app/src/providers/connect/mcp-dialog.tsx#L284-L296)可分別控制服務。 | 優先顯示每個服務的狀態。若拆分工具群組，應能單獨關閉某項而不影響其他連線。 |
| 記憶 | [ZCode](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/settings/MemorySettingsSection.tsx#L347-L377)把控制與已存內容放在同一區。 | 讓使用者能檢視內容，分開處理模型是否可讀與刪除資料，避免誤清除。 |
| 診斷 | [Codex](https://github.com/openai/codex/blob/1df7f6d42bbd503a21da85e3af91d60e497921d3/codex-rs/tui/src/app/feedback_upload.rs#L76-L88)區分儲存壓縮檔與上傳。 | 優先提供本機匯出與內容預覽，交由使用者決定是否分享。 |

## 套件與驗證

三個套件均可獨立安裝及匯入。桌面程式處理畫面，本機會話層負責儲存、核准和計費連線。

- `@ih-neo/session-goal` 管理目標命令、版本、預算和重播。舊事件維持第 1 版，移除目標使用第 2 版事件。
- `@ih-neo/web-search` 處理 DeepSeek 查詢及代讀。呼叫端提供所選連線，套件無須讀取桌面設定。
- `@ih-neo/web-documents` 處理公開網頁的本機讀取與內容解析。結果一律視為外部資料。

驗證包含專案外安裝、模擬服務回應、核准後變更設定、桌面目標操作、切換工作區和設定儲存。模擬回應未驗證真實帳戶的服務資格或計費。

## English summary

Open **Tools → Session goal** or use `/goal`. Enter the objective and choose **Create and start**. The strip shows the current goal and lets you edit, pause, resume or clear it. Hover over a blocked goal for the reason. The agent reports completion and the host checks the evidence. The strip disappears once the goal is complete.

In **Settings → Extensions → Web search**, configure search and URL reading separately for each workspace. Both start disabled. Direct local reading needs no API key. DeepSeek services require an eligible API connection and may incur charges. Check the query, URL and billing source before approval. Code Mode controls batched reads under installed workspace tools. PTC is a separate per-conversation switch on the Installed page. It lets the model combine the tools available to this conversation in a program. Edits, commands and Team actions keep their individual permission checks.

The comparison above covers role selection, presets, repeated tool calls, context compression, MCP, memory and diagnostics. These are research findings only. The three packages remain independently installable.
