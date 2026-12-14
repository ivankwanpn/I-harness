# @ih-neo/sdk

供外部 Node 24 ESM 程式操作 Neo CLI 的會話。從 `@ih-neo/sdk` 匯入 `createSession`、`SdkError` 和公開型別。工作區入口為 `src/index.ts`，發行入口為 `dist/index.js` 和 `dist/index.d.ts`。執行時只使用 Node 內建模組。

```js
import { createSession } from '@ih-neo/sdk'

export async function ask({ workspace, sessionId, cliPath, inputId, prompt, signal, onText }) {
  const session = createSession({
    workspace, sessionId, nodePath: process.execPath, cliPath, cooperativeCancel: true,
  })
  const unsubscribe = session.subscribe((event) => {
    if (event.type === 'assistant/chunk' && typeof event.text === 'string') {
      return onText(event.text)
    }
  })
  try {
    const { input } = await session.send({ inputId, prompt, signal })
    // 僅在 input.status === 'completed' 時使用 input.answer 作為完整回答。
    return input
  } finally {
    unsubscribe()
    await session.close()
  }
}
```

主機選用可信任的 Node 24 執行檔和 CLI 程式檔，兩者都需絕對路徑。建議 `workspace` 也使用絕對路徑。可傳入 `env` 指定子程序的完整環境，省略會繼承主機環境。主機管理設定、授權、憑證及資料保存。CLI 負責模型路由、工具、日誌與收據。SDK 不尋找安裝位置、不讀寫會話檔、也不管理供應商的重試。

支援下方 IPC 契約的 Neo CLI 建議明確傳入 `cooperativeCancel: true`。預設關閉，方便沿用舊版 CLI。

## 會話與重開

`createSession` 僅建立本地物件。用同一工作區、`sessionId` 和 CLI 儲存環境建立另一物件即可重開。讀取既有會話不會啟動 `ask`。

```js
export async function inspect(options) {
  const session = createSession(options)
  try {
    const page = await session.history({ limit: 24 })
    const older = page.nextBefore
      ? await session.history({ limit: 24, before: page.nextBefore })
      : undefined
    return { page, older, report: await session.usage() }
  } finally {
    await session.close()
  }
}
```

| 操作 | 行為 |
| --- | --- |
| `send({ inputId, prompt, profile?, model?, signal? })` | 一次 `ask --stream-json`，回傳 `Promise<TurnResult>`。每個物件同時只允許一筆傳訊，可連續傳送多筆。同時可讀歷史或用量。 |
| `subscribe(listener)` | 回傳取消訂閱函式。依序將此物件收到的事件交給監聽者，包含已核對的 `result`。沒有重播或輪詢。 |
| `cancel(inputId)` | 僅在對應傳訊仍在執行且首次要求取消時回傳 `true`。請繼續等待原本的 `send`。 |
| `history({ limit?, before?, signal? }?)` | `history --json --events`。無分頁參數時取得全部本地 `events`，各有 `revision` 和 `fact`。每頁 1–256 筆，頁內正序，將 `nextBefore` 原樣傳入 `before` 讀更早的事件。 |
| `usage({ signal? }?)` | `usage --json`。保留 `{ sessionId, usage, ... }` 及 CLI 的額外欄位。未回報的 token 數可為 `null`。 |
| `await close()` | 解除全部訂閱，要求取消所有未結束的操作，等傳輸關閉。可重複呼叫，關閉後拒絕新操作。 |

每次操作使用獨立程序和具名參數 `--workspace=…`、`--session=…`，不經 shell。傳訊再加 `--input-id=…`，可選 `--ih-profile=…` 和 `--model=…`。提示原文由 UTF-8 stdin 傳入。請為每筆新訊息先保存唯一的 `inputId`。SDK 不自動重送。已結算的相同輸入可能只收到一筆 `result`。

## 事件、退出與取消

所有即時事件都核對 `sessionId`、`inputId` 與 `type`。公開事件保留 CLI 的其他欄位，例如 `model/activity` 的 `phase`、`assistant/chunk` 的 `text` 和工具收據。片段可能來自後續失敗的回合。SDK 只在程序關閉、末筆收據與退出碼相符後交付 `result`。呼叫端必須檢查 `result.input.status`。

| 狀態 | CLI 退出碼 | 結果 |
| --- | --- | --- |
| `completed` | 0 | 最終 `input.answer` |
| `failed`、`interrupted` | 1 | 已結算，失敗時可讀 `input.code` |
| `stopped`、`cancelled` | 130 | CLI 已確認停止或取消 |

監聽者回傳 Promise 時會暫停讀取後續事件，請勿等待同一筆 `send`。拋錯或拒絕的監聽者會被移除，其他監聽者繼續。SDK 不累積事件清單。每筆 NDJSON 上限 8 MiB，每份歷史或用量文件上限 32 MiB。大會話請分頁讀取。主機負責保護事件、提示與歷史中的敏感內容。

大會話建議直接使用 `history({ limit: 24 })`。若 `history()` 超過既有的文件大小限制而回報 `OUTPUT_LIMIT`，可用上例逐頁讀取並按需要減少每頁筆數。SDK 不自動截斷歷史，也不會自行發出下一次查詢。

## Node CLI 合作取消契約

1. `cooperativeCancel: true` 只為 `ask` 開啟 `stdio: ['pipe', 'pipe', 'pipe', 'ipc']`。fd 3 使用 Node IPC。實際 argv 為 `[cliPath, 'ask', '--workspace=…', '--session=…', '--stream-json', '--input-id=…', ...]`。`--input-id=<ID>` 是單一參數，ID 內的 `=` 保留。沒有額外 CLI 旗標。
2. CLI 註冊 `process.on('message', ...)` 並能接收取消後，以 `process.send({ type: 'ih-neo/ready', inputId })` 通知 SDK。即使此時尚未入列，CLI 也要保存匹配的取消要求，在能停止該筆輸入時處理。CLI 應在 `finally` 移除監聽或斷開 IPC，避免阻礙自然退出。
3. `cancel(inputId)`、外部 `AbortSignal` 和 `close()` 都會要求取消。SDK 只在收到相同 ID 的 ready 後，向該子程序送一次 `{ type: 'ih-neo/cancel', inputId }`。CLI 也須核對類型及 ID。錯誤或重複的 ready 不觸發額外發送。
4. 正常操作沒有 IPC 時限，也不要求先收到 ready 才能完成。取消時若尚未 ready，最多等待 10 秒。送出取消後給 CLI 完整 10 秒清理，仍未關閉才強制終止直屬子程序。未開啟合作取消時沿用 SIGINT 和 3 秒清理期，Windows 可能直接終止程序。
5. 請保持原有 stdout 活動、回合事件和最終收據格式。IPC 只控制取消。取消後，合作模式下仍訂閱的監聽者可收到實際回合終態及已核對的 `result`。SDK 核對 `sessionId`、事件與 `result.input.inputId` 的輸入 ID、終態及退出碼。若取消與結算競爭，`send` 仍回傳實際收據，包括已完成的回答。

**取消後請等待原本的 `send`。** 若已啟動傳訊卻沒有可核對結果，SDK 拒絕並回報 `TURN_OUTCOME_UNKNOWN`。工具可能已執行，請使用相同會話與輸入 ID 查歷史核對，切勿自動重送。傳訊前訊號已中止，或取消讀取操作時，回報 `CANCELLED`。

其他 `SdkError.code` 包括 `INVALID_ARGUMENT`、`BUSY`、`CLOSED`、`TRANSPORT`、`INVALID_OUTPUT`、`OUTPUT_LIMIT`、`MISSING_RESULT` 和 `CLI_EXIT`。程序退出異常或退出碼與收據不符時，查看 `exitCode` 和可選的 `cliCode`。SDK 不回顯原始 stdout、stderr 或取消原因。傳輸中斷、格式錯誤或缺少收據均無法確認回合結果。

## 注入傳輸

可改用 `createSession({ workspace, sessionId, transport })`。公開型別 `CliTransport` 接受一次 `{ args, stdin, signal, stdout }`，其中 `args` 從子命令開始，讀取操作的 `stdin` 為 `undefined`。傳輸依序 `await stdout(bytes)` 交付 `Uint8Array`，處理中止訊號及寫入錯誤，釋放資源後回傳 `{ exitCode, cliCode? }`。被信號終止時 `exitCode` 為 `null`。傳輸故障應拒絕 Promise。自訂傳輸負責中止及收尾，若始終不結算，`close()` 也會等待。

## 對照來源

- Codex `1df7f6d42bbd503a21da85e3af91d60e497921d3` 的 `sdk/typescript/src/codex.ts`、`thread.ts`、`exec.ts` 與 `sdk/typescript/tests/abort.test.ts` 提供會話重開、逐筆事件、stdin 與中止訊號的參考。
- DSH `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90` 的 `packages/experimental/liveshare/src/host/tunnel-worker.ts` 使用 fd 3 IPC 並等待 ready。Pi `8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2` 的 `packages/coding-agent/src/modes/rpc/rpc-client.ts` 分開處理操作中止和程序退出。
- Neo 的 `apps/cli/src/cli.mjs`、`apps/cli/src/turn-output.mjs` 和 `docs/coding-tools.md` 定義命令、收據、退出碼及分頁。套件測試只用合成資料和 `test/cli-fixture.mjs`，由主機另行驗收實際 CLI。
