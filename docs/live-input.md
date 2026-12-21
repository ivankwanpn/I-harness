# Neo 的佇列、引導、旁問與背景工作

## 設計來源

Neo 的輸入佇列、回合推進及本次引導程式在獨立專案內撰寫。最早的佇列與提交驅動排程器在 `ffe0f14` 新增，沒有匯入舊 IH 的 core-agent 或 session-executor。舊程式和案例保留在 `baseline/` 供比較。桌面的時間線、輸入框及對話框沿用已保留的外觀元件，持久化與模型協定使用已驗證的獨立套件。[排程器](../packages/core/src/session.ts) · [提交狀態](../packages/core/src/history.ts) · [介面組裝](../apps/desktop/scripts/build.mjs)

| 參考 | 公開入口與採用的概念 |
|---|---|
| Codex | `turn/steer` 要求 `expected_turn_id` 與當前回合相符。Neo 採用接收端核對原持有人和處理競態的概念。 |
| Pi | RPC `steer(message, images?)` 在該 agent 上插話，follow-up 另有入口。 |
| OpenCode | 在會話輸入指定 `delivery: "steer"` 或 `"queue"`。工作中的步驟和閒置時選取輸入的邊界不同。 |
| DSH | `agent.steer(message)` 直接作用於該 agent。其客戶端說明包含引導視窗關閉時轉成下一筆佇列輸入的策略。 |

GitHub 原始碼已按 2026-12-03 香港時間 10:11 查詢的預設分支 HEAD 取回並核對。Neo 的一般插話只需指定會話與文字。客戶端產生引導訊息本身的 ID 用來核對重送，使用者無須提供目標回合 ID。[Codex](https://github.com/openai/codex/blob/c32c14c4a745f1cfe5ff4b654ceb051f71eab5ec/codex-rs/app-server-protocol/src/protocol/v2/turn.rs#L359) · [Pi](https://github.com/earendil-works/pi/blob/9a2a1dec10098e4fa6aa4e542c58a7a1e91feefa/packages/coding-agent/src/modes/rpc/rpc-client.ts#L210) · [OpenCode](https://github.com/anomalyco/opencode/blob/3bc182ce5491f0b7210999c1a59b2c0ffea2e4a4/packages/core/src/session/inbox.ts#L67) · [DSH](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-conversation/src/client/input/submission-policy.ts#L20) · [參考專案版本](upstream-2026-12-02.md)

## 接收與投遞

- **普通送出**在閒置時開始新回合，忙碌時依已提交順序排隊。每筆新輸入保有自己的模型選擇與當次允許的工具。
- 重開 Neo 時，工作台可用原訊息身分查回已受理的收據。若上一回合的最後結果仍待確認，可先確認中斷，再按「繼續處理排隊訊息」。工作台會依序執行原來的輸入，保留模型綁定與冷啟動的工具權限。
- **引導本回合**在主機收到命令時捕捉當時的活回合。第一次抵達主機時若已換回合，作用於當時正在執行的回合。捕捉之後若原回合在命令排到前已結束，則保留原文並回報未接收。空閒時由使用者決定是否另送新回合。
- `steer/admitted` 保存引導文字與實際接手的 input 及 start revision。`steer/applied` 表示原文已進入下一步的已提交上下文。原本已提交的工具批次先逐筆結算。若上一段模型恰好已完成，該段回答與待納入的引導在同一筆提交銜接。新的模型步驟由這筆收據觸發。
- 待處理的引導可以取消。原任務停止、失敗或經確認中斷時，尚未納入的引導保留原文。工作台可將它放回輸入框，送出時取得新的輸入身分。重送已受理的引導只取得原來的收據。
- **側邊對話**在一般工作區使用獨立會話，和主對話共用同一套輸入框，兩邊可各自使用工具與核准模式。見[進度和側邊對話](workbench-interactions.md#進度和側邊對話)。
- **唯讀旁問**在 Git 提案與受限會話使用。這筆請求以原模型或另選的模型讀取有限的公開進度快照，使用自己的 AbortSignal，沒有工具或寫入能力。問題與回答在獨立的旁問事件中保存。前景模型的上下文不會收到旁問內容。關閉整個主機前仍未結算的旁問，重開時顯示結果待確認。旁問仍會使用所選供應商的額度與容量。

## 長程序的分流

Desktop 依工作種類選擇執行方式。目前明確接入的是具備可信 Linux Node 環境的獨立 Git 提案驗證。`start_tests` 交回背景工作收據，實際的 WSL / Linux 驗證程序另外執行。受理、原生啟動、首次輸出、收尾及終止由事件推進，完成結果主動更新工作台。一般訊息可在背景工作執行期間開新回合。

工作收據在該實體工作區專屬的 JSONL commit-log，與會話 writer 分開。工作有自己的取消控制器。人可在背景工作列明確要求停止指定工作。原模型回合結束或被停止，工作仍依自己的生命週期結算。重送同一筆已提交工具請求可取得原工作收據。工作 id 只用來識別與查詢，停止權來自仍持有原工作控制器的主機。

`read_job`、工作台的「工作收據」及 CLI 的 `jobs` 皆可讀取已保存結果。其他主機看到沒有終止收據的工作時，只能回報最後觀察與待確認狀態。整個工作主機正常關閉時會要求停止自己的未完成工作並等待結算。當機留下的未結算工作不會自動重跑。既有一次性 CLI `ask --verify-node` 保留同步等待終止收據的腳本契約。

目前以工具種類明確選用背景執行。一般檔案讀取與編輯仍直接交付結果。程序名稱與預估秒數都沒有參與分類；通用 shell 工具與跨主機常駐工作控制仍待另外驗收。[背景工作](../packages/local-session/src/jobs.mjs) · [原生 shell 對照](../audit/probe-background-shell.mjs) · [Desktop 隔離測試對照](../audit/probe-background-verification.mjs) · [OpenCode 背景工作](https://github.com/anomalyco/opencode/blob/3bc182ce5491f0b7210999c1a59b2c0ffea2e4a4/packages/core/src/session/background.ts) · [Codex 程序會話](https://github.com/openai/codex/blob/c32c14c4a745f1cfe5ff4b654ceb051f71eab5ec/codex-rs/core/src/unified_exec/command_sessions.rs)
