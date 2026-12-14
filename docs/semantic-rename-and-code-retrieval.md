# 檢索程式碼與預覽符號改名

## 在工作台找到當時的原文

在右側「檔案」選「相關程式碼」，輸入識別字、路徑片段或描述，也可限制目錄。搜尋會進入背景工作，仍可在同一會話發訊息或停止檢索。每個命中保留當時的檔案版本、行號、UTF-8 位元組範圍及原文。之後改檔或重開會話，原工作仍回傳原片段。要查新版本，另發一次搜尋。

| 來源 | 更新與核對 |
| --- | --- |
| 工作區 | 讀取時核對實體工作區與各檔案的版本。若在讀取中變更，會在涵蓋數量中列出。不同檔案可能來自不同時間。 |
| Git 提案 | 每次搜尋固定在一個提交，命中帶有 Git blob ID。開啟命中可核對該提交中的原文。 |
| 已開啟的工作區檔案 | 編輯器原子存檔時，桌面收到作業系統通知並重新讀取。已鎖定版本的搜尋結果和 Git 頁面保持原樣。無法監看時可手動重新整理。 |

主機採用本機詞彙索引，依識別字、路徑與文字排序。熱索引可沿用已核對版本的內容。它不呼叫模型或嵌入服務，不計模型 token。結果會列出過大、二進位、不可讀及讀取中變動等排除數量。主機目前每個檔案最多納入 2 MiB。一筆命中僅提供查閱線索，呼叫關係應向語言服務或編譯器核對。

## 從預覽到 Git 提案

1. 在 Git 提案內開啟 TypeScript 或 JavaScript 檔案，選取識別字，按「重新命名符號」。選擇涵蓋該符號和已知使用者的 tsconfig。
2. 輸入新名稱並預覽。預覽列出逐處的原文、替換及實際分析的專案。分析時會使用改名前後的 TypeScript 程式核對名稱綁定與診斷。編譯器無法確認的結果不提供套用。
3. 查看相容性提醒。編譯器確認模組匯出名稱改變時，畫面會提示另查下游匯入者。可能改變函式或類別的執行時 `.name` 時，會另外提示。區域匯入別名有自己的範圍。沒有提醒也不能推論所有外部使用者都相容。
4. 確認後套用。主機會重讀原結果、核對會話、提案、摘要及目前提交，再將所有修改作為一個提案提交發佈。實體工作區、Git HEAD 和一般 index 保持不變。唯讀模式仍可檢閱，無法套用。
5. 回覆遺失時可按「核對套用結果」。同一預覽重送會讀回原收據。若尚未套用、提案已有新提交，請從新版本另做預覽。可以開啟「改名後的檔案」直接查看已發佈的版本。按「在改名提交搜尋舊名稱」可檢查該提交仍有哪些行含舊拼法，包括註解與字串。結果可翻頁並標示略過內容，外部消費端仍需另查。

分析只涵蓋選定專案圖。公開套件、字串式名稱查找、執行時錯誤名稱與未選入的下游需要獨立驗證。Neo 不會替使用者決定是否永久保留舊 API。可以用既有測試或實際消費端驗證相容性，再於「變更」交付。

## DSH 的公開 API 驗收

在同一份 DSH 原始碼上改名 `HarnessError` 後，兩個選定的 TypeScript 專案都能編譯。為了核對執行時效果，另跑上游原有的兩份測試檔，並保存檔案的 Git blob ID 和每項測試的完整名稱。

| 測試使用的程式碼 | 上游測試結果 |
| --- | --- |
| 原版 | 50 通過、1 略過。 |
| 只改符號名稱 | 一份測試檔無法載入。其餘 35 通過、1 略過。 |
| 保留舊匯出別名與原本執行時名稱 | 恢復原先 50 個通過項目與 1 個略過項目，逐項身分與狀態一致。 |
| 從相容版本只移除舊別名 | 同一份測試檔再次無法載入。 |
| 從相容版本只移除執行時名稱的處理 | 49 通過、1 失敗、1 略過。失敗的是 `names a direct instance HarnessError`。 |

最後兩列只改動驗收用副本。這組結果分別證明舊匯入與執行時名稱在所選測試內的影響。是否繼續支援未納入測試的外部消費端，仍由套件維護者決定。[各版本、檔案及測試身分的驗收紀錄](evidence/symbol-rename-and-retrieval-2026-12-06.json)

## CLI

```shell
ih-neo related "invoice total" --workspace ./books --directory src --json
ih-neo related --job JOB_ID --workspace ./books --json
ih-neo rename preview --new-proposal --workspace ./books --session review --file src/invoice.ts --line 2 --column 17 --to invoiceNetAmount --tsconfig tsconfig.json --json
ih-neo rename show --workspace ./books --session review --job JOB_ID --scope --json
ih-neo rename apply --workspace ./books --session review --job JOB_ID --confirm PREVIEW_DIGEST --json
ih-neo rename status --workspace ./books --session review --job JOB_ID --json
```

工作台和 CLI 使用相同的工作與收據。模型的查詢、讀取和寫入工具按需提供。寫入取得當前提案權限後，核準卡可以打開相同預覽。可供代審的摘要必須包含原工作、提交、摘要和完整修改清單。清單超過代審可描述的範圍時，使用者仍可自行翻閱所有分頁。

## 實作與比對

檢索、監看、重試分別由 [code-retrieval](../packages/code-retrieval/README.md)、[workspace-watch](../packages/workspace-watch/README.md) 和 [tool-retry](../packages/tool-retry/README.md) 負責。編譯器提供[符號位置與風險證據](../packages/typescript-check/README.md)，[Git 提案](../packages/git-workspace/README.md)獨立核對及發佈。核心回合不需匯入這些實作。

[OpenCode 的工作區檔案監看](https://github.com/anomalyco/opencode/blob/045e9e3a23ff18c0026b1c504d83403e80d6f64a/packages/app/src/workspaces/files/watcher.ts)可對照通知與重新載入的分工。用 [DSH 的錯誤類別原文](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/util/error/src/index.ts)執行的[可重跑驗收](../audit/check-dsh-symbol-rename.mjs)，分別檢查 TypeScript 專案、上游兩份原始測試、公開名稱與執行時名稱。
