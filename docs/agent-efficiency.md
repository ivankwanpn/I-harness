# RC.6–RC.9 工作記錄：減少多餘操作，不評分模型

## RC.9：把隊友身分和對話範圍分開

一般追問、省略選項或傳入 `newTask: false` 會接續目前工作。只有主代理可對 `idle` 且無待處理工作的隊友使用 `newTask: true`。不要用此選項修正還在進行的相同任務。先從 `list_agents` 核對狀態和角色，再用訊息交接目標、範圍、必要決策、限制和驗收條件；不要把舊工具輸出全貼回去。

```js
const sent = await tools.send_message({
  target: 'reader', newTask: true,
  message: '獨立審查 task-42：只看 src/parser.ts 的空輸入。先領取任務，只讀，回報證據。',
})
const wait = await tools.wait_agent({ targets: ['reader'] })
const receipt = wait.agents.find(a => a.name === 'reader')?.lastReceipt
inspect({ accepted: sent.accepted, status: receipt?.turnId === sent.messageId ? receipt.status : 'unconfirmed' })
```

選擇跟著已提交的訊息保存。新工作只帶入本次交接；追問、還原及容量探測使用最近一次已開始的新工作之後的歷史。舊資料不會被刪除。這不隔離專案檔案、共用工作板或原始紀錄，不改變模型、角色、工具授權或檢查要求。派送被拒或尚未完成時，先核對任務和收據，不要重送。

### 用相同負載重現

在已安裝依賴的倉庫執行 `node --no-experimental-sqlite audit/check-task-context.mjs`。使用真實隊友服務、臨時目錄和固定本機模型；每輪同樣的交接，讀兩份不同的測試檔，共八輪。每格是 16 次 generate 的累計 UTF-8 bytes（工具定義、指令及訊息），而非 Token、計費或快取節省。prepare 只做本機候選量測，不是額外模型呼叫。

| 測試條件 | 同一人延續 | 每輪新建 | 同一人明確新工作 |
| --- | ---: | ---: | ---: |
| 不提供 prepare | 1,316,016 | 311,680 | 311,680 |
| 模擬 872,000 輸入容量 | 2,046,896 | 311,680 | 311,680 |

大容量對照中，延續模式第 5–8 輪會自動擴展；新工作仍只有一個成員和一個子會話。數值只適用這個固定工作負載，長任務本身仍可使用大容量。參考 OpenCode 的新會話與延續、ZCode 的重開及 DSH 的 cold follow-up；Neo 不自動判斷相關性，也不觸發付費摘要。

### 確定性的工作

優先用已核准的直接檢查或在 PTC 中批讀、依 `nextOffset` 續頁、核對版本並只回報驗證摘要。不要只看第一頁。固定版號更新可從本倉庫執行下列命令，以待發布的同系列版本替換範例：

```sh
node scripts/update-release-version.mjs 0.2.2-neo-rc.8 0.2.2-neo-rc.9
# 人工核對預覽後才寫入：
node scripts/update-release-version.mjs 0.2.2-neo-rc.8 0.2.2-neo-rc.9 --write
```

只處理通知、安裝說明、桌面 manifest 與升級測試（1、16、1、1 處），不更改歷史版本和發行說明。四檔先全部預檢，逐檔檢查未過期再寫入並回讀。錯誤時核對已完成列表和 Git 差異，已完成的寫入不會自動回滾。此為本地維護工具，不是跨檔交易或通用模型工具。


基準是 RC.5（`f52ef286149341b67fbf1fc1b40d1147b69525a4`）。本機參考集為 DSH 0.3.0-rc.2、OpenCode 2.4.2、Pi 1.2.0、Codex 0.166.0、ZCode 3.14.0 及 DSH Superagent 原型。比對上游時另取下列預設分支的淺層快照，連結固定到當時提交，未執行外部專案程式。只對照演算法與測試情境，沒有引入外部套件或搬運測試。

| 問題 | 原始碼與測試 | Neo 的取捨 |
|---|---|---|
| 獨立讀取為何要多次請求？ | [dsh:batch.ts](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/core/tools/src/batch.ts)、[pi:agent-loop.ts](https://github.com/earendil-works/pi/blob/6549fef836a13f6e9e8a073761c809616e5dd19a/packages/agent/src/agent-loop.ts)、[pi:agent-loop.test.ts](https://github.com/earendil-works/pi/blob/6549fef836a13f6e9e8a073761c809616e5dd19a/packages/agent/test/agent-loop.test.ts)、[pi:read.ts](https://github.com/earendil-works/pi/blob/6549fef836a13f6e9e8a073761c809616e5dd19a/packages/coding-agent/src/core/tools/read.ts) | Pi 在遇到序列工具時不混跑；DSH 分開核准順序與執行並行度。只批量讀明確路徑，保序、限量、保留每檔版本和分頁。不把一組寫入當成原子交易。 |
| 什麼值得留下？ | [dsh:index.ts](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/compaction/compaction-tool-result-pruner/src/index.ts)、[dsh:tool-result-pruner.spec.ts](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/compaction/compaction-tool-result-pruner/tests/tool-result-pruner.spec.ts)、[oc:recent-text.ts](https://github.com/anomalyco/opencode/blob/78a551cdc8634ef20c00c9a7271d1d6f6b88ed5a/packages/core/src/session/recent-text.ts)、[oc:session-compaction.test.ts](https://github.com/anomalyco/opencode/blob/78a551cdc8634ef20c00c9a7271d1d6f6b88ed5a/packages/core/test/session-compaction.test.ts) | DSH 保留頭尾與原文引用，OpenCode 保留近期區段、裁剪工具文字。以已完成、成功且可重讀的舊輸出為主；只調整模型看到的投影，不改原始日誌，不把舊資料冒充現況。保留近期交接與錯誤，避免為摘要多呼叫模型。 |
| 子代理應看到什麼？ | [dsh:index.ts](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/subagent/subagent-spawn-in-process/src/index.ts)、[oc:compaction-subagents.ts](https://github.com/anomalyco/opencode/blob/78a551cdc8634ef20c00c9a7271d1d6f6b88ed5a/packages/core/src/session/compaction-subagents.ts)、[codex:history.rs](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/core/src/context_manager/history.rs)、[codex:history_tests.rs](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/core/src/context_manager/history_tests.rs) | DSH 的新代理不繼承父會話，OpenCode 區分仍運行與閒置任務，Codex 維持成對的呼叫和回執。Neo 重用既有子會話，保留交接與工具配對；不按模型名稱裁剪、不丟掉上一次失敗證據。 |
| 版本與權限能否隱式推斷？ | [zc:read-file-state-hydrator.ts](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/agent/read-file-state-hydrator.ts)、[zc:tool-result-metadata.test.ts](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/contracts/tests/tool-result-metadata.test.ts)、[proto:policy.spec.ts](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/tests/policy.spec.ts) | ZCode 分離實際讀取與顯示資訊；DSH 原型按來源限制授權。只代填同一回合已觀察的個別任務版本，衝突後須重讀。直接檢查必須由主機固定測試入口、重驗權限與入口版本，不接受 Shell 或自訂參數。 |
| 何時提醒無效重試？ | [dsh:index.ts](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/guard/repeat-tool-reminder/src/index.ts)、[dsh:repeat-tool-reminder.spec.ts](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/guard/repeat-tool-reminder/tests/repeat-tool-reminder.spec.ts) | DSH 以正規化參數及連續計數作提示。只提示已辨識的失敗，不以提醒取代核准、改寫參數、自動重試或把輪詢當成故障。 |

## 驗收原則

1. 固定輸入、角色與工具權限。比較模型請求次數及工具描述、指示、訊息的 JSON UTF-8 大小，不能把 bytes 當成供應商 Token 或金額。量測不需要憑證或線上模型。
2. 認領任務後若另一代理修改任務，舊觀察值必須衝突；不得因省略版本而使用更新後的值。錯誤引導只能建議下一步，不能啟動工具。
3. 權限或檔案改變時失敗關閉。測試完成以實際程序收據為準，寫入測試或模型文字均不是通過證據。既有測試執行與投影的授權邊界優先於節省量。

## 如何重現離線量測

安裝鎖定的 workspace 依賴後，在倉庫根目錄用 Node 24.22.3 執行：

```sh
node --no-experimental-sqlite audit/check-agent-efficiency.mjs
```

對照組另開 RC.5 工作樹，僅複製同一個腳本，不替換任何套件。每組在臨時目錄建立三個不同的 1 KiB ASCII 檔，透過真正的隊友服務連續執行八輪。固定的本機模型不連線，每輪必須收到三份完整原文並完成工作。資料量按每個 generate 請求的 tools JSON、instructions 原文及 messages JSON 所佔 UTF-8 bytes 累加。historyBytes 已包含在 messagesBytes 中。未估計快取命中、計費、延遲或真實模型的任務完成率。

| 八輪工作負載 | RC.5 輸入 B | RC.6 輸入 B | RC.6 請求數 | 同策略降幅 |
|---|---:|---:|---:|---:|
| 同角色重用，逐檔讀取 | 660,320 | 441,948 | 32 | 33.1% |
| 每輪新代理，逐檔讀取 | 194,848 | 193,952 | 32 | 0.5% |
| 重用，一次請求發出三個讀取 | 324,016 | 214,830 | 16 | 33.7% |
| 重用，單一 `read_files` | 未提供 | 187,446 | 16 | — |
| 重用，一次請求發出三個讀取，開啟任務板 | 368,208 | 259,294 | 16 | 29.6% |

主要收益來自重用情境的重複原文，以及合併**相互獨立**的讀取。新代理沒有舊資料可折疊，新增工具描述也有成本，不應將跨策略降幅歸給單一功能。

## RC.7 開發分支：交錯大檔案

沿用相同離線腳本，另以 RC.6（`80afbb1`）為對照。原五組每輪仍讀三個 1 KiB 檔案；新增 `reuseAlternatingLarge`：同一位子代理八輪交替讀取 A、B 兩個各 4,096 bytes 的檔案，每輪只讀一檔。每輪都確認本輪收到了完整內容和成功回執。除同一份量測腳本，對照組使用原版工作樹。下表為八輪累計輸入的 UTF-8 位元組，非 token 或帳單。

| 情境 | RC.6 | RC.7 開發分支 | 兩版各自的請求數 | 降幅 |
|---|---:|---:|---:|---:|
| 交替讀取 A / B 大檔 | 281,938 | 234,286 | 16 | 16.9% |
| 重用，逐檔 | 441,948 | 441,084 | 32 | 0.2% |
| 每輪新建，逐檔 | 193,952 | 193,088 | 32 | 0.4% |
| 重用，一次三個讀取 | 214,830 | 214,398 | 16 | 0.2% |
| 重用，單一 `read_files` | 187,446 | 187,014 | 16 | 0.2% |
| 重用，一次三個讀取，開啟任務板 | 259,294 | 258,862 | 16 | 0.2% |

RC.6 只比對最後一個完成回合，交錯讀取時容易漏掉重複的大檔。現在從選取的歷史倒序核對，保留最近的完整副本，不用已折疊的標記指向另一個標記。這不等同於取得父代理的原始輸出權限。小檔的改善很小，不能把交錯大檔的比例推廣到其他工作負載。設計對照 [OpenCode 的近期訊息呈現](https://github.com/anomalyco/opencode/blob/8bbf65c9992a07bd24ac99d7e7c4733f7e76c2bf/packages/core/src/session/recent-text.ts)；此處不靠單純截斷來刪除唯一副本。

## 實作限制

- [工作區工具](coding-tools.md)：普通工作區可一次讀 1–6 個檔案；每檔仍有個別版本、分頁、路徑與來源檢查。直接檢查僅限完整授權的主會話使用者回合及既有內建清單。沒有新增任意指令、Shell 參數或自動重試。
- [隊友與任務版本](agent-teams.md)：主機只代入同一 actor 及當前回合已觀察的任務版本。衝突後重新閱讀，不能自動覆蓋。
- 歷史只在選取完成回合之後精簡。主代理保留最近兩個完整回合的檔案讀取，較舊的已驗證讀取可用 `read_saved_output` 核對原文。子代理無此額外權限。對至少 4 KiB 的讀取結果，只折疊後續已選取回合仍有相同工具及完整內容的成功副本；較小的讀取仍只與最後一個完成回合比對。保留原本的選取預算、錯誤、混合成敗的批次、專案指示及原始日誌。舊版號不是現在狀態。
- 直接呼叫及 PTC 的 `guidance` 只屬模型顯示提示；只比對相鄰、同回合、相同工具與參數的失敗。使用者拒絕必須停止，結果不明時先核對，不自動重試。沒有模型分級、供應商切換、背景評分或使用者遙測。
