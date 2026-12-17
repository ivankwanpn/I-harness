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

`effect` 和 `timeoutMs` 由註冊套件提供。期限屆滿時，不論效果是讀取、寫入、執行或未分類，主機都回傳一般的工具結果：`errorCode` 為 `TOOL_TIMEOUT`，內容帶 `status: 'timed-out'`、期限與 `cleanup: 'unconfirmed'`。模型收到後可先核對副作用再決定下一步，回合與同批後續工具照常進行；這與 DSH、ZCode、Pi、Codex 一致，逾時不再要求操作者確認或結束回合。producer 收到的取消訊號只是請求停止，之後才到的結果不會改寫原收據。使用者按停止時，未逾時的非唯讀呼叫回報 `TOOL_CANCELLED`，回合照原方式停止。只有工具明確回報結果不確定（例如 MCP 已派送但斷線，或寫入工具在異常中拋出）時，才記錄 `*_OUTCOME_UNKNOWN` 並保留操作者核對。

桌面的 `run_local_command` 自行管理程序樹：前景等待期滿時（預設 120 秒，最長 600 秒）不像其他工具那樣終止指令，而是比照 DSH 的 `promoteOnTimeout` 保留為背景工作，回傳 `status: 'running'`、`jobId` 與目前的部分輸出；模型用 `check_local_command` 查看狀態、分頁讀取 stdout/stderr，或用 `stop_local_command` 終止。`run_in_background: true` 可立即從背景開始；此時忽略 `timeoutMs`，不檢核其值也不建立前景計時器。背景工作只隸屬原會話與目前桌面主機，關閉視窗時終止，重開後不可查；撤回或更換完整存取權（改成非完整存取模式或新的會話出生識別）時，主機也會立即要求停止該舊會話出生識別名下的背景工作，停止完成後才釋放背景容量，仍在前景等待的舊指令逾期後直接停止而不再提升。使用者按停止仍會以前景取消處理：終止程序樹（Windows `taskkill /F /T`、POSIX process group）並回報 `TOOL_CANCELLED`；已提升或直接從背景開始的工作不受該回合停止影響，會保留到完成、以 `stop_local_command` 明確停止、權限被撤回或更換，或關閉主機為止；無法確認清理時在結果標明 `cleanup: 'unconfirmed'` 與提醒。停止要求送達時若 shell 已經退出但輸出管線尚未關閉，不再送出終止訊號，而是在有界時間內等待管線自然關閉，回報原始退出結果與已排空的輸出；管線逾期仍未關閉才標明後代程序清理未確認。這些結果都讓模型繼續處理，不進入操作者確認卡。

桌面恢復卡可打開原請求和已保存的診斷，並顯示呼叫 ID。當原請求帶有可顯示的目標或基準版本，卡片會一併列出。缺失的資料不會用目前檔案補寫。即使檔案內容已改變，也須另行核對是哪次操作造成。遲來的 producer 回覆不會改寫原收據或解除等待。

在桌面按「我已核對，結束本回合」只記錄操作者已處理，不會重送該呼叫，也不會自動執行排隊訊息。要恢復佇列另按「繼續處理」。核心 SDK 若需要相同的兩步流程，可呼叫 `acknowledgeInterruption(inputId, start, { deferQueue: true })`，再以首筆排隊輸入的原始收據 `resumeQueuedInput(inputId, admitted)` 明確恢復。未指定選項的 SDK 呼叫保留其原有行為。

## 參考與適用範圍

- [DSH 的 timeout-policy](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/guard/timeout-policy/src/index.ts) 把到期轉成 `isError` 的 `TOOL_TIMEOUT` 工具結果，模型繼續；DSH 的 `tool-bash` 預設更會把到期命令提升為背景工作（`promoteOnTimeout`），不終止長命令。
- [ZCode 的 timeout.ts](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/core/src/tool/executor/timeout.ts) 把到期回報成可恢復的 `ToolTimeout`，由 call-runner 變成工具錯誤結果；執行器以 `taskkill /T` 或 POSIX 程序群組終止程序樹。
- [Pi 的 bash.ts](https://github.com/earendil-works/pi/blob/105d49e20c246d5d04ffd3ab823a35e3fe00a9eb/packages/coding-agent/src/core/tools/bash.ts) 逾時時終止程序樹，回傳含部分輸出的「Command timed out after N seconds」工具錯誤；[Codex 的 oneshot](https://github.com/openai/codex/blob/v0.172.0/codex-rs/core/src/unified_exec/oneshot.rs) 逾時終止 process 並回傳輸出，`exec_command` 另以 `yield_time_ms` 保留背景程序供續查。
- [OpenCode 的 shell 生命週期](https://github.com/anomalyco/opencode/blob/fcafe023c487f63ea67985cdec09f52f4f766859/packages/core/src/tool/plugin/shell.ts) 同樣由管理程序的一方回報真正的終止結果。

Neo 的 `run_local_command` 已比照 DSH 把到期命令留在背景，並提供查詢與停止工具。與 DSH/Codex 的差異：背景工作在目前桌面主機的記憶體中，不寫入會話日誌，主機關閉即終止，重開後不可續查，撤回或更換完整存取權也會停止舊會話出生識別名下的背景工作；輸出只保留每個串流的前 64 KiB，沒有額外 spill 檔。

目前桌面主機最多同時保留 24 個未結束背景工作（含正在啟動的保留名額）。已滿時，`run_in_background: true` 會在啟動程序前以 `LOCAL_COMMAND_BACKGROUND_LIMIT` 拒絕，不產生副作用；前景呼叫若在等待期滿時沒有空位，會停止該前景程序並回報一般 `TOOL_TIMEOUT`。停止或撤回完成後才會釋放佔用的背景容量。時間線的工具列保存的是原始工具回傳的歷史收據：`status: 'running'` 只表示「收到結果當時已轉入背景」，列上的部分輸出也是當時擷取，不會隨背景工作完成而更新；最新狀態須以 `check_local_command` 或主機背景工作收據核對。

定義查詢的期限不涵蓋服務啟動、檔案同步或模型串流。JavaScript 計時器也無法在同一執行緒被同步程式長時間佔用時準時觸發。本功能不會重新執行舊 IH 工具或匯入其測試。

## 本次驗收

實際的 LSP 標準輸入輸出連線同時收到兩筆查詢，只有逾時的請求 ID 收到取消通知。服務後到的回覆沒有改寫另一筆查詢，同一個程序仍可繼續使用。開發版與可攜版都能設定、清除和重開偏好，舊可攜版仍能列出原有的 LSP 與 MCP 設定。

兩個桌面版本都驗了原請求有版本和沒有版本的情況。模擬外部寫入明確回報結果不確定時只派送一次，連按兩次確認後只多一筆回合中斷紀錄。目標模式在本機遇到結果不確定時會解除回合所有者並顯示待核對的阻塞原因，直到使用者核對後另行恢復。時間線顯示「結果未知」，右側可查閱本機的等候紀錄。逾時與停止則回報一般工具結果，不進入這個流程。

[量測與套件驗收紀錄](./evidence/foreground-tool-deadlines-2026-12-07.json) · [可攜版恢復卡](./evidence/foreground-tools-recovery-2026-12-07.png)
