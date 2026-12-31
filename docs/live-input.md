# Neo 的佇列、引導、旁問與背景工作

## 設計來源

Neo 的輸入佇列、回合推進及本次引導程式在獨立專案內撰寫。最早的佇列與提交驅動排程器在 `ffe0f14` 新增，沒有匯入舊 IH 的 core-agent 或 session-executor。舊程式和案例保留在 `baseline/` 供比較。桌面的時間線、輸入框及對話框沿用已保留的外觀元件，持久化與模型協定使用已驗證的獨立套件。[排程器](../packages/core/src/session.ts) · [提交狀態](../packages/core/src/history.ts) · [介面組裝](../apps/desktop/scripts/build.mjs)

| 參考 | 公開入口與採用的概念 |
|---|---|
| Codex | `turn/steer` 要求 `expected_turn_id` 與當前回合相符。Neo 採用接收端核對原持有人和處理競態的概念。 |
| Pi | RPC `steer(message, images?)` 在該 agent 上插話，follow-up 另有入口。 |
| OpenCode | 在會話輸入指定 `delivery: "steer"` 或 `"queue"`。工作中的步驟和閒置時選取輸入的邊界不同。 |
| DSH | `agent.steer(message)` 直接作用於該 agent。其客戶端說明包含引導視窗關閉時轉成下一筆佇列輸入的策略。 |

GitHub 原始碼已按 2026-12-03 香港時間 10:11 查詢的預設分支 HEAD 取回並核對。Neo 的引導可包含文字、圖片或兩者。客戶端用引導 ID 核對重送，使用者無須手填目標回合 ID。[Codex](https://github.com/openai/codex/blob/c32c14c4a745f1cfe5ff4b654ceb051f71eab5ec/codex-rs/app-server-protocol/src/protocol/v2/turn.rs#L359) · [Pi](https://github.com/earendil-works/pi/blob/9a2a1dec10098e4fa6aa4e542c58a7a1e91feefa/packages/coding-agent/src/modes/rpc/rpc-client.ts#L210) · [OpenCode](https://github.com/anomalyco/opencode/blob/3bc182ce5491f0b7210999c1a59b2c0ffea2e4a4/packages/core/src/session/inbox.ts#L67) · [DSH](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-conversation/src/client/input/submission-policy.ts#L20) · [參考專案版本](upstream-2026-12-02.md)

## 接收與投遞

- **普通送出**在閒置時開始新回合，忙碌時依已提交順序排隊。每筆新輸入保有自己的模型選擇與當次允許的工具。
- 在一般工作區送出 [`/goal`、`/目標` 或 `/目标`](../apps/desktop/src/SlashMenu.jsx)加上空格和正文即可啟動。指令選單、「＋」和「工具」可把前綴填入主輸入框。只送指令會顯示狀態或用法。目標僅接受文字，有附件或引用時會提示並保留草稿。一般句子裡的 `/goal` 和明確指定投遞方式後的內容按原文傳送。Git 提案也使用[同一個輸入框與目標列](../apps/desktop/test/goal-command.test.jsx)。不支援目標時會保留原文並提示。
- 重開 Neo 能查回原訊息與工具收據。新問題可以直接送出，原本休眠的文字、圖片和未讀通知仍保留。選擇「繼續處理排隊訊息」才會恢復這些輸入，沿用原有順序、模型及當前仍有效的權限。
- **引導本回合**只送往使用者按下送出時的回合。原回合已換成另一輪時，不會改送新輪。重送相同指示只能查回原收據。
- **圖文一起投遞。** 忙碌時，純圖或圖文跟隨「回合進行中按送出」的設定。輸入框顯示方向及圖片張數；一般訊息可按 Ctrl+Enter 改用另一種方式。也可以用 `/steer` 明確引導，或用 `/queue` 排入下一回合。含引用的訊息不能引導，影片仍須等回合結束。
- 引導看正在執行的模型是否支援圖片，排隊看下拉選單的模型。原回合已結束或不支援時，不自動排隊或改送文字。送出前主機核對會話版本、回合起點及有序圖片參照；同一引導 ID 若更換圖片或次序會遭拒。
- `steer/admitted` 保存文字、圖片參照與實際接手的 input 及 start revision，不將圖片原始資料寫入事件。`steer/applied` 表示原文已進入下一步的已提交上下文。主機先結算原批次。唯讀等候可提前返回，已執行的工作保留原收據，尚未派送的舊操作則停止。若上一段模型恰好已完成，該段回答與待納入的引導在同一筆提交銜接。新的模型步驟由這筆收據觸發。
- 若插話促成建立或恢復目標，主機以該次工具請求為分界。已在請求前套用的指示仍是驗收依據，不會再次攔截首個自動回合。較晚才套用的停止、改向或新的暫緩要求仍優先。詳見[引導與首次派送測試](../apps/desktop/test/goal-live-steering.test.mjs)。
- [v3 自動續輪](../apps/desktop/test/goal-round-display.test.mjs)依提交的 `origin.kind === 'goal'` 在時間線標示「繼續執行目標」。內部提示仍供模型使用並保留在日誌，不作為使用者氣泡、對話標題、搜尋結果或會話引用。工具收據和助理回覆保留原位置。
- 待處理的引導可以取消。原任務停止、失敗或中斷時，尚未納入的引導保留原文與圖片參照。輸入框空白時，可選「取回原文」或「取回圖文」恢復草稿；送出時取得新的輸入身分。重送已受理的引導只取得原來的收據。
- **側邊對話**在一般工作區使用獨立會話，和主對話共用同一套輸入框，兩邊可各自使用工具與核准模式。見[進度和側邊對話](workbench-interactions.md#進度和側邊對話)。
- **唯讀旁問**在 Git 提案與受限會話使用。這筆請求以原模型或另選的模型讀取有限的公開進度快照，使用自己的 AbortSignal，沒有工具或寫入能力。問題與回答在獨立的旁問事件中保存。前景模型的上下文不會收到旁問內容。若主機關閉時旁問尚未收到答案，重開後顯示「未取得結果」。即使之後再開主回合，原問題也不會自動轉送。旁問仍會使用所選供應商的額度與容量。

## 等候重試

供應商暫時無法回應時，工作台會列出原因、重試次數、上限和最早可重試時間。按「停止重試」可停止這個回合的等候。附屬旁問使用自己的停止按鈕，主回合可以繼續。翻頁或重開只讀紀錄，沒有執行者時不會顯示倒數或啟動新請求。

同一個模型請求共用一套重試次數。重試前會核對原來選用的模型和權限。若模型已被移除或連線已變，不會改用另一個模型。串流中斷前收到的部分回答在有保存紀錄時可回看，不會和下一次生成的文字拼接。參見[重試紀錄](../packages/local-session/src/retry-progress.mjs)和[桌面重開測試](../apps/desktop/test/side-recovery.test.mjs)。

## 長程序的分流

Desktop 依工作種類選擇執行方式。目前明確接入的是具備可信 Linux Node 環境的獨立 Git 提案驗證。`start_tests` 交回背景工作收據，實際的 WSL / Linux 驗證程序另外執行。受理、原生啟動、首次輸出、收尾及終止由事件推進，完成結果主動更新工作台。一般訊息可在背景工作執行期間開新回合。

工作收據在該實體工作區專屬的 JSONL commit-log，與會話 writer 分開。工作有自己的取消控制器。人可在背景工作列明確要求停止指定工作。原模型回合結束或被停止，工作仍依自己的生命週期結算。重送同一筆已提交工具請求可取得原工作收據。工作 id 只用來識別與查詢，停止權來自仍持有原工作控制器的主機。

`read_job`、工作台的「工作收據」及 CLI 的 `jobs` 皆可讀取已保存結果。其他主機看到沒有終止收據的工作時，只能回報最後觀察與待確認狀態。整個工作主機正常關閉時會要求停止自己的未完成工作並等待結算。當機留下的未結算工作不會自動重跑。既有一次性 CLI `ask --verify-node` 保留同步等待終止收據的腳本契約。

本機命令轉入背景後可以從進度面板查看。重新啟動時，主機會核對原始請求、程序識別碼和建立時間。有終態收據時顯示原結果，無法核對時標示結果未知。只知道程序識別碼時不會再啟動或嘗試終止該程序。[本機命令紀錄](../apps/desktop/src/local-command-journal.mjs) · [背景工作](../packages/local-session/src/jobs.mjs) · [原生 shell 對照](../audit/probe-background-shell.mjs) · [Desktop 隔離測試對照](../audit/probe-background-verification.mjs) · [OpenCode 背景工作](https://github.com/anomalyco/opencode/blob/3bc182ce5491f0b7210999c1a59b2c0ffea2e4a4/packages/core/src/session/background.ts) · [Codex 程序會話](https://github.com/openai/codex/blob/c32c14c4a745f1cfe5ff4b654ceb051f71eab5ec/codex-rs/core/src/unified_exec/command_sessions.rs)
