# @ih-neo/computer-use-runtime

**狀態：實驗性、明確 opt-in 的唯讀 computer-use runtime。** 它組裝 `@ih-neo/computer-use-host`、`@ih-neo/computer-use-windows` 與核心政策，並只提供 `cua_observe` 的**唯讀文字觀察**：列出／尋找應用、列出視窗與讀取視窗 accessibility tree。**不提供任何輸入工具或 execute 工具、不提供截圖、不保存跨回合授權、也不接線 Desktop、goal、ACP 或一般（未帶 flag 的）ask。** 只有使用者明確在 CLI ask 加上 `--computer-use read` 時才會建立本 runtime 並把工具套件交給該次 `localWorkspace`。

## 公開入口

```ts
import {
  createReadOnlyComputerUseRuntime,
  READ_ONLY_OBSERVE_ACTIONS,
  CUA_SCREENSHOT_UNAVAILABLE,
} from '@ih-neo/computer-use-runtime'
```

```ts
const runtime = createReadOnlyComputerUseRuntime({
  // 省略時使用 Windows 唯讀 provider；直到第一個原生操作才建立，且不傳 saveAttachment。
  native: optionalReadOnlyNativePort,
  // 必要：host 必須注入人類／operator 決策介面。
  presentApplicationAccess: async ({ name, executablePaths }) => {
    // 只有精確的 true 才允許；false、其他值、拋錯或 rejected promise 都拒絕。
    return askOperatorOnTerminal(name, executablePaths)
  },
})

runtime.enabled // true
runtime.mode // 'read'
runtime.toolPackage // 只含 cua_observe 中繼資料的 SessionTool 套件
await runtime.getCapabilities() // 明確查詢時才會呼叫 provider（可能啟動 worker）
runtime.revoke() // 丟棄本 runtime 記憶體中的 session application grants
await runtime.close() // 冪等：drain session、拒絕新工作、native.dispose 恰好一次
```

- `createReadOnlyComputerUseRuntime(options)`：同步建立。`presentApplicationAccess` 必須是函式，`native` 省略或必須是完整 `NativeCuaPort`（可含 `dispose`）；否則丟出 `TypeError`。建立時不呼叫任何 native 方法、不啟動 PowerShell、不顯示提示、不註冊工具。`getCapabilities()` 會實際查詢 provider，呼叫端若要保持「模型先呼叫工具才碰 OS」就不應在啟動時呼叫它；CLI 路徑沒有呼叫。
- `ApplicationAccessInfo`：`{ name: string; executablePaths: readonly string[] }`。只從 host 傳入的 selector 取顯示名稱與 `attributes.executable`，先移除 ANSI／控制／雙向控制字元、壓成單行、限制長度（名稱 200、每個路徑 512、最多 16 個）；不傳 opaque id、AUMID 或其他 selector 欄位，也不回顯原始秘密。
- `PresentApplicationAccess`：`(info) => boolean | Promise<boolean>`。只有 `value === true` 才對應核心 `{ decision: 'allow', remember: false }`；`false`、truthy 非 boolean、拋錯或 rejected promise 等任何其他結果都對應 `{ decision: 'deny', remember: false }`。**沒有 "always allow"／remember 路徑**；`remember` 永遠是 `false`，所以 host 的 `ConsentStore` 只在記憶體保留本次會話的授權，不寫檔、不持久化。
- `revoke()`：呼叫 host 共用 `ConsentStore.closeConversation()` 丟棄本 runtime 見過的會話授權；不中斷已在執行的工作。下次 `getApp` 同一應用會再詢問。`close()` 也會清除會話授權與 session。
- `close()`：冪等，回傳同一個 promise。第一次呼叫才 `host.dispose()`：拒絕新工作、等待 active、關閉 session，最後呼叫 `native.dispose()` 恰好一次。native dispose 失敗轉為 sanitized `CUA_DISPOSE_FAILED`，不重試、不洩漏原因。

## 唯讀政策的執行方式

1. **Host 設定固定為唯讀。** `createComputerUseHost({ native, presenter, allowSystemInput: false })`：沒有 `requestSystemInput` presenter、沒有 input gate 放行覆寫，因此主機預設的 `beforeInput` 一律拒絕（`INPUT_GAP_TIMEOUT`），`typeText`／`paste`／`scroll` 於派送前即被系統輸入政策阻擋。runtime 不暴露 host 或 native 物件。
2. **只廣告 `cua_observe`。** `toolPackage.tools` 恰好一個工具，`effect: 'read'`、`requiresLiveAdmission: true`、無 `confirmEachCall`、無 deadline／approval policy override。`definition.inputSchema.properties.action.enum` 與 `READ_ONLY_OBSERVE_ACTIONS` 同一來源：`getCapabilities`、`listApps`、`findApps`、`getApp`、`listWindows`、`getAccessibilityTree`。描述文字明確說明沒有截圖與輸入。
3. **執行時再過濾。** `mount(scope)` 包裝 host service：工具名不是 `cua_observe`（包含 `cua_click`、`cua_type_text`、`cua_press_key`、`cua_scroll` 或任意未知名稱）在任何 session／native 工作前回傳 `{ errorCode: 'CUA_UNKNOWN_TOOL', content: ... }`；`cua_observe` 的 `action: 'getScreenshot'` 在同樣位置回傳 `{ errorCode: 'CUA_SCREENSHOT_UNAVAILABLE', content: ... }`，不開啟 session、不呼叫 `native.screenshot`。未知 observe action 仍由 host 參數驗證回 `INVALID_ARGUMENT`。
4. **惰性原生邊界。** 未注入 `native` 時使用內部的 lazy Windows adapter：建構時不呼叫 `createWindowsNativeCuaPort()`；第一個實際 native 操作（host 開 session 的 `getCapabilities`、或明確 `runtime.getCapabilities()`）才建立 Windows 唯讀 port。它以預設選項建立（`allowInput` 未開啟、沒有 `saveAttachment`），所以 worker 的截圖在 runtime 被攔截之前根本不可達。`close()` 在從未使用時不建立 worker；使用過則 `port.dispose()` 恰好一次。

## CLI：明確 opt-in 的 `ask --computer-use read`

只有一般的 one-shot `ih-neo ask` 支援，且 flag 是唯一開關（沒有環境變數隱式啟用）：

```sh
pnpm neo ask --workspace . --computer-use read "List the visible windows of the application I name, using read-only observation."
# 或
node --no-experimental-sqlite apps/cli/src/cli.mjs ask --workspace . --computer-use read "..."
```

- 未帶 flag：`prepareAskComputerUse` 立即回傳 `undefined`，不檢查 TTY、不載入 runtime／host／core／Windows 套件、不建立 native、不把任何 `toolPackages` 傳給 `localWorkspace`；既有行為不變。
- 只接受 `--computer-use read` 且只限 `ask`；`write`、`full`、任何其他值、把 flag 用在其他命令或缺少值，都會在 workspace 工作前以 `INVALID_ARGUMENT` 加 CLI help 拒絕。
- **需要互動終端**：`stdin.isTTY === true` 且 `stderr.isTTY === true`。若 stdin 或 stderr 被重導（非 TTY），在建立 runtime、workspace 狀態、模型工作或任何 consent 提示之前即以 `COMPUTER_USE_TTY_REQUIRED` 拒絕；不會自動允許。
- runtime 建立後，CLI 把 `runtime.toolPackage` 放入這次 `localWorkspace(..., { toolPackages: [...] })`。模型若沒有呼叫 `cua_observe`，就不會有 OS 呼叫。模型呼叫 `getApp` 時，host 的同意流程才透過 runtime presenter 進入終端提示。
- 終端 presenter 以 `node:readline/promises` 將問題寫到 **stderr**（`--json`／`--stream-json` 的 stdout 保持乾淨），例如：

  ```text
  Computer-use read-only access request
    Application: Notepad
    Executable: C:\Windows\System32\notepad.exe
  Allow this application for this ask session only? [y/N]
  ```

  只有 `y`／`yes`（不分大小寫、去除前後空白）允許**這一次 ask 會話**；空白、`n`、其他文字、EOF、介面關閉、串流錯誤、`Ctrl+C`（SIGINT）、question reject 或建立介面失敗一律拒絕。沒有 "always allow" 選項、不寫入任何授權檔。同一 ask 會話內同一應用允許後不重複詢問；不同應用各自詢問。拒絕不被記錄，下次要求同一應用會再問。
- 清理：CLI 以 `try/catch/finally` 包住 runtime。無論 workspace 開啟失敗、模型錯誤、取消或正常完成，最後都會 `await runtime.close()`（至少一次；錯誤時仍清理，若原工作已失敗則不讓清理錯誤覆蓋原錯誤）。`toolPackage` 未卸載前 scope dispose 只關自己的 session，不 dispose native；runtime.close 才 dispose native 一次。

## 使用範例（宿主注入 fake／operator）

```ts
import { createReadOnlyComputerUseRuntime } from '@ih-neo/computer-use-runtime'

const runtime = createReadOnlyComputerUseRuntime({
  presentApplicationAccess: async (info) => {
    // 在真正的終端提示 operator；任何非 true 都拒絕。
    return promptYesNo(info)
  },
})

const disposers: (() => void | Promise<void>)[] = []
try {
  const service = await runtime.toolPackage.mount({
    signal: new AbortController().signal,
    onDispose: (release) => disposers.push(release),
  })
  const context = { sessionId: 'ask-1', signal: new AbortController().signal }
  // 這是唯一可由模型呼叫的工具；真正宿主只需把 runtime.toolPackage 交給工具掛載器。
  const output = await service.execute('cua_observe', { action: 'getCapabilities' }, context)
  console.log(output.content)
} finally {
  await Promise.all(disposers.map((release) => release()))
  await runtime.close()
}
```

## 安全與已知限制（必讀）

1. **唯讀，不是完整桌面自動化。** 沒有 click／typeText／pressKey／scroll／launch／activate／paste／drag 等工具或核准流程；即使直接繞過工具呼叫 host session，主機設定仍阻擋系統輸入與 dispatch。`cua_observe` 只是文字觀察，不是輸入或自動操作。
2. **沒有截圖。** 雖然 host 的原始套件含 `getScreenshot`，本 runtime 的 schema 移除它，執行時以 `CUA_SCREENSHOT_UNAVAILABLE` 拒絕；預設 Windows port 也沒有 attachment sink。模型看不到畫面像素。
3. **沒有持久授權。** 每次 ask 都是新的 runtime／記憶體 ConsentStore；只允許本次會話的應用，無 "Always allow"、無跨程序／跨次保存。`revoke()` 只刪記憶體 grant，不中斷已進行工作。
4. **Windows provider 的鎖定狀態 fail-closed。** 原生 provider 只在 Windows 可用；`getCapabilities()` 的 `sessionLocked` 必須精確為 `false` 才能開 session；`true`、`null`（未知）或 provider 錯誤都會被 host 以 `SESSION_LOCKED`／`CUA_PROVIDER_ERROR` 拒絕。worker 無法啟動、桌面鎖定或逾時都不會退回「允許」。
5. **沒有 deadline；abort 只取消尚未開始的工作。** 沿用 host 已知限制：provider 永不回應時 close 會等待，native dispose 失敗不重試。Windows worker 的第一個操作可能較慢（啟動 PowerShell）。
6. **只接線 CLI ask 的明確 flag。** Desktop、goal、ACP、其他 CLI 命令與未帶 flag 的 ask 都不建立 runtime、不載入 Windows provider、不提供 `cua_observe`。沒有 UI 核准卡，只有終端 stdin/stderr 的文字提示；非 TTY 一律拒絕。`local-session` 本身沒有變更或自動掛載。

## 建置與測試

```sh
pnpm --filter @ih-neo/computer-use-runtime build
pnpm --filter @ih-neo/computer-use-runtime test
```

相依只透過公開入口：`@ih-neo/computer-use`、`@ih-neo/computer-use-host`、`@ih-neo/computer-use-windows`。Node ≥ 24；`dist` 是 ESM + `.d.ts`。

測試共 **18 個／3 個檔案**（全部 in-process fake，不呼叫 OS）：

- `test/runtime.test.mjs`：建構零 native／presenter 呼叫、只廣告並允許 `cua_observe` 的六個唯讀 action、拒絕四個輸入工具與未知工具、`getScreenshot` 明確拒絕且零 native 呼叫、真實 host 同意流程（允許、session 重用、`revoke` 後重問、拒絕不記錄、truthy 非 boolean 拒絕、throw／reject 拒絕且不洩漏秘密）、顯示資訊 sanitization 與長度界限、六種唯讀 action 完整流程不呼叫 dispatch／screenshot、`close()` 冪等且 native dispose 恰好一次、dispose 失敗不回顯原因。
- `test/lazy-native.test.mjs`：factory 到首次操作才呼叫、重用單一 provider、未使用即 dispose 不建構、dispose 失敗不重試、dispose 後拒絕操作。
- `test/entrypoints.test.mjs`：strict `tsc` build、dist 匯入只含公開相依、fresh Node 程序以 fake native 執行 runtime。
