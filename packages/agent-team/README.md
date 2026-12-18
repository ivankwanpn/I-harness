# @ih-neo/agent-team

主機用事件協調一組任務。套件同步計算可領取的任務、核對轉換、重播紀錄，沒有 I/O、輪詢、計時器、模型選擇或執行期依賴。支援 Node.js 24 ESM，工作區入口為 `src/index.ts`，發行入口為 `dist/index.js` 與 `dist/index.d.ts`。

## 主機接線

以下 ESM 範例用陣列模擬主機的條件寫入。任務、角色名稱、路由和數字都是這次執行的設定。兩次 `receipt` 代表主機已核實的 Job 回執。

```js
import { readyTasks, replayTeam, transitionTeam } from '@ih-neo/agent-team'

const teamId = 'docs-run-7'
const events = []
let state = replayTeam(teamId)

function commit(command) {
  const result = transitionTeam(state, command)
  if (result.kind !== 'applied') throw new Error(result.reason)
  // 正式主機以 (teamId, state.revision) 原子追加事件，衝突時丟棄這次決定並重播。
  if (events.length !== state.revision) throw new Error('stale writer')
  events.push(result.event)
  state = result.state
  return result.claim
}

commit({
  type: 'start',
  scope: 'docs', fingerprint: 'team-spec-12',
  roles: { author: 'propose', peer: 'review' },
  policy: { concurrency: 3, diagnosisAfter: 2, requireReview: true },
  tasks: [
    { id: 'edit', role: 'author', brief: '修正範例', files: ['guide.md'], dependsOn: [] },
    { id: 'check', role: 'peer', brief: '核對變更', files: ['guide.md'], dependsOn: ['edit'] },
  ],
})

const [next] = readyTasks(state)
const edit = commit({ type: 'claim', operationId: next.operationId, workerId: 'worker-a' })
// 只有成功寫入 claim 的主機能以 edit.operationId 派送一次 Job。

// 模擬重開。查回原 Job 的收據，不能從重播的 claimed 再次派送。
state = replayTeam(teamId, JSON.parse(JSON.stringify(events)))
const outstanding = state.tasks.find(task => task.status === 'claimed')
commit({
  type: 'receipt', operationId: outstanding.operationId, status: 'completed',
  evidence: 'proposal-17', proposedFiles: ['guide.md'],
})

const [check] = readyTasks(state)
const review = commit({ type: 'claim', operationId: check.operationId, workerId: 'worker-b' })
commit({
  type: 'receipt', operationId: review.operationId, status: 'completed',
  evidence: 'review-18', approved: true,
})
console.log(state.phase) // completed
```

## 公開契約

- `replayTeam(teamId, events?)` 從空白的 `idle` 或有序 JSON 事件建立唯讀 `TeamState`。使用每次執行唯一的 `teamId`。版本 1 事件包含 `teamId`、從 1 起連續的 `revision` 和 `command`。完全相同的重疊紀錄只算一次。跨團隊、缺號、衝突和無效轉換拋出 `TypeError`。只持久化事件，傳給函式的狀態用本套件回傳的投影。
- `readyTasks(state)` 按輸入順序傳回這批可同時領取的清單。只有依賴全為 `completed` 的待領任務才入選。清單為空也可能是等待、受阻或取消，請核對 `state.phase` 和各任務狀態。
- `transitionTeam(state, command)` 回傳 `{ kind: 'applied', event, state, claim }` 或 `{ kind: 'ignored' | 'rejected', reason }`。只有成功的 `claim` 指令帶非空的 `claim`。主機在事件、Job 回執或明確操作到達時呼叫，忽略和拒絕都不追加事件。型別 `TeamPlan`、`TeamPolicy`、`TeamPermission`、`TeamTask`、`TeamTaskState`、`TeamCommand`、`TeamReceipt`、`TeamEvent`、`TeamState` 和 `TeamTransition` 由同一入口匯出。

## 任務交接與獨立審查

`buildTeamHandoff({ rolePrompt, permission, dependencies, diagnosis? })` 同步回傳兩個字串。主機只把可信的角色設定傳入 `rolePrompt`。回傳的 `instructions` 保留角色原文並附上英文職責。`data` 是獨立的 JSON 字串，包含 `dependencies` 和有提供的 `diagnosis`。主機將它當作不可信的任務資料傳遞，不可拼入系統或角色提示。

每項依賴包含任務識別碼 `id`、證據識別碼 `evidence` 和既有結論或已核准供檢視的差異原文 `text`。兩種識別碼各自須唯一、非空，且不可含 ASCII 控制字元或首尾空白。`dependencies` 可以為空陣列。角色提示、依賴原文和選填診斷須為非空白的有效 Unicode 字串。交接保留完整內容及順序。

- `read` 和 `propose` 沿用既有輸出協議。提案仍須符合原有精確的 `edits` JSON 格式，不可附加審查欄位或說明。
- `review` 唯讀獨立核對原始需求、驗收條件和證據。證據缺漏、不足或矛盾時須拒絕。只回傳一個 JSON 物件，`verdict` 為 `"approve"` 或 `"reject"`，`summary` 用原始請求的語言說明理由，`evidence` 在兩種判定下都要逐一引用傳入的證據識別碼。

```js
import { buildTeamHandoff, parseTeamVerdict } from '@ih-neo/agent-team'

const dependencies = [{ id: 'edit', evidence: 'proposal-17', text: '-Teh guide\n+The guide' }]
const { instructions, data } = buildTeamHandoff({
  rolePrompt: 'Check the requested spelling correction.', permission: 'review', dependencies,
})
// 模擬收到完整審查回覆。預期識別碼來自主機交接時的紀錄。
const reply = '{"verdict":"approve","summary":"已修正指定拼字。","evidence":["proposal-17"]}'
const result = parseTeamVerdict(reply, dependencies.map(item => item.evidence))
```

`parseTeamVerdict(text, expected)` 回傳唯讀的 `{ verdict, summary, evidence }`。證據識別碼須與 `expected` 完全相符，每個恰好一次，順序不限。沒有傳入識別碼時使用 `[]`。多餘、缺失或重複欄位、空白摘要、未知或重複的識別碼都會拋出 `TypeError`。兩個函式都拒絕格式錯誤的輸入。

主機仍須核實證據、保存審查結果並另行提交回執。角色批准只表示團隊審查狀態，不授權任何操作。兩個函式都不改變團隊狀態。

## 計畫與權限

`start` 需要非空任務表、具名 `roles` 映射和主機指定的正安全整數 `policy.concurrency`。未提供 `diagnosisAfter` 時不設診斷門檻，未提供 `requireReview` 時不要求額外審查。簡單任務只需一個角色。空設定不啟動工作。任務 ID 不可重複，依賴不能缺漏、重複或成環，沒有總任務數上限。

角色名區分大小寫，須為非空、首尾無空白的有效 Unicode 字串。與 `agent-roles` 一致，拒絕 `__proto__`、控制字元、行分隔符和段落分隔符。

每個任務用 `scope` 和 `fingerprint` 綁定主機保存的路由或規格。可在 `start` 提供共同綁定，個別任務可成對覆蓋。兩者皆為非空識別字。主機驗證綁定與工作者身分，保留實際設定和模型選擇。

| 映射權限 | 主機可授予的操作 |
| --- | --- |
| `read` | 只能讀取 `files` 所選快照。空陣列只提供任務說明。 |
| `propose` | 只能對非空 `files` 中的檔案提出獨立建議。完成或部分完成時，`proposedFiles` 必須至少列出一個檔案，每個路徑都須與授權路徑完全相符。 |
| `review` | 唯讀核對相依結果。審查提案時 `files` 必須包含該提案的選取檔案。通過時要有 `approved: true`，否決時須回報 `status: 'rejected'` 並以非空白的 `evidence` 指向主機保存的否決意見。 |

開啟 `requireReview` 時，每個非審查任務都須列為至少一項審查的直接依賴。審查與其他工作的 `workerId` 在同一團隊不可混用，包含過去的嘗試。複核另一份審查也必須換人。所有任務完成才會進入 `completed`。希望某一步等待核准時，明列審查任務為該步的依賴。

`files` 使用以 `/` 分隔的明確相對檔名。套件拒絕絕對路徑、跳脫、重複與歧義名稱。排程以 NFC 正規化並忽略大小寫的路徑排除同時提案的衝突。主機確認實體檔案身分與授權，隔離快照，限制實際讀取和編輯，驗證並保存建議，決定何時套用。依賴關係不會擴大檔案權限。

## 回執和恢復

- `claim` 使用候選項的 `operationId` 和主機認證的 `workerId`，重新檢查容量、衝突及獨立性。每次嘗試限領一次。識別碼為團隊、綁定、任務 ID 和嘗試序號的穩定 SHA-256 摘要。主機以此鍵保存及核對 Job，完整結果留在主機，事件只記 `evidence` 等必要欄位。寫入或派送結果不確定時，保留原鍵對帳，禁止自動補送。
- `receipt` 只接納當次已領的工作。舊嘗試、重複和遲到的通知會忽略。完成與部分完成都需要非空的 `evidence` 參照。`unknown` 保留名額及檔案，直到同一操作收到確定回執。主機可將 Job 的 `incomplete`、`unconfirmed` 分別對應到 `partial`、`unknown`。只在確認工作已結束時回報終態。
- `failed`、`partial`、`stopped` 可由主機明確送出 `{ type: 'retry', operationId, diagnosis? }` 沿用原綁定重試。它準備新 ID，仍須另行領取。`failed` 和 `partial` 累計到 `diagnosisAfter` 後，`needsDiagnosis` 為真，必須附上主機核實的非空診斷證據參照 `diagnosis` 才會重置計數。更換工作者和重開不重置。`rejected`、`cancelled` 不能重試。
- `{ type: 'cancel' }` 結束整次排程，取消尚待領取及已領取的任務，保留已記錄的結果。主機負責停止及收尾實際 Job。取消後的通知不改寫團隊。沒有進行中或可領取任務且尚未全部完成時為 `blocked`。

## 更換同角色任務的綁定

主機確認新綁定與選取範圍後，送出 `{ type: 'retarget', role, operationIds, fingerprint, diagnosis? }`。只接受這些欄位。`operationIds` 須為非空、不重複的當前操作 ID 陣列，所有任務的角色都要與 `role` 完全相符。

主機應把新規格和這批原操作 ID 一起計入 `fingerprint`，讓切回同一規格也有新指紋。若新指紋與任一指定任務目前的指紋相同，或新 ID 會重用同次嘗試已替換的 ID，整批都會被拒絕。

- `pending` 只更新指紋並重算操作 ID。嘗試序號、失敗次數和診斷不變，尚未滿足的依賴仍須等待。
- 已確認停止的 `stopped`、`failed` 和 `partial` 以新指紋重試，嘗試序號加一並清空目前回執。任一項需要診斷時，主機須在本次指令附上涵蓋相關任務的 `diagnosis`。新診斷只套用到重試的任務，並重置其失敗次數。未提供時保留原診斷和計數。
- `claimed`、`unknown` 必須先由主機核實結束並提交確定回執。`completed`、`rejected`、`cancelled` 和查無對應任務的 ID 都會使整批被拒絕。

成功時 `transitionTeam` 只回傳一筆版本 1 事件，`claim` 為 `null`。主機寫入事件後另行領取新 ID，舊 ID 的遲到回執會被忽略。未選取的任務、原範圍、權限、檔案、依賴及歷次工作者紀錄都不變。

## 即時共享任務板（純領域）

同一個套件另提供即時共享任務板；它和上面的批次排程是**兩套獨立的資料模型與匯出**。`createTeamBoard`、`replayTeamBoard`、`transitionTeamBoard`、`getTeamBoardTask`、`listTeamBoardTasks` 不呼叫也不改變 `replayTeam`、`transitionTeam`、`readyTasks` 的狀態或規則。既有批次排程仍是主機依 Job 回執推進的計畫；新任務板只提供即時 agent tree 共用的任務、擁有權、依賴與唯讀投影，尚未接上主機、工具、模型、持久化或實際 agent 生命週期。

這一層只有純結構規則，沒有 I/O、計時器、儲存、派工或檔案鎖。主機必須認證目前存活的成員，並傳入 `TeamBoardActor`：

```ts
{ id: string, name?: string, lead?: boolean }
```

`id` 是授權用的身分；`lead: true` 才具有 Lead 權限；`name` 是選填顯示名稱。任何存活成員都可 create；讀取輔助函式不回傳授權判斷，主機只可讓存活成員呼叫。reassign 的 `assignee` 同樣是主機在即時子代理樹中解析出的可續跑成員 identity 物件，不是任意擁有者字串；領域只驗證形狀與 Lead 權限，無法自行驗證存活、可達性或冒充。所有指令的 `actor` 及 `assignee` 都應來自主機，不可直接信任模型輸入。

### 狀態與視圖

- `createTeamBoard({ maxTasks? })` 建立空投影：`{ version: 1, revision: 0, nextTaskNumber: 1, maxTasks, tasks: [] }`。`maxTasks` 是正安全整數，預設 256，只計算非 deleted 任務。每次成功的轉換令全域 `revision` 加一，事件也記錄轉換後的 revision。
- 任務 ID 固定為 `task-1`、`task-2`……，下一個編號只增不減，刪除後也絕不重用。`state.tasks` 按建立順序保存包括墓碑在內的全部任務；`listTeamBoardTasks(state)` 只回傳非 deleted 的視圖，`getTeamBoardTask(state, id)` 保留墓碑查詢，查無此任務回傳 `undefined`。視圖與狀態皆為冷凍的 JSON 相容資料。
- 每個任務有 `id`、從 1 起單調遞增的 `revision`、`title`、`status`、`blockedBy`、`writeScopes`，以及選填的 `details`、`ownerId`、`ownerName`。`status` 為 `pending | in_progress | completed | deleted`。標題與 details 會去除首尾空白；標題必須非空且不超過 200 個 UTF-16 碼元，details 不超過 16,384 個，且皆須為有效 Unicode。建立後可用 edit 更換；`details: null` 清除 details，省略則保留。
- `ownerId` 只用於擁有權判斷；`ownerName` 是 claim 或 reassign 當下捕獲的不可變顯示資料。之後 actor 改名、edit、setDependencies、complete、delete 都不改它；release、reopen 會一併清除兩個欄位，delete 則在墓碑保留當時的擁有者。沒有自動釋放擁有權。
- 視圖是對應任務加上 `ready` 與 `writeScopeWarnings`。`ready` 只在 `pending` 且所有 `blockedBy` 都存在並為 `completed` 時為真；in-progress 任務不是可領取狀態。derived 視圖不改變 durable 任務的 revision。

### 指令與 CAS

所有變更指令頂層都有 `actor` 與 `expectedRevision`；任務指令另有 `taskId` 與 `expectedTaskRevision`。`expectedRevision` 必須等於目前整張板的 `revision`，`expectedTaskRevision` 必須等於目前任務的 `revision`。成功回傳：

```ts
{ kind: 'applied', event, state, task }
```

`event` 為冷凍的 `{ version: 1, revision, command }`；`command` 是正規化後的指令（例如 trimmed 文字、去重後的路徑與明確的預設陣列）。`state` 是新投影，`task` 是本次新增或變更任務的 derived 視圖。拒絕回傳 `{ kind: 'rejected', code, reason }`，不產生事件也不改變任何狀態。格式錯誤的 state 會拋出 `TypeError`；格式錯誤的指令則是 `invalid-command`、`invalid-actor`、`invalid-title` 等具名拒絕，不會呼叫輸入物件上的 getter。

```ts
import { createTeamBoard, transitionTeamBoard, replayTeamBoard, listTeamBoardTasks } from '@ih-neo/agent-team'

const lead = { id: 'session-root', name: 'lead', lead: true }
const peer = { id: 'session-peer', name: 'reviewer' }
const events = []
let board = createTeamBoard({ maxTasks: 256 })

function apply(command) {
  const result = transitionTeamBoard(board, command)
  if (result.kind !== 'applied') throw new Error(`${result.code}: ${result.reason}`)
  events.push(result.event)
  board = result.state
  return result
}

apply({ type: 'create', actor: peer, expectedRevision: 0, title: '檢查 API', writeScopes: ['./src\\api\\'] })
apply({
  type: 'create', actor: peer, expectedRevision: 1, title: '整理文件',
  writeScopes: ['docs'], blockedBy: [],
})
const claimed = apply({ type: 'claim', actor: peer, taskId: 'task-1', expectedRevision: 2, expectedTaskRevision: 1 })
console.log(claimed.task.ownerId) // session-peer
apply({ type: 'complete', actor: peer, taskId: 'task-1', expectedRevision: 3, expectedTaskRevision: 2 })

const restored = replayTeamBoard(JSON.parse(JSON.stringify(events)))
console.log(listTeamBoardTasks(restored).map(task => [task.id, task.status, task.ready]))
// [['task-1', 'completed', false], ['task-2', 'pending', true]]
```

| `type` | 必要／選填欄位 | 權限、狀態與效果 |
| --- | --- | --- |
| `create` | `title`；選填 `details`、`blockedBy`（預設 `[]`）、`writeScopes`（預設 `[]`） | 任何有效成員。建立無擁有者的 `pending` 任務；檢查非 deleted 名額與依賴圖。 |
| `claim` | 無額外欄位 | 任何成員只能為自己領取。僅 `pending` 且依賴全 completed；設為 `in_progress`，以 actor 的 `id`/`name` 設定擁有者。不接受呼叫者提供擁有者欄位。 |
| `release` | 無額外欄位 | 擁有者或 Lead。僅 `in_progress`；回到 `pending` 並清除擁有者。 |
| `edit` | 至少一個：`title`、`details`（字串或 `null`）、`writeScopes`（`[]` 可清空） | 擁有者或 Lead；未刪除任務皆可。只改指定欄位，不影響擁有者、依賴或 revision 以外的欄位。 |
| `setDependencies` | `blockedBy`（必填陣列） | 擁有者或 Lead；未刪除任務皆可。拒絕重複、自依賴、缺漏、已刪除的依賴及任何環；新依賴只影響 derived readiness。 |
| `complete` | 無額外欄位 | 擁有者或 Lead。僅 `in_progress`，且目前所有依賴仍為 completed；保留擁有者。 |
| `reopen` | 無額外欄位 | 擁有者或 Lead。僅 `completed`；回到 `pending` 並清除擁有者，之後須重新符合 ready 才能 claim。 |
| `reassign` | `assignee`（主機解析的 identity 物件） | 僅 `actor.lead === true`。僅 `pending`/`in_progress` 且依賴全 completed；直接設為 `in_progress`，以 assignee 的 `id`/`name` 設定新擁有者（可為 Lead 自己或其他成員）。字串、格式錯誤或缺 `assignee` 一律拒絕。沒有獨立的 unassign 指令：in-progress 可用 `release`，pending 本來就無擁有者。 |
| `delete` | 無額外欄位 | 擁有者或 Lead；未刪除任務皆可。若有任何非 deleted 任務以它為依賴，回傳 `has-dependents`；否則標記 `deleted` 保留墓碑、擁有者與內容，並釋放 `maxTasks` 名額。以目前 revision 變更已刪除任務會回傳 `task-deleted`。 |

CAS 先檢查整板 revision，再檢查任務存在、任務 revision 與 deleted。主要拒絕碼為 `stale-revision`、`stale-task-revision`、`task-not-found`、`task-deleted`、`task-limit`、`task-id-exhausted`、`unauthorized`、`lead-required`、`already-claimed`、`invalid-transition`、`not-ready`、`has-dependents`、`missing-dependency`、`deleted-dependency`、`duplicate-dependency`、`self-dependency`、`dependency-cycle`，以及前述形狀錯誤碼；完整聯集為匯出的 `TeamBoardRejectionCode`。所有拒絕都不追加事件、不消耗任務編號也不改動舊投影。

### 依賴與重播

完成任務只更新 durable 狀態；其他任務的 `ready` 由目前依賴圖即時計算。刪除仍有非 deleted 依賴者的任務會被拒絕；已刪除或不存在的依賴永遠不算 completed，也不能被新增為依賴。若已完成的前置任務被 reopen，正在進行中的依賴任務不會被自動釋放，但在前置重新完成前不能 complete。上述規則避免刪除或重開依賴後，依賴者被意外視為可完成。

`replayTeamBoard(events?, { maxTasks? }?)` 只重建資料，不派工。事件 revision 必須由 1 連續遞增，每個指令必須在該歷史狀態下合法且 `expectedRevision` 相符；重複出現且內容完全相同的已套用事件只算一次。缺號、亂序、同 revision 衝突、版本或欄位錯誤、未授權或與歷史狀態不一致的指令皆拋出 `TypeError`。重播時應傳入與原紀錄相同的 `maxTasks`；省略時使用預設 256，較小的上限可能令原本合法的歷史被拒絕。狀態本身不含 journal，主機仍負責保存及原子追加事件。

### 寫入範圍重疊警告

`writeScopes` 只是協調提示，不是鎖，也不授予任何檔案寫入權。正規化會把 `\` 轉為 `/`、移除開頭的 `./` 片段及結尾斜線，拒絕空字串、絕對路徑、Windows 磁碟機前綴、空片段、`.`、`..`、控制字元與無效 Unicode；同一次指令內正規化後相同的範圍只保留第一個。比對區分大小寫，不做 Unicode 正規化；兩範圍完全相同，或其中一個是另一個的完整路徑片段前綴時視為重疊。例如 `src` 與 `src/api`、`src/a.ts` 與 `src` 重疊；`src/api` 與 `src/apix` 不重疊。

對每個 `pending` 或 `in_progress` 任務，`writeScopeWarnings` 按建立順序列出其他 `in_progress` 任務中範圍重疊者，每個其他任務最多一則 `write scopes overlap with task-N`。因此 pending 任務會警告執行中的重疊任務，兩個重疊的 in-progress 任務會互相警告；pending 與 pending 不互相警告，completed、deleted 任務一律沒有警告。claim、edit、complete、reopen、release、delete 都不會因重疊而受阻，警告只隨新投影重新計算，並可從 `getTeamBoardTask`、`listTeamBoardTasks` 或成功轉換的 `task` 視圖讀取。

## 本地參考

- DSH `741a7ae1` 的 `packages/team/agent-team/src/task-graph.ts`、`task-board.ts:143–155` 和 `projection.ts:130–138` 提供依賴驗證、領取與連續修訂的參考。
- 已安裝 DSH `0.3.0-rc.3` 的 `@deepseek-ai/dsh-agent-team`（`task-board.ts`、`task-view.ts`、`validation.ts`、`projection.ts`）及 `@deepseek-ai/dsh-tool-agent-team` README 作為即時共享任務板的語意參考：`task-N` 不重用、`maxTasks` 只計非刪除、擁有者或 Lead 權限、Lead 重新指派、墓碑、範圍重疊警告與嚴格投影驗證。Neo 版本另外把授權與 CAS 做成純函式、加入可重播事件 journal 與結構化拒絕碼，並要求 complete 時再次核對依賴不可被重開後略過。
- OpenCode `7dc1e4de` 的 `packages/core/src/session/subagent-job.ts:22–40` 和 `subagent-completion.ts:66–94` 區分中斷、明確取消與通知交付。
- Codex 0.177.4 `50c90d2e9294930c2a5ee77eb106498f1e2a096e` 的 `codex-rs/core/src/agent/control/completion.rs:28–81` 及 `agent/role.rs:48–81` 分離完成通知和角色設定。Neo 由主機提供路由與流程策略。
- 同版 Codex 的 `codex-rs/prompts/templates/review/rubric.md` 要求獨立核對差異並嚴格遵守輸出格式。Neo 的團隊審查只收判定、理由和主機提供的證據識別碼。
