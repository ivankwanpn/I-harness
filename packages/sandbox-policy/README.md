# @ih-neo/sandbox-policy

Node 24+ ESM 純函式。固定一次離線 Linux `sh` 核准的範圍，只依賴 Node 內建模組。套件不讀取主機狀態、不啟動程序，也不傳送或記錄指令。

## 核准

```ts
import {
  createSandboxPlan, sameSandboxPlan, sandboxSummary, verifySandboxReceipt,
} from '@ih-neo/sandbox-policy'

const context = {
  scope: 'example-workspace', sessionId: 'example-session', birth: 'b'.repeat(64),
  target: { platform: 'wsl2' as const, distribution: 'Ubuntu-24.04' },
  runtimeSha256: 'a'.repeat(64), revision: 'c'.repeat(40),
}
const request = { command: 'printf "example"', interactive: false }
const plan = createSandboxPlan(context, request)
const summary = sandboxSummary(plan)
```

主機提供可信的工作區、會話及世代識別字，並指定本機 `{platform:'linux'}` 或 Windows 的 WSL2 發行版。發行版名稱限 1 至 64 個 ASCII 英數、點、底線或連字號，以英數開頭。固定 Linux Node 的 SHA-256 為 64 位小寫十六進位，完整 Git 物件 ID 為 40 或 64 位小寫十六進位。主機負責核實檔案、平台及版本，不可退回主機 shell。

只接受 `{command, interactive, timeoutMs?}`。指令保留原始空白與換行，須有非空白內容、無 NUL、無孤立代理碼元，UTF-8 最多 16,384 bytes。未選擇輸入時，主機明確傳入 `interactive: false`。只有 `true` 會選用 pipe。期限若指定須為正安全整數毫秒，省略時計畫記為 `null`。額外欄位、非資料屬性或無效參數會觸發 `TypeError`。

`plan` 與 `summary` 及其巢狀資料均已凍結。完整原文只留在本機核准的 `plan.command`。摘要以 `commandSha256` 記錄原文 UTF-8 雜湊，`digest` 是依套件固定欄位順序將其餘摘要內容作 JSON 序列化後的 SHA-256。摘要可經 JSON 傳遞，仍須防止敏感指令遭猜測。執行前重新取得主機選擇並建立新計畫，只有 `sameSandboxPlan(plan, current)` 為真才能沿用這次選擇。

## 當次收據與隔離證據

`verifySandboxReceipt(plan, runId, receipt, evidence)` 回傳布林值。主機從該工作的啟動事件獨立取得 `runId`，再核對兩份資料。兩者必填，欄位必須完全相符。

- `receipt` 為 `{...summary, runId, launched, treeDrained}`。後兩欄須由終端收據確認為 `true`。
- `evidence` 為 `{runId, digest, target, revision, runtimeSha256, commandSha256, systemd, bwrap, stdin, streamBytes}`。主機須核實實際目標、`shell:command-v1` 執行器和受信任的監督通道。將執行器的 `policyDigest` 對應至 `digest`，以該次 `isolation` 作為 `systemd`。不可用計畫值填補缺失的觀測資料。
- `systemd` 的 `memoryBytes` 與 `tasks` 須為正數，分別至多 768 MiB 與 96，`swapBytes` 須為 0。`cpuQuotaMicros`、`cpuPeriodMicros` 須為正數，比值至多 150%。所有數值均須為安全整數，`uid` 限 1 至 4,294,967,294。較嚴格的實測限制可接受，核准摘要的上限則必須原樣保留。
- `bwrap` 須為 `{network:'isolated', workspace:'read-only', tmpBytes:67108864, cwd:'/workspace'}`。`stdin` 為核准的 `closed` 或 `pipe`，`streamBytes` 為每流保留 1,048,576 bytes。

驗證通過只表示範圍一致。主機仍須驗證證據來源、判定執行結果及管理授權。文字輸出、退出碼和模型宣稱均不能充當證據。每筆輸入與 EOF 的核准、撤銷及未確認送達由主機處理。

在套件目錄以 `npm test -- --maxWorkers=1 --no-cache` 重跑合成測試。測試不需要 WSL、Git 提案或實際程序。
