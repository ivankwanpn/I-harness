# @ih-neo/proposal-verifier

以一個明確的提案版本執行 Node 測試。呼叫端提供能以 `capture(revision, signal)` 取得相符快照的物件。驗證碼與其 Git 儲存實作分開。

```js
import { nodeTestTool, judgeRun } from '@ih-neo/proposal-verifier'

const verify = nodeTestTool(proposal, { workspace, node: trustedLinuxNode })
console.log(judgeRun({ treeDrained: false }, false))
```

原生執行需要套件隨附的 guest、reporter 與受支援的隔離 Linux 環境。收據涵蓋原生退出、輸出完整性和實際註冊的測試數。

## 執行已核准的 Linux sh 命令

`runShellCommand(plan, jobSignal, onEvent?)` 使用 `shell:command-v1`。主機先核准命令原文、工作根、提交、執行檔、執行目標及互動模式，再傳入這次授權的 `target` 和 `policyDigest`。輸入沿用下節 Node 腳本的 `operationId`、`revision`、`source`、`workspace`、`node`、`expectedRuntimeSha256`，可選 `timeoutMs`。請用 `command` 取代 `entry`。命令限 1 到 16384 個 UTF-8 bytes，不接受 NUL。政策摘要為 64 位十六進位字串。套件核對摘要格式和回傳身分，授權判斷由主機負責。

```js
import { runShellCommand } from '@ih-neo/proposal-verifier'

const result = await runShellCommand(
  {
    operationId,
    revision,
    source,
    workspace,
    node,
    expectedRuntimeSha256,
    target: approvedPlan.target,
    command: approvedPlan.command,
    policyDigest: approvedPlan.digest,
    interactive: approvedPlan.interactive,
    ...(approvedPlan.timeoutMs !== null && { timeoutMs: approvedPlan.timeoutMs }),
  },
  jobSignal,
  (event) => {
    if (event.kind === 'input') bindApprovedJobPort(event)
    else if (event.kind === 'stage') recordStage(event.runId, event.stage)
    else retainBytes(event.runId, event.seq, event.stream, event.bytes)
  },
)
```

### 核對執行目標

主機必須傳入核准的 `target`。原生 Linux 使用 `{ platform: 'linux' }`。Windows 只接受 `{ platform: 'wsl2', distribution: 'Ubuntu' }` 這類具名目標，以核准的名稱選擇發行版。若另傳 `distribution`，必須和目標名稱完全相符。在 WSL2 內直接啟動的 Linux Node 走本機 systemd，但仍須核准實際的 WSL2 發行版。

監督器在同一個 systemd scope 內，於準備 Node 前和放行正式命令前獨立讀取 Linux 核心版本。WSL2 必須同時有明確的 `microsoft-standard-WSL2` 核心標誌及有效的 `WSL_DISTRO_NAME`。名稱缺失或無效回報 `VERIFY_SHELL_DISTRIBUTION_UNCONFIRMED`，平台證據矛盾或無法辨認回報 `VERIFY_SHELL_TARGET_UNCONFIRMED`，實測目標與核准目標不符回報 `VERIFY_SHELL_TARGET_MISMATCH`。這些情況均不放行命令，也不以計畫或預設名稱補值。

凡 `launched: true` 的結果都保留監督器在啟動時回報的 `observedTarget`。主機應將它與原核准目標逐欄比對。若終端觀測缺失或變動，結果為 `unconfirmed`，啟動證據不能代替完整收尾。

### 每筆標準輸入的確認

- 省略 `interactive` 時，`limits.stdin` 為 `closed`，命令讀取 `/dev/null`，不會發出輸入端口。啟用後為 `pipe`，不接管終端。每次呼叫產生新的 `runId`。主機只可在 `launched` 之後收到一次 `{ kind: 'input', runId, send }`，應以工作、世代、主機和 `runId` 共同綁定此物件。收到 `draining`、取消或結束時移除綁定。
- 逐筆核准後，用該筆的 `inputSignal` 呼叫 `await port.send({ requestId, text, eof }, inputSignal)`。每筆識別碼須唯一、非空且至多 1024 UTF-8 bytes。文字至多 4096 UTF-8 bytes，不自動加換行。只關閉輸入時傳 `text: ''` 和 `eof: true`。也可在最後一段文字同時指定 EOF。
- 回覆 `{ requestId, bytes, eof }` 表示監督器已完成管線寫入及所要求的關閉，無法據此判斷命令是否已讀取或處理。一次只能有一筆待確認的送入。`VERIFY_INPUT_INVALID`、`VERIFY_INPUT_BUSY`、`VERIFY_INPUT_DUPLICATE`、`VERIFY_INPUT_CLOSED` 都不會再寫入。
- 已取消的 `inputSignal` 會在送入前拒絕。送入途中取消會撤下尚未寫入的部分。管線破裂、程序退出或未收到有效確認會以 `VERIFY_INPUT_UNCONFIRMED` 拒絕，可能已送入部分資料，請勿自動重送。取消整個工作請使用 `jobSignal`。若在 `launched` 回呼內取消，端口不會交付。
- 只有明確核准的 `eof: true` 才會在執行中關閉命令的 stdin。停止工作、主機控制管線 EOF、逾時或異常回收時，監督器先撤銷寫入並清除待送資料，保留 stdin 寫端，等啟動器和同一 scope 的所有子程序都已退出才關閉。這能避免等待輸入的程式在取消時誤執行正常 EOF 分支。

### 隔離與收據

Linux 或 WSL2 的非 root 使用者須能使用 systemd 使用者 scope 和 bubblewrap。主機以控制管線傳入命令，啟動參數和公開收據不含命令原文。監督器只從 Linux 系統複製 `sh`、`cat`、`ls`、`wc`、`grep`、`sed`、`head`、`tail`、`sort`、`cut`、`tr`、`find`、`diff` 到私有唯讀 `/bin`，另提供已釘選的 `/tools/node` 和必要系統函式庫。缺少必要工具或無法隔離時直接拒絕，不會轉到宿主 shell。完整收據沿用下節的輸出、退出、清理與執行環境證據，另含 `commandSha256`、`policyDigest` 和 `interactive`。

| 欄位 | 證據來源 |
| --- | --- |
| `limits` | 本次配置的資源上限、讀寫政策和輸入模式。預設不設定工作期限。 |
| `observedTarget` | 監督器在命令放行前從作業系統取得的實際平台，WSL2 另含發行版名稱。 |
| `runtimeProfile` | 從已核對摘要的同一份 Node 私有副本探測。 |
| `interpreter` | 私有 `/bin/sh` 的 `name`、`path`、實際複製的 `bytes` 及 `sha256`。 |
| `isolation` | 監督器從本次 cgroup 讀取的 `memoryBytes`、`swapBytes`、`tasks`、`cpuQuotaMicros`、`cpuPeriodMicros`，以及非 root 的 `uid`。 |
| `launcher` | 同一次 bubblewrap 內，固定檢查程式從啟動 shell 繼承的 `uid`、`cwd`、`stdin`，以及實測的 `workspaceReadOnly`、`tmpBytes`、`networkNamespaceIsolated`、`loopbackOnly`、`capabilitiesDropped`。 |

固定檢查程式使用掛載表、檔案系統容量、標準輸入描述符、網路命名空間、介面清單與程序狀態。網路檢查不發出外部連線。只有監督器核對觀測資料後，啟動 shell 才能執行一次核准命令。命令輸出始終以不可信資料交付。缺失或矛盾的啟動與終端證據無法取得通過結果。

封裝時，`src/shell-guest.py` 和 `src/vitest-guest.py` 必須位於同一實體目錄，可供 Linux Python 讀取。JS 公開入口使用 `src/shell-command.mjs`。

## 在提交快照執行單一 Node 腳本

`runNodeScript(plan, signal, onEvent?)` 供主機執行只需要 Node 和提交內容的檢查。呼叫端負責把指定提交匯出成 TAR，並提供操作員已選定的外部 Linux Node 路徑及釘選摘要。請從已提交的操作取得 `operationId` 與完整的 `revision`。套件不讀 Git 或工作樹來推斷兩者的關係。

```js
import { runNodeScript } from '@ih-neo/proposal-verifier'

const result = await runNodeScript(
  {
    operationId,
    revision,
    entry: 'scripts/check-pinned-deps.mjs',
    source: { file: archivePath, bytes: archiveBytes, sha256: archiveSha256 },
    workspace,
    node: trustedLinuxNode,
    expectedRuntimeSha256: pinnedNodeDigest,
  },
  signal,
  (event) => {
    if (event.kind === 'stage') recordStage(event.runId, event.stage)
    else retainBytes(event.runId, event.seq, event.stream, event.bytes)
  },
)
```

只有 `distribution` 與 `timeoutMs` 可省略。Windows 預設使用 WSL2 的 `Ubuntu`。`workspace`、`node`、`source.file` 均為主機絕對路徑。兩個 SHA-256 均為 64 位小寫十六進位字串。`entry` 是儲存庫根目錄下的相對路徑，須指向快照內的一般 `.mjs` 檔案。計畫不接受自訂 argv、環境、stdin、shell、依賴或限制。

執行前會檢查釘選摘要、私有 Node 副本、執行環境及來源封存檔。guest 以既有的 systemd 使用者 scope、bubblewrap 使用者與網路命名空間隔離程序，移除 capabilities、清空繼承環境，將私有來源副本唯讀掛載在 `/workspace`。固定命令為 `/tools/node --max-old-space-size=192 -- /workspace/<entry>`，工作目錄是 `/workspace`，stdin 直接讀到 EOF。僅提供私有暫存區，沒有宿主 shell、實體工作樹、使用者設定或安裝程序。

- 省略 `timeoutMs` 時不設執行期限，`NODE_SCRIPT_LIMITS.defaultTimeoutMs` 和收據的 `timeoutMs` 均為 `null`。需要期限時請傳入正的安全整數毫秒值，例如 `timeoutMs: 120_000`。明確傳入 `null` 或 `0` 會被拒絕。期限從 guest 準備 Node 副本開始計算。無論有沒有期限，`AbortSignal` 取消或主機控制管線關閉都會停止執行並清理程序。
- `NODE_SCRIPT_LIMITS` 限制來源 TAR 為 256 MiB，每流交付 1 MiB，記憶體 768 MiB、禁止 swap、96 個 tasks、CPU 150%、暫存區 64 MiB、Node old space 192 MiB。收據的 `limits` 與 `timeoutMs` 記錄固定政策和本次期限，並與操作、提交、入口、來源大小、來源與 Node 摘要共同決定 `runId`。
- 每個事件都有 `runId`。`stage` 事件依觀察傳出 `launched`、首筆輸出時的 `output` 及退出後的 `draining`。排空期間仍可能收到資料。`output` 事件含 `stream`（`stdout` 或 `stderr`）、`bytes: Uint8Array` 和跨流從 1 起算的 `seq`。回呼按監督器讀取順序同步呼叫，不等待非同步儲存。主機應依序保存原始位元組，顯示前按流解碼並過濾終端控制序列。請勿直接寫到終端或當作控制訊息。
- 首筆資料立即送出。監督器只合併同一串流的相鄰讀取，單包最多 64 KiB，從開始緩衝起由既有 selector 排程在 40 毫秒內送出。切換串流、退出及 EOF 時會先送出待處理資料。`seq` 代表交付順序，單次寫入可能拆分或與相鄰寫入合併。
- **每流只交付前 1 MiB，超過後腳本繼續執行。** 監督器會持續排空兩條管線並對完整輸出計算 SHA-256，超出的內容不會傳給主機或另存到磁碟。取消、控制管線關閉、明示期限及隔離資源限制持續生效。此策略只適用於 `node:script-v1`，Vitest 的輸出超限仍會停止測試。
- 確認完整收尾後，腳本自然退出碼 0 為 `passed`、非零為 `failed`，不受截斷影響。停止為 `stopped`，超時為 `incomplete`。腳本沒有 Vitest 摘要。完整執行收據包含下節的 `runtimeProfile`。
- 腳本協議每行最多 128 KiB。控制訊息、未補齊的 Base64 資料和額外封裝合計限 8 MiB。只有通過驗證的非空資料包能扣除固定 JSON 欄位、換行及 Base64 補位，每包最多扣除 136 bytes。實際傳輸量可超過 8 MiB，每流原始位元組上限仍限制了包數。
- 無效計畫與主機釘選不符分別以 `VERIFY_PLAN_INVALID`、`VERIFY_RUNTIME_CHANGED` 拒絕。啟動監督器後會等其關閉才結算。入口缺失或非一般檔案回報 `diagnostic: 'VERIFY_SCRIPT_ENTRY_INVALID'`、`launched: false`。拒絕、收據矛盾或監督器中斷為 `unconfirmed`，可核對 `diagnostic`、`terminalReason`、`transportExit`、`exitCode`、`stopRequested` 和 `treeDrained`。

### 核對腳本輸出

收據中的 `streams.stdout` 和 `streams.stderr` 各為一份 `NodeScriptStream`。未啟動腳本或無法核對收據時，`streams` 為 `null`。

| 欄位 | 含義 |
| --- | --- |
| `bytes`、`sha256`、`eof` | 監督器從該管線讀到的全部位元組數、SHA-256 與是否已讀到 EOF。 |
| `retainedBytes`、`retainedSha256` | 交付給主機的前綴長度與 SHA-256。長度等於 `Math.min(bytes, NODE_SCRIPT_LIMITS.streamBytes)`。 |
| `truncated` | 僅在 `bytes > retainedBytes` 時為 `true`。恰好 1 MiB 時為 `false`。 |

JS 逐流從實收的原始位元組重算前綴摘要並核對長度。未截斷時亦核對完整摘要。截斷後，完整摘要由隔離監督器提供，主機僅憑前綴無法重算。主機若另行保存輸出，應等寫入完成後，按流將存下的原始位元組長度和 SHA-256 與 `retainedBytes`、`retainedSha256` 比對，再解碼或過濾顯示內容。

## 核對 Vitest 的 Node 執行環境

```js
import { probeVitestRuntime } from '@ih-neo/proposal-verifier'

const profile = await probeVitestRuntime(
  { node: trustedLinuxNode, workspace, distribution, expectedRuntimeSha256: pinnedNodeDigest },
  signal,
)
```

`node` 和 `workspace` 使用主機絕對路徑。`distribution` 和 `expectedRuntimeSha256` 可省略。主機檢查執行檔在工作區外，guest 核對私有副本的 SHA-256 和 ELF 架構，才在同一個 systemd scope 內以 bubblewrap 斷網執行固定的 Node 表達式。探測不掛載工作區或依賴，也不讀取專案設定。探測程序限時 10 秒，stdout 與 stderr 各限 1 KiB。取消時會等啟動器關閉後拋出取消原因。

回傳的 `VitestRuntimeProfile` 含 `runtimeSha256`、`platform: 'linux'`、`arch`、不帶 `v` 的 `version`、字串形式的 Node 模組 ABI 號 `modules`，以及 `libc`。只有執行時報告能辨識時才回傳 `glibc` 或 `musl`，其餘保留 `unknown`。每次探測使用新的隨機值核對回應，能排除靜態版本文字及重播。呼叫端仍須選擇可信的二進位檔，可用獨立取得的雜湊固定其身分。

## 執行已選定的 Vitest 計畫

`runVitestVerification(input, signal, onStage?)` 接受可信任主機針對已提交操作準備的執行計畫。套件直接在隔離的 Linux 環境中啟動選定的 Vitest 入口，`script` 是套件指令的名稱。

```js
import { runVitestVerification } from '@ih-neo/proposal-verifier'

const controller = new AbortController()
const receipt = await runVitestVerification(
  {
    operationId,
    revision,
    node: trustedLinuxNode,
    expectedRuntimeSha256: pinnedNodeDigest,
    workspace,
    source,
    dependencies,
    packageDir: 'packages/example',
    script: 'test:unit',
    entry: 'node_modules/vitest/vitest.mjs',
    vitestVersion: '3.2.7',
    config: 'packages/example/vitest.config.ts',
    projects: ['unit'],
    filters: ['test/'],
  },
  controller.signal,
  (stage, runId) => console.log(stage, runId),
)
```

- `operationId` 是已提交工作的識別碼，`revision` 是完整的 Git 物件 ID。兩者與執行計畫、Node 及封存檔的 SHA-256 一起決定 `runId`。
- `node` 是工作區外的 Linux Node 執行檔，`workspace` 是工作區目錄。兩者均使用主機上的絕對路徑。Windows 呼叫端可用 `distribution` 指定 WSL2 發行版，預設為 `Ubuntu`。
- `source` 與 `dependencies` 是主機已準備的 TAR 封存檔描述，各含 `file`（主機絕對路徑）、`sha256`（小寫十六進位）和 `bytes`（檔案大小）。Guest 複製檔案到私有目錄後驗證內容。
- `packageDir`、`entry` 及選填的 `config` 均相對於儲存庫根目錄。`packageDir: '.'` 選擇根套件。`projects` 是專案名稱，`filters` 相對於選取的套件目錄。請以空陣列代表沒有指定專案或篩選條件。
- `allowedLibc` 由主機按已核對的必要套件條件提供，值為只含 `glibc`、`musl` 的陣列。`[]` 排除兩者，`unknown` 一律放行。省略此欄位會保留原有的 `runId` 計算。
- `timeoutMs` 是選填的正整數。Guest 從準備 Node 副本開始計時，涵蓋探測、封存檔準備和測試。省略時可由呼叫端透過 `AbortSignal` 停止執行。回呼只會為測試階段傳出 `launched`、`output` 和 `draining`。

選填的 `expectedRuntimeSha256` 接受 64 個小寫十六進位字元，供呼叫端比對先前獨立記錄的 Node 雜湊。若實際雜湊改變，啟動前會拒絕並拋出 `Error`，其 `code` 為 `VERIFY_RUNTIME_CHANGED`，`message` 與 `publicMessage` 提供同一則不含路徑的訊息。Guest 仍會驗證私有 Node 副本的雜湊。

啟動後，Promise 會等到原生啟動程式關閉才回傳 JSON 收據。收據的 `recipe` 是 `vitest:run-v1`，並記錄 `launched`、測試程序的 `exitCode`、`transportExit`、`treeDrained`、輸出串流的位元組數與雜湊，以及 Vitest 的 `reportStatus`。測試通過需要零退出碼、完整收尾及一致的 Vitest 報告，且至少有一個實際通過的測試。空的或全部跳過的報告會得出 `no-tests`。若缺少有效報告但已確認測試程序自然退出且退出碼非零，收據會保留退出碼與原因，並給出 `failed`。

一般驗證會在同一份已核對的私有 Node 副本上先探測再執行 Vitest。探測輸出與測試串流分開。已啟動測試的完整收據會帶有 `runtimeProfile`，其值須與啟動時的資料相符。主機可按以下欄位處理失敗。

| 情況 | 主機可見的結果 |
| --- | --- |
| 主機綁定或獨立探測失敗 | Promise 拒絕，讀取錯誤的 `code` 和 `publicMessage`。取消時保留原始取消原因。 |
| 私有副本雜湊不符、ELF 無效或無法核對 Node 回應 | 分別為 `VERIFY_IMAGE_DIGEST_MISMATCH`、`VERIFY_RUNTIME_FORMAT`、`VERIFY_RUNTIME_PROBE_FAILED`。一般驗證透過 `diagnostic` 回報，`launched: false`、`summary: null`。封存檔摘要不符也會回報 `VERIFY_IMAGE_DIGEST_MISMATCH`。 |
| 已知 libc 不在允許清單內 | `diagnostic: 'VERIFY_RUNTIME_LIBC_MISMATCH'`、`launched: false`、`exitCode: null`、`summary: null`、`verdict: 'unconfirmed'`。 |
| 測試前確認停止或超時 | `launched: false`，分別為 `stopped` 或 `incomplete`。 |
| 訊息矛盾或缺少完整收據 | `VERIFY_PROTOCOL_INVALID` 或 `VERIFY_RECEIPT_MISSING`。保留已觀察的啟動和退出事實，`verdict` 為 `unconfirmed`，不採用收據中的環境資料或摘要。 |

`failures` 中的診斷包含 `name` 和 `message`。報告包含有效的來源路徑時會附上相對於儲存庫根目錄的 `file`，並在報告提供可信座標時附上從 1 起算的 `line` 和 `column`。

套件也公開純函式 `judgeVitestRun(observed, stopRequested)`。從 `@ih-neo/proposal-verifier` 匯入後，可用它根據已觀察到的 guest 事實與呼叫端是否要求停止來判定結果。它不執行 I/O，也不修改傳入物件。若以公開收據重新判定，請將 `terminalReason` 作為 `observed.reason` 傳入。回傳值為 `passed`、`failed`、`no-tests`、`stopped`、`incomplete` 或 `unconfirmed`。
