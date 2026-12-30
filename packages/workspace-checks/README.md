# @ih-neo/workspace-checks

E1 實驗性、**明確不隔離（explicitly unconfined）** 的普通工作區檢查執行器。它讓主機以固定、操作者撰寫的檢查目錄，執行真實的本機程序並回傳誠實的執行收據。它不是沙箱、不是隔離快照，也不是 `project-tests` 或 `proposal-verifier` 的替代品。

> **安全警告：** 本套件啟動的程序以目前使用者權限直接在普通主機工作區執行。程序可以讀寫工作區內外的檔案、使用網路、啟動其他程序及修改作業系統。核准畫面必須如實告知使用者；不要把它描述成受隔離的測試，也不要接到預設開啟的 Desktop 工具。

## 這個 pilot 做什麼

- `validateCheckCatalog()`：嚴格驗證並深層凍結操作者撰寫的 `CheckCatalog`，拒絕未知欄位（`cwd`、`env`、`shell` 等）、重複 id、空 argv、非字串參數、NUL 與裸可執行檔名。`argv[0]` 只接受絕對執行檔路徑或字面值 `"node"`。
- `createWorkspaceCheckRunner({ workspace, node?, checks, approve?, limits? })`：建立不可變 runner。省略 `approve`、`checks: []`、沒有 role 或未注入 runner 都是停用／拒絕，不會執行任何東西。
- 每次 `run(checkId, { signal? })` 都重新呼叫 `approve(request, { signal })`；不记忆、不持久化 allow、沒有 full-access 快捷。只有精確 `true` 或 `"allow"` 才算核准。缺 callback、拒絕、丟錯、已取消、未知 id、工作區被替換都不 spawn。
- 核准請求包含精確的 `checkId`、`title`、選填 `description`、已解析的 `argv`、真實 `cwd`、此後實際使用的 effective `timeoutMs`、`unconfined: true` 和 `UNCONFINED` 警告。
- 程序以 `spawn(..., { shell: false })` 啟動，沒有 stdin；`cwd` 釘在 canonical real workspace（每次重新核對 realpath 與 dev/ino 身分）。所有 shell 字元只會是單一 argv 字面值。
- 環境只由最小 allowlist 建立：Windows 為 `SystemRoot`、`WINDIR`、`TEMP`、`TMP`、`ComSpec`；POSIX 為 `PATH`、`LANG`、`LC_ALL`、`TMPDIR`、`TMP`、`TEMP`。不繼承 `HOME`、`USERPROFILE`、API keys、cloud credentials、`NODE_OPTIONS`、proxy 設定等。**已知平台細節：** Windows/Node 仍會在子程序環境區塊自動加入非秘密的基本變數（例如 `USERPROFILE`、`USERNAME`、`PATH`、`SYSTEMDRIVE`）；不要把此 allowlist 當作防止程序讀取主機資料的邊界，程序本身是不隔離的。
- stdout/stderr 各自只保留最多 `limits.maxOutputBytes`（預設 1 MiB）；超限資料丟棄但 `stdoutTruncated` / `stderrTruncated` / `truncated` 一定為 `true`，不會無聲截斷。
- timeout 或 host abort 會殺程序樹：Windows 用 `taskkill.exe /PID <pid> /T /F`；POSIX 用 `detached: true` 建立的 process group 送 `SIGKILL`。正常等待 child `close`；`closeObserved` 回報是否真的觀察到。若 Windows root 已先退出、留下未繼承管線的後代，`taskkill /T` 可能找不到已消失的父 PID；若 OS 在安全期限內未送達 `close`，會回報 `closeObserved: false` 與錯誤，而不是假裝程序已完全清理。這是已說明的 Windows 程序樹限制，不應視為強保證。

## 回傳收據

受信任的核准回呼可透過第二個參數的 `reportApproval` 標記決定來源或失敗原因；這只是診斷資訊，**不能**取代原本的核准結果。桌面回傳 `schemaVersion: 2` 的新收據，核准時附 `approvalSource: lead | human`。主代理只接收已驗證的欄位、耗時或已知的未執行原因，不傳遞命令、目錄或程序輸出。

`run()` 回傳凍結的 `WorkspaceCheckReceipt`：

- `kind: "workspace-check-receipt"`、`unconfined: true`、`warning`
- `checkId`、`title`、`argv`、`cwd`、`commandDigest`（`sha256(JSON.stringify({cwd, argv}))`）
- `status`：`passed`（子程序 exit code 為 0）、`failed`（非零或訊號終止）、`cancelled`、`timeout`、`spawn-error`、`denied`、`unavailable`
- `exitCode`、`signal`、`durationMs`（spawn 到 close／終止；未 spawn 為 0）、`reason`、`error`
- `stdout`、`stderr`、`stdoutTruncated`、`stderrTruncated`、`truncated`
- `closeObserved`（有 spawn 的程序為是否觀察到 `close`；未 spawn 為 `null`）

`passed` 只表示子程序以 exit code 0 結束，不聲稱測試在語意上全部通過；由操作者撰寫的測試指令與輸出決定其意義。未知 `checkId` 或工作區替換回傳 `unavailable`，不會拋出或啟動程序。

## 使用範例

```js
import { createWorkspaceCheckRunner } from '@ih-neo/workspace-checks'

const runner = createWorkspaceCheckRunner({
  workspace: '/absolute/path/to/project',
  checks: [
    {
      id: 'unit',
      title: 'Unit tests',
      description: 'Fixed repository unit test command.',
      argv: ['node', 'scripts/run-unit.mjs'],
      timeoutMs: 60_000,
    },
  ],
  approve: async (request, { signal }) => {
    // Present request.title, request.argv, request.cwd and request.warning to a human every time.
    // Never remember this decision and never auto-allow from full-access mode.
    return await askHumanForThisExactInvocation(request, { signal }) === true
  },
  limits: { maxOutputBytes: 1024 * 1024, defaultTimeoutMs: 60_000, maxTimeoutMs: 10 * 60_000 },
})

const receipt = await runner.run('unit')
```

`node` 是 host 信任的絕對 Node 執行檔路徑；省略時用 `process.execPath`。其他可執行檔必須由操作者在目錄中提供絕對路徑。沒有 API 可讓模型設定 command、args、env、cwd、timeout 或 shell。

## Actor host 接線（選用）

`@ih-neo/local-session` 的 `createTeammateActorHost` 可選擇接受：

```js
createTeammateActorHost({
  // ...existing workspace/root/config/modelFactory/reportFact...
  workspaceChecks: {
    runner,                  // 必須釘在同一 ordinary workspace
    catalog: runner.catalog(), // 選填；若提供必須與 runner catalog 完全相等
    roles: ['test_engineer'], // 明確授權可使用此工具的 child roles；預設空 = 停用
    approve,                 // 選填：未提供 approveTool 時，tool 層逐次核准 callback
  },
  approveTool,               // 既有 child 核准路徑；若提供，對 workspace check 優先使用
})
```

- 未提供 `workspaceChecks` 時不會增加持久 `testExecute` 能力。若主機另注入 `confirmNativeWorkspaceCheck`，測試及診斷角色可請求執行[已偵測的測試](../local-session/teammates-actor-host.md#native-test-requests)，每次均須獨立核准。明確空白的清單或角色會停用這條路徑。
- 啟用時只有 effective capabilities 同時具備 `testExecute` 且 role 在 `workspaceChecks.roles` 的 child 才看得到 `run_workspace_check`。工具 `effect: "execute"`、`confirmEachCall: true`，schema 只有 `{ checkId: enum }`，`additionalProperties: false`。
- 每次工具呼叫先走 core 的 `requestApproval`。`approveTool` 會收到增強的 `info.workspaceCheck`（精確 id/title/argv/cwd/unconfined/warning）以便人類逐次確認；若未提供 `approveTool`，`defaultApprove` **預設拒絕**，只有 `workspaceChecks.approve` 明確回傳 `true`/`"allow"` 才允許工具層。
- 真正執行前 runner 自己的 `approve` callback 還會再被呼叫一次；兩者是獨立的閘門。若主機想只問一次真人，可把 `approveTool` 當作 role/tool 授權政策，而把 `runner.approve` 當作每次執行前的人工確認；兩個 callback 都必須由 host 明確注入。
- 模型若送 `command`、`args`、`cwd`、`env`、`timeoutMs`、`shell` 或任何額外欄位，會在核准 UI 之前直接拒絕，不執行、不呼叫 runner。
- 專用 `workspaceChecks.approve` 與 runner `approve` 都只接受每次呼叫的新決定；沒有 always-allow、cache、full-access 或環境變數開關。

Desktop 的額外明確 opt-in 主機路徑見下一節。**沒有顯式啟動設定時**，Desktop Team mode 仍只有 read/search/edit，不廣告任何 tests/command 工具，也沒有 `testExecute`。CLI 和其他 host 只有直接呼叫 `createTeammateActorHost` 並明確注入 runner/catalog/roles/approval 才會啟用。

## E3 Desktop 主程序 opt-in 與逐次原生確認

Desktop 預設關閉。只有操作者在啟動時以受信任設定提供完整 JSON catalog 才會開啟（不是 model、renderer、child 或環境變數中的 catalog 內容）：

```json
{
  "checks": [
    {
      "id": "unit",
      "title": "Repository unit checks",
      "description": "Fixed local fixture.",
      "argv": ["node", "scripts/run-unit.mjs"],
      "timeoutMs": 60000
    }
  ],
  "roles": ["test_engineer"],
  "acknowledgeUnconfinedPreview": true
}
```

- **GA risk gate：** 設定必須帶 `acknowledgeUnconfinedPreview: true`；缺少、false／其他非 true 值會拒絕啟動 host，唔會有 tool／process。這個 acknowledgement 只代表 operator 已知悉 checks 以 host 用戶權限無 OS confinement 執行，並不降低每 call fresh consent，也不會令它成為預設 GA 功能。Desktop 只准 operator startup config 開此 preview；模型／renderer／普通 UI 不可設定。
- 自訂檢查可在啟動時透過 `--workspace-checks` 或 `IH_NEO_DESKTOP_WORKSPACE_CHECKS_FILE` 指定 JSON 絕對路徑。主程序只讀一次，將 `{ checks, roles, node?, limits?, acknowledgeUnconfinedPreview: true }` 傳給 `createDesktopHost`。沒有明確工作區或隔離快照設定時，桌面可提供內建的單檔 Node 測試和已安裝的 Vitest 直接腳本。
- 自訂清單由 `validateCheckCatalog` 驗證，僅 `roles` 明列且具 `testExecute` 的角色可使用。內建清單限具讀取與搜尋權的 `test_engineer` 和 `diagnostician` 請求。兩者都由主機決定固定參數和工作目錄，模型只能選 ID，不能指定任意命令。
- **內建檢查例外：** [主代理](../local-session/teammates-actor-host.md#native-test-requests)可在完整存取權下，於本回合查詢清單後，在指派時明確核准一個內建測試執行一次。主機核對本次指派、入口版本和仍有效的原授權。沒有這項核准的內建檢查，以及所有自訂清單檢查，仍須逐次真人確認。
- **同窗排隊：** 每個 owner 的原生確認要求依序顯示，其他 owner 可獨立處理。顯示前和回答時都再驗證，取消的舊視窗未關閉前不得疊開下一個視窗；120 秒期限包含排隊。
- **逐次真人確認流程：** 每次實際 tool invocation 先經 actor host 的 Desktop `approveTool` 作角色／工具政策授權（不是真人確認），然後 `runner.approve` 在 host 建立 pending，post 一個只帶 `requestId/sessionId/birth` 的 notice 給主程序。主程序用自己的 hidden RPC `workspace-check/pending` 取回 host 端精確 details（effective `timeoutMs` 已包含在 `approvalRequestFor` 與 `approve` 的同一 request/digest），驗證 `checkId/title/description/argv/cwd/timeoutMs/unconfined/warning`；notice、renderer、model 或 child 提供的命令文字永不顯示為核准內容。
- 主程序 `workspace-check-confirm.cjs` coordinator 只接受主程序自己產生的 pending，绑定 owner/channel、main workspace visit、sessionId、birth、requestId、完整 details SHA-256 `checkDigest`。原生 Electron `dialog.showMessageBox`（warning，`Deny` 為 default/cancel，`Allow once` 才是允許）由主程序直接呼叫；renderer 的 general approval UI、`approval/decide`、remembered grants、`approval/native-full`、full-access／ask-all／delegate／scoped policies 及 actor `approveTool` 都不能自動允許此工具。自訂清單或主代理未明確核准時，即使有 full-access 也仍會看到 fresh dialog。
- `workspace-check/pending`、`workspace-check/confirm`、`workspace-check/cancel` **不在** `desktopRequestKinds`／`homeRequestKinds`，且一般 IPC 仍需 trusted window/mainFrame；renderer 無法自取 details、自核准或重播 response。Main 只在 active router instance、相同 visit、非 quitting/stopped、目前頁面仍是 trusted URL 時送出 allow confirmation。
- Host 在 `workspace-check/confirm` 再獨立核對 pending 的 requestId/sessionId/birth/mainVisit/checkDigest、目前 host `view === pending.view` 與相同 `selectionVersion`；任何不符即取消 pending 並拒絕（fail closed）。成功 allow 前先一次性 consume pending；重播同一 response 或 requestId 都會 stale/replayed，不記憶授權。`workspace-check/cancel`、訊號 abort、host close 或 120 秒 timeout 都解析為 deny，沒有 spawn。Main 在 view 切換（`open`／`navigation/open`／`search/open`）、`leave`、host stop、window closed、`finishRuntime` 或 lifetime abort 時取消 coordinator 並通知 host cancel；若原生視窗未能即時關閉，之後的晚到 Allow 只會得到 stale，不會核准。
- 確認 allow 後才呼叫 `runner.run`；runner 真正 spawn 前仍有自己的 approve gate，Desktop runner 綁定同一個 host pending prompt（不是 tool-layer policy 的 allow 自動等於 runner allow）。Receipt `passed/failed/denied/...` 回到模型 tool message，nested usage 隨 child terminal fact 回報。

**已驗證範圍與限制：** `apps/desktop/test/workspace-check-confirm.test.mjs` 驗證 coordinator 的 validation/digest/dialog 文字、native callback 真值、queue/replay/stale/cancel/timeout/lifetime，以及晚到 allow 被拒；`apps/desktop/test/workspace-checks-desktop.e2e.test.mjs` 以真實 `createDesktopHost`、真實 local model HTTP peer、真實 actor host、真實 fixture process 及 **main 邊界注入的 fake native `confirm`**（coordinator 的 `confirm` callback）驗證沒有設定時 frames 不變、full-access 仍逐次確認、精確 argv/cwd/timeout/warning、receipt/usage、第二次呼叫第二次確認、否決與錯誤/重播 response 不 spawn。`node apps/desktop/scripts/build.mjs` 已成功。**真正的 Electron 主程序 `dialog.showMessageBox` 未在自動化測試中互動點擊**；main.cjs 的隱藏 RPC/notice 接線以 build、syntax check、純 coordinator 測試與 host RPC E2E 覆蓋，原生對話框文字與 stale 安全由 coordinator 保證。`IH_NEO_DESKTOP_WORKSPACE_CHECKS_FILE` 的啟動讀檔與 main.cjs 接線未在真正 Electron 視窗自動化驗證。Windows 原生 message box 在 abort 後可能仍留在畫面上直到使用者關閉，但該 response 已被 coordinator 取消，不會被當作核准。

## 獨立性與測試

套件零 runtime dependencies，只使用 Node 內建模組；需要 Node 24 的型別剝除／建置工具。`pnpm --filter @ih-neo/workspace-checks test`（或從 repo 根目錄執行 `pnpm exec vitest run packages/workspace-checks/test/workspace-checks.test.mjs`）覆蓋目錄驗證與不可變性、真實 Node fixture 的 passed/failed、spawn-error、shell 字元字面值、輸出上限與截斷、timeout/abort 與 Windows/POSIX 子程序樹終止、核准每次都重新詢問、拒絕／未提供 callback／替換工作區不 spawn、allowlist 環境，以及 symlink 工作區 canonical cwd。

`packages/local-session/test/teammates-workspace-checks.test.mjs` 以真實 localWorkspace、真實 core 工具迴圈、controlled `approveTool`/runner `approve` 與 deterministic fake model 驗證 actor host 的 frame 能力、精確 `checkId` 執行、實際 fixture 收據、usage、發明欄位被拒、預設核准拒絕與 role/capability 閘控。既有 `teammates-actor-host.test.mjs` 的無 runner 回歸仍維持 read/search/edit。

## 已知限制

- 這是不隔離 pilot；沒有 filesystem/network/process/OS sandbox、沒有 seccomp/AppContainer/Job Object、沒有獨立快照或還原。任何能執行檢查的人都可以用該檢查的權限做任何事；目錄本身必須由操作者信任。
- 不提供 stdin、互動式 PTY、附帶環境變數設定、任意 cwd、模型產生指令或測試 UI。
- Windows 程序樹依賴 `taskkill /T /F` 與 root PID 存在；沒有 native Job Object 保證。POSIX 使用 process group，若子程序自行脫離 group 就無法追蹤。
- 大型輸出只保留上限前綴；UTF-8 多位元組字元在位元組邊界截斷時可能出現 replacement character；`truncated: true` 會標明。
- 沒有 commit/push/release 或 production Desktop wiring。
