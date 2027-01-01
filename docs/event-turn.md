# 事件驅動的第一個文字回合

本次已實作單會話的純文字輸入、增量回答、持久提交及重播。核心位於 `@ih-neo/core`，只注入一個有寫入資格的 `TurnJournal` 與一個 `TextModel`。每個會話有自己的處理器，只有該 writer 成功提交新 `turn/start` 的呼叫能啟動模型。套件可各自測試，桌面、工具調用、fork 和跨程序通知仍按各自的契約接入。[公開入口](../packages/core/src/index.ts) · [兩個介面](../packages/core/src/ports.ts)

## 哪個事件會推進工作

| 來源 | 持久記錄或即時事件 | 接收者的動作 |
|---|---|---|
| host 明確提交文字 | `input/admitted` 記錄 input ID 與原文 | 閒置的會話選出最早仍有資格的新回合輸入 |
| 原 writer 成功提交 | `turn/start` 的 revision 同時識別這一次領取 | 只在這次提交成功的執行路徑呼叫模型；歷史中的相同事實供重播 |
| 模型傳來文字 | `assistant/chunk` 帶原 input ID 與 start revision | 立即通知畫面；片段保留在該請求的記憶體中 |
| 模型協定已正常結束 | 一筆 `turn/end` 同時保存完整回答與完成事實 | 收到寫入收據才通知完成，並喚醒下一筆已入列輸入 |
| 提供端失敗或明確停止 | `turn/failed` 保存錯誤碼，或在原產生器結算後寫 `turn/stopped` | 原始例外供 host 診斷。未完成的預覽文字不進入後續模型上下文 |
| 核心收到無法確認的寫入結果 | 傳回帶原 cause 的 journal 錯誤，保留最後確認的 revision | 停止該會話派工；重新開啟時以實體紀錄核實結果 |

開啟執行中的會話時先訂閱、再讀一次已提交前綴。開啟期間抵達的通知一併套用。重疊的同 revision、同內容收據只生效一次；衝突或缺號會回報 journal 錯誤。執行者只會領取已受理、尚未開始且符合目前派送條件的輸入。桌面在恢復會話時會保留先前待送的佇列。核心閒置時不設定排程計時器，原生鎖的爭用與釋放由儲存套件負責。[處理器](../packages/core/src/session.ts) · [歷史投影](../packages/core/src/history.ts)

只記錄了 `turn/start` 的回合保留原文及原領取身分。純檢視使用 `replayTextHistory`，不取得寫入權或派送工作。桌面在明確的新提問或有效的接續指示到達時，核對會話的出生紀錄，取得寫入權，再以原始 `inputId` 與 `start` 記錄中斷。已能核實的結果仍有效。原本可能已生效的工具操作不會自動重播。

`deferRestoredQueue` 保留尚未執行的舊輸入。使用者另送的提問可以先執行，`turn/start.beforeQueued` 記錄當時的隊首位置。重播時會核對新輸入在隊首之後才獲接納。可以優先執行的是新的人類輸入，以及同一目標由使用者重新授權的較新輪次。舊佇列繼續保留原身分與順序。再次提交相同輸入身分只取得原有收據。

## 儲存選擇

本機第一版用 **JSONL**。每個會話由一個 writer 依 revision 附加提交，檔案同步成功才交回收據。原生 commit-log 提供鎖、序號、摘要鏈及尾端恢復。Neo 在獨立目錄建立帶 `ih-neo/text-session` 標頭的紀錄，利用公開的 commit 操作保存每個平坦事實。恢復讀取整列提交；一般 IH 或其他用途的標頭會被拒絕。本次只在拋棄式會話驗證，沒有替使用者的舊會話轉格式。[儲存 adapter](../packages/commit-log-journal/src/index.ts) · [JSONL 名稱與路徑](../packages/session-commit-log/src/paths.ts) · [實體提交](../packages/session-commit-log/src/store.ts) · [完整行與撕尾檢查](../packages/session-commit-log/src/scanner.ts)

IH 的 M5 設計確實以 DSH 的 SQLite 後端作結構參考，還要驗證可替換儲存與版本遷移。M29 後來移除 SQLite 會話後端。保留基線內的 `memory.sqlite`、程式碼檢索和會話搜尋各有用途。新版 DSH 的 base bundle 也選 JSONL 會話，全文搜尋預設 `openAt: never`。Neo 的回合處理與提交均可在 Node 內建 SQLite 被停用時運作。[M5 設計](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/docs/superpowers/specs/2026-08-17-i-harness-m5-sqlite-backend-design.md) · [M29 分離](https://github.com/ivankwanpn/I-harness/blob/v0.1.18/docs/superpowers/specs/2026-09-02-m29-sqlite-split-design.md) · [DSH 的當前配置](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/bundle/base/cordis.patch.yml#L142-L165)

JSON Lines 規定編碼、每行 JSON 與換行。對本版的穩定性判斷來自 writer 與恢復測試。將來若跨會話全文搜尋成為瓶頸，搜尋套件可以從已提交事件建立可重建的 SQLite 索引。若一次操作需要把多個會話的權威資料一併原子更新，再評估 SQLite 交易。本輪實測針對 JSONL 的恢復能力。[JSON Lines 規格](https://jsonlines.org/) · [SQLite 原子提交](https://www.sqlite.org/atomiccommit.html)

## 可重跑的驗收

在倉庫根目錄執行探針，或用 Vitest 驗證它輸出的 JSON：

```sh
pnpm probe:event-turn
node scripts/test-env.mjs pnpm exec vitest run test/integration/published-store.test.mjs
```

兩者都執行唯一實作 [audit/probe-event-turn.mjs](../audit/probe-event-turn.mjs)。`audit/probe-published-store.mjs` 只保留一行相容轉送。探針使用 `@ih-neo/session-commit-log` 和 `@ih-neo/test-support`，不需要舊 Gateway。主程序與子程序都以 `--no-experimental-sqlite` 啟動並確認無法載入 `node:sqlite`。

- 同一份核心透過 Neo 的 Chat 與 Messages adapter 連到本機受控的串流端。提供端等到核心訂閱者收到首段公開文字才送結尾。`liveOrder` 記錄事件順序，`journalCalls` 記錄每次開啟讀一次、每個成功回合追加三次。重複提交相同原文與 ID 仍只有一次模型呼叫。
- 同一個 writer 不能重複開啟執行中的會話；另一個 writer 嘗試取得同一會話的寫入鎖時會收到 `SessionLockConflictError`。
- 另一個 Node 程序僅靠 JSONL 重播出完整原文與回答。唯讀重播保留半行尾端，寫入者可以恢復已確認前綴。截斷最後一個回答的提交後，重播只顯示該回合已開始。完整行的內容與摘要不符時，讀取與寫入開啟都拒絕，原檔逐位元組不變。
- 一個真實子程序在持久領取後以 23 退出。重開不重叫原模型。這個底層測試會直接記錄中斷，再以新 ID 送出一次模型請求。桌面會在收到新指示時自行處理這筆中斷紀錄。這組測試涵蓋程序中斷與檔案故障注入，實體磁碟斷電屬不同驗收範圍。

## 歷史驗收紀錄

- 以可控制時鐘推進一小時，閒置核心的額外讀取、派工與排程計時器皆為零。以 10,000 個合成已完成回合測恢復，30,000 筆事實讀一次，歷史模型呼叫為零。這是操作次數的驗收。第一版仍在記憶體保存文字上下文；長會話的載入延遲、上下文預算與畫面首幀需要下階段以真實工作負載量測。

Neo 全包 46/46，核心單包 19/19，模型 adapter 單包 11/11。使用 v0.1.16 打包元件也跑通同一份 JSONL 整合案例。原 IH commit-log 的完整套件為 74/74。TypeScript 與架構檢查都退出 0。[核心驗收](../packages/core/test/event-turn.test.mjs) · [打包元件與磁碟驗收](../audit/probe-event-turn.mjs) · [原生退出碼與證據](evidence/event-turn-2026-12-02.json)
