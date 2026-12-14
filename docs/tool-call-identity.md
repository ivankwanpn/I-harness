# 工具呼叫編號、重播與提示快取

## Neo 確實碰到的情況

Google 的 [GenerateContent 規格](https://ai.google.dev/api/generate-content#FunctionCall) 允許模型省略 `functionCall.id`。如果有提供，工具結果應對應該編號。先前的 Windows 可攜版 `4876ca05` 用真實 Gemini 轉接器接收本機服務的一筆無編號讀檔時，回傳 `MODEL_INVALID_TOOL_CALL`。只有第一筆 HTTP 請求抵達，讀檔沒有執行。這是可重現的相容性問題，測試不涉及線上 Google 帳號。

另一種情況是兩次不同模型回覆重用了同一個公開編號。Neo 的日誌原本就用回合、請求位置和呼叫編號配對。舊的送出邏輯卻會在後面的呼叫出現時替前面那筆改名。以五則已送過的訊息重建相同歷史，只剩第一則訊息逐位元組相同。這影響可共用的公開前綴。供應商實際快取了多少，仍須看該次服務回報。[DeepSeek 快取說明](https://api-docs.deepseek.com/guides/kv_cache/) · [OpenAI 提示快取](https://developers.openai.com/api/docs/guides/prompt-caching)

指定的 DeepSeek 長對話另行檢查了 121 次工具呼叫，沒有重複編號。該會話第一筆命中較少，現有觀測無法判定原因。

## 參考專案

以下先核對 2026-12-05 各官方倉庫當時的 HEAD，另查了 Pi 的[正式發行 v1.8.0](https://github.com/earendil-works/pi/releases/tag/v1.8.0)（提交 `867444aa`）。該發行版與所查主分支的兩個相關來源檔相同。這些程式處理的層級不同。只參考一般 Gemini API 的配對設計，Neo 不接入 Google 訂閱。

| 專案 | 在原始碼或測試中看到的做法 |
| --- | --- |
| OpenCode | Gemini 在單次回覆保留首次出現的供應商 ID，缺號或重號時產生 UUID。另有跨請求檢查自產 ID 不重複的測試。[轉接器](https://github.com/anomalyco/opencode/blob/5b2875caf8c39163786e06fdcbad434b052fed55/packages/ai/src/protocols/gemini.ts#L723-L733) · [跨請求測試](https://github.com/anomalyco/opencode/blob/5b2875caf8c39163786e06fdcbad434b052fed55/packages/ai/test/provider/gemini.test.ts#L1726) |
| Pi | Gemini 遇到缺號或本回覆已用的 ID，以工具名、時間與程序計數器補編。換模型而需要調整 ID 時，同時映射後續結果。[接收](https://github.com/earendil-works/pi/blob/867444aa64f64a5dd69efe74a620530fa5fd37ea/packages/ai/src/api/google-generative-ai.ts#L205-L211) · [結果配對](https://github.com/earendil-works/pi/blob/867444aa64f64a5dd69efe74a620530fa5fd37ea/packages/ai/src/api/transform-messages.ts#L110-L116) |
| DSH | DeepSeek Messages 序列化時按助理呼叫批次建立待配對集合。一批有明確重號、結果找不到呼叫、或缺少結果時皆明確拒絕。[批次驗證](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/llm/llm-deepseek/src/serialize.ts#L131-L146) |
| ZCode | 服務端工具在不同回覆重用同一 ID 時，壓縮分組仍以持久化訊息區分，保留各自呼叫和結果。[跨回覆重號回歸測試](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/adapters/tests/provider-builtin-tool-rounds.test.ts#L682-L692) |
| Codex | 歷史工具結果以對應的 ID 與項目類型配對。Code Mode 的單一 cell 發現進行中的巢狀呼叫重號時，會使其結果綁定失效。這是巢狀結果的保護，不能由此推論它對全部歷史重新編號。[結果配對](https://github.com/openai/codex/blob/b787c57d574c8883788c3b72be7dc5850ad4352c/codex-rs/core/src/tools/executed_tool_calls.rs#L1107-L1118) · [巢狀呼叫](https://github.com/openai/codex/blob/b787c57d574c8883788c3b72be7dc5850ad4352c/codex-rs/core/src/tools/executed_tool_calls.rs#L877-L884) |

## Neo 的處理邊界

- Gemini 確實沒給 ID 時，在收到完整批次後、提交工具請求前補一次唯一編號。已提供的 ID 保留。工具結果和後續程序從日誌取回同一編號。
- 同一批明確重號仍拒絕整批，避免猜測有副作用的工具是否該執行兩次。其他協議沿用原本的驗證。
- 跨回覆的公開 ID 衝突，依歷史順序替後來的呼叫與結果分配傳輸用別名。公開日誌保持原樣。以後才出現的 ID 即使與先前別名相同，也不會擠掉先前的配對。
- 正在把結果交還給剛發出呼叫的模型時，優先保留這一批原本的 ID。原生續接依賴的編號也須保持原樣。這時不能保證公開前綴不變，也不能憑空重建供應商的續接資料。

[轉接實作](../packages/ih-text-model/src/index.ts) · [公開與原生 ID 的測試](../packages/ih-text-model/test/tool-call-ids.test.mjs) · [真實 Gemini 轉接器及跨程序驗收](../apps/cli/test/gemini-tool-identity.test.mjs)

在三個獨立 CLI 程序重開同一會話的受控實測中，兩次工具回覆重用同一供應商 ID。比較最後兩次冷開啟的完整公開訊息，Chat 從 2/6 提升到 6/6 則逐位元組一致，Responses、Messages、Gemini 和 Bedrock 均從 1/5 提升到 5/5。此數字僅計訊息，不包含供應商快取判定。[本機傳輸與收據](evidence/model-request-usage-2026-12-05.json) · [可重現程式](../audit/check-tool-wire-prefix.mjs)
