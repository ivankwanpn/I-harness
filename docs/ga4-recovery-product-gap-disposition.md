# GA4 recovery and product-gap disposition

日期：2026-12-18。**後續更新：operator nonterminal disposition 已於 `57d216126` 交付**（host-only `abandoned-unknown`、不偽造 terminal；真 Desktop RPC integration 通過）。**目前 UI 位置更正：** recovery 是 operator host API/diagnostics，沒有目前 renderer GUI；`TeamRecoveryControl` JSX 及 standalone component-level 測試保留，但不掛載於專用 Team 面板、Tools 選單、權限對話或 Todo 面板。下面第 1 節保留原始設計要求及當時交付記錄；未交付部分只剩新 journals 自動 relocation／retention。

## 1. Operator nonterminal quarantine disposition — 已交付 `57d216126`

### 交付後契約

- Pure host-only command `operator-abandon-quarantine`；member 保留 raw running／activeTurnId／recovery 作 audit，新增 immutable `disposition {outcome:'abandoned-unknown',code,turnId,operatorId,reason}`。唔會新增 `TeammateTurnReceipt`／completion answer／usage。
- Pending inbound mail／interrupt 明確 cancelled、wake cleared、planner 全部 suppress；root＋healthy direct parent 一次 host notice `operator-disposition`，不是 completion。Idle recipient notice 可能喚醒一個實際付費 turn，host 通知／保留的 component 文案明文警告；系統不自動重試 disposition。
- Late real terminal 只寫 `lateTerminalFact` audit，不清 disposition、不發 receipt/wake/completion；duplicate idempotent、conflict reject。
- Service host-stamps `operatorId:'desktop-window'`（channel label，不是強驗證自然人）；Desktop human RPC `teammates/quarantine/read`／`abandon` allowlist，Team-off passive read 可看 blocked，action same-birth service 無 parallel writer，reject spoof operator/outcome/receipt/usage／root／unknown／mismatch。
- Component-level `TeamRecoveryControl`（目前未掛載至 renderer）分 blocked 與 abandoned-unknown；顯示 operator、reason、code、turn、late fact；每 member 必須 checkbox＋reason，冇 clear-all／auto；警告 unknown side effects/tokens、可能已喚醒付費 turn。Operator 實際入口是 host-only `teammates/quarantine/read`／`abandon` RPC；目前沒有 GUI。
- Root/actor model tools 仍 exactly five，冇暴露 operator command；nested parent recipient selector implemented/tested but current protocol only root spawns，無 reachable nested transition integration。

### 原始設計要求（已滿足）

現況係刻意 fail closed：

- 真 started／ambiguous teammate 被 quarantine，member 保留 `status:'running'`、`activeTurnId`、`recovery:{code,turnId}` 作證據；planner 零 deliver／start／interrupt／launch，唔會再付費喚醒。
- 只有 exact active turn 的 host-attested terminal settlement 可以清除 marker、產生一次 truthful receipt/completion；wrong turn／duplicate／stale fail closed。
- listAgents／waitAgent 向 root model 暴露 blocked／recovery；wait targeted blocked 即時返回 timedOut:false／blockedAgents，避免乾等。
- 原始設計基線：當時 Desktop 冇 operator-facing blocked 清單／手動 disposition UI。後續已加 host RPC 及保留的 standalone JSX；目前 renderer 仍沒有 recovery GUI，operator 經 host API/diagnostics 使用，亦冇 CLI operator reconcile command。
- 不應以普通 `dispose`／cancel 假裝 unknown outcome：unknown 代表 provider／工具可能已產生外部副作用或帳務，唔可以捏造 completed／failed answer、usage 或 refund。

### 設計新契約前必須明確決定

若未來加 operator-only `operator-abandon-quarantine`，最起碼：

1. Actor 必須係 host-only human-authorized RPC，唔可是 model tool；operator identity／reason／exact recovery turnId／original code 要 immutable evidence。
2. 新增獨立 `abandoned-unknown` terminal 類別／member disposition，唔可以借用 `completed`／`failed` 或寫 fake TeammateTurnReceipt。unknown outcome、external cost／side effects remain unknown 要明示。
3. Pending inbound mail 要明確 cancelled／quarantine，唔可仍留在 planner 令新 turn 自動開始；wake／delivery intent 要清除但保留 audit。
4. Parent 收一次 truthfully `abandoned-unknown` notice（not task success completion），root model 唔可當答案；receipt／summary 唔可編造 usage。
5. Late real terminal 要 idempotent 保存 fact 但唔可覆寫 abandoned operator decision 或再次完成；history replay／old journals additive migration 要嚴格。
6. UI 要區分 blocked／abandoned-unknown、顯示 operator 決定原因、保留 Deny／不可一鍵清除全部；tests 要真 crash orphan→UI disposition→late terminal／restart／tamper／stale。

以上契約已按 additive host-only 設計落地；歷史決策係未完成設計／TDD 前不新增半套 API，最終 code／tests 見 `57d216126`。

## 2. Root-goal orphan integration — 安全替代保持隔離

- Teammate recovery 已覆蓋 child actor；root/main Desktop model 自身 crash 後未有同級 host quarantine／operator UI。
- 安全替代：root 會話自身中斷由 existing core `acknowledgeInterruptedTurn`／Desktop recovery 路徑處理；唔會自動當 teammate orphan 完成或喚醒 paid model。Goal v3 durable human dock 可讀／pause／edit／resume／complete／blocked；restart disarmed，不會因普通 reload 自動燒 token。
- 未宣稱 root-goal 與 teammate quarantine 同一狀態機。要跨兩者自動結算，需要 core interruption facts + goal coordinator + teammate ledger 邊界契約；未做前 operator 應先解決 blocked teammate／新 session，goal dock pause 保持 no automatic paid resume。

## 3. CLI goal 替代（實際可用命令）

CLI 已有可執行 goal lifecycle（現有 `ih-neo goal`，不是新命名 v3）：

```text
ih-neo goal status [--workspace DIR] [--session ID] [--lookup OPERATION_ID] [--json]
ih-neo goal create|change --objective TEXT --operation-id ID [--budget-tokens N|none] [--propose]
ih-neo goal run|resume --operation-id ID --model MODEL [--ih-profile PROFILE] [--effort LEVEL] [--propose] [--verify-node PATH] [--approval scoped|ask-all|ask-changes] [--events] [--json]
ih-neo goal pause|enable --operation-id ID [--json]
ih-neo goal complete --operation-id ID --evidence TEXT [--evidence TEXT ...] [--json]
```

- 呢個係 CLI/legacy operation-ID goal flow，與 Desktop Goal v3 revision-neutral durable coordinator **不同 protocol**；唔可以互相冒充。
- Desktop v3 明確 human 入口：Tools／goal dock 顯示狀態、pause／edit／resume／complete／blocked；真人 enabled auto-round 已真 DeepSeek 驗證（create→auto-round→complete）。CLI 用戶如要 v3 model auto-round，現階段用 Desktop；要 scripted/operation-ID 就用上面 CLI goal。此為明確可用替代，不加 v3 CLI CLI 名稱冒充等價。
- CLI 另有 `ih-neo team preview|start|list|status|resume|cancel` 及 legacy `workflow`，係 durable plan／batch orchestration，不是 Desktop live teammate service。

## 4. Durable journals relocation／retention

- Existing `ih-neo relocate [--source-home DIR --source-workspace DIR --session ID --workspace NEW_DIR --archive NEW_DIR]`／`relocate verify` 已存在，用於 session snapshot relocation；未驗證會搬新 feature journals（`.teammates-service`、`.teammates-mode`、`.ptc-mode`、state `ptc-runs`、goal-v3）或重寫絕對路徑 allowlist。
- 新 journals 保持原 state-root／session birth-keyed；operator 搬 home／workspace 前要保留原路徑或等候正式 allowlist migration。現時冇 UI／CLI retention／garbage collection；唔可以手動刪部分 journal 令 replay 半殘。
- 此項保持 **documented limitation／未有自動 relocation 支援**；唔算 completed migration feature。Journal integrity／replay／tamper tests exist，不能推論搬到新路徑仍正確授權。

## 5. GA4 判定

| 項目 | 狀態 |
| --- | --- |
| Operator nonterminal disposition + blocked human UI | **已交付 `57d216126`**：host-only abandoned-unknown、零假 terminal、真 Desktop RPC integration／restart／late audit／UI warnings |
| Root-goal orphan 整合 | safe isolation／Desktop no auto-resume as documented alternative；冇跨 state machine 自動結算 |
| CLI goal 可用替代 | 已存在 legacy operation-ID goal CLI＋Desktop v3 human dock；protocol 不同已明示 |
| 新 journals relocation／retention | 未支援；文件限制，不冒充 completed |
| Teammate truthful recovery／graceful shutdown | 已交付真 OS kill、passive prepass、root lifecycle、close drain；唔覆蓋 unknown-outcome operator disposition |
