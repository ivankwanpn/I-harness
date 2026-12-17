# @ih-neo/computer-use

**狀態：實驗性政策核心（foundation only）。只有與平台無關的 Node 核心；沒有原生 OS 自動化、工具、REPL、權限核准 UI 或截圖管線。**

本套件是 [DSH `v0.3.0-rc.2`](https://github.com/deepseek-ai/deepseek-harness) computer-use 設計的 Neo 維護衍生作品，只取回並驗證其中的 Node 核心，**不是** DSH 的完整 desktop-control 實作。DSH 採 MIT 授權，Copyright (c) 2026 DeepSeek；原著作權與授權全文原樣保留於 [LICENSE-DSH](LICENSE-DSH)。取回來的原始目錄沒有另附獨立 `LICENSE` 檔，本套件也沒有新增其他授權宣告；在另行確認前，不要把它當作已完成授權審核的正式發佈包。

本候選版本將它作為獨立 `@ih-neo/computer-use` 套件納入，並由 [`@ih-neo/local-session`](../local-session/README.md) 靜態重新匯出公開入口，作為未來主機接線的契約邊界。匯入或重新匯出**不會**註冊提供者、啟動原生程式或新增工具；既有 Desktop／CLI 會話、工具集與權限流程沒有改變。這不是已經可用的桌面自動化功能。

目前已有一個真正呼叫核心與主機邊界的 CLI 狀態命令：`ih-neo computer-use status [--json]`（[apps/cli/src/computer-use.mjs](../../apps/cli/src/computer-use.mjs)）經由 `@ih-neo/local-session` 呼叫 `createComputerUseRegistry()` 與 `normalizeInputGap()`，另呼叫 `createComputerUseHost()`（無 provider）與 `createComputerUseToolPackage({ host })`（必為 `undefined`），dispose 該探測 host，回報 `hostAvailable: true`、`providerAvailable: false`、`presenterAvailable: false`、`toolPackageOffered: false`、`nativeProvider: false`、`toolsEnabled: false`、`automationAvailable: false` 與輸入間隔預設值。此命令不註冊提供者、不建立 session、不開工作區、不載入 Gateway／runtime 環境、不做 OS 呼叫；它仍只是 **foundation only**，沒有桌面自動化或 production 工具接線。CLI 驗收見 [computer-use.test.mjs](../../apps/cli/test/computer-use.test.mjs)。

## 這個套件提供什麼

零執行期相依的 ESM 套件（原始碼沒有 `node:*`、`@ih-neo/*`、`@i-harness/*` 或第三方執行期 import）：

- **單一提供者登錄表** `createComputerUseRegistry()`：同一登錄表只允許一個 desktop 驅動；重複註冊失敗並報出目前名稱，disposer 冪等且不能釋放後來的註冊。
- **應用程式同意簿記** `ConsentStore`、`createConsentPort()`：`Always allow / Always deny`、會話內授權、屬性比對、`Ask again`、子代理規則。
- **能力與政策檢查**：提供者能力、profile 的系統輸入開關、鍵盤範圍、修飾鍵驗證、干擾等級。系統輸入分類：`SYSTEM_INPUT_METHODS` 的六個顯式方法只有 `useSystemInput: true` 才走系統輸入；`ALWAYS_SYSTEM_INPUT_METHODS`（`typeText`、`paste`、`scroll`）沒有此選項且永遠屬系統輸入；`isSystemInputMethod(method, requested)` 提供同一判斷。
- **輸入間隔決策** `normalizeInputGap()`、`decideInputGap()`：只做純決策，提醒何時等待或拒絕；不輪詢、不等待、不排隊。可重用的注入式 quiet input gate（sampler／clock／sleep 由呼叫端提供）在 `@ih-neo/computer-use-host` 的 `createComputerUseInputGate()`。
- **座標解析** `resolveWindowPoint()`：截圖像素、相對座標 0..999、視窗尺寸變更失效。
- **授權 façade** `createCua(host)`：以 app／window 物件操作，透過注入的 port 先做同意、能力、快照、座標與配對檢查，再交給 host 的 `NativeCuaPort`。

**本套件不包含**：Windows UI Automation／macOS Accessibility 等原生驅動（`NativeCuaPort` 的實作）、程序間傳輸、截圖擷取與附件儲存、核准卡與權限頁 UI、設定頁、CUA 工具、`cua_run_code` REPL／PTC 執行環境、瀏覽器物件或任何會實際移動滑鼠／鍵盤／切換視窗的程式。這些必須由未來的原生提供者與主機接線提供。

## 主機邊界

`@ih-neo/local-session` 以靜態 `export { ... } from '@ih-neo/computer-use'` 重新匯出下列公開符號，並在 manifest 宣告直接相依。這只讓消費者可從主機邊界取得同一份政策核心；`local-session` 沒有建立登錄表、提供者、同意儲存或任何 CUA 工具，也不會自動啟用。呼叫者仍必須自行注入下列全部實作與政策：

- `native: NativeCuaPort`：原生驅動。`getCapabilities`、`listApps`、`findApps`、`resolveApp`、`selectApp`、`launchApp`、`listWindows`、`windowSize`、`activate`、`show`、`readAccessibility`、`screenshot`、`dispatch(appHandle, windowId, call)`。
- `consent: CuaConsent`：由 host 的核准介面呈現，或用 `ConsentStore` + `createConsentPort()` 接上 host 自己的核准卡。`ConsentStore` 不持久化；建構時傳入 `saved`，變更時透過 `onChange` 寫回由 host 負責。
- `session: ConsentScope`：`{ conversationId, rootConversationId?, delegated? }`。
- `policy?: CuaPolicy`：`blockSystemInput`（預設 `false`）、`maxClickHoldMs`（預設 `5000`）。
- `beforeInput?`、`requestSystemInput?`：選填，但**省略時一律 fail-closed 拒絕**，沒有預設放行；詳見下方安全限制。

只有 host 能注入實作。核心不會探索或載入 DSH、`@i-harness/*`、其他套件或任何平台模組。本輪新增的 `ALWAYS_SYSTEM_INPUT_METHODS` 與 `isSystemInputMethod` 直接從本套件的公開入口匯出；`local-session` 既有的靜態重新匯出清單未包含它們（本輪未修改其他套件）。

### CLI 狀態邊界

```sh
ih-neo computer-use status [--json]
```

`status` 以 `@ih-neo/local-session` 重新匯出的 `createComputerUseRegistry()` 建立全新的單一提供者槽位並讀取目前狀態（必定是未註冊），另呼叫 `normalizeInputGap()` 取得純決策預設值，並建立無 provider 的探測 host `createComputerUseHost()`、呼叫 `createComputerUseToolPackage({ host })` 確認目前不提供工具套件、`await host.dispose()`；輸出固定包含 `hostAvailable: true`、`providerAvailable: false`、`presenterAvailable: false`、`toolPackageOffered: false`、`experimental: true`、`nativeProvider: false`、`registeredProvider: null`、`toolsEnabled: false`、`replEnabled: false`、`uiEnabled: false`、`automationAvailable: false`。它不建立 façade／session、不 `getCapabilities()`、不註冊 provider、不呼叫任何原生方法、不寫入檔案或狀態目錄。未知動作或選項以 `INVALID_ARGUMENT` 拒絕。這是唯一新增的 CLI 入口；其他既有命令的行為不變。 portable bundle 的實證與限制見 [套件審核](../../docs/package-audit.md) 與 [套件說明](../../docs/packages.md)。

## 安全與已知限制（必讀）

這是已取回的草稿核心，不是可直接交付使用者的自動化：

1. **沒有原生驅動、工具、REPL、UI 或截圖管線。** 沒有 Windows／macOS provider，沒有 provider 探索，沒有 `app-cast` 預覽、`cua-animations`、`sessionPanelActivities`、權限頁或設定頁。`cua.getState().browsers` 固定為空。
2. **`beforeInput` 是選填，省略即 fail-closed 拒絕。** façade 不會自己取樣使用者輸入、計算安靜期或排 desktop queue；它只呼叫 host 注入的 callback，只有精確的 `'proceed'` 才放行派送。缺少 callback、拋錯或回傳未知值一律以 `INPUT_GAP_TIMEOUT` 拒絕（固定安全訊息、不呼叫 `native.dispatch`）；`USER_ACTIVE`、`INPUT_GAP_TIMEOUT`、`DESKTOP_QUEUE_TIMEOUT` 原樣拒絕。`normalizeInputGap()`／`decideInputGap()` 只提供決策，沒有 timer、輪詢、取消或 queue；需要 quiet-interval／queue 保護的 host 必須提供 `beforeInput`（例如 host 套件的 `createComputerUseInputGate()` 加上自己的 sampler）。
3. **`requestSystemInput` 是選填，省略即拒絕系統輸入。** 所有有效的系統輸入（六個顯式方法明確 `useSystemInput: true`，以及永遠系統輸入的 `typeText`、`paste`、`scroll`）依序檢查 profile 封鎖、provider `systemInput` 能力、是否為 delegated 子代理，全部通過後才呼叫 callback；缺少 callback、拋錯、回答無效或回答 `'denied'`／`'dismissed'` 一律以 `SYSTEM_INPUT_DENIED` 拒絕，並快取拒絕結果，之後不再詢問也不放行；只有 `'granted'` 放行並快取。背景路由（六個方法省略或 `useSystemInput: false`）不詢問也不受系統輸入封鎖影響。
4. **快照只追蹤元素 ID，而且是 app handle 層級。** façade 不保存 AX 樹、不計算語意 diff；`readAccessibility` 回傳的節點只被抽取 `id`。同一 app handle 的 app 層與所有 window 共用最新一份 ID 集合，任一次新讀取（即使失敗）先作廢舊集合。元素 ID 驗證只證明它出現在最新讀取中，不保證控制項仍有效或具有相同語意。
5. **直接使用核心 façade 仍沒有並行序列化。** 多個呼叫同時 await 同一個 façade 會交錯：`toggleMouse('down'/'up')` 的 held 狀態在 `native.dispatch` 完成後才更新，因此並行按下／放開可能同時通過檢查或留下不一致的按下狀態；首次系統輸入的並行請求可能各自呼叫 `requestSystemInput()`，最後回應者才被快取；並行的 AX 讀取、截圖與 resize 也可能互相作廢 observation。`@ih-neo/computer-use-host` 會以每個 session 的完整 FIFO 佇列加上跨 session 的 host-wide desktop action 佇列序列化；直接呼叫 `createCua()` 不經 host 時，嵌入端仍必須自行序列化同一 façade 的輸入與觀察。
6. **`sessionLocked` fail-closed：只有明確 `false` 才視為未鎖定。** `true`、`null`、缺值或其他任何值（即 `sessionLocked !== false`）都令所有需要桌面的操作以 `SESSION_LOCKED` 拒絕，包括 `getApp`、`listApps`、`findApps`、`getState`、app／window 操作、截圖、AX 與所有 dispatch。`getCapabilities()` 本身只回報提供者的原始值，不正規化或隱藏未知狀態。
7. **同意比對的跨平台取捨。** 已儲存決定以授權 id 或共享屬性比對；AUMID 大小寫敏感，執行檔路徑在**所有平台**都大小寫不敏感。這對 Windows 路徑較寬鬆，但在 POSIX 的大小寫敏感檔案系統上可能比實際路徑語意更寬。屬性學習會把新 selection 的屬性合併進符合的記錄；變更會呼叫 `onChange`。空值不比對。
8. **`saved`／`snapshot` 是防禦性複本，但 store 本身不是行程安全儲存。** `snapshot()` 可供 host 顯示，內容是複本；仍由 host 負責持久化、執行緒安全與介面權限。
9. **能力查詢快取。** 成功的 `getCapabilities()` 在一個 façade 實例內只呼叫一次；失敗的查詢現在會清除快取，下一次可重試（本次加固）。提供者能力仍被視為靜態，host 回報錯誤或過期的能力會直接影響所有後續檢查。
10. **授權與 LICENSE。** 本目錄只有從 DSH 原樣保留的 [LICENSE-DSH](LICENSE-DSH)；沒有另附獨立 `LICENSE`，也沒有對外發布承諾。套件 manifest 為私有開發版 `0.1.0-dev.0`。

本次加固修正的失敗路徑（均有回歸測試）：未知的 `consent.authorize` 決定不再落入 `selectApp`，改為 fail-closed 拒絕；allow／deny 回答的 `remember` 必須是布林值；`ConsentStore.saved()`／`snapshot()` 不再暴露內部可變陣列參照；失敗的 `getCapabilities()` 不再永久快取拒絕結果。核心 fail-closed 加固：`typeText`／`paste`／`scroll` 一律經系統輸入檢查並以 `useSystemInput: true` 進入 gate；缺少、拋錯或未知結果的 `beforeInput` 一律 `INPUT_GAP_TIMEOUT`（只有精確 `'proceed'` 放行）；缺少、拋錯或無效的 `requestSystemInput` 一律 `SYSTEM_INPUT_DENIED` 並快取；`sessionLocked !== false` 的所有桌面操作一律 `SESSION_LOCKED`。

## 目錄與測試

```
packages/computer-use/
  package.json
  tsconfig.json          # strict、noUncheckedIndexedAccess、exactOptionalPropertyTypes
  tsconfig.build.json    # 宣告與 JS 輸出到 dist
  LICENSE-DSH           # DSH 原始 MIT 著作權與授權全文
  README.md
  src/
    errors.ts            # CuaError、NativeError、錯誤碼
    types.ts             # CUA 詞彙、能力、AX 快照、NativeCuaPort、NativeCall
    registry.ts          # createComputerUseRegistry
    consent.ts           # ConsentStore、createConsentPort、CuaConsent
    policy.ts            # 干擾等級、能力檢查、修飾鍵、系統輸入可用性與分類
    input-gap.ts         # normalizeInputGap、decideInputGap
    coordinates.ts       # resolveWindowPoint
    facade.ts            # createCua、CuaHost、Cua / CuaApp / CuaWindow
    index.ts             # 公開入口
  test/                  # Vitest，共 67 個測試
    registry.test.mjs
    consent.test.mjs
    policy.test.mjs
    input-gap.test.mjs
    coordinates.test.mjs
    facade.test.mjs
    entrypoints.test.mjs
```

測試由取回的 54 個純 `node:test` 案例轉為 Vitest import（同一 Node 24 環境下全部通過；根目錄 `pnpm test` 以 Vitest 尋找套件測試，`node:test` 檔案在 Vitest 會被回報為沒有 test suite，因此必須轉接），加上 4 個 consent／facade 加固回歸、2 個建置入口測試與 7 個本輪核心 fail-closed 回歸，共 **67 個 Vitest 測試**。原始 54 個中沒有原生 OS 呼叫：`fakeNative` 只是記錄呼叫並回傳合成資料。

```sh
pnpm --filter @ih-neo/computer-use test
pnpm --filter @ih-neo/computer-use build
pnpm --filter @ih-neo/computer-use pack
# 或在套件目錄：pnpm test / pnpm build / pnpm prepack
```

- `build` 執行 `tsc -p tsconfig.build.json`，輸出 `dist/*.js` 與 `dist/*.d.ts`；`prepack` 會先 build。
- workspace 開發時 `exports` 指向 `src/index.ts`；打包後的 `publishConfig` 指向 `dist/index.js`（型別 `dist/index.d.ts`）。`files` 只帶 `dist` 與 `LICENSE-DSH`。
- 需要 Node ≥ 24（本機驗證使用 bundled Node `v24.22.3`）；執行期沒有相依，`@types/node`、`typescript`、`vitest` 僅為開發相依。

## 主機契約細節

### `NativeCuaPort`

`src/types.ts` 定義 façade 可呼叫的集合：`getCapabilities`、`listApps`、`findApps`、`resolveApp`、`selectApp`、`launchApp`、`listWindows`、`windowSize`、`activate`、`show`、`readAccessibility`、`screenshot`、`dispatch(appHandle, windowId, call)`。

- `resolveApp(selector)`：把模型給的字串解析成含 `id / name / attributes` 的 `ApplicationSelector`，可查詢原生權限屬性（Windows AUMID、執行檔路徑）。
- `selectApp(appId)`：只在同意通過後開啟 handle。
- `dispatch`：收到已檢查、座標已解析的 `NativeCall`；實際 OS 動作完全由 host 的 port 執行。
- `screenshot`：回傳 host 已存成 durable attachment 的資訊（`attachment`、`width`、`height`）。
- `readAccessibility`：回傳 `{ nodes, hasUnreadableElements?, truncated? }`。
- `windowSize`：每次座標解析／截圖／視窗 AX 讀取前查詢，用來偵測 resize。

### `CuaConsent` 與 `ConsentStore`

| 方法 | 說明 |
|---|---|
| `authorize(selector, scope)` | 不提示；回傳 `allow`（`saved`／`session`）、`deny`（`saved`）、`ask` 或 `unavailable`（子代理不能提示）。未知決定會由 façade 以 `INVALID_ARGUMENT` 拒絕。 |
| `ask(selector, scope)` | 顯示核准卡（語言、Risks 說明由 host 負責）；回傳 `{ decision: 'allow'\|'deny', remember: boolean }` 或 `{ decision: 'dismissed' }`。 |
| `record(selector, scope, answer)` | 記入 store；`dismissed` 不記任何東西。allow／deny 的 `remember` 非布林時拒絕。 |

`ConsentStore` 規則（皆有測試）：

- `remember: true` 的決定跨會話有效，以授權 id 或共享權限屬性（同名同值）比對；AUMID 大小寫敏感、執行檔路徑大小寫不敏感、空值不比對。
- 比對成功時把新 selection 的屬性合併進符合的已儲存記錄（學習），後續只共享其中一項的副本也認得；變更通知 `onChange`。
- 同時符合已儲存 allow 與 deny 時 **deny 優先**。
- allow 但 `remember: false` 只對該會話有效，子代理共享根會話的那筆授權。
- deny 但 `remember: false` 只拒絕當次請求，不儲存、不進會話快照。
- `askAgain(id)` 刪除與該應用連通（共享屬性）的整組已儲存決定，不動會話授權、不中斷執行中的會話。
- `authorize` 對 `delegated: true`：已儲存決定與根會話的會話 allow 可用；否則 `unavailable`，façade 轉為 `APP_APPROVAL_UNAVAILABLE`。
- `closeConversation(id)` 丟棄該會話的 session allow；`saved()`／`snapshot()` 回傳防禦性複本。

### `CuaHost.policy`、`beforeInput`、`requestSystemInput`

| 欄位 | 預設 | 意義 |
|---|---|---|
| `blockSystemInput` | `false` | profile 開關；`true` 時所有有效的系統輸入（六個方法明確 `useSystemInput: true`，以及永遠系統輸入的 `typeText`／`paste`／`scroll`）一律 `SYSTEM_INPUT_DISABLED`；背景路由不受影響 |
| `maxClickHoldMs` | `5000` | `click({ holdMs })` 上限（`MAX_HOLD_EXCEEDED`） |

- `beforeInput({ method, useSystemInput })`：每次 **dispatch 前**呼叫；只有精確的 `'proceed'` 放行，拒絕碼 `USER_ACTIVE`、`INPUT_GAP_TIMEOUT`、`DESKTOP_QUEUE_TIMEOUT` 原樣轉成 `CuaError`，不呼叫 `native.dispatch`。**選填；缺少 callback、拋錯或未知結果一律 `INPUT_GAP_TIMEOUT`（固定安全訊息）。** `useSystemInput` 對 `typeText`／`paste`／`scroll` 永遠是 `true`；對六個顯式方法只在明確 `useSystemInput: true` 時是 `true`，省略或 `false` 是背景 `false`。它只在參數與座標解析通過、且可能已詢問系統輸入後才呼叫。
- `normalizeInputGap()`／`decideInputGap()`：DSH 預設為安靜 500 ms、最長等待 2000 ms、只看鍵盤（`events: 'keyboard'`）；`'off'` 停用；等待直到安靜期滿或 deadline；deadline 仍有輸入 → `USER_ACTIVE`，讀不到樣本（`activity: null`）→ 到 deadline 回 `INPUT_GAP_TIMEOUT`。純函式，不負責取樣與計時；host 套件的 `createComputerUseInputGate({ sample, now?, sleep?, policy? })` 以注入的 sampler／clock／sleep 提供有界且 fail-closed 的 `beforeInput`。
- `requestSystemInput()`：第一次真正需要系統輸入（六個顯式方法明確 `useSystemInput: true`，或永遠系統輸入的 `typeText`／`paste`／`scroll`）時呼叫一次，且只在 profile 封鎖、provider 能力與子代理檢查全部通過後才呼叫；`'granted'` 後本 façade 沿用，`'denied'`／`'dismissed'`、拋錯、無效回答或缺少 callback 都 `SYSTEM_INPUT_DENIED` 並快取拒絕。子代理在更早一步就被拒。
- 生命週期：快照與視窗幾何狀態存在各 `Cua` 實例記憶體；新 `Cua` 一切重新開始。app 授權由 `getApp` 進行，後續沿用 handle；`launch()`／`activate()`／`show()` 不再提示。操作結果的 `dispatched` 只是派送證據，呼叫端要自己重新觀察。

## 快速使用（示意）

```ts
import {
  ConsentStore,
  createConsentPort,
  createCua,
} from '@ih-neo/computer-use'

// 以下 native / 核准卡 / 輸入閘門全部由 host 注入；本套件不含這些實作。
const store = new ConsentStore({ saved, onChange: (saved) => saveSavedDecisions(saved) })
const consent = createConsentPort(store, (selector, scope) => showApplicationApprovalCard(selector))

const cua = createCua({
  native: myNativeCuaPort,
  consent,
  session: { conversationId, rootConversationId, delegated },
  policy: { blockSystemInput: profile.uiCua.blockSystemInput, maxClickHoldMs: 5000 },
  beforeInput: async ({ method, useSystemInput }) => {
    // host 的 quiet-interval／desktop queue 實作；未提供 beforeInput 時一律拒絕。
    return await nativeInputGap(method, useSystemInput)
  },
  requestSystemInput: () => askOperatorToAllowSystemInput(), // 缺少或拒絕時 fail-closed
})

const app = await cua.getApp('notepad')          // 需要提供者與同意
const win = app.getWindow('w1')
await win.getAccessibilityTree()                  // 更新元素 ID 快照
await win.invoke('e1')                            // 元素動作
await win.getScreenshot()                         // 截圖像素座標的依據
await win.click({ x: 120, y: 80 })                // 截圖像素 → 視窗座標
await win.mouseMove({ x: 500, y: 500, relative: true }) // 0..999 相對座標（需 observation）
```

## 物件 API 摘要

| 層級 | 方法 |
|---|---|
| `cua` | `getCapabilities()`、`listApps()`、`findApps(query)`、`getApp(selector)`、`getState()` |
| `app` | `launch()`、`activate()`、`show()`、`getWindows()`、`getWindow(windowId)`、`getAccessibilityTree(options?)` |
| `window` | `getAccessibilityTree(options?)`、`getScreenshot()`、`invoke(elementId)`、`performAction(elementId, action, args?)`、`setValue(elementId, value)`、`selectText(elementId, text, mode?)`、`mouseMove(target, options?)`、`click(target, options?)`、`toggleMouse(button, direction, options?)`、`drag(from, to, options?)`、`scroll(target, delta)`、`typeText(text)`、`paste(text)`、`pressKey(key, modifiers?, options?)`、`sendKeyEvent(key, direction, options?)` |

- `target`：`{ elementId }` 或 `{ x, y }`（截圖像素，可加 `relative: true` 用 0..999）；相對座標需要 observation，絕對座標需要同尺寸的截圖。
- `options.useSystemInput` 只被 `mouseMove`、`toggleMouse`（down）、`click`、`drag`、`pressKey`、`sendKeyEvent` 接受；其他方法帶它會 `INVALID_ARGUMENT`。`typeText`、`paste`、`scroll` 沒有此選項，且永遠走系統輸入路徑：需要 provider `systemInput: true`、非 delegated、有效核准（缺少 callback 亦拒絕）且通過 gate（gate 收到 `useSystemInput: true`）。六個顯式方法省略或 `false` 維持背景 `false`。
- `click` 選項：`button`（left/right/middle）、`count`（1 或 2）、`modifiers`（可含 `win`）、`holdMs`（非負整數，≤ 上限）。
- `toggleMouse('up')` 不接受 `useSystemInput`，且同一視窗必須先有 `down`；重複 `down` 被拒。
- 修飾鍵：`pressKey`／`sendKeyEvent` 只接受 `ctrl`/`control`/`alt`/`shift`；`click`／`drag` 另接受 `win`。
- 新 AX 讀取（app 或 window）先作廢舊快照；app 層讀取需要 `appLevelAccessibility: true`。視窗 resize 會清除 observation，舊截圖得到 `WINDOW_CHANGED`。

## 強制檢查與錯誤碼

| 錯誤碼 | 何時 |
|---|---|
| `APP_APPROVAL_UNAVAILABLE` | 子代理需要同意但無法提示 |
| `APP_APPROVAL_DISMISSED` / `APP_ACCESS_DENIED` | 操作員關閉核准卡／拒絕，或已有儲存的拒絕 |
| `SYSTEM_INPUT_DISABLED` / `SYSTEM_INPUT_UNAVAILABLE` | profile 封鎖／提供者不支援系統輸入（套用於所有有效系統輸入，含永遠系統輸入的 `typeText`／`paste`／`scroll`） |
| `SYSTEM_INPUT_DENIED` | 子代理要求系統輸入，或操作員未允許、缺少/無效的核准 callback |
| `SESSION_LOCKED` | 提供者回報 `sessionLocked !== false`（鎖定或無法確認）時的任何桌面操作；`getCapabilities()` 仍回報原始值 |
| `UNSUPPORTED_METHOD` / `KEYBOARD_UNSUPPORTED` | 能力清單沒有該方法、app 層 AX 不可用，或鍵盤範圍為空 |
| `STALE_SNAPSHOT` | 沒有讀過 AX 樹，或元素 ID 不在最新讀取中 |
| `SCREENSHOT_REQUIRED` / `WINDOW_CHANGED` / `OBSERVATION_REQUIRED` | 未截圖／截圖後視窗尺寸變更／相對座標尚未 observation |
| `MAX_HOLD_EXCEEDED` / `INVALID_ARGUMENT` | 參數或 port 回傳值不合法 |
| `USER_ACTIVE`／`INPUT_GAP_TIMEOUT`／`DESKTOP_QUEUE_TIMEOUT` | host 的 `beforeInput` 拒絕碼；缺少、拋錯或未知的 gate 結果一律 `INPUT_GAP_TIMEOUT` |

## 與 DSH v0.3.0-rc.2 的對應

| DSH 設計 | 本套件 |
|---|---|
| `ctx.computerUse.register(name)` 單一提供者 | `createComputerUseRegistry()`：第二個註冊失敗並報出目前名稱；disposer 冪等且不能釋放後來的註冊 |
| `connectCua`／`installCua`、`CuaApp`／`CuaWindow` | `createCua(host)` 與 `CuaApp`／`CuaWindow`（方法名對齊） |
| `application-access`／`permission-store`：授權、屬性比對、連通群組、Ask again | `ConsentStore` + `createConsentPort`（含學習、群組、子代理規則） |
| `guidance`：四級干擾、六個顯式系統輸入方法、三個永遠系統輸入方法、子代理不得要求系統輸入 | `disruptionLevel()`、`SYSTEM_INPUT_METHODS`、`ALWAYS_SYSTEM_INPUT_METHODS`、`isSystemInputMethod()`、façade 的系統輸入檢查 |
| `cua-windows` 的 quiet interval：500 ms／2000 ms、`keyboard`／`all` | `normalizeInputGap()`、`decideInputGap()`、`CuaHost.beforeInput` |
| 截圖像素與 0..999 相對座標、resize 失效 | `resolveWindowPoint()`；`refreshSize()`／`getScreenshot()` 管理視窗狀態 |
| 元素 ID 屬於目前 observation、新讀取作廢舊快照 | `snapshots` Map + `requireElement()` + `readSnapshot()` |
| `holdMs`、`maxClickHoldMs` 預設 5000、`toggleMouse up` 跟隨按下路由 | `maxClickHoldMs`、`toggleMouse` 配對狀態 |

未移植、留給未來原生提供者與主機：`cua_run_code` REPL 與 PTC runtime 綁定、`cua-mcp` MCP 伺服器、`cua-windows`／`cua-macos` 原生 helper（C# UIA、Swift AX）、`app-cast` 預覽、`cua-animations`、`sessionPanelActivities`、權限與設定頁 UI、`listApps`／`findApps` 的原生實作、截圖目標正規化與附件儲存，以及 `cua/operation-submit`／`cua/operation-prepare` 事件（可在 host 的 `NativeCuaPort.dispatch` 外層包裝）。在這些完成並取得主機接線與真實平台驗收前，本候選版本不能宣稱具備完整電腦使用自動化。
