# 在多個對話之間工作

在回答、檔案或分頁上按右鍵，或直接點開報告與網頁，詳見[從回答開啟文件與網頁](workbench-documents.md)。

以 [v0.2.2-neo-rc.2](releases/v0.2.2-neo-rc.2.md) 的桌面工作台為起點。這次比較的是完成一件事的操作步驟，包括中途改主意或暫時離開後能否接手。以下是本機檢閱的版本與操作依據。[原有介面盤點](workbench-ui-inventory.md)保留各階段紀錄。

## 先找要處理的事

按 **Ctrl+K** 或點標題列的放大鏡。在同一個面板輸入操作名稱、對話標題或檔名。用方向鍵選取、Enter 開啟，Esc 關閉。預設優先列出本視窗最近實際開過的其他對話。背景工作完成不會擠走上一個到訪的位置。輸入查詢後也能轉去搜尋對話原文。

| 要做的事 | 操作 |
| --- | --- |
| 只找操作 | Ctrl+Shift+P 或在「全部」輸入 `>` |
| 切換對話 | Ctrl+Shift+K 或輸入 `#`。可按專案名和對話名稱找。 |
| 找目前工作區的檔案 | Ctrl+P 或輸入 `@`。選取目錄會進入下一層。 |
| 看當前視窗可用的快速鍵 | Ctrl+/，也可點選面板右側的鍵盤圖示。 |
| 新增對話、聚焦輸入框、選擇模型 | Ctrl+N、Ctrl+L、Ctrl+M |
| 搜尋目前對話、搜尋所有對話 | Ctrl+F、Ctrl+Shift+F |
| 返回剛才開啟的對話、再前進 | Ctrl+[、Ctrl+]。允許跨已加入的工作區返回。 |
| 上一個或下一個對話 | Ctrl+Shift+[ 或 Ctrl+Shift+]，依工作區清單順序移動。 |
| 上一則或下一則提問 | Ctrl+Alt+[ 或 Ctrl+Alt+]。自動續輪與隊友通知不計入使用者提問。 |
| 跳到待處理的對話 | Ctrl+Shift+J 或左側的待處理計數。 |
| 切換左側欄、開啟設定 | Ctrl+B、Ctrl+, |
| 從已有的工具入口開啟檢閱、瀏覽器、終端機、檔案樹 | Ctrl+Alt+R、Ctrl+Alt+B、Ctrl+Alt+T、Ctrl+Alt+P |

終端機、側邊對話、獨立對話框與輸入法組字保留各自按鍵。在差異檢閱器內按 Ctrl+F 會查詢差異。舊版搜尋欄仍可篩選側欄清單。

**有工作在等待**　側欄區分待回應、仍執行中與未讀結果。收合的專案仍能看到計數。切到對話後，只有視窗聚焦且對應內容捲進可視範圍，才會清掉該次未讀提醒。這些提示以目前視窗收到的通知為準。重啟不將舊紀錄一律當成未讀。

**同名對話**　同一專案內有多個相同標題時，側欄會顯示來源資料夾或會話 ID 的短片段。快速開啟也能用這個提示辨認對話。原始標題和排序不變。

**切換工作**　主對話、側聊和閱讀位置各自保留在目前視窗。切回仍在執行的對話後，回合計時從原來的開始點延續。計時只表示經過的時間。工具有未回覆的要求時，狀態列會指出正在等哪類結果。主回合結束時，若仍有可核對的子代理或背景工作，點狀態列的摘要即可開啟進度浮窗。關閉浮窗不會停止工作。

**編輯設定**　正在改模型連線、設定代審模型或編寫新排程時，只有切換操作會丟棄改動才會提示。按 Esc 可留在原處。快速開啟不會讀取或記錄密碼欄內容。請在關閉程式前自行儲存修改。

**恢復受阻的目標**　按一次「恢復目標」後，即使上一輪同時送來結算通知，工作台仍會核對最新狀態。只有原會話和目標修訂仍一致、授權有效、沒有其他執行者接手且未達使用者指定的停止門檻，才會接續原目標。

**查看目標**　單獨送出 `/goal` 查詢狀態。詳情開啟後，按 Esc 即可回到輸入框。若查詢期間已另打文字或附上檔案，它們會保留。帶有目標內容的指令遇到狀態尚未讀取完成時，會保留在輸入框讓你再送出。這裡參考了 [DSH 保留原指令範圍的做法](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-commands/src/client/popup.ts)，Neo 另核對是否仍是當時送出的同一份草稿。

## 提示詞、引導和排隊

- 在空白輸入框按 ↑ 回看本對話已載入、已開始處理的人類提示詞。↓ 越過最新一則或按 Esc 回到原稿，直接修改就能繼續編輯。回叫只帶文字，附件、模型與授權不會一起套用。
- 回合進行時，文字、圖片或圖文按 Enter 沿用偏好的「排隊」或「引導」。Ctrl+Enter 只對本次採用另一種方式，明確的指令優先。引導使用目前回合的模型；排隊使用輸入框選定的模型。若該模型不支援圖片，不會自行改送另一種方式。含引用的訊息不能引導，影片須等目前回合結束。
- 選「取回編輯」會撤下指定的純文字訊息，放回輸入框。修改後要自己送出，重新送出的訊息排到隊尾。若工作已經開始，撤回不會停止執行中的工作。帶附件、內部通知或來源無法核對的訊息不提供取回。
- 在模型旁點星號可加入常用。模型選單空白搜尋會先列常用及最近手動選用的五項。兩者重複只列一次。搜尋時按連線分組。同名模型可用連線和識別碼區分。清單排序不改動會話現在使用的模型或推理強度。
- 選取單則提問或最終回覆的部分文字，就能引用至草稿。一般可寫工作區可以從主對話選取文字後選「在側邊追問」。新分頁先放入原對話引用和節錄，由你輸入問題再送出。從提問建立分支時，分支從該提問之前開始，完整提問可在新對話中編輯。兩個對話仍使用同一資料夾。
- 排隊中的內容會留在佇列。輪到它時，提問和答案會一起顯示。撤回的原文收在「已取消排隊」中，仍可展開查閱。即使前一輪有許多工具紀錄，也能在重新開啟後辨認下一輪的提問。
- 在同一視窗切換可保留尚未送出的側聊。關閉程式會清掉記憶體中的閱讀位置、其他對話的草稿和附件。重開主對話的文字草稿時，若原來有未保留的附件或引用，會提醒你重新加入。這項提醒只記錄有無遺漏。文字草稿的保留範圍見[工作台互動](workbench-interactions.md)。

## 從工作過程查看實際操作

開啟程式化工具（PTC）時，模型可在一段程式中依序或平行使用多個工具。點開「工作過程」就能看見操作摘要。再點一列看各項操作的先後、狀態與程式輸出。需要核對程式碼時，可再展開「原始資料」。

| 看到的摘要 | 怎麼讀 |
| --- | --- |
| 讀取檔案 · README.md | 這次只讀一份檔案。檔名來自實際工具參數。 |
| 讀取檔案 ×2 | 有兩次讀取。可能是同一檔案的不同段落。 |
| 搜尋先前輸出 · 讀取會話目標 | 這一列含兩種操作。寬欄最多列三種，窄欄最多兩種。後面的 +N 是其餘呼叫次數。 |
| 執行終端指令 · 執行月結日檢查 | 後半段是模型寫的用途。實際命令的首行留在展開明細，避免在收合列自動帶出參數。 |
| 標記目標完成 · 讀取會話目標 | 同一段程式先提交完成操作，再讀回目標。是否成功要看右側狀態。 |

等待核准時顯示待決操作。真正開始後，狀態列顯示最近派送的工具。平行執行時，先派出的工作可能還沒結束。沒有子工具紀錄時只用程式用途或中性標題，畫面不會根據程式文字猜測做過什麼。

收到結果後，以保存的呼叫紀錄更新同一列。即使程式自行處理了工具錯誤，仍會看到該項失敗或「部分未完成」。右側時間包含排隊與等候核准。超過 40 次呼叫時，明細顯示首尾各 20 次，摘要的次數與狀態仍涵蓋全部。查看歷史不會再次執行工具。

對照了 [DSH 的同類活動與次數](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-tool/src/client/tool/components/ProgramCallRow.tsx#L73)、[ZCode 的命令摘要](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/ToolCallBlocks/renderers/execute.tsx#L269)和 [OpenCode 2 的程式子列](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/crates/session-view/src/turns/codemode.rs#L38)。Neo 保留一段程式一列，混合操作直接列出不同名稱，核准、檔案檢閱、計時和輸出都沿用原本的呼叫紀錄。

## 閱讀、查證與追問

Ctrl+F 搜尋目前會話的已儲存原文。點選結果後，用 F3 或 Shift+F3 逐次移動，Esc 返回搜尋結果。不同位置的同一個字串可分別定位。當 Markdown 呈現後無法核對精確選區時，仍能看到原訊息的位置。查詢和選取位置留在視窗記憶體。

長對話的結果清單可獨立捲動，搜尋詞和範圍保持可見。相同短句可透過該則訊息開頭的標題分辨。清單中按 Home 或 End 跳到已載入的第一或最後一筆，再按 Ctrl+F 可直接修改查詢。在命中片段按 F3 到達目前清單邊界時，如果還有更多結果，會核對原紀錄和文字位置再載入下一批。

切換前若在頁尾，回來時繼續跟隨最新內容。往上閱讀後切換，會回到原來的段落。主對話太長、位置超過可以直接載入的區段時，選「回到上次閱讀位置」打開原文。側聊僅在已載入或可補一頁的範圍內復位。

檔案預覽、命令輸出、完整工具輸出與手動終端機支援將選取的內容加入草稿。確認後會建立一份文字引用。能核對來源時顯示路徑和行號，從半途開始的片段可能只顯示位元組位置。送出前可檢視或移除。模型按需讀取附件，加入草稿不會執行命令。

**目前檔案和當時變更有不同入口。** 回覆中的 Markdown 相對路徑，例如 `[第 2 行](README.md#L2)`、`[實作](src/main.ts:42:5)`，點選後在右側預覽目前來源。行、欄從 1 起算，支援 `#L2-L6` 和 `:2-6`。檔案內按 Ctrl+F 只搜尋已載入文字。需要繼續讀頁時會保留版本核對。可從工具列複製相對路徑，選取時可複製對應位置。

工具結果裡有核實過的檔名時，點選可檢閱該回合紀錄的修改。檢閱差異時，按工具列的上／下一處變更可循序檢查多個修改區段。搜尋可找到目前預覽省略的中段。原始程序沒有交回的部分仍然無法搜尋。

**從差異追問。** 檢閱單一檔案時，選文字再按「加入草稿」，或在搜尋後按「將符合的整行加入草稿」。預覽可以核對原文、檔名、可定位的舊行號與新行號，以及可取得的版本。選取哪一段就帶入哪一段，跨行用換行分開。保留選中的 `+` 和 `-`。若跨過預覽省略區，請先逐段瀏覽。翻頁會清除舊選取。查看歷史差異時，引用取自當時的差異，之後再改同一檔案也不影響草稿。

**辨認右側分頁。** 同名檔案會多顯示足以區別的上層目錄。開啟多個回合的變更時，標題前的 `#` 是該回合的起始紀錄編號。重排分頁後編號不變。將指標停在標題上或從溢位清單查看完整路徑。聚焦分頁列後可用左右鍵切換、Delete 關閉。焦點在右側欄時，Ctrl+Shift+T 可重開最近關閉且能復原的分頁。終端機保留自己的按鍵。

在手動終端機按 **Ctrl+Shift+F** 可搜尋目前畫面和保留的捲動紀錄。Enter 往前找，Shift+Enter 往後找，Esc 回到終端。原本的 Ctrl+F 仍交給終端內的程式。搜尋不會再執行命令。

## 流程對照與決策

| 使用情境 | RC.2 的摩擦點 | 參考行為 | Neo 的處理 |
| --- | --- | --- | --- |
| 正在打字，想找操作或切對話 | 側欄、檔案樹及工具選單要分開找 | [ZCode 4.0.0 命令中心](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/docs/ui/command-center-cmd-k.md)、[DSH 快速鍵](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-shortcuts/README.md)、[OpenCode 2.6.6 的按鍵作用域](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/apps/desktop/src/shell/input/shortcuts.rs) | 一個可搜尋的操作面板，沿用原控制器。保留終端機的按鍵。 |
| 想改上一句或正在排隊的內容 | 手動複製。取消排隊可能誤停恰好啟動的回合。 | [ZCode 排隊編輯](https://zcode.z.ai/cn/docs/edit-history)、[DSH 佇列驗證](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-conversation/tests/queue-dock.client.spec.tsx)、[OpenCode 輸入歷史](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/crates/opencode-ui/src/prompt_history.rs) | 以原入列序號核對尚未開始的項目。取回編輯與停止回合各自獨立。 |
| 同時開幾項工作 | 原有標記在選取時清除，背景執行狀態和目前對話不同步 | [DSH 可見後確認](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-session-status/src/client/acknowledge.ts)、[OpenCode 未讀跳轉](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/apps/desktop/src/shell/tabs/navigation.rs)、[ZCode 任務管理](https://zcode.z.ai/cn/docs/task-management) | 保留對話原順序，按工作區、對話和建立身分核對狀態。 |
| 回到較早的答案 | 重新掛載會回到底部，搜尋命中後須重輸查詢 | [ZCode 閱讀記憶](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/lib/chatSessionScrollMemory.ts)、[DSH 可視區](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-chat/src/client/chat/use-chat-viewport.ts)、[OpenCode 逐則尋路](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/history/src/message_nav/mod.rs) | 以顯示列和相對位置定位。查看歷史不啟動模型。 |
| 切換多條同名模型連線 | 找常用模型時每次重搜 | [OpenCode 選擇器偏好](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/crates/opencode-pickers/src/prefs.rs)、[DSH 模型選擇](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-model-selection/src/client/ModelSelect.tsx) | 儲存公開路由識別，顯示前與當前可用清單核對。 |
| 想把某幾行交給代理 | 需先複製文字再補檔名與位置 | [ZCode 行級評論](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/docs/ui/code-comment-viewer.md)、[DSH 引用測試](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-reference/tests/context-menu.client.spec.ts)、[OpenCode 檔案評論](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/annotations/src/line_comments/cards.rs) | 沿用文字引用。僅在明確加入時保存已選內容。 |
| 對照長差異 | 需逐頁閱讀才能找到下一處修改 | [ZCode 差異搜尋](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/GitPane/fileChangeFindSearch.ts)、[OpenCode 程式碼搜尋](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/crates/opencode-code-view/src/find_bar.rs) | 先定位傳入的完整差異，再渲染命中附近的有限行數。 |
| 回到上一件工作 | 清單依活動時間排序，背景更新會改變順序 | [ZCode 導覽歷史](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/lib/taskNavigationHistory.ts)、[OpenCode 往返](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/apps/desktop/src/shell/nav/history.rs) | 只有成功開啟的主對話會成為到訪紀錄。 |
| 補充特定段落 | 需自行複製片段和尋找分支點 | [ZCode 側聊](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/docs/ui/conversation-selection-side-chat.md)、[DSH 選取文字](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-chat/src/client/chat/text-selection.ts)、[OpenCode 從訊息分支](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/apps/desktop/src/session/timeline/fork.rs) | 選取只建立可檢閱的引用，分支沿用原有來源身分與送出流程。 |
| 找答案引用的程式碼 | 相對連結原本開啟空白目標，桌面不允許另開任意頁面 | [DSH 文件定位](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-sidebar-documentpreview/src/client/TextPreview.tsx)、[OpenCode 路徑](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/files/src/links/parse.rs) | 工作區相對路徑用現有預覽，其他協定與工作區外檔案沒有新增權限。 |
| 查終端機出錯那行 | 只能手動捲動 | [OpenCode 終端搜尋](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/terminal-surface/src/find.rs)、[DSH 終端測試](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-sidebar-terminal/tests/terminal-body.client.spec.tsx) | 使用 [xterm 搜尋擴充](https://github.com/xtermjs/xterm.js/tree/5.5.0/addons/addon-search) 處理折行和字元寬度。程式搜尋不觸發手動引用。 |
| 有數個工作仍在執行 | 正在執行工具的提示缺少等候對象，主回合結束不代表所有工作已結束 | [DSH 回合狀態](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-chat/src/client/chat/RunningStatus.tsx)、[OpenCode 執行狀態](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/crates/session-view/src/run_state.rs) | 回合時間和背景工作用不同資料，進度與團隊共用計數規則。 |
| 再次開啟未送出的內容 | 主對話能復原文字，關閉程式可能遺失附件而沒有提示 | [DSH 草稿附件生命週期](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-conversation/tests/draft-attachment-retention.client.spec.ts) | 同一視窗保留草稿。重開時保留「有附件遺漏」的提示，直到補回、關閉提醒、清空或送出。 |
| 檢查同一檔案的兩次變更 | 兩個分頁的標題看不出是不同修改。整段複製易夾雜行號。 | [DSH 同名工作區的區分方式](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-workspace/tests/path-suffix.client.spec.ts)、[ZCode 側欄分頁](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/app-shell/SidePaneTabTrigger.tsx)、[OpenCode 最近關閉的分頁](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/apps/desktop/src/shell/tabs/recently_closed.rs) | 檔名衝突時顯示必要目錄。以 Neo 已有的起始紀錄區分同一檔案的歷史修改。截取時排除行號欄，對照當時的文字。 |
| 目標受阻後按恢復 | 前一輪剛結算時，較晚的讀取可能令本次點擊失效 | [ZCode 恢復時保留原修訂](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/SessionPane.tsx) | 等重疊讀取交回最新狀態，仍以原修訂核對。改目標、暫停或達限時不沿用舊的啟動要求。 |

以上對照採用固定版本的原始碼、互動測試與公開文件。沒有把其他產品的測試結果計為 Neo 的驗收結果。

長對話另外核對 [ZCode 同一段落中的位置](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/ui/src/v4/conversationFindIndex.ts)、[OpenCode 搜尋計數和預覽](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/find/src/view.rs)、[OpenCode 尚未取齊結果的處理](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/desktop/features/find/src/machine.rs) 與 [DSH 記錄索引](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/client/ui-trajectory/src/client/trajectory-search-index.ts)。Neo 的搜尋內容沿用公開段落，沒有把其他回合的文字拿來當作結果標題。

## 重現桌面驗收

[桌面驗收程式](../audit/check-workbench-ui.mjs)在指定的測試位置建立合成工作區與獨立應用程式資料。使用本機模型替身，僅測試桌面行為與實際發送的請求。輸出 `report.json` 含各流程收據。傳入已解壓的免安裝資料夾即可比較開發版和打包版。

```powershell
node audit/check-workbench-ui.mjs "$QaDirectory" "$Runtime" "$PortableFolder" --only=ux
node audit/check-workbench-ui.mjs "$QaDirectory" "$Runtime" "$PortableFolder" --only=ptc,ux-program
```

| 情境 | 可觀察結果 |
| --- | --- |
| [對話、設定與重開](../audit/workbench-ui/ux-navigation-native.cjs) | 三種語言、窄窗、選取追問、保留未儲存編輯。重開不會重送。 |
| [工作區往返](../audit/workbench-ui/ux-visit-native.cjs) | 草稿留在原對話。分支可編輯原始斜線文字，不會自行啟用目標。 |
| [長對話搜尋](../audit/workbench-ui/ux-history-native.cjs) | 用 410 個回合、1,230 筆事件和同名的另一個對話，驗證跨頁下一筆、回到清單、原稿及重開後的日誌摘要。 |
| [排隊與引導](../audit/workbench-ui/ux-queue-native.cjs) | 核對送出的內容順序、撤回及計時。另用[跨頁測試](../apps/desktop/test/queue-display-page.test.mjs)檢查大量工具紀錄。 |
| [閱讀與未讀](../audit/workbench-ui/ux-reading-native.cjs) | 往返後量度同一段落的偏移量。可用 `IH_NEO_QA_READING_WINDOW=cover` 讓第二個測試視窗遮住再離開。 |
| [檢閱、搜尋與引用](../audit/workbench-ui/ux-review-native.cjs) | 驗證 1,100 列明細的兩次變更，對照歷史版本、行號和引用正文。 |
| [終端機](../audit/workbench-ui/ux-terminal-native.cjs) | 執行測試命令後搜尋輸出並引用。搜尋動作不能把文字寫回終端機。 |
| [程式內的操作](../audit/workbench-ui/ptc-native.cjs) | 驗證核准前後、重複與混合操作、失敗、純計算及停用後重載的顯示。 |
| [執行中與目標續輪](../audit/workbench-ui/ux-program-native.cjs) | 用測試工作區的命令核對派送與收據。檢查三種介面語言，再核對一次自動續輪的搜尋、讀檔和結案回讀。 |
