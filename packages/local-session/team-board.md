# Durable teammate task board

`team-board.mjs` 與 `team-board-tools.mjs` 把 `@ih-neo/agent-team` 的純即時共享任務板接上 local-session 的 durable feature journal 與模型工具。這一層沒有新的派工、排程、自動喚醒、檔案鎖或隊友生命週期；它只保存 canonical 任務事件並在 host 認證的 actor 下執行純領域轉換。

## 公開匯出

`@ih-neo/local-session` 入口新增：

- `TEAM_BOARD_JOURNAL_KIND = 'ih-neo/team-board'`
- `teamBoardJournalId(sessionId, birth)`
- `createTeamBoardService(storage, root, { sessionId, birth, config: { rootId, rootName?, rootSessionId?, maxTasks? }, authorize? })`
- `readTeamBoardPassive(root, { sessionId, birth, config })`
- `TEAM_BOARD_TOOL_NAMES = ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']`
- `createTeamBoardTools(service, { actor?, sessionId?, resolveAssignee? }?)`

`createTeamBoardService` 是同步工廠，只有 `read`／`state`／`list`／`get`／`transition` 非同步存取真實 `featureJournal`。回傳物件包含固定的 `rootActor`、`actorForMember({id,name})` 與 `sessionId`。`actorForMember` 只供 host 用實際 child member 建立 `lead:false` actor，拒絕 root id；`transition` 額外拒絕非 root actor 的 `lead:true` 與呼叫者自帶 `actor` 欄位，因此 model 或 child 不能靠參數取得 Lead 權限。Root actor 名稱由 `config.rootName` 固定（預設 `lead`），root 身分由 `config.rootId` 與 root `sessionId` 綁定。

`createTeamBoardService` 另接受選填 `onChanged(change)`；只有 journal append 成功後才以冷凍的 `{sessionId,birth,revision,event}` 呼叫。回呼失敗不會把已提交的轉換改成拒絕或重複寫入。`createTeamBoardTools(service, { onChanged? })` 也在工具成功轉換後提供對應觀察回呼，讓未在 service 建構時注入 callback 的 host 仍可觀察已提交變更。Observer 只作通知，不建立訂閱、不喚醒隊友、也不派送任務。

## 被動人類投影

`readTeamBoardPassive(root, {sessionId,birth,config})` 只以 `readFile` 讀取 `generationPath(root, teamBoardJournalId(sessionId,birth), COMMIT_LOG_GENERATION)`；檔案不存在回傳 `null`，不建立目錄、lock、journal、coordinator 或 mode。存在時驗證完整 commit chain、canonical header 與每列 pure event，再以純領域重建並回傳 `{revision,maxTasks,tasks}`，其中 `tasks` 是 canonical pure view（非 deleted，含 `id/title/details/status/ownerId/ownerName/blockedBy/writeScopes/revision/ready/writeScopeWarnings`）；任何非 canonical／損壞紀錄回傳 `TEAM_BOARD_JOURNAL_INVALID`。Desktop RPC `team-board/read {sessionId}` 由此產生安全投影 `{supported,enabled,revision,maxTasks,tasks,reasonCode?}`：Team mode 關閉為 `team-mode-disabled`，已開啟但未建立 journal 為 `board-missing`，損壞為 `board-invalid`（安全空任務，不拋出）；invalid／not-found／legacy／preset／唯讀為 `supported:false` 的 `invalid-session`／`not-found`／`unsupported-session`。`board-invalid` 仍保留 `supported:true,enabled:true` 以便 UI 顯示角色 alert 而非假裝空板。

桌面右側欄切換按鈕旁的專用 Neo 浮動面板（工具列 `模型工作能力` 切換）掛載 `TeamModeControl`、PTC 人類 opt-in `PtcModeControl` 與 compact 唯讀 `TeamBoardControl`。`TeamBoardControl` 是純唯讀人類投影，只有支援且已開啟 Team mode 時顯示，沒有新增、認領、完成或重新指派控制，也不改動 legacy `TeamPanel`。它訂閱 `team-board/changed`（只接受目前 session 與相符 birth）及 `teammates/mode/changed` 重新被動讀取，跟隨 sessionId／birth／view 物件更換（含 reopen），以 active flag 與 request sequence 丟棄過期回應；RPC 失敗或 `board-invalid` 以 `role="alert"` 顯示。UI 提供繁體中文、簡體中文、英文，顯示 read-only 描述、修訂、任務數／空狀態、狀態、擁有者、標題、詳情、依賴、寫入範圍與重疊警告；沒有任何人類編輯按鈕。`PtcModeControl` 只切換人類 durable PTC mode 並顯示 host 回報的 read-only／operator-enabled guarded-write 能力（詳見 [PTC host broker](../../docs/ptc-host-brokered.md)），不提供 board 或寫入核准控制。Recovery 控制不在此面板，也沒有目前 renderer UI。

## Journal 與重播

Journal id 為 `sha256(["ih-neo/team-board", sessionId, birth])`；與 `ih-neo/teammates`、`ih-neo/teammates-dispatch`、`ih-neo/teammates-actor`、`ih-neo/teammate-mode` 都分開。Header 為：

```js
{
  kind: 'ih-neo/team-board',
  schema: 1,
  sessionId,
  birth,
  rootId,
  rootName,
  config: { maxTasks },
}
```

每列只保存一個 canonical pure `TeamBoardEvent`（`{version,revision,command}`），不含 wrapper 或 host 欄位。讀取時逐列以純 `transitionTeamBoard` 重建，要求 revision 由 1 連續、事件與純轉換結果完全相等，且不接受重複列；非 canonical、未授權、版本或設定不符都回報 `TEAM_BOARD_JOURNAL_INVALID` 或 `FEATURE_JOURNAL_INVALID`。`transition(actor, command)` 在 commit-log writer 的單次 `change` 中讀取、驗證 actor、執行純 CAS 決策並只在 `applied` 時追加事件；stale／unauthorized／not-ready 等拒絕不寫入任何列。重新建立 service 讀取同一 journal 會得到完全相同的 state 與 events，不會重播成重複任務或重複事件。

## 模型工具

四個工具使用相對於 DSH 較精簡的 camelCase schema，`additionalProperties: false`，不接受 `actor`、`owner`、`ownerId`、`lead`、`grants` 或 expected board revision：

| 工具 | 參數 | 映射 |
| --- | --- | --- |
| `team_task_create` | `title`；選填 `details`、`dependsOn`、`writeScopes` | 注入固定 actor 與目前 board revision，送出 `create`；`dependsOn` 映射 `blockedBy`。 |
| `team_task_list` | 選填 `status`（`pending｜in_progress｜completed`） | 只讀非 deleted 視圖，可按現行狀態過濾，回傳 `{tasks, revision}`。 |
| `team_task_get` | `taskId` | 回傳最新視圖（包含 deleted 墓碑）與 board revision；不存在回報 `TEAM_BOARD_TASK_NOT_FOUND`。 |
| `team_task_update` | `taskId`、正整數 `expectedRevision`（任務目前 revision）、`action` 及該 action 專屬欄位 | 注入固定 actor 與目前 board revision，送出對應純指令；`set_dependencies` 用 `dependsOn`、`edit` 用 `title/details/writeScopes`、`reassign` 用 `assignee` 目標名稱／id。 |

`team_task_update` 支援 `claim`、`release`、`edit`、`set_dependencies`、`complete`、`reopen`、`delete`、`reassign`。`claim` 只會把目前 actor 設為擁有者；`reassign` 在執行前先確認固定 actor 是 Lead，再要求 host 的 `resolveAssignee` 把名稱／id 解析為現存非 dead 成員 identity；沒有 resolver、找不到成員或非 Lead 都不會把任意 owner 字串送入任務板。工具成功內容是 JSON `{kind:'applied', task, revision, eventRevision}`；純領域拒絕是 `errorCode:'TEAM_BOARD_REJECTED'` 加上 JSON `{kind:'rejected',code,reason}`；形狀錯誤、session mismatch、取消與 host actor 失敗使用各自的 `INVALID_TEAM_TASK_ARGUMENT`／`TEAM_BOARD_SESSION_MISMATCH`／`TEAM_BOARD_ABORTED`／`TEAM_BOARD_ACTOR_INVALID` 錯誤碼。

工具建立時固定 `{actor, sessionId}`；`execute` 也檢查 execution `ctx.sessionId` 必須等於綁定會話，故隊友只能在自己的 child session 內操作，root 工具也只能用於 root。Actor 與 Lead 狀態不來自模型 args。

## 整合

`createTeammatesService({..., taskBoard})` 可選注入同一個 durable task-board service：

- `service.taskBoard` 指向該 board；`service.boardTools` 是綁到固定 root actor 的四個工具。
- `createTeammateActorHost({..., taskBoard})` 在每次 launch live child 時，以實際 `effect.memberId`／`effect.name` 呼叫 `actorForMember`，為該 child 的 `operatorTools` 加入對應的四個工具；child session id 同時绑定到工具 context 檢查。
- 預設 child tool approval 只額外允許這四個 board 工具；純領域擁有權與 Lead 權限仍是最終授權。沒有注入 `taskBoard` 時 root 與 child 都不會取得 `team_task_*` 工具。
- Desktop `teammateServiceFor` 為每個 Team-mode service 建立位於 `.teammates-service/<birth>/board` 的 board service，並把五個隊友工具加四個任務工具一起掛到 root。Team mode 關閉時不建立 service，也就不提供任何 team_task 工具。

`team_task_*` 保留在 DSH 同名工具族；`reassign` 的 `assignee` 是主機解析的目前成員名稱或 id，不是 Session id 授權。沒有任務編輯 UI 面板、自動 claim／complete 或任務變更喚醒隊友；只有上述被動唯讀投影。`wait_agent` 不會因任務事件結束。舊有批次 `replayTeam`／`transitionTeam` 與 `@ih-neo/teammates` 純套件未改動。

## 驗證

`packages/local-session/test/team-board.test.mjs` 使用真實 disk commit-log，涵蓋 root create/list/get／墓碑／delete 後 ID 不重用、child claim、sibling 不能 complete、root reassign／complete／reopen、stale board/task CAS、重啟與 pure replay 完全一致、非 canonical journal fail closed、spoof actor／owner 拒絕、session mismatch、被動讀取不建立檔案、service／tool `onChanged` 只在 applied 後觸發，以及真實 `localWorkspace` child 透過 `team_task_update` claim 與 complete、model frame 看見四個工具。無 task-board 的 service 不暴露這些工具，live child model frame 也沒有 `team_task_*`。

Desktop 另有 `team-board-projection.test.mjs`（真實 Desktop host／workspace／local model server：預設被動讀取零檔案變更、Team mode 開啟但無 journal 的 `board-missing` 仍零建立、模型工具 create／claim 觸發 `team-board/changed`、被動 read 反映 durable tasks、重啟一致、損壞 journal 安全空投影、read-only／missing／invalid session 安全結果）、`team-board-control.test.mjs`（JSDOM + 三語系 + a11y + 空狀態 + 事件/session/birth/view 刷新 + foreign event 過濾 + 過期回應防護 + 讀取錯誤／無效 journal alert + 無編輯控制）及 `model-work-panel.test.mjs`（浮動面板只掛 Team mode + compact 唯讀任務板，無 PTC／recovery 呼叫或控制）。

仍有限制：UI 是人類唯讀投影，沒有任務新增／認領／重新指派控制或獨立設定頁；`resolveAssignee` 只從目前非 dead 隊友清單解析，不恢復已死亡歷史成員；任務事件不改寫隊友 ledger、不喚醒隊友，也不自動啟動回合。
