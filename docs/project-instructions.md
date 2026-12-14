# 專案指引

一般模型回合的首個請求會依序加入全域偏好與工作區根目錄指引。實際送出的前綴在工具往返期間維持不變，下一筆輸入才重新讀取。沒有全域檔案或檔案只有空白時，原有的專案前綴維持不變。

Desktop 的「工具 → 上下文 → 查看生效的指令來源」和 CLI 的 `ih-neo instructions --workspace DIR --session ID --path src/main.ts --json` 可離線預覽目前的來源、範圍、文字與截短狀態。路徑以斜線結尾代表目錄。預覽依指定路徑重新查找，無法預測下一個模型請求還有多少空間。核對最近的實際派送時，可看 Desktop 的最近模型請求紀錄或 CLI 的 `project/instructions` 事件。[選取套件](../packages/project-instructions/src/index.ts) · [工作台](../apps/desktop/src/ProjectInstructions.jsx)

## 來源與適用範圍

- 全域偏好只讀 Neo 設定目錄的 `AGENTS.md`。主機可指定 `home`，預設依 `IH_NEO_HOME` 或 `~/.ih-neo` 決定。來源一律標為 `<global>` 和 `$IH_NEO_HOME/AGENTS.md`，不展開實際家目錄。只接受一般檔案，略過符號連結及有多個硬連結的檔案，不向上搜尋或嘗試其他檔名。[全域讀取](../packages/local-session/src/user-instructions.mjs)
- 專案指引在每個適用目錄依序尋找 `AGENTS.override.md`、`AGENTS.md` 和 `CLAUDE.md`，採用第一份非空文字。由外至內排列，較深目錄的規則適用於該子樹。工作樹由受限的檔案讀取器查找，Git 提案依工具收據的 commit 查找，涵蓋移動的來源和目的目錄。
- 若 Neo 設定目錄就是工作區根目錄，該檔只按專案規則選取。若設定目錄是工作區的子目錄，例如 `state/`，工作樹的 `state/AGENTS.md` 只作全域來源。預覽及工具觸及 `state/note.txt` 時仍可選取同層的其他專案指引。Git 提案快照中的同名路徑有獨立的版本與內容。

## 哪一筆請求會收到指引

全域與根目錄指引合成一個工作區提供的使用者上下文區塊，與使用者原文分開傳輸，保持原文、工具定義及原生續接索引。**所選前景模型會收到送出的指引文字**，請勿在全域檔案放入不希望傳給模型的內容。指引無法改變選模、工具、執行權限或核準政策。「每次操作都詢問」仍可載入全域偏好，專案檔則須經逐次核準才讀取。旁問只使用自己的前景快照。[模型轉接](../packages/ih-text-model/src/index.ts) · [本機組裝](../packages/local-session/src/project-instructions.mjs)

成功的 `read_file`、`list_directory`、`create_file`、`edit_file` 和 `apply_patch` 觸及子目錄時，對應指引會送往**下一個原本就要執行的模型步驟**。第一次直接寫入新目錄依原本語意完成，模型在該次結果中看見當地規則。需要在編輯前確認規則時，先讀目標檔或目錄中的指引。同批及可見歷史中已帶過的相同內容會去重，已變更或移除的來源會呈現更新。查找失敗或使用者取消時，已完成的檔案操作仍保有自己的原始收據。[一次核準、一次提交](../test/integration/project-instruction-policy.test.mjs) · [提案移動與收據核對](../apps/cli/test/project-instructions.test.mjs)

## 文字與傳輸限制

每次查找的文字預算預設 **32 KiB**，可用 `IH_NEO_INSTRUCTION_BYTES` 調整。設為 **0** 會停用全域與專案自動載入。較近的專案指引優先取得預算，全域偏好只用剩餘額度。UTF-8 截短保留完整字元。單一來源預設至多 1 MiB，文字預算超過此值時來源上限隨之提高。檔案過大、讀取失敗或版本變動時會留下狀態。[讀取與預算測試](../packages/project-instructions/test/discovery.test.mjs)

`--request-bytes`（`maxRequestBytes`）限制整份原生請求。首個請求依序量測下列候選，略過重複選項，只派送第一個可容納的版本。

1. 全域偏好與專案指引組成的完整前綴。
2. 僅保留原有的專案前綴。此時派送通知只列出專案來源。
3. 省略整個前綴。通知標為 `request-budget`，省略的來源標為 `omitted`，傳輸文字為 0 bytes。

量測本身不會呼叫遠端模型。無法量測或連原始請求也無法在可用的歷史調整後符合上限時，核心會阻止派送。續接時可省略本次新增的工具指引，已送出的前綴保持固定。[請求預算](../packages/local-session/test/project-instructions.test.mjs) · [全域與專案組合測試](../packages/local-session/test/global-instructions.test.mjs)

## 重播與儲存

自動加入的全域文字只用在主回合前綴，來源通知只含中繼資料。工具結果的 `modelContext`、會話日誌及由日誌產生的摘要請求不會自動附上這份文字。若明確讀取工作區內的檔案，或使用者、模型自行引用內容，這些文字仍可能隨工具結果或對話保存並進入摘要。既有日誌不會被改寫。

新建的 Neo 工具會話使用[格式 0](session-format.md) 的應用層修訂 3，在成功工具結果旁邊可以保存 JSON 格式的 `modelContext`。操作本身的 `content` 保留原始字串，原生 Git 收據仍能逐欄核對。模型見到的是帶補充上下文的投影，工具結果需分頁時也能帶上來源。既有 schema 2 會話繼續在原格式中讀寫，補充文字只在當次工具往返提供。無需改寫舊日誌。僅認識 schema 2 的舊版讀者無法開啟新建的 schema 3 會話。此處 schema 與底層 commit-log generation 各自獨立。[日誌轉接](../packages/commit-log-journal/src/index.ts) · [舊格式實測](../test/integration/project-instruction-policy.test.mjs)

## 參考實作

| 專案 | 核對到的行為 |
|---|---|
| DSH | 初始規則經 `agent/pre-step` 進入上下文。只有成功的 read、write、edit 結果才產生路徑觀察，待下一個正常步驟交付。空佇列不會因指引而單獨呼叫模型。同層多份候選可載入，依內容去重，另有 local overlay 與各指令鏈的位元組預算。[事件掛載](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/context/agent-instructions/src/index.ts#L322) · [同層規則與預算](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/context/agent-instructions/src/config.ts#L19) |
| ZCode | 預設優先檔為 `AGENTS.md`，從目前目錄向專案根取最近匹配，再合併已設定的使用者來源。請求組裝產生 `meta_user` 區段，標示 `dynamic`，並保留來源、讀取位元組及截短狀態。[目錄選擇](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/adapters/src/context/index.ts#L235) · [請求上下文](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/core/src/context/sections/request-user-context.ts#L26) |
| Pi | coding-agent 每層依序尋找 override、AGENTS 及 CLAUDE 候選，合併祖先目錄與全域來源，處理 worktree 遮蔽及重複載入。p2 的規則選取另有實作。[coding-agent](https://github.com/earendil-works/pi/blob/0ae0abb12b3859164f626510537d14c495b26763/packages/coding-agent/src/core/resource-loader.ts#L214) · [p2](https://github.com/earendil-works/pi/blob/0ae0abb12b3859164f626510537d14c495b26763/apps/p2/plugins/prompt/context-files.ts#L102) |
| OpenCode | 初始來源包含設定及祖先目錄。讀檔工具在取得實際目標後發現更深的指引；可用 CLAUDE 檔作後備。更新可以呈現差異或完整替換。[讀檔工具](https://github.com/anomalyco/opencode/blob/2ed060d64b55062e3a52c5dcbdcf619f49903871/packages/core/src/tool/plugin/read.ts#L164) · [發現與差異](https://github.com/anomalyco/opencode/blob/2ed060d64b55062e3a52c5dcbdcf619f49903871/packages/core/src/instruction-discovery.ts#L127) |
| Codex 0.177.4 | 全域來源排在專案檔之前，`project_doc_max_bytes` 只計專案檔。Neo 同樣保留專案文字的優先額度，再以剩餘額度限制全域文字。[來源順序](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/agents_md_tests.rs#L1546) · [專案預算](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/agents_md_tests.rs#L1155) |

Neo 借用 DSH 的事件時機、Pi 的同層選取，以及 ZCode 區分上下文來源的方式。原 IH 指引套件公開入口要求持續存在的檔案觀察 owner 和對應的寫入週期。Neo 的工作樹與固定 Git revision 共用一個注入式 reader，因此在此倉庫建立新的獨立套件。正常驗收同時檢查實際傳輸的內容、一次核準、原始 Git 收據，以及冷重開的歷史。[套件入口](../packages/project-instructions/README.md) · [實際驗收](evidence/project-instructions-2026-12-04.json)
