# 提示快取與用量

2026-12-04 在 Windows 以同一段工程對話重開 Neo Desktop Dev。DeepSeek Responses 的四個回合共產生六次模型請求。第四回合的 31,757 個輸入 token 有 31,360 個快取讀取，六次合計則有 193,692 個輸入和 97,280 個快取讀取。工具調用與冷啟動都計入總數。可在 Desktop 的「工具 → 上下文」或在原工作區執行 `ih-neo usage --session <id> --json` 查看自己的統計。[逐次收據與驗收](evidence/neo-packages-cache-2026-12-04.json)

| Dev 的實際回合 | 模型請求數 | 輸入 token | 快取讀取 token | 加權命中率 |
|---|---:|---:|---:|---:|
| 工程問題與工具往返 | 3 | 98,642 | 65,920 | 66.83% |
| 重開後追問 | 1 | 31,809 | 0 | 0% |
| 調整歷史選取後第一次提問 | 1 | 31,484 | 0 | 0% |
| 再次重開後接續 | 1 | 31,757 | 31,360 | 98.75% |
| **全部** | **6** | **193,692** | **97,280** | **50.22%** |

這批數字來自已選的 `deepseek-responses/deepseek-flash` 服務回應。每回合完成後從磁碟讀回相同累計。樣本包含真實討論和原始碼查閱。實際費用還取決於服務的讀、寫、普通輸入、輸出費率及訂閱方案。

## 用量統計

[每日趨勢與用量明細](usage-overview.md)支援按本地收據記錄日、連線、模型及會話查詢，並可從單日的未命中量回到原請求。

Desktop 的「設定 → 用量統計」會按目前實體工作區列出會話和模型。可以從「按會話」點入一段對話，查看其各模型明細。總 token 只計入同一嘗試中可配對的輸入與輸出。未命中包含快取寫入，能用同筆的總輸入減快取讀取取得。在 Anthropic 與 Bedrock 也可從普通輸入加快取寫入得出。各欄會標示部分回報的覆蓋次數。沒有用量收據的既有對話仍可開啟。CLI 用 `usage --all-sessions --json` 查詢相同工作區統計。[設定頁](../apps/desktop/src/UsageStatistics.jsx) · [跨會話與模型驗收](../apps/desktop/test/usage-statistics.test.mjs) · [Dev 與可攜版畫面和離線數字](evidence/usage-settings-2026-12-04.json)

## 長對話如何維持穩定前綴

系統指令保留固定文字與工具用法。變動的回合數、紀錄位置和大小留在本機診斷。歷史在預算以內時按原順序全數送出。超出預算時，保留較早的開頭及近期完整交接，為後續回合預留空間。積累了足夠的新工作後會更新保留範圍；可在「上下文」核對實際變動。[現行選取與成本觀測](./history-prefix.md) 一次工具往返繼續使用同一段前綴。模型能用 `read_history({previous:true})` 取回前一回合的原始輸入、最後採用的引導與最終回答。[選取器](../packages/history-context/src/index.ts) · [歷史查閱](../packages/history-context/src/recall.ts)

取同一對已發送請求，在本機重建傳輸格式。原先系統指令在第 488 個相同位元組後分歧，公開輸入開頭只有 24 列訊息一致，共 14,992 bytes。調整後系統指令和工具表完全一致，前一份輸入的 94 列全部保留，共 89,459 bytes。這個比對量的是序列化內容。服務端的命中 token 由上表獨立記錄。[模型轉接](../packages/ih-text-model/src/index.ts) · [穩定前綴驗收](../packages/history-context/test/window.test.mjs)

## 各協議如何處理

| 路由 | 請求與用量 |
|---|---|
| OpenAI Responses、Chat | 官方 API 的直接路由預設帶穩定的會話 key。其他相容端點可透過直接路由的 `IH_NEO_PROMPT_CACHE=automatic` 宣告支援。Responses 的 `input_tokens` 與 Chat 的 `prompt_tokens` 已包含快取讀取，另從 details 讀取 `cached_tokens`。較新的 Responses 模型支援 `prompt_cache_options.mode`、breakpoint 和 TTL，各項功能以所選模型為準。[OpenAI 指南](https://developers.openai.com/api/docs/guides/prompt-caching) |
| ChatGPT 訂閱 | 沿用專屬原生 adapter。Neo 在同一工作區、同一會話和用途使用穩定的 52 字元不透明 key。一般主會話的 `prompt_cache_key` 和 `session-id` 對應同一值。每一新回合建立新的作用域，同一回合各工具步驟共用。服務傳回的首個有效 `x-codex-turn-state` 限於該回合、client 和帳號。收到的標頭留在記憶體。送出的訂閱請求設 `store:false`。已用真實 adapter 與本機回應驗證封包，訂閱帳單和額度未在此量測。[官方 Codex 路由](https://github.com/openai/codex/blob/8e5955ebab2f6a9d8a7d531cd2791d478d44b5ac/codex-rs/core/src/client.rs#L802) · [訂閱封包驗收](../test/integration/subscription-cache.test.mjs) |
| Anthropic Messages | 具名設定可宣告快取策略。直接路由選 `automatic` 時，原生 adapter 在實際請求標記適用的系統、工具和使用者邊界，保留預設 TTL。完整輸入等於 `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`。讀與寫按各自費率計價。[Anthropic 指南](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) |
| Gemini | GenerateContent 從 `usageMetadata.promptTokenCount` 和 `cachedContentTokenCount` 取得包含快取在內的總量及讀取量。符合條件的模型可使用隱式快取。顯式快取涉及另一個資源的建立、保留與費用，需依模型和 API 選擇。[Gemini 指南](https://ai.google.dev/gemini-api/docs/caching) |
| AWS Bedrock | ConverseStream 回報的完整輸入為 `inputTokens + cacheReadInputTokens + cacheWriteInputTokens`。Neo 保留模型可用的隱式快取。顯式 `cachePoint` 屬於模型、區域與 API 的能力，目前 Neo 的通用入口只記錄用量。[AWS 指南](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html) |
| DeepSeek | 服務會自動儲存符合條件的共同前綴。Chat 的原生欄位有 `prompt_cache_hit_tokens`、`prompt_cache_miss_tokens`，Responses 則依該協議的 `usage` 取數。請求送出後由服務決定實際命中，冷啟動同樣納入報告。[DeepSeek 指南](https://api-docs.deepseek.com/guides/kv_cache/) |

直接路由接受 `IH_NEO_PROMPT_CACHE=default|automatic|off`。相容 Chat 端點在 `automatic` 時取得可用的會話 key，Responses 使用原生 key，Messages 生成顯式標記。`off` 會要求 adapter 移除可控制的快取提示，供應商仍可做隱式快取。具名 profile 使用其宣告的協議能力和配置，亦可用 `off` 關掉顯式提示。Gemini 和 Bedrock 的資源生命週期、OpenAI 的預熱或延長保留都有獨立設定和定價。Neo 的預設請求交給供應商處理其預設值。[路由組裝](../packages/local-session/src/model.mjs)

### 訂閱工具的選填欄位

有些 Responses 訂閱請求會把選填欄位標示為必填，並以 `null` 表示未指定。例如同樣是讀取一個檔案，省略 `version` 和傳回 `version: null` 可以產生相同的執行參數，卻會讓歷史請求的內容不同。Neo 只省略由轉接器明確轉換的空欄位，核准與執行使用同一組公開參數。正在進行的回合沿用收到的呼叫順序及原始參數。

對有明確身分的 OpenAI／Codex 訂閱，主機會在本機 `subscription-shapes` 目錄加密保存已完成回合的欄位位置、紀錄座標和核對摘要。保存範圍依工作區和會話世代分隔，每個會話的資料上限為 1 MiB。這份資料不含工具的欄位名稱、參數原文、提示、推理、檔案內容、授權資訊或提供商續接狀態。Windows 使用目前帳號的 DPAPI。啟動前設定 `IH_NEO_PROMPT_CACHE=off` 會停止這項讀寫，保留原檔。

回放前會核對模型路由、會話、原紀錄、呼叫順序、工具定義和執行參數。沒有可核對的資料時，直接使用公開紀錄。繼承的分支、其他提供商和舊會話不會補猜缺失的欄位。本機準備時若補回後超出請求上限，會先試用原本的公開歷史參數，再決定要保留多少歷史。這一步不重送請求，也不重跑工具。

冷讀取最多等候一秒。若讀取途中取消或逾時，本次開啟的會話會改用公開紀錄和記憶體中的新資料，保留磁碟原檔到下次開啟。當磁碟中的索引損壞時，舊回合回到公開紀錄。在確認會話和加密儲存可用後，主機可在關閉時以之後成功完成的工具批次重建索引。設定中的「重開後比較輸入」另行控制用量診斷基準。相同的歷史內容仍不能保證供應商命中，請以請求收據為準。

[轉接器回放](../packages/ih-text-model/src/subscription-shape.ts) · [主機與儲存](../packages/local-session/src/subscription-history.mjs) · [跨回合與冷重開測試](../packages/local-session/test/subscription-cold-replay.test.mjs)

## 用量如何計算

`@ih-neo/model-usage` 按模型實際開始執行的步驟記錄，區分重新嘗試與同一次串流的累計回報。僅在本機準備或估算候選請求時，計數維持原值。某次已開始執行但缺少供應商收據時，它只增加嘗試數。分子和分母都來自同一批回報可核對的嘗試。有效的零命中進入分母，缺少讀取數或總輸入的嘗試留在覆蓋數，寫入數單獨顯示。同一次嘗試的累計計數倒退會標為異常並退出比率。使用者可同時看到命中率、實際讀取／輸入 token 和覆蓋的嘗試數。[用量套件](../packages/model-usage/src/index.ts) · [數值案例](../packages/model-usage/test/usage.test.mjs)

已觀測收據存入狀態目錄的 `usage/`，與主要 `sessions/` 分開。每份紀錄綁定工作區實體、會話及出生紀錄 digest。同一步驟重送收據時核對原值，寫入確認遺失時重新開啟核對一次。離線查閱只需要現有會話的讀取權。主日誌保存對話，附屬帳本保存數量與結果。程序在收到服務回應後、寫入帳本前異常結束，當次數字可能缺失。[帳本](../packages/local-session/src/usage-store.mjs) · [寫入確認遺失驗收](../packages/local-session/test/usage-store.test.mjs)

## 參考專案

截至 2026-12-04，Codex 將 body key 的 session-derived、custom、omit 策略與訂閱的 session-id 標頭分開，重用同一回合的服務暫態。Pi 限制 key 到 64 字元，並分開組裝 Codex 訂閱請求。Neo 的預設主會話採穩定且短的 key，保留每回合獨立的暫態。[Codex](https://github.com/openai/codex/blob/8e5955ebab2f6a9d8a7d531cd2791d478d44b5ac/codex-rs/core/src/client.rs#L802) · [Pi key 長度](https://github.com/earendil-works/pi/blob/203feefb97725c489576acdab3669b173778442d/packages/ai/src/api/openai-prompt-cache.ts#L1) · [Pi 訂閱請求](https://github.com/earendil-works/pi/blob/203feefb97725c489576acdab3669b173778442d/packages/ai/src/api/openai-codex-responses.ts#L276)

OpenCode 逐家宣告相容端點是否接受 body key。DSH 從原生協議回報讀取用量，獨立計量模組處理未回報的欄位。Neo 讓協定套件負責 wire 格式，由獨立套件歸一並核對用量。[OpenCode](https://github.com/anomalyco/opencode/blob/56d76110561f60a4dc4e11fbdcf59fbe6ce85366/packages/core/src/plugin/provider/prompt-cache-key.ts#L24) · [DSH 協議轉接](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/llm/llm-deepseek/src/translate.ts) · [DSH 用量歸一](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/llm/token-meter/src/turn-usage.ts#L94)

## 舊 IH 的實際結果

以 GitHub 標籤 `v0.1.18` 的原始碼和本機已安裝的 `0.1.18-rc5` Gateway 各執行同一批新編寫的離線案例，均呼叫真正的協定 client。桌面統計的案例同時經過原版彙總函式與 Desktop 預設使用的觀測查詢。測試資料、訂閱身分與傳輸回應均為人工樣本。[對照程式](../audit/probe-legacy-cache.mjs) · [舊版原始碼](https://github.com/ivankwanpn/I-harness/tree/e74619234fefd1af48e5943031042e8ce304f245)

| 操作 | GitHub v0.1.18 | 本機 rc5 |
|---|---|---|
| ChatGPT 主會話重用 key，同回合保留 turn-state，新回合清除 | 通過 | 通過 |
| 相容 Chat 設 automatic，只提供核心的會話 key | 本文省略 key；Responses 同設定會帶 key | 相同 |
| Chat 待辦改動，檢查第一則 system 訊息 | 第一則內容改變 | 相同 |
| Gemini 關閉顯式快取，分別使用兩種原生欄名 | 清除 `cachedContent`，`cached_content` 仍送出 | 兩種均清除 |
| 同一嘗試 1,000 輸入，累計快取讀取由 800 降到 100 | 桌面查詢回 10%，該筆標為完整 | 相同 |
| 明確命中 800／1,000、一次已知零命中 0／1,000、一次未回報 | 2／3 筆可算，加權 40% | 相同 |
| 模擬 DeepSeek Chat 同時回報總輸入、命中、未命中和輸出，提供完整測試價目 | 可算命中率，金額為未知 | 相同 |

舊核心從 session ID 產生穩定 hash。訂閱 adapter 綁定作用域和帳號，對支援的模型會把穩定的 developer 指令與可變尾部分開。一般 Chat 把整段系統文字放在最前面，待辦、環境或 hook 更新時，後續相同歷史也可能失去相同前綴。實際重算程度取決於上游服務。舊計價器要求快取寫入數值齊全，DeepSeek Chat 通常提供讀取和未命中兩桶，故測試得到未知金額。它也區分 API 與訂閱。Neo 將可核對的數量與費用估算分開保存。設定中的明確價目可按模型、計費方式及幣別回算已知 token 小計，並列出完整與部分可估算的嘗試次數。[舊核心請求](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/core-agent/src/agent/request-input.ts#L18) · [舊系統指令](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/session-executor/src/assembly.ts#L1546) · [舊計價器](https://github.com/ivankwanpn/I-harness/blob/e74619234fefd1af48e5943031042e8ce304f245/packages/usage-stats/src/aggregate.ts#L164) · [DeepSeek 計價方式](https://api-docs.deepseek.com/quick_start/pricing)

### 子模型的用量

子會話審閱和歷史摘要有各自的模型綁定、嘗試收據及快取計數，費用歸入發起工作的會話。摘要重用量與提供商的 prompt 快取分開計算。直接重用已保存的摘要時沒有模型請求，也不會虛增快取命中 token。可在「設定 → 用量統計」依會話和模型核對。未收到用量資料的嘗試保留為未知。[工作收據](desktop.md#子會話與歷史摘要)

## 從會話總量查到原請求

進入「設定 → 用量統計」，在統計範圍選擇會話後，展開「逐筆模型請求與重試」。頁面依用量收據提交時間排列，可按用途過濾，並逐次查閱輸入、快取讀取、未命中、快取寫入、輸出和總量。有效的零保留為零，未回報的數值維持未知。重試各有一列，總量要求同一次嘗試的輸入與輸出都可核對。背景已派送但尚無用量收據時，另列筆數。

CLI 可用 `ih-neo usage --session ID --requests --json`。用 `--purpose review` 查看審閱及目標核對，或將上一頁的 `next` 傳給 `--before`。同一個工作台可繼續翻閱已開啟的快照。另一個程序遇到新收據或來源變更時會要求重開第一頁。查看用量不會呼叫模型。

新的收據還可顯示同一實體工作區、同一會話及用途上一次實際執行的公開 Neo 輸入。例如訊息是接在原前綴後面、工具清單或指令是否更動、模型路由是否可確認相同。只有最後選用的請求會留下比較資料。預設只在記憶體中比較近期輸入。收據保存數量、變更旗標與前一步座標。選用跨程序比較時，收據另附來源狀態和兩次送出相隔的時間。舊收據不補寫。各供應商仍自行轉換輸入、匹配快取、計量並回報讀取數。[工具呼叫編號的實測與參考專案](tool-call-identity.md)

指定的 DeepSeek 長對話副本實際討論了兩輪。兩筆共 59,732 個輸入 token，其中命中 58,880 個，未命中 852 個，另有 332 個輸出 token。第二筆保留上一筆全部 93 則公開訊息，再附加兩則。這是同一批請求的本機觀測與供應商計量，不能單憑此例推定每次變更的命中率。[實際收據與五種協議的同源驗收](evidence/model-request-usage-2026-12-05.json)

## 重開後比較輸入

在「設定 → 用量統計 → 本機輸入比較」開啟「重開後比較輸入」，或對指定工作區執行 `ih-neo usage-cache enable --workspace DIR`。預設關閉。開啟後的第一筆建立基準，不會重送以前的提示。重開後可在同一段會話的「逐筆模型請求與重試」展開該筆收據。CLI 可用 `ih-neo usage --requests --session ID --json`。只讀用量或變更選項都不呼叫模型。

- **供應商計量**顯示可核對的輸入、命中及未命中 token。未回報、只回報部分嘗試、計數矛盾與確實命中零個 token 分開呈現。歷史用量以當時收據保存的計數為準。
- **本機比較**顯示送交模型轉接器的指令、工具、訊息順序與已知路由。同一實體工作區的同一會話及用途各保留最新基準，分支使用自己的基準。重新開啟須能核對前一筆的原用量收據。未取得收據、順序不符、保護機制不可用或診斷逾時，仍允許一般對話，並在本筆資料標明限制。模型結束後最多再等待比較 300 毫秒。若逾時，原收據仍保存供應商數字，及時完成的後續核對可供下一筆比較。每次派送或工具步驟都不會追加一份永久指紋歷史。
- **隱私與停用**。基準以該工作區及會話專用的鍵控摘要比較，不保存提示原文、工具定義或圖片。Windows 使用目前使用者的 DPAPI 保護金鑰。Windows 的工作區狀態應存放在僅供目前帳戶寫入的本機目錄。Unix 使用屬於目前使用者的私有目錄與金鑰檔。持有同一系統帳戶的程式仍在相同信任範圍。啟用及清除後都以新的金鑰開始。停用先撤回舊程序的寫入權，再清除舊基準。若檔案不可核對，畫面會標示舊金鑰尚待清除。可用 `ih-neo usage-cache status|clear|disable|retry-erasure --workspace DIR` 查詢或操作。即使清除基準，既有對話和用量收據仍會保留。系統備份的移除需另行處理。

例如 Neo 核對出前 40 則訊息未變且路由相同，而供應商回報 0 個命中 token，兩項資訊都會保留。原收據位置可分別核對本筆與比較用上筆的輸入 ID、起點和步驟。這些資料無法判定服務端是否移除了快取、使用哪部機器或如何選取匹配邊界。重送會建立另一筆用量，無法驗證先前的服務端狀態。此選項不更動模型請求、服務端快取設定或計價。[DeepSeek 的匹配規則與命中數](https://api-docs.deepseek.com/guides/kv_cache/)與 [OpenAI 的快取與路由說明](https://developers.openai.com/api/docs/guides/prompt-caching)分別定義各自服務的行為。

介面沿用既有用量畫面，參考 [DSH 的回合用量面板](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/client/ui-chat/src/client/chat/TurnUsagePanel.tsx)、[ZCode 的供應商計數整理](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/adapters/src/model/runner-normalization.ts)、[OpenCode 的 Responses 解析](https://github.com/anomalyco/opencode/blob/7a7e07d172233c31e3c000020a8bbf8af34097d9/packages/ai/src/protocols/open-responses.ts)與 [Pi 的 Responses 用量處理](https://github.com/earendil-works/pi/blob/ab8525f0c68f195091be45f8e624b457627b7f12/packages/ai/src/api/openai-responses-shared.ts)。保存在本機並於重開時核對原收據，是 Neo 在這個工作流程中新增的功能。

本機可攜版和 Dev 都已分別在兩個程序核對前一筆原收據。指定的長對話副本另用 DeepSeek Responses 續聊一輪，最終兩版離線重開後得到相同計數。五種協議的實際請求內容另以本機端點逐位元組比對。[驗收紀錄與測量限制](evidence/cache-continuity-2026-12-06.json)

## 從原收據核對費用

在「設定 → 用量統計」選擇會話，展開「逐筆模型請求與重試」的一筆紀錄即可查看本筆費用。已有本機價目時，可展開每次嘗試的計價 token、每百萬單價和金額。重試逐次計算。輸入可能已含快取，同價且無法分列的數量會留在合併計價的那一列。範圍不足時只顯示可核對的小計。留空的費率、供應商沒給的值、實測的零各有不同含義。

「讀取價差」只比較已命中的讀取 token 使用普通輸入單價或快取讀取單價時的差額。它不包含寫入、保留時間、不同輸出、固定月費、稅項或重新執行的成本。價目採本機目前版本回算，未宣稱持有供應商帳單。窗內同一頁試算會沿用該頁的原收據和價目版本。儲存新的本機價目不會改寫舊收據。

選定的 Responses 訂閱路由若帶有執行環境明確識別的訂閱能力，新收據會保存 `billingKind: subscription`。只有實際選用的路由能提供這項證據。主回合、旁問及背景模型各自依自己的路由記錄。這種收據不會套用 API 單價或產生 API 快取價差。缺少證據的舊收據沿用明確配置的單一計費方式。同一路由同時有 API 與訂閱設定時，舊收據的計費方式維持未知。價目編輯只會變更所選的計費方式。較早的 Neo 版本仍可讀取 token 用量，但不認得新增的訂閱標記。

DeepSeek 使用者可在明細按「用 DeepSeek 公開牌價試算」，用同一筆計數分別核算離峰和尖峰。僅對官方列名的模型及其已確認別名、相容的 Chat、Responses 與 Messages 協議開放。模型名相同不保證使用的是官方服務。未選擇時不試算，選擇後也不會變更本機價目、模型設定或會話合計。日期標明查核來源的時間。不依提交收據的時間猜供應商採用的時段。「查看原 token 與算式」按嘗試列出參與計價的數量和單價。即使沒有前綴比較基準，只要已回報命中零個 token 且已知兩個單價，這一筆的輸入讀取價差就是零。未命中原因和實際支付金額仍各自需要證據。公開牌價與最新公告以 [DeepSeek 計價說明](https://api-docs.deepseek.com/quick_start/pricing/) 為準。包含依保留期分級的寫入時，[Anthropic 會按寫入期限分列](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)。Neo 的現有用量收據只保留寫入合計。若合約沒有統一單價，應保留寫入單價空白，明細會指出未能估算的部分。

CLI 可用 `ih-neo usage --session ID --requests --prices` 查看本機價目明細，或使用 `--public-prices deepseek` 加入兩個官方參考情境。兩種查詢都可加 `--json`。不加價格選項時保留原本的用量輸出。詳見[定價套件](../packages/usage-pricing/README.md)與[公開資料快照](../packages/usage-pricing/PUBLIC-TARIFFS.md)。

介面參考 [DSH 的回合用量](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/client/ui-chat/src/client/chat/TurnUsagePanel.tsx)與 [Pi 的分項費用](https://github.com/earendil-works/pi/blob/ab8525f0c68f195091be45f8e624b457627b7f12/packages/ai/src/models.ts)。[OpenCode](https://github.com/anomalyco/opencode/blob/7a7e07d172233c31e3c000020a8bbf8af34097d9/packages/core/src/session/usage.ts)也將服務回報的費用與本機目錄估算分開處理。[ZCode](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/adapters/src/storage/session-store/repositories/usage.ts)保留會話用量記錄。Neo 在既有設定提供查詢，計價套件可獨立使用。

Dev 與可攜版均能在本機打開原收據並顯示試算算式。兩版另以真實 HTTP 503 驗證重試的未知費用、以五套本機協議核對計數，並在隔離資料上驗證訂閱價目不混入 API 費用。[跨版本實測、長對話與交付紀錄](evidence/request-pricing-2026-12-06.json)
