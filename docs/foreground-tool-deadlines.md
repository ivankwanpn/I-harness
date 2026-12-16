# 前景工具的等候期限

Neo 的回合與背景工作沒有新增時間上限。此處的期限由工具套件作者或操作者明確選用，計時範圍限於一次已獲准的前景操作。未設定時不建立計時器。模型看見的工具描述和參數不會因啟用本功能而增加欄位。

## 在桌面尋找定義

在「設定 → 語言服務（LSP）」展開「尋找定義的等候時間」。輸入毫秒數後儲存即可套用於本工作區的下一次查詢。清空後再儲存會恢復持續等候。這項偏好獨立保存，不會重啟已連線的服務，也不會變動舊版會讀取的 LSP 或 MCP 啟動設定。

已送出的查詢沿用當時的選擇。文件同步完成後，Neo 對這一次定義查詢計時。期限屆滿時回報 `TOOL_TIMEOUT`，並要求語言服務取消這個請求。使用者按停止仍依照回合取消處理。遲來的舊回覆不能填進下一筆查詢。服務程序、其他查詢、背景測試和 MCP 連線保有各自的生命週期。逾時不能證明原始碼沒有定義，也不能證明遠端已停止運算。

```shell
ih-neo definition --service-id ts --file src/index.ts --line 12 --column 7 --timeout-ms 5000
ih-neo definition --service-id ts --file src/index.ts --line 12 --column 7 --timeout-ms none
```

CLI 的選擇僅影響當次呼叫。`none` 會略過本工作區的等候期限。SDK 操作者可用 `ws.services.definitionWait.read()` 讀取版本，並以 `.set({ revision, timeoutMs })` 儲存。`null` 代表沒有期限。不同視窗修改同一版設定時，較舊的編輯會收到 `DEFINITION_WAIT_CHANGED`。輸入數值時可用 1 到 2,147,483,647 毫秒，這是目前 Node 單次計時器支援的範圍。

## 獨立套件與受信任的工具宣告

[`@ih-neo/tool-deadline`](../packages/tool-deadline/README.md) 可在 Neo 以外使用。`startToolCall` 回傳等候結果和另一個觀察 producer 是否已返回的 promise。後者不代表外部副作用已撤銷。

主機掛入的 `toolPackages` 可在個別工具宣告上填入 `timeoutMs`。核准等待及首次掛載不耗用執行期限。未設定期限的服務仍收到原來三個參數。選用期限的服務可從第四個參數接收本次操作的取消訊號。`ctx.signal` 保留原本的回合身分，既有使用權檢查仍可依它核對。

```js
const lookup = {
  id: 'project-index',
  tools: [{
    definition: {
      name: 'index_lookup', description: 'Look up a symbol in the selected index.',
      inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    },
    effect: 'read', timeoutMs: 5000,
  }],
  mount() {
    return {
      async execute(name, args, ctx, operationSignal) {
        const answer = await projectIndex.lookup(args.name, { signal: operationSignal ?? ctx.signal })
        return { content: JSON.stringify(answer) }
      },
    }
  },
}
```

`effect` 和 `timeoutMs` 由註冊套件提供。唯讀操作逾時會留下本機等候收據，後續工作可繼續。已送出的寫入、執行及未分類操作若逾時或接到取消，會記錄 `TOOL_TIMEOUT_OUTCOME_UNKNOWN` 或 `TOOL_CANCELLED_OUTCOME_UNKNOWN`。回合保持待確認，同批後續工具不派送，目標模式無法把它當成可重放的成功或失敗。原來的回合起點和已提交的呼叫紀錄足以在重開後還原這個狀態。桌面的 `run_local_command` 自行管理程序樹；能確認已終止時會回報 `TOOL_TIMEOUT` 或 `TOOL_CANCELLED`，不進入待確認狀態。

桌面恢復卡可打開原請求和已保存的診斷，並顯示呼叫 ID。當原請求帶有可顯示的目標或基準版本，卡片會一併列出。缺失的資料不會用目前檔案補寫。即使檔案內容已改變，也須另行核對是哪次操作造成。遲來的 producer 回覆不會改寫原收據或解除等待。

在桌面按「我已核對，結束本回合」只記錄操作者已處理，不會重送該呼叫，也不會自動執行排隊訊息。要恢復佇列另按「繼續處理」。核心 SDK 若需要相同的兩步流程，可呼叫 `acknowledgeInterruption(inputId, start, { deferQueue: true })`，再以首筆排隊輸入的原始收據 `resumeQueuedInput(inputId, admitted)` 明確恢復。未指定選項的 SDK 呼叫保留其原有行為。

## 參考與適用範圍

[DSH 的工具宣告期限](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/guard/timeout-policy/src/index.ts#L55-L79) 讓未選用的工具直接執行，並把取消送到該次操作。[ZCode 的工具執行器](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/core/src/tool/executor/timeout.ts#L137-L175) 區分父層取消與期限屆滿。[Pi 的 Bash 工具](https://github.com/earendil-works/pi/blob/105d49e20c246d5d04ffd3ab823a35e3fe00a9eb/packages/coding-agent/src/core/tools/bash.ts#L118-L203) 和 [OpenCode 的 shell 生命週期](https://github.com/anomalyco/opencode/blob/fcafe023c487f63ea67985cdec09f52f4f766859/packages/core/src/tool/plugin/shell.ts) 也說明了為什麼應由管理程序的一方報告真正的終止結果。

定義查詢的期限不涵蓋服務啟動、檔案同步或模型串流。JavaScript 計時器也無法在同一執行緒被同步程式長時間佔用時準時觸發。本功能不會重新執行舊 IH 工具或匯入其測試。

## 本次驗收

實際的 LSP 標準輸入輸出連線同時收到兩筆查詢，只有逾時的請求 ID 收到取消通知。服務後到的回覆沒有改寫另一筆查詢，同一個程序仍可繼續使用。開發版與可攜版都能設定、清除和重開偏好，舊可攜版仍能列出原有的 LSP 與 MCP 設定。

兩個桌面版本都驗了原請求有版本和沒有版本的情況。模擬外部寫入只派送一次，連按兩次確認後只多一筆回合中斷紀錄。目標模式在本機已放棄等候時會解除回合所有者並顯示待核對的阻塞原因，直到使用者核對後另行恢復。時間線顯示「結果未知」，右側可查閱本機的等候紀錄。

[量測與套件驗收紀錄](./evidence/foreground-tool-deadlines-2026-12-07.json) · [可攜版恢復卡](./evidence/foreground-tools-recovery-2026-12-07.png)
