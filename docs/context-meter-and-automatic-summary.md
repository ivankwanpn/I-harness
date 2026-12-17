# 上下文分項與背景自動摘要

## 看這一筆請求用了多少容量

輸入框模型選擇器左側的圓圈保留原有操作。滑鼠停留時顯示容量，點擊開啟右側「上下文」。尚未送出的輸入會顯示文字的 UTF-8 大小、附件數與原檔大小。輸入或檢視內容不會呼叫模型。

實際送交模型前，主機核對已選定的請求。面板分別列出以下三類數字。

| 數字 | 來源與單位 |
| --- | --- |
| 已帶入歷史、目前回合 | 兩組 Neo 訊息陣列各自序列化的 UTF-8 bytes，包含各自陣列的格式。原始附件檔、系統指令、工具定義與 HTTP 編碼有另外的開銷。 |
| 系統、工具定義、可見文字、工具參數、工具結果、重播推理、專用續接、圖片、其他輸入、格式 | 模型協議對實際準備之輸入的 token 估算。缺少的分項標「未知」。只有完整涵蓋且十個數值皆有效，才顯示可核對的估算合計。HTTP 本文長度只有在 adapter 能量到序列化本文時顯示。 |
| 輸入、快取命中、未命中、輸出 | 已派送請求的供應商用量。未回報仍為未知，多次嘗試會標明合計。供應商沒有回報每個分項的快取命中，所以不將命中或金額攤分到歷史、工具或圖片。 |

單次成功嘗試可直接比較本次估算與實報。只有上一筆派送已確認、會話與路由一致、工具與指令相同，而且 Neo 能核對兩份完整訊息前綴的延續關係，才提供「上一筆實報加估算差值」作為參考。路由變動、重試、資料不完整、圖片、私有續接或分項互相矛盾，都會停止這項外推。它不決定是否放行請求，也不作為帳單金額。前一筆校準基準僅留在目前程序的記憶體。重開後能看已保存的原始分項及比較，沒有新基準就不會產生新預測。既有付費用量台帳和受保護的快取比較設定保有原契約。

## 手動壓縮

在桌面輸入框輸入 `/compact` 或 `/compact <指示>` 會直接執行一次手動壓縮，不需要先選切點、選模型或再按套用：

- 目前有進行中的回合時，先中止該回合（與 Pi 的 `/compact` 相同）；完成後才用目前選定的模型與思考強度產生摘要。指示文字最多 2,000 字元，會附在提示的 `Additional focus`。
- 切點由 [`@ih-neo/compaction`](../packages/compaction/README.md) 的 `prepareCompaction` 決定：手動壓縮使用保留量 0（與 DSH `compactNow` 相同），只保留最後一則訊息，其餘已完成訊息在工具呼叫與結果配對平衡的訊息邊界切分後摘要；已有摘要時只接續摘要上次切點後的訊息。摘要輸入中的大型工具結果以 8,192 字元門檻、首 4,096／尾 1,024 個 code point 裁減，原文仍留在日誌。
- 摘要完成並核對來源後立即寫入會話的摘要選擇；下一個模型請求就使用帶 `<compacted-summary>` 的摘要訊息加切點後保留的原文訊息（可以從同一回合中途接續），無需另按「套用於後續回合」。若生成期間歷史已改變導致無法核對，回報未自動套用；已有其他操作摘要工作進行中時回報忙碌；沒有可壓縮的較舊內容時不呼叫模型。可壓縮的較舊內容未超過摘要成本門檻（預設歷史預算的四分之一加 framed checkpoint 開銷），或無法在工具呼叫／結果配對平衡的邊界切出有效範圍時，也不呼叫模型；介面會說明沒有產生摘要，而不是聲稱沒有舊內容。
- 右側「工具 → 子會話與歷史摘要 → 歷史摘要」面板仍保留，可手動選切點、查看收據或恢復原歷史選取；`/compact` 不再開啟該面板。
- 壓縮進行期間，對話區底部（輸入區上方）會顯示旋轉圖示、「正在壓縮上下文…」與選用的模型；自動或面板啟動的背景摘要工作則顯示「正在背景壓縮上下文…」。手動壓縮成功後在同一位置以非錯誤的狀態列顯示「已壓縮較舊的上下文。」；沒有較舊內容可壓縮或已壓縮時顯示「沒有可壓縮的較舊內容。」；歷史仍在成本門檻內或無法切成可摘要範圍時顯示「較舊內容太少或無法切成可摘要的範圍，未產生摘要；已保留完整歷史。」。狀態列維持到下一次輸入或切換會話；失敗、停止或忙碌仍以提示訊息說明。

驗收見 [手動壓縮整合](../packages/local-session/test/model-work-compact.test.mjs)、[桌面 RPC](../apps/desktop/test/manual-compact.test.mjs)與[壓縮狀態顯示](../apps/desktop/test/compaction-notice.test.jsx)。

## 接近容量時自動摘要

預設沿用 Neo 的本機歷史縮減，不另外向模型付費。要讓長會話自動整理歷史，可在同一個上下文頁面按「用目前模型啟用自動摘要」。這一項只授權該會話和當時選定的模型路由。控制資料會保存選擇和已提交工作的身分，不包含對話原文或憑證。

- 完整前景回合結束後，主機依 [`@ih-neo/compaction`](../packages/compaction/src/policy.ts) 的容量政策判斷：單次輸入實報達到 `resolveCompactionBudgetForCapacity` 的門檻，或已選擇的本機歷史確實省略、縮短了一個舊回合，才會考慮背景工作。政策先以 `messageBudget = contextWindow − reservedCompletionTokens` 計算，headroom 為 `min(policy.headroomTokens, messageBudget − ceil(messageBudget × thresholdRatio))`：固定 headroom 會把門檻壓到低於訊息預算乘 `thresholdRatio` 時即按比例縮小，壓力門檻仍為 `floor(min(contextWindow × thresholdRatio, messageBudget − headroom))`。縮放區間的壓力預算為 `ceil(messageBudget × thresholdRatio)`，因此預設（`thresholdRatio` 0.8、`headroomTokens` 65,536、無保留輸出）在縮放區間的門檻是訊息預算的 80%，小型視窗不再拋錯，也不會在越過固定 headroom 邊界時出現門檻懸崖。這是開始準備摘要的門檻，不限制會話長度或工具次數；容量政策設定無效或無法解析預算時不派送，回報 `invalid-compaction-policy`，不會誤記成 `no-pressure-evidence`。
- 近期原文以 `retainRatio`（預設 0.16，使用比例時須小於 `thresholdRatio`；明確指定 `retainTokens` 時覆寫比例，僅需小於解析後的門檻）乘上模型訊息預算作為保留量；容量未知或只有本機歷史移出時，保留量最多 20,000 tokens，使用者指定較小的歷史位元組預算時再按預算縮小。切點從最新訊息往回累積至保留量，再往左對齊工具呼叫／結果配對，可在同一回合中途切分；保留量為 0 時仍保留最後一則訊息。若有助於節省容量才會發出摘要：自動與手動摘要共用 `worthwhileSummary`，以實際 framed checkpoint 訊息（含訊息外殼、標籤與列表標點）的固定開銷加上摘要輸出上限，判斷可涵蓋原文是否夠大，不再只預留 256 bytes；摘要文字最多使用歷史預算的四分之一。已選摘要套用時以一則帶 `<compacted-summary>` 的 user 訊息取代原前綴，切點後的原文訊息全部原樣保留；framed 摘要訊息加保留尾段的成本（含圖片成本，`imageDelivery: 'reference'` 不重複計）若大於等於完整歷史，就不套用摘要並回退有界原文選取，標記 `deferredSummary.reason: 'no-saving'`。節省空間的摘要即使超過隱式 96 KiB 預算仍直接套用，只有實際請求大小或估算壓力需要縮減時才走有界選取。
- 首次傳送選中前綴。下次先驗證舊摘要的來源、文字及切點，再只傳舊摘要和切點後新增的訊息。準備候選封包不會呼叫模型。若可核對的封包超過輸入容量或明訂的 HTTP 上限，會先在本機縮小批次。單則合資格訊息也放不下時，不產生費用。進行中的回合不會被切開；不把超長的單一工具交換宣稱為已成功摘要。
- 每筆摘要是獨立的背景模型工作，使用量記在 `summary`。一般提問不需等待它結束；工作執行期間，對話區底部會顯示「正在背景壓縮上下文…」的旋轉指示與模型名稱。由自主目標回合觸發的工作仍須通過原目標的持有人與剩餘預算檢查。若不能把新支出歸入原目標，不會另外用一般權限發送。
- 已確認的摘要在下一筆新輸入才會採用。同一前景回合中的工具往返沿用原本的歷史選擇。在生成途中改選手動摘要，舊工作不能蓋過新的選擇。停用時會阻止尚未獲准的派送，已被供應商受理的請求仍可能產生用量。

### 關閉、重開與還原

| 原本的工作狀態 | 重開後的行為 |
| --- | --- |
| 預留意圖尚未領取，亦沒有模型派送 | 單純開啟或核對不會送出。下一個正常前景回合完成時，可重新核對原會話、來源、路由和預算，接續同一個保留工作。絕不放寬原先或目前生效的上限。 |
| 已領取派工資格，原 job 或其派送結果無法確認 | 保留原工作身分。另一個視窗不會用新請求猜測結果。可在面板按「核對原工作」。 |
| 原 job 已完成，但選擇未更新，或更新後回覆遺失 | 只用原工作收據和精確版本核對。仍是原選擇才會套用；同一份摘要已在下一版時，只補結算，不會重付。 |
| 已套用，想回到原本內容 | 「還原上次自動摘要前的選擇」使用原版本和摘要鍵核對。若使用者已另選，會保留其選擇。已保存的來源、摘要及用量繼續可查。 |

搬移根會話時，已結束的自動摘要和原政策可以封存。額外付費的授權不會搬到新工作區。新會話需要自行啟用。

恢復摘要時會同時核對原先的預算和目前的輸入限制。若任一方要求已知容量，工作必須取得可核對的容量才能派送。停用與派送競爭時，以已提交的收據判斷是否已經送出，不能因回覆遺失而重送。增量計算可重用驗證過的歷史段落，仍會核對切點兩側的來源和工具結果。[恢復驗收](../packages/local-session/test/automatic-checkpoint-recovery.test.mjs) · [派送與停用](../packages/local-session/test/auto-summary-control.test.mjs) · [歷史切點](../packages/compaction/test/compaction.test.mjs)

## 如何判讀「已有用量，摘要未套用」

原模型工作已完成，只能證明摘要產生。右欄需要核對同一工作 ID、其摘要鍵和原生用量收據，才會顯示供應商已回報用量；這仍不能證明帳單金額。要判斷是否套用，還要讀取開始生成時的選擇版本，以及該版本後第一筆選擇提交的實際內容。

當下一版已選了其他摘要或原文，這筆工作無法從原版本自動套用。若下一版曾選用同一個摘要，只是稍後又被取代，面板會保留這個差別。缺少原工作或版本證據時，不會猜測已扣費或已套用。

## 實測範圍

同一條正式長對話的普通回覆由供應商回報 28,677 個輸入 token，其中 28,160 命中、517 未命中，另有 628 個輸出 token。該次原生估算為 36,480，比實報高 7,803。這一回合沒有啟用自動摘要。最終 Dev 和可攜版離線重開後，仍從原收據顯示相同數字。

背景摘要、中斷及還原使用本機端點獨立驗證。另以 256 個既有回合再增加兩個回合量測，完整摘要輸入為 6,730,798 bytes，增量輸入為 1,787 bytes。這是送給摘要 adapter 的合成 JSON 長度；不能用這個比例推算供應商費用。[驗收紀錄與範圍](evidence/context-meter-and-automatic-summary-2026-12-06.json)

## CLI

```shell
ih-neo context show --workspace ./books --session review --json
ih-neo context show --workspace ./books --session review --input-id INPUT_ID --step N --json
ih-neo context auto-on --workspace ./books --session review --ih-profile my-profile --model my-model
ih-neo context auto-off --workspace ./books --session review
ih-neo context reconcile --workspace ./books --session review
ih-neo context restore --workspace ./books --session review --operation OPERATION_ID
```

CLI 會先串流普通回答。如果這次 `ask` 在已啟用的會話觸發摘要，程序離開前等待自己交接的工作結算。核對及還原不需呼叫模型。

設計對照了 [DSH 的已回報用量與分項投影](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/llm/token-meter/src/measurement-projection.ts)、[Pi 的上次 usage 和新增內容估算](https://github.com/earendil-works/pi/blob/582e60be8406d439c71f6e1ee68c39b0740c4d04/packages/coding-agent/src/core/compaction/compaction.ts)和 [OpenCode 的背景摘要與近期保留](https://github.com/anomalyco/opencode/blob/e065beb8e7ab93656d71a28367cf9b3b7cfd1581/packages/core/src/session/compaction.ts)。Neo 的根會話、已選摘要、原生工作收據及供應商用量各自保有自己的身分。

同一回合內大量工具呼叫的處理方式，見[單一回合的工具結果超過模型容量時](./active-turn-context.md)。
