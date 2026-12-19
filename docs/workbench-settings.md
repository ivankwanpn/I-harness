# 工作台設定

從左下角的齒輪開啟設定。無論是否已開啟資料夾，十個頁面都可以瀏覽。寬視窗使用左側清單，窄視窗從頁首選擇。語言、外觀、連線和模型可以先設定。工作區專屬項目顯示資料夾名稱，展開後可切換資料夾，不會因此切換正在交談的會話。

在「搜尋設定」輸入「子代理」、「思考強度」、「快取」、「佇列」、「網頁搜尋」、「PTC」、「Code Mode」、「MCP」或「LSP」再按 Enter，可前往對應的設定。中文輸入法選字時的 Enter 不會切換頁面。擴充管理的子頁可以用左右方向鍵切換，Home 和 End 移至首尾。

## 各頁影響的範圍

| 頁面 | 可以調整或核對的項目 | 生效範圍 |
| --- | --- | --- |
| 一般 | 送出偏好、會話順序 | 這台裝置的所有對話。 |
| 代理偏好 | 問題等候、背景模型、[子代理偏好](agent-teams.md)、代審模型 | 目前選擇的工作區。代審模型獨立儲存。無人回答的問題卡可自動略過，核准卡不會自動同意。 |
| 外觀與主題 | 繁體中文、简体中文、English、跟隨系統、淺色、深色、對話字級與間距 | 即時預覽，儲存在這台裝置的桌面設定檔。切換語言保留原始訊息和模型名稱。 |
| 專案與工作區 | 搜尋、排序、建立、編輯及釘選專案，封存和還原對話 | 與主導覽的「專案」共用清單與操作。[多資料夾的範圍](projects-and-approvals.md) |
| 供應商與模型 | 建立 API 連線、管理金鑰、取得清單和編輯模型 | 同名模型可分屬不同連線。修改只套用到選定連線。 |
| Coding Plan 訂閱 | 管理 ChatGPT 授權、查看服務回報的額度與重設時間 | 每個訂閱提供商同時連接一個帳號。更新清單後，可按模型選擇服務回報的上下文上限或恢復預設。加入模型選單由使用者決定。未知用量與 0% 分開顯示。Gemini 只使用 API。 |
| 用量統計 | 依日期、會話、供應商與模型查看 Token、快取、估算費用和原收據 | 僅核對目前實體工作區的已記錄用量。[欄位與計算](usage-overview.md) |
| 擴充管理 | 管理工具、已匯入技能、市集、[網頁搜尋與讀取網址](goal-web-and-tool-settings.md#網頁搜尋)、MCP 及語言服務 | 設定服務不會啟動它。遠端 MCP 瀏覽器登入可勾選只在這次連線按需續期。未勾選或無法續期時需重新登入。市集須主動更新目錄。匯入技能說明不執行外掛程式或掛鉤。 |
| 排程與自動化 | 新增提醒或唯讀模型任務，查看到期、交付、暫停和重試狀態 | 建立時固定目標會話。提醒不呼叫模型。唯讀任務仍可能計費。工作台重新開啟後，只補最近一次到期的循環工作。 |
| 關於 I-Harness | 核對執行方式、程式版本與會話診斷 | 只有使用者選擇複製或儲存後，報告才會離開預覽。[診斷內容](session-diagnostics.md) |

## 會話權限與沙箱

從對話輸入框旁的盾牌切換核准模式。選單末端的「會話權限」會列出檔案來源、提案編輯範圍、沙箱、測試環境及可撤回的授權。Git 提案對話可從這裡直接前往「設定測試環境」。一般對話可先查看隔離能力適用的範圍。[完整存取權與回合中途切換](sandbox-and-approval.md#完整存取權與執行中切換)

## 管理連線

新增 API 連線時填入連線 ID、名稱、協議、端點與模型 ID。建立後再輸入金鑰。一般端點須使用 HTTPS，本機開發可使用 loopback HTTP。請勿在網址放入憑證。已儲存的金鑰不會回填到輸入框。

展開 API 連線，按模型旁的「編輯」，可修改模型 ID、顯示名稱、上下文視窗和每次輸出上限。進階設定另外提供輸入與輸出上限、協議和輸入類型。儲存前會檢查 ID 衝突和設定版本。改名會同步同一連線的預設模型，已指定舊 ID 的角色和對話需要重新選取。訂閱模型仍由 Coding Plan 管理。

連線 ID 中的大小寫、點號、底線或連字號差異，可能在檔案服務轉換後指向相同的金鑰名稱。Neo 會在建立或更新金鑰之前核對歸屬。衝突的舊設定仍可列出，原檔不自動改名或刪除。環境管理的金鑰不允許從這裡覆寫。

舊 TUI 的連線若只存在於相容設定中，會列出可使用的模型，並隱藏不適用的「重新命名」。舊連線 ID 若不符合目前的命名規則，這一頁只供檢視。無法更換金鑰與無法改名分開判定。

兩個 Neo 視窗同時管理連線時，會先在同一設定目錄取得異動鎖，再核對最新目錄。金鑰檔以原子替換方式更新，版本識別會使用檔案身分和時間，無須讀回或雜湊金鑰內容。整份憑證檔改變時，已打開的編輯頁可能需要重新整理。若訊息提示金鑰檔可能已變更，請先重新讀取並核對狀態。連線設定與金鑰分屬兩份檔案，無法保證兩者同時提交。

異動鎖只協調使用相同設定目錄並遵循這份約定的 Neo 寫入者。直接編輯檔案的外部工具不受此鎖約束。這個版本沒有開放刪除個別模型，避免移除仍被預設路由或代審設定引用的項目。

## 排程清單讀取失敗時

初次失敗會顯示原因和「重新讀取排程」。更新失敗時仍可檢視上一次的清單，暫時不能修改這些項目。重新讀取會保留新增表單的草稿，不會送出任務。讀取工作模型失敗時，可單獨重讀模型。重新選定可用連線後才可建立唯讀模型工作。排程的刪除確認綁定原版本，版本變更或清單更新失敗後需重新確認。

## 設計取捨與實作位置

載入失敗後保留已取得的清單和獨立重試入口，參考 [DSH 的排程清單](https://github.com/deepseek-ai/deepseek-harness/blob/741a7ae1a55f760398cf93ae3fd9dbd97cb07e90/packages/client/ui-schedule/src/client/CatalogFeedback.tsx#L22-L48)。設定列參考 [DSH 的 PreferenceRow](https://github.com/deepseek-ai/deepseek-harness/blob/741a7ae1a55f760398cf93ae3fd9dbd97cb07e90/packages/client/ui-chat/src/client/settings/PreferenceRow.tsx) 和 [OpenCode 的一般設定](https://github.com/anomalyco/opencode/blob/7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385/packages/app/src/settings/general/general.tsx)，配色沿用 [OpenCode 的三種選項](https://github.com/anomalyco/opencode/blob/7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385/packages/app/src/settings/appearance/appearance.tsx)。連線詳情參考 [ZCode 的供應商編輯區](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/packages/ui/src/settings/model-provider-section/Detail.tsx) 以及舊 IH 的 [供應商卡片](../baseline/packages/desktop/src/renderer/settings/ProviderCard.tsx) 和 [訂閱管理](../baseline/packages/desktop/src/renderer/settings/CodingPlans.tsx)。

分類與搜尋由[設定入口](../apps/desktop/src/WorkbenchSettings.jsx)處理。[偏好區](../apps/desktop/src/PreferenceSections.jsx)不接觸金鑰。連線的讀寫核對由[本機會話套件](../packages/local-session/src/provider-settings.mjs)負責，主機使用 Neo 自有的 [`@ih-neo/fs-lock`](../packages/fs-lock/README.md) 公開介面；舊協議套件在 P5 前仍可能透過舊 gateway 使用 transitive 的 legacy fs-lock，新呼叫者不直接依賴它。

操作驗收包括[偏好及會話範圍](../apps/desktop/test/settings-preferences-controls.test.jsx)、[連線與訂閱](../apps/desktop/test/settings-connections-controls.test.jsx)、[跨工作區的金鑰歸屬](../packages/local-session/test/provider-key-scope.test.mjs)和[原生工作台](../audit/workbench-ui/settings-native.cjs)。

[工作台、獨立套件和同源可攜版驗收](evidence/usage-workbench-2026-12-13.json) · [本機預覽與驗收](portable.md#2026-12-14-本機預覽)

## 會話與工作區工具

「擴充管理 → 已安裝」裡的 **PTC** 只影響當前對話。它能用一段 JavaScript 串連已開放的工具。預設可找檔、讀檔和搜尋。主機另行開放的寫入工具仍須個別核准。**Code Mode** 屬於工作區，把相依的搜尋和讀檔步驟寫成有序計畫。兩個功能可分別設定。

**Team 團隊協作** 設在對話輸入框的模型選單，開啟時已包含即時隊友和共享任務。點會話標題旁的雙人圖示只會顯示或隱藏進度。
