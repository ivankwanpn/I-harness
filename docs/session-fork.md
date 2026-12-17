# 會話分支

在 Neo 的會話標題列按「建立會話分支」。預設保留到最近完成的回答。選「在選定的提問之前」會帶入那則提問以前已完成的對話，原提問和可核對的附件放回新會話輸入框。選「到選定回合的回答」則包含該輪答案。產生分支時模型呼叫數為零，下一筆訊息由使用者決定何時送出。[桌面操作](../apps/desktop/src/SessionBranch.jsx) · [實際工作台與 CLI 對照](evidence/session-fork-2026-12-04.json)

子會話在「繼承的對話」可查閱來源問答。已提交的工具請求與結果保留原角色及數值，模型可從已授權快照查閱。每一個來源有獨立的 revision 範圍。子會話產生的輸入、核準、待辦、程序、費用和 Git 提案各自獨立。來源中的圖片在繼承歷史中保留紀錄參照。選定要帶回輸入框的那則提問另保留原始圖片位元組，開啟新會話後可編輯再送出。[歷史快照](../packages/local-session/src/fork-history.mjs) · [來源內查閱](../packages/history-context/src/recall.ts)

## 來源選擇與持久化

工作區先以讀者取得指定的 `revision.digest`。選取必須精確對應使用者輸入或完成事件。有其他回合工作中時，可選擇較早的穩定切點。來源的工具、writer 和進行中的模型請求仍屬原會話。只有完成於切點內的回合進入新會話的模型歷史。帶回的提問只存在視窗記憶體的輸入框，出生紀錄中的本地待執行輸入數為零。任意工具事件的切點可另行設計。[來源選取](../packages/local-session/src/fork-sessions.mjs) · [並行來源與首筆 prompt](../test/integration/session-fork.test.mjs)

新建普通 Neo 會話在出生標頭記載 `historyFork: independent-v1`，表示此工作區可以從其已提交的歷史另建獨立會話。這項設定只描述複製歷史的能力。普通會話的建立及續聊沿用既有 writer 流程。由既有 fork 再分支時，建立端還要提供該來源分支的證明。既有未標示此契約的普通會話繼續提供 history 與 prompt，fork、原地轉換或收養不得透過讀取取得權限。本機工作區只提供新目標建立和原操作的承接。

新分支會把公開操作、來源出生摘要、內容摘要及持有人驗證值寫入**同一筆 JSONL 出生提交**。Desktop 主程序在通知 worker 發布前，先將呼叫者的私人票據以系統提供的 safeStorage 加密保存。重送與斷線重開使用原票據。原操作交付 `ready` 時須能從實體儲存觀察持有人，並保持同一份獨占 writer。第一筆 prompt 可直接承接這份 writer。關閉一份失效收據只會釋放仍由它持有的資源。[持有人與快照](../packages/session-fork/src/index.ts) · [桌面端票據](../apps/desktop/src/fork-client.mjs)

### 切換會話期間的持有權

分支按鈕在開始操作時記住目前選取的會話和這次選取的版號。存放票據、取得獨占 writer 及回覆都有可能比切換會話晚。即使使用者已從 A 去過 C 又回到 A，先前那次選取也不能再取得 writer。版號只判別舊請求，另需驗證原票據。

選到 B 時主機保留 B 的 writer。選到別的會話時，連已建立但尚未選到的 B 也要釋放。已交給執行中回合的 writer 由該回合負責，切換畫面不會停止它。正在關閉的租約不可再轉交。首次釋放失敗時，下一次切換可以重試釋放原租約，不建立第二份持有人。資料和私人票據持續保留。[切換、儲存中斷和重試案例](../apps/desktop/test/fork-selection-race.test.mjs)

## CLI

```powershell
pnpm neo fork --workspace C:/work/app --session design --before-input question-2 --ticket D:/Private/branch.ticket --json
pnpm neo fork --workspace C:/work/app --recover --ticket D:/Private/branch.ticket --json
```

`--through-input ID` 選定一個已完成的回答。省略切點會選最近完成的回答。另一個 `--ticket` 路徑可代表另一個獨立分支。從既有分支再開新分支時，`--source-ticket` 指向來源的私人票據。CLI 的票據使用本機檔案權限，請把它放在自己的私人目錄。對該子會話執行 `history --json` 可查看合併後的訊息；`history --events` 回傳子會話本地的原生提交。輸入與輸出 token 的計數從子會話自己的模型請求開始。

## 參考項目的差異

2026-12-04 直接核對五個上游 GitHub 預設分支與相應實作。以下每一項對應不同的產品決定。

| 專案 | 上游實際行為 | Neo 的取捨 |
|---|---|---|
| ZCode | 穩定來源選取和新身分規劃完成後，以一次 store 交易發布 bundle。側聊只保留已落盤的使用者輸入，可排除生成中的助理與工具增量、佇列及阻塞狀態。一般 stable fork 對模型、規則及 Goal 快照另有自己的繼承政策。[交易邊界](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/core/src/runtime/session-fork-commit/CONTRACT.md) · [側聊](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/core/src/runtime/methods/session-fork.ts#L50) | 一次發布子會話，把複製的歷史和新工作區的實際執行分開。 |
| DSH | `buildForkSeed` 複製包含所選 seq 的前綴，加入 end-seed，並在子序列以 forked 結算未完成的尾端。普通 fork 與委派子代理分開建模，普通 fork 不永久保存 creator 關係。側聊有自己的來源規則。[種子建構](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/core/session/src/fork.ts#L24) · [普通分支決定](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/.agents/notes/implemented/architecture/2026-10-23-independent-session-forks.md) | 一般分支獨立出現在會話清單。來源座標只用於核對快照，沒有父程序控制或子代理生命週期。 |
| OpenCode | 一般整段分支開啟空白輸入框；從提問分支使用 before 邊界，選中文字回到輸入框。資料投影對 before 使用嚴格小於、對 through 使用小於等於，並篩除進行中的 shell 等投影。[介面](https://github.com/anomalyco/opencode/blob/c19affec88e088670dfcb60da01168a28ca16ca7/packages/app/src/session/fork.ts#L27) · [資料投影](https://github.com/anomalyco/opencode/blob/c19affec88e088670dfcb60da01168a28ca16ca7/packages/core/src/session/projector.ts#L133) | 工作台直接提供 before 與 through，帶回的提問保持未送出。 |
| Pi | 互動 fork 預設取所選 user entry 的父節點，回傳所選文字；at 模式保留所選節點。SessionManager 複製從 root 到 leaf 的路徑，支線外的訊息不會混入。替換進行中的 runtime 另有 teardown 行為。[互動操作](https://github.com/earendil-works/pi/blob/203feefb97725c489576acdab3669b173778442d/packages/coding-agent/src/core/agent-session-runtime.ts#L288) · [JSONL 路徑](https://github.com/earendil-works/pi/blob/203feefb97725c489576acdab3669b173778442d/packages/coding-agent/src/core/session-manager.ts#L1671) | 保留被選中的對話路徑，來源前景工作由原會話繼續。 |
| Codex | `lastTurnId` 是包含該回合的邊界，指定的回合須已結束。另有實驗性 `beforeTurnId`。整段 fork 可把活躍尾端在新歷史中標為中斷，分頁儲存可按參照繼承歷史。[協議](https://github.com/openai/codex/blob/8e5955ebab2f6a9d8a7d531cd2791d478d44b5ac/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L592) · [分頁及中斷驗收](https://github.com/openai/codex/blob/8e5955ebab2f6a9d8a7d531cd2791d478d44b5ac/codex-rs/app-server/tests/suite/v2/thread_fork.rs#L1930) | 使用核對過的穩定事件當切點。可獨立重開的內容先物化在出生紀錄，大型歷史的參照式儲存另有實作空間。 |

從來源返回既有分支、核對分支切點或查回委派審閱，可參閱[會話關係](./session-relations.md)。
