# 工作台互動與權限

## 入口

新版九個設定頁的操作、工作區範圍和連線管理限制詳見[工作台設定](workbench-settings.md)。

- 右側分頁沿用官方 OpenCode 的檔案及工具區。長期偏好、API 供應商、Coding Plan 訂閱、外掛與 MCP 設定放在齒輪內。語言服務的即時狀態從會話標頭查看。設定頁參考舊 IH 的可搜尋分類、圓角和設定列，工具選單沿用其分組雙欄。
- 工作中只顯示一顆主要輸入按鈕。輸入框空白時顯示停止，輸入內容後顯示送出。進行中按送出的行為可在設定選擇排隊或引導。閒置時照常送出，無法引導時保留原文。旁問是可選的 `/btw`，額外模型請求的用量屬於原會話。[ZCode 輸入狀態](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/ConversationComposer.tsx#L1479-L1488) · [OpenCode 送出控制](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/composer/editor/editor.tsx#L1586-L1637) · [DSH 忙碌時輸入偏好](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-conversation/src/submission-settings.ts)
- 模型清單載入後，若這個會話記住的模型已不在目錄，只清除該筆本機選擇與畫面狀態，不自動換成其他模型；狀態列顯示「選擇模型後即可送出訊息」。仍然有效的選擇不會被改動。輸入框只會把純文字原文、投遞方式及可安全重送的白名單待確認欄位按工作區／會話暫存，重新啟動只還原同一會話；確認、拒絕、放棄或開啟其他工作區／會話即清除，附件與憑證不寫入。
- 模型左邊的圓環顯示最近前景步驟的輸入量。可核對的供應商計數優先於完整估計，無法核對容量時不顯示百分比。懸停或鍵盤聚焦顯示浮層，移開、失焦或 Escape 收合。點按才開啟或選回右側上下文分頁。獨立子工作和快取命中率不進這個百分比。[OpenCode 上下文指示](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/gui-plugins/src/context/indicator.tsx)
- 思考過程只使用供應商明確提供的可顯示文字，與模型續接資料、簽章、隱藏區塊和回答分開。可單獨展開，重讀不派送模型。歷史會話沒有這項紀錄時，畫面不補造思考。待辦以目前工作及完成數為主，清單可展開。[DSH 推理列](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-chat/src/client/chat/ReasoningRow.tsx) · [ZCode 待辦](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/TodoPanel.tsx)

## 使用者提問

問題卡依照 Windows Codex 實際觀察的版面，位於輸入框上方。各選項有編號，亦可自行輸入。選取選項或輸入文字都不會送出。按「傳送」才將答案交給發問的工具。Neo 沒有錄音按鈕。按「略過」會收起卡片，對話保留原問題，沒有代填的答案。「稍後補答」不在本輪範圍。

工作區預設閒置十分鐘自動略過，可選其他間隔或一直等候。真正輸入或選擇才重新計時，載入、切換頁面與查詢不延長時間。逾時結果標記 `dismissed / idle-timeout`，同一回合再要求提問會立即得到未作答的結果。正常停止會關閉正在等候的問題。主機仍運行時會以計時器或系統喚醒事件處理到期；主機被終止後不得偽稱使用者作答。

## 工具權限

權限卡顯示操作、資料範圍、目的地、可能費用，再提供完整請求與決定按鈕。問題答覆、略過、逾時、計畫核准都不能授予工具權限。判斷完整存取與代審時，須以實際執行環境對讀寫、程序與網路的限制為準。舊 IH 僅供介面呈現參照，不作為權限、沙箱或測試模板。[OpenCode 權限卡](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/packages/app/src/session/requests/session-permission-dock.tsx) · [ZCode 權限對話框](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/PermissionDialog.tsx)

## 優先順序

供應商連線、外觀、擴充管理及排程自動化保留。獨立計畫模式已撤下，仍可在普通對話直接討論步驟。自訂快捷鍵延後。Coding Plan 繼續管理訂閱帳號。設定整體改版的順序見[工作台介面盤點](workbench-ui-inventory.md)。現有支援須可由公開整合驗證。Google Gemini 僅使用一般 API 路由。Neo 不接 Google 或 Antigravity 訂閱，不取得或使用其訂閱憑證與額度。其他供應商需有明確需求及適合第三方 agent 的正式授權，才能另行評估。

DSH 的實驗市集接受使用者提供的索引，預設沒有索引來源。Claude mods 與 Codex hooks 各有獨立相容範圍。ZCode 明確列出 Claude 官方市集，也可讀取 Codex 外掛描述。市集可瀏覽、套件已安裝、元件已獲准執行是三種不同狀態。[DSH 索引](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/user/guide/plugin-market.md) · [ZCode 預設來源](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/shared/src/plugin-marketplaces.ts) · [35 項盤點](workbench-ui-inventory.md)


## Windows 驗收

產品提交 `52eba487` 的 Dev 與可攜版實際完成自由回覆、略過、核準下拉、上下文懸停及開頁、模型推理列、設定中的排隊和引導、旁問、語言服務、計畫、排程及一分鐘無人回應。30 個套件均從各自的 npm tarball 在獨立的消費端驗證。完整 Neo 測試共 92 檔、507 例。[收據](evidence/neo-workbench-2026-12-05.json) · [桌面驗收入口](../audit/check-workbench-ui.mjs)

使用本機 Node 24.22.3 執行 `node audit/check-workbench-ui.mjs QA_OUTPUT INSTALLED_GATEWAY [PORTABLE_FOLDER]`。QA_OUTPUT 為既有的驗收目錄。程式在新目錄建立 Git 提案、本機模型及獨立應用設定。可攜版的啟動儀器只寫入 QA 複本。真實長對話不隨倉庫或測試程式分發。

「會話目標」可在同一會話連續工作。自動輸入在時間線標示輪次。工具面板可展開原始完成依據。[啟動與恢復](goal-continuation.md)
