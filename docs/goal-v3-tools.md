# 模型面向目標 v3 工具

[goal-v3-tools.mjs](../packages/local-session/src/goal-v3-tools.mjs) 透過 [sessionGoalV3](../packages/local-session/src/session-goal-v3.mjs) 讀寫目前目標。Desktop 已在符合條件的 schema 4 可寫工作區會話掛載 `get_goal`、`create_goal` 和 `update_goal`。匯入工廠或取得儲存介面不會自動註冊工具或啟動續輪。舊版 `goal-runner` 和 `goal-run-store` 使用各自的協定。

工具介面參考 [DSH 0.3.0-rc.3 `tool-goal`](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/goal/tool-goal/src/index.ts)、[DSH 工具目錄](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/docs/tool-catalog.md#deepseek-aidsh-tool-goal)、[DSH goal 服務](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/goal/goal/src/index.ts)。Neo 由主機核對授權、命令身分、完成證據和啟用狀態。

## 公開工廠

```js
import { goalV3Tools, sessionGoalV3 } from '@ih-neo/local-session'

const tools = goalV3Tools({
  sessionId, // 此 store 擁有的耐久會話 ID
  store, // sessionGoalV3(...) 或等價的 { state(), command(commandId, build) }
  originFor, // (inputId) => 執行當下已提交的 TurnOrigin | undefined（同步）
  activation, // 選填，主機提供的啟用介面
  canCreateGoal, // 清除後，核對輸入送出時的空目標序號或目前已完成目標的引用
  canResumeGoal, // 選填，按 inputId 和目前 ref 核對聊天接續指示
  evidenceSource, // 選填，由主機提供原始紀錄和唯讀查詢
  blockedAfterConsecutiveRounds: 3, // 預設 3，須為正安全整數
})
```

- 回傳凍結陣列，依序為 `get_goal`、`create_goal`、`update_goal` 三個 ordinary、非 deferred、`requiresLiveAdmission: true` 的工具。`get_goal.effect` 為 `read`，其餘為 `write`。
- `originFor` 必須在工具執行當下查詢目前活躍輸入的已提交來源（例如 `session.input(ctx.inputId)?.origin`），不可由模型參數、提示文字或快取推導。核心的 TurnOrigin 持久化與 live 讀取由 `packages/local-session/test/turn-origin.test.mjs` 驗證。
- `store` 須提供 `state()` 和 `command(commandId, build)`。`sessionGoalV3` 會在同一次序列化寫入中把目前狀態、命令查詢和已核對的歷史事件傳給 `build(view, lookup, events)`。歷史事件用於判斷證據是否仍屬同一要求。
- [Desktop 主機](../apps/desktop/src/host.mjs)提供 `canCreateGoal(inputId, afterClearSeq, currentRef?)`、`canResumeGoal(inputId, ref)` 和按原操作查詢的本機命令收據。[工作區執行端](../packages/local-session/src/index.mjs)組裝 `evidenceSource`，包含原會話日誌、工作區身分、子代理紀錄和可用的工作或程式收據。模型不能指定這些來源。
- 參數/選項無效（缺 store、缺 `originFor`、port 形狀不對、`blockedAfterConsecutiveRounds` 非正安全整數）在建立工廠時拋出 `TypeError`。

## 模型契約

### `get_goal()`

模型讀取 `result.goal.phase` 取得狀態。更新時，將 `result.goal.id` 傳給 `goal_id`，將 `result.goal.revision` 傳給 `revision`。自動輪給出的 ID 與修訂號採用更新工具的參數名稱。

無參數（`{}`）；任何欄位都會回 `GOAL_TOOL_INVALID_GET`。不查 `originFor`、不建立命令、不呼叫 port 的 arm/disarm。

- 沒有目標：`{goal:null}`（沒有 `activation` 欄位）。
- 有目標：緊湊 JSON `{"goal":{...},"activation":"armed"|"disarmed"}`，其中 `goal` 只有
  `id`、`revision`、`objective`、`phase`（v3 `status`：`active|paused|blocked|complete`）、`roundsStarted`、`maxGoalRounds`，以及僅在 blocked 時出現的 `blockedReason:{code,message}`。`maxGoalRounds: null` 表示無輪數上限。
- 不暴露 `budgetTokens`、`usedTokens`、`remainingTokens`、`budget`、`completion`、`roundsClosed`、`openRound`、`status`、`ref` 等內部或使用者專屬欄位。Token 預算是使用者專屬擴充；模型只從上述 `phase`／`activation` 與 `resume` 的明確錯誤理解執行資格。

### `create_goal(objective, max_goal_rounds?)`

- 只允許已提交來源為 `{kind:'human'}` 的 live 工具回合；缺失、`host`、`goal`、未知來源一律 `GOAL_TOOL_AUTHORITY_REQUIRED`，不追加。
- `objective` 必填，須為去除首尾空白後非空的字串。預設不設輪數上限或 Token 門檻。只有使用者明訂輪數上限時，模型才應傳入正安全整數 `max_goal_rounds`。其餘情況省略此欄位，若嚴格結構要求填數字則用 `0`。兩者都保存為 `maxGoalRounds: null`。工具不接受 Token 預算。
- 舊版已存入的正數上限繼續有效。以同一呼叫座標重送舊版省略上限的建立要求，只讀回原先保存的 256 輪設定，不重新啟用。若已改題或更換目標，工具仍顯示最新狀態。
- 已有未完成目標時回 `GOAL_TOOL_GOAL_EXISTS`。已完成目標可用精確引用替換，新目標 ID 為新命令 ID。曾清除目標的會話還須通過 `canCreateGoal`，確認此次輸入送出時已看到最近的清除序號或後繼目標的完成版本。無法核對時回 `GOAL_TOOL_STALE_REVISION`。未完成時可用 `update_goal` 按原引用調整或替換。
- 寫入前需有可用協調器。無啟用介面或 `canArm()` 不為真時回 `GOAL_ACTIVATION_UNAVAILABLE`，不建立目標。寫入成功後才嘗試啟用。若此時啟用失敗，保留已保存的目標，回傳 `disarmed` 和 `GOAL_TOOL_ACTIVATION_FAILED`。

### `update_goal(goal_id, revision, action, objective?, max_goal_rounds?, blocked_reason?)`

- `goal_id` 須是無首尾空白的精確字串，`revision` 須是正安全整數。可用的 `action` 有 `edit`、`replace`、`clear`、`pause`、`resume`、`complete` 和 `blocked`。
- 不接受模型提供的 `actor`、`commandId`、`command_id`、`expected`、`budgetTokens`、`budget_tokens` 等欄位。工具結構沒有 `evidence` 參數。解析器只在 `complete` 相容空陣列 `evidence: []`，與省略等效。非空陣列或其他自填證據一律拒絕。
- 先核對已宣告欄位的型別，再按動作決定哪些值生效。
  - `edit` 保留同一目標、輪次和已用額度。`replace` 以一筆命令換成新的非空 `objective` 和新的目標 ID，修訂從 1 開始。舊目標未完成時只承接剩餘限制，原已暫停則維持暫停。`clear` 回傳 `{goal:null}`，保留歷史，不記為完成。
  - `blocked` 必須提供非空的 `blocked_reason`。`clear` 和 `replace` 不接受新的輪數上限或受阻原因，`clear` 也不接受新的目標文字。
  - `edit` 時省略 `max_goal_rounds` 或傳入 `0` 都保留原上限。只有使用者明訂新上限時才傳入正安全整數。模型不能清除上限或修改 Token 門檻。`objective:''` 代表未提供新目標，純空白字串無效。若兩者皆無有效替換，回傳 `GOAL_TOOL_INVALID_UPDATE`。
  - `blocked` 以 `reason:{code:'model-reported', message:trimmed}` 寫入；不允許模型選其他 code 或 `round-limit`。`blocked_reason` 缺失、空字串或全空白為 `GOAL_TOOL_INVALID_UPDATE`。
  - `complete` 會核對主機提供的[原始證據](../packages/local-session/src/goal-v3-evidence.mjs)。確認後以 `actor:'model'` 保存主機整理的證據參照。必要證據不足時回 `GOAL_TOOL_VERIFICATION_REQUIRED`，不追加完成命令。

**完成範圍**　按同一會話、目標和最近一次實質改題追溯原人類要求、已准入的目標回合與已套用的人類插話。暫停、繼續、只調輪數或用量門檻時，原有的要求和收據仍須核對。換題後再改回相同文字也不沿用舊結果。

模型須按原要求與後續修訂逐項判斷成果是否達標。主機核對可從日誌及目前檔案驗證的事實。純問答可直接回答。明訂讀取多個檔案時，主機逐一核對清單中的檔案。要求修改或儲存具名檔案時，只有讀取紀錄仍不足以證明交付。工具收據只能證明相應操作及結果，模型仍須核對內容、測試範圍與使用者要求是否相符。

- 人類插話促成建立目標時，若主機證明舊寫入在該插話等待期間已於派送前取消，且新要求未涉及該檔案，該筆寫入不阻擋結案。結果未知的寫入仍須核對。
- 逐檔核對已授權操作的路徑、版本與內容摘要。目標文字本身不授予讀檔權。明示跨輪版本未變時，每個指定檔案都須在同一目標範圍的較早主回合和本回合分別讀取完整內容，且版本與摘要相符。建立目標的人類回合可提供基線。同輪重複、跨輪拼頁或寫入後只讀新版均不足以證明版本未變。一般讀檔不要求跨輪基線。
- 工作區檢查須覆蓋最終異動，時序與版本均須相符。只要求執行明確的測試命令並回報結果時，可核對該次執行的成功終態。背景工作要比對原呼叫及工作 ID，不能憑啟動回覆或 PID 驗收。未啟動、失敗、結果不明或舊版檢查均不能當成通過。
- 子代理結果按原指派、成員和子回合讀取。交付報告、納入目前目標和檢查結果分開顯示。
- 在同一段 `run_code` 中，模型可先等候 `read_file` 完成，再呼叫 `update_goal` 結案與 `get_goal` 回讀。主機按外層請求、工具位置和內層呼叫 ID 找到已保存的成功收據，並確認結果已通過驗證且送往本次程式。並行讀取可按不同次序結束，仍須核對完整頁面、版本與實際內容。程式自行輸出的文字或遭拒的過大結果不算讀檔收據。
- 同段程式若有檔案寫入、命令、工作派送等操作，須等外層提交後再另行結案。已確認只更新本機待辦的操作可在同段完成。
- 只有明訂由使用者驗收的目標才要求本人回覆。工作證據齊全後，原自動輪可回覆，協調器停止開新輪。使用者在同一對話明確表示「我確認這個目標已完成」或「我已驗收通過，請結案。謝謝」後，模型可提交完成。主機以 `evidenceSource.hasCurrentGoalRef` 核對送出時的目標和修訂號，只保留原始人類訊息的位置。「好」、「繼續」、否定、引文或舊版本訊息均不視為驗收。後續指示或當輪可能修改成果的操作會使該次同意失效。已確認未派送的操作不會使同意失效，也不能當作已完成的工作。

### 結果

成功結果的 `content` 是 `{goal:null}` 或 `{goal:{id,revision,objective,phase,roundsStarted,maxGoalRounds,blockedReason?},activation}`。一般讀取只在目標仍為 `active` 且啟用介面回報 `armed` 時顯示已啟用。`create` 或 `resume` 嘗試啟用時，`armed` 表示指示獲接受，仍可能等待舊輪結算。實際派送資格由[協調器](goal-v3-coordinator.md)重新核對。

拒絕結果包含 `errorCode` 和 `content`。驗證失敗不寫入新命令。若命令已保存而啟用失敗，`content` 仍含目標及 `activation:'disarmed'`。

### RC.12：從驗收失敗定位檔案回執

`update_goal` 結案時會按已記錄的版本回讀檔案。無法核實時仍回 `GOAL_TOOL_VERIFICATION_REQUIRED`，並指出第一個失敗項目。`File "…"` 是可安全顯示的指定檔案，`The requested file` 是已辨識但不顯示路徑的要求；`An unnamed file` 表示沒有對應的具名要求，不代表主機已判定它是暫存檔。名稱只出現在其他字串中時，不會公開該路徑。

例如 `An unnamed file is missing at readback (ENOENT). [child write assignment=18.… anchor=7.… index=2; version=3d579b2a5e91]`（範例省略錨點摘要）。`ENOENT` 只表示回讀時找不到，不能證明誰刪除或是否應刪除。`FILE_CHANGED` 會提示版本已變。提案讀取的 `FILE_NOT_FOUND` 和 `STALE_PROPOSAL` 分別對應這兩類。其他讀取錯誤只提示無法回讀，不轉述例外。內容摘要不符也會拒絕。

- `lead` 指主會話。`child` 要先在主會話核對 `assignment` 指向的原始指派或追問，再到對應子會話核對 `anchor`。錨點為原生日誌的修訂號和摘要。`write`、`read` 分別定位已提交的寫入、讀取；另有回讀時可並列。一般呼叫的 `callIndex` 從 0 起，已提交 `run_code` 的 `index` 和 `assignmentIndex` 為該結果中從 1 起算的內層位置。
- 同段程式內結案時，外層結果尚未提交。`requestAnchor`、`callIndex` 定位原生請求和外層呼叫，`partialIndex` 是主機當時已記錄的呼叫順序（從 1 起算）。若先在檢查所列版本回讀失敗且無法配對單檔操作，`check` 和從 0 起算的 `pinIndex` 只指向該檢查及其版本清單。`script-result` 仍是下節的特定轉換，不是原生寫入。
- `version` 只顯示預期版本的前 12 個十六進位字元。座標供有權限者核對原始紀錄，不授予讀權，不是模型可提交的證據。診斷不複製成員名稱、呼叫 ID、命令、檔案內容或原始例外。此格式用於工具拒絕結果；桌面的受阻摘要未必顯示這些細節。

一般工作區目前沒有可核實「這筆寫入已獲准刪除」的主機回執。即使所有指定檔案都已交付，其他成功寫入的草稿消失、不同名稱的成品、成功的 shell 退出或代理聲稱已清理，都不能免除原版本核對。只有同一路徑較晚且時序可確認的原生寫入能取代舊寫入，仍須通過適用的回讀和檢查。不應為了結案擅自復原或覆寫檔案。相同路徑和版本反覆無法核實時，沿用[續輪協調器](goal-v3-coordinator.md)的缺件保護：自動回合可先回報阻塞，結算後停止續輪，目標不會因此完成。

### RC.11：專案相對檔名和可核實的腳本成果

優先使用明確的工作區相對路徑。下列是獨立的人類目標範例，不是讓模型自行擴大驗收範圍的語法：

- `For Project, update README.en.md.`：只有一個明確指定的直接子倉庫時，可將單一短檔名綁到 `Project/README.en.md`。需要完整的 `find_files({query:"README.en.md"})`、唯一已索引子倉庫及實體目錄、根層無同名檔案、實際檔案收據和最終版本核對。明訂根層或有歧義時不要猜測或重寫目標。既有 AGENTS.md 指引核對仍分開處理。
- `Update Project/README.en.md via script: rc.10 -> rc.11` 或 `更新 Project/README.en.md 以腳本替換：rc.10 -> rc.11`：限定單一檔案和同一系列遞增的獨立 RC 版本字串（例如 rc.10 或完整的 0.2.2-neo-rc.10），驗收全檔逐字替換的結果，不推斷腳本作者或授權其他操作。只使用同一主回合、同一工作區內的三個先後區段：完整原生讀取（依版本續頁）→ 一次核准、前景成功的 Node 腳本呼叫（格式為 `node scripts/bump.mjs rc.10 rc.11 --write`；使用你自己的相對腳本路徑） → 再次完整讀取。請分成不同模型請求，不要在同一次 PTC 或同一組平行呼叫中完成。最後另行提交完成請求。
- 主機比對兩端的內容與版本，替換必須實際改變結果且沒有夾雜其他更動，再按目前版本重新讀取並核對雜湊。證據記為 `script-result`，保留前後的引用和雜湊，不把退出碼、stdout 或 Git 狀態偽裝成原生寫入。限每份內容 2 MiB，拒絕背景、未知、截斷或複合命令。一般更新要求、測試和驗收限制不因這個選項改變。多檔版本流程仍應分別保留適用的證據，不得當作單檔替換驗收。

**English.** Prefer workspace-relative paths. A single explicit human directive can bind a bare update target to one indexed direct project when there is no root conflict. The exact single-file script form above records a verified transformation, not a generic shell write. The lead must read the entire baseline, run one successful foreground Node script, and read the entire new version in separate requests in the same turn. The verifier independently checks the final on-disk bytes. Both operands must be standalone, increasing RC tokens of the same series, and the foreground command must be a relative Node script with those operands followed by `--write`. A successful exit alone is insufficient. This does not certify causation or allow unapproved commands.

## 執行時授權與 actor 映射

| 操作 | 允許來源 | 領域 actor | 備註 |
| --- | --- | --- | --- |
| `get_goal` | 任何 live 工具回合（含缺失來源） | 無命令 | 唯讀、無副作用、不查 `originFor` |
| `create_goal` | 僅 `{kind:'human'}` | `user` | 缺失／`host`／`goal`／未知來源拒絕 |
| `edit` | 使用者回合或執行中的本目標自動輪 | `model` | 只改目標文字。使用者回合明訂輪數時按原 `user` 控制處理。 |
| `clear`、`replace` | 使用者回合或執行中的本目標自動輪 | `model` | 需要原 ID 和修訂。自動輪完成交接後只可回讀和回覆。 |
| `pause` | 僅 `{kind:'human'}` | `user` | 不需中止自己的回合 |
| `resume` | 僅 `{kind:'human'}` | `user` | 可重新啟用 `active` 或恢復 `blocked`。Desktop 另核對明確的接續指示和送出時的版本。`paused` 須由使用者操作控制列。 |
| `complete` | `human` 或目前已准入的 `goal` 回合 | `model` | 兩種來源都要核對完成證據。桌面不提供手動結案按鈕。 |
| `blocked` | `human`，或 exact 目前 admitted goal round | `model` | 直接人類可立即回報；goal 來源需達輪數門檻 |

自動輪可自行調整、清除或替換目標，無需等待新提示。主機核對目前執行者、會話、目標、修訂與開放輪次。只擁有過去回合的來源標記不足以更動目標。面板編輯或模型同輪 `edit` 會更新實際控制版本，原始回合與用量身分維持不變。

查原因、實作、跑測試等步驟應放入待辦。完成單一步驟不表示已達整體要求。模型自主修改同一目標時，原本的交付條件與仍有效的證據保留。真正改變工作範圍的使用者指示優先。改寫目標本身不能免除明訂的驗收。

單純「繼續按原計劃執行」或查詢進度不會取消原本要求的檔案或測試。桌面與驗收使用同一組[操作意圖判斷](../packages/local-session/src/operator-stop.mjs)。[桌面整合案例](../apps/desktop/test/goal-active-steering.test.mjs)涵蓋插話、無插話、自動修改、面板直接改題及原回合結算。

主對話收到需要持續處理的新工作時，模型可以直接使用 `create_goal`。主機在這次人類請求的第一步提供簡短指引，並依實際掛載的工具提示直接呼叫或使用 PTC。模型根據整段需求判斷，無須特定語言或指令。查詢狀態、討論、單步操作、暫停及接續既有工作不應另開目標。

一個對話回合可以執行多次 `run_code`。若你需要分兩次回覆，主代理可以先建立目標、交付第一階段，再由主機接續。詳情中的自動回合數只計由主機啟動的回合。在原本人類回合便完成的工作會顯示「未另開自動回合」。

「要求核准」和「代我核准」會由主機核對以下內建操作，並記錄 `goal-control`。

- 主工作區已接納的新請求可以建立一個目標。前一項工作必須已結束，或在送出時已看見清除後的狀態。
- 在建立的同一個人類回合內，須有成功建立且啟動的收據，才可為相同 ID 和修訂號的目標回報 `complete`。
- 同一主對話可管理已確認版本的目標。已授權的自動輪可決定 `edit`、`clear` 或 `replace`，也可以回報 `complete` 或 `blocked`。完成證據與受阻條件仍會核對。

以上規則不適用於其他對話、Git 提案、同名替代工具、須逐次確認或重新評估的操作。恢復、修改限制與檔案、命令和網路操作仍依原核准模式執行。

## 阻塞門檻

`blockedAfterConsecutiveRounds` 預設為 3，須為正安全整數。自動回合在 `roundsStarted` 未達門檻時回報 `blocked`，會收到 `GOAL_TOOL_BLOCK_THRESHOLD`。直接人類回合不受此限。主機只核對已准入輪數，模型仍須在 `blocked_reason` 說明持續受阻的原因。

這個門檻與 `maxGoalRounds` 分開計算。上限一或兩輪時，即使模型不能自行回報受阻，主機仍可在最後一輪關閉後記錄 `round-limit`。若最後一輪曾拒絕結案，Desktop 可從[原生或程式化工具收據](../packages/local-session/test/goal-verification-diagnostic.test.mjs)另列最近一次驗收原因。

## 命令 ID、重試與過期 ref

- 命令 ID 只由不可變工具呼叫座標與 action 決定：
  `goal-tool-<action>-<hex>`，其中 `<hex>` 是 `SHA-256(JSON.stringify([GOAL_TOOL_COMMAND_DOMAIN, sessionId, inputId, start, request, callId, action]))`，`GOAL_TOOL_COMMAND_DOMAIN = 'ih-neo/goal-v3-tool/v1'`。`create` 的目標 `id` 就是該命令 ID。模型參數、actor、時間、隨機值都不參與。
- `ctx.inputId`／`start`／`request`／`callId` 缺失或無效（或 `ctx.sessionId` 有提供但不符）時：`GOAL_TOOL_DRIVER_REQUIRED`／`GOAL_TOOL_SESSION_MISMATCH`，不建立命令。`get_goal` 不建立命令，因此不要求座標。
- `store.command` 在同一寫入區段先查詢原命令。相同座標、動作與有效參數重送時回 `duplicate`，沿用原完成證據，不因後來的工作區狀態重寫驗收。工具輸出會重讀目前目標。改動已生效的參數會收到 `GOAL_TOOL_COMMAND_CONFLICT`，忽略欄位除外。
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

- 沒有啟用介面時，已有目標的讀取回報 `disarmed`。若介面缺失、`canArm()` 不為真或拋錯，原本可執行的建立或恢復命令會在寫入前收到 `GOAL_ACTIVATION_UNAVAILABLE`。目標已暫停或引用過期等情況仍回報相應的具體錯誤。
- 只有原命令生效後的目標 ID、修訂號與目前 `active` 目標完全相符，才會呼叫 `arm(request)`。回傳 `true` 表示指示獲接受。其他回傳值或例外會保留已提交狀態，回報 `disarmed` 和 `GOAL_TOOL_ACTIVATION_FAILED`。
- 完全相同的重試可補做未完成的啟用。協調器會沿用相同的待處理指示，已完成的啟用不會再派工。新程序不能透過重播已完成的命令取得執行權。查看實際狀態請用 `coordinator.inspect()` 或 `goal-v3/read`。
- `change(request, commit)` 以同一協調器處理確認過的修訂及交接。`get_goal` 只讀。模型在本輪清除或替換後，原輪可回讀剛提交的結果、交付最後文字。替換目標等舊輪結束才派送。
- Desktop 依工具的 `applied` 收據更新目標列，不以續輪狀態改變為前提。即使目標已受阻、未啟用，模型在一般人類回合修改或清除後，協調器仍透過 `host.notice` 通知該會話。若新修訂已即時啟用，沿用 `goal-v3/armed`；否則送出 `goal-v3/tool-applied`。工作台收到 `goal-v3/changed` 後重讀 `goal-v3/read`，不輪詢、不派送模型請求。讀取、重送同一命令、遭拒或未提交的操作不發工具變更通知；面板命令沿用原有通知。

## 穩定錯誤碼

| 錯誤碼 | 時機 |
| --- | --- |
| `GOAL_TOOL_AUTHORITY_REQUIRED` | 缺失／未知／host 來源；user-only action 由非 human 呼叫；complete/blocked 的 goal 來源 stale／不符目前 admitted round |
| `GOAL_TOOL_BLOCK_THRESHOLD` | goal 來源 blocked 但已核對 `roundsStarted < blockedAfterConsecutiveRounds` |
| `GOAL_TOOL_RESUME_PAUSED` | 模型嘗試恢復耐久 paused 目標（含無 port 時） |
| `GOAL_TOOL_CONTINUATION_REQUIRED` | Desktop 無法把本次輸入的明確接續意圖與送出時的目標版本配對 |
| `GOAL_TOOL_VERIFICATION_REQUIRED` | 必要檢查、檔案版本、收據或使用者驗收仍待核實 |
| `GOAL_TOOL_INVALID_GET` | `get_goal` 帶任何參數或非物件 |
| `GOAL_TOOL_INVALID_CREATE` | create 缺 objective／空白 objective／型別或範圍錯誤／未宣告欄位 |
| `GOAL_TOOL_INVALID_UPDATE` | 引用、動作或型別錯誤，不支援的欄位，編輯沒有有效替換，或受阻原因為空 |
| `GOAL_TOOL_DRIVER_REQUIRED` | 更動缺少有效 live 呼叫座標（inputId/start/request/callId） |
| `GOAL_TOOL_SESSION_MISMATCH` | ctx.sessionId 有提供但與注入 sessionId 不同 |
| `GOAL_TOOL_STALE_REVISION` | 更新時目標 ID 或修訂號過期，或建立時無法核對清除後的目標狀態 |
| `GOAL_TOOL_NOT_FOUND` | update 時沒有目前目標 |
| `GOAL_TOOL_GOAL_EXISTS` | 建立時已有未完成目標 |
| `GOAL_TOOL_GOAL_COMPLETE` | 對已完成目標 resume／再次終止等領域拒絕 |
| `GOAL_TOOL_INVALID_TRANSITION` | 領域不允許的轉移（例如 pause 非 active、edit 降低 cap 低於已開始輪數） |
| `GOAL_TOOL_ROUND_LIMIT` | resume 時已達 maxGoalRounds |
| `GOAL_TOOL_BUDGET_EXHAUSTED` | resume 時使用者設定的 token 預算已耗盡（訊息不暴露數值） |
| `GOAL_TOOL_USAGE_PENDING` | 已設 Token 門檻，待原始用量核對後才允許下一輪 |
| `GOAL_TOOL_COMMAND_CONFLICT` | 相同座標+action 重用但參數不同，或領域 command-conflict |
| `GOAL_TOOL_COMMAND_REJECTED` | 其他領域拒絕或 store 未提交 |
| `GOAL_ACTIVATION_UNAVAILABLE` | 無 port／`canArm()` 非真，create 或 resume 在任何寫入前拒絕（或重放時仍無法 arm） |
| `GOAL_TOOL_ACTIVATION_FAILED` | 耐久 create/resume 已提交，但 `arm(request)` 回傳非 true 或拋錯；結果 activation 為 disarmed |

已知的領域拒絕和工具驗證錯誤回傳結構化結果。驗收期間無法讀回收據或核對檔案時，回報驗收未完成。取消訊號及其他未處理的儲存錯誤仍交由呼叫端處理。

## 測試與限制

- [工具測試](../packages/local-session/test/goal-v3-tools.test.mjs)涵蓋來源、清除後建立、修訂號與門檻。[驗收測試](../packages/local-session/test/goal-v3-evidence.test.mjs)核對未執行、失敗、跨輪版本、背景命令及使用者驗收。[Team 與程式化工具整合測試](../packages/local-session/test/goal-v3-teammate-recovery.test.mjs)涵蓋建立回合留下雙檔基線、首個自動回合驗收、重開取回子代理結果及寫入提交順序。
- 自然語言辨識限於可識別的明示要求。純討論不強制執行檢查，這類目標可能沒有證據項目。主機無法判斷所有自由文字要求或報告內容的語意完整性。未注入 `evidenceSource` 時，能辨識為需要驗收的目標無法由工具完成。未提供事件歷史的自訂儲存介面只能核對目前修訂號的紀錄。
- 工具不直接取消回合。自動輪次在終止報告獲接受後仍可送出最後回覆。Desktop 的控制與恢復流程見[協調器](goal-v3-coordinator.md)，儲存和搬移界線見 [local-session README](../packages/local-session/README.md#會話目標-v3-持久化儲存adapter-與工作區接線)。CLI 未掛載這三個工具。

## 子專案與缺少收據

優先使用工作區相對路徑。裸 `AGENTS.md` 只有在人類指示明確綁定唯一專案、沒有彼此衝突的要求、根目錄沒有同名指引、`find_files` 的完整結果能確認唯一子倉庫，且有對應完整版本讀取時，才可能採認該子倉庫的指引。明確的根目錄要求、版本比較和寫入不適用。自動輪次再次因同一份檔案缺少讀寫收據而無法結案時，該次回覆仍可完成；完成結算後停止自動續輪而不是降低門檻。
