# 目標 v3 主機啟用與自動續做協調器

[協調器](../packages/local-session/src/goal-v3-coordinator.mjs)依[目標生命週期](../packages/local-session/src/session-goal-v3.mjs)和主機授權安排自動續輪。Desktop 在一般工作區提供[目標控制列](../apps/desktop/src/GoalV3Dock.jsx)，新對話可在第一則訊息前開啟。掛載[模型工具](goal-v3-tools.md)須有 schema 4、`workspaceEdits === true` 的可寫會話和身分相符的協調器，且沒有 preset 或 Git 提案。CLI 目前沒有 v3 目標命令。舊版 `goal-runner` 與 `report_goal_round` 使用自己的協定。

## 公開匯出

以下介面由 `@ih-neo/local-session` 公開匯出。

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

主機可透過 `localWorkspace` 建立協調器。`now` 和 `prompt` 均可省略。

```js
const coordinator = await ws.goalV3Coordinator(sessionId, birth, { host, now, prompt })
```

- 只接受真實存在、屬於此工作區、`schema === 4`、出生摘要等於 `birth` 的會話；格式錯誤 `INVALID_GOAL_V3_BIRTH`、摘要不符 `GOAL_V3_BIRTH_MISMATCH`、舊 schema 2/3 `GOAL_V3_SESSION_UNSUPPORTED`、未知選項 `INVALID_GOAL_COORDINATOR`。
- 以同一工作區的 `goals-v3` store 與新的 `goal-v3-runs` 帳本建立協調器；建構本身不 arm、不建立任何檔案、不註冊工具、不送出模型請求。
- Desktop 在符合條件的會話重用同一個協調器。單純開啟對話或查閱目標不會建立執行權。

## 建立協調器

```js
const coordinator = createGoalV3Coordinator({
  sessionId,
  birth,
  store,   // 必須提供 state、command、lookup、finalizeRoundLimit
  ledger,  // goalV3RunJournal 提供 read 和 update
  host,    // 見下方 host port
  now,     // 選填，預設 Date.now，供帳本時間戳使用
  prompt,  // 選填，預設 goalV3RoundPrompt
})
```

回傳的凍結物件包含 `sessionId`、`birth` 與 `isGoalV3RoundInput`。可直接把 `activation: coordinator` 傳給 `goalV3Tools`，使用 `activation()`、`canArm()` 和 `arm(request)`。主機另可呼叫 `armFromControl(request)`、`stop(inputId, direction?)`、`hold(expected?)`、`wake()`、`inspect()` 與 `close()`。

### Host port（主機注入）

| 方法 | 契約 |
| --- | --- |
| `captureAnchor(armRequest)` | 從已提交的直接人類前景輸入核對會話、出生摘要、模型路由與核准政策。成功回傳 `{ anchor, parkedThrough? }`，回傳 `null` 或拋錯會拒絕啟用。 |
| `captureControlAnchor?(request)` | 面板使用 `armFromControl` 時必須提供。重新核對使用者選定的啟動設定。 |
| `steerObjective?(inputId, goal, commandId)` | 把面板修改送入同一個正在執行的目標回合，回傳已接納的引導 ID。舊版指示不再派送。 |
| `submit(dispatch)` | 接收 `sessionId`、`inputId`、`goalId`、`revision`、`round`、`text`、`origin`、`anchor`、`runId`、`parkedThrough` 和 `authorize(kind)`。主機在接收前、模型請求和工具生效前核對執行權。進入 `submit` 後拋錯視為派送結果未明。 |
| `cancel(inputId)` | 要求取消本協調器持有的回合。仍須查明終態。 |
| `turn(inputId, originRequest?)` | 回傳 `{ status, usage?, redirected?, waitingForOperator? }`。`originRequest` 供主機辨識建立或恢復指示的先後。`absent`、`queued`、`started` 均非終態。`usage` 可含 `knownTokens`、`complete`、`missing`、`partialAttempts`、`observationId`、`conflict`。沒有可信數值時用 `null` 或省略用量。 |
| `pendingHuman(parkedThrough)`、`idle(parkedThrough)` | 只有前者明確回傳 `false` 且後者回傳 `true` 才可推進。Desktop 可讓已恢復的舊佇列繼續休眠，較新的輸入仍優先。 |
| `confirmUnsent?(ticket, birth)` | 由原會話寫入端核對特定舊輪從未獲准進入會話。唯讀快照不足以證明。 |
| `pendingRetry?(goalId)` | 查詢同一目標首步的重試紀錄，供准入前核對等待期限和剩餘次數。 |
| `notice?(event)` | 同步接收啟用、等待、派送、結算、停止等通知。通知失敗不改變已保存的結果。 |

主機在回合終止、佇列或引導變動、等待核准或答覆、寫入端釋放和命令提交後呼叫 `wake()`。協調器只為仍持有的授權或待處理指示定時重查執行權、舊輪、用量和重試期限。`activation()` 是程序內的即時觀察，可能暫時落後於日誌。`inspect()` 會另核對目前的修訂號和執行身分。

## 啟動語意

- 新協調器從 `disarmed` 開始。目標可保持 `active`，此時 `inspect()` 顯示 `active-disarmed`。`canArm()` 只表示協調器仍開啟。
- 聊天工具以 `arm(request)` 核對已提交的 `human` 來源。面板走 `armFromControl(request)`。兩者均要求目前目標為 `active`，會話、目標 ID、命令 ID 和生效後的修訂號相符。`create` 必須是修訂 1，`resume` 必須是 `expected.revision + 1`。主機重新核對模型和授權後，協調器再次讀取目前目標。
- 啟用紀錄綁定 `activationCommandId`、`runId`、目標 ID 和修訂號。已完成的啟用收到相同命令時不會再派工，也不會把執行權交給重開後的新程序。若命令已保存但啟用尚未完成，明確重送同一指示可在原設定及授權仍有效時補做一次。已有 `pendingActivation` 時沿用原 `runId`。
- 若舊輪已派送且尚未結清，先保存待處理指示並顯示 `waiting-for-prior-round`。舊輪結清後重新核對最新版本及執行身分，仍有效才啟用新輪次。較晚的暫停、停止或改題會使舊指示失效。

## 回合生命週期與持久化

`goalV3RunJournal(storage, root, sessionId, birth, assertWorkspace, options?)` 以 `update(builder)` 序列化追加快照。Desktop 的帳本位於 `stateRoot/goal-v3-runs/<workspaceKey>/<directoryId>/<birth>/session.vN.jsonl`，基本標頭為 `{kind:'ih-neo/goal-v3-run', schema:1, sessionId, birth}`。`goals-v3` 另存生命週期，`goals-v3/<workspaceKey>/<directoryId>/.meter` 保存每次模型嘗試與用量觀察。

1. **准入**　`active` 且執行權有效、沒有未結輪次、未達輪數或用量門檻、主機閒置且沒有優先輸入時，先保存 `admitting`，再由主機以固定命令 ID 提交 `admit-round`。成功後轉為 `reserved`。
2. **派送**　重新核對版本、目前輪次、用量、人類輸入及執行權。先保存 `dispatching`，核對 `authorize('admit')` 後才呼叫 `host.submit`。成功轉為 `dispatched`，呼叫拋錯則標為 `ambiguous`。同一張票不會重新送出。
3. **輸入**　`goalV3RoundInputId({sessionId, birth, goalId, revision, round})` 產生 `goal-v3-round:<sha256>`，與舊版 `goal-round:` 分開。主機從已核對的輪次推導 `{kind:'goal', goalId, revision, round}`。`goalV3RoundPrompt` 要求先讀取目標、核實成果，達標才用 `update_goal` 結案。[時間線](../apps/desktop/src/view.mjs)依已提交的來源顯示「繼續執行目標」。內部提示保留在原始日誌和模型上下文，畫面不會把它列為使用者訊息。
4. **結算**　已派送的回合須取得 `completed`、`cancelled`、`failed`、`interrupted` 或 `stopped` 的終態。主機核對原輪的已知用量，再以 `close-round` 關閉該輪。兩種記帳操作都不提升生命週期修訂號。用量全缺或部分缺漏可標記 `usagePending`，不把未知數值填成零。失敗、中斷或改向會停止原計畫，已核實的新接續指示仍可在舊輪結清後生效。
5. **輪數上限**　新目標預設無上限，`maxGoalRounds` 和 `rounds.remaining` 均為 `null`，`limitReached` 為 `false`。續輪提示只顯示目前輪次。使用者仍可隨時停止，完成、受阻及撤銷授權的規則也繼續生效。若已明訂上限或舊日誌記錄了上限，准入最後一輪時不會提前結案。最後一輪結算後，協調器在 `wake()` 重讀帳本與生命週期：同一目標及修訂仍為 `active`、沒有未結輪次且已達上限，就由 `store.finalizeRoundLimit` 寫入主機專用的 `blocked`、原因 `round-limit`，修訂號加一。這項結算不依賴是否仍啟用，也不必等候補帳，優先於重複缺證停派。成功的停止（`paused`）、`complete` 或明確的 `blocked`（包括第三輪的 `model-reported`）都不會被上限覆寫。
6. **重複缺證**　尚有可用輪次或無上限時，同一授權、同一修訂連續兩次因同一項檔案缺證被拒絕結案（不同輸入或不同工具請求，同一請求重播不算），自動輪可完成答覆與結算，之後不再派工。目標保持 `active`，修訂號不變；協調器顯示 `active-disarmed`，送出 `goal-v3/disarmed`（`verification-stalled`），並在執行帳本記下 `halted.code: GOAL_VERIFICATION_STALLED`、輪次與原因。缺證鍵不寫入帳本。這不是模型回報受阻，使用者仍可明確恢復。單純重讀或重開不授權續輪。
7. **Token 停止門檻**　`budgetTokens` 預設為 `null`。未設門檻時，單純缺少用量不阻止成功回合後的正常續輪。已設門檻且缺漏使達額與否無法判定時，保留有效授權並以 `usage-pending` 等待重查。已達門檻時解除啟用，回報 `GOAL_BUDGET_EXHAUSTED`，目標仍可保持 `active`。修改目標文字不會重設門檻。進行中的回合仍可能超額。

[原輪用量](../packages/local-session/src/goal-v3-usage.mjs)按會話出生摘要、目標、輪次、輸入、步驟和嘗試核對，涵蓋主代理的自動續輪。只有確定未送出的預留可解除。已驗收的目標可先結案。原目標 A 仍在時只補記已確認的正差額，重複收據不加帳，衝突保留待核。B 取代 A 後，可用 `store.usage(A)` 查 A 的歷史用量和超額，B 的已用量不會被 A 的帳目覆寫。若 B 接替尚未完成的 A，A 的晚到用量要從剩餘停止門檻扣回。補帳不重關舊輪，也不重新啟用目標。

## 生命週期權威與外部控制

- 生命週期以 `store` 為準。`edit`、`pause`、`resume`、`complete`、`blocked` 和 `clear` 都會推進修訂號。主機在等待核准後及實際派送前重查執行權。清除或更換目標時，協調器只要求取消自己持有的舊目標輸入，已獲外部接收的工作仍須追蹤原結果。
- 使用者停止建立目標的前景回合或正在執行的目標輪次時，`stop(inputId)` 會核對身分並嘗試保存主機 `pause`。未能確認停止時以 `hold` 暫停本機派工並顯示 `GOAL_STOP_UNCONFIRMED`。外部暫停或使執行中回合過期的編輯會觸發 `host.cancel`。
- 主機核實自動輪次身分後，使用[重複工具保護](../packages/local-session/src/tool-repetition.mjs)。原生唯讀工具連續三次取得完全相同的結果時提醒模型，連續五次時停止此輪並解除自動接續。正常等候仍在執行的隊友會重設計數，零等待輪詢不適用。經核實的純唯讀 PTC 重複執行時只提醒，比對時忽略執行編號。普通對話只提醒。參見[等候與重複呼叫測試](../packages/local-session/test/tool-repetition.test.mjs)。
- 中途修改由 `change` 沿用原回合交付，`effectiveOrigin` 只對仍持有派工權的執行者提供新修訂。模型替換目標時，先保存新目標並保留原輪的收尾權，原輪結束且仍有授權才派送後繼工作。清除會結束自動續輪。新指示、停止、暫停和撤權優先。重播相同指令不重複派送或注入修改。
- 自動輪次回報 `complete` 或 `blocked` 仍須符合[工具驗收條件](goal-v3-tools.md)。成功後不再開新輪。原回合的最後答覆仍經原執行者與授權檢查。取得終態後，`get_goal` 可以直接取回當次確認的結果，其他操作不會執行。若模型繼續提出工具請求，主機交回收據或未派送的原因，下一步只要求文字回答。已排隊但尚未開始的終止目標回合會被取消。
- 目標收據和回答分開核對。時間線的「繼續執行目標」橫條標記自動回合。若終態已保存但沒有最後回答，可從同一回合的正式收據還原提示，重開不會補送模型請求。明確按下停止時保留停止狀態。參見[桌面交付與程序中斷測試](../apps/desktop/test/goal-v3-delivery.desktop.test.mjs)。
- 聊天建立或恢復時，帳本記下 `originInputId` 和工具請求的 `originRequest`。促成該請求的插話已經生效，不會再次攔截首輪。原回合正常結束後，Desktop 核對請求之後才套用的人類引導及較晚排入的暫緩或繼續指示。新的停止或改向優先。進度查詢可獲答覆，原計畫暫緩。Team 通知、旁問和一般檢視不授予接續權。
- `paused` 目標只能由使用者透過控制列明確恢復。聊天中的明確接續指示只適用於仍相符的 `active` 或 `blocked` 目標。

## 重啟、崩潰與模糊派送

重開對話只讀回狀態。新程序不繼承 `ownedDispatches`，也不因存在 `pendingActivation` 自行啟用。`close()` 清除本機等待與啟用，等候協調流程結束。已送出的回合由主機負責關閉或取消。

- 先前的 `admitting` 或 `reserved` 尚無派送意圖。明確恢復後，已過期且已准入的舊輪以 `stale` 關閉，仍計入已開始輪數。後續工作按新版本准入。
- 舊輪已派送或結果未明時，先查原輸入。已終止便結算原輪。若仍在執行，新接續指示等待原結果，不另派同一工作。沒有可核對的輪次紀錄時，可能回報 `GOAL_ROUND_UNCONFIRMED` 或 `GOAL_DISPATCH_UNCONFIRMED`。
- 只有舊票仍在 `dispatching`、輸入為 `absent`、已有較新且有效的恢復指示，並由 `host.confirmUnsent` 在原寫入端確認沒有對應輸入或同目標同輪的准入紀錄，才可把舊輪結為 `not-submitted`，另准入新輪。這條路徑不適用於 `dispatched` 或 `ambiguous`。
- [重試日誌](../packages/local-session/src/retry-progress.mjs)保存已用次數、上限、最早重試時間和階段。原指示仍有效時，協調器在准入前等待首步期限，不消耗新輪次。跨輪接續還須核對原輪終態、使用者恢復命令、相同模型綁定及剩餘次數。`attempting` 未確認是否送出時不得再試。網路重試由模型層負責，協調器不重放整輪或工具批次。
- [一般聊天恢復](../apps/desktop/src/turn-recovery.mjs)會在新輸入需要時提供有長度限制的摘要。可依原操作參照或 `inputId` 用 `read_saved_output` 查回已保存的結果。已知未啟動和結果未知分開處理。可能受未決操作影響的工作先核對原收據，獨立提問仍可進行。草稿和休眠佇列不因查看或接續目標而送出。舊核准不能用於新操作。

## Desktop 人類 v3 目標控制

在符合條件的一般工作區，[輸入區](../apps/desktop/src/renderer.jsx)選取目標命令會補上 `/goal` 和空格。在空白草稿使用「＋ → 目標」或「工具 → 會話目標」也能填入前綴。送出 `/goal 目標文字` 就以目前的模型、推理強度和核准設定啟動。只送出 `/goal` 可查狀態或用法。已有未完成目標、權限未獲准或讀取失敗時保留原草稿。Git 提案和已在執行中的早期目標也使用同一個輸入框和目標列。提案修改的目的地保持不變。

[Desktop 主機](../apps/desktop/src/host.mjs)的兩個 RPC 均限目前開啟的會話。

- `goal-v3/read` 回傳 `supported`、`birth`、`seq`、`goal`、`ref`、`budget`、`rounds`、`activation` 和 `coordinator`，有待核對用量時另含 `usagePending`、`usage`。帶入原 `birth` 和 `goalId` 可查歷史用量。可建立的空白對話回 `preparable: true`、`birth: null`、`seq: 0`。其餘不存在或不合資格的會話回 `supported: false` 及 `missing`、`legacy` 或 `ineligible`。查閱不建立會話或派工。
- `goal-v3/control` 接受 `command`、會話 `birth` 和選填的 `start`。命令含 `type`、`commandId` 和 `expected`，支援 `create`、`edit`、`pause`、`resume`、`complete`、`blocked` 和 `clear`。主機指定 `actor:'user'`。空白對話以 `birth: null`、`command.expected: null`、`expectedSeq: 0` 提交首次建立。清除後重新建立時，控制列帶入目前的 `birth` 和 `expectedSeq`。過期引用或序號回 `GOAL_V3_STALE_GOAL`。相同命令 ID 與規範化內容只記一次，改動內容回 `GOAL_V3_COMMAND_CONFLICT`。
- `create` 和 `edit` 可設定 `objective`、`maxGoalRounds`、`budgetTokens`。使用者編輯時省略的欄位維持原值，明確傳入 `null` 可個別移除輪數或 Token 門檻。原已暫停或受阻的目標仍須明確恢復。`blocked` 需要 `blockedReason`，記為 `user-reported`。`complete` 可附 `evidence` 字串陣列。控制列在中斷後送出繼續指示時，會一併傳入對應的中斷紀錄供主機核對。
- 只有建立或恢復可帶 `start: {selection, mode:'workspace', approval}`。啟用摘要綁定會話出生摘要、命令 ID、模型設定、推理強度、路由指紋、模式和核准政策。`full-access` 還須核對目前視窗的授權。提交前驗證失敗不寫命令，提交後啟用失敗則保留原命令並回報 `activationFailed:true`。
- [控制列](../apps/desktop/src/GoalV3Dock.jsx)位於輸入框上方，可修改目標、清除、暫停或繼續。目標列的狀態和文字不接受點擊。執行者回報完成或受阻，主機核對並執行已設定的限制。受阻時保留恢復鍵。按下後重讀同一目標和修訂號，達限只提示原因，不會重設上限、取得新權限或派送工作。若另一個視窗正在清除舊目標，新的執行者會等候原輪停止，重新確認啟用身分和版本後才派送。等待時仍能暫停或清除新目標。表單保留開啟時的版本，回應遺失時可重用原命令 ID，收到 `goal-v3/changed` 後重讀。
- 完成後控制列自動隱藏。用 `/goal` 仍可查看完成詳情或建立新目標。`clear` 移除目前目標並停止後續派工，保留日誌、命令收據及原目標的用量紀錄。
- 受阻時，滑鼠移到目標文字可查看原因。`/goal` 顯示狀態、目標、輪數和受阻原因。用量留在用量紀錄，額外[診斷](../packages/local-session/src/goal-verification-diagnostic.mjs)留在主機收據與 `goal-v3/read`，控制列不顯示驗收表單。

## 已知限制

- 執行權變動靠主機事件、有限範圍的定時重查和操作前核對，沒有常駐的跨程序目標日誌監看器。
- 使用未提供 `accountUsage` 的自訂儲存介面時，協調器僅能記錄已知用量。已設門檻且用量未明時會解除啟用並回報 `GOAL_USAGE_UNCONFIRMED`。差額補帳需使用完整的工作區介面。
- [單會話搬移](../packages/local-session/src/relocation/inventory.mjs)只涵蓋符合規格的未綁定 `goals-v3` 生命週期日誌。另有[離線狀態日誌搬移](../packages/local-session/README.md#offline-bound-state-journal-migration-cli)，須分別指定 `goals-v3`、`goal-v3-runs`、`goal-v3-usage` 與相關重試日誌。搬移不授予執行權。

## 測試

- [協調器測試](../packages/local-session/test/goal-v3-coordinator.test.mjs)涵蓋舊輪結算、待處理啟用、停止、輪數、用量門檻及重試等待。[用量測試](../packages/local-session/test/goal-v3-usage.test.mjs)涵蓋部分缺漏、衝突、重播與跨目標補帳。
- [Desktop 回合](../apps/desktop/test/goal-v3-coordinator.test.mjs)、[控制列](../apps/desktop/test/goal-v3-dock.test.jsx)和[啟用重播](../apps/desktop/test/goal-activation-replay.test.mjs)核對控制流程。[跨程序測試](../apps/desktop/test/goal-takeover.test.mjs)檢查另一程序暫停後的核准與寫入。
- [新對話與清除](../apps/desktop/test/goal-live-control.test.mjs)、[建立前後的插話](../apps/desktop/test/goal-live-steering.test.mjs)及[短輪上限](../apps/desktop/test/goal-live-limit.test.mjs)涵蓋工作程序控制和停止原因。部分案例需要 `IH_AUDIT_GATEWAY`。短輪測試分別驗證：上限 1、2 時模型受阻回報遭拒，由主機按 `round-limit` 結案；上限 3 且每輪取得不同檔案收據時，第三輪可由模型回報 `model-reported`。兩種 `blocked` 在冷重開後都保留最後一輪的 `lastVerification`，與停派原因分列。上限 3 但連續缺同一收據則只跑兩輪，重開仍為 `active-disarmed`，不產生僅限 `blocked` 的 `lastVerification`。
- [工作程序重啟](../apps/desktop/test/goal-meter-restart.test.mjs)、[一般聊天中斷](../apps/desktop/test/interrupted-conversation.test.mjs)和[旁問恢復](../apps/desktop/test/side-recovery.test.mjs)有依賴 `IH_AUDIT_GATEWAY` 的案例。[模型重試](../packages/local-session/test/model-retry-recovery.test.mjs)另驗證退避與停止。測試使用受控替身，未涵蓋所有外部操作。
