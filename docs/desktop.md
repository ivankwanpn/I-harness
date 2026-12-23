# Neo Desktop 工作台

在 Windows 按右上角的「×」會把視窗隱藏到工作列的系統匣。進行中的工作會繼續使用原來的主機，待核准的操作仍要由你決定。點圖示或再次啟動同一設定檔的程式即可喚回。Windows 可能把圖示放在右下角的隱藏圖示清單。要完全退出，請在圖示按右鍵選「結束程式」。在「設定 → 一般 → 視窗」可關閉背景執行。若系統匣無法建立，關閉視窗會結束程式。

從工作列或捷徑再次啟動時，Neo 會顯示原本的視窗。若使用 `--workspace`，同一個視窗會改到指定資料夾，也可用 `--session` 選取已存在的對話。指定位置不可用時會保留原本的對話。其他啟動選項不會改寫執行中視窗的模型及權限，如需套用請先從系統匣結束程式。

[2026-12-19 桌面驗收紀錄](desktop-acceptance-2026-12-19.md)涵蓋 Team 與待辦的核準行為、真實訂閱、系統代理及免安裝版驗證。

[對話與工作目錄](workspace-and-proposals.md)說明普通資料夾、Git 工作樹、分岔對話和單檔復原。

[網頁搜尋、讀取網址、PTC 與 Code Mode 的設定與使用](goal-web-and-tool-settings.md)

## 從桌面開始

啟動 I-Harness 直接進入工作台。尚未選擇工作區時，從側欄按「開啟工作區」選取本機資料夾。也可以從「專案 → 建立」一次加入多個來源並選定主要資料夾。選擇資料夾前就能從左下角開啟全部九頁設定，登入 Coding Plan 訂閱、設定 API 連線或切換語言。

有工作區後，按一下側欄的「新對話」、主導覽的「新增會話」或專案旁的「新增對話」，都會直接開啟普通對話。可以在同一段對話裡先提問，再請代理修改檔案。

## 普通對話如何讀寫檔案

代理讀取磁碟上的工作區檔案，包含已儲存但尚未提交的修改。新對話從主要資料夾開始。主要資料夾與這段對話已綁定且仍有效的其他來源資料夾，都能讀取、搜尋、建立及編輯文字檔，適用相同的核准規則。後來加入專案的資料夾不會自動開放給舊對話。[多來源對話](projects-and-approvals.md#多來源對話)

新對話預設「寫入或執行前詢問」。一般讀取可直接進行。寫入前先核對核准卡上的來源資料夾、相對路徑與修改內容，再選「允許一次」或「拒絕」。可從輸入框的盾牌切換模式，或在「會話權限」查看讀取來源與寫入範圍。

- **建立檔案**　使用相對於工作區的路徑；缺少的父目錄會在工作區內自動建立，既有目錄直接沿用。若路徑已有檔案或目錄，工具會保留原項目，不會覆蓋。
- **精確修改**　工具核對先前讀取的檔案版本，原文必須非空、逐字相符且只出現一次。若你在等待核准時儲存了其他修改，工具發現版本不符就會停止。此時請代理重讀後再修改。

兩種操作都限於最多 2 MiB 的 UTF-8 檔案，修改後也須符合上限。**變更直接寫入本機，無須到「檢閱」套用。** 這些操作無須 Git 或完整存取權。

需要執行本機指令時，普通對話會按需提供受管理的 `run_command` 工具。它和檔案寫入分開授權：只有實際送出、且允許寫入工作區的人類輸入才看得到；唯讀輸入、隊友、Git 提案與預設角色不含這個工具。每次呼叫都顯示只限本次的核准卡，列出完整原文指令、固定工作目錄與逾時；即使選了「完整存取權」也仍由你人工核准，不能記住或一律允許。指令以目前的 Windows/POSIX 系統帳戶執行，工作區只是起始目錄而非沙箱，可以讀寫其他可存取的檔案及使用網路；標準輸入已關閉，逾時或停止時會嘗試終止程序樹，但不保證能終止惡意逃脫的子程序。[完整存取權及撤回](sandbox-and-approval.md#完整存取權與執行中切換)

## 工作台與模型

切換專案或對話時，已開始的工作繼續執行。在同一視窗回到原本已建立的對話，可找回未送出的文字、引用和圖片。新的對話從空白開始。關閉視窗並保留背景執行時，這些資料仍在記憶體中。完全退出後，只有最後一個工作區和對話的純文字草稿與投遞方式可從 `localStorage` 還原，請重新檢查附件及引用。未送出的問題卡回答暫存於視窗記憶體。以 `--workspace` 指定資料夾會直接進入該資料夾。

右上「工具」使用舊 IH 的分組雙欄選單。「上下文」可查看生效的指令來源。右欄標籤列維持已開啟的項目，常用操作與長期設定的來源可在[35 項介面盤點](workbench-ui-inventory.md)逐項核對。

重新載入模型清單後，若這個會話先前記住的模型已不在目錄中，工作台只會移除該筆本機選擇，不自動改用其他模型；輸入框保持未選模型，狀態列回到「選擇模型後即可送出訊息」，由使用者重新選擇。仍然有效的已選模型與思考強度維持不變。

左側主導覽常駐。「專案」和「設定 → 專案與工作區」提供同一份清單。可在「設定 → 一般」調整側欄排序，在「設定 → 代理偏好」調整角色和代審模型。在頂端「工具」旁啟用 Team，從右上方的雙人圖示查看[團隊進度](agent-teams.md)。主代理已在原回合讀取完整回報並完成工作時，收到相同的子代理通知不會再發起一個回合。只查狀態、尚未收到內容或主代理已閒置時，仍會正常送達。回合中切換核准模式不會重送已發出的請求。[專案、工作區與工具核準](projects-and-approvals.md)

工作台提供下一回合佇列、引導本回合和 [側邊對話](workbench-interactions.md#進度和側邊對話)。一般工作區的側邊對話在主回合結束後也能繼續工作。長時間的提案驗證另有背景工作收據。[輸入來源與背景工作契約](live-input.md)

開啟工作區後即可在輸入框旁選擇模型。工作台讀取 IH 本機已配置的供應商與模型清單，有明確預設時會先選用該項。模型名稱相同時可用供應商分辨。清單只向畫面傳遞公開名稱與識別碼。設定檔的位置、憑證、標頭和帳戶資料留在 host。重新讀取清單可更新畫面，選取本身不會送出任何對話。

輸入框顯示目前模型的短名稱。點名稱即可在按鈕上方展開依供應商分組的小選單。輸入關鍵字可搜尋，方向鍵移動、Enter 選取、Esc 收起。原回合與已入列的訊息保有各自的模型。

新增控制共用舊 IH 的圓角變數。按鈕、搜尋欄和選項使用 `--ih-radius-control`，旁問與背景工作的面板使用 `--ih-radius-panel`，浮出式選單沿用 `.ih-menu-surface` 的 `--ih-radius-overlay`。[樣式定義](../baseline/packages/desktop/src/renderer/design/tokens.css)

模型旁的腦形按鈕設定下一筆訊息的思考強度。選單沿用舊 IH 的圓角控制與選單樣式。供應商設定可以指定協議，個別模型列可覆寫協議。本地選單資料取自兩個已驗收 IH runtime 的公開 model binding，以便在瀏覽時離線呈現。送出時由所選協議的 adapter 轉成該協議的請求欄位，具體模型是否接受仍由供應商決定。選「預設」時沿用 adapter 的預設行為，「關閉」則是明確的 `off`。入列時會保存明選的強度，後續步驟、引導與重開均沿用原選擇。[舊 IH 協議宣告](../baseline/packages/provider-runtime/src/selection/choice.ts) · [離線目錄](../packages/local-session/src/reasoning-protocols.json) · [UI 樣式](../baseline/packages/desktop/src/renderer/design/controls.css)

## 按需使用 Git 和分工

**Git 是可選的外部工具。** 若主要資料夾是儲存庫根目錄且 Git 可用，模型可用 `read_git_changes` 查詢狀態、未暫存或已暫存的差異。未追蹤檔案會列在狀態中。普通對話的「工具 → 檢閱」可切換「狀態」、「未暫存」和「已暫存」。未追蹤的新檔可在「狀態」找到。開啟對話與使用文字工具都不會自動初始化儲存庫、暫存變更、建立分支、建立 Git 提案或提交。

點標題列上的工作位置可開啟或複製目錄。Git 根目錄可從目前提交建立並開啟工作樹。確認前可看到原目錄的修改數量和目標位置。未提交內容保留在原目錄。若要共用檔案、從不同的對話進度繼續工作，選「建立會話分支」。這項操作不建立 Git 分支。

從回合的檔案列或「工具 → 檢閱」可以看檔案差異。無 Git 的資料夾會直接顯示最近一輪的編輯。有完整紀錄的單檔可先預覽反向差異再復原。若已有之後的修改，Neo 會保留目前檔案，請先核對差異。工作區命令和外部程式的寫入不在單檔復原範圍。

若要親自操作，在「檢閱」開啟終端機，按工具列的「Git」選擇常用指令。指令會貼到目前終端機，請先確認工作目錄、補上路徑或分支名稱，按 Enter 才會執行。選單包含提交、分支與工作樹、遠端同步等操作。

你可以直接交代任務，也可以請代理先核對系統架構與適用的 [AGENTS.md](project-instructions.md)，或按需安排多代理分工。從「工具 → 上下文 → 查看生效的指令來源」可核對專案指引。指引不會授予工具權限。主代理提出唯讀分工時，可在核准卡上核對每個角色、模型與分享的檔案。[角色與交接](agent-teams.md)

## 找回對話中的原文

點左側放大鏡，輸入片語或會話 ID。開啟對話後預設搜尋這段對話的起始資料夾，也能改查所屬專案或所有已加入的資料夾。未開啟對話時預設搜尋所有已加入的資料夾。結果列顯示原文片段、角色、實體路徑及目錄身分的短碼。點選後會在對應工作區標出那一筆歷史訊息。可查看前後片段，按「回到最新內容」接著工作。側欄內的搜尋框仍然用來快速篩選名稱。從 CLI 建立的會話也會依已提交的第一筆使用者訊息顯示標題。[搜尋面板](../apps/desktop/src/ConversationSearch.jsx) · [歷史片段](../apps/desktop/src/HistoricalConversation.jsx)

查詢涵蓋使用者訊息、助理已提交的文字、引導及旁問。工具參數、工具輸出、供應商內部推理及未送出的輸入均排除在文字索引之外。查詢按字面比對，忽略大小寫，片語中的空白可對應換行。每則訊息回傳第一處命中，每頁 30 筆，可繼續載入。搜尋和瀏覽歷史由桌面讀取程序處理。模型的 `search_history` 工具維持原回合的權限。[桌面搜尋](../apps/desktop/src/conversation-search-worker.mjs) · [模型的歷史讀取範圍](../packages/history-context/src/recall.ts)

第一次搜尋會讀取並驗證 JSONL 紀錄。搜尋視窗開啟期間會在記憶體暫存可搜尋的文字，暫存預算為 24 MiB。新查詢會核對檔案身分及版本，超出預算的內容仍可搜尋。關閉搜尋後會釋放讀取程序及暫存。選取結果時會再次驗證工作區、會話、紀錄序號及其提交摘要。舊版本被替換會顯示來源已變更。有個別資料夾或紀錄讀取失敗時，其他結果仍可使用，畫面會列出未讀取的來源。[讀取流程](../apps/desktop/src/conversation-search.mjs) · [已驗證的紀錄位置](../packages/commit-log-journal/src/index.ts)

OpenCode 的查詢會把文字片段連同會話和訊息身分傳回。Pi 對會話原文採用字面匹配，並重用已讀入的文字。ZCode 的跨專案驗收另行檢查讀取與明確開啟的界線。Neo 採用這三項做法，並沿用實體工作區及 JSONL 的提交身分。[OpenCode](https://github.com/anomalyco/opencode/blob/7e34fdc47cdad3213c47bf69b89e15b77345c859/packages/core/src/session/search.ts) · [Pi](https://github.com/earendil-works/pi/blob/5b9dd6c955b9b2d49e2884aa6cdebc44a42b16e2/packages/coding-agent/src/modes/interactive/components/session-selector-search.ts) · [ZCode](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/desktop/test/e2e/conversation-session/session-control/app-control-cross-project-search.test.ts)

2,048 回合的測量中，三個新讀取程序首次搜尋的中位數為 555 ms，重用同一份紀錄搜尋另一個片語的中位數為 9 ms。逐頁走完共找到 2,048 筆。Windows Dev 與同源 portable 另以兩個同名 CLI 會話核對來源及跳轉，並在指定的長對話實際找回第一筆訊息。[測量條件、功能驗收與退出診斷](evidence/conversation-search-2026-12-04.json)

## 工作台工具

**接續舊會話。** 舊唯讀會話維持唯讀。既有 Git 提案仍讀取提案快照，可從「檢閱」或「會話權限」啟用或停止後續訊息的提案編輯。修改保存在該提案的 Git ref。

只有提案的「檢閱」提供「套用到工作區…」。可選檔、檢視與本機修改合併後的差異，再確認寫入工作檔。「套用收據」能核對目前內容、查看原始 SHA-256，或另存套用前的檔案。[提案交付與復原](git-proposals.md)

第一次展開空的右欄會顯示「新增分頁」。點 `＋` 可同時保留多個新增分頁。從其中一頁選「檢閱」「瀏覽器」「終端機」或「開啟檔案」，只取代該頁。同一會話已開啟檢閱時，新增分頁列出其餘三項，原檢閱仍可從標籤列切回。Windows 快捷鍵依序為 Ctrl+Alt+R、B、T、P。右欄可用 Ctrl+T 新增分頁、Ctrl+Shift+T 取回最近關閉的項目。工具列的「工具」也可直接開啟目前會話的上下文、背景工作及收據。左側繼續切換對話。[官方分頁入口](https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/packages/app/src/runtime/plugin/side-region.tsx#L243) · [Neo 分頁操作](../apps/desktop/src/ToolSidebar.jsx)

對話與工具各有完整圓角邊界。中間的 8 px 間距可以拖曳，也可以用鍵盤方向鍵調寬。分頁列高 48 px，標籤高 28 px。新增分頁的四個入口使用官方 Inter 字型與原版圖示，每列高 41 px、間隔 12 px。660 px 的桌面視窗仍可並列對話與工具，內容寬度低於 620 px 時工具改用浮動面板。[官方分頁樣式](https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/packages/ui/src/navigation/tabs/tabs.css#L610) · [字型與圖示授權](../apps/desktop/assets/reference)

桌面設定按實體工作區與會話保存分頁順序、選取項目、收合狀態及最近關閉紀錄。實體工具分頁可以拖曳排序。檔案樹支援篩選、展開目錄、單擊預覽、雙擊固定。檔案原文來自該會話綁定的工作區或 Git 提案，繼續讀下一頁時會核對版本。提案的檢閱使用已提交的基準與提案版本。普通工作區的檢閱顯示 Git 暫存區，開啟個別差異時以同一次 Git 讀取的 blob 身分核對所選清單。回到原會話可查看本次主機觀測到的模型用量，重啟後仍可讀取已提交的輸入數和紀錄位置。[檔案驗收](../apps/desktop/test/file-mentions.test.mjs) · [暫存區版本驗收](../packages/git-workspace/test/proposal.test.mjs)

瀏覽器用獨立的 Electron 網頁程序顯示手動開啟的 HTTP 或 HTTPS 網址。打開空白分頁和編輯網址都只保留草稿，第一次確認有效網址時才配置網頁程序。導覽事件由主程序接收，切換或收合右欄期間，載入仍可完成。重新展開時接回原分頁、網址及前後頁歷史。已關閉網頁可從「最近關閉」重新開啟其網址。登入資料依視窗與會話隔離，桌面控制介面只提供給工作台自己的頁面。[Neo 網頁宿主](../apps/desktop/src/manual-browser.cjs) · [ZCode 的建立條件](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/browser-use/UnifiedBrowserView.tsx#L1263) · [ZCode 的空白分頁驗收](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/desktop/test/e2e/browser/tabs/browser-empty-state-deferred-guest.test.ts#L32)

Windows 的手動終端使用真正的 PowerShell 與 ConPTY，在選定的**實體工作區**開啟。啟動時使用 `-NoProfile` 和基本作業系統環境。原生輸出以事件送入終端模擬器，重新選回分頁時讀回同一程序的畫面，最多保留 4,000 行捲動紀錄。關閉終端分頁或退出應用程式會結束其程序。從磁碟還原桌面配置時，新的 shell 需要使用者明確啟動。模型工具目錄與手動終端分開，前景回答與隔離背景工作各自維持原有的所有權。[原生終端驗收](../apps/desktop/test/manual-terminal.test.mjs)

Windows 的 `node-pty@1.1.0` 會為每個 ConPTY 建立一個輸出轉接執行緒。Neo 的套件修補讓具名管道在唯一的讀取端接上後關閉監聽，已連線的管道持續送出剩餘資料直到 EOF。桌面主程序收到關閉回覆後會等候它建立的 Node 工作程序真正退出，再完成應用程式關閉。重複的關閉請求共用這次清理。Dev 和可攜版使用同一份修補。[套件修補](../patches/node-pty@1.1.0.patch) · [原生退出驗收](../audit/probe-conpty-release.cjs) · [上游輸出轉接程式](https://github.com/microsoft/node-pty/blob/f5d790d3b2ef9d76d77015f41c97f1fbd5887ca2/src/worker/conoutSocketWorker.ts) · [Windows 退出對照](evidence/windows-conpty-exit-2026-12-04.json)

DSH 讓每個連上的終端畫面有獨立輸出預算，重新附接時先交付模擬器快照。Neo 將同一原則用在本機 IPC。每個畫面同時送出一批增量，等該畫面的終端模擬器解析後才接受回執。此畫面的在途與待送資料合計超過 2 MiB 時，主機只要求該畫面從原 PTY 的快照重接。程序本身繼續執行。驗收刻意扣住一筆畫面回執，確認大量輸出後仍是原 PID，先前輸入只執行一次。[DSH 的快照及附接](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/api/terminal-controller/src/terminal.ts#L93) · [DSH 的輸出佇列](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/api/terminal-controller/src/stream.ts#L23) · [Neo 畫面回執](../apps/desktop/src/terminal-follower.mjs) · [ZCode 的終端分離與釋放](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/terminal/sidePaneTerminalSessionRegistry.ts#L187)

工作收據是另一種可重開的分頁。它讀取原工作已提交的狀態、受測 commit、收據時間及 SHA-256。再次查看收據只讀原紀錄。工作完成前，仍由原工作主機發送進度。模型回合完成或切換右欄皆不會重啟測試。[工作收據驗收](../audit/probe-background-shell.mjs) · [四個入口的 Electron 驗收](../audit/probe-workbench-panes.cjs)

提交 `4cd91d2a` 的實機對照使用 Node 24.22.3。Neo 在本機 IH runtime 與已發布 v0.1.16 的 runtime 各通過 32 檔、201 例。在 1280 × 800 的 Dev 工作台，四列入口各量得 560 × 41 px。另以本地可攜包的 worker、ConPTY、字型和前端重做四個入口的 Electron 驗收。Dev 與可攜包的六個前端檔案逐一比對 SHA-256 相同，Chat、Responses 與 Messages 三條傳輸也通過本機對照。Dev 長對話實際用 `deepseek-responses / deepseek-flash` 討論歷史收據和即時程序的顯示語意，該回合的已提交回答可離線核對。[原始碼版本、測試結果與收據](evidence/official-workbench-tools-2026-12-03.json)

提交 `cd3801b3` 的第一次桌面對照使用了本機安裝的私人 fork `999.0.19`。官方對照改用參考目錄中從 `anomalyco/opencode` 取得的 `v2.4.2`，標籤對應提交 `fc31a485317970bcf6be7b431a9830aaef875731`。官方右欄由宿主處理分頁、啟動項和最近關閉項目，外掛提供可用的工具。新增分頁的動作取決於已註冊的啟動項。Neo 的會話導覽仍在左側。[官方右欄](https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/packages/app/src/runtime/plugin/side-region.tsx#L185) · [官方分頁狀態](https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/packages/app/src/shell/state/session-tabs.ts)

在既有 Neo 工程對話的隔離副本中，Dev 以 High 完成了一個 DeepSeek 回合。使用全新桌面設定目錄的同源可攜版從會話讀回 High，切換至 Low 時，當時的會話檔案雜湊保持相同。下一筆 Low 回合也取得已提交回答。兩個已驗收 IH runtime 上的 Neo 完整測試各通過 25 檔、174 例。[驗收紀錄](evidence/composer-and-background-2026-12-03.json)

要在已配置的 Windows 開發機啟用提案的隔離 Node 背景驗證，可在桌面啟動環境設定 `IH_NEO_VERIFY_NODE` 指向工作區外的受信任 Linux Node 執行檔。明確的 `--verify-node` 參數優先。工作台以已提交的工作事件更新狀態，CLI 可用 `jobs --session ID --json` 離線核對結果。[隔離前置條件](proposal-tests.md)

### 電腦使用（唯讀觀察與截圖，預設關閉）

既有的「設定 → 工作區工具」新增「電腦使用 · 唯讀觀察與截圖」選項，預設未勾選，不新增設定頁。勾選後下一次工作區執行才提供模型 `cua_observe` 的唯讀觀察：列出／尋找應用、列出視窗、讀取無障礙樹文字，以及在授權後以 `getScreenshot` 擷取指定視窗的 PNG **並傳送給模型**（截圖可能包含敏感畫面內容）。**仍沒有輸入或 execute 工具，不能點擊、輸入、啟動或切換應用。** 未勾選、尚未載入新執行或模型未呼叫工具前，不啟動 PowerShell 或任何 native 操作。工具變更在下次載入生效，關閉中的工作進行不受影響。

模型首次讀取新應用時，工作台顯示真實核准卡（沿用既有 Neo 提示樣式），列出清理後的應用名稱與執行檔路徑，並以「唯讀觀察與截圖」明確說明模型可讀取視窗清單／無障礙文字、可擷取視窗畫面並將**螢幕截圖傳送給模型**（可能含敏感畫面內容），以及仍不能點擊、輸入、啟動或切換應用。可選「允許此次會話」（只在目前對話有效）、「一律允許此應用」、「拒絕」、「一律拒絕此應用」或「取消」；不回答不會放行。一律允許／一律拒絕只寫入此實體工作區的版本化授權檔（Neo 狀態目錄下 `computer-use/<workspace key>/grants.json`，與工作區狀態根相同），紀錄僅含應用授權 id、顯示名稱與 AUMID／可執行檔屬性，不含截圖、程式碼、參數、opaque handle 或秘密。寫入為同目錄暫存檔、fsync、原子 rename，且成功後才視為已記住；保存失敗時一律允許只套用本次會話，一律拒絕只拒絕當次請求。檔案損壞、版本未知或無法讀取時忽略所有已保存決定並重新詢問；已保存的拒絕優先於允許。授權不跨工作區共享，切換工作區仍需各自核准。停用選項會取消此主機的記憶體會話授權，下一次執行不再提供工具。

截圖只在模型成功呼叫 `cua_observe getScreenshot` 時產生：runtime 以 lazy Windows 唯讀 provider（不開 `allowInput`）的 `saveAttachment` sink 把已驗證 PNG 暫留在有界記憶體（單張 ≤10 MiB、runtime 待發佈 ≤8 張／32 MiB、每 session ≤1 張、TTL 60 秒），再由 Desktop host 在 `localWorkspace` 開啟後綁定的 `ws.publishToolImages(sessionId, payloads, signal)` 寫入該會話的內容定址圖片存放區，最後以 `ToolOutput.images` 附到工具結果。未綁定 publisher、publisher 失敗、畸形回傳或關閉後一律 sanitized fail closed，不發佈圖片也不洩漏 bytes／秘密；每次呼叫 `finally` 清除暫存。支援圖片輸入的模型路由下一步會收到原始工具文字加 PNG 圖片；純文字路由只收到 bounded 圖片參照。journal 與使用者 transcript 只保留文字 content（opaque attachment id、寬高）與雜湊尺寸參照，**不含 raw PNG 或 base64**；Desktop 目前沒有人工工具截圖縮圖預覽（模型收到 pixels；預覽需跨 view／工具元件／媒體 RPC，尚未實作）。

提示可跨 renderer 重載重播；只有目前作用中工作視圖能回答仍待決且隨機 `requestId`／`sessionId` 相符的請求，其他視圖、舊 visit 或未知 id 會被拒絕。主機關閉時待決提示以取消處理（`APP_APPROVAL_DISMISSED`），之後的新提示直接拒絕。CLI 的 `ask --computer-use read` 維持原本每次 ask 的終端同意，不保存授權，也不受 Desktop 擴充偏好影響；其 stderr 提示與應用同意提示亦明載沒有輸入工具、截圖可能送給模型且畫面可能敏感，並在 workspace 開啟後綁定同一個 `publishToolImages` publisher。[runtime](../packages/computer-use-runtime/README.md) · [核准卡](../apps/desktop/src/ComputerUseConsent.jsx) · [Desktop 接線](../apps/desktop/src/computer-use.mjs)

### 電腦使用（受控操作，預設關閉）

「設定 → 工作區工具」另有獨立的「電腦使用 · 受控操作」選項，預設未勾選，且必須先啟用「電腦使用 · 唯讀觀察與截圖」。兩者都啟用時，控制套件（`computer-use-control`）取代唯讀套件提供工具：只廣告單一 `cua_observe` 觀察與 `cua_control`（`effect:'execute'`、`confirmEachCall:true`），不重複掛載唯讀套件；停用控制後唯讀套件恢復。控制使用獨立 runtime、native 生命週期與授權檔 `computer-use/<workspace key>/grants-control.json`，唯讀的 always-allow 絕不授權控制；截圖 publisher 仍綁定同一個 `ws.publishToolImages`，停用控制或關閉工作區會撤銷控制會話授權並丟棄待決控制提示。`cua_control` 支援 `activate`、`show`、`click`、`drag`、`mouseMove`、`scroll`、`typeText`、`pressKey`、`invoke`、`performAction`、`setValue`、`selectText`；每次只做一個動作，沒有 `useSystemInput` 模型參數。

控制需要先把對話核準模式切換離開預設的 `scoped`（例如「寫入或執行前詢問」`ask-changes`、要求核准、代我核准；完整存取權也仍會逐次確認）。`scoped` 下核心不提供／不執行需確認的工具，於 native 前拒絕；`ask-changes`、`ask-all`、`delegate` 與 `full-access` 每次 `cua_control` 都顯示只限本次的核準卡，沒有「一律允許」選項；卡片列出動作、opaque 應用／視窗代碼、指標動作的目標座標（`click`／`mouseMove`／`drag`／`scroll` 只接受 `{x,y}`、可選 `relative:true` 0..999；`elementId` 指標目標在 native 前以 `INVALID_ARGUMENT` 拒絕，僅 `invoke`／`performAction`／`setValue`／`selectText` 使用 UIA 元素代碼）、按鈕、修飾鍵與輸入文字／值（有界截斷、React 轉義），並警告可改動前景應用程式或送出資料。唯讀觀察在預設 `scoped` 仍可使用，且不會觸發系統輸入提示。核准後 runtime 另於每個會話首次系統輸入時顯示一次「允許模型在這段會話中控制滑鼠和鍵盤嗎？」提示；只有「允許此次會話」（`granted`）、「拒絕」（`denied`）、「取消」（`dismissed`），不保存、無 always 選項，拒絕／取消對該會話持續有效。控制應用同意卡則明載截圖與控制能力、可改動應用／送出資料、不再唯讀，以及系統輸入需另行授權；一律允許只寫入 `grants-control.json`。共用的 broker 以 `kind: 'application' | 'system-input'` 區分提示，依種類驗證回答字面值、拒絕錯誤 session／未知 id，關閉時全部以取消結束。

驗收：Desktop 全部 `computer-use*.test.*`、`decision-interactions`、`settings-preferences-controls` 通過；新增 [computer-use-control.test.mjs](../apps/desktop/test/computer-use-control.test.mjs) 覆蓋分開授權、每會話系統提示、撤銷／關閉、目錄依賴、`ask-changes` 逐次核准與 `scoped` 拒絕；[computer-use-tool-approval.test.jsx](../apps/desktop/test/computer-use-tool-approval.test.jsx) 覆蓋 `cua_control` 卡片截斷與轉義；`local-session` [workspace-extensions.test.mjs](../packages/local-session/test/workspace-extensions.test.mjs) 覆蓋 `requires`／`defaultEnabled`／`supersedes` 與只掛載控制套件。`buildDesktop()` 成功。

### 受管理的本機指令（`run_command`）

桌面主機以 `managedCommands: true` 明確開啟指令能力，設定中的其他欄位不能悄悄關掉。工作區只建立一個 `run_command` 工具（`effect: 'execute'`、`confirmEachCall: true`、`requiresLiveAdmission: true`），命令輸出放在狀態目錄的 `managed-command-output`；每次新執行前會清理超過7日或超出最近32次的舊執行目錄，原始輸出仍可能含秘密，唔會上傳或遮罩。核準卡以唯讀文字區塊顯示未截斷的原始指令，列出固定工作目錄 `item.source.workspace` 與 `timeoutMs`（未提供時顯示 120000 毫秒），並明載帳戶權限、網路、非沙箱、關閉標準輸入、程序樹終止限制與只限本次；即使事件標記為可重複，也只提供「拒絕」與「允許一次」。

只有普通工作區會話（標頭 `workspaceEdits === true`、沒有提案或預設角色）且屬於實際送出並獲准寫入工作區的人類輸入，才會把這個工具加入該輸入；無輸入的隊友回退路徑、唯讀輸入、隊友角色代理、提案與預設角色都不會取得。`run_command` 不屬於 `workspaceChatTools`，不會變成 `workspaceEdits` 寫入工具或 PTC 的內建建立／編輯工具。主機的 `requestApproval` 在完整存取權的自動核准分支把 `run_command`（連同 `cua_control`）排除，交由人工核准；其餘模式本來就因 `confirmEachCall` 詢問，`scoped` 則由核心停用逐次確認工具。拒絕不啟動程序，允許只執行該次呼叫，下一次或重試都要新的核準。[本機工作區 facade](../packages/local-session/src/index.mjs) · [桌面主機](../apps/desktop/src/host.mjs) · [核準卡](../apps/desktop/src/ToolApproval.jsx)

## 本機服務

在「設定 → 擴充管理」分別登記 MCP 或語言服務。會話的「工具 → MCP 工具」只在有 MCP 設定時出現。LSP 的即時狀態、啟停及診斷入口位於會話右上角。服務的新增與編輯集中在「設定 → 擴充管理」。選「新增 MCP 伺服器」或「新增語言服務」，填寫本機可執行檔的絕對路徑及參數，每行一個參數。設定保存於這個實體工作區的 Neo 資料目錄。啟動時以該工作區為程序目錄，直接執行所選程式，使用標準輸入與輸出通訊。程序繼承基本作業系統環境。開啟設定及重開會話只會讀取紀錄。

- **MCP**　預設使用 `2026-07-28` 的服務發現。設定頁另提供舊版握手。選取服務實際列出的工具可查看說明與參數格式，輸入 JSON 後由「執行所選工具」送出。每筆操作在送出前取得持久收據，遺失回覆時保留結果未知。重讀相同操作 ID 只會取得原收據。[MCP 用戶端](../packages/mcp-client/README.md) · [官方規格](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports)
- **模型要求執行 MCP 工具**　可編輯提案的輸入選用「寫入或執行前詢問」或「要求核准」後，模型可從 `tool_search` 找到 `start_mcp_call`。核準卡列出服務、實際程式、工具與完整參數。「允許一次」的決定提交後才啟動該背景呼叫，結果可從「背景工作」查閱。一般授權範圍可列出操作者已連線的服務。
- **語言服務**　指定語言識別碼，例如 `typescript`。使用 TypeScript Language Server 時可在「初始化選項」填入內建範例，讓首次跨檔查詢使用語義服務。在「工作區檔案」輸入相對路徑與從 1 起算的行、UTF-16 欄。結果綁定工作區當時的檔案版本，在一般工作區可點位置打開檔案並標示定義。查閱 Git 提案時，面板會明確標示這筆結果來自工作區現況。[LSP 用戶端](../packages/language-service/README.md) · [TypeScript Language Server 設定](https://github.com/typescript-language-server/typescript-language-server/blob/master/docs/configuration.md)

CLI 的 `services --json` 列出此工作區的設定。`mcp-tools --service-id ID` 可列出指定服務的工具，`definition --service-id ID --file src/main.ts --line 2 --column 8` 可查定義。兩個一次性指令都會在完成後關閉自己啟動的服務。[CLI 入口](../apps/cli/src/cli.mjs)

Windows 的實際 Dev 與同源可攜版均連上官方 filesystem 服務並列出 16 個工具。TypeScript Language Server 6.1.0 將測試專案的查詢定位到另一份檔案，工作台核對版本後在第 2 行第 14 欄標示識別字。這組操作使用獨立的測試工作區。原生視窗和 CLI 的結果一致。[打包與工作台驗收](evidence/local-services-2026-12-04.json)

## 圖片附件

輸入框旁的迴紋針可選取 PNG、JPEG、WebP 或 GIF，也可在輸入框直接貼上截圖。純圖片與圖文訊息都能送出或加入下一回合。附件會在本機驗證格式、顯示縮圖，只保留在目前視窗目前的輸入框（記憶體），不寫入本機儲存。點縮圖可在送出前檢視原圖、尺寸和直接從位元組核對的 SHA-256。送出收據確認後，工作台會清除該次送出的附件。

路由的 `inputModalities` 宣告圖片能力。選到文字模型時，工作台會保留圖片，提示改選支援圖片的模型或移除附件。原圖沿用 IH 解碼器的檢查，每張最多 10 MiB，每筆最多 10 張、合計 20 MiB。思考強度仍按協議決定。[舊 IH 圖片驗證](../baseline/packages/image-validation/src/index.ts)

接收圖片的會話在自己的資料目錄保存原始位元組，JSONL 的同一筆 `input/admitted` 記錄原文、模型、附件順序、SHA-256、大小與尺寸。備份含圖對話應包含整份 Neo 狀態目錄，含 `.images` 中的原檔。時間線按可見訊息讀取原圖，點圖可放大。模型步驟的用量明細列出實際傳入的圖片、僅帶歷史資料的圖片及無法載入的歷史原圖。當前訊息需要的原圖遺失或雜湊不符時，該回合會明確失敗。

實機驗收延續原有的 DeepSeek 工程對話。Dev 的檔案選擇器和可攜版的 Windows 剪貼簿分別送出不同的盲測卡，草稿都經歷了程序關閉與重開。小畫家複製時產生的 PNG 編碼與磁碟檔案不同，兩者解碼後的 RGBA 像素完全相同。剪貼簿草稿、會話原檔和本機 HTTP 接收端核對的是貼上後同一份 13,731 bytes 資料。[驗收紀錄](evidence/deepseek-image-input-2026-12-03.json)

## 右側檔案樹的更新

實體工作區的檔案樹訂閱檔案異動。若索引仍在建立，新的通知會合併，等目前讀取結束再取得最新清單。手動重新整理仍可立即讀取。切換會話或關閉檔案樹後，先前的結果不能改動新畫面。固定在 Git 提案版本的檔案樹不會訂閱工作目錄的異動。[檔案樹驗收](../apps/desktop/test/sidebar-file-refresh.test.jsx)

## 從回答回到當時的程式碼

會話裡的「查看本回合來源」會打開右側來源分頁。展開工作過程，也可以從搜尋或查閱列上的檔案圖示直接打開該次紀錄。連續讀取可共用一列，各筆讀取的位元組位置、原文與版本仍可分別查看。這個互動參考了 OpenCode 的分組讀取與 DSH 工具列的檔案入口。[OpenCode 讀取群組](https://github.com/anomalyco/opencode/blob/6e2ed79282809a266a5e6f2a80a6e1dde243a67c/packages/session-ui/src/tools/tool-renderer.tsx#L814) · [DSH 工具卡](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-tool/src/client/tool/toolviews/GenericToolCard.tsx#L60)

來源分頁從原會話已提交的工具結果取得位置。即使聊天中只顯示摘要、工具請求位於較早的歷史頁，仍可翻閱完整的搜尋命中。標籤顯示檔名與選取行號，只有讀取位置時會顯示位元組。相同位置的不同版本以短雜湊區分，同一版本的不同紀錄可用紀錄號區分。關閉側欄、切換分頁或重開桌面後，會從原分頁的選取位置繼續。一般工作區的檔案會核對原版本，Git 提案會核對原 commit、blob 及該 commit 與此提案的關係。原版本已無法讀取時，畫面會列出原因，並顯示當時保存的讀取原文或搜尋片段。「開啟目前提案」或「開啟工作區現況」會另開檔案分頁，從現行檔案開頭檢視。這些查閱可離線進行。[來源解析](../apps/desktop/src/recorded-sources.mjs) · [桌面操作驗收](../apps/desktop/test/receipt-navigation.test.mjs) · [長會話與可攜版驗收](evidence/recorded-sources-2026-12-04.json)

## 從檔案中的符號查找引用

選取右側檔案裡的識別字，按「查找引用」即可在現有側欄查看結果。可在查詢期間繼續交談，並從結果點回查詢時的檔案版本。[查詢來源、引用範圍與 CLI 用法](symbol-references.md)

## 從背景工作執行專案測試

明確開啟 Git 隔離快照時，背景工作面板可讀取套件的 Vitest 指令，準備 Linux 依賴並執行。失敗結果保留原提交與測試檔，測試進行期間仍可交談。[環境設定與收據說明](project-tests.md)

## 在右側檔案分頁搜尋內容

在「開啟檔案」分頁選「內容」，輸入函式名稱或文字，按 Enter 搜尋。可限定檔案路徑、大小寫或使用正規表示式。結果列出相對路徑、行、欄及原文片段。點選會讀取同一版本的檔案並標出命中位置。若檔案已變更，可重新搜尋取得新位置。會話搜尋仍從左側放大鏡進入。[檔案範圍與分頁](coding-tools.md#用原始碼內容找定義與引用)

## 從側欄整理對話與加入引用

在左欄右擊專案或對話，也可以按該列的「⋯」。專案可以釘選、改名、開啟資料夾和查看已封存的對話。對話可以釘選、重新命名、封存或引用到目前對話。長清單保留目前選取、釘選、草稿和等待回應的項目。點「再顯示」展開其餘對話。搜尋時會列出所有符合的項目。

從左邊拖一段對話，或從右邊檔案樹拖一個檔案或資料夾到輸入框。也可按「＋」選取檔案、資料夾或搜尋其他對話。點引用名稱可預覽，按旁邊的 × 即可移除。加入引用不會送出訊息。帶有引用的訊息可以排入下一回合。

- 對話只提供名稱和該則訊息專用的識別碼。模型需要時可用 `read_session` 翻閱指定對話的使用者文字與最後回答。工具輸出、旁問和其他附件不會自動帶入。
- 工作區內的檔案與資料夾只提供相對路徑。模型按需用 `read_file` 和 `find_files` 讀取。尚未儲存的編輯不會出現在磁碟檔案裡。
- 選取外部 UTF-8 文字檔時，最多保留開頭 48 KiB，資料夾只取第一層最多 128 個名稱。節錄會標明。送出後，這些內容保存在本機對話紀錄，模型需要時用 `read_attachment` 讀取。每則訊息最多有 8 項引用，外部文字和引用名稱合計上限為 96 KiB。圖片和影片沿用原來的媒體附件流程。
- 讀取後的工具結果會成為這段對話的上下文。需要再次讀取其他對話或外部附件時，請在新訊息重新附上引用。

## 在輸入框引用程式檔案

在行首或空白後輸入 `@` 可展開檔案選單。直接打檔名可跨目錄搜尋，輸入 `@src/` 可瀏覽該目錄。方向鍵移動，Tab、Enter 或滑鼠點選補全，Esc 保留原文並收起選單。帶空白的路徑會寫成 `@"src/稅 率.mjs"`。補全發生在游標位置，左右兩側的文字會保留。

選單標示「工作區檔案」或 Git 提案的 commit。選取只將相對路徑插入輸入框。之後送出的普通問題、排隊訊息或引導都沿用這段可編輯的文字。當模型呼叫 `read_file` 時，工具收據記錄它實際取得的內容與版本。排隊期間編輯了檔案，後續讀取會反映當時的來源狀態。[DSH 的路徑引用設計](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/context/file-reference/README.zh.md) · [來源與搜尋範圍](coding-tools.md)

在既有 Neo 工程對話的副本上，Dev 用 Tab 補全 `@src/preview.mjs`，同源可攜版用 Enter 進入 `test/` 並選取測試檔。可攜版重新載入後保留了未送出的原文。兩次真實 DeepSeek 回覆引用了同一個提案 `97c7932a`，讀到的位元組已逐筆與該 commit 的 Git blob 核對。[程式 bf159f1a 的實機收據](evidence/file-mentions-2026-12-03.json)

## 佇列與模型切換

每筆新輸入的 `input/admitted` 以同一筆 JSONL 提交保存原文與版本化模型選擇。執行中的模型與工具往返使用入列時取得的 client。之後的模型選擇只作用於新送出的輸入。排隊列與請求詳情可查看各筆的供應商及模型。寫入提案的授權逐筆取自送出的窗口，冷啟動接手的舊佇列只取得可重播的唯讀工具。

新的 writer 接手已入列且尚未開始的輸入時，會依原來的供應商、模型、非秘密設定指紋及明確指定的輸出選項重新綁定。原指紋已改時回報 `MODEL_BINDING_CHANGED`。原本只有部分身分證據時回報 `MODEL_BINDING_UNVERIFIABLE`。這兩種結果都保留訊息，且不向替代路徑送出。先前已開始而沒有結尾的回合繼續沿用待確認語意。

沒有明選強度的輸入仍可使用第 1 版綁定。明選時使用第 2 版，將 `reasoningEffort` 與原文同筆寫入。重用同一 input ID 卻改用另一個強度，會收到 `INPUT_ID_CONFLICT`。

先前 Neo 開發版寫下的未綁定事件仍可在新版閱讀與續聊。這些舊事件無法補證當時的模型，舊佇列依先前契約使用接手時的明確執行配置。開啟或選擇模型不會改寫既有紀錄。新綁定事件有自己的 `binding.version`。更舊的 Neo 開發版嚴格拒絕它不理解的事件欄位。Native commit-log 的儲存世代維持原值。

在 Neo 根目錄用 Node 24.22.3 與 pnpm 10.34.5 安裝依賴，再開啟已選定的工作區。Desktop 和 CLI 使用相同的 `IH_NEO_HOME`、工作區實體身分與 JSONL 會話。Windows Dev 視窗的偏好另外存放在 `.ih-neo/desktop`，可用 `IH_NEO_DESKTOP_HOME` 選擇獨立目錄。

```powershell
pnpm install --frozen-lockfile
pnpm neo:desktop --workspace C:/projects/example --session review --ih-profile PROFILE_ID --model MODEL_ID
```

`PROFILE_ID` 和 `MODEL_ID` 請使用 IH 中已設定的值。也可以沿用 CLI 的 `IH_NEO_BASE_URL`、`IH_NEO_MODEL` 及協定設定。`IH_NEO_RUNTIME` 仍可指定合格的 Gateway 元件目錄。

若需要獨立 Git 提案，可在 CLI 用新的會話 ID 明確選用 `ih-neo ask --propose`。提案從目前的 `HEAD` 開始，不含工作區尚未提交的修改。後續要在 CLI 寫入該提案時，每次 `ask` 都要帶上 `--propose`。[CLI 用法](coding-tools.md)

## 視窗如何得知回合狀態

Windows 也可用同源 portable 從其他目錄啟動，並在「關於 I-Harness」確認來源與實際 runtime。Dev 視窗名為 I-Harness Dev，Windows 工作列使用新專案獨立的應用程式識別碼。[本機對照包](portable.md)

Neo 編譯保留下來的 IH 標題列、虛擬時間線、Markdown、工具活動與輸入框外觀。模型進度來自實際 adapter 通知。隔離的 renderer 僅能呼叫本工作區的具名操作，Node host 選擇模型、取得 writer 並執行工具。CLI 也從同一個套件載入這些規則。[元件組裝入口](../apps/desktop/scripts/build.mjs) · [Desktop host](../apps/desktop/src/host.mjs) · [共用會話組裝](../packages/local-session/src/index.mjs)

開啟畫面先訂閱通知，再讀取最近 64 筆提交。回傳的快照含已觀測通知位置與目前步驟的暫時文字。每個增量綁定 input、步驟和 UTF-16 位置。相同的重疊文字只併入一次，出現缺口或衝突會重新取快照。工作台往前翻頁時重用已驗證的歷史。[接合與投影](../apps/desktop/src/view.mjs)

送出時，輸入框保留這筆嘗試的訊息身分（input ID）與原文，直到收據確認、主機在受理前明確拒絕或使用者放棄。主機在受理前明確拒絕（例如模型不支援圖片）時直接回到可編輯狀態；未取得收據時可沿用同一訊息身分重新送出，或重新讀取會話、放棄這筆嘗試再編輯。若畫面上的會話已被同名替換而版本不同，重新送出不會沿用舊身分，而是釋放這筆等待並保留原文與附件供編輯；先前訊息可能已入列，重新送出會建立新的訊息身分，可能重複。主機在受理前回報原會話已變更時亦同。純文字嘗試會把白名單欄位（訊息身分、原文、送出時的模型選擇與思考強度、核准方式、模式及會話版本）和純文字原文一起暫存在上述工作區／會話範圍的 `localStorage`，重新啟動後在同一會話還原待確認提示，可按原身分重新送出或放棄。收據確認、受理前拒絕、放棄及開啟其他工作區或會話時都會清除。附件、檔案、影片識別、模型連線憑證或其他 payload 欄位不會寫入；帶附件的嘗試在重新啟動後只還原純文字原文，不會還原成可沿原身分重送的待確認狀態。儲存不可用或已滿時仍沿用視窗記憶體。停止會等原模型或工具結算。其他已排隊項目可逐筆取消。若整個 host 在回合中結束，重開顯示待確認，寫入承認收據需要取得原會話的 writer。純讀取及取消一筆冷佇列輸入都不會啟動模型。

## 子會話與歷史摘要

在「工具 → 子會話與歷史摘要」選擇這次工作的模型與思考強度。在「設定 → 代理偏好」可為這個工作區選擇背景工作的預設模型。審閱時用「加入檔案」搜尋並確認分享的檔案，可為審閱另選較便宜的模型，前景對話繼續使用原來的選擇。

| 操作 | 送出的內容 | 完成後 |
|---|---|---|
| 啟動唯讀審閱 | 審閱說明與列出的檔案。Git 提案取自畫面顯示的提交。子模型沒有工具，也不會自動收到主會話歷史。 | 可查看答案、檔案版本、位元組數及模型用量。停止某個工作不會停止前景回合。 |
| 建立歷史摘要 | 從開頭到選定回答的已完成回合，包含原始工具交換。 | 相同來源、可核對的模型設定與摘要預算可重用既有結果。只有按下「套用於後續回合」才會改變後續模型的歷史輸入。 |
| 查回原收據 | 查詢本機持久紀錄，不連模型。 | 關閉後重開仍可查。原工作派送後若主機意外退出，只呈現最後可核對的狀態。 |

摘要以獨立紀錄保存。原對話不會改寫，切點後的近期訊息照原文保留。若選定的摘要不適用、已失效或超出容量，主機沿用原本的歷史視窗。模型仍可透過歷史工具調回原文。使用者可隨時恢復原歷史選取。

在輸入框輸入 `/compact` 或 `/compact <指示>` 可直接手動壓縮：若有進行中的回合會先中止，主機以目前選定的模型和 `@ih-neo/compaction` 的訊息切點摘要已完成的舊訊息（保留最後一則原文，工具呼叫與結果保持成對），完成並核對來源後立刻套用到後續請求，無需再選切點或按「套用於後續回合」。上表的面板仍可用來手動選範圍、查看收據或恢復原選取。[手動壓縮](context-meter-and-automatic-summary.md#手動壓縮)

模型在對話中提出審閱或摘要時，核準卡會顯示接收模型與資料範圍。一次核準只對應一筆精確請求。CLI 使用 `ih-neo model-work --help` 所列的 `--operation-id` 指定操作身分。同一操作重送沿用原工作。變更內容或模型需另用新身分。`--lookup` 可離線查詢原收據。

設定中的[用量統計](usage-overview.md)把子模型的實際嘗試歸入原會話，並按模型及 profile 分列快取與輸出。派送後未取得用量收據會標示待核對。供應商沒有提供的 token 數維持未知，帳單金額需有對應價格才能換算。

九個設定頁、搜尋方式、重開後的偏好和連線管理限制見[工作台設定](workbench-settings.md)。

## 實際驗收

- 在 Neo Dev 接續先前的真實 DeepSeek 改碼會話。畫面在最終文字前顯示推理階段與停止按鈕。與 agent 討論重新連線後的重疊增量及遺失入列回覆，據此補上草稿核對與所有文字切點的回歸測試。
- 用真實 Neo 核心建立的 2,048 回合副本開啟工作台。本機受控供應端送出首段後等待。畫面出現文字時才整頁重載，再次確認只出現一份預覽。在重載後的畫面按停止，原 HTTP 連線實際中止，JSONL 收到 `turn/stopped`。下一筆輸入等到供應端放行結尾才完成。原 6,144 筆提交的位元組前綴一致。
- 在另一個隔離的原 IH Dev 視窗，接續使用者指定的 96 回合專案對話，和原 agent 討論測試退出、停止與收據遺失。第 97 回合有一筆使用者訊息、一筆助理回答及一筆 `turn/end`。來源前綴及七筆既有取消紀錄均保留。原 IH Dev 的診斷另外出現兩次相依 archive/prefix 錯誤，詳見收據。[測試與實測收據](evidence/desktop-2026-12-03.json)

目前 Neo 工作台直接開啟 Neo 會話。舊 IH 長會話的這次對照使用原 IH Dev。工作台可用 `--verify-node` 在隔離環境驗證選定提案的 Node 測試，相關提示、執行限制與實測見[提案測試](proposal-tests.md)。Neo 正式安裝包仍須另外驗收。


## 最新互動與設定

工作台現在支援淺色、深色與跟隨系統。供應商與模型頁提供 API 連線與獨立金鑰管理，Coding Plan 用於訂閱帳號。MCP、語言服務、已安裝的擴充與外部技能目錄列在擴充管理。計畫核准不會執行計畫，也不增加工具權限。單次與固定間隔排程均保留交付收據，主機關閉期間不執行。

請參閱[工作台互動](workbench-interactions.md)、[沙箱與核準範圍](sandbox-and-approval.md)和[35 項原始介面盤點](workbench-ui-inventory.md)。

在輸入框鍵入 `/goal`，或從「＋ → 目標」和「工具 → 會話目標」建立或查看目標。填寫目標後選「建立並開始」。輸入框上方只顯示狀態和目標，可修改文字、暫停、繼續或清除。模型回報成果或受阻，主機核對後停止自動續輪。完成後長條收起。[工作優先順序、用量與重開行為](goal-continuation.md)

## 操作者啟用的 confined snapshot checks（R1）

Desktop workspace host 支援操作者啟動時透過環境變數 `IH_NEO_DESKTOP_CONFINED_SNAPSHOT_CHECKS_FILE` 指向絕對路徑 JSON 檔，針對 pinned committed Git revision 快照啟用受限的 `run_confined_snapshot_check` 工具。它與 unconfined `run_workspace_check` 的 runtime、角色清單、核准與工具名完全分開；未設定時不提供工具，設定但檔案缺失或格式不合法時 host 啟動失敗。schema 與執行政策見 [local-session README](../packages/local-session/README.md) 的 confined snapshot check 章節。此入口只讀 host 程序環境，renderer RPC、模型參數或設定頁都不能開啟或修改，本次也沒有新增 renderer UI 或核准卡。
