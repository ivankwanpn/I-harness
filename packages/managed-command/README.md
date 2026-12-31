# @ih-neo/managed-command

Neo 普通工作區使用的前景命令套件。套件只負責**啟動一次命令、收集有限輸出、處理期限和取消**。主機和核心負責每次操作的授權、日誌與介面。

> **唔係 sandbox。** 指令以目前登入使用者的 Windows/POSIX 權限執行，可以讀寫其他可存取檔案、啟動網絡連線及子程序。`cwd` 只係起始目錄。環境清理只減少意外傳承憑證，不能當成秘密隔離；原始 stdout/stderr 亦可能含秘密並會交給模型。

## 公開入口

- `managedCommandTool({workspace, identity, assertWorkspace?, outputDir?, env?, platform?})` 回傳一個獨立 `SessionTool`：
  - 名稱 `run_command`，schema `{command, timeoutMs?}`，封閉欄位。
  - `effect:'execute'`, `confirmEachCall:true`, `requiresLiveAdmission:true`，不宣告 `concurrencySafe`。
  - 每次呼叫都由主機核對權限。桌面的「要求核准」交由使用者逐次決定，「代我核准」可將合格指令交給指定模型審查，已驗證的「完整存取權」可由主機自動核准。套件本身不記住或授予權限。
- `runManagedCommand(args, options & {signal?})` 低階 API，給獨立消費者直接使用，不經 approval。
- `validateManagedCommandRequest(args)` 可獨立驗證 schema。

## 執行契約

- 平台 shell：Windows 系統內建 Windows PowerShell（`-NoLogo -NoProfile -NonInteractive -Command`，UTF-8 輸出）；其他平台 `/bin/sh -c <command>`。每次係 fresh child，標準輸入關閉，沒有背景工作、stdin、環境參數或持續 shell session。
- `cwd` 固定為 canonical workspace；不接受模型傳 cwd。啟動前核對目錄 device/inode、realpath 和可選 `assertWorkspace`；工作區被替換即拒絕。
- 受管 Windows PowerShell 啟動前固定設定 `PSModuleAnalysisCachePath=NUL`，避免在沒有 `LOCALAPPDATA` 時於工作區建立延遲的模組快取。不改變主機設定、POSIX 環境或本機使用者指令的行為。
- 不會繼承完整環境。Windows 只保留系統必要 allowlist（SystemRoot、WINDIR、ComSpec、PATHEXT、PATH 等），POSIX 只保留 PATH、安全 locale。設定 `outputDir` 時 HOME/USERPROFILE（或 Windows TEMP/TMP）指向此次 private run dir；其他 API key/token 不會傳承。任意命令仍可讀本機檔案或憑證，環境清理唔係 sandbox。
- timeout 預設 **120000 ms**，範圍 100–600000 ms；`AbortSignal` 會取消。未 spawn 前取消回 `cancelled-before-spawn`；啟動後 timeout／取消會嘗試殺 process tree。Windows 用 taskkill /PID /T /F；POSIX 用 detached process group 的 TERM→KILL。
- 終止樹有平台限制：Windows taskkill 只追當時可見樹，root 已早退或子程序逃脫時可能未確認。不能確認時回 `cleanup-unconfirmed`，工具輸出另有 `outcomeUnknown:true`；唔會自動重試。成敗／不確定性以 receipt 為準。
- stdout/stderr 持續 drain。各 stream 只在記憶體保留最後 `32768` bytes（tail），仍報告總 bytes 和 `*Truncated`。唔會因 output 過大停讀 pipe。Tail cutoff 若落在 UTF-8 字元中間，會移走開頭 continuation bytes，model-facing 字串保持有效 UTF-8。
- 如果提供 `outputDir`：此次 run 建 `runs/<uuid>/`（mode 0700 意圖；Windows ACL 由 OS），完整原始輸出寫 private 檔（mode 0600 意圖），每 stream 上限 16 MiB，超出標 `outputFiles.truncated:true`。只會在真正有輸出時保留檔案；路徑放 `receipt.outputFiles`。原文不遮罩秘密；每次新 run 前會 prune 自己 UUID 命名嘅 run dirs，保留最多 **32 個**且只限 **7 日**（`OUTPUT_RETENTION_MS`／`MAX_RETAINED_RUNS`），唔會刪其他檔。寫 spill 失敗會關閉並移除 partial file，receipt 標 `outputError:true` 而唔會交出無效路徑。`outputDir` 必須在工作區外、由 host 揀 private state path。
- 非零 exit 係正常 `completed` receipt，有 `exitCode`；唔會拋錯或自動重跑。Windows PowerShell 會保留 native exit code，cmdlet 錯誤（`Write-Error`／找不到項目）即使未設定 `$LASTEXITCODE` 也會回非零；terminating error／parse error 亦如實非零。Unix shell 維持既有 exit 語義。
- 若 timeout／取消後未能確認程序樹終止，最多等候 bounded grace 後回 `cleanup-unconfirmed`／`outcomeUnknown`，唔會因逃脫後代仍持有 pipe 而無限卡住；已保留輸出仍然有效。

## 範例

```js
import { runManagedCommand, managedCommandTool } from '@ih-neo/managed-command'
const options = { workspace, identity: { dev, ino }, assertWorkspace, outputDir }
const tool = managedCommandTool(options)
const result = await runManagedCommand({ command: 'node --test', timeoutMs: 120000 }, { ...options, signal })
```

## 設計來源

參考 DSH 的 per-request sandbox policy seam（但本套件沒有 OS 寫入／讀取／網絡 confinement）、Pi 的簡單 child lifecycle 誠實威脅模型、ZCode 的 process-tree cleanup、OpenCode V2 的保守授權方向。OpenCode V1 的 permissive defaults／in-memory prefix grants 不作目標。本套件唔重用 `proposal-verifier`／`isolated-shell`，因它們綁定 immutable Git snapshot 的隔離驗證生命週期，和真實工作區迭代開發相反。

## 測試

`pnpm --filter @ih-neo/managed-command test`。測試用真 child process 驗 stdout/stderr、非零 exit、stdin EOF、env scrub、timeout／取消殺樹、UTF-8 和大輸出 tail、workspace pin 及 private spill。

## 啟動失敗

`COMMAND_SPAWN_FAILED` 僅指啟動前失敗，`spawnErrorCode` 限 `ENOENT`、`EACCES`、`EPERM`、`E2BIG`、`ENOMEM` 或 `UNKNOWN`。程式介面的主機收據仍有工作目錄；交付模型的啟動錯誤只含有限分類和終止欄位。不據此推斷任何防毒處置。
