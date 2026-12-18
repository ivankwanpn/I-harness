# 目標 v3 主機啟用與自動續做協調器

本切片新增獨立協調器模組 [goal-v3-coordinator.mjs](../packages/local-session/src/goal-v3-coordinator.mjs)，把 [goal-v3-tools.mjs](goal-v3-tools.md) 的三個模型工具、[session-goal-v3.mjs](../packages/local-session/src/session-goal-v3.mjs) 的持久化生命週期，以及主機注入的回合驅動 port 接成同一條垂直流程。**Desktop production 已接入**（見下方「Desktop 主機接線」）：Desktop 為每個合資格會話持有 live coordinator，schema 4、ordinary writable workspace（`workspaceEdits === true`）、非 preset、非 proposal、非唯讀且 writer 可用的會話會在一般工具目錄看到 `get_goal`／`create_goal`／`update_goal`；CLI 仍不掛載，renderer 目標 v3 控制面板／CLI v3 命令仍未新增；舊有 v1/v2 的 `goal-run-store`、`goal-runner`、`goal-round` 迴圈、`report_goal_round` 與獨立核對完全沒有改動。

## 公開匯出

`@ih-neo/local-session` 公開入口新增：

```js
import {
  createGoalV3Coordinator,
  goalV3RunJournal,
  goalV3RoundInputId,
  goalV3RoundPrompt,
  isGoalV3RoundInput,
  GOAL_V3_COORDINATOR_CODES,
  GOAL_V3_ROUND_INPUT_PREFIX,
  GOAL_V3_RUN_JOURNAL_KIND,
} from '@ih-neo/local-session'
```

`localWorkspace` façade 新增 host-only 工廠：

```js
const coordinator = await ws.goalV3Coordinator(sessionId, birth, { host, now?, prompt? })
```

- 只接受真實存在、屬於此工作區、`schema === 4`、出生摘要等於 `birth` 的會話；格式錯誤 `INVALID_GOAL_V3_BIRTH`、摘要不符 `GOAL_V3_BIRTH_MISMATCH`、舊 schema 2/3 `GOAL_V3_SESSION_UNSUPPORTED`、未知選項 `INVALID_GOAL_COORDINATOR`。
- 以同一工作區的 `goals-v3` store 與新的 `goal-v3-runs` 帳本建立協調器；建構本身不 arm、不建立任何檔案、不註冊工具、不送出模型請求。
- 這一步只是 host façade 接線；Desktop／CLI 尚未呼叫它，也沒有把工具掛入任何會話目錄。

## 建立協調器

```js
const coordinator = createGoalV3Coordinator({
  sessionId,
  birth,
  store,   // sessionGoalV3(...)：state()/command()/lookup()/finalizeRoundLimit()
  ledger,  // goalV3RunJournal(...)：read()/update(builder)
  host,    // 見下方 host port
  now,     // 選填，預設 Date.now；只用於帳本時間戳
  prompt,  // 選填，預設 goalV3RoundPrompt
})
```

回傳凍結物件：`activation()`、`canArm()`、`arm(request)`、`wake()`、`inspect()`、`close()`（另有唯讀 `sessionId`、`birth`）。前三個方法就是 `goalV3Tools` 預期的 activation port，可直接傳入 `activation: coordinator`。

### Host port（主機注入）

| 方法 | 契約 |
| --- | --- |
| `captureAnchor(armRequest)` | 在 arm 當下核對 `armRequest.inputId` 的已提交來源確實是 `{kind:'human'}` 的直接人類前景回合，並回傳 `{ anchor }`（從該回合已驗證的路由、模式、核準設定擷取， coordinator 視為不透明 JSON）。無法核對、非人類、非前景或任何不確定都回傳 `null` 或拋錯；協調器拒絕 arm。模型參數不能提供或提高 anchor。 |
| `submit(dispatch)` | 把 `{sessionId, inputId, goalId, revision, round, text, origin:{kind:'goal',goalId,revision,round}, anchor}` 作為目標回合送入原會話。成功可回傳收據；**一旦被呼叫後拋錯即視為模糊派送**，協調器不會重送。 |
| `cancel(inputId)` | 取消 coordinator 目前持有且仍在執行的目標回合（外部暫停、修訂號變更、或已完成／受阻但回合仍排在佇列時）。 |
| `turn(inputId)` | 回傳 `{status: 'absent'|'queued'|'started'|'completed'|'cancelled'|'failed'|'interrupted'|'stopped', usage?: {knownTokens}}`。只有終止狀態才可結算；`usage.knownTokens` 必須是最終非負安全整數。 |
| `pendingHuman()` | 是否有已排隊／引導中的人類輸入或其他人類優先工作；`true` 時不得准入或派送目標回合。拋錯視為有待處理人類工作。 |
| `idle()` | 目前會話是否安全閒置且 writer 已釋放／可交由協調器派送；非 `true` 時等待。 |
| `notice?(event)` | 選填、同步、盡力而為的狀態通知（`goal-v3/armed`、`round-admitted`、`round-dispatched`、`round-closed`、`ticket-stale`、`round-limit`、`halted`、`disarmed`、`closed`）。 |

**喚醒責任**：`activation()` 是 process-local 即時觀察，不能同步讀取非同步 store。主機必須在耐久狀態或回合狀態可能改變時呼叫 `coordinator.wake()`：回合終止、佇列／引導變更、writer 釋放、以及任何目標命令提交後（包括人類從其他入口修改、以及工具寫入後）。`arm()` 成功會自行排程一次 wake；除此之外不會有背景輪詢。`get_goal` 這類讀取只依賴 activation port 的同步觀察；修訂號被編輯後、wake 之前可能短暫回報舊的 `armed`，主機若在工具寫入後喚醒即可收斂。未喚醒不會派送任何回合，但畫面上的 activation 觀察可能較舊。

## 啟動語意

- **不持久化啟用狀態**：協調器每次建構都從 `armed = false` 開始。帳本只保存書籤（`runId`、`originInputId`、anchor、目前 ticket、已結算回合、halt 原因）；重啟後 `activation()` 一律 `disarmed`，`inspect()` 對進行中的 active 目標回報 `state:'active-disarmed'`，不送任何自動回合。
- `canArm()` 只在協調器仍開啟且已正確設定時為 `true`；`close()` 後為 `false`。
- `arm(request)` 依序核對：基本形狀（含 `origin` 必須恰好是 `{kind:'human'}`、session 相符、`action` 為 `create|resume`）；耐久 store 目前目標存在、`active`、`goalId` 與 `revision` 完全相符；`store.lookup(commandId)` 確實是相符的 `create`（目標 id 等於命令 id）或 `resume`（預期舊修訂號小於新修訂號）且 actor 為 `user`；`host.captureAnchor(request)` 回傳有效 anchor；再次讀取 store 確認仍為同一 active 修訂號。任何失敗回傳 `false`，不改 armed、不建立帳本。`create` 之後已过期、已暫停／完成／受阻、或命令不存在都拒絕。
- arm 成功才寫入帳本、設定本次記憶體 `armedRef = {goalId, revision}` 並排程 wake。`activation()` 只在未關閉、仍 armed 且 `armedRef` 相符時回報 `armed`。
- **修訂號綁定**：編輯、暫停、完成、受阻、恢復都會提升生命週期修訂號。協調器在 wake 觀察到 `armedRef.revision` 與 store 不符時立即解除（disarm）；進行中的自有目標回合若因 edit 變成舊 origin，會以 `host.cancel` 停止；未派送的舊修訂號 reserved ticket 絕不派送，會以 host `close-round` 關閉為 `stale`，待下一個明確 arm 後以新修訂號重新准入。

## 回合生命週期與持久化

帳本位於 `stateRoot/goal-v3-runs/<workspaceKey>/<directoryId>/<birth>/session.vN.jsonl`，以 `featureJournal`／session commit-log 建立，標頭固定 `{kind:'ih-neo/goal-v3-run', schema:1, sessionId, birth}`，只透過 `goalV3RunJournal(storage, root, sessionId, birth, assertWorkspace)` 的序列化 `update(builder)` 追加完整快照。它與 `goals-v3` 生命週期日誌分開，v1/v2 的 `goal-runs` 完全不動。沒有重用 `goal-run-store`：舊 store 綁死 legacy `goal-round:<hash>` 輸入前綴與 `controlRevision`／phase 機器，而 local-session 對 `goal-round:` 的守衛與成本路徑只屬於 v1/v2。

Ticket 階段：`admitting → reserved → dispatching → dispatched → （關閉）`；派送失敗另有 `ambiguous`。`rounds[]` 保存已結算回合的摘要。

1. **准入前**：重新讀 store；要求 armed、active、`openRound === null`、`roundsStarted < maxGoalRounds`、預算未耗盡、`pendingHuman()` 非真、`idle()` 為真，並在讓出後再次核對 store（人類優先與預算在付費前檢查）。先持久化 ticket `admitting`，再以 deterministic host-only 命令 ID 呼叫 `store.command(admitCommandId, …)`；builder 在序列化區段內再次檢查同一組條件，只產生 `{type:'admit-round', commandId, actor:'host', expected: current.ref}`。成功（applied 或 duplicate）後 ticket 轉 `reserved`。store 未追加時安全移除 ticket。
2. **派送前**：ticket 仍為 `admitting|reserved` 時，只有「尚未持久化派送意圖」才可派送；先再次檢查 active、修訂號、ticket 與目前 `openRound` 相符、預算、人類優先與 host 閒置。通過後**先持久化 `dispatching`**，才呼叫 `host.submit`。因此崩潰或 `submit` 拋錯後，同一 ticket 永遠不會被重送。
3. **目標回合輸入**：`inputId = goalV3RoundInputId({sessionId, birth, goalId, revision, round})`，格式 `goal-v3-round:<sha256>`，與 legacy `goal-round:` 不同。`origin` 只能由 ticket 推導：`{kind:'goal', goalId, revision, round}`；`anchor` 來自 arm 當下宿主擷取的已驗證前景回合。Prompt 由 `goalV3RoundPrompt` 產生，包含目標、第幾輪／上限、要求先 `get_goal` 讀目前目標、用 `update_goal` 的精確 id／revision、只有已驗證證據齊備才 `complete` 並給最終回覆、否則保持 active；不含 `report_goal_round`、`goalEvidence` 或獨立核對指示。
4. **回合終止後**：只有 `host.turn(inputId)` 回報終止狀態才結算。先以 deterministic host-only `record-usage` 命令把 `turn.usage.knownTokens` 記入 v3 `usedTokens`，再以 `close-round` 關閉本輪；兩者皆以當下 `goal.ref` 為 `expected`，只增加日誌序號，**不提升生命週期修訂號**。重試安全（先 lookup；usage 命令每個 ticket 只有一個，第一次紀錄為準）。`completed` 回合在 goal 仍 active 且 armed 時可繼續下一輪；`cancelled|failed|interrupted|stopped` 會結算用量並關閉回合，但解除啟用並記錄 `GOAL_ROUND_INTERRUPTED`，不自動接著花費。`usage` 缺失或無效時 fail closed：不記用量、不關回合、解除啟用，`GOAL_USAGE_UNCONFIRMED`。
5. **輪數上限**：最後一輪關閉後若 `roundsStarted >= maxGoalRounds` 且 goal 仍 active、無 open round，協調器以 deterministic 命令 ID 呼叫 `store.finalizeRoundLimit(commandId)`，由 v3 領域產生 host-only `blocked {code:'round-limit'}`（生命週期修訂號 +1，但這是封頂阻擋而非結算副作用），然後解除啟用與記錄 `GOAL_ROUND_LIMIT`。
6. **Token 預算**：每次准入與派送前檢查 `view.budget.exhausted`；用完時解除啟用並記錄 `GOAL_BUDGET_EXHAUSTED`，但**不更改 v3 狀態**（goal 保持 active，不自稱 blocked／complete）。人類提高預算並明確 resume／arm 後才可再派送。預算只能由 store 的 user edit 設定；`goalV3Tools` 不暴露預算欄位。

## 生命週期權威與外部控制

現有 v3 store 的狀態、openRound、rounds、usedTokens 與 `goal.ref.revision` 是唯一權威；帳本只記 ticket 與結算歷史。

- **模型在自身回合 `update_goal complete/blocked`**：工具來自目前票的 goal origin；store 狀態終止並提升修訂號。協調器在 wake 時解除啟用、停止派送新回合，但**不取消**正在進行且由模型剛回報終止的自有回合，讓它結束並送出最後回覆。該回合終止後仍會記用量、關閉回合。
- **模型嘗試 `pause`**：`goalV3Tools` 以 `GOAL_TOOL_AUTHORITY_REQUIRED` 拒絕，協調器不會收到 pause 狀態，也不會取消該回合。模型也不能 `resume` 耐久 paused 目標（`GOAL_TOOL_RESUME_PAUSED`）。
- **外部 pause（另一個控制入口的 user／host 命令）**：wake 觀察到非 active 且自有回合仍在 `started|queued` 時，呼叫 `host.cancel(ticket.inputId)`，待回合終止後記用量、關閉回合、解除啟用並如實記錄 `GOAL_PAUSED`。若 cancel 拋錯，記錄 `GOAL_STOP_UNCONFIRMED` 並保持解除啟用。
- **外部 complete／blocked／edit**：wake 立即解除啟用、停止任何新准入或派送。若自有回合仍在 `started` 且是 edit 造成修訂號過期，會 cancel；若是 complete／blocked 且回合為模型自身正在收尾，則不 cancel，待其終止後結算。`queued` 的目標回合在非 active 時也會被 cancel。
- **人類優先**：`pendingHuman()` 為真時不急著准入；若回合已派送在跑，先讓它終止、結算並關閉，再等待人類排隊／引導工作完成才准入下一輪。`pendingHuman()` 在准入與派送前各檢查一次。
- **Paused 的人工恢復**：模型工具不能 resume paused；真實主機需由「目標控制」／CLI 之類人類入口提交 `resume` 命令，然後呼叫 `coordinator.arm({sessionId, goalId, revision, action:'resume', commandId, origin:{kind:'human'}, inputId, start, request, callId})`（armCommandMatches 會核對 resume 命令存在且舊修訂號較小）。本切片尚未新增這個 CLI／Desktop 控制入口；測試以 store.apply(resume) + coordinator.arm 模擬。對 active／blocked 目標，直接人類的 `update_goal resume` 會在工具內呼叫 arm。

## 重啟、崩潰與模糊派送

- **重啟後**：新 coordinator 為 disarmed，`inspect()` 回報 `active-disarmed`，不自行派送。若 wake 被呼叫，它只會為「已可證明終止」的既有 ticket 結算用量／關閉回合，不會准入新回合；`reserved` ticket 保持等待。
- **明確人工 resume**：可重新 arm。對既有 ticket：
  - `admitting|reserved`（從未持久化派送意圖）：若修訂號已因 resume 改變，舊 ticket 永不派送，以 host `close-round` 關閉為 `stale`，之後以新修訂號准入新回合（會消耗一輪 roundsStarted）。
  - `dispatching|dispatched|ambiguous` 且原回合已可證明終止：先結算（用量＋關閉）；`completed` 才可續下一輪，其他終止狀態解除啟用等待下一次明確 resume。
  - 原回合非終止或無法核對（`absent|unknown|started|queued`，且不是本 coordinator 自己成功派送持有的 ticket）：fail closed 為 `GOAL_DISPATCH_UNCONFIRMED` 並解除啟用，**絕不重送**。人工 resume 也不會繞過；只有原回合後來被證明 terminal 才能由 disarmed wake 結算，或由人類以 `update_goal complete/blocked` 直接結束該目標。此情況可能讓 active 目標停在 open round，需要人工處理，這是安全優先的刻意限制。
- 本 coordinator 成功 `host.submit` 持有的 ticket 記在記憶體 `ownedDispatches`；重啟後這個集合為空，所以舊 ticket 不會被當成本程序持有而等待或取消。
- `close()` 先同步解除啟用，再等待目前 pump 與鎖結尾；不取消仍在主機端執行的回合（由主機關閉流程負責）。帳本保留 ticket，因此重開後同樣走上述重啟規則。
- `goal-v3-runs` 尚未列入原生會話搬移（relocation）allowlist；`goals-v3` 搬移也不攜帶本帳本。若在 open round 期間搬移會話，新位置 coordinator 會看到沒有 ticket 的 open round 並以 `GOAL_ROUND_UNCONFIRMED` 拒絕派送（不會重送）。應在會話沒有進行中 ticket 時才搬移；此限制待日後處置。

## Desktop 人類 v3 目標控制（B6）

- **RPC**：`goal-v3/read` 只讀 `ws.goalV3(sessionId, birth)` 與現有 live coordinator 觀察，回傳 `{supported, goal:{id,revision,objective,status,roundsStarted,roundsClosed,openRound,maxGoalRounds,budgetTokens,usedTokens,blockedReason?,completion?}, ref, budget, rounds, activation:'armed'|'disarmed', coordinator:{present,state,armed,hint,phase,round,halted}}`。只接受目前開啟的 schema 4 ordinary workspace 會話；legacy／不合資格／不存在的會話回 `supported:false`（`reason:'legacy'|'ineligible'|'missing'`）與 `goal:null`，不建立日誌、不建立 coordinator、不 arm。`goal-v3/control` 接受 `{command:{type,commandId,expected,objective?,maxGoalRounds?,budgetTokens?,blockedReason?,evidence?}, start?:{selection,mode:'workspace',approval}}`；只允許 `create|edit|pause|resume|complete|blocked`，拒絕未知欄位／未知 actor；host 在 `store.command(commandId, builder)` 序列化區段內以目前 `view.goal.ref` 嚴格比對 `expected`（不符回 `GOAL_V3_STALE_GOAL` 且不追加），actor 一律由 host 寫成 `'user'`；相同 commandId 相同內容為 duplicate、不同內容回 `GOAL_V3_COMMAND_CONFLICT`。`edit` 可修改 objective／maxGoalRounds／budgetTokens（`null` 移除）；`complete` 可帶可選 evidence；`blocked` 必須提供原因並記錄 `user-reported`。兩個 RPC 已加入 `desktop-requests.cjs` 的 Desktop allowlist。
- **Resume/Continue 與 arming**：`resume`（包含 active-disarmed、paused、blocked）或帶 `start` 的 `create` 在 durable user 命令提交後，host 才建立／取得 coordinator 並呼叫新增的 `coordinator.armFromControl({sessionId,goalId,revision,action,commandId,selection,mode,approval})`。`armFromControl` 與 `arm` 一樣核對 store 目前 active/ref 與相符的 user create/resume 命令，並要求 host 提供 `captureControlAnchor(request)`；Desktop 的 `goalV3ControlAnchorFor` 以 `selectedClient` 核對模型指紋、要求 `mode==='workspace'`、有效 approval（full-access 需目前視窗仍有 full-access grant 與相同 birth）、並在提交 durable 命令前先驗證一次，失敗不寫入；arm 失敗則保留 durable active 但回報 `activation:'disarmed'` 與 `activationFailed:true`。讀取、重開、`inspect()`、wake 都不會 arm。`pause`／`edit`／`complete`／`blocked` 與任何命令後都會喚醒 coordinator：pause 取消自有進行中回合並結算，edit/complete/blocked 立即 fence 後續派送。coordinator notice 會發 `goal-v3/changed` 讓 UI 更新。
- **UI**：新增 [GoalV3Dock.jsx](../apps/desktop/src/GoalV3Dock.jsx) 緊湊列，渲染在現有 composer 的 GoalBar 旁（[renderer.jsx](../apps/desktop/src/renderer.jsx)），只在 `goal-v3/read` 回報存在 v3 目標時渲染；沒有 v3 journal／目標時不輸出任何 DOM，也不呼叫 legacy `goal/read`／`goal/edit`／`goal-run/*`，舊 GoalDock／SessionGoal 完全不動。提供狀態（進行中／等待你繼續／已暫停／已達輪數上限／已受阻／已完成）、objective、round/max、已用 tokens／預算（僅 UI；模型工具仍看不到預算）、Continue（Resume）、Pause、Edit（objective／max rounds／budget）、Mark complete（可選 evidence）、Mark blocked（必填原因）與完成後建立新目標（僅儲存或建立並開始）。渲染端以每次操作簽署產生 UUID commandId，失敗顯示 `role="alert"` 並保留錯誤同時重新讀取目前修訂號；收到 `goal-v3/changed` 事件會重新讀取。新字串已加入 `ui-language/src/messages/sessions.json`（繁中、簡中、英文）與 `RecordedTool` 標籤。
- **測試**：真實 Desktop RPC／fake model E2E 覆蓋：人類建立 v3 並讀取 armed；對進行中回合按 Pause → coordinator 取消回合、記錄用量並關閉回合、paused/disarmed、無後續派送；stale edit 被拒、同 commandId 重試 duplicate、不同內容 conflict、`actor:'model'` 被拒；Edit 修改 objective／maxGoalRounds／budgetTokens；明確 Resume 以選定模型與 approval 重新 arm 並派送新修訂號的 goal-origin round；human control `create` 僅儲存 → active-disarmed、無付費請求；重啟後 `goal-v3/read` 仍 active-disarmed（coordinator 未建立）、無付費請求；明確 Continue 後才派送 round 1 並在 maxGoalRounds 1 後 host round-limit blocked。JSDOM 測試覆蓋無 v3 目標時零 DOM、Continue/Pause/Edit/Complete 表單與 command payload、stale 衝突 alert+安全 refresh、`goal-v3/changed` 事件更新、英文在地化。

## 已知限制與未完成事項（更新）

- **Desktop 已接線、CLI 仍未掛載**：`location.execute` 的 optional `goalV3Coordinator` 掛載條件、Desktop 六 port adapter、wake 時機、視窗核準與 `RecordedTool` 標籤見上方段落與 [local-session README](../packages/local-session/README.md)。真實 request-frame fake-model E2E 見 [apps/desktop/test/goal-v3-coordinator.test.mjs](../apps/desktop/test/goal-v3-coordinator.test.mjs) 與 [goal-v3-dock.test.jsx](../apps/desktop/test/goal-v3-dock.test.jsx)。
- **B6 後仍未完成**：沒有 v3 的 `clear`／移除動詞（v3 領域沒有 clear；完成後可建立新目標或保留完成紀錄）；沒有 v3 的 blocked 人工解除專用按鈕（edit 提高 maxGoalRounds／預算後用 Continue）；GoalV3Dock 只渲染在 composer 旁的既有 Goal dock 區域，未嵌入 legacy SessionGoal 側欄面板；沒有 CLI v3 命令與 CLI 掛載；沒有多程序目標日誌 watcher（wake 由本程序事件、工具寫入與 coordinator notice 驅動，另一個程序直接改 store 後需等下次 wake）；`goal-v3-runs` 仍未列入 relocation allowlist；Desktop request-frame 的「重啟後 active-disarmed」用 control `create`（未啟動）跨 host 重開驗證，沒有中斷進行中 active 回合的 Desktop 崩潰 E2E；full-access 的 UI Continue 路徑沿用 `ensureFullAccess` 與 `policies.current` 驗證，E2E 以 scoped 路徑與 windowApprovals 單元測試覆蓋。
- 協調器**不強制中止**模型報告 `complete`／`blocked` 後的自身回合；仰賴模型聽從 prompt 給出最終回覆並讓回合正常終止。若回合一直不終止，啟用已解除但回合仍佔用主機，需由主機 cancel。
- 用量只在終止回合結算一次；不支援晚到或更正的用量差額（以首次紀錄的命令為準）。`host.turn` 必須在終止時提供最終 `knownTokens`。
- 模型 blocked 門檻仍只核對 `roundsStarted >= 3`（v3 工具既有規則），不驗證「同一阻礙持續」的語意；完成正確性仍由模型判斷，v3 沒有獨立核對器。
- `activation()` 非同步耐久狀態的同步快取；主機未在 store 變更後喚醒時，觀察可能短暫滯後（見上）。
- 未新增 Desktop host adapter 或任何 production 控制入口；舊 v1/v2 流程不受影響。

## 測試

[goal-v3-coordinator.test.mjs](../packages/local-session/test/goal-v3-coordinator.test.mjs) 使用真實 `sessionGoalV3` durable store（真實 commit-log 日誌）、真實 `goalV3RunJournal`、未修改的 `goalV3Tools`、fake host／turn／clock。覆蓋：tools create → arm → 人類回合閒置後恰准入一輪並發出一次 goal-origin prompt → 假模型 `get_goal`／`update_goal complete` → 回合終止後 `record-usage`、`close-round` 不變更生命週期修訂號（create 1 → complete 2 → 結算後仍 2）且不再派送；`maxGoalRounds` 上限與最後一輪關閉後 `finalizeRoundLimit` 的 host-only round-limit block；模型 blocked 門檻（2 拒絕、3 允許）與 blocked 後不取消自身回合、不續派；模型 pause 被拒、外部 pause 呼叫注入 cancel 並結算、paused 目標由人工控制路徑 resume＋arm 重新啟用；人類排隊優先；重啟解除啟用且不派付費回合、disarmed 僅結算已終止回合、明確人類 resume 重新 arm；`submit` 拋錯與重啟後未確認派送永不重送、原回合後來終止才可結算且仍需再次明確 resume；edit／重啟後 stale reserved ticket 被關閉為 stale、不派送，新修訂號重新准入；activation 拒絕（關閉的 coordinator 不寫任何檔案、host 無法核驗 anchor 時保留耐久 active 但 disarmed、人工 resume 可救回）；malformed／forged-origin／錯 session／stale／terminal arm 全部拒絕；預算耗盡如實停止派送且 goal 保持 active、提高預算與人工 resume 後續跑；failed 回合關閉但停止續派、缺乏用量時 fail closed；v3 輸入前綴與 prompt 不與 legacy 協定混用；以及透過真實 `localWorkspace` 的 `ws.goalV3Coordinator` 工廠（schema 4 成功、legacy schema 3 拒絕）。
