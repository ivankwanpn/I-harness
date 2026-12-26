# @ih-neo/computer-use-host

## 看控制項和核對操作結果

在取得應用與視窗授權後，`cua_observe` 的 `getAccessibilityTree` 可選擇下列參數。省略它們時保留完整樹格式。這些參數由工具層處理，不會調高權限、開啟新應用或自動截圖。

- `query` 依控制項名稱或角色做不分大小寫的子字串搜尋。最多 160 字元。最多回傳 40 個相符項目及總數。包括繁體中文、全形英數字及重複名稱。同名項目各有獨立的最新定位碼。
- `state` 可與 `query` 合用，核對 `checked`、`unchecked`、`mixed`、`selected`、`unselected`、`expanded`、`collapsed` 或 `partially-expanded`。只有應用明確回報的狀態才會出現在 `states`。沒有回報的狀態不算命中。狀態變更也會出現在差異結果。
- 例如 `observeAfter: { query: "背景執行", state: "checked", waitForMs: 1200 }` 只會在動作派送後重讀同一視窗。命中表示有相符的控制項。遇到同名項目要再確認目標，不能僅據此聲稱原控制項已改變。
- `showDiff: true` 與上一次讀取的結構比較。一次只保留同一個會話最近一筆快照的結構位置及雜湊，不保存原控制項文字。應用、視窗或讀取深度和數量限制變更、上一筆不完整、超出 2,048 個節點或讀取失敗都會重建基準。第一筆和大範圍變動回傳 `mode: "full"`，其餘回傳 `mode: "diff"`。結構路徑只用於比對。每次讀取後只可使用新結果裡的 ID。若需要未變動的控制項，重新用 `query` 查找。
- 搭配其中一個參數可加 `waitForMs`，範圍為 0 到 3,000 毫秒。等待指定名稱出現或控制項改變時最多讀取七次，每次仍經過同一套授權、鎖屏、範圍及取消檢查。這個預算控制開始下一次採樣的時間，原生讀取本身另有逾時。取消、更新的視窗觀察或新的輸入操作可停止等候。

在已啟用控制且獲得逐次核准時，具體指定視窗的 `click`、`drag`、`mouseMove`、`scroll`、`typeText`、`pressKey` 可附加 `observeAfter: { query: "已儲存", waitForMs: 1200 }`。此查詢只讀回同一個已授權視窗的控制項。派送結果與觀察結果分開記錄。文字出現不代表操作一定成功。查無相符控制項、視窗關閉或稍後讀取失敗都不會重送輸入，應先重新核對目前狀態。


**狀態：實驗性可注入主機邊界與受閘控 SessionTool 套件（fake-port tested only）。這個套件本身不含原生驅動、沒有 production 自動接線、UI、REPL 或 PTC，且預設 workspace／desktop 不會提供它的工具。倉庫另有獨立的實驗性唯讀 `@ih-neo/computer-use-windows` provider，但本套件和 `local-session` 都不會自動建立或注入它。**

本套件包在 [`@ih-neo/computer-use`](../computer-use/README.md) 的純政策核心外層，提供真正可被 Neo 主機注入的 host／session 邊界，以及五個需要 live admission 的 `SessionTool` 定義。它只透過注入的 `NativeCuaPort`、operator presenter、`ConsentStore` 與 input gate 動作；套件本身**不呼叫任何 OS／桌面 API**。所有驗收均使用 in-process fake port，不能當作已具備桌面自動化。

> Round 4 另加入**受控輸入**擴充：`ComputerUseSession` 新增 `mouseMove`、`drag`、`invoke`、`performAction`、`setValue`、`selectText`、`activate`、`show`，以及兩個工具的 `createControlledComputerUseToolPackage`（`cua_observe` `effect:'read'` 與 `cua_control` `effect:'execute'`、`confirmEachCall:true`）。所有新動作仍要求 host 明確 `allowSystemInput: true`、provider 能力、非 delegated、operator 系統輸入核准與 input gate；預設 `allowSystemInput: false` 的主機、既有五工具套件與唯讀 runtime 行為不變。詳見下方「受控輸入擴充」。

## 公開入口

```ts
import {
  createComputerUseHost,
  createComputerUseInputGate,
  createComputerUseToolPackage,
  createControlledComputerUseToolPackage,
  CONTROL_ACTIONS,
  COMPUTER_USE_CONTROL_TOOLS,
  ComputerUseHostError,
} from '@ih-neo/computer-use-host'
```

- `createComputerUseHost(options?)`：回傳 `ComputerUseHost`。所有相依皆由呼叫端注入；`options.native` 省略或不是完整可用 port 時，`providerAvailable` 為 `false`，建立、查詢狀態與 `getCapabilities()` 都不呼叫任何 native 方法；`openSession()` 以 `PROVIDER_UNAVAILABLE` 拒絕。
- `createComputerUseInputGate({ sample, now?, sleep?, policy? })`：回傳 host 相容的 quiet input gate `{ beforeInput }`（見下方）。它使用核心 `normalizeInputGap()`／`decideInputGap()`，但 sampler、clock、sleep 全由呼叫端注入；本套件不附任何 OS 輸入取樣器。
- `createComputerUseToolPackage({ host, scopeFor? })`：只有由 `createComputerUseHost` 建立、且同時具備 native provider 與 presenter 的 `requestApplicationAccess` 時才回傳工具套件；否則回傳 `undefined`。建立時不做 native 呼叫、不顯示核准提示、不註冊工具。
- `ComputerUseHostError`（別名 `CuaHostError`）：所有邊界錯誤的固定主機錯誤類別，含 `code` 與 `outcomeUnknown`；不攜帶原始例外、provider 訊息、`cause` 或秘密。
- `COMPUTER_USE_TOOLS`、`HOST_ERROR_MESSAGES`、`MAX_SESSION_TOKENS`（256）、公開 TypeScript 型別（含 `QuietInputGate`／`QuietInputGateOptions`）。
- `createControlledComputerUseToolPackage({ host, scopeFor? })`：受控兩工具套件（`id: 'computer-use-control'`）；`CONTROL_ACTIONS`、`COMPUTER_USE_CONTROL_TOOLS` 與 `ControlCommand` 等型別。host 新增 `revokeSystemInput()` 可清除所有開啟 session 記憶體中的系統輸入核准快取，下一次系統動作重新詢問；受控 runtime 的 `revoke()` 會呼叫它。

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

所有輸入動作（`click`、`typeText`、`pressKey`、`scroll`）在 session 佇列開始後，必須再取得 host-wide FIFO 的 desktop action turn；持有期間涵蓋完整動作（token 驗證、即時鎖定查詢、系統輸入同意提示、核心政策與 input gate、`native.dispatch`），直到原生 dispatch settle 或動作拒絕才釋放。因此不同 session 的輸入動作不會同時或交錯進入原生發送，核准提示與 gate 也不會重疊。跨 session 讀取不經過 desktop turn；等待 turn 的動作被 AbortSignal 中止時回 `CUA_CANCELLED`（尚未進入原生）。`close()`／`dispose()` 不會死鎖：它們等待 active 動作；若等待中的動作之後才取得 turn，preflight 會看到 session／host 已關閉而以 `CUA_SESSION_CLOSED`／`CUA_HOST_DISPOSED` 拒絕，不會呼叫 native。若 active 動作正在等待系統輸入核准或 quiet gate，`close()`／`dispose()`／`revokeSystemInput()` 也是硬停止：核准或 gate 解決後、進入任何原生變更方法前會重新檢查 host/session 狀態與系統核准快取，分別以 `CUA_HOST_DISPOSED`／`CUA_SESSION_CLOSED`／`SYSTEM_INPUT_DENIED` 拒絕，零 native 派送，close／dispose 隨後正常完成。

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
- `host.dispose()`：立即拒絕新 open／呼叫（`CUA_HOST_DISPOSED`），關閉並 drain 所有 session（等待 active，丟棄佇列），然後呼叫注入的 `native.dispose()` **恰好一次**。並行／重複呼叫回傳同一 promise；native dispose 拋錯時不再重試或洩漏原因。唯一保留的 exact provider code 是 `INPUT_RELEASE_FAILED`（native 回報關閉時無法確認釋放按住的輸入）：host 以自己的固定訊息 `HOST_ERROR_MESSAGES.INPUT_RELEASE_FAILED` 拒絕，明載無法確認原生輸入已釋放、按鍵或滑鼠按鈕可能仍按住，不複製原始訊息或 `cause`，`outcomeUnknown:false`。其他任何 dispose 錯誤（包含近似但不同的 code、拋錯字串或惡意 getter）仍一律為固定訊息 `CUA_DISPOSE_FAILED`。工具的 unmount 只關閉自己開啟的 session，**不會**呼叫 `host.dispose()` 或 native dispose。

## SessionTool 套件（五個工具）

`createComputerUseToolPackage` 回傳結構相容於 `@ih-neo/local-session` `ToolPackage` 的物件：
`{ id: 'computer-use', tools, async mount(scope) { return { execute(name, args, context) } } }`。
`mount` 在第一次有效執行時才開啟 session。不同 `sessionId` 各自獨立。`scopeFor(context)` 可提供 delegated／root 範圍，預設為 `{ conversationId: context.sessionId }`。`scope.onDispose` 會等待並關閉這次掛載建立的所有 session。卸載後 `execute` 回傳 `CUA_PACKAGE_DISPOSED`。重新掛載會取得新的控制代碼和觀察資料，預設會再次詢問會話同意。

桌面主機可透過 `scope.consentLifetime(context)` 傳入專用的 `AbortSignal`。同一工作區視窗持續選取同一會話，且建立時的摘要、核准模式和讀取或控制模式都相符時，直接提交的使用者回合才可在閒置後沿用明確同意。應用程式必須重新解析並完整比對身分，已保存的拒絕仍優先。系統輸入另行核准，逐次操作核准與輸入閘門照常檢查。這些會話同意只留在記憶體。切換、取消、撤銷或關閉時，主機須中止該 signal。自訂 `scopeFor` 或委派工作不沿用這項同意。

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

## 受控輸入擴充（Round 4）

### Session API 與核准順序

新增的 session 方法全部沿用 session FIFO，並另外取得 host-wide FIFO desktop turn：

- 指標／鍵盤：`mouseMove({ appHandle, windowId, target, useSystemInput? })`、`drag({ appHandle, windowId, from, to, button?, modifiers?, useSystemInput? })`；既有 `click`／`pressKey` 的 `useSystemInput: true` 與 `typeText`／`scroll` 仍由核心 façade 與 host 雙重把關。
- UI Automation：`invoke(elementId)`、`performAction(elementId, action, actionArguments?)`、`setValue(elementId, value)`、`selectText(elementId, text, mode?)`。`elementId` 是 AX 快照的不透明識別碼；host 在每次成功的 `getAccessibilityTree` 後把該 app 最新快照的元素綁定到讀取時的 window token（新快照取代該 app 舊綁定；同一 `elementId` 同時屬於多個 app 時視為不可路由）。呼叫時先確認唯一歸屬與 token，再交給核心 window 方法驗證最新快照，因此舊元素／未觀察元素／失敗重讀後元素回 `STALE_SNAPSHOT`，被淘汰的 token 回 `CUA_INVALID_HANDLE`。
- 視窗生命週期：`activate(appHandle, windowId?)`、`show(appHandle, windowId?)`；`appHandle` 必須是本 session 的 app token，`windowId` 省略時為 app 層級，有提供時必須屬於同一 app。

UIA 與生命週期方法**只在 host `allowSystemInput === true` 時**可能成功；否則在任何提示、gate、native 呼叫前以 `SYSTEM_INPUT_DISABLED` 拒絕。啟用後每次動作依序檢查：fresh capabilities 的 `methods` 包含該方法（`UNSUPPORTED_METHOD`）、`systemInput: true`（`SYSTEM_INPUT_UNAVAILABLE`）、非 delegated（`SYSTEM_INPUT_DENIED`）、session 的 `requestSystemInput === 'granted'`（否則 `SYSTEM_INPUT_DENIED`；denied／dismissed／拋錯／畸形回答快取為拒絕）、input gate 放行（`USER_ACTIVE`／`INPUT_GAP_TIMEOUT`／`DESKTOP_QUEUE_TIMEOUT`），最後才進入 native。讀取方法（listApps、AX、截圖等）完全不要求系統輸入同意，也不觸發 gate。

`host.revokeSystemInput()` 清除所有開啟 session 的核准快取；之後的任何系統動作（含既有 click／pressKey 的 `useSystemInput:true`）會重新詢問，而不是沿用核心 façade 內部的 granted 快取（host 在呼叫核心前先做自己的 session 核准檢查）。

### 結果不明與 sanitization

- `invoke`／`performAction`／`setValue`／`selectText` 經核心 `window.dispatch` 進入原生 `dispatch`；`activate`／`show` 直接進入原生 `activate`／`show`。一旦進入原生變更方法，任何拋錯或畸形回傳都成為 `TOOL_EXECUTION_OUTCOME_UNKNOWN`（`outcomeUnknown: true`）且只含固定主機訊息，不洩漏 provider 文字或 `cause`。
- 這個分類是保守的：Windows provider 在真正送出前才發現的 unsupported action／pattern／參數錯誤也會落在 `TOOL_EXECUTION_OUTCOME_UNKNOWN`，因為 host 無法證明原生層沒有部分副作用；要得到派送前的 `INVALID_ARGUMENT`／`UNSUPPORTED_METHOD`，必須由 host 驗證或 capabilities 提前拒絕。

### 受控工具套件

`createControlledComputerUseToolPackage({ host, scopeFor? })` 回傳 `id: 'computer-use-control'`，`tools` 恰好兩個（`COMPUTER_USE_CONTROL_TOOLS`）：

| 工具 | effect | confirmEachCall | requiresLiveAdmission | timeoutMs／requiredApprovalPolicy |
| --- | --- | --- | --- | --- |
| `cua_observe` | `read` | 未設定 | `true` | 無 |
| `cua_control` | `execute` | `true` | `true` | 無 |

`cua_control` 每次只執行一個 action，封閉集合 `CONTROL_ACTIONS`：`activate`、`show`、`click`、`drag`、`mouseMove`、`scroll`、`typeText`、`pressKey`、`invoke`、`performAction`、`setValue`、`selectText`。不提供 `launch`、`toggleMouse`、`sendKeyEvent`、`paste`。參數是扁平物件，**不接受 `useSystemInput` 鍵（true 或 false 都拒絕）**；`click`／`drag`／`mouseMove`／`pressKey` 由驗證器內部固定建構 `useSystemInput: true`。**指標動作的 target／from／to 只接受視窗本地座標物件 `{x,y}`（可加 `relative:true` 的 0..999 整數）；不接受 `{elementId}`，也不接受同時帶 `elementId` 與座標**：Windows 原生系統輸入不支援元素目標，`cua_control` 會在開 session／提示／native 前以 `INVALID_ARGUMENT` 拒絕。只有 UIA 動作 `invoke`／`performAction`／`setValue`／`selectText` 使用 `elementId`。`performAction` 的 UIA 動作字串放在 `actionName`（因為最外層 `action` 是控制動作），可帶選填 `actionArguments` JSON 物件；`selectText` 的 `mode` 只能是 `select`／`before`／`after`。驗證會拒絕未知鍵、缺少必填、錯誤型別、非有限座標、超出 `0..65535` 的絕對座標、relative 非 0..999 整數、`holdMs` 超過 5000、wheel delta 超出 ±12000 或為零、過長文字／key／elementId／actionName 等。

成功時 `cua_control` 的 ToolOutput `content` 為 `{"status":"dispatched","action":"<action>","result":{...}}`；派送前拒絕沿用 `{status:"error",errorCode,message}` 且不帶 `outcomeUnknown`；派送後結果不明為 `{status:"outcome-unknown",errorCode:"TOOL_EXECUTION_OUTCOME_UNKNOWN",message}` 並帶 `outcomeUnknown: true`。處理器永不拋出。`cua_observe` 的 schema／七個唯讀 action 不變。

## 建置與測試

```sh
pnpm --filter @ih-neo/computer-use-host build
pnpm --filter @ih-neo/computer-use-host test
```

套件原始碼依賴 `@ih-neo/computer-use` 的公開入口；Node ≥ 24。`dist` 是 ESM + `.d.ts`，publication 欄位指向 `dist/index.js`。

測試共 **90 個／6 個檔案**，全部只使用 in-process fake `NativeCuaPort` 與注入的 fake sampler／clock／sleep，沒有 OS 呼叫：

- `test/host.test.mjs`：可用性／零 native 呼叫、能力鎖定 fail-closed、動態鎖定、系統輸入預設封鎖與 opt-in、typeText／scroll 系統分類、同意 fail-closed／複本／saved 持久化／session grants 清理／delegated root grant、完整 FIFO（同意與 observe/click/observe 幾何）、取消、outcome-unknown 與佇列恢復、非派送失敗、token 隔離與上限、跨 session desktop action turn（不重疊 native、其他 session 讀取可並行、等待中可取消、已進入 dispatch 不拋棄、close／dispose 無死鎖且不再派送）、close／dispose 生命週期與 dispose 失敗。
- `test/input-gate.test.mjs`：`createComputerUseInputGate` 選項與 policy 驗證、無活動立即放行、`off` 不取樣、安靜期滿放行、持續輸入 `USER_ACTIVE`、不可讀樣本到 deadline `INPUT_GAP_TIMEOUT`、keyboard/all 與部分覆寫、畸形樣本／時鐘／睡眠／abort fail-closed、預設 timer（fake timers）、與 host 組合後才 native dispatch 及 `USER_ACTIVE` 不派送。
- `test/tools.test.mjs`：工具套件 gate 與中繼資料、七個 observe action、execute 工具、嚴格驗證表、ToolOutput 映射、跨 session token 拒絕、`scopeFor` delegated。
- `test/mount.test.mjs`：惰性 mount／重用、session 獨立、remount 不繼承、unmount 等待 active 且不 dispose host、host.dispose drain／一次 dispose、scope 介面。
- `test/entrypoints.test.mjs`：strict build、公開宣告、dist 匯入限制與 fresh Node 執行。
- `test/control-host.test.mjs`：受控 session 方法的預設封鎖、逐動作路由與強制系統輸入、系統核准 sticky 失敗、能力／delegated 檢查、元素歸屬與快照失效／token 驗證、gate 拒絕、進入 native 後的 `TOOL_EXECUTION_OUTCOME_UNKNOWN`、`revokeSystemInput()`、session／跨 session 序列化，`createControlledComputerUseToolPackage` 的兩工具形狀、未知工具／顯式 `useSystemInput`／指標元素目標拒絕、成功信封與錯誤 sanitization；另含 dispose exact `INPUT_RELEASE_FAILED` 保留與近似／惡意錯誤維持 `CUA_DISPOSE_FAILED`，以及延遲系統 presenter／gate 時 close、dispose、revoke 的硬停止零派送測試。
