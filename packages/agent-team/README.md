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

## 本地參考

- DSH `741a7ae1` 的 `packages/team/agent-team/src/task-graph.ts`、`task-board.ts:143–155` 和 `projection.ts:130–138` 提供依賴驗證、領取與連續修訂的參考。
- OpenCode `7dc1e4de` 的 `packages/core/src/session/subagent-job.ts:22–40` 和 `subagent-completion.ts:66–94` 區分中斷、明確取消與通知交付。
- Codex 0.177.4 `50c90d2e9294930c2a5ee77eb106498f1e2a096e` 的 `codex-rs/core/src/agent/control/completion.rs:28–81` 及 `agent/role.rs:48–81` 分離完成通知和角色設定。Neo 由主機提供路由與流程策略。
- 同版 Codex 的 `codex-rs/prompts/templates/review/rubric.md` 要求獨立核對差異並嚴格遵守輸出格式。Neo 的團隊審查只收判定、理由和主機提供的證據識別碼。
