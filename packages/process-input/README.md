# @ih-neo/process-input

在 Node.js 24 以上，為一個經主機驗證並明確開啟 stdin 管線的 run 建立一條記憶體通道。預設停用 stdin 時，主機不建立通道。套件沒有執行期依賴，不啟動程序、存取終端、建立網路連線或持久保存資料。

## 主機接線

由同一主機持有通道與原進程的管線。每次執行分配全新 `runId`，即使會話或工作 ID 相同也不得沿用。一個 run 只建立一次通道。以下的 `pipe`、`approve` 和單筆請求的 `requestSignal` 由主機提供。

```ts
import { createProcessInputChannel, type ProcessInputRequest } from '@ih-neo/process-input'

const binding = Object.freeze({ sessionId, birth, jobId, runId })
const channel = createProcessInputChannel(binding, async (input, signal) => {
  const ack = await pipe.send(input, signal)
  return ack.runId === binding.runId && ack.requestId === input.requestId && ack.confirmed === true
})

async function submit(proposal: ProcessInputRequest, signal?: AbortSignal) {
  const request = Object.freeze({ ...proposal })
  if (await approve(request)) return channel.dispatch(request, signal)
}

const first = await submit({ ...binding, requestId: 'r1', text: 'yes\n', eof: false }, requestSignal)
if (first?.confirmed) await submit({ ...binding, requestId: 'r2', text: '', eof: true })
```

主機須在等待核准前掛好撤權處理。工作取消、進程退出或主機關閉時，立即對原實例呼叫 `channel.close()`，可重複呼叫。不要按工作 ID 重新查找另一條管線或用新 run 的身分覆蓋待核准的請求。主機負責逐筆核准、核對原進程的確認回覆及釋放管線，並在 `signal` 中止後停止寫入。將資料交給傳輸層本身不足以確認送達。

## 單筆取消

`channel.dispatch(request, signal?)` 的第二個參數只控制首次派送。省略時沿用 `dispatch(request)`。同一筆請求的重複呼叫共用原收據，重複呼叫的訊號即使已中止也無法撤銷原派送。

- 派送前已取消會拒絕新請求，不呼叫 `send`、不占用 `requestId`，通道仍可用。再次送入須重新核准。
- 派送後、確認前取消會立即中止傳給 `send` 的訊號，回傳 `confirmed: false` 並永久關閉該 run 的輸入通道。資料可能已送達，請勿重送。其他 run 不受影響。
- 以通道先觀察到的結果為準。在 `send` 內先取消再回傳 `true`，收據仍是未確認。若 `send` 已同步回傳 `true` 或通道已收到非同步確認，之後取消不會改寫收據或中止下一筆。每筆結束時移除取消監聽，不保存呼叫方的取消原因。

## 請求與結果

- 綁定與請求使用上述精確欄位。五個識別碼皆為非空字串，每個至多 256 UTF-8 位元組，禁止前後空白、ASCII 控制字元及未配對代理碼。識別碼會出現在收據，請使用不含敏感資料的值。
- `text` 原樣送入，最多 4096 UTF-8 位元組，禁止 NUL 和未配對代理碼。必填布林值 `eof` 表示是否在資料後結束輸入。只有 EOF 可以搭配空字串。沒有輪詢或自動換行。
- `dispatch` 回傳唯讀收據，只有 `sessionId`、`birth`、`jobId`、`runId`、`requestId`、`bytes`、`eof` 和 `confirmed`。`bytes` 與 `eof` 描述該次請求。僅原進程回覆經主機確認且 `send` 回傳 `true` 時，才代表送達。
- `send` 拋錯、拒絕、未明確確認、等候逾時或等待時遭撤權，結果一律是 `confirmed: false`，實際寫入情況未知。未確認或 EOF 都會永久關閉通道並中止訊號。遲來的結果無效。不可換 ID 或重建通道重送。確認期限預設 30 秒，可在建立時傳入第三參數 `{ ackTimeoutMs }`，範圍為 1 到 2,147,483,647 的整數毫秒。
- 同一綁定、同一 `requestId`、相同文字及 EOF 共用首次結果，包含處理中與已關閉的情況。通道以文字的 SHA-256 摘要比對重送，收據不含文字、摘要或底層錯誤。記憶體用量隨已派送的請求數增加，主機在不再需要收據時釋放通道參照。跨主機或重啟後不得恢復原 run 的寫入權。

派送前的拒絕使用 `ProcessInputError.code`，不會呼叫 `send`。

| 錯誤碼                           | 意義                                   |
| -------------------------------- | -------------------------------------- |
| `PROCESS_INPUT_INVALID`          | 欄位、格式、長度或建立參數不合法       |
| `PROCESS_INPUT_BINDING_MISMATCH` | 四個綁定欄位有差異，禁止寫入及讀取收據 |
| `PROCESS_INPUT_CONFLICT`         | 已派送的請求 ID 被用於不同文字或 EOF   |
| `PROCESS_INPUT_BUSY`             | 另一筆尚未結束，新請求不會排隊         |
| `PROCESS_INPUT_CANCELLED`        | 本筆派送前已取消，未寫入               |
| `PROCESS_INPUT_CLOSED`           | 通道已失效，拒絕新請求                 |

套件內執行 `vitest run test --maxWorkers=1 --no-cache` 和 `tsc --noEmit -p tsconfig.build.json`。測試以合成回覆和虛擬時鐘驗證公開入口。
