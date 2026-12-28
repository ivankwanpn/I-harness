# 從回答開啟文件與網頁

這一輪從 `codex/neo-ux` 的 `4c0cf9407` 接續[工作台導覽與草稿](workbench-ux.md)。重點是把收到成果、查閱、核對、追問放在同一個工作台。一般右鍵、檔案樹與分頁共用選單。文字輸入和網頁內的原生編輯各由所在視窗處理。

## 先試三件事

1. 在工作區把一份帶內嵌樣式和章節目錄的 HTML 報告交給 Neo。點已完成回答中的檔案連結，右欄直接顯示文件。點目錄前往某一節，選取幾個字，按右鍵「引用至草稿」。草稿可先檢查和修改，最後才送出。
2. 按 Ctrl+P，貼上本工作區的完整檔案路徑，或輸入 `src/main.ts:42:5`。行、欄都從 1 開始。一般開啟 Markdown 會顯示閱讀版，帶行號或搜尋命中會顯示原始碼。實體工作區也可按 Ctrl+O 從系統對話框選取檔案。
3. 點主對話回答中的 HTTP 或 HTTPS 連結，切至右側瀏覽器。Ctrl+L 到網址列，Ctrl+F 搜尋頁面，F3／Shift+F3 前後尋找。按「回到對話」可接著輸入。窄視窗中，若工具面板覆蓋對話，會先收合面板。側邊對話保留複製連結，避免把網址送到另一則對話的網頁程序。

## 沿用的界線

- 檔案由目前會話的工作區或 Git 提案讀取。完整路徑只能轉成本工作區的相對位置。檢視提案時不會把同名的磁碟檔案當成提案內容。文件內的相對連結從所在目錄解讀，跳到其他檔案時讀目前可用的版本。
- 檔案樹點一次是暫時預覽。雙擊、Enter 或「固定開啟」會保留分頁。「關閉其他檔案分頁」和「關閉右側檔案分頁」只作用於檔案。Ctrl+Shift+T 可逐一取回最近關閉的項目。
- 上方的「展開閱讀區」可暫時放大檔案或網頁，再按「回到並排檢視」。只在本視窗的開啟分頁記住閱讀位置、PDF 頁碼、圖片縮放與未送出的網址。關閉程式不保留這些暫存值。
- 從文件選取的文字只記錄檔名、顯示方式與版本。由原始碼選取時，能核對位置才會提供行號。右鍵加入草稿和讀取文件不會替你呼叫模型。檔案引用本身沿用現有會話的引用與投遞規則。
- 「在檔案總管中顯示」與「用預設程式開啟」只用於可核實的實體工作區項目。預設程式限常用文件類型，實際會啟動系統關聯的應用程式。網頁外開只允許明確選取的 HTTP(S) 目的地。檢視靜態 HTML 與交由系統瀏覽器執行的效果可以不同。

## 對照與取捨

參考版本固定為 ZCode 4.0.0、DeepSeek Harness（DSH）0.3.0-rc.4、OpenCode 2.6.6。以下連結指向當時檢閱的程式碼或驗收案例，沒有把其他產品的結果算入 Neo 的測試。

| 使用情境 | 第一輪的缺口 | 參考的實際做法 | 這版的選擇 |
| --- | --- | --- | --- |
| 直接點開模型交付的報告 | 僅支援相對檔名和行號，Windows 磁碟路徑會被 Markdown 過濾 | [ZCode 的路徑和行號](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/lib/markdownFileLink.ts)、[反斜線處理](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/lib/windowsFileLinkEscapeRemarkPlugin.ts)、[OpenCode 的路徑解析](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/files/src/links/parse.rs) | 已提交的回答接受可核實的相對、絕對、file URL 及檔名提示。保留原始回答，點擊才開啟。 |
| 閱讀帶目錄的 HTML | 只看得到分頁原始碼 | [ZCode 的本機 HTML](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/desktop/test/e2e/browser/files/browser-local-html-preview.test.ts)、[DSH 的 HTML 模式](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-sidebar-documentpreview/tests/html-body.client.spec.tsx)、[OpenCode 靜態閱讀](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/files/src/html.rs) | 隔離文件保留排版、圖表、頁內目錄、常見格式和本機樣式，禁用腳本和表單提交。 |
| 看 README 內另一份文件 | 無閱讀版，文件目錄與專案根目錄的連結意義不同 | [DSH Markdown](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-sidebar-documentpreview/src/client/markdown/MarkdownBody.tsx)、[ZCode 檢視模式](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/previewPaneContent.tsx)、[OpenCode 文件連結](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/files/src/links.rs) | 預設閱讀，支援相對跳轉、段落、表格和選取節錄。點回原分頁會回到剛才的閱讀位置。 |
| 查看圖片及文件配圖 | 文字檔閱讀器無法解碼圖片 | [DSH 圖片路徑](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-sidebar-documentpreview/src/client/markdown/path-images.ts)、[ZCode 圖片操作](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/desktop/test/e2e/conversation-session/presentation/conversation-session-preview-image-actions.test.ts)、[OpenCode 圖片](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/files/src/image.rs) | 實體與提案檔案都核對類型、版本與大小。圖片可調比例、1:1 或適合視窗。SVG 以圖片形式顯示，可切回原文。 |
| 查閱多頁 PDF | 只能把檔案交給其他程式 | [DSH PDF 測試](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-sidebar-documentpreview/tests/pdf-body.client.spec.tsx)、[DSH 本機字型與解碼](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-sidebar-documentpreview/src/client/pdf/assets.ts)、[OpenCode PDF](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/files/src/pdf.rs) | 使用本機 PDF.js 閱讀器。可翻頁、輸入頁碼、按欄寬縮放、由 #page=2 直接跳頁。 |
| 看 CSV 或 TSV | 欄位、引號和換行難以對照 | [OpenCode 表格解析](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/files/src/delimited.rs)、[表格檢視](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/files/src/table_view.rs) | 將第一列作為標題，保留原始欄值與前導零。公式一律當文字，不更改來源。 |
| 檔案剛被移動或取代 | 讀取失敗會把使用者正在看的內容清空 | [ZCode 文件狀態](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/PreviewPane.tsx)、[DSH 定位與刷新](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-sidebar-documentpreview/tests/text-preview.client.spec.tsx) | 一般工作區預覽遇到原路徑暫時找不到時，保留同一頁最近讀到的內容並標示，可重新載入。權限或資料來源改變時不沿用舊內容。 |
| 從檔案樹加入草稿 | 需要拖曳或重新輸入檔名 | [ZCode 檔案列](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/workspace-file-tree/WorkspaceFileTreeRowView.tsx)、[DSH 引用選單](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-reference/tests/context-menu.client.spec.ts)、[OpenCode 檔案檢視](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/files/src/view.rs) | 檔案、目錄和內容搜尋結果可直接右鍵。可複製相對路徑、加入草稿，依可用來源提供實體路徑和外開。 |
| 在提問或回答上按右鍵 | 複製整則、節錄、分支和側聊各有不同入口 | [DSH 反白位置](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-chat/tests/text-interaction.client.spec.tsx)、[OpenCode 聊天選單](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/apps/desktop/src/shell/menus/popup/context.rs)、[ZCode 連結操作](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/components/ai-elements/message.tsx) | 區分正文、連結及實際選取範圍。一般正文可複製原文，已核實的提問可從此分支。只在具備相應能力時提供追問與引用。 |
| 對話、分頁和輸入編輯 | 對話有選單，但缺少名稱及 ID 複製，文字框和工具分頁沒有同等入口 | [DSH 工作區選單](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-workspace/src/client/session-actions/context-menus.tsx)、[ZCode 分頁](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/app-shell/SidePaneTabTrigger.tsx)、[ZCode 原生編輯](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/desktop/src/main/desktopWindowChrome.ts)、[OpenCode 工作階段選單](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/session-menu/src/lib.rs) | 對話可複製標題及 ID。分頁上操作原指向的頁籤，文字輸入沿用 Electron 編輯動作。選單支援鍵盤巡覽與 Esc 回焦。 |
| 想暫時看大圖 | 只能拖動分隔線，拖回後要再調寬度 | [ZCode 放大側欄](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/side-pane-full-view/useSidePaneFullView.ts)、[DSH 側欄展開](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-sidebar/tests/sidebar-root.client.spec.tsx) | 在開啟的文件與網頁工具列切換閱讀寬度，保留原本的並排尺寸與主草稿。 |
| 網址導覽與查找 | 點回答裡的網址會觸發被主程式拒絕的新視窗，瀏覽器沒有頁內搜尋 | [DSH 網頁分頁](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-sidebar-browser/tests/browser-body.client.spec.tsx)、[ZCode 連結目的地](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/embeddedBrowserHelpers.ts)、[OpenCode 網頁選單](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/browser/src/context_menu.rs)、[OpenCode 頁內搜尋](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/plugins/browser/find.js) | 主對話明確點擊後才開啟網頁。瀏覽器有獨立歷史、搜尋、右鍵與回到對話入口。輸入工作區檔案路徑會轉往文件預覽。 |

## 可預覽的範圍

| 類別 | 目前範圍 |
| --- | --- |
| HTML、Markdown、SVG | 完整 UTF-8 文件最多 1 MiB 自動切到閱讀版。更大的文字檔可分頁查看原文。HTML 為靜態閱讀，不支援依賴腳本運行的網站。 |
| 本機報告的資源 | 依目前文件相對位置載入 PNG、JPEG、GIF、WebP 和 HTML 的本機 CSS。每份文件最多 12 個不同圖片路徑，顯示總量至多 16 MiB 和 3,200 萬像素。最多 6 份 CSS，每份 128 KiB。不自動連線載入外部資源。 |
| CSV、TSV | 完整 UTF-8，至多 1 MiB、1,000 列、128 欄及 10,000 格。過大、過長或格式錯誤時提供原始碼入口。 |
| PNG、JPEG、GIF、WebP | 單檔至多 10 MiB，需通過現有解碼器與尺寸檢查。 |
| PDF | 單檔至多 20 MiB。可選取有文字層的內容、用 Ctrl+F 搜尋本頁、從原頁節錄到草稿。掃描頁可檢視和縮放，未加入 OCR。密碼保護的文件顯示提示。 |
| 其他文字檔 | 保留原先有版本核對的分頁讀取。Ctrl+F 只找目前已載入的內容。 |

手動瀏覽器沿用原本的網頁程序隔離。開啟分頁不等於允許模型操作網頁。檔案閱讀與瀏覽器功能也不會為模型增加讀寫權限。相關依據見 [Electron 的 shell 介面](https://www.electronjs.org/docs/latest/api/shell)、[網頁內容查找](https://www.electronjs.org/docs/latest/api/web-contents)、[MDN 文件框架](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe)及 [Mozilla PDF.js](https://mozilla.github.io/pdf.js/examples/)。

## 重現驗收

[桌面驗收工具](../audit/check-workbench-ui.mjs)使用獨立工作區與迴送模型，不需要實際模型金鑰。傳入已解壓的本機版本即可與開發版比較。

```powershell
node audit/check-workbench-ui.mjs "$QaDirectory" "$Runtime" "$PortableFolder" --only=ux-documents,ux-menus,ux-browser
```

- [文件](../audit/workbench-ui/ux-documents-native.cjs)　點回答中的 Windows 檔案連結，打開 HTML 目錄、側欄放大、引用、圖片、Markdown、PDF、表格、SVG 與原始碼。暫時移走測試報告後復原，再以獨立桌面程序重開。
- [右鍵](../audit/workbench-ui/ux-menus-native.cjs)　驗證訊息、對話、檔案、分頁與原生文字編輯選單。複製和外開由測試程序攔截，驗證收到的參數，避免使用實際剪貼簿或開啟其他應用程式。
- [瀏覽器](../audit/workbench-ui/ux-browser-native.cjs)　用兩個本機網頁檢查歷史、分頁切換、搜尋、快捷鍵、遮擋和未送網址。不向外部網站傳送測試資料。
