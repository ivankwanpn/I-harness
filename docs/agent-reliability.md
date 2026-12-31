# 長回合驗證 · Long-running Agent Reliability

## RC.12 · 縮減後的 Team 完成通知

在已安裝鎖定依賴的工作樹使用 Node 24 執行：

```sh
node scripts/test-env.mjs node node_modules/vitest/vitest.mjs run --no-cache --minWorkers=1 --maxWorkers=1 packages/local-session/test/teammates-delivery.test.mjs apps/desktop/test/teammates-notice-interruption.test.mjs
```

合成長回合採用真正的 Session Core、縮減和模型呈現流程，模型與工具均為本機夾具。在一次 detached 縮減後送入五筆不同的完成通知。應確認引導全文可見、只啟動一個主回合、七次合成模型步驟、五個等待喚醒均取消。再取結束時尚未取消的紀錄模擬冷啟動，仍須能分辨五筆已呈現訊息。不要以實際使用者的對話建立測試檔。

另測缺少縮減紀錄、非唯一讀數、投影邊界、路由或內容不符、只看過部分名單及未完成的後續步驟等反例。只有能驗證其完整呈現的通知才可退列。這是避免不必要的喚醒，不是保證模型讀懂了報告，也不是保證某個 Token 節省比例。

**English.** In a synthetic session with a real detached cut, five later Team completions should be visible in the lead's requests without starting five more turns. The live and restored paths must agree. A retry, partial report or unverifiable presentation must leave the notification available. These tests use local fixtures, not a paid model.

## RC.11 · 混合回查與實際驗收入口

在安裝鎖定依賴的 RC.11 工作樹執行 `node --no-experimental-sqlite packages/local-session/test/agent-reliability.mjs --mixed`。對照 RC.10 時，在對應提交 `2f996913` 的獨立工作樹中只複製該測試，另加 `--rc10`；基準旗標只用於驗證舊結果。原始不帶旗標的案例仍測試單純回查。

| 固定 50 步、46 次重疊回查，每次混入一批讀取 | RC.10 | RC.11 |
| --- | ---: | ---: |
| 批量讀取成功 | 46 | 46 |
| 針對重複證據的提醒 | 0 | 3 |
| 純文字重設／保留引導／交接 | 2 / 2 / 2 | 2 / 2 / 2 |
| 歷史工具成功 | 3 | 3 |
| 啟動器收到呼叫／預先抑制 | 2 / 2 | 2 / 2 |

工作流程刻意忽略提醒並走完全部步驟。這裡量的是可辨識性，不是模型一定提早停止，更不是 Token 或帳單節省。另有合成 167 批、980 次分頁查詢的正反回歸，刻意交替大量查閱、清單和工具效果，分別驗證重疊、新頁、新來源及改向後的重設；不含私人工作紀錄。

免安裝驗收使用新的空白輸出目錄（須在倉庫與測試產品以外），不需要舊 Gateway：

```sh
node audit/check-active-turn-context.mjs --portable PATH_TO_EXTRACTED_APP --out QA_DIR
node audit/check-context-meter-ui.mjs --portable PATH_TO_EXTRACTED_APP --out QA_DIR
```

第一個命令核對收據清單、實際 Node 與 CLI，預設跑五條協議；CI 使用 `--route chat` 作快速驗收。第二個命令使用獨立副本及本機合成對端，從真實控制項展開詳細量測後核對草稿、完成及冷啟動。原始測試和實際啟動測試不可互代。

**English.** The mixed scenario injects one fixed batch read per historical lookup. Its schedule does not change when a reminder is delivered. Use the commands above to validate the bundled CLI and the actual disclosure UI with a separate QA directory. Neither a reminder nor the calibrated byte count measures API savings.

## 離線重現

在安裝鎖定依賴的 RC.10 目錄執行 `node --no-experimental-sqlite packages/local-session/test/agent-reliability.mjs`。對照組使用獨立的 RC.9 worktree（`af0c46af904a799100efb7058cd5d9f0c4345375`），安裝該提交的鎖定依賴，只複製上述測試腳本至相同位置，再從該目錄執行同一命令並加 `--rc9`。不要覆蓋使用中的安裝、會話庫或相依項目。

兩組均使用 Node 24.22.3。測試使用真正的核心、歷史選取、PTC 排程、QuickJS 和回合讀取器；會話日誌在記憶體中。48 個合成舊回合後進行 50 個固定模型步驟。四個合成命令的第二個起回傳模擬 `EACCES`，並不建立 Shell。中途加入一筆人類引導，進行歷史回查，46 次變動參數取得高度重疊的分頁，再查詢本回合證據。沒有真實供應商、私人診斷或付費請求。

| 指標 | RC.9 | RC.10 |
| --- | ---: | ---: |
| 模擬啟動器收到呼叫 / 預先抑制 | 4 / 0 | 2 / 2 |
| 兩個已完成歷史工具及當前證據工具成功 | 0 / 3 | 3 / 3 |
| 重複證據提醒 | 0 | 3 |
| 新的 detached 投影 | 15 | 2 |
| 投影保有最新引導 | 15 / 15 | 2 / 2 |
| 有額外交接的投影 | 0 | 2 |
| 首步選入舊歷史（bytes） | 199,422 | 199,422 |
| 首次縮減後的舊歷史（bytes） | 199,422 | 99,711 |
| 最大訊息陣列（bytes） | 212,601 | 212,623 |
| 50 步訊息陣列合計（bytes） | 10,298,553 | 7,988,446 |

此處僅計算 `JSON.stringify(request.messages)` 的 UTF-8 長度，不是整個網路封包、token、快取命中或帳單。固定腳本的每次查閱都會執行，不能用來推論真實模型看到提醒後會停止。合成預算只屬於測試，沒有變更產品的安全估算或供應商讀數。

## 交接及回查邊界

- 已提交紀錄是證據來源。投影不寫回原始訊息；模型回報的待辦狀態不是完成證明，Shell 成功退出也不自動視為測試覆蓋。未確認的效果應先核實，不要重播。
- 只有隱含預算擴張過的舊歷史才嘗試讓出工作空間，重新測量後才能送出。普通短回合不加交接，需純文字重設的路由不混入半對工具呼叫。
- `read_history` / `search_history` 讀完成回合，`read_turn_evidence` 讀已封存當前批次，`read_tool_result` 讀仍保留的原結果。PTC 中的操作取消不代表原回合已結束。
- 已確認的 `ENOENT`、`EACCES`、`EPERM`、`ENOMEM` 可觸發同一程式內、同一啟動器的保護。`E2BIG` 和未知錯誤不推定為共通故障。不要透過切換執行器規避政策。
- Goal 最可靠的指令是工作區相對路徑，例如 `Read Project/AGENTS.md`。未明確指定子專案、同名指引同時存在或版本變動時，不把其他檔案當成替代證據。持續缺少讀寫收據會停止自動續輪，並不標示工作完成。

## 長會話實機檢查

保留原會話及原始證據，從已完成回合分叉，使用相同路由與 PTC 設定。先要求只根據既有工具回執回答一個具體問題，禁止建立程序、重跑舊操作或修改檔案。中途更正範圍，要求交付已知結果和缺口。觀察最新指令、縮減世代、工作交接、重讀提醒及是否重複操作；供應商回報用量與本機安全估算分開記錄。若沒有自然縮減，不把該次結果當成縮減驗收。

## English

Run the same offline script in RC.10 and an isolated RC.9 worktree as described above (use `--rc9` only for the latter). The fixed trace measures message-array bytes, not token usage, bills or model behavior. No real command is replayed. For a live check, fork a completed turn, use the same route and PTC settings, request read-only review of existing receipts and change the direction mid-turn. Verify the latest direction, progress references and actual effect receipts. Do not infer a reset when none was observed.
