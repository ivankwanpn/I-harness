# @ih-neo/computer-use-runtime

**狀態：實驗性、明確 opt-in 的唯讀 computer-use runtime（含模型可見的視窗截圖）。** 它組裝 `@ih-neo/computer-use-host`、`@ih-neo/computer-use-windows` 與核心政策，只提供一個 `cua_observe`（`effect: 'read'`）工具：列出／尋找應用、列出視窗、讀取 accessibility tree，以及在**成功授權後**以 `getScreenshot` 擷取指定視窗的 PNG 並經由 host 注入的信任 publisher 發佈為模型工具結果圖片。**不提供任何輸入工具或 execute 工具**（不能點擊、輸入、啟動、切換或拖曳）。目前有兩個明確 opt-in 入口：CLI `ask --computer-use read`（每次 ask 會話同意、不保存）與 Desktop 工作區擴充（預設關閉，使用真實核准卡，可保存 always allow／always deny）。兩者都只廣告 `cua_observe` 的七個唯讀 action，並在 workspace 開啟後綁定其 `publishToolImages`。

## 公開入口

```ts
import {
  COMPUTER_USE_EXTENSION_METADATA,
  CUA_SCREENSHOT_PUBLISH_FAILED,
  CUA_SCREENSHOT_PUBLISH_UNAVAILABLE,
  READ_ONLY_OBSERVE_ACTIONS,
  createDesktopComputerUseRuntime,
  createFileComputerUseGrantStore,
  createReadOnlyComputerUseRuntime,
} from '@ih-neo/computer-use-runtime'

const runtime = createReadOnlyComputerUseRuntime({
  // 省略時使用 lazy Windows 唯讀 provider，並自動接上 runtime 的 saveAttachment sink。
  // 也可注入 native（完整 NativeCuaPort）或 nativeFactory（接收 runtime sink、回傳 port）。
  nativeFactory: optionalReadOnlyNativeFactory,
  // 必要：host 必須注入人類／operator 決策介面。
  presentApplicationAccess: async ({ name, executablePaths }) => {
    // 只有精確的 true 才允許；false、其他值、拋錯或 rejected promise 都拒絕。
    return askOperatorOnTerminal(name, executablePaths)
  },
})

// getScreenshot 必須先由 host 明確綁定信任的圖片發佈器；未綁定時 fail closed。
runtime.bindImagePublisher(async (sessionId, payloads, signal) => {
  // payloads 固定一項已驗證的 raw PNG：{ mediaType: 'image/png', bytes: Uint8Array }
  // 代表為 localWorkspace 的 ws.publishToolImages(sessionId, payloads, signal)。
  return workspace.publishToolImages(sessionId, payloads, signal)
})

runtime.enabled // true
runtime.mode // 'read'
runtime.toolPackage // 只含 cua_observe 中繼資料的 SessionTool 套件
await runtime.getCapabilities() // 明確查詢時才會呼叫 provider（可能啟動 worker）
runtime.revoke() // 丟棄本 runtime 記憶體中的 session application grants
await runtime.close() // 冪等：清除 publisher 與未發佈截圖、drain session、native.dispose 恰好一次
```

- `createReadOnlyComputerUseRuntime(options)`：同步建立。`presentApplicationAccess` 必須是函式；`native` 與 `nativeFactory` 互斥，`native` 省略或必須是完整 `NativeCuaPort`（可含 `dispose`）；`nativeFactory` 必須是函式且不可在建立時呼叫。建立時不呼叫任何 native 方法、不呼叫 factory、不啟動 PowerShell、不顯示提示、不註冊工具。`getCapabilities()` 會實際查詢 provider，呼叫端若要保持「模型先呼叫工具才碰 OS」就不應在啟動時呼叫它；CLI 路徑沒有呼叫。
- `ApplicationAccessInfo`：`{ name: string; executablePaths: readonly string[] }`。只從 host 傳入的 selector 取顯示名稱與 `attributes.executable`，先移除 ANSI／控制／雙向控制字元、壓成單行、限制長度（名稱 200、每個路徑 512、最多 16 個）；不傳 opaque id、AUMID 或其他 selector 欄位，也不回顯原始秘密。
- `PresentApplicationAccess`：`(info) => boolean | Promise<boolean>`。只有 `value === true` 才對應核心 `{ decision: 'allow', remember: false }`；其他一律拒絕。**沒有 "always allow"／remember 路徑**；`remember` 永遠是 `false`，所以 host 的 `ConsentStore` 只在記憶體保留本次會話的授權，不寫檔、不持久化。
- `bindImagePublisher(publisher)`：綁定 host 的信任圖片發佈器 `(sessionId, payloads, signal) => Promise<InputImage[]> | InputImage[]`；非函式丟 `TypeError`，`close()` 後丟錯誤。可重新綁定，但已在執行中的 `getScreenshot` 使用它開始時取得的 publisher。`close()` 會清掉綁定，之後 `getScreenshot` 在接觸 host／native 前回 `CUA_SCREENSHOT_PUBLISH_UNAVAILABLE`。
- `revoke()`：呼叫 host 共用 `ConsentStore.closeConversation()` 丟棄本 runtime 見過的會話授權；不中斷已在執行的工作。下次 `getApp` 同一應用會再詢問。
- `close()`：冪等，回傳同一個 promise。第一次呼叫先同步清除 publisher、所有未發佈截圖與 TTL timer，再 `host.dispose()`：拒絕新工作、等待 active、關閉 session，最後呼叫 `native.dispose()` 恰好一次。native dispose 失敗轉為 sanitized `CUA_DISPOSE_FAILED`，不重試、不洩漏原因。

## 截圖閉環（`getScreenshot`）

1. **廣告的 action。** `READ_ONLY_OBSERVE_ACTIONS` 與 schema enum 同一來源：`getCapabilities`、`listApps`、`findApps`、`getApp`、`listWindows`、`getAccessibilityTree`、`getScreenshot`。`getScreenshot` 需要先前由 host 簽發的 opaque `appHandle`／`windowId`；模型先透過 `getApp`／`listWindows` 取得 token，沒有 raw provider handle。描述明載只讀、截圖會送給模型且畫面可能敏感、沒有輸入與啟動／啟用工具。
2. **惰性原生邊界與 bounded sink。** 預設以 lazy 方式建立 `createWindowsNativeCuaPort({ saveAttachment: runtimeSink })`（唯讀、`allowInput` 永遠不開啟）。sink 只保留在 `ScreenshotCapturePipeline` 的記憶體 `Map`，key 是隨機 opaque id `cua-shot-<36 hex>`，**provider 與 runtime 都不直接寫磁碟**；真正寫入由 host 的信任 publisher（`localWorkspace` 的 `.images` 內容定址存放區）負責。
3. **擷取限制。** sink 只在 active `getScreenshot` 工具呼叫的 async context 中接受寫入，綁定該次工具呼叫的 `sessionId` 與單次呼叫的 capture id；它重驗 PNG signature／IHDR 尺寸與傳入寬高一致，複製位元組，且限制：單張 ≤ **10 MiB**、邊長 ≤ 8192、像素 ≤ 16,777,216；同一 session 待發佈最多 **1** 張；整個 runtime 待發佈最多 **8** 張／**32 MiB**；未發佈項目 TTL **60 秒**（timer 以 `unref()` 不阻止程序退出）。文字觀察或非 `getScreenshot` context 呼叫 sink 會失敗；`nativeFactory` 自訂 fake 亦受同一限制。
4. **呼叫前 fail closed。** `getScreenshot` 若尚未 `bindImagePublisher()`、runtime 已 close、或 context 沒有有效 `sessionId`，會在開 host session／提示／呼叫 `native.screenshot` 前回 sanitized `CUA_SCREENSHOT_PUBLISH_UNAVAILABLE`（或 `CUA_INVALID_CONTEXT`），不洩漏 attachment 或尺寸。其他非 `cua_observe` 工具名稱（四個輸入工具、未知工具）仍在任何 session／native 工作前回 `CUA_UNKNOWN_TOOL`。
5. **只有成功結果才發佈。** 內層 host 的 `cua_observe getScreenshot` 成功時回原始 JSON `{"attachment":"cua-shot-…","width":…,"height":…}`。runtime 只接受**本次呼叫 sink 產生且 session 相符**的 attachment（偽造、舊呼叫重用、尺寸不一致、TTL 已過皆拒絕）。接著它以 `(sessionId, [{ mediaType: 'image/png', bytes }], context.signal)` 呼叫 publisher **恰好一次**；publisher 回傳的 refs 會重驗：必須恰好 1 項、只含 `InputImage` 欄位、`sha256` 等於捕獲 PNG 的 SHA-256、`mediaType === 'image/png'`、`bytes`／`width`／`height` 與捕獲完全一致、optional `name` 符合核心名稱規則。通過後回傳 `{ content: <原始 JSON 字串>, images: Object.freeze([ref]) }`，ref 與陣列皆 frozen；JSON 內容不嵌 base64／PNG bytes。
6. **清理與 sanitization。** 每次 `getScreenshot` 的 `finally` 都會從 Map 移除本次呼叫建立的所有 capture 並清除 timer（成功、publisher 失敗、native 錯誤或 invalid token 都一樣）；TTL 到期或 `close()` 亦清除。publisher 拋錯／reject／回傳畸形、多張、錯 hash、錯尺寸、錯 media type、非法名稱等一律回固定 sanitized `CUA_SCREENSHOT_PUBLISH_FAILED`：`errorCode` 相同、`images` 不存在、`content` 只含固定訊息，不包含原始例外、秘密、base64、Png bytes 或 attachment。native／host 拒絕（未授權、鎖定、錯誤 handle、provider 錯誤）沿用 host 的 sanitized error code，不發佈圖片。

### `nativeFactory` 測試／自訂唯讀 port 接縫

```ts
const runtime = createReadOnlyComputerUseRuntime({
  presentApplicationAccess: askOperator,
  nativeFactory: (saveAttachment) => ({
    ...readOnlyNativeMethods,
    async screenshot(appHandle, windowId) {
      // saveAttachment({ png, width, height }) -> Promise<string> | string
      // 必須實際呼叫 sink 並把它回傳的 opaque id 當作 attachment 回傳，否則 fail closed。
      const attachment = await saveAttachment(captureValidatedPng(appHandle, windowId))
      return { attachment, width, height }
    },
  }),
})
```

- `nativeFactory` 只在第一個 native 操作才呼叫，適用於 in-process fake、自訂只讀 provider 或測試真實 sink 行為；它回傳的物件必須實作完整 `NativeCuaPort`。`@ih-neo/computer-use-windows` 的 provider 仍自行驗證 PNG 與尺寸，runtime sink 再做一次便宜結構檢查與上限。
- 若只注入 `native`（沒有 factory），文字觀察工具可正常使用；但該 port 沒有把 bytes 寫入 runtime sink，因此 `getScreenshot` 的 attachment 不屬於本次呼叫，會被拒絕為 `CUA_SCREENSHOT_PUBLISH_FAILED`，不會有圖片。這是刻意的 fail closed。

### 模型投影與非 vision 路由

`images` 由 `ToolOutput.images` 進入核心：核心只接受無 `errorCode`、非 `outcomeUnknown` 的成功結果並重驗 `InputImage`，寫入 journal 的 `tool/result.images` 參照（雜湊與尺寸，不含像素），原始 PNG 只在 workspace 的內容定址圖片存放區。下一個模型步驟中，**宣告支援圖片輸入的模型路由**會把工具結果的原始文字加上 PNG 圖片送給供應商；**純文字路由**沿用既有投影政策，只收到 bounded 的圖片參照文字（無 pixels），不會把 base64 塞回內容。歷史重播與分支依既有工具圖片 pipeline 重載或保留參照；原檔遺失時回 bounded 參照。

## Desktop：預設關閉的工作區擴充與持久授權

```ts
const runtime = await createDesktopComputerUseRuntime({
  // 省略時使用 lazy Windows 唯讀 provider + runtime sink；也可注入 native 或 nativeFactory。
  nativeFactory: optionalReadOnlyNativeFactory,
  // 版本化 JSON 檔路徑，或注入實作 load()/save() 的 grant store。
  grants: grantsFilePath,
  // Desktop host 注入的核准 presenter；只接受精確的 decision 字面值。
  presentApplicationDecision: async ({ requestId, sessionId, name, executablePaths }) =>
    askRendererConsentCard({ requestId, sessionId, name, executablePaths }),
})

runtime.bindImagePublisher(publisher)
runtime.toolPackage.defaultEnabled // false
runtime.toolPackage.label // 電腦使用 · 唯讀觀察與截圖
runtime.toolPackage.description // 含截圖傳送給模型／敏感內容／無輸入警告
runtime.getGrantStatus() // 'ok' | 'missing' | 'corrupt' | 'unavailable'
```

- `createDesktopComputerUseRuntime(options)` 是非同步 production 工廠，保留與 `createReadOnlyComputerUseRuntime` 相同的唯讀 host、lazy native + sink、`cua_observe` 七 action 過濾、`getScreenshot` 閉環、輸入／未知工具拒絕、`revoke()` 與冪等 `close()`。差異在 presenter 與持久授權：建構時先讀取 grant 檔，但不呼叫任何 native 方法、不啟動 PowerShell、不顯示提示；`toolPackage` 帶有 `defaultEnabled:false` 與 `label`／`description` 中繼資料。
- `presentApplicationDecision` 只收到 sanitized 的 `{name, executablePaths}` 加上 runtime 產生的隨機 `requestId` 與 `sessionId`。精確字面值映射：`allow` → `{allow, remember:false}`、`allow-always` → `{allow, remember:true}`、`deny` → `{deny, remember:false}`、`deny-always` → `{deny, remember:true}`、`dismissed`；其他值、拋錯或 rejected promise 一律 `{deny, remember:false}`。
- **持久授權格式與範圍：** grant 檔是嚴格的版本化 JSON `{version:1, decisions:[{id,name,decision:'allow'|'deny',attributes?:{aumid?:string[],executable?:string[]}}]}`，最多 256 筆；只保存 selector 的授權 id、sanitized 顯示名稱與 `aumid`／`executable` 權限屬性，不保存截圖、程式碼、參數、opaque handle 或秘密。寫入使用同目錄 exclusive 暫存檔、fsync、rename，再做盡力目錄 fsync；寫入序列化。Desktop 把檔案放在 `path.join(stateRoot, 'computer-use', <workspace key sha256>, 'grants.json')`。
- **Fail-closed：** 缺失視為空；JSON 損壞、版本未知、欄位多餘或紀錄不合法時整個檔案標為 `corrupt` 並忽略所有已保存決定；`unavailable` 亦然。只有原子寫入成功後才 `remember:true`；保存失敗時 `allow-always` 降級本次會話、`deny-always` 降級當次拒絕。已保存的 deny 優先於 allow。
- **撤回：** `revoke()` 只刪除此 runtime 記憶體中的 session 授權，不刪 saved decisions；Desktop 停用 `computer-use` 擴充時呼叫 `revoke()`。已在執行中的工具呼叫不中斷。

### Desktop host 接線、核准卡與 UI 誠實性

- `apps/desktop/src/computer-use.mjs` 的 `createDesktopComputerUse({workspace, home, emit, native?, nativeFactory?, grantsPath?})` 接受與 runtime 相同的 native 注入與 `nativeFactory` 接縫。它在 `localWorkspace` 成功建立後由 `apps/desktop/src/host.mjs` 呼叫 **`computerUse.bindWorkspace(ws)`**，把 `(sessionId, payloads, signal) => ws.publishToolImages(...)` 綁為 runtime publisher；這發生在任何工具派發前。`close()` 關閉 broker 並呼叫 runtime `close()` 清除 publisher 與捕捉；`bindWorkspace` 在 close 後丟錯，傳入非 workspace 丟 `TypeError`。
- `workspaceExtensions` 尊重 `defaultEnabled:false` 與 `label`／`description`，既有「設定 → 工作區工具」的核取方塊標籤為 **「電腦使用 · 唯讀觀察與截圖」**，描述明載可擷取視窗畫面截圖傳送給模型（可能含敏感內容），仍不能點擊、輸入、啟動或切換應用；預設未勾選、無新設定頁。未勾選、尚未載入新執行或模型未呼叫工具前不啟動 PowerShell／native。
- 啟用後模型呼叫 `getApp` 首次讀取新應用時，host 以 `computer-use/pending` 通知 renderer；`ComputerUseConsent.jsx` 核准卡標題與內文更新為「唯讀觀察與截圖」，明載模型可讀視窗清單／無障礙文字、可擷取視窗畫面並將**螢幕截圖傳送給模型**、可能包含敏感畫面內容，以及**仍不能點擊、輸入、啟動或切換應用**。按鈕與決策 literal 不變（允許此次會話／一律允許此應用／拒絕／一律拒絕此應用／取消）。`item.actions` 現含 `getScreenshot`；pending 提示跨 reload 重播、active visit pinning、主程序 allowlist 不變。
- **Desktop 使用者介面顯示範圍：** 工具結果的原始 JSON（只有 opaque attachment id、width、height）可出現在既有的工具詳情；核心 journal 與 transcript 不會有 raw PNG／base64。模型步驟（vision 路由）會收到真正的圖片；Desktop 目前**沒有**在工具列／對話中非同步載入並顯示工具截圖縮圖的視覺預覽（需跨 `view.mjs`、`RecordedTool.jsx` 與媒體 RPC 的較大改動，本輪未做）。CLI 同樣沒有終端圖片預覽；模型收到 pixels，終端只顯示文字結果。

## 唯讀政策的執行方式

1. **Host 設定固定為唯讀。** `createComputerUseHost({ native, presenter, allowSystemInput: false })`：沒有 `requestSystemInput` presenter、沒有 input gate 放行覆寫。runtime 不暴露 host 或 native 物件。即使繞過工具呼叫 host session，主機仍阻擋系統輸入與 dispatch。
2. **只廣告 `cua_observe`。** `toolPackage.tools` 恰好一個工具，`effect: 'read'`、`requiresLiveAdmission: true`、無 `confirmEachCall`、無 deadline／approval policy override。`definition.inputSchema.properties.action.enum` 與 `READ_ONLY_OBSERVE_ACTIONS` 同一來源，含七個唯讀 action。
3. **執行時再過濾。** `mount(scope)` 包裝 host service：工具名不是 `cua_observe`（`cua_click`、`cua_type_text`、`cua_press_key`、`cua_scroll` 或任意未知名稱）在任何 session／native 工作前回 `CUA_UNKNOWN_TOOL`；`getScreenshot` 走上述 fail-closed 與 publisher 流程；未知 observe action 仍由 host 參數驗證回 `INVALID_ARGUMENT`。
4. **惰性原生邊界。** 未注入 `native`／`nativeFactory` 時，建立 runtime 不呼叫 `createWindowsNativeCuaPort()`；第一個實際 native 操作（host 開 session 的 `getCapabilities`、`runtime.getCapabilities()` 或工具呼叫）才建立 Windows 唯讀 port，且固定帶 runtime sink、不開啟 `allowInput`。`close()` 在從未使用時不建立 worker；使用過則 `port.dispose()` 恰好一次。

## CLI：明確 opt-in 的 `ask --computer-use read`

只有一般的 one-shot `ih-neo ask` 支援，flag 是唯一開關（沒有環境變數隱式啟用）：

```sh
pnpm neo ask --workspace . --computer-use read "List the visible windows of the application I name, using read-only observation, and capture its window if useful."
node --no-experimental-sqlite apps/cli/src/cli.mjs ask --workspace . --computer-use read "..."
```

- 未帶 flag：`prepareAskComputerUse` 立即回傳 `undefined`，不檢查 TTY、不載入 runtime／host／core／Windows 套件、不建立 native、不傳任何 `toolPackages` 給 `localWorkspace`；既有行為不變。
- 只接受 `--computer-use read` 且只限 `ask`；`write`、`full`、其他值、其他命令或缺少值都在 workspace 工作前以 `INVALID_ARGUMENT` 加 CLI help 拒絕。Help 明載 `No input actions are offered; screenshots may be sent to the model and screen contents may be sensitive. Default: off.`
- **需要互動終端**：`stdin.isTTY === true` 且 `stderr.isTTY === true`；否則在任何 runtime／workspace 狀態／模型工作／提示前以 `COMPUTER_USE_TTY_REQUIRED` 拒絕。
- `prepareAskComputerUse({mode:'read', native?, nativeFactory?, presentApplicationAccess?})` 建立同步 runtime（production 用 lazy Windows provider）並回傳 `{ mode, runtime, toolPackages, bindWorkspace(ws), close() }`；`nativeFactory` 是測試／自訂唯讀 port 接縫。`cli.mjs` 在 `localWorkspace` 成功後、`dispatchWorkspace` 前呼叫 **`computerUse.bindWorkspace(ws)`**，把 `ws.publishToolImages` 綁為 publisher；finally 一定 `await computerUse.close()` 清除 publisher／截圖並 dispose native 恰好一次（若原本工作失敗，不讓清理錯誤覆蓋原錯誤）。若自訂 runtime 缺少 `bindImagePublisher`，prepare 會拒絕並關閉它。
- 終端 stderr 提示明載：`[computer-use] read-only observation enabled for this ask. Application access is requested for this run only; no input tools; screenshots may be sent to the model. Screen contents may be sensitive.` 應用同意提示也先警告截圖可能送給模型、畫面可能敏感、沒有輸入工具；仍是單一 `[y/N]`、只有 `y`／`yes`（不分大小寫）允許本次 ask 會話，無 always-allow、不寫授權檔。同一 ask 會話同一應用允許後重用記憶體 grant；拒絕不記錄，下次再問。提示寫 stderr，`--json`／`--stream-json` stdout 保持乾淨。

## 使用範例（宿主注入 fake／operator）

```ts
import { createReadOnlyComputerUseRuntime } from '@ih-neo/computer-use-runtime'

const runtime = createReadOnlyComputerUseRuntime({
  presentApplicationAccess: async (info) => promptYesNo(info),
})

const disposers: (() => void | Promise<void>)[] = []
try {
  const service = await runtime.toolPackage.mount({
    signal: new AbortController().signal,
    onDispose: (release) => disposers.push(release),
  })
  const context = { sessionId: 'ask-1', signal: new AbortController().signal }
  // 真正宿主在 workspace 開啟後綁定 publisher；在此之前 getScreenshot fail closed。
  runtime.bindImagePublisher((sessionId, payloads, signal) =>
    ws.publishToolImages(sessionId, payloads, signal),
  )
  const output = await service.execute('cua_observe', { action: 'getCapabilities' }, context)
  console.log(output.content)
} finally {
  await Promise.all(disposers.map((release) => release()))
  await runtime.close()
}
```

## 安全與已知限制（必讀）

1. **唯讀，不是完整桌面自動化。** 沒有 click／typeText／pressKey／scroll／launch／activate／paste／drag 等工具或核准流程；即使直接繞過工具呼叫 host session，主機設定仍阻擋系統輸入與 dispatch。
2. **截圖是明確 opt-in 的唯讀動作，不是背景錄影。** 只有模型呼叫 `cua_observe getScreenshot` 且已綁定 publisher、native 操作成功時才會發佈一張視窗 PNG；沒有自動持續擷取、全域螢幕擷取或剪貼簿。runtime 只在記憶體暫存未發佈 PNG，上限與 TTL 如上；真正持久化由 host publisher 的內容定址存放區負責。截圖可能包含敏感畫面內容，核准卡與 CLI 提示會明示。
3. **圖片只有 vision 模型路由會收到 pixels。** 純文字模型路由依既有投影只收到 bounded 參照文字；Desktop／CLI 目前沒有人工視覺縮圖預覽（見上）。
4. **持久授權只在 Desktop 的明確 opt-in。** CLI ask 每次都是新的 runtime／記憶體 ConsentStore，只允許本次 ask 會話中的應用。Desktop 的 always allow／always deny 只保存在每工作區版本化 grant 檔，無全域授權、沒有跨工作區共享。`revoke()` 只刪記憶體 session grant，不中斷已進行工作。
5. **Windows provider 的鎖定狀態 fail-closed。** 原生 provider 只在 Windows 可用；`getCapabilities()` 的 `sessionLocked` 必須精確為 `false` 才能開 session；`true`、`null` 或 provider 錯誤都會被 host 以 `SESSION_LOCKED`／`CUA_PROVIDER_ERROR` 拒絕。
6. **沒有 deadline；abort 只取消尚未開始的工作。** 沿用 host 已知限制：provider 永不回應時 close 會等待，native dispose 失敗不重試。publisher 呼叫若 reject／abort 會 sanitized 為 `CUA_SCREENSHOT_PUBLISH_FAILED`，不附圖片。
7. **只有兩個明確 opt-in 入口。** CLI 只在 `ask --computer-use read` 且 stdin／stderr 都是 TTY 時建立 runtime；Desktop 只在該工作區既有「工作區工具」勾選 `computer-use` 後、且下一次工作區執行時才提供過濾後的 `cua_observe`。未帶 flag 的 ask、goal、ACP、其他 CLI 命令、從未啟用擴充的 Desktop 工作區、home 畫面與其他工作區都不提供工具；`local-session` 本身不自動掛載。仍沒有 goal／ACP 接線、macOS provider、REPL 或完整桌面自動化。

## 建置與測試

```sh
pnpm --filter @ih-neo/computer-use-runtime build
pnpm --filter @ih-neo/computer-use-runtime test
```

相依只透過公開入口：`@ih-neo/computer-use`、`@ih-neo/computer-use-host`、`@ih-neo/computer-use-windows`。Node ≥ 24；`dist` 是 ESM + `.d.ts`。runtime 的 `screenshots.ts` 只使用 Node 內建 `node:async_hooks`、`node:crypto`，無其他直接相依。

測試共 **32 個／6 個檔案**（全部 in-process fake，不呼叫 OS；grant 檔使用暫存目錄）：

- `test/runtime.test.mjs`（12）：建構零 native／presenter 呼叫、只廣告 `cua_observe` 的七個唯讀 action（含 `getScreenshot` 與誠實描述）、拒絕四個輸入工具與未知工具、未綁定 publisher 的 `getScreenshot` 在 native 前回 `CUA_SCREENSHOT_PUBLISH_UNAVAILABLE`、真實 host 同意流程（允許、session 重用、`revoke` 後重問、拒絕不記錄、truthy 非 boolean 拒絕、throw／reject 拒絕且不洩漏秘密）、顯示資訊 sanitization 與長度界限、六個文字唯讀 action 完整流程不呼叫 dispatch／screenshot、`close()` 冪等且 native dispose 恰好一次、dispose 失敗不回顯原因。
- `test/lazy-native.test.mjs`（4）：factory 到首次操作才呼叫、重用單一 provider、未使用即 dispose 不建構、dispose 失敗不重試、dispose 後拒絕操作。
- `test/entrypoints.test.mjs`（2）：strict `tsc` build、dist 匯入只含公開相依（含 `node:async_hooks`）、fresh Node 程序以 fake native 執行 runtime；未綁定截圖 fail closed。
- `test/persistent-runtime.test.mjs`（4）：版本化 grant 檔原子寫入／序列化／無暫存殘留、畸形紀錄與損壞／未知版本檔 fail closed、allow／allow-always／deny／deny-always／dismissed／無效值／throw／save 失敗降級、session reuse、`revoke()` 保留 saved decisions、新 runtime 重用已保存 allow／deny、corrupt 檔被忽略後由新的明確 always allow 取代。
- `test/screenshot.test.mjs`（6）：`nativeFactory` fake 經 runtime sink 擷取有效 PNG，publisher 收到恰好一次、正確 `sessionId`／`signal`／原始位元組，回傳原始 JSON content 加 validated frozen `InputImage` refs，journal／output 不含 base64，重複呼叫不累積 capture；未綁定／已關閉／無 session context／非法 publisher、互斥選項皆在 native 前拒絕；publisher reject／同步拋錯／空陣列／多張／非陣列／多餘欄位／錯 sha／大寫 sha／錯 media type／錯 bytes／錯尺寸／非法名稱全部 sanitized `CUA_SCREENSHOT_PUBLISH_FAILED` 無圖片且無秘密或 base64，之後成功呼叫證明 capture 已釋放；native 拋錯／偽造 attachment／重用舊 attachment／尺寸不一致不發佈且 capture 清理、invalid token 不到 `screenshot`；Desktop factory 共用同一 pipeline。
- `test/screenshots.test.mjs`（4）：pipeline 拒絕 context 外／非截圖 context／畸形 PNG／超限位元組與尺寸；同 session 待發佈上限 1；runtime 待發佈 count cap 8；bytes cap 32 MiB（4×9 MiB 第 4 張拒絕，release 後恢復）；TTL 到期、close 清除 map／publisher／TTL timer，close 後不再接受 capture 或 publish。

Desktop 端：`apps/desktop/test/computer-use.test.mjs`（5，新增 bindWorkspace／publisher 位元組與 InputImage ref／close 清除／unbound fail-closed）、`computer-use-consent.test.jsx`（3，核准卡截圖警告）、`settings-preferences-controls.test.jsx`（44，含 label／description 回歸）。CLI：`apps/cli/test/computer-use-ask.test.mjs`（14，新增 `bindWorkspace` 轉送、真實 runtime＋fake sink＋fake publisher 的綁定／關閉／清除、以及與真實 `localWorkspace`＋`ws.publishToolImages` 的截圖閉環：journal `tool/result.images` 保存參照與 content、原圖可由 image store 載回、下一個模型 wire 同時收到原始文字與 PNG image content、journal 與前一請求無 base64）。完整 Electron／真實 Windows provider 的端到端流程仍未在自動化測試中執行。
