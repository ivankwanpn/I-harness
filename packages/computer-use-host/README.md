# @ih-neo/computer-use-host

**狀態：實驗性可注入主機邊界與受閘控 SessionTool 套件（fake-port tested only）。這個套件本身不含原生驅動、沒有 production 自動接線、UI、REPL 或 PTC，且預設 workspace／desktop 不會提供它的工具。倉庫另有獨立的實驗性唯讀 `@ih-neo/computer-use-windows` provider，但本套件和 `local-session` 都不會自動建立或注入它。**

本套件包在 [`@ih-neo/computer-use`](../computer-use/README.md) 的純政策核心外層，提供真正可被 Neo 主機注入的 host／session 邊界，以及五個需要 live admission 的 `SessionTool` 定義。它只透過注入的 `NativeCuaPort`、operator presenter、`ConsentStore` 與 input gate 動作；套件本身**不呼叫任何 OS／桌面 API**。所有驗收均使用 in-process fake port，不能當作已具備桌面自動化。

## 公開入口

```ts
import {
  createComputerUseHost,
  createComputerUseInputGate,
  createComputerUseToolPackage,
  ComputerUseHostError,
} from '@ih-neo/computer-use-host'
```

- `createComputerUseHost(options?)`：回傳 `ComputerUseHost`。所有相依皆由呼叫端注入；`options.native` 省略或不是完整可用 port 時，`providerAvailable` 為 `false`，建立、查詢狀態與 `getCapabilities()` 都不呼叫任何 native 方法；`openSession()` 以 `PROVIDER_UNAVAILABLE` 拒絕。
- `createComputerUseInputGate({ sample, now?, sleep?, policy? })`：回傳 host 相容的 quiet input gate `{ beforeInput }`（見下方）。它使用核心 `normalizeInputGap()`／`decideInputGap()`，但 sampler、clock、sleep 全由呼叫端注入；本套件不附任何 OS 輸入取樣器。
- `createComputerUseToolPackage({ host, scopeFor? })`：只有由 `createComputerUseHost` 建立、且同時具備 native provider 與 presenter 的 `requestApplicationAccess` 時才回傳工具套件；否則回傳 `undefined`。建立時不做 native 呼叫、不顯示核准提示、不註冊工具。
- `ComputerUseHostError`（別名 `CuaHostError`）：所有邊界錯誤的固定主機錯誤類別，含 `code` 與 `outcomeUnknown`；不攜帶原始例外、provider 訊息、`cause` 或秘密。
- `COMPUTER_USE_TOOLS`、`HOST_ERROR_MESSAGES`、`MAX_SESSION_TOKENS`（256）、公開 TypeScript 型別（含 `QuietInputGate`／`QuietInputGateOptions`）。

`@ih-neo/local-session` 目前只靜態重新匯出既有的 host 契約符號（`createComputerUseHost`、`createComputerUseToolPackage`、`ComputerUseHostError`、`CuaHostError`、`COMPUTER_USE_TOOLS`、`HOST_ERROR_MESSAGES`、`MAX_SESSION_TOKENS` 與 `sanitizeComputerUseHostError`）；本輪新增的 `createComputerUseInputGate` 直接由 `@ih-neo/computer-use-host` 公開入口匯出，尚未被 `local-session` 重新匯出（本輪不修改其他套件）。`local-session` 本身不會建立 host、登記工具、附加 provider 或把它接入既有 Desktop／CLI 會話。唯一的 production 呼叫點是 `ih-neo computer-use status [--json]`：它建立一個**沒有 provider／presenter 的探測 host**，呼叫 `createComputerUseToolPackage({host})` 確認回傳 `undefined`，輸出 `hostAvailable:true`、`providerAvailable:false`、`presenterAvailable:false`、`toolPackageOffered:false` 後 `await host.dispose()`；不建立 session、不註冊工具、不呼叫任何 native／OS API，也不改變任何會話工具清單。

## 注入選項

```ts
const host = createComputerUseHost({
  native: myNativePort, // getCapabilities/listApps/findApps/resolveApp/listWindows/... + 選用 dispose()
  presenter: {
    async requestApplicationAccess({ selector, scope }) {
      return { decision: 'allow', remember: false } // 或 deny／dismissed
    },
    async requestSystemInput({ scope }) {
      return 'denied' // 或 granted／dismissed
    },
  },
  consentStore: new ConsentStore({ saved, onChange: persistSaved }),
  inputGate: createComputerUseInputGate({
    sample: () => myNativeInputSampler.recentActivity(), // 無活動回 {}，讀不到回 null
  }),
  allowSystemInput: false, // 預設 false
  maxClickHoldMs: 5000, // 預設 5000
})
```

- `native?: NativeCuaPort & { dispose?(): void | Promise<void> }`：唯一的平台動作邊界。沒有預設實作、探索或 fallback。
- `presenter?`：operator 核准介面。`requestApplicationAccess` 缺少時 `presenterAvailable: false`，store 回報 `ask` 時 `authorize` 改回 `unavailable`（核心得到 `APP_APPROVAL_UNAVAILABLE`），不會呼叫 `selectApp`。`requestSystemInput` 為選填，但缺少、拋錯或回傳非 `'granted' | 'denied' | 'dismissed'` 一律視為拒絕。傳給 presenter 的 selector 與 scope 都是防禦性複本；每次系統輸入只問一次（以 session 為生命週期）。
- `consentStore?: ConsentStore`：未提供時建立新的 `ConsentStore`，可從 `host.consentStore` 取得。`remember: true` 的決定透過注入 store 的 `onChange` 保存；主機不自動寫檔。
- `inputGate?: { beforeInput({ method, useSystemInput }) }`：**必須提供才能真正派送動作**。缺少、拋錯或回傳非已知結果都拒絕為 `INPUT_GAP_TIMEOUT`；只有精確的 `'proceed'` 放行。`USER_ACTIVE`、`INPUT_GAP_TIMEOUT`、`DESKTOP_QUEUE_TIMEOUT` 原樣成為拒絕碼。所有動作（包含背景 click、typeText、scroll）都經過此閘門；`typeText`／`paste`／`scroll` 一律以 `useSystemInput: true` 送進閘門。核心 façade 對缺少 `beforeInput`、拋錯或未知結果也同樣 fail-closed 為 `INPUT_GAP_TIMEOUT`。可用 `createComputerUseInputGate()` 建立可重用的 host 相容 gate（見下）。
- `allowSystemInput?: boolean`：預設 `false`。不是精確的 `true` 時一律 `blockSystemInput: true`；`typeText`／`paste`／`scroll` 在核心 façade 已屬永遠系統輸入（沒有 `useSystemInput` 選項，gate 收到 `useSystemInput: true`），主機仍在派送前以 `SYSTEM_INPUT_DISABLED` 拒絕，不會詢問或派送。`click`／`pressKey` 的明確 `useSystemInput: true` 也先被核心拒絕。設為 `true` 後，系統輸入仍需 provider `systemInput: true`、非 delegated、operator 明確核准與 input gate 放行；核心對缺少／拋錯／無效的 `requestSystemInput` 也一律快取拒絕。

### Quiet input gate helper

`createComputerUseInputGate({ sample, now?, sleep?, policy? })` 回傳 `{ beforeInput }`，可直接作為 `createComputerUseHost({ inputGate })`：

- `sample()`：由呼叫端/未來的原生 provider 回報最近鍵盤或指標活動的時間戳（`{ keyboardAt?, pointerAt? }`，與 `now()` 同一時鐘）。`{}` 表示沒有活動；`null` 表示讀不到。拋錯、非 plain object、非有限數值時間戳都視為讀不到（`null`），不會當成「沒有活動」。
- `now?` 預設 `() => Date.now()`；`sleep?` 預設以 `setTimeout(ms)` 等待。`policy?` 與核心相同：`'off'` 或部分覆寫 `{ quietForMs?, maxWaitMs?, events? }`，預設 DSH 的鍵盤、安靜 500 ms、最長 2000 ms；無效 policy 在建立時拋 `TypeError`。
- 每次 `beforeInput` 以核心 `decideInputGap` 決策：安靜期滿（或樣本為空）回 `'proceed'`；活動持續到 deadline 回 `'USER_ACTIVE'`；樣本在 deadline 仍讀不到回 `'INPUT_GAP_TIMEOUT'`；`policy: 'off'` 立即 `'proceed'` 且不取樣。等待時間受 `maxWaitMs` 限制，睡眠後以新的 `now()` 重算並重新取樣。
- 失敗關閉：`sample` 拋錯/畸形、`now` 拋錯或非有限、`sleep` 拋錯、等待後時鐘沒有前進，或核心決策拋錯，一律回 `'INPUT_GAP_TIMEOUT'`，不拋出原始例外。`beforeInput(request, { signal? })` 可選第二參數（host 正常只傳一個參數）；signal 已中止或等待中/等待後中止都回 `'INPUT_GAP_TIMEOUT'`，不再取樣或派送。注入的 `sleep` 必須讓 `now()` 前進；停滯不前會 fail-closed 而不是無限重試。

## Host 與 Session

`ComputerUseHost` 提供 `providerAvailable`、`presenterAvailable`、`consentStore`、`consent`、`getCapabilities()`、`openSession(scope)`、`closeSession(id)`、`dispose()`。

- `getCapabilities()` 回傳 `{ available: true, ...normalizedCapabilities }`；沒有 provider 時回傳 `{ available: false, reason: 'PROVIDER_UNAVAILABLE' }`。provider 拋錯或回傳畸形能力時為 `CUA_PROVIDER_ERROR`。`sessionLocked` 採 fail-closed：只有原始值精確為 `false` 才視為未鎖定，`null`／缺值／其他值一律正規化為 `true`；核心 façade 也對任何非 `false` 的鎖定狀態拒絕桌面操作（`getCapabilities()` 除外）。
- `openSession({ sessionId, conversationId, rootConversationId?, delegated? })` 在沒有 provider、已 dispose、桌面鎖定（即時查詢 native `getCapabilities()`，不只快取）或 session id 重複時拒絕；成功才建立 session。
- `ComputerUseSession` 的直接方法皆為 async：`getCapabilities`、`listApps`、`findApps(query)`、`getApp(selector)`、`listWindows(appHandle)`、`getAccessibilityTree(input)`、`getScreenshot(input)`、`click(input)`、`typeText(input)`、`pressKey(input)`、`scroll(input)`、`close()`。除能力回報外，每個方法在執行前都重新查詢 native 能力並在鎖定時以 `SESSION_LOCKED` 拒絕；不呼叫其他 native 方法。
- `getApp(selector)` 回傳 `{ appHandle, appId, name }`。`appHandle` 與 `listWindows` 回傳的 `windowId` 都是**主機簽發、session 專屬的不透明 token**（前綴 `app_`／`win_`），不是 provider 的原始 handle／window id。原始 handle 只存在 session 私有 token map（上限 256，滿時淘汰最舊 window）。token 跨 session、跨 app 或關閉後使用都會被拒絕。
- 選填 `AbortSignal`（工具呼叫使用 `context.signal`）可取消**尚未開始**的 session 佇列工作，以及在等待跨 session desktop action turn 時**尚未取得該 turn** 的動作（`CUA_CANCELLED`，無派送、無 `outcomeUnknown`）。動作一旦取得 turn 或已進入原生 dispatch 就絕不拋棄；關閉與 dispose 都會等待 active 工作（包含正在等待 turn 的動作）。工具沒有 `timeoutMs`／deadline。

### 每個 session 的完整 FIFO 佇列與跨 session desktop action turn

同一個 session 的所有 facade 操作（包含 `getApp` 的 resolve／同意提示／selectApp、觀察、截圖與動作）都在單一 FIFO 佇列中完整執行，因此並行 observe／click 不會交錯快照或幾何狀態，首次系統輸入同意也只會問一次。不同 session 的讀取／觀察（`getCapabilities`、`listApps`、`findApps`、`getApp`、`listWindows`、AX、截圖）仍各自在自己的 session 佇列執行，不等待其他 session。

所有輸入動作（`click`、`typeText`、`pressKey`、`scroll`）在 session 佇列開始後，必須再取得 host-wide FIFO 的 desktop action turn；持有期間涵蓋完整動作（token 驗證、即時鎖定查詢、系統輸入同意提示、核心政策與 input gate、`native.dispatch`），直到原生 dispatch settle 或動作拒絕才釋放。因此不同 session 的輸入動作不會同時或交錯進入原生發送，核准提示與 gate 也不會重疊。跨 session 讀取不經過 desktop turn；等待 turn 的動作被 AbortSignal 中止時回 `CUA_CANCELLED`（尚未進入原生）。`close()`／`dispose()` 不會死鎖：它們等待 active 動作；若等待中的動作之後才取得 turn，preflight 會看到 session／host 已關閉而以 `CUA_SESSION_CLOSED`／`CUA_HOST_DISPOSED` 拒絕，不會呼叫 native。

### 錯誤分類

- 派送前（同意、能力、鎖定、系統輸入政策、參數、input gate、provider 讀取／解析失敗）：主機擁有固定訊息的穩定代碼，例如 `CUA_PROVIDER_ERROR`、核心拒絕碼（`APP_ACCESS_DENIED`、`APP_APPROVAL_UNAVAILABLE`、`APP_APPROVAL_DISMISSED`、`SYSTEM_INPUT_DISABLED`、`SYSTEM_INPUT_UNAVAILABLE`、`SYSTEM_INPUT_DENIED`、`UNSUPPORTED_METHOD`、`KEYBOARD_UNSUPPORTED`、`STALE_SNAPSHOT`、`SCREENSHOT_REQUIRED`、`WINDOW_CHANGED`、`OBSERVATION_REQUIRED`、`MAX_HOLD_EXCEEDED`、`INPUT_GAP_TIMEOUT`、`USER_ACTIVE`、`DESKTOP_QUEUE_TIMEOUT`）、`SESSION_LOCKED`、`INVALID_ARGUMENT`、`CUA_CANCELLED`、`CUA_SESSION_CLOSED`、`CUA_HOST_DISPOSED`、`CUA_INVALID_HANDLE` 等。全部 `outcomeUnknown: false`。
- **一旦原生 `dispatch` 被呼叫**，任何拋錯、畸形回傳（缺少布林 `dispatched` 或欄位型別錯誤）都成為 `TOOL_EXECUTION_OUTCOME_UNKNOWN`、`outcomeUnknown: true`。之後 session 佇列與 desktop turn 都會釋放並繼續處理下一個工作。
- 非派送的 provider 失敗（觀察、讀 AX、截圖、列應用等）為 `CUA_PROVIDER_ERROR`、`outcomeUnknown: false`。原始例外訊息、provider code、堆疊與 `cause` 不會外洩；回傳結果會正規化並移除未知欄位。

### Session 同意生命週期

- `authorize` 包裝共享 `ConsentStore`：store 說 `ask` 但沒有 application presenter 時回 `unavailable`；未知決定也 fail-closed。
- presenter 拋錯或回傳無效形狀（例如 allow／deny 缺少布林 `remember`、未知 decision、額外欄位）一律當成 `{ decision: 'deny', remember: false }`，不記錄、不 `selectApp`。只有合法 allow／deny 才經 store 記錄；`dismissed` 不記錄。
- session 結束時移除該 conversation 的 session grants；`delegated: true` 的 session 關閉時**不會**移除 root conversation 的授權。`remember: true` 的 saved 決定在關閉後仍保留在注入 store。

### 關閉與 dispose

- `session.close()`／`host.closeSession(id)`：立即拒絕新工作（`CUA_SESSION_CLOSED`），丟棄未開始的佇列工作（`CUA_CANCELLED`），等待 active 工作完成，清除 token，移除非 delegated 的 session grants。並行／重複呼叫 idempotent。
- `host.dispose()`：立即拒絕新 open／呼叫（`CUA_HOST_DISPOSED`），關閉並 drain 所有 session（等待 active，丟棄佇列），然後呼叫注入的 `native.dispose()` **恰好一次**。並行／重複呼叫回傳同一 promise；native dispose 拋錯時以固定的 `CUA_DISPOSE_FAILED` 拒絕，不再重試或洩漏原因。工具的 unmount 只關閉自己開啟的 session，**不會**呼叫 `host.dispose()` 或 native dispose。

## SessionTool 套件（五個工具）

`createComputerUseToolPackage` 回傳結構相容於 `@ih-neo/local-session` `ToolPackage` 的物件：
`{ id: 'computer-use', tools, async mount(scope) { return { execute(name, args, context) } } }`。
`mount` 惰性建立 `Map<sessionId, Promise<ComputerUseSession>>`：第一次有效執行才以 `host.openSession({ ...scope, sessionId: context.sessionId })` 開啟，同一 `sessionId` 重用，不同 `sessionId` 獨立。`scopeFor(context)` 可提供 delegated／root 範圍；預設為 `{ conversationId: context.sessionId }`。`scope.onDispose` 會等待並關閉此 mount 自己建立的所有 session；卸載後 `execute` 回傳 `CUA_PACKAGE_DISPOSED`，重新 mount 不繼承舊 session、token 或 session grants。

| 工具 | effect | confirmEachCall | requiresLiveAdmission | timeoutMs／requiredApprovalPolicy |
| --- | --- | --- | --- | --- |
| `cua_observe` | `read` | 未設定 | `true` | 無 |
| `cua_click` | `execute` | `true` | `true` | 無 |
| `cua_type_text` | `execute` | `true` | `true` | 無 |
| `cua_press_key` | `execute` | `true` | `true` | 無 |
| `cua_scroll` | `execute` | `true` | `true` | 無 |

`cua_observe` 的 `action` 只接受：`getCapabilities`、`listApps`、`findApps`、`getApp`、`listWindows`、`getAccessibilityTree`、`getScreenshot`。`getApp` 可能顯示 operator 的應用程式存取提示。截圖只回傳 host 附件參照 `{ attachment, width, height }`；**不內嵌像素、不回傳 `inline`**，原始 provider 截圖的多餘欄位（例如 pixels）會被丟棄。

參數以手動嚴格驗證為準（JSON Schema 僅描述用）：拒絕未知鍵、缺少必填、錯誤型別、非有限座標、`relative: true` 時非 0..999 整數、同時帶 `elementId` 與座標或額外鍵的 target、非法修飾鍵／按鈕／次數／holdMs 等。`cua_click` 參數：`appHandle`、`windowId`、`target`、選填 `button`／`count`／`modifiers`／`holdMs`／`useSystemInput`。`cua_type_text`：`appHandle`、`windowId`、`text`（不接受 `useSystemInput`，永遠依主機系統輸入政策處理）。`cua_press_key`：`appHandle`、`windowId`、`key`、選填 `modifiers`／`useSystemInput`。`cua_scroll`：`appHandle`、`windowId`、`target`、`delta:{x,y}`（永遠依系統輸入政策處理）。

工具處理器**永不拋出**：成功時 `content` 是結果的 JSON（截圖恰為 `{attachment,width,height}`）；一般失敗回傳 `{ errorCode, content: JSON.stringify({ status: 'error', errorCode, message }) }`；派送後結果不明回傳 `{ errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true, content: JSON.stringify({ status: 'outcome-unknown', errorCode, message }) }`。未知工具名、缺少有效 `sessionId`、`scopeFor` 拋錯／回無效範圍也都是安全 ToolOutput。

## 安全與已知限制（必讀）

1. **本套件沒有原生 OS 驅動或 production 接線。** `NativeCuaPort` 必須由呼叫端注入；本套件不含原生實作、程序傳輸、OS 輸入取樣、原生計時器或截圖實際擷取／附件儲存。`createComputerUseInputGate()` 只以注入的 sampler／clock／sleep 執行核心決策；host 的 desktop action turn 只是行程內 FIFO，不跨 process。倉庫雖有獨立的實驗性唯讀 `@ih-neo/computer-use-windows`（探索、AX 快照、PNG 截圖；無輸入），但沒有自動掛進本 host／工具套件，且本套件的 70 個測試仍全部只使用 fake `NativeCuaPort`。`inputGate` 只是注入回呼；沒有提供就拒絕，真正的 OS 安靜期取樣仍待未來原生 provider 注入 sampler。
2. **沒有 production 自動接線。** `local-session` 只靜態重新匯出；CLI 的 `computer-use status` 只建立無 provider 的探測 host、驗證工具套件被閘控為不提供並 dispose，不建立可工作的 host；Desktop／CLI 不掛載工具套件、不註冊這五個工具、沒有核准卡 UI／設定頁／REPL／PTC，也不自動建立或注入 native provider。`ih-neo computer-use status` 回報 `hostAvailable:true`、`providerAvailable:false`、`presenterAvailable:false`、`toolPackageOffered:false`、`nativeProvider:false`、`toolsEnabled:false`、`automationAvailable:false`。實際 workspace／desktop 的工具清單不包含 `cua_observe` 等工具。
3. **不提供更高風險操作。** 第一輪只提供上述 observe 與 click／type／press／scroll；沒有 launch、activate、show、paste、drag、toggleMouse、raw keydown／keyup、invoke、setValue、REPL 或 PTC。
4. **原生 provider 能力被視為靜態，但鎖定狀態每次操作重新查詢。** 核心 façade 在單一 session 內快取第一次能力；主機在每個操作前另查 fresh `getCapabilities()` 來拒絕鎖定（核心對任何非 `false` 的鎖定狀態同樣拒絕）。若 provider 在 session 中途改變其他能力，主機／核心可能看到不同快照；原生 provider 應保持能力靜態（除 `sessionLocked`）。
5. **abort 只取消尚未開始的佇列工作或尚未取得 desktop turn 的等待；不取消已開始／已取得 turn 的動作。** 已開始（尤其已進入 native dispatch）的工作不受 signal 影響，且沒有 deadline；若 provider 永不回應，關閉／dispose 會一直等待（fail-safe，不虛報結果）。native `dispose()` 失敗後 host 保持 disposed，重複呼叫回傳同一個已拒絕 promise。
6. **consent store 與 presenter 由嵌入端提供可信實作。** 套件防止原始例外與無效回答外洩或誤記，但不提供 UI、持久化、語言或政策設定；`ConsentStore` 的已確認跨平台比對取捨沿用核心。delegated session 只依賴共享 store 裡的 root session grant／saved 決定，不能自行提示。
7. **沒有工具自動註冊。** 嵌入端必須自行把回傳套件交給支援的掛載器；本輪沒有修改任何 production 清單。

## 建置與測試

```sh
pnpm --filter @ih-neo/computer-use-host build
pnpm --filter @ih-neo/computer-use-host test
```

套件原始碼依賴 `@ih-neo/computer-use` 的公開入口；Node ≥ 24。`dist` 是 ESM + `.d.ts`，publication 欄位指向 `dist/index.js`。

測試共 **70 個／5 個檔案**，全部只使用 in-process fake `NativeCuaPort` 與注入的 fake sampler／clock／sleep，沒有 OS 呼叫：

- `test/host.test.mjs`：可用性／零 native 呼叫、能力鎖定 fail-closed、動態鎖定、系統輸入預設封鎖與 opt-in、typeText／scroll 系統分類、同意 fail-closed／複本／saved 持久化／session grants 清理／delegated root grant、完整 FIFO（同意與 observe/click/observe 幾何）、取消、outcome-unknown 與佇列恢復、非派送失敗、token 隔離與上限、跨 session desktop action turn（不重疊 native、其他 session 讀取可並行、等待中可取消、已進入 dispatch 不拋棄、close／dispose 無死鎖且不再派送）、close／dispose 生命週期與 dispose 失敗。
- `test/input-gate.test.mjs`：`createComputerUseInputGate` 選項與 policy 驗證、無活動立即放行、`off` 不取樣、安靜期滿放行、持續輸入 `USER_ACTIVE`、不可讀樣本到 deadline `INPUT_GAP_TIMEOUT`、keyboard/all 與部分覆寫、畸形樣本／時鐘／睡眠／abort fail-closed、預設 timer（fake timers）、與 host 組合後才 native dispatch 及 `USER_ACTIVE` 不派送。
- `test/tools.test.mjs`：工具套件 gate 與中繼資料、七個 observe action、execute 工具、嚴格驗證表、ToolOutput 映射、跨 session token 拒絕、`scopeFor` delegated。
- `test/mount.test.mjs`：惰性 mount／重用、session 獨立、remount 不繼承、unmount 等待 active 且不 dispose host、host.dispose drain／一次 dispose、scope 介面。
- `test/entrypoints.test.mjs`：strict build、公開宣告、dist 匯入限制與 fresh Node 執行。
