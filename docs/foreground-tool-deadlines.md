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

工具套件宣告 `effect` 和 `timeoutMs`。一般等候逾時會回傳 `TOOL_TIMEOUT`，內容包含 `status: 'timed-out'`、期限及 `cleanup: 'unconfirmed'`。取消訊號只表示已提出停止要求，後到的回覆不會改寫收據。回合仍由原執行者持有時，模型可核對工作狀態並繼續。

若工具明確標記 `outcomeUnknown`，桌面會保留原始結果，停止尚未派送的同批呼叫。原回合有效時，模型可讀取檔案或既有收據，避免重複執行。依賴未知結果的操作會收到 `TOOL_EFFECT_UNRESOLVED`，不會先要求使用者核准。新版檔案必須有相符的版本，主機在寫入前會再次核對。使用者主動停止、失去派工權或無法保存紀錄時，主機不會為查證再呼叫模型。

桌面的 `run_local_command` 自行管理程序樹。前景等待期滿時（預設 120 秒，最長 600 秒），可轉成背景工作並回傳 `status: 'running'`、`jobId` 與當時的部分輸出。`run_in_background: true` 會直接從背景開始，忽略 `timeoutMs`，也不建立前景計時器。同一桌面主機持有原程序控制柄時，`check_local_command` 可查狀態及分頁讀取 stdout、stderr，`stop_local_command` 可要求停止。

桌面主機在啟動前把操作身分和請求摘要寫入狀態目錄下的 `local-commands`，以工作區、會話、出生識別、原輸入、回合、請求及呼叫 ID 區分操作。若同一次呼叫再到達，不再啟動命令。內容不符則拒絕。Windows shell 在使用者指令前記錄 PID 與程序建立時間，Linux 使用本次開機識別及程序起始時間。原主機收到可信終態後另存結果。這份紀錄不保存命令原文或輸出，也不授予執行權。

重開會話後可從進度面板查看已登記的背景工作。只有程序身分與建立時間吻合，才顯示仍在執行。能核實原始終態時顯示該結果，缺少可信資料時顯示「結果未知」。可見清單只會定期核對仍在執行的已恢復命令，不重送命令或喚醒模型。新主機沒有原控制柄，不能取回原本的即時輸出，也不能僅根據 PID 停止程序。恢復流程沿用現行權限政策。主機和模型會先核對既有結果，恢復本身不增加人工核准，也不會沿用過期的授權。

使用者停止回合時，主機嘗試停止前景程序樹（Windows 使用 `taskkill /F /T`，POSIX 使用程序群組）。已轉入背景或直接在背景啟動的工作會繼續。關閉主機、撤回完整存取權或更換會話出生識別時，原主機會要求停止其控制的背景程序，完成後才釋放名額。仍在前景等待的舊命令逾期時會要求停止，不再轉入背景。若 shell 已退出而管線未關閉，主機只會限時等候輸出排空，保留原始退出結果。未能確認後代程序清理時，收據標明 `cleanup: 'unconfirmed'`。

桌面保留原工具紀錄。處理中的操作若失去結果，主機沿用原請求和回合身分核對可用的收據。原執行者仍有權工作時，模型可先檢視檔案、程序或既有輸出，處理不受影響的工作。沒有可靠結果的寫入不會當成失敗後自動重做。使用者可以在原工作紀錄查看輸出，正常提問不需要確認中斷。

單純檢視會話不會啟動模型。沒有原執行者時，下一次合法輸入會在取得寫入權後結清舊回合。這個動作不會重送工具，也不會自動啟動休眠中的輸入。桌面保留另行繼續佇列的操作。原有 SDK 的 `acknowledgeInterruption` 和 `resumeQueuedInput` 仍可獨立使用。

## 參考與適用範圍

- [DSH 的 timeout-policy](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/guard/timeout-policy/src/index.ts) 把到期轉成 `isError` 的 `TOOL_TIMEOUT` 工具結果，模型繼續；DSH 的 `tool-bash` 預設更會把到期命令提升為背景工作（`promoteOnTimeout`），不終止長命令。
- [ZCode 的 timeout.ts](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/core/src/tool/executor/timeout.ts) 把到期回報成可恢復的 `ToolTimeout`，由 call-runner 變成工具錯誤結果；執行器以 `taskkill /T` 或 POSIX 程序群組終止程序樹。
- [Pi 的 bash.ts](https://github.com/earendil-works/pi/blob/105d49e20c246d5d04ffd3ab823a35e3fe00a9eb/packages/coding-agent/src/core/tools/bash.ts) 逾時時終止程序樹，回傳含部分輸出的「Command timed out after N seconds」工具錯誤；[Codex 的 oneshot](https://github.com/openai/codex/blob/v0.172.0/codex-rs/core/src/unified_exec/oneshot.rs) 逾時終止 process 並回傳輸出，`exec_command` 另以 `yield_time_ms` 保留背景程序供續查。
- [OpenCode 的 shell 生命週期](https://github.com/anomalyco/opencode/blob/fcafe023c487f63ea67985cdec09f52f4f766859/packages/core/src/tool/plugin/shell.ts) 同樣由管理程序的一方回報真正的終止結果。

目前桌面主機只在記憶體保留每個輸出串流的前 64 KiB，不另建輸出檔。重開後可查核的命令身分與終態獨立於原本的輸出緩衝區。

目前桌面主機最多同時保留 24 個未結束背景工作（含正在啟動的保留名額）。已滿時，`run_in_background: true` 會在啟動程序前以 `LOCAL_COMMAND_BACKGROUND_LIMIT` 拒絕，不產生副作用；前景呼叫若在等待期滿時沒有空位，會停止該前景程序並回報一般 `TOOL_TIMEOUT`。停止或撤回完成後才會釋放佔用的背景容量。時間線的工具列保存的是原始工具回傳的歷史收據：`status: 'running'` 只表示「收到結果當時已轉入背景」，列上的部分輸出也是當時擷取，不會隨背景工作完成而更新；最新狀態須以 `check_local_command` 或主機背景工作收據核對。

定義查詢的期限不涵蓋服務啟動、檔案同步或模型串流。JavaScript 計時器也無法在同一執行緒被同步程式長時間佔用時準時觸發。本功能不會重新執行舊 IH 工具或匯入其測試。

## 驗收方式

[桌面恢復測試](../audit/check-uncertain-tool-desktop.cjs) 使用隔離的工作區及本機替身。重開後可從工具列讀回原輸出，直接送出新問題。核對模型端點及原生日誌時，應只出現新提問，沒有舊操作、人工確認或佇列自動派送。

[原回合查證測試](../apps/desktop/test/desktop-host.test.mjs) 涵蓋繼續查證、拒絕重複寫入和主動停止。下方連結為早期版本的歷史紀錄，畫面及操作以目前測試為準。

[量測與套件驗收紀錄](./evidence/foreground-tool-deadlines-2026-12-07.json) · [舊版畫面](./evidence/foreground-tools-recovery-2026-12-07.png)
