# 長對話的模型輸入

Neo 先以 **96 KiB** 的先前對話訊息準備第一份本機候選。短對話直接使用原文。長對話若能取得本次模型的完整輸入估算及有效容量，會嘗試帶回更多原文，並用相同模型重新量測。在容量未知或量測不完整時，沿用已有證據的候選。每次更換模型，均依該回合實際選擇重新計算。

歷史大小使用完整訊息陣列的 JSON UTF-8 位元組數，包含文字、工具參數、結果、格式及實際需要的圖片成本。當前回合保留原提問與未結算的工具操作。所有工具結果均以完整原文寫入會話。大型結果可以先交給模型一段有來源的摘錄。歷史位元組、模型 token 容量、輸出上限與 HTTP 本文各自計量。

CLI 和 Desktop 均可在啟動時指定 `--history-bytes N` 固定上限。明訂 98,304 bytes 也會保持固定。短對話沿用全部歷史。需要縮減時，上一個已完成回合的使用者原文、已採用的引導和最終回答優先使用整份歷史預算。本機主機在已提交的回合邊界建立固定前綴，保留較早的開頭與近期交接，之後的完整問答依序附加；舊開頭會隨新工作輪替。[穩定前綴與預算](./history-prefix.md)。這會保留同一段歷史直到下一次縮窗。如果連上一組問答也放不下，模型可依紀錄位置查回。內容維持原來次序，同一回合後續的工具往返沿用同一組歷史訊息。[選取策略](../packages/history-context/src/index.ts) · [核心派工](../packages/core/src/session.ts)

曾用 `--history-bytes 1200` 壓測一段帶圖片的工程對話。前一組問答需要 879 bytes，原先分給近期對話的 743 bytes 導致它被更早的回答取代。以同一份日誌、提問、圖片和模型重送，修正前帶入紀錄 164、166，修正後帶入 183、185，兩次都送出當前紀錄 186。用預設 98,304 bytes 衡量同一份前綴，原先已能容納上一組問答。桌面詳情和 CLI 事件均可查出本次使用預設或啟動參數。

參考專案用不同單位計算何時壓縮及保留多少近期內容。OpenCode 的近期預設為 15,000 tokens，Pi 為 20,000 tokens。DSH 的基本策略按輸入空間計算，總容量 200,000、預留輸出 32,000 時，原文尾段為 26,880 tokens。Codex 本地壓縮另有 20,000 tokens 用來保留使用者訊息。這些數字的計量對象各異。[OpenCode](https://github.com/anomalyco/opencode/blob/7c5e2aa5b73cb3208bce8489c5ea05f79790a1f6/packages/core/src/session/compaction.ts#L274) · [Pi](https://github.com/earendil-works/pi/blob/4fcd17e92adaf1595e206768dbbd2904b1147595/packages/coding-agent/src/core/compaction/compaction.ts#L126) · [DSH](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/compaction/compaction-basic/src/config.ts#L191) · [Codex](https://github.com/openai/codex/blob/5d4f487e643d17c7eb0d04617631866998b44823/codex-rs/core/src/compact.rs#L70)

桌面會顯示本回合帶入多少個先前回合，可展開查看原始與所選位元組數。CLI 的 `--stream-json` 在真正使用視窗時發出 `context/window` 通知。這是該次執行的觀測；離線重送回傳原來的提交收據。完整會話與工具紀錄仍在同一份 JSONL。

在右側「上下文」可查看本筆[輸入分項與背景自動摘要](context-meter-and-automatic-summary.md)。桌面輸入 `/compact [指示]` 會先中止目前回合，再用目前模型自動摘要較舊的已完成訊息並立即套用（保留最後一則訊息）；[背景自動摘要](context-meter-and-automatic-summary.md#接近容量時自動摘要) 可依會話另行啟用。摘要門檻、隨容量縮放的保留量、訊息切點與模型訊息投影由 [`@ih-neo/compaction-dsh`](../packages/compaction-dsh/README.md) 提供，本機縮減仍預設可用。

## 整份 HTTP 請求的預算

`--request-bytes N` 對每一整份已準備的 HTTP JSON 本文設硬上限，包含系統提示、工具定義、所選歷史、當前輸入和已提交的工具往返。三種受測 adapter 都能在傳輸前量出原生封包。主機執行的就是被選中的那份 prepared request。若 adapter 只能估算 SDK 指令而無法量出 HTTP 本文，明確設定硬上限的請求會得到 `REQUEST_SIZE_UNAVAILABLE`。

第一份候選超限時，主機量出保護當前輸入與查閱工具的最低成本，按比例縮小可替換的歷史。第一份候選可用且仍有歷史被移出時，主機最多再準備五份逐步擴大的本機候選。每次擴大最多四倍，保留模型輸入上界的 5% 供後續工作使用，另核對 HTTP 本文上限。後續候選若缺少必要量測，就保留先前符合限制的版本。擴窗不能擠掉原來放得下的指引。這些探測只在本機進行，最終選中的版本才送給供應商。

只有經過擴窗的首筆請求，若供應商在任何輸出前已明確拒絕過大的輸入，而且新請求已通過路由重置、上限和縮減核對，才會另送一次較小的請求。兩筆都記入用量。一般錯誤、量測未縮小、已產生輸出、沒有重置證據及第二次拒絕均不會觸發這次重送。[本機選取與重送](../packages/core/src/expanded-history.ts) · [切換模型、指引優先與回歸案例](../packages/local-session/test/measured-history.test.mjs)

同一回合開始送出後，歷史前綴與原生續接狀態保持綁定。後續工具結果若使硬上限無法滿足，會在該步送出前以 `REQUEST_BYTES_EXCEEDED` 結束。已發生的工具結果仍可離線查回。CLI 的 `model/size` 事件與 Desktop 詳情分別列出準備次數、精確本文大小、完整覆蓋時的本機 token 估算及已知上界。這些是送出前觀測，計費量由提供端回報。

在 10,000 bytes 的驗收中，最初的實作送出了 9,519 bytes，但下一步 10,212 bytes 已超限。調整之後三筆實際 HTTP 本文分別為 6,563、7,256、8,745 bytes，原始收據成功查回。另一案例的工具回傳 12,000 字元；該工具結果完整提交，超額的後續請求沒有抵達 HTTP 對端。[逐步實測](evidence/prepared-context-2026-12-03.json) · [原生預算驗收](../apps/cli/test/prepared-budget.test.mjs)

## 查回原始需求與收據

歷史縮窗時，模型可以在當前會話已完成的前綴內使用兩個唯讀工具。查詢本身走原有工具請求及結果的提交路徑。

- `search_history` 依字面文字、說話者、原工具名稱或完成回合的 ending revision 查找紀錄。例如 `{"tool":"verify_tests","limit":2}` 會定位原本的測試工具結果。可帶回 `nextBefore` 繼續向前查找。一般搜尋優先回傳原始來源，指定回合或查詢工具名稱時也能查到過去的查閱紀錄。
- `read_history({previous:true})` 會直接讀回上個完成回合的使用者原始輸入、最後採用的引導與最終回答。`read_history` 也可在指定 revision 讀取原文字、原工具呼叫清單或公開訊息 JSON。回覆標明回合邊界、原角色、工具和錯誤碼。長文字用 `nextOffset` 接續，位置以 UTF-16 code units 計算，保留原本的字串與完整代理對。

搜尋結果會標明 `complete`。值為 `true` 時，`snippet` 已含該欄位的全部原文，可以直接引用。多個已知且彼此獨立的 revision 可在一次 `read_history` 傳入 `revisions` 陣列，API 按要求順序回傳 `records`。一頁最多 12 筆，共用 4,096 個 UTF-16 code units。出現 `nextIndex` 時，傳入從該位置起剩下的 revision。要繼續讀取任一長欄位，可使用該筆的 `revision` 和 `nextOffset`。個別無法讀取的欄位會有 `readError`，原工具本身的失敗保留在 `errorCode`。

搜尋每頁最多 12 筆，讀取每頁最多 4,096 個 UTF-16 code units。模型要求較大的頁面時，兩個工具都會交回一頁有效結果與可續讀的游標。這來自一次真實使用經驗，模型曾連續要求 30、50、20 筆，收到五次籠統的參數錯誤後未能回答。[實測紀錄](evidence/portable-2026-12-03.json)

查閱能力綁定原會話、正在執行的 input、起始 revision 及 AbortSignal。待送、未確認和未完成的交換不會被當成已完成對話發給模型。歷史讀取無須開啟第二個 writer 或執行另一筆模型摘要。[查閱實作](../packages/history-context/src/recall.ts)

## 進行中回合的大型結果

工具完整提交結果後，若內容超過 32 KiB UTF-8、且當前回合仍可呼叫工具，模型先收到開頭最多 1,024 個 UTF-16 code units、原始 revision、工具名稱、內容長度與雜湊。一般 16 KiB 檔案頁連同其常見 metadata 仍可直接交付。每份摘錄只建立一次，同一回合的後續模型請求沿用相同訊息物件，原工具呼叫、錯誤狀態及供應商的私有續接資料保持配對。

模型可用 `read_tool_result` 讀取該次提交的指定位置，或以 `find` 在原文定位字面文字。回傳的每頁最多 4,096 個 UTF-16 code units。`contentJsonSha256` 是將完整結果字串經 `JSON.stringify` 後以 UTF-8 計算的 SHA-256，包含字串本身的引號與跳脫。讀取由原回合的身分和活躍狀態授權，完成、停止或換回合後即失效。重開時可用 `history --events --json` 核對原始 JSONL 事件。

若使用者明確設定工具額度，且剛好已用完，最後一批新結果會以原文交給模型產生文字答覆。整份請求仍須符合使用者設定的 `--request-bytes`。桌面請求詳情與 CLI 的 `model/size` 事件會標明該步使用了幾筆工具結果摘錄。[當前回合讀取](../packages/history-context/src/result-pages.ts)

任務需要逐字核對整份結果時，可以用 `read_tool_result` 同時傳入原本的 `revision` 和 `whole: true`，一次取回已提交的全文。整份讀取與分頁參數互斥，後續送往模型的封包仍須通過相同的位元組檢查。查回的內容保有來源雜湊。後來用 `search_history` 查找同一段文字時，預設以原始產出為來源；需要追查那次讀取本身可指定工具名稱或回合邊界。

若讀檔前就知道需要整頁，`read_file` 可傳 `inline: true`，在第一次交付便送出該頁原文。一般工作區與 Git 提案都支援。檔案範圍照原本的 `offset`、`maxBytes` 和版本驗證處理，有剩餘內容時仍帶回 `nextOffset`。

## 驗收

2,048 回合的三組實驗共用同一份已提交前綴與相同提問。完整歷史加上工具定義等資料，首筆約 3.38 MB。預設視窗帶入 64 個先前回合，首筆約 100 KB。原隨機識別字只存在舊工具結果；受控對端依 `search_history` 與 `read_history` 的實際回覆找回它，三筆 HTTP 合計約 302 KB。三種協定都核對原日誌前綴與離線重送。[可重跑的探針](../audit/probe-model-history.mjs) · [逐協定數據](evidence/history-context-2026-12-03.json)

在真實 Neo Dev 改碼對話中，刻意以 1,200 bytes 使五個先前完成回合全數留在歸檔。DeepSeek 從原始 revision 39、49 找回兩份隔離測試收據，回答中的兩個 Git SHA 與兩個 stdout SHA-256 均逐字對上日誌。這次只有查閱工具被叫用，提案及原前綴保持一致。

## 2026-12-03 實測的工具資料量

來源 `0689a3a6` 把 80 筆不同的隨機原文放進 2,048 回合的會話。逐筆和批次讀取的內容雜湊完全相同。另一項驗收必須讀完前一筆才知道下一個檔名。它以同一份 53,179 bytes 的工具結果，對照本機可攜版 `61137191` 和新程式。兩者均只執行一次原始讀檔。下表計算各次實際 HTTP 請求本文的位元組總和。

| 協定 | 80 筆獨立查閱，逐筆 → 批次 | 相依查閱，重送原文 → 按需讀取 |
|---|---:|---:|
| Chat | 1,532,387 → 99,060 | 389,408 → 39,441 |
| Responses | 1,388,612 → 97,124 | 387,680 → 37,204 |
| Messages | 1,505,981 → 97,912 | 388,710 → 38,373 |

批次查閱由 81 次模型請求降至 8 次。相依查閱由 8 次增至 9 次，模型先收到 1,281 bytes 摘錄，再讀回指向下一個檔案的原文。[獨立查閱探針](../audit/probe-model-history.mjs) · [相依查閱探針](../audit/probe-tool-result-pages.mjs) · [逐協定收據](evidence/full-tool-results-2026-12-03.json)

在需要每一個位元組的任務中，另以同一份 39,123 bytes 報告驗證 Chat 協定。逐頁讀完需 13 次請求、501,333 bytes。先取摘錄再以 `whole: true` 讀完需 3 次、77,762 bytes。預先指定 `inline: true` 需 2 次、54,359 bytes。三條路徑完整重建的檔案 SHA-256 相同。這些數據只涵蓋 HTTP 請求本文，使用者端延遲及供應商計費另計。

另一次驗收在收到摘錄後，實際改寫測試工作區中的檔案。對已提交的 revision 要求全文，取得的是修改前的內容。下一次明確讀取工作區，才取得修改後的內容。Dev 和可攜版的三種協定均核對了兩份原文及雜湊。[可重跑的來源變動驗收](../audit/probe-committed-source.mjs) · [結果與原始證據](evidence/full-tool-results-2026-12-03.json)

在真實 UTF-8 改碼對話中，第一次執行帶了驗收用的 4,096 輸出 token 上限，模型回報截斷。重新開啟 Dev 後，時間線明確顯示回答未完成及 `MODEL_TRUNCATED`。使用模型設定並聚焦追問後，DeepSeek 批次查回第 39、49 筆完整收據，正確對應兩個受測 commit 的 8/8 及 10/10。可攜版的另一場真實討論讀取 39,123 bytes 的工程報告，從原收據定位當時的測量檔，再讀取該檔。三次工具呼叫取得的數字逐一對上當時的檔案。[工作台及真實對話驗收](evidence/result-pages-2026-12-03.json)

## 參考版本

DSH 依已定價的範圍選切點，保留可重播的工具交換。Pi 提供保留近期 token 的切點與結構化摘要。OpenCode 的 compaction 區分預估壓力和供應端已拒絕的 overflow。Neo 的摘要壓縮沿用 DSH 的容量政策與訊息切點，本機歷史選取仍以完整交換和可核對邊界為準；此處的位元組策略可在本機完成，查回資料時只交付需要的原文。[DSH 選區](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/compaction/compaction-basic/src/region.ts#L110) · [Pi 切點](https://github.com/earendil-works/pi/blob/5c837e5c06d20af3465787e789d6136994ec7cc3/packages/coding-agent/src/core/compaction/compaction.ts#L448) · [OpenCode](https://github.com/anomalyco/opencode/blob/1aeddc0dbcdb8956e1f7920b9186f715357011be/packages/core/src/session/compaction.ts#L49) · [參考專案版本](upstream-2026-12-02.md)

## 相鄰兩輪的快取觀測

在同一條真實對話中，使用同一份歷史摘要及 98,304 bytes 的歷史預算時，兩輪選中的歷史仍可能不同。一次觀測從 95 則、95,410 bytes 變為 72 則、74,606 bytes。同時供應商回報的快取讀取量從 28,544 / 29,002 輸入 tokens 變為 6,016 / 23,174。用合成的長對話可重現本機按完整回合裁切後的前綴變化。供應商端的路由、保存期限與實際比對邊界均未被直接觀察，這組數字不能單獨認定遠端原因。評估改動時應同時比較未命中 tokens、輸入總量及尚可查回的近期原文。[當次證據](./evidence/session-relations-2026-12-07.json)

預設歷史中較大的原始工具回傳可以用可核對的摘錄表示。[工具輸出參照及完整歷史模式](./recorded-outputs.md)說明何時會套用。
