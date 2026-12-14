# 前景工具取消與驗證輸出的已知限制

2026-12-07 在與產品 `f860f866` 相同的執行路徑，以本機合成案例確認兩個不同問題。下列紀錄保留修正前的現象。第 26 項的交付範圍與操作方式見[前景工具的等候期限](./foreground-tool-deadlines.md)。驗證器輸出仍獨立追蹤。

## 工具已收到取消，服務可能仍在執行

一個前景工具在接到取消事件後繼續等待外部服務。觀測到一次模型呼叫、一次工具執行、已中止的工具 signal，以及仍為 started 的回合。釋放測試服務後才出現工具結果與停止事件。沒有使用經過秒數來推斷結果。現有程式在核准後等待工具回覆，取消會等待該回合結束。[工具呼叫](../packages/core/src/tools.ts) · [回合取消](../packages/core/src/session.ts)

[ZCode 工具期限](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/core/src/tool/executor/timeout.ts#L55-L175) 區別上層取消與工具逾時。[Pi 的 Bash 介面](https://github.com/earendil-works/pi/blob/38884a82562f5dade0a86ba838e3c6c32c440462/packages/coding-agent/src/core/tools/bash.ts#L118-L203) 有選用的期限，執行器負責其程序。[DSH 的 MCP 診斷](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/mcp/mcp-client/src/diagnostic.ts#L53-L71) 提醒逾時後外部操作的結果可能未知。

第 26 項應從有明確期限的前景呼叫接入。計時從核准後的實際啟動開始。須區別使用者取消、期限屆滿、服務已結束和清理結果仍未知。後到的結果不可被記成另一個呼叫的輸出。一般回合、長時間測試、背景程序以及模型串流各自保留原來的生命週期。Neo 的 [MCP 請求](../packages/mcp-client/src/channel.ts) 已有專屬計時與取消，接入前要避免重複計時。

## 驗證器未保存的中段

兩個獨立的失敗測試各往 stdout、stderr 寫入 80,056 bytes，在開頭、中段與結尾放入不同文字。Node 測試留下結構化失敗及部分事件，Vitest 留下失敗、輸出計數與頭尾預覽。兩份收據都記錄程序已退出，均無法取回中段。Vitest 案例另外在隔離環境內寫了一份 log，該檔案未被匯出至工作區。這不影響已保存的工具回傳。[Node 測試擷取](../packages/proposal-verifier/src/guest.py) · [Vitest 擷取](../packages/proposal-verifier/src/vitest-guest.py) · [已保存的工具輸出](./recorded-outputs.md)

[Pi 的完整輸出測試](https://github.com/earendil-works/pi/blob/38884a82562f5dade0a86ba838e3c6c32c440462/packages/coding-agent/test/bash-executor-truncation.test.ts#L15-L55) 會從暫存檔讀回首尾原文。[OpenCode 的清理測試](https://github.com/anomalyco/opencode/blob/38432afcdf7a66ad7827cad26cbcf11c8b53ba92/packages/core/test/tool-output.test.ts#L320-L335) 明確測試保存期限。[DSH 的輸出擷取](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/subprocess/subprocess-local/src/output.ts#L191-L221) 在無法繼續寫出時仍保留有限的記憶體結果。

第 45 項保持開放。可先考慮讓使用者在執行驗證時選擇保存診斷附件，綁定原 run 與 revision，清楚列出保存範圍及到期狀態。尚無實際使用頻率足以支持預設為所有程序永久保留完整串流。
