# 模型面向目標 v3 工具（隔離模組）

本切片是 DSH 0.3.0-rc.3 的三個模型目標工具（`get_goal`、`create_goal`、`update_goal`）在 Neo 的受治理版本，位於獨立的 [goal-v3-tools.mjs](../packages/local-session/src/goal-v3-tools.mjs)，直接操作已提交的 [`sessionGoalV3`](../packages/local-session/src/session-goal-v3.mjs) 持久化 store。**工具尚未接入 production**：沒有掛入 `sessionToolCatalog`、`goal-runner`／`goal-run-store`、Desktop 主機或任何既有會話，匯入模組不會註冊工具、啟用自動續做或改變舊有 v1/v2 目標。生產儲存接線已先行存在：`localWorkspace` 的 host-only `ws.goalV3(sessionId, birth)`／`ws.location(id).goalV3Port(log)` 在 `goals-v3/<workspaceKey>/<directoryId>/<birth>/` 建立真正的 schema-4 會話 store（舊 schema 2/3 只有空唯讀 port），`goals-v3` 也已列入原生會話搬移 allowlist；兩者都不會自動掛載本模組的工具。主機日後掛載時仍必須顯式傳入 `activation` port。

參考基準：[DSH 0.3.0-rc.3 `tool-goal`](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/goal/tool-goal/src/index.ts)、[DSH 工具目錄](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/tool-catalog.md#deepseek-aidsh-tool-goal)、[DSH goal 服務](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/goal/goal/src/index.ts)。工具描述、JSON Schema、成功結果與忽略欄位規則沿用該版本；授權、耐久狀態、命令 ID 與 activation 則適配 Neo。

## 公開工廠

```js
import { goalV3Tools, sessionGoalV3 } from '@ih-neo/local-session'

const tools = goalV3Tools({
  sessionId, // 此 store 擁有的耐久會話 ID
  store, // sessionGoalV3(...) 或等價的 { state(), command(commandId, build) }
  originFor, // (inputId) => 執行當下已提交的 TurnOrigin | undefined（同步）
  activation, // 可省略；見下方最小 port
  blockedAfterConsecutiveRounds: 3, // 可省略；正安全整數，預設 3
})
```

- 回傳凍結陣列，依序為 `get_goal`、`create_goal`、`update_goal` 三個 ordinary、非 deferred、`requiresLiveAdmission: true` 的工具。`get_goal.effect` 為 `read`，其餘為 `write`。
- `originFor` 必須在工具執行當下查詢目前活躍輸入的已提交來源（例如 `session.input(ctx.inputId)?.origin`），不可由模型參數、提示文字或快取推導。核心的 TurnOrigin 持久化與 live 讀取由 `packages/local-session/test/turn-origin.test.mjs` 驗證。
- `store` 只要求 `state()` 與 `command(commandId, build)`；真正的 `sessionGoalV3` adapter 另提供 `read()`、`lookup()`、`apply()`、`finalizeRoundLimit()`，本模組不呼叫它們。所有讀取改動都在 `store.command` 的序列化區段內重新載入並核對。
- 參數/選項無效（缺 store、缺 `originFor`、port 形狀不對、`blockedAfterConsecutiveRounds` 非正安全整數）在建立工廠時拋出 `TypeError`。

## 模型契約

### `get_goal()`

無參數（`{}`）；任何欄位都會回 `GOAL_TOOL_INVALID_GET`。不查 `originFor`、不建立命令、不呼叫 port 的 arm/disarm。

- 沒有目標：`{goal:null}`（沒有 `activation` 欄位）。
- 有目標：緊湊 JSON `{"goal":{...},"activation":"armed"|"disarmed"}`，其中 `goal` 只有
  `id`、`revision`、`objective`、`phase`（v3 `status`：`active|paused|blocked|complete`）、`roundsStarted`、`maxGoalRounds`，以及僅在 blocked 時出現的 `blockedReason:{code,message}`。
- 不暴露 `budgetTokens`、`usedTokens`、`remainingTokens`、`budget`、`completion`、`roundsClosed`、`openRound`、`status`、`ref` 等內部或使用者專屬欄位。Token 預算是使用者專屬擴充；模型只從上述 `phase`／`activation` 與 `resume` 的明確錯誤理解執行資格。

### `create_goal(objective, max_goal_rounds?)`

- 只允許已提交來源為 `{kind:'human'}` 的 live 工具回合；缺失、`host`、`goal`、未知來源一律 `GOAL_TOOL_AUTHORITY_REQUIRED`，不追加。
- `objective` 必填、字串、去除首尾空白後非空。`max_goal_rounds` 選填；提供時必須為正安全整數，省略時明確採用領域常數 `DEFAULT_MAX_GOAL_ROUNDS`（256）。不可設定 token 預算。
- 物件已有未完成目標時回 `GOAL_TOOL_GOAL_EXISTS`；已完成目標可以其 exact ref 作為 `expected` 被替換，新目標 ID 為新命令 ID。
- 寫入前必須有可用協調器：無 port 或 `canArm()` 非真時回 `GOAL_ACTIVATION_UNAVAILABLE`，連日誌標頭都不建立，不留下任何目標。耐久寫入成功後以新目標 id／revision 呼叫 `arm(request)`；`arm` 回傳 `true` 才回報 `activation:'armed'`，否則保留耐久狀態但回報 `disarmed` 與 `GOAL_TOOL_ACTIVATION_FAILED`。

### `update_goal(goal_id, revision, action, objective?, max_goal_rounds?, blocked_reason?)`

- `goal_id`：非空且無首尾空白的精確字串；`revision`：正安全整數；`action`：`edit|pause|resume|complete|blocked`。不符者 `GOAL_TOOL_INVALID_UPDATE`，不改狀態。
- 未宣告欄位（包括 `actor`、`commandId`、`command_id`、`expected`、`evidence`、`budgetTokens`、`budget_tokens`）一律拒絕，不能影響 actor、命令 ID、證據或預算。
- 忽略欄位規則與 DSH 相同，但先核對所有已宣告欄位的型別：
  - `objective`、`max_goal_rounds` 只在 `edit` 生效；其他 action 會忽略它們（型別仍須分別為 string／finite number）。
  - `blocked_reason` 只在 `blocked` 必填且去除空白後非空；其他 action 忽略（型別仍須為 string；`''` 可被忽略）。
  - `edit` 的 `objective:''` 與 `max_goal_rounds:0` 視為 strict-schema filler（未提供）；兩者皆無有效替換時 `GOAL_TOOL_INVALID_UPDATE`。`objective` 只在空白時無效；`max_goal_rounds` 有提供且非 0 時必須為正安全整數，因此負數、小數、非安全整數會被拒絕。`edit` 不可改 token 預算。
  - `blocked` 以 `reason:{code:'model-reported', message:trimmed}` 寫入；不允許模型選其他 code 或 `round-limit`。`blocked_reason` 缺失、空字串或全空白為 `GOAL_TOOL_INVALID_UPDATE`。
  - `complete` 沒有模型證據欄位；領域命令不帶 `evidence`，完成紀錄保存空的 `evidence: []` 與 `actor:'model'`。主機日後可在自己的流程附加證據／原因，本模組不擴充 DSH 參數。

### 結果

成功與「耐久已寫入但 arm 失敗」的 content 都是同一個緊湊 canonical JSON：`{goal:null}` 或 `{goal:{id,revision,objective,phase,roundsStarted,maxGoalRounds,blockedReason?},activation}`。`activation:'armed'` 只在（a）port 回報 armed、目標仍 `active`，且非建立／恢復動作，或（b）`create`／`resume` 的 `arm(request)` 回傳 `true` 時出現。`paused`、`blocked`、`complete`、沒有 port、port 觀察失敗或非 `active` 目標一律 `disarmed`。`edit`／`pause`／`complete`／`blocked` 不呼叫 port 的 arm／disarm；port 沒有 disarm 方法，協調器自行觀察耐久生命週期。所有拒絕都是 `{errorCode, content}`（`content` 為可行動訊息），不追加日誌、不覆寫狀態。

## 執行時授權與 actor 映射

| 操作 | 允許來源 | 領域 actor | 備註 |
| --- | --- | --- | --- |
| `get_goal` | 任何 live 工具回合（含缺失來源） | 無命令 | 唯讀、無副作用、不查 `originFor` |
| `create_goal` | 僅 `{kind:'human'}` | `user` | 缺失／`host`／`goal`／未知來源拒絕 |
| `edit` 動作 | 僅 `{kind:'human'}` | `user` | 含 `objective`／`maxGoalRounds` 替換 |
| `pause` | 僅 `{kind:'human'}` | `user` | 不需中止自己的回合 |
| `resume` | 僅 `{kind:'human'}` | `user` | 拒絕耐久 paused；可重新 arm active 或恢復 blocked，受輪數／預算限制 |
| `complete` | `human`，或 exact 目前 admitted goal round | `model` | 兩種來源都記為模型工具終止報告；直接人類可立即完成 |
| `blocked` | `human`，或 exact 目前 admitted goal round | `model` | 直接人類可立即回報；goal 來源需達輪數門檻 |

Goal 來源只授權 `complete`／`blocked` 這兩個終止報告，且必須在執行當下（序列化 builder 內）符合目前 v3 狀態：`status === 'active'`、`openRound !== null`、`openRound === roundsStarted`、`origin.goalId === goal.ref.id`、`origin.revision === goal.ref.revision`、`origin.round === goal.openRound`。舊回合、已關閉回合、錯誤 revision／round／goal id、非 active 目標全部以 `GOAL_TOOL_AUTHORITY_REQUIRED` 拒絕。指令參數中的 `goal_id`／`revision` 仍需與目前 ref 完全一致，否則 `GOAL_TOOL_STALE_REVISION`。

Actor 選擇：Neo v3 的 `create`／`edit`／`pause`／`resume` 結構上只接受 `user`（`pause` 另接受 `host`，但本工具不產生 host 命令），因此直接人類授權時記錄 host 證實的 `'user'`。`complete`／`blocked` 透過本模型工具發出時一律記錄 `'model'`（goal 來源時是模型自主終止報告；直接人類來源時仍如實表示實際發出終止報告的是模型工具，而不是偽造使用者或主機命令）。不會把 goal 或 host 來源記成 user；host／舊會話完全不能更動目標。

## 阻塞門檻

`blockedAfterConsecutiveRounds` 為正安全整數，預設 3。自主 goal 回合呼叫 `blocked` 時，只有已核對的 `roundsStarted >= threshold` 才允許，否則 `GOAL_TOOL_BLOCK_THRESHOLD`（訊息含門檻與目前輪數），不追加。直接人類授權的 `blocked` 不受門檻限制。v3 狀態只有已准入／已關閉輪數，沒有逐輪阻礙歷史或獨立評估器，因此本模組只能機械式證明「已准入輪數達門檻」；「同一阻礙條件是否持續存在」仍由模型判斷並必須在 `blocked_reason` 描述，這是與 DSH 相同的已知限制，不是語意驗證。

## 命令 ID、重試與過期 ref

- 命令 ID 只由不可變工具呼叫座標與 action 決定：
  `goal-tool-<action>-<hex>`，其中 `<hex>` 是 `SHA-256(JSON.stringify([GOAL_TOOL_COMMAND_DOMAIN, sessionId, inputId, start, request, callId, action]))`，`GOAL_TOOL_COMMAND_DOMAIN = 'ih-neo/goal-v3-tool/v1'`。`create` 的目標 `id` 就是該命令 ID。模型參數、actor、時間、隨機值都不參與。
- `ctx.inputId`／`start`／`request`／`callId` 缺失或無效（或 `ctx.sessionId` 有提供但不符）時：`GOAL_TOOL_DRIVER_REQUIRED`／`GOAL_TOOL_SESSION_MISMATCH`，不建立命令。`get_goal` 不建立命令，因此不要求座標。
- 在 `store.command(commandId, build)` 的序列化區段內先 `lookup(commandId)`：若同一座標+action 已提交且語意參數相同（create 比對 objective／maxGoalRounds／無 budget；update 比對 action、args ref、edit 替換、blocked 原因等），回傳原命令讓領域回 `duplicate` 重放；不追加列，輸出重新讀取目前狀態。若同座標+action 但參數不同，回 `GOAL_TOOL_COMMAND_CONFLICT`，不覆寫。忽略欄位的變動不造成衝突。
- 新命令的 `expected` 在 builder 內由當下 store 狀態取得：`create` 用 `view.goal?.ref ?? null`（已完成目標替換時為其 ref）；update 先確認 args 的 `goal_id`／`revision` 等於目前 `goal.ref`，再以該 ref 作為 `expected`。過期或不存在的 ref 在 builder 內回 `GOAL_TOOL_STALE_REVISION`（含目前 goal id／revision）或 `GOAL_TOOL_NOT_FOUND`，不追加、不覆寫。
- `create`／`resume` 在開啟耐久命令前先檢查 port 的 `canArm()`；builder 內再檢查一次，確保並行變更也不能在不能 arm 時提交。port 的 arm 在耐久 commit 之後才呼叫。

## Activation port 與 arm request

```ts
interface GoalActivationPort {
  activation(): 'armed' | 'disarmed' // 目前 process-local 觀察；失敗視為 disarmed
  canArm(): boolean // create/resume 寫入前 preflight；非 true 即拒絕
  arm(request: GoalArmRequest): Promise<boolean> // true 才表示協調器接受 arm
}

interface GoalArmRequest {
  sessionId: string
  goalId: string
  revision: number
  action: 'create' | 'resume'
  commandId: string
  origin: { kind: 'human' } // create/resume 只可能由 human arm
  inputId: string
  start: number
  request: number
  callId: string
}
```

- 無 port：所有讀取回報 `disarmed`；`create` 與 `resume` 在任何寫入前回 `GOAL_ACTIVATION_UNAVAILABLE`，不把目標記成 active 卻沒有人能推進。
- `canArm()` 非真或拋錯：同上，在寫入前拒絕；builder 內再次確認。
- 耐久寫入成功（或重試命中相同命令）且目前仍是同一 active 目標時才呼叫 `arm(request)`。`arm` 回傳 `true`（嚴格等於 true）才回報 `armed`；回傳其他值或拋錯則保留已提交狀態，回報 `activation:'disarmed'` 與 `GOAL_TOOL_ACTIVATION_FAILED`。相同座標的後續重試會再次嘗試 arm（不重複追加日誌）。
- `get_goal`／`edit`／`pause`／`complete`／`blocked` 只讀取 `activation()` 作為即時觀察，不呼叫 `arm`；coordinator 負責觀察耐久 phase 並自行解除。`activation` 不是重放權威，也不寫入日誌。

## 穩定錯誤碼

| 錯誤碼 | 時機 |
| --- | --- |
| `GOAL_TOOL_AUTHORITY_REQUIRED` | 缺失／未知／host 來源；user-only action 由非 human 呼叫；complete/blocked 的 goal 來源 stale／不符目前 admitted round |
| `GOAL_TOOL_BLOCK_THRESHOLD` | goal 來源 blocked 但已核對 `roundsStarted < blockedAfterConsecutiveRounds` |
| `GOAL_TOOL_RESUME_PAUSED` | 模型嘗試恢復耐久 paused 目標（含無 port 時） |
| `GOAL_TOOL_INVALID_GET` | `get_goal` 帶任何參數或非物件 |
| `GOAL_TOOL_INVALID_CREATE` | create 缺 objective／空白 objective／型別或範圍錯誤／未宣告欄位 |
| `GOAL_TOOL_INVALID_UPDATE` | update ref／action／型別錯誤、未宣告欄位、edit 無有效替換、blocked 缺非空原因 |
| `GOAL_TOOL_DRIVER_REQUIRED` | 更動缺少有效 live 呼叫座標（inputId/start/request/callId） |
| `GOAL_TOOL_SESSION_MISMATCH` | ctx.sessionId 有提供但與注入 sessionId 不同 |
| `GOAL_TOOL_STALE_REVISION` | args 的 goal_id／revision 與目前狀態不符（訊息含目前 ref） |
| `GOAL_TOOL_NOT_FOUND` | update 時沒有目前目標 |
| `GOAL_TOOL_GOAL_EXISTS` | 建立時已有未完成目標 |
| `GOAL_TOOL_GOAL_COMPLETE` | 對已完成目標 resume／再次終止等領域拒絕 |
| `GOAL_TOOL_INVALID_TRANSITION` | 領域不允許的轉移（例如 pause 非 active、edit 降低 cap 低於已開始輪數） |
| `GOAL_TOOL_ROUND_LIMIT` | resume 時已達 maxGoalRounds |
| `GOAL_TOOL_BUDGET_EXHAUSTED` | resume 時使用者設定的 token 預算已耗盡（訊息不暴露數值） |
| `GOAL_TOOL_COMMAND_CONFLICT` | 相同座標+action 重用但參數不同，或領域 command-conflict |
| `GOAL_TOOL_COMMAND_REJECTED` | 其他領域拒絕或 store 未提交 |
| `GOAL_ACTIVATION_UNAVAILABLE` | 無 port／`canArm()` 非真，create 或 resume 在任何寫入前拒絕（或重放時仍無法 arm） |
| `GOAL_TOOL_ACTIVATION_FAILED` | 耐久 create/resume 已提交，但 `arm(request)` 回傳非 true 或拋錯；結果 activation 為 disarmed |

一般儲存／工作區錯誤（例如 `WORKSPACE_CHANGED`、日誌損壞）不由本模組吞掉，交由呼叫端處理；已知的領域拒絕與工具驗證錯誤一律回結構化結果。

## 測試與限制

- 測試：[packages/local-session/test/goal-v3-tools.test.mjs](../packages/local-session/test/goal-v3-tools.test.mjs) 使用真實 `sessionGoalV3` durable store（暫存目錄、真實 commit-log journal）、受控 `originFor` 與 fake activation port；覆蓋 schema／非 deferred、get 空與目前狀態、直接人類 create、缺失／host／malformed／stale 來源拒絕且不追加、模型提供 actor／commandId／evidence／budget 被拒、決定性重試 duplicate 與重用 conflict、create 無協調器不寫入、精確 ref 的 edit/pause/resume/complete/blocked、paused 模型 resume 被拒、goal 來源 blocked 門檻（2 拒絕→3 允許與可配置門檻）、stale／closed／錯 round／錯 goal 的 goal 來源拒絕、直接人類立即 complete/block、忽略欄位與型別規則、預算耗盡與輪數上限的誠實拒絕、arm 失敗保留耐久狀態但回報 disarmed 並可重試 arm。
- **Desktop production 已掛載；CLI／renderer 控制仍未完成**：Desktop 經 local-session `execute` 的 optional `goalV3Coordinator`，只在 schema 4、ordinary writable workspace、非 preset／非 proposal／非唯讀且 coordinator 真正 live 的會話，把此工廠的三個工具加入一般工具目錄；Desktop host 實作六個 host port、喚醒與關閉，並已以真實 fake-model request-frame E2E 驗證。CLI 仍未掛載，也沒有 v3 控制面板或 paused 人工 resume 入口；詳見 [goal-v3-coordinator.md](goal-v3-coordinator.md)。耐久 store 的工作區接線與 `goals-v3` relocation allowlist 見 [local-session README](../packages/local-session/README.md#會話目標-v3-持久化儲存adapter-與工作區接線)。
- 阻塞語意與完成正確性仍須模型／獨立核對判斷；本模組只機械式核對來源、exact ref、目前 open round、輪數門檻與領域狀態轉移。
- 本模組不終止或取消目前回合；自主回合成功回報 terminal 後是否立即收尾由未來 runner／driver 決定（DSH 的 wrap-up context 未包含在此切片）。
