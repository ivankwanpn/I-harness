# @ih-neo/local-session

## Offline bound state-journal migration (CLI)

`ih-neo relocate journals --source-home DIR --target-home DIR --journal <area>:<relativePath> [--journal ...]` invokes `migrateBoundStateJournals` for explicitly listed bound journals: state-scoped `ptc-runs` / `goal-v3-runs` / `goals-v3`; workspace modes `sessions/<workspaceKey>/.ptc-mode/<birth>` / `.teammates-mode/<birth>`; and explicit teammate-service roles `teammates-events` / `teammates-dispatch` (`sessions/<w>/.teammates-service/<birthPrefix>/ledger/<64hex journalId>`) and `teammates-actor` (`.../actors/<64hex bindingJournalId>`).

**Fresh migration requires explicit complete coverage.** Before any lease/staging/intent write, migration inventories ONLY the eight fixed-depth allowlisted on-disk production patterns under sourceRoot with no-follow `lstat` and shared binding/header parsing. Every owned bound journal (`binding.stateId === source.stateId`) must be in the explicit selection; otherwise `STATE_MIGRATION_INCOMPLETE_COVERAGE` lists exact missing locators plus CLI `--journal area:relativePath` additions (deterministic sorted, `.missing`). Valid legacy/unbound, foreign-`stateId` and out-of-shape entries are ignored; uncertain expected-shape candidates (unreadable, symlink/reparse, not directory/file, missing/empty generation, corrupt/unclassifiable header) fail closed `STATE_MIGRATION_COVERAGE_UNKNOWN` with `.path`/`.reason`. Only the expected generation file inside expected-shape owner dirs is inspected; sibling session logs/history, arbitrary dirs, board/locks and unlisted service subtrees are never scanned/copied. Inventory repeats under held source leases immediately before intent/revocation, aborting if a newly appeared owned journal is unselected. Scope is honestly limited to allowlisted on-disk roots; it cannot freeze brand-new raw/out-of-allowlist journal IDs written concurrently around offline assumptions. Legacy unbound journals remain refused when explicitly selected, never auto-adopted.

`ih-neo relocate journals-repair --source-home DIR --target-home DIR [--journal <area>:<relativePath> ...] [--apply]` is explicit **repair-forward for an already-partial completed migration** (`planStateJournalRepair` / `applyStateJournalRepair`): active target with same `stateId`, valid matching source revoked marker, no active source manifest and no pending intent. Default is a strictly read-only plan (no mutations to source/target roots; production reader validation uses a private OS-temp lock root removed afterwards, never lock/temp artifacts under either state root) that inventories owned bound source journals and classifies each `missing` / `already-present` / `conflict` / `ineligible` (optional `--journal` restricts to owned locators). **Already-cleaned retained source entries are distinguished from unexplained missing files:** when a source owner dir's expected generation file is absent (for example after explicit retention removed a verified duplicate leaving an empty owner dir) but the target has a valid bound journal at that owned identity, the target is validated with the full production reader stack (bound/ledger/goal readers, body/chain/rows) against target `stateId` under target-root/generation identity rechecks before it may be classified `already-present` with `reason:'source-retained'`, `retained:true`; it then does not block repairing other missing owned journals. A corrupt/truncated target body fails validation and is reported as `status:'conflict'`, `reason:'target-invalid'` (never `already-present`/`ok:true`; apply refuses `STATE_REPAIR_CONFLICT` with no false success). An unexplained missing source generation with no valid target is reported as a per-item `ineligible` reason `source-missing-generation` (never a whole-plan inventory throw blocking explicit Goal repair); fresh migration's strict inventory is unchanged. `--apply` requires explicit confirmation (`STATE_REPAIR_CONFIRM_TOKEN='apply-verified-journal-repair'`), re-plans, verifies source bytes and real production reader binding against the active target `stateId` under source writer leases, and creates exact verified missing bytes through atomic no-replace exclusive `mkdir(ownerDir)` + exclusive `open(generation,'wx',0o600)` write with strict fsync and identity/size/digest postverification. It never uses rename/replace over an existing target dir/file. On an in-process failure it cleans only its own identity-verified generation file and its own now-empty owner dir (`rmdir` non-recursive; never recursive/foreign deletion); an interrupted empty or incomplete target owner dir remains truthful on-disk state and is classified `target-invalid` conflict/ineligible by later plan/apply for manual resolution, never auto-deleted/overwritten. Already-present identical copies are idempotent; differing bytes or existing target paths refuse `STATE_REPAIR_CONFLICT` for manual resolution and are never overwritten/merged. Source stays revoked throughout; active target is never rolled back automatically. Multi-file apply is per-item, not all-or-nothing; interrupted/failed runs leave remaining missing journals repeatable. Portable Node path-based writes retain a check-to-use ancestor replacement TOCTOU window despite no-follow lstat/realpath/dev+ino identity rechecks; source writer leases coordinate only source journals, never target paths. Pending intent must be handled explicitly and blocks repair; recovery of an old partial intent with active incomplete target keeps `STATE_MIGRATION_PARTIAL_STATE` and directs manual review preserving source/target/intent evidence (no automatic deletion before explicit confirmation; only run repair after intent explicitly resolved by supported recovery/operator). Retention stays separate (`journals-retain` dry-run / explicit `--apply`) and is not run by repair. CLI `journals-repair --apply` prints the complete JSON receipt and exits nonzero when `receipt.ok !== true` (including `{ok:false,applied:true}` partial per-item failure).

Roots are absolute normalized state-root paths; target must be absent or empty; source manifest and bound headers are required. Success prints one JSON receipt `{ok,stateId,source,target,sourceRevoked,journals:[{area,relativePath,sha256,bytes}]}`; malformed usage fails `CLI_RELOCATE_JOURNAL_USAGE` with help and migration failures keep `STATE_MIGRATION_*` codes, nonzero exit, no success output or partial-publish claim. Legacy unbound journals are refused, never auto-adopted; offline only. See [state-root.md](state-root.md).

**Explicit retention cleanup:** `planStateJournalRetention` (read-only; production reader validation uses a private OS-temp lock root removed afterwards) and `applyStateJournalRetention` (explicit confirmation) / CLI `ih-neo relocate journals-retain ... [--apply]` default dry-run. Eligible only when target is active under matching revoked source marker and each explicit source bound generation is byte/size-identical to its target; `--apply` ordinary-unlinks only exact duplicated source generation files after fresh re-verification. **Retention blocks cleanup while any other state-owned bound target journal is missing/invalid:** the gate validates every owned target journal with the full production reader stack (body/chain/rows, bound/ledger/goal readers) against target `stateId` under target-root/generation identity checks, not only header/binding/digest. Any reader or inspect failure (e.g. valid-header Goal with corrupt body) makes the item pending-repair; plan truthfully marks otherwise-eligible explicit items `ineligible` with `reason:'pending-repair'`/`errorCode:'STATE_RETENTION_PENDING_REPAIR'` and `.pendingRepair`; per-item unsafe/mismatch reasons retain precedence; apply refuses (`STATE_RETENTION_PLAN_INELIGIBLE`) and deletes nothing until explicit repair-forward completes. This prevents removing a verified PTC source duplicate while an owned Goal journal is missing, invalid or body-corrupt off-target. Never deletes target, revoked marker, dirs or sibling logs; no age-based/automatic retention. Repeated apply reports already-retained idempotently.

**Writer lease coordination:** migration and retention `--apply` acquire exclusive native `acquireCommitLease` source writer leases for every selected journal in sorted path order before hashing/reverification/deletion, hold them through publish+source revocation or all unlinks, and release in finally. Existing Neo writers already hold kernel writer leases; a busy source fails closed `STATE_MIGRATION_SOURCE_BUSY` / `STATE_RETENTION_SOURCE_BUSY` with no target publish/partial deletion; retry after writer exits succeeds. Retention dry-run `planStateJournalRetention` remains read-only and acquires no locks. Raw writers ignoring leases are not protected; directory fsync/diagnostic crash-window limits remain.

**Crash-recoverable migration:** migration writes a strict durable source intent (`.ih-neo-state.migration-intent.json`) after fully validating sibling staging, then revokes the source manifest BEFORE renaming staging to target; at any crash checkpoint at most one active manifest exists. Retrying the same CLI/API after a crash auto-recovers (`recovered:true,recovery:'resumed'|'alreadyPublished'`), or rolls back source active with `STATE_MIGRATION_RECOVERED_ROLLBACK` when staging is corrupt/missing and target inactive. Old/partial durable intents that omit owned bound journals never resume: inactive target rolls source back with explicit incomplete-coverage diagnostic and `.missing`; active incomplete target fails `STATE_MIGRATION_PARTIAL_STATE` with `.missing`/`pendingIntent:true`/`manualReviewRequired:true`, preserving target/intent evidence and never returning `alreadyPublished` or deleting target. Its diagnostic requires manual review of the preserved pending intent, source and target (no automatic deletion before explicit confirmation); only after the pending intent is explicitly resolved by supported recovery or operator may `journals-repair` run (repair still refuses while any intent remains pending). Legacy both-active same-stateId without intent fails `RECOVERY_DUAL_ACTIVE`; exported `recoverStateJournalMigration` available. Directory fsync remains best effort.

## Computer Use host boundary（實驗性）

`local-session` 只靜態重新匯出 `@ih-neo/computer-use` 的政策符號（包含 `ALWAYS_SYSTEM_INPUT_METHODS`、`isSystemInputMethod`）及 `@ih-neo/computer-use-host` 的 `createComputerUseHost`、`createComputerUseInputGate`、`createComputerUseToolPackage`、錯誤類與工具清單，作為可注入主機邊界的公開契約。直接使用核心時 `beforeInput`／`requestSystemInput` 省略或回傳不確定結果已 fail-closed；`typeText`／`paste`／`scroll` 視為系統輸入，`sessionLocked !== false` 拒絕操作。匯入本身不建立 host、不呼叫 native／OS API、不註冊工具，也不會改變一般工作區會話。實際可用的唯一 production opt-in 是 CLI `ask --computer-use read`（TTY 同意、唯讀 `cua_observe`、預設關閉）；Desktop、持久授權、可輸入工具與截圖到模型尚未接線。Windows 原生 provider 現有唯讀環境探測與受控系統輸入的實驗能力，runtime 仍不啟用輸入。詳見 [computer-use-host README](../computer-use-host/README.md) 與 [computer-use-runtime README](../computer-use-runtime/README.md)。

在指定工作區組裝會話、模型、工具和持久化。可直接傳入 Neo 的 `TextModel`，也可選擇既有 IH 模型 client。持久化、設定與模型協議直接使用靜態匯入的 Neo `@ih-neo/*` 套件，不需要舊 Gateway 目錄或 `IH_NEO_RUNTIME`。

## 主機代理 PTC（D4c Phase 1，明確 opt-in）

**後續 F2 Desktop operator opt-in：** 預設仍然唯讀；operator 可用啟動環境 `IH_NEO_DESKTOP_PTC_WRITE_TOOLS=create_workspace_file,edit_workspace_file`（嚴格 canonical allowlist，壞值 startup fail-closed）明確開啟 guarded nested writes。仍須人類 durable PTC mode opt-in 及 normal Desktop approval card 逐次核准 exact nested call；nested approval non-repeatable、不存 remember grant、不建立虛假頂層 receipt，outer run_code 不 blanket。冇新增專用 PTC renderer UI。

`localWorkspace(directory, { ptc: { tools: ['get_tool_details', 'fixture_read'] }, toolPackages })` 是唯一會廣告 `run_code` 的 Phase 1 入口；未傳 `ptc` 時不掛載工具，也不載入 QuickJS runtime。允許清單只接受 `toolPackages` 明確宣告 `effect: 'read'` 且 `concurrencySafe: true` 的唯讀工具（不含 write/execute/MCP/CUA/secrets），加上既有的 `get_tool_details`；無效設定、不可用 runtime、動態 classifier 或非唯讀工具會 fail-closed。訪客程式在真實 `@ih-neo/ptc-quickjs` 的 QuickJS-ng WASM worker 中執行，`tools.*` 每次呼叫由 host broker 驗證參數並經 core `ToolContext.invokeNestedTool` 逐次套用正常審批政策；拒絕時目標 handler 不會執行，訪客收到可捕捉的 `denied` 錯誤。外層 `run_code` 的 `tool/result` 保存含 script digest、狀態、partial 與逐次 nested receipts 的 `ptc/run` JSON；重開工作區可只讀重播，不啟動 runtime 或 handler。`readRecordedPtcRun` 為純讀取器。預設限制刻意偏低，外層 timeout/cancel 會終止 worker、記錄 abandoned/partial 並忽略遲到結果。完整契約、限制與 Phase 1 未覆蓋範圍見[主機代理 PTC 切片](../../docs/ptc-host-brokered.md)。D4d 另提供可選 `ptcGate({ sessionId, birth, header })`（明確 `ptc` 設定仍為必要條件；gate 只認 literal `true`，其餘 fail-closed）與持久化 `ptcMode`（`ih-neo/ptc-mode`，預設關閉、被動讀取不建立檔案、只有人類 RPC 可切換）；Desktop 的人類 RPC、主機 gate 與真實 QuickJS E2E 見同一文件。目前 renderer 沒有 PTC 控制 UI；PTC 屬 operator host API/diagnostics。**F2 受控巢狀寫入（純程式化 host opt-in）**：只有 `ptc.writeTools` 明確列出且為真實內建 workspace 工具（`create_workspace_file`、`edit_workspace_file`，`effect: 'write'`、`confirmEachCall`）才會加入訪客 SDK；未設定或空陣列時行為與上述唯讀切片完全相同，任意 toolPackage 寫入、execute/MCP/CUA/動態工具或冒充內建名稱一律 `INVALID_PTC_TOOL`。真實寫入工具仍須由 host 經一般 `operatorTools`（例如 `ws.workspaceChatTools()`）掛載，core 的 live admission、toolFilter／角色 allowlist、當前審批政策與修訂及每次 `requestApproval` 均逐一重驗，外層 `run_code` 的批准不會成為巢狀寫入的通行證，也不快取跨呼叫批准；在正常 core 政策／host responder 允許（例如 full-access 或不另行詢問的 host responder）時巢狀呼叫沿用同一政策決定，PTC 不加繞道。排程器讓明確 `read`＋`concurrencySafe:true` 讀取有限度重疊，寫入與未知／未分類呼叫則是 FIFO 排他屏障：等待先前讀取全部完成、期間不讓後續讀取進入、依 admission 次序逐一提交；佇列中逾時／取消的寫入永不啟動。外層 durable `ptc/run` 每筆 receipt 另加 `handlerInvoked`／`started`：被屏障阻擋後逾時的寫入為 `dispatched:true`（已准入）、`abandoned`、`handlerInvoked:false`、`started:false` 且無檔案效果；已進入 handler 的寫入被逾時／取消則保留 partial 真相且不回滾。`ptc.writeTools` 只屬程式化 host API，**Desktop production `DESKTOP_PTC_OPTION` 維持唯讀、不暴露 writeTools，也沒有寫入審批 UI**；完整契約與 F2 測試證據見同一文件。

**F3 獨立 PTC 執行證據日誌（host 程式化 API）**：`localWorkspace` 為每個明確 opt-in 的 `run_code`（含唯讀及 F2 寫入）自動注入 recorder，於 runtime 結構化結束後、回傳外層結果前，把同一份 canonical `ptc/run`（含 exact nested calls）與 binding metadata 寫入獨立的 commit-log featureJournal `ih-neo/ptc-runs`（schema 1，header 綁 `sessionId`/`birth`；路徑 `<home>/ptc-runs/<workspaceKey>/<directoryId>/<birth>/…`）。公開 `createPtcRunJournal(storage, root, sessionId, birth, assertWorkspace)` 及 `ws.ptcRuns(sessionId, birth)` 提供 `append(record, metadata)`、`read(runId)`、`list()`、`replay(runId)`；binding 含 `inputId/start/request/callId`、`runId`、`scriptDigest/scriptBytes`、`descriptorDigest`、`tools`。只存 script digest/byte 數，不存 script 原文；nested args/outcomes 仍受 protocol 界限。append 經 featureJournal lease 序列化並先驗證全部舊 row：同一 `runId` 完全相同內容為 idempotent（不新增 row），不同內容則 `PTC_RUN_JOURNAL_CONFLICT`；畸形／tampered row、header 錯誤 birth/session 或壞 chain fail-closed（`PTC_RUN_JOURNAL_INVALID` / `FEATURE_JOURNAL_INVALID`）；`read/list/replay` 為純資料讀取，不啟動 runtime 或 handler。未建立 journal 的目錄與一般非 PTC 會話不產生 `ptc-runs` 檔案。若 recorder 拋錯、拒絕或回 false，外層結果為 `errorCode: 'PTC_RECORD_UNCONFIRMED'`，content 仍保留實際 runtime `ptc/run`（status/value/calls/partial）並加 `recording:{status:'unconfirmed',errorCode,message,runtimeErrorCode?}`，不會假裝已記錄或成功；成功寫入時外層內容不變，舊 `readRecordedPtcRun` replay 相容。此日誌是額外證據，不是交易／回滾；因在 runtime 執行後才 append，side effect 與日誌或外層結果提交之間仍有 crash window，`partial` 不會回滾檔案；本切片不加入 retention／rotation 或 relocation allowlist，Desktop 預設仍唯讀且不加 UI；operator startup env 明選後，F2 寫入經正常 approval card 逐次核准（post-rc4 branch enhancement）。完整契約、失敗語義與 F3 測試見[主機代理 PTC 切片](../../docs/ptc-host-brokered.md)。

一般前景會話的 host-fallback 工具探索預設廣告 `tool_search`（只搜尋目前授權 deferred catalog 的公開 metadata）和 always-nondeferred 的唯讀 `get_tool_details`。後者可查本回合已提供的工具（`available`）與獲准按需載入的工具（`deferred`）。查詢只傳回公開定義與參數格式，不會選取或執行工具。PTC 內的查詢仍只限原有的按需工具目錄。所選工具只在下一個模型請求加入 handler；未廣告的舊 `find_tools` 僅作隱藏輸入相容，既有 journal 不改寫。主機可在開啟工作區時注入 `toolDiscoveryProfile: 'mcp'`，廣告 `search_tools` 而非 `tool_search`；預設為 `canonical`，不從可變環境選擇。此為模型層 host fallback，不是 provider-native tool search wire，也未改動並行 body 執行或 PTC。詳見[工具探索命名與限制](../../docs/tool-discovery-invocation-standards.md)。

```js
import { localWorkspace, withResource } from '@ih-neo/local-session'

const workspace = await localWorkspace(project, { home })
await withResource(workspace, async ws => {
  const location = ws.location('demo')
  await withResource(await location.writer(false), async writer => {
    const active = await location.execute(writer, model)
    await withResource(active, async ({ session, submit }) => {
      await submit('one', '讀取專案說明')
      console.log((await session.settled('one')).status)
    })
  })
})
```

已開啟的會話可用 `await location.usage(reader)` 離線查閱模型用量。附屬帳本位於狀態目錄的 `usage/`，其識別包含主要會話的出生紀錄。

## 選取工作區前設定連線與價目

`openLocalSettings({ home })` 可在尚未選取專案時使用。開啟設定時不會掛載儲存服務。價目日誌使用靜態匯入的 Neo `@ih-neo/session-commit-log`，讀寫時才開啟，不會經舊 runtime 載入 `session-commit-log`，也不會開啟工作區或建立會話。設定與工作區分別透過 `storage` 公開同一個日誌模組；`openLocalSettings`、`localWorkspace`、`relocateNativeSession` 與 `verifyNativeRelocation` 另接受選用的 `storage` 相容模組覆寫，供測試注入故障而不改變 production 預設。

```js
import { openLocalSettings, withResource } from '@ih-neo/local-session'

const settings = await openLocalSettings({ home })
const directory = await withResource(settings, ({ providerSettings }) => providerSettings.list())
```

兩個入口沿用 `IH_NEO_HOME` 的預設值；不需要 `IH_NEO_RUNTIME`。`openRuntime` 保留可選舊參數僅作相容用途但會忽略，不 stat/realpath 任何目錄，也不呼叫注入的 legacy loader；`load(any)` 一律以 `RUNTIME_ENTRY_UNQUALIFIED` 拒絕。相同的狀態根目錄會得到相同的 `storageId`。連線設定檔的位置由 Neo `@ih-neo/provider-config` 的 `resolveSettingsPath()` 靜態解析（沿用 `IH_CONFIG_DIR`／`~/.i-harness/settings.json` 優先順序，不在匯入或解析時讀寫磁碟），主機可透過 `providerSettings.list()`、`change()` 和 `discover()` 管理連線。每次開啟都有獨立的 `load`，用完請呼叫 `await settings.close()` 或如上使用 `withResource`。

憑證 refs 與 Codex 訂閱帳戶已直接使用 Neo 套件：`catalog-transport.mjs`、`provider-settings.mjs`（僅移除連線專用金鑰時）、`video-model.mjs` 與 `web-credentials.mjs` 靜態匯入 `@ih-neo/credential-refs`；`coding-subscriptions.mjs` 靜態匯入 `@ih-neo/codex-subscription` 的 `createCodexManagement`。憑證檔維持在 `path.dirname(settingsPath)/credentials.json`，訂閱管理檔維持在 `coding-plans/openai-codex/management.json`。匯入本身不讀取磁碟，credential store 建立後呼叫方法才讀寫。

P4b 第一部分起，供應商設定路徑與 `llm` 設定讀寫由 Neo `@ih-neo/provider-config` 承接：`provider-settings.mjs` 直接使用 `ProviderConfigStore` 的 `load()`／`readObserved()`、`mutateLlm()`、`setLlm()` 與 `dropLegacyTuiProvider()`，不經舊 `settings` runtime 入口，也不使用 legacy `SettingsStore`／`mutateSection`；編輯模型與移除供應商在同一份 `settings.json` 上保留未知欄位、註解與 legacy `tui.providers` fallback，並維持鎖、revision／戳記衝突與金鑰回復語意。`model.mjs`、`coding-subscriptions.mjs`、`video-model.mjs`、`web-credentials.mjs` 只靜態呼叫 `resolveSettingsPath()`。P4b 第二部分起，production 的 provider runtime 改為 Neo `@ih-neo/model-runtime`：`model.mjs` 的 `profileRuntime` 委派 `model-runtime-host.mjs` 的 `createFileModelRuntime`（Neo provider-config／credential-refs／codex-subscription／fs-lock），以每個 host 共用的 Neo Codex adapter 避免每次操作重複建立，並在 host 關閉時釋放；`provider-settings.mjs` 的 create／credential／default／rename／edit-model／remove／discover、`coding-subscriptions.mjs`、`modelDirectory`、`selectModel` 全部走 Neo runtime。P5 第一 production 接線起，Chat（`openai-compatible`）改由 Neo `@ih-neo/model-openai-compatible` 承接：`model-runtime-host.mjs` 把 host 共用的 Neo `@ih-neo/http-transport` `systemFetch` 注入 `legacy-model-bridge.mjs` 的 profile builder，`model.mjs` 的 direct Chat 路由（`IH_NEO_PROTOCOL=chat` 預設）也直接把 `systemFetch` 注入 Neo adapter；adapter 要求顯式 fetch，不回退 global fetch，也不持有或關閉 transport（host 沿用既有 `closeSystemFetch()` 關閉點）。P5 Messages production 接線起，Messages（`anthropic-messages`）改由 Neo `@ih-neo/model-anthropic` 承接：`model-runtime-host.mjs` 把同一個 host 共用 Neo `systemFetch` 經 `legacy-model-bridge.mjs` profile builder 注入 `createAnthropicClient`，`model.mjs` 的 direct `messages` 路由（`IH_NEO_PROTOCOL=messages`）也直接把 `systemFetch` 注入 Neo adapter；builder 只映射 `AnthropicConfig` 接受欄位（`executionIdentity`／`apiKey`／`baseUrl`／`model`／`providerId`／`options`／`inputModalities`／`promptCache`／`headers`／`fetch`），不傳 Chat 專用的 `maxTokensField`／`usageInStream`。P5 Gemini production 接線起，Gemini（`gemini`）改由 Neo `@ih-neo/model-gemini` 承接：`model-runtime-host.mjs` 把同一個 host 共用 Neo `systemFetch` 經 `legacy-model-bridge.mjs` profile builder 注入 `createGeminiClient`，`model.mjs` 的 direct `gemini` 路由（`IH_NEO_PROTOCOL=gemini`）也直接把 `systemFetch` 注入 Neo adapter；builder 只映射 `GeminiConfig` 接受欄位（`executionIdentity`／`apiKey`／`baseUrl`／`model`／`providerId`／`options`／`inputModalities`／`promptCache`／`headers`／`fetch`），不傳 Chat 專用的 `maxTokensField`／`usageInStream`，`promptCache: { mode: 'off' }` 移除手動 `cachedContent`，`automatic` 不產生 cache key。`model.mjs` 的 production protocol 表結合 Neo Chat、Neo Messages、Neo Gemini、Neo Bedrock 與唯一剩下的 legacy `protocolAdapters.responses` 鍵（順序 chat、responses、messages、gemini、bedrock；預設 chat），direct 與 profile 都不再載入 `llm-openai-compatible`／`llm-anthropic`／`llm-gemini`／`llm-bedrock`；direct Chat 的 scoped promptCache 僅作用於 `chat`。`modelDirectory` launch protocol 與 `reasoning-protocols.json` 的 `anthropic-messages`／`gemini` 控制保留。`selectModel` 回傳的 `stream`／`prepare` facade 會先以 caller 原始 request 呼叫 `client.validateBeforeSnapshot?.(request)`，再套用合併後的 options（reasoningEffort／maxOutputTokens／load signal），因此頂層或巢狀 stateful getter 不會在快照前被 facade spread 觸發；此介面與 `legacy-model-bridge.mjs` 的外部 wrapper、`model-runtime` binding 都在快照前轉送 `validateBeforeSnapshot`，保留 Neo native producer witness 的 fail-closed 邊界。`legacy-model-bridge.mjs` 仍以自有 wrapper 保有 modelWait／retry（位於 Neo adapter 外），但不再載入任何 legacy adapter、不靜態匯入 `@i-harness/*`；Chat、Responses、Messages、Gemini 與 Bedrock 的最終 client 全部由 Neo adapters 直接承接。P5 Responses production 接線起，direct `responses` 路由（host `systemFetch`）與 profile `openai-responses` 都由 `@ih-neo/model-openai-responses` 承接：builder 映射 `apiKey`／`baseUrl`／`model`／`providerId`／`executionIdentity`／`options`／`inputModalities`／`codexSubscription`／`resolveCodexAuth`／`promptCache`／`headers`／host-injected `fetch`，runtime 建立的 Codex callback 每個物理請求與重複 prepared stream 即時解析，waiting／retry wrapper 留在 adapter 外，`validateBeforeSnapshot` 與 `executionIdentity` getter 保留，Responses 無 `dispose`。P5 Bedrock production 接線起，`bedrock` profile 只映射 `BedrockConfig` 欄位（`model`／`providerId`／`executionIdentity`／`options`／`inputModalities`／`region`／`profile`／`runtimeOptions`）並以真正 AWS SDK 建立 client，direct `bedrock` 路由也使用 Neo `createBedrockClient`，兩者都不注入 host `systemFetch`／不使用 global fetch；builder 同步轉送 `validateBeforeSnapshot`，builder 與 bridge waiting／retry wrapper 以不可變綁定屬性轉送 `dispose`。`selectModel` facade 為可 dispose client 提供 host-owned lifecycle：初始 owner 用於第一次操作，stream／prepared stream（含 `withOutputCap`、多次 stream、retry 最終結束）完成、error 或 abort 後自動 release 並 dispose；active stream／prepare 進行中的 `dispose()` 會等待完成後才 dispose 真正 SDK；後續操作建立新 owner、絕不重用已 disposed SDK；未串流 inspection／被 abandoned 的 prepared handle 由下一次操作 evict 或冪等不可變 `dispose()` 回收。model-work 背景 review／title／goal／permission（含 abort-before-launch／stage failure／jobs.start no-runner／duplicate）、workflows、automatic-summary configure／drive／resume（含 inspect error／abort）、foreground execute／submit／close、CLI 與桌面 route-proof／early-error callers 均明確 dispose。`model-runtime` binding 追蹤 in-flight stream、prepare reservation 與 rebuild generation：慢速 top-level prepare／reacquire 持有 reservation，退休或關閉期間絕不 yield 舊 generation，binding 關閉後回 `MODEL_CLIENT_DISPOSED`；partial metadata identity 下以穩定的 `routeIdentity`（排除 API-key 每次 resolve 隨機產生的 executionIdentity）保守驗證 region／profile／runtimeOptions／固定宣告身分，若完整 fingerprint 存在亦須一致，變更時先 dispose fresh client 再回 `MODEL_BINDING_CHANGED`。自訂 caller abort reason 正規化為固定安全 `AbortError`（`code ABORTED`）；平台 `DOMException` `AbortError` 保留 identity 以供 core 的 `controller.signal.reason` 辨識取消。呼叫端注入的 Bedrock runtime 永不 destroy。`context-reference.mjs` 的 Messages encoder 已改用 Neo `createAnthropicClient`（注入 `systemFetch`，只 prepare 不送出），Gemini encoder 也改用 Neo `createGeminiClient`（注入 `systemFetch`，baseUrl `…/v1beta` 正規化後 URL 與 legacy 相同，只 prepare 不送出）；參考 client 沿用主路由解析後的 reasoningEffort、輸出上限與 direct 快取策略（`off`／`automatic`），使非預設 effort／budget 的 reset reference 封包與主請求一致。舊 `provider-runtime/file`、`llm-openai`、`llm-openai-compatible`、`llm-anthropic`、`llm-gemini` 與 `llm-bedrock` 已從 runtimeEntries 移除並列入 `retiredEntryIds`（`load(...)` 會以 `RUNTIME_ENTRY_UNQUALIFIED` 拒絕，即使舊 gateway 目錄仍留有這些模組）；registry `entries` 為空、`debtCeiling` 0、`runtimeEntries`／`protocolAdapters` 為空，legacy runtime debt 為 **0**，production 不載入任何 legacy protocol adapter。依 baseline 來源重算的歷史閉包仍列舊 `llm-openai` 加 `llm-seam`／`core-session`／`http-transport`／`image-validation`／`token-meter`（共 **6 個舊元件**），但只是保留的 archived baseline／舊 gateway fixture 原始碼，未刪除、無 production caller，僅待 dormant P6 清理。P6 起始清理已移除 active `closeLegacyHttpTransport` 鉤子與 CLI／Desktop 呼叫點，關閉只呼叫 Neo `closeSystemFetch()`；`model-wire` 注入 HTTP abort 邊界保留平台 `DOMException` AbortError identity 供 core 取消辨識，自訂 reason 仍遮罩。fresh-like 空 gateway 驗證 `neo-responses-wiring`、retired、`ih-text-model`、`test/integration/subscription-cache` 與 Desktop package lifetime 不依賴舊 `@i-harness/*`。`context-reference.mjs` 對 Bedrock 不提供 encoder（僅 Messages／Gemini 為 stateless reference）。

使用相同 `home` 時，`settings.prices` 和 `workspace.prices` 共用 `home/settings` 下的價目。`await prices.read()` 回傳 `{ revision, catalog }`，尚未儲存價目時為 `{ revision: 0, catalog: [] }`。編輯前用 `prices.stamp(catalog)` 同步取得原價目的指紋，這一步不需載入服務。以下範例由主機提供 `editCatalog`，儲存時傳入原版本、修改後的價目和原指紋。

```js
await withResource(await openLocalSettings({ home }), async ({ prices }) => {
  const { revision, catalog } = await prices.read()
  const priceStamp = prices.stamp(catalog)
  const updated = await editCatalog(catalog)
  return prices.save(revision, updated, priceStamp)
})
```

儲存成功會回傳最新的 `{ revision, catalog }`。若版本或指紋已變更，重送與已儲存價目相同的內容會回傳現有結果，內容不同則回報 `PRICE_CATALOG_CHANGED`，請重新讀取並核對變更。收到 `PRICE_CATALOG_INVALID` 時，請檢查版本、模型路由與單價。

讀寫特定工作區的設定前，主機可用 `await workspace.assertWorkspace()` 確認原目錄身分。目錄已移除或遭替換時會回報 `WORKSPACE_CHANGED`，請重新選取工作區。裝置共用的價目不需要這項檢查。

## 工作區對話

`ws.passiveTeammateActivity(sessionId, birth, memberId, signal)` 可讀取已綁定子代理最近 100 次工具操作的名稱、狀態及檔案標籤。呼叫前由主機從目前對話的團隊清單核對成員身分。開啟這份紀錄不會建立寫入者、啟動子代理或再次提交任務。

對話分支會保留經核對的來源工作目錄能力。新的對話只沿用指定範圍內的歷史，原來的核准紀錄、執行中的工作和 Team 成員不會轉交。若需要獨立檔案，使用 `await ws.prepareWorktree(signal)` 預覽，由使用者確認後呼叫 `await plan.create(plan.digest, signal)`。將回傳的實體路徑及目錄身分交給普通工作區的開啟流程。這項選用操作只適用於有提交紀錄的 Git 根目錄。

主機以 `ws.location(id, { workspaceEdits: true })` 將對話綁定至使用者選取的實體工作目錄。普通資料夾、Git 專案和已檢出的工作樹使用同一入口。`isWorkspaceSession(header)` 核對工作目錄能力，主機仍須在使用者發起的回合核對輸入和授權，透過 `operatorTools` 提供 `ws.workspaceChatTools()`。寫入工具依核准模式直接建立或編輯文字檔。Git 檢閱與明確指定的隔離快照均為選用操作。

已完成回合的 `ws.turnChanges` 可在個別檔案標示 `restore: 'preview'` 或 `'restored'`。前者表示有足夠紀錄可嘗試核對。主機向 `ws.fileRestore.preview(sessionId, { birth, start, inputId, version, path }, signal)` 取得反向差異，只對完整且已由使用者核對的預覽呼叫 `ws.fileRestore.apply(sessionId, { ...request, digest }, signal)`。僅處理由此對話直接執行且有成功收據的檔案編輯。命令或外部編輯器的寫入不在範圍內。執行前會重新核對對話、工作目錄、歷次變更和磁碟版本。成功後另記復原收據，保留原對話與差異。若收到 `RESTORE_UNCONFIRMED`，請先檢查實際檔案。

`localWorkspace(directory, { managedCommands: true })` 是另一個明確的主機開關，預設關閉。開啟後 `ws.workspaceCommandTools()` 回傳凍結快照，內含獨立的 `run_command`（`effect: 'execute'`、`confirmEachCall: true`、`requiresLiveAdmission: true`）。命令不是 `workspaceChatTools()` 的寫入工具，主機必須只對實際獲授權的輸入提供；命令以 canonical workspace 為 cwd、使用 scrubbed environment、有限 tail 輸出及狀態目錄下的 private spill（原始輸出最多保留7日、32次執行，之後在下次執行前清理），逾時／取消會嘗試終止程序樹，未能確認時回報不確定。這不是 OS sandbox，核准只涵蓋該次呼叫。

## 工具產生的圖片

主機可在執行中的會話裡以 `await ws.publishToolImages(sessionId, payloads, signal)`（或匯出的 `publishToolImages(ws, sessionId, payloads, signal)`）保存可信工具產生的截圖或其他圖片。`payloads` 每項為 `{ mediaType, dataBase64, name? }` 或 `{ mediaType, bytes, name? }`（`bytes` 為 `Buffer`／`Uint8Array`）；驗證沿用使用者附件的 PNG／JPEG／WebP／GIF 解碼器、數量、大小、尺寸與名稱限制。它只接受目前持有原會話 writer 的 `execute` 執行期間，將位元組以 SHA-256 內容定址寫入該會話的 `.images` 目錄，回傳不可變的 `InputImage[]` 供工具的 `ToolOutput.images` 使用。模型無法指定檔案路徑；無效位元組、嵌入路徑或非使用中的會話分別以 `INVALID_IMAGE_ATTACHMENT`／`IMAGE_WRITER_REQUIRED` 拒絕。已提交工具結果的圖片會隨日誌重播，在模型步驟由同一圖片存放區載入；重開時的 `reconcile` 保留 `input/admitted` 與 `tool/result` 引用的檔案並清除未被引用的暫存圖片。分支歷史與唯讀搬移保留工具圖片的參照，不把模型輸入當成任意檔案存取。

## 多來源專案

主機可在 `localWorkspace` 注入 `lookupProject(owner)`，回傳同一儲存分區中已明確選取的專案 ID、主要資料夾 ID 與成員清單。新會話的 journal 固定當時核對到的來源，後續工具呼叫重新查詢有效的成員與目錄身分。未提供查詢函式、舊會話及受限預設角色沿用原本的單一來源行為。

- `ws.sources.list(header)` 回傳額外來源的可用狀態。模型使用 `list_project_sources` 取得可用 ID，實際寫入仍受當回合工具與核准模式限制。
- `ws.sources.resolve(header, sourceId)` 核對已選來源。一般工作區會話會在要求核准和實際寫入時分別確認來源。移除後重新加入的資料夾具有新的成員身分。
- `ws.projectDeliveries.forSource(sessionId, sourceId, expectedBirth)` 建立該來源的交付服務。以同一服務準備和確認預覽。收據與備份用來源及會話識別，真正寫入工作目錄時與該目錄的其他交付共用寫入鎖。

## 角色與分工

`workspace.teams` 組裝角色選擇、相依任務與獨立的模型工作。以 `models.read()` 取得工作區的 `revision`、`shared` 和 `byRole`。呼叫 `models.save(revision, { role, selection })` 只改一列。`role: null` 指共用預設，`selection: null` 移除該列的指定。新任務先看這次指定，再看角色、共用預設和主會話。明確指定的模型無法核對時，主機要求重新選擇。

在已取得互動授權的桌面回合，模型可以提出 `start_team` 唯讀分工。核准卡會列出收件模型、檔案版本及相依關係。主會話可繼續處理其他工作。結果只傳回原本的主代理，路由或收件回合有變時留在團隊紀錄。手動重試另計工作來源與用量，不會沿用第一次核准來發出新的整合請求。

設定偏好只影響新分工。已經開始的團隊可用 `previewModel` 核對改派範圍，再用 `changeModel` 提交。未派出的任務套用新選擇。執行中的操作由主代理逐項評估，沒有決定時繼續。確認原工作已停止且未產生未決結果，才會交給指定的新模型。中斷後由操作者核對工作狀態再恢復。

### 篩選同一批用量收據

`ws.usageStatistics(signal)` 保持原有全期報表。互動式工作台先呼叫 `ws.openUsageOverview(signal)`，再用同一個讀取函式切換日期、會話或連線。每次重新整理都重新開啟，離開頁面後釋放函式並取消其訊號。讀取不會派送模型工作。

```js
const read = await ws.openUsageOverview(signal)
const week = await read({ period: 7 })
const day = week.days.find(d => d.usage?.cacheMissTokens > 0)
if (day) {
  const daily = await read({ period: 7, date: day.day })
  const entry = daily.highestMisses[0]
  if (entry) {
    const page = await ws.usageRequests(entry.sessionId, {
      filter: { ...daily.filter, timeZone: daily.timeZone },
      receipt: entry.digest,
      expectedVersion: entry.expectedVersion,
      prices: 'configured',
    }, signal)
    console.log(page.rows[0].totals.cacheMiss)
  }
}
```

`period` 支援 7、14、30 或 `'all'`。選填 `sessionId`、`connection: { profile, protocol }` 與 `model`。選取模型時須同時指定連線，`null` 匹配未記錄的欄位。日期以本機收據記錄日為準。已提交但沒有時間的收據仍列入全期合計。

開啟明細時可傳入總覽的 `detailVersion` 作為 `expectedVersion`。收據或本機價目已改變時會回報 `USAGE_SNAPSHOT_CHANGED`，請重新讀取總覽。此版本值只供核對，沒有執行或改寫會話的權限。

第一次建立用 `writer(false)`，續用既有會話先以 `read` 觀察再用 `writer(true)`。主機可在 `toolPackages` 提供已審查的套件。可用工具的描述在 admission 時決定，外掛服務在核準後的首次實際呼叫才掛載。選用 `timeoutMs` 的工具會收到獨立的操作訊號，詳見[期限、收據與恢復](../../docs/foreground-tool-deadlines.md)。

`ws.diagnostics(id)` 從選定工作區的已提交文字會話建立可分享的[診斷報告](../../docs/session-diagnostics.md)。冷讀不開啟 writer，不要求工具或模型執行。

## 會話目標 v3 持久化儲存（adapter 與工作區接線）

公開入口匯出 `sessionGoalV3(storage, root, sessionId, birth, assertWorkspace)` 與 `SESSION_GOAL_V3_JOURNAL_KIND`（`'ih-neo/session-goal-v3'`）。這是純領域 `@ih-neo/session-goal` lifecycle v3 的持久化 adapter，現已由 `localWorkspace` 提供受工作區約束的 host-only port（見下節），但**尚未**接入 `ws.goal`、`goalFor`、`goal-runner`／`goal-run-store`、模型工具目錄、Desktop／renderer 或自動續做；舊有 v1/v2 日誌與行為不變，也沒有舊目標的自動遷移。

主機以獨立儲存根目錄建立 store，例如 `path.join(stateRoot, 'goals-v3', workspaceKey, directoryId)`，與舊版 `goals` 目錄分開，並沿用原本的 `storage`、工作區 `assertWorkspace` 與會話出生摘要。日誌標頭固定為 `{ kind: 'ih-neo/session-goal-v3', schema: 1, sessionId, birth }`；每個 payload 只能是純領域接受且規範化後的 `GoalEventV3`。即使兩個格式被錯放到同一路徑，標頭或列驗證也會 fail closed，不會誤讀。

```js
const goals = sessionGoalV3(storage, goalV3Root, sessionId, birth, assertWorkspace)

const created = await goals.apply({
  type: 'create', actor: 'user', commandId: 'goal-1', expected: null,
  objective: 'Ship the reviewed workflow', maxGoalRounds: 2, budgetTokens: 1000,
})
if (created.status === 'applied') console.log(created.seq, created.goal.ref, created.event)

const state = await goals.state() // { sessionId, goal, seq, budget, rounds }
```

- `read()`：回傳目前 `SessionGoalV3` 或 `null`，不建立任何檔案。
- `state()`：回傳 `{ sessionId, goal, seq, budget, rounds }`。`goal` 是純領域狀態（空日誌為 `null`）；`seq` 是已接受命令的日誌序號；`budget`／`rounds` 分別由 `goalBudgetStateV3`／`goalRoundStateV3` 計算，空日誌為 `null`。
- `lookup(commandId)`：回傳已儲存的規範化 `GoalCommandV3`，找不到為 `null`。
- `apply(command)`：提交一個呼叫端完整提供、主機已證實的命令；store 不補寫 `actor`、`commandId` 或 `expected`，直接交由領域驗證與轉移。
- `command(commandId, build)`：在序列化寫入區段內以 `build(view, lookup)` 建構命令，`view` 與 `state()` 同形，`lookup(id)` 查詢原始命令。回傳 `undefined` 代表 no-op（整體回傳 `null`）；回傳命令的 `commandId` 必須等於第一個參數，否則以 `INVALID_GOAL_COMMAND` 拒絕。需要冪等重試的 builder 應先 `lookup(commandId)` 取得原命令再回傳。
- `finalizeRoundLimit(commandId)`：選用的明確主機輔助方法。呼叫端提供主機配置的 `commandId`；日誌不因讀取或任何隱藏時機自動阻擋。時機未到回傳 `null`；時機到時以 `goalRoundLimitBlockV3` 產生 canonical `blocked { code: 'round-limit' }` 命令並套用。重試自己已儲存的 round-limit block 會回傳相同的 `duplicate` 結果。

`apply`／`command`／`finalizeRoundLimit` 成功時回傳 `{ status, commandId, seq, revision, event, goal, budget, rounds }`，其中 `status` 為 `'applied'` 或 `'duplicate'`，`revision` 是該命令生效後的生命週期修訂號（`goal.ref.revision`），`event` 是實際持久化的 `GoalEventV3`。完全相同的命令（以領域規範化後的內容比較，例如目標文字去除首尾空白、預設 `maxGoalRounds`）重送回傳與第一次相同的結果，僅 `status` 變成 `'duplicate'`，不追加列；此結果描述**原命令當時**的 `seq`、`goal`、`budget`、`rounds`，即使之後已有更新命令；要讀目前狀態請呼叫 `state()`／`read()`。相同 `commandId` 但規範化內容不同、`stale-ref` 或其他領域拒絕都不追加列，並拋出 `code: 'GOAL_V3_COMMAND_REJECTED'`、`reason` 為領域拒絕代碼（例如 `command-conflict`、`stale-ref`、`round-limit`、`invalid-command`）。命令格式／ID 不符合時拋出 `INVALID_GOAL_COMMAND`。

每次寫入都經 `featureJournal.change` 的原生 writer 租約序列化，並在鎖內重新載入列；並行提交同一命令只會有一列，並行提交相同 `expected` 的不同命令只有一個成功，其餘得到 `stale-ref`。`record-usage`、`admit-round`、`close-round` 是主機命令，追加事件並推進 `seq`，但不改變生命週期 `revision`；生命週期修訂號只會因 `create`、`edit`、`pause`、`resume`、`complete`、`blocked` 改變。呼叫端應在主機層確認 `actor: 'user'` 的人類授權與 `actor: 'model'` 的目前目標回合；adapter 只執行領域的結構性檢查。

重播時先由 `replaySessionGoalV3` 驗證版本 3 信封、會話、命令、序號鏈與轉移，再逐步以 `transitionSessionGoalV3` 重建並要求每個事件與持久化列完全相等；重複列、混合舊版事件、額外／非規範欄位、亂序、篡改或錯誤會話都以 `GOAL_V3_JOURNAL_INVALID` fail closed。標頭不符、payload 形狀錯誤或寫入前工作區已變更分別沿用 `FEATURE_JOURNAL_INVALID`／`assertWorkspace` 的 `WORKSPACE_CHANGED`，且不追加列。已提交但回應遺失時，以相同命令與 `commandId` 重試會回傳原結果且不重複追加；若外部副作用需要去重，仍由主機負責。

`goals-v3` 已加入原生會話搬移（relocation）的明確允許清單：只複製 `goals-v3/<workspaceKey>/<directoryId>/<birth>/session.vN.jsonl`，header 必須精確符合 v3 格式且每列都通過 canonical v3 重播；搬移只把 header 的 `birth`（及位置）重綁到新會話出生摘要，事件列內容完全不改。舊 `goals`（`session-goal`）仍走自己的 allowlist，兩者不混合；錯置、混合、竄改、錯誤 header 或目錄外檔案會在封存與發佈前以 `TRANSFER_STATE_MISMATCH`／`TRANSFER_UNSUPPORTED_STATE` 拒絕。相關領域語意見 [`@ih-neo/session-goal`](../session-goal/README.md#goal-lifecycle-v3-additive)。原始碼：[session-goal-v3.mjs](src/session-goal-v3.mjs)。

### 工作區服務（host-only，尚未掛入模型工具）

- `await ws.goalV3(sessionId, birth)`：唯讀開啟原會話以核對其存在、屬於此工作區、`schema === 4` 及出生摘要 `birth`，再回傳綁定該會話的 v3 port。格式錯誤的摘要為 `INVALID_GOAL_V3_BIRTH`，摘要不符為 `GOAL_V3_BIRTH_MISMATCH`，不存在或屬於其他工作區則沿用 `COMMIT_LOG_NOT_FOUND`；工作區目錄被替換時為 `WORKSPACE_CHANGED`。這一步不建立會話或日誌。
- `ws.location(sessionId).goalV3Port(log)`：同步由已驗證的 location log 取得 port；先以 location 的 `check(log.header())` 核對會話、工作區與目錄，其他會話或工作區的 log 會被拒絕。回傳的 port 與 `ws.goalV3` 相同，含 `read`、`state`、`lookup`、`apply`、`command`、`finalizeRoundLimit`。
- 專用根目錄為 `stateRoot/goals-v3/<workspaceKey>/<directoryId>/`，日誌位於其下 `<birth>/session.vN.jsonl`，標頭固定 `{kind:'ih-neo/session-goal-v3', schema:1, sessionId, birth}`，與 legacy `goals/` 分開。任何讀取都不建立目錄、檔案或鎖；第一次明確 `apply`／`command`（或 host 的 `finalizeRoundLimit`）才建立日誌。`assertWorkspace` 在每次讀寫前檢查原工作區目錄身分。
- 只有 schema 4 會話可取得可讀寫的 v3 store；所有新會話預設為 schema 4，具有 host-attested `TurnOrigin` 可供日後工具／runner 授權。schema 2/3 舊會話的 v3 port 是空且唯讀的：`read()` 回傳 `null`、`state()` 回傳 `{sessionId, goal:null, seq:0, budget:null, rounds:null}`、`lookup()` 回傳 `null`；`apply`／`command`／`finalizeRoundLimit` 在 `assertWorkspace` 後一律以 `GOAL_V3_SESSION_UNSUPPORTED` 拒絕，不呼叫 builder、不建立任何檔案，也不會把舊會話追認為 schema 4。舊會話的 `loc.goalPort`／`ws.goal`／`goalFor` 完全不變，新舊目標互不遷移或混用。
- 這兩個入口只存在於 `localWorkspace` 主機 façade；沒有 Desktop／renderer／IPC／模型工具曝光，也不改變 runner 或任何既有會話行為。

## 模型面向目標 v3 工具（隔離模組，尚未接入 production）

公開入口另匯出 `goalV3Tools`（原始碼：[goal-v3-tools.mjs](src/goal-v3-tools.mjs)）。這是 DSH 0.3.0-rc.3 的 `get_goal`／`create_goal`／`update_goal` 模型工具在 Neo 的隔離實作，直接操作上面的 `sessionGoalV3` 持久化 store。**尚未**掛入 `sessionToolCatalog`、`goal-runner`／`goal-run-store`、Desktop 主機或任何 production 會話；匯入本身不註冊工具、不建立協調器，也不改變現有工具目錄或 session 行為。完整契約、錯誤碼與限制見 [docs/goal-v3-tools.md](../../docs/goal-v3-tools.md)。

```js
import { goalV3Tools, sessionGoalV3 } from '@ih-neo/local-session'

const tools = goalV3Tools({
  sessionId,
  store: sessionGoalV3(storage, goalV3Root, sessionId, birth, assertWorkspace),
  originFor: (inputId) => session.input(inputId)?.origin, // 執行當下的 live 已提交 TurnOrigin
  activation, // 可省略：{ activation(): 'armed'|'disarmed', canArm(): boolean, arm(request): Promise<boolean> }
  blockedAfterConsecutiveRounds: 3, // 預設 3；正安全整數
})
```

- 回傳三個 ordinary、非 deferred 工具：`get_goal`（唯讀、無參數）、`create_goal(objective, max_goal_rounds?)`、`update_goal(goal_id, revision, action, objective?, max_goal_rounds?, blocked_reason?)`；描述、JSON Schema 與成功結果依 DSH 0.3.0-rc.3 目錄形狀。成功結果 content 是緊湊 JSON `{goal:null}` 或 `{goal:{id,revision,objective,phase,roundsStarted,maxGoalRounds,blockedReason?},activation}`；`phase` 對應 v3 `status`，不向模型暴露 `budgetTokens`／`usedTokens` 等 token 預算欄位。
- 授權在執行時由注入的 `originFor(ctx.inputId)` 取得：缺失、未知、`host` 一律不能更動目標；只有 `human` 可 `create`／`edit`／`pause`／`resume`。`complete`／`blocked` 接受 `human`，或與當下 v3 目標完全相符（`goalId`、`revision`、`round === openRound === roundsStarted` 且 `active`）的 `goal` 回合。`get_goal` 不查來源、不產生副作用。輸入文字或工具參數都不能建立授權。
- 直接人類授權的 `create`／`edit`／`pause`／`resume` 記錄領域 actor `'user'`；`complete`／`blocked` 一律記錄 `'model'`（即使授權來自直接人類，因為實際終止報告由模型工具發出）；不把 goal／host 標成 user。工具不接受 `actor`、`commandId`、`evidence`、`budgetTokens` 等未宣告欄位。
- `update_goal` 相容 DSH 的忽略欄位：`objective`／`max_goal_rounds` 只在 `edit` 生效，`blocked_reason` 只在 `blocked` 必填且非空白；其餘 action 會忽略它們，但所有已宣告欄位仍先核對型別。`edit` 的 `objective: ''` 與 `max_goal_rounds: 0` 視為未提供，至少要有一個有效替換；`max_goal_rounds` 省略時沿用領域預設 256。`blocked` 以 `model-reported` 與去除首尾空白的原因寫入；`complete` 不帶模型證據欄位，領域會保存空的 evidence 陣列。
- 模型 `resume` 拒絕耐久 `paused` 狀態（`GOAL_TOOL_RESUME_PAUSED`；由使用者 UI／CLI 恢復）；直接人類可恢復 `active`（重新 arm）或被 `blocked` 的目標，但領域仍拒絕已達輪數上限或 token 預算耗盡者（`GOAL_TOOL_ROUND_LIMIT`／`GOAL_TOOL_BUDGET_EXHAUSTED`）。自主 `goal` 回合不可 `edit`／`pause`／`resume`／`create`；`blocked` 需已核對的 `roundsStarted >= blockedAfterConsecutiveRounds`（預設 3），否則 `GOAL_TOOL_BLOCK_THRESHOLD`。v3 沒有逐輪阻礙歷史，只能機械式核對已准入輪數；「同一條件持續」仍由模型判斷（DSH 相同限制）。
- 命令 ID 只由不可變工具呼叫座標與 action 經 SHA-256 決定：`goal-tool-<action>-<hex>`（包含 `sessionId`、`inputId`、`start`、`request`、`callId`、action；`create` 的目標 ID 即命令 ID）。重試相同座標與相同參數會由 store 重放（duplicate、不追加、不覆寫後來狀態），同座標改參數則 `GOAL_TOOL_COMMAND_CONFLICT`；`expected` 在序列化 command builder 內由當下 store 狀態取得，過期 ref 回傳含目前 id／revision 的 `GOAL_TOOL_STALE_REVISION`，不追加。
- 最小 activation port：`{ activation(): 'armed'|'disarmed', canArm(): boolean, arm(request): Promise<boolean> }`，`request` 為 `{sessionId, goalId, revision, action, commandId, origin, inputId, start, request, callId}`。`activation` 結果是即時觀察：沒有 port、port 失敗或目標非 `active` 時一律 `disarmed`。`create`／`resume` 在 port 不存在或 `canArm()` 非真時，於任何寫入前回 `GOAL_ACTIVATION_UNAVAILABLE`；耐久寫入成功後才呼叫 `arm(request)`，回傳 `true` 才回報 `armed`。`arm` 回傳非真或拋錯時保留已提交狀態，但如實回報 `activation: 'disarmed'` 並附 `GOAL_TOOL_ACTIVATION_FAILED`；以相同座標重試可再次 arm 而不重複追加。`edit`／`pause`／`complete`／`blocked` 不呼叫 port 的 arm／disarm，coordinator 自行觀察耐久生命週期。所有拒絕皆為 `{errorCode, content}`，不改狀態。

## 目標 v3 主機啟用與自動續做協調器（隔離模組，尚未 production 掛載）

新增 [goal-v3-coordinator.mjs](src/goal-v3-coordinator.mjs)，公開匯出 `createGoalV3Coordinator`、`goalV3RunJournal`、`goalV3RoundInputId`、`goalV3RoundPrompt`、`isGoalV3RoundInput` 及常數 `GOAL_V3_RUN_JOURNAL_KIND`／`GOAL_V3_ROUND_INPUT_PREFIX`／`GOAL_V3_COORDINATOR_CODES`。`localWorkspace` 另提供 host-only `await ws.goalV3Coordinator(sessionId, birth, { host, now?, prompt? })`：只接受真實 schema-4 會話，以同一工作區的 `goals-v3` store 與獨立 `goal-v3-runs` 帳本建立協調器，建構時不 arm、不建立檔案；舊 schema-3 會話回 `GOAL_V3_SESSION_UNSUPPORTED`。

協調器直接提供 `goalV3Tools` 的 activation port（`activation()`／`canArm()`／`arm(request)`），另有 `wake()`、`inspect()`、`close()`。主機必須注入回合驅動 port：`captureAnchor(armRequest)`（核驗已提交直接人類前景回合並回傳已驗證的路由／模式／核準 anchor）、`submit(dispatch)`、`cancel(inputId)`、`turn(inputId)`（含終止 `usage.knownTokens`）、`pendingHuman()`、`idle()`，選填 `notice(event)`；並在回合終止、佇列變更、writer 釋放或目標日誌變更後呼叫 `wake()`。模型 `create_goal`／`update_goal resume` 的 `arm` 只會由已提交 direct-human 輸入驅動；啟用狀態純記憶體、重啟一律 disarmed（`inspect()` 回報 `active-disarmed`），不送自動回合。回合經 v3 store 以 host-only deterministic `admit-round` 准入（ticket 先持久化 `admitting`，派送意圖 `dispatching` 在 `host.submit` 前持久化），輸入 ID 為新的 `goal-v3-round:<sha256>` 前綴（與 v1/v2 `goal-round:` 完全分開）；`origin` 由 ticket 推導為 `{kind:'goal',goalId,revision,round}`；prompt 使用 `goalV3RoundPrompt`（目標、round／max、先 `get_goal`、`update_goal complete` 只在已驗證時、否則保持 active），沒有 `report_goal_round` 或獨立核對。回合終止後以 host-only `record-usage`／`close-round` 結算，不提升生命週期修訂號；最後一輪關閉後由 `store.finalizeRoundLimit` 產生 host-only round-limit block；預算耗盡只解除啟用並如實記錄，不改 v3 狀態；崩潰／`submit` 拋錯後同一 ticket 絕不重送，stale reserved ticket 不派送，paused／complete／blocked／clear／edit 一律解除啟用（外部 pause 會注入 `cancel` 停止自有進行中回合）。完整契約、host port、重啟／模糊派送規則、已知限制與測試覆蓋見 [docs/goal-v3-coordinator.md](../../docs/goal-v3-coordinator.md)。

**Desktop 已 production 接線；CLI 仍未掛載**：`location.execute` 接受 optional `goalV3Coordinator`，只在 schema 4、`workspaceEdits === true`、非 preset、非 proposal、非 retainReadOnly、writer 可用且 coordinator sessionId／birth 相符時，把未修改的 `goalV3Tools` 加入一般工具目錄；write 工具成功後喚醒 coordinator。`ws.goalV3TurnUsage(sessionId, birth, inputId)` 以真實 turn usage receipts 匯總終止回合的 `knownTokens`。Desktop host 為每個合資格會話建立／重用 live coordinator（`ws.goalV3Coordinator`），以 actors／session／journal 實作六個 host port，在回合終止、input／steer 事件、writer release、invalidated fault 與 goal v3 工具寫入後 `wake()`，關閉時關閉全部 coordinator；RPC 保留 `goal-v3-round:` 前綴。Desktop 視窗核準允許既有 full-access grant 下 ordinary workspace 的 `get_goal` read 與 `create_goal`／`update_goal` write，proposal／projectSource／confirmEachCall／失效 grant 拒絕，非 full-access 走既有 reviewer／人類核準；`RecordedTool` 已加三個工具標籤。真實 Desktop request-frame fake-model E2E 見 [apps/desktop/test/goal-v3-coordinator.test.mjs](../../apps/desktop/test/goal-v3-coordinator.test.mjs)。**尚未完成**：renderer／CLI v3 控制命令、paused 人工 resume 入口、activation UI、跨程序目標日誌 watcher、CLI 掛載與 `goal-v3-runs` relocation allowlist；詳見 [docs/goal-v3-coordinator.md](../../docs/goal-v3-coordinator.md)。舊 v1/v2 `goal-run-store`／`goal-runner`／`goal-run-model`、tools 模組與舊 `report_goal_round` 流程均未修改。

## 隊友持久化帳本與 supervisor（隔離模組，尚未接入 production）

新增 [teammates-ledger.mjs](src/teammates-ledger.mjs) 與 [teammates-supervisor.mjs](src/teammates-supervisor.mjs)，直接使用純套件 `@ih-neo/teammates`。公開入口匯出 `createTeammatesLedger`、`createTeammatesSupervisor`、`teammatesLedgerIds`、`TEAMMATES_LEDGER_KIND`（`ih-neo/teammates`）及 `TEAMMATES_DISPATCH_JOURNAL_KIND`（`ih-neo/teammates-dispatch`）。事件 feature journal 綁定本地 `sessionId`、`birth`、完整有效 pure config 與 root identity，逐列只保存 canonical pure `TeammateEvent`（不含 wrapper、dispatch 或舊 `agent-team` 欄位）；header／config 不符、舊 kind 或非 canonical／重複／篡改事件一律 fail closed。另一個 feature journal 保存 supervisor 的派送 `intent`／`result`／`ambiguous`，以 event header、effect 類型及穩定 key（operationId／deliveryKey／wakeId／requestId）導出 deterministic dispatch id。`dispatch(actor, command)` 只接 host-authenticated member actor，於 commit-log writer 租約下以 `expectedRevision` 序列化轉換並支援 exact duplicate idempotence；`report(command)` 只接受 host facts。轉換先持久化，再經注入的 `host.launchMember`／`deliverMessage`／`startTurn`／`interruptTurn` 執行 outbox；每次呼叫 host 前先持久化 intent，收到 host-attested receipt 後先保存 result，再以其 sessionId／inputId／turnId／interrupt outcome 回報 pure host fact；port 拋錯、無效 receipt 或重啟後未確認的 intent 永久標為 ambiguous，不會自動重送。`execute()` 可在重啟後接手：fence 舊 intent、用已保存 receipt 補回 fact、只執行尚無派送紀錄的全新 effect；`plan()`／`replay()`／`inspect()`／`wait()` 為唯讀 wrapper，不建立檔案、不執行 host port、不消耗郵件。**尚未接入** `localWorkspace`、Desktop、CLI、模型工具或真實 actor loop；本切片沒有任務板整合或 ambiguous 自動解除 API，且假設同一 session birth 只有一個 active 執行 supervisor。完整契約、host port receipt 形狀、崩潰邊界、限制與測試詳見 [teammates-ledger.md](teammates-ledger.md)。

[teammates-actor-host.mjs](src/teammates-actor-host.mjs) 另提供 `createTeammateActorHost`：以注入的 `modelFactory` 與 `reportFact`，把 supervisor 的四個 host port 接到真實 `localWorkspace` 子會話、`openTextSession` 模型／工具迴圈與 host-origin 輸入；綁定日誌 `ih-neo/teammates-actor` 持久保存 root `sessionId`／`birth`、member、role、capabilities 與 child session id。implementer 的 `edit` capability 決定 `workspaceEdits` 與真實 `edit_workspace_file` 工具及 host 核準；reviewer 的請求工具清單不含寫入工具，模型嘗試 edit 也不會改檔。真實回合終止、usage 與 `session.cancel` 中斷會回報為 pure host facts。**此切片仍未接入** Desktop／CLI／`localWorkspace` production host、root actor 或重新啟動的 actor rehydration；測試使用 deterministic fake `TextModel` 搭配真實 core 工具迴圈、approval、commit-log 與工作區寫檔，完整 API、證明與確切限制見 [teammates-actor-host.md](teammates-actor-host.md)。

新增 [teammates-service.mjs](src/teammates-service.mjs) 與 [teammates-tools.mjs](src/teammates-tools.mjs)，公開匯出 `createTeammatesService`、`createTeammatesTools`、`TEAMMATE_TOOL_NAMES`。Service 以注入的 root identity、`ledgerRoot`、`modelFactory`、`rootSink` 組合 supervisor 與 actor host：root actor 由 host 固定，不由模型參數提供；root 的完成訊息只經 `rootSink.deliverMessage`／`startTurn` 的 committed receipt 回到 supervisor 的 `message-acked`。五個模型工具 `subagent`／`list_agents`／`send_message`／`wait_agent`／`interrupt_agent` 只接受限定的模型參數，拒絕 actor/owner/grants 等注入；`subagent`／`send_message` 回傳 durable acceptance 而非完成宣告，`wait_agent` 回傳 `{timedOut,messages,agents,revision}` 且不消耗郵件，`interrupt_agent` 走真實 `session.cancel`。重建 service 會由 durable bindings 重新開啟子會話並 pump 未完成 effects，不重複已確認派送。**工具尚未掛入 production 模型工具目錄、Desktop 或 CLI**；root 由注入的 `rootSink` 表示，執行中的舊回合重啟復原、其他 provider/tool 範圍仍未接線。完整契約、host sink 介面、測試證據與限制見 [teammates-service.md](teammates-service.md)。

C5b 另接上 Desktop 的 opt-in Team mode：新增 [teammates-mode.mjs](src/teammates-mode.mjs)（`ih-neo/teammate-mode` 獨立 feature journal，預設關閉，只由人類 RPC `teammates/mode` 切換）、`TEAMMATES_POLICY_PROMPT` 與 `extraInstructions` 提示注入。Desktop host 只對已開啟 Team mode 的一般 workspace root actor 建立 per-root service：真實 rootSink 經 Desktop 內部 `submit` 把隊友訊息記為 `origin:{kind:'host',purpose:'teammate'}`（非 human）並回傳實際 inputId／turnId receipt；子角色 modelFactory 使用前景 route 的真實 `selectedClient` stream client；五個工具以非 deferred 的 primary request 工具掛入，policy prompt 只在啟用時加入，關閉後恢復原本工具與提示。`subagent`／`send_message`／`interrupt_agent` 設為 `confirmEachCall`，Desktop window-approvals 允許 full-access root team control、`list_agents`／`wait_agent` 為內建唯讀；scoped 不會默默執行控制工具。**此切片本身未加 renderer 開關/UI 或 CLI 接線**；後續 Team mode 人類切換已接於下方專用浮動面板。PTC 與 recovery 目前沒有 renderer GUI，仍只屬 operator host API/diagnostics。root 進行中回合的 pure 狀態與 crash 時 pending root effect 復原仍有明確限制。完整 Desktop 契約、E2E 證據與 gap 見 [teammates-desktop.md](teammates-desktop.md)。

C6a 新增唯讀狀態 RPC `teammates/mode/read`（回傳 `{enabled,eligible,busy?,reasonCode?}`，被動讀取不建立任何檔案或 lock，涵蓋舊版／preset／唯讀／不存在／忙碌會話的安全結果）及目前由專用 Neo 浮動 `模型工作能力` 面板掛載的 [TeamModeControl.jsx](../../apps/desktop/src/TeamModeControl.jsx) `role="switch"`（即時隊友／Live teammates，明確標示預設關閉並區分唯讀的手動分工批次；只在人類點擊時呼叫 `teammates/mode`，跟隨 response/事件/會話切換/reopen；忙碌或不可用時停用並顯示本地化原因）。工具列切換位於右側欄切換按鈕旁，面板只包含 TeamModeControl 與 compact 唯讀 TeamBoardControl；Tools 只啟動工作，PTC 與 recovery 沒有目前 renderer UI（operator host API/diagnostics）。三語翻譯已加入 ui-language，UI 與 host 測試見 [teammates-desktop.md](teammates-desktop.md)。

C6c 校正角色與工具能力真實性：`test_engineer` 與 `diagnostician` ceiling 改為 `read/search/testExecute`（無 edit、無 command；test_engineer 不得改產品檔）；Desktop `teammateConfig` 與 actor host 只宣告實際可執行的 `read/search/edit`（`TEAMMATE_ACTOR_CAPABILITIES`），不會把未實作的 `testExecute/command/delegate/interrupt` 當成有效能力。Actor host 以能力嚴格過濾真實模型工具：`read`→`read_file/read_git_changes`、`search`→`find_files/search_text`、`edit`→`create_workspace_file/edit_workspace_file`；注入的 task board 四個 `team_task_*` 工具獨立於能力 ceiling。真實子會話模型框已確認 test_engineer/diagnostician/architect/reviewer 只有讀取搜尋（及 board）工具、test_engineer 嘗試編輯為 unavailable，implementer 只有獲授 edit 才有寫工具。**尚未實作經核准的真實測試 runner 或 shell command／delegation/interrupt 子工具**；舊 C6b actor binding/ledger 若帶舊 capability 集合可能與新 least-privilege 設定不符，未加入遷移。詳見 [teammates-actor-host.md](teammates-actor-host.md) 與 [teammates-desktop.md](teammates-desktop.md)。

Root 回合生命週期校正：service 新增 `rootTurnStarted(turnId)` / `rootTurnFinished({turnId,status,answer,usage})`；Desktop 觀察真實 root actor 的 `turn/start` 與 `turn/end|failed|stopped|interrupted`，以實際 root inputId 作為 turnId、實際 answer 與累積 usage 回報 bounded summary。Root terminal 會把 pure member 回復 `idle`/`activeTurnId:null` 並記錄 receipt（無 parent completion message）。RootSink `startTurn` 映射到實際 active/delivered root input，不再捏造 synthetic wake input；lazy service 以真實 actor snapshot 對帳：已 running 但真實 input 已 terminal 時先據實結算，pure idle 而真實只有歷史已完成 input 時不捏造 start/receipt；stale/duplicate 回報冪等，衝突被 pure protocol 拒絕，host shutdown 不偽造 terminal。Desktop E2E 已覆蓋人類 root 回合、idle root 被 host-origin completion 喚醒、Team off 零 ledger 變更與 persisted terminal reconciliation。詳見 [teammates-desktop.md](teammates-desktop.md)。

Close race 修正：Desktop `host.close()` 不再提前清空 `teamServices`；關閉期間保留 root lifecycle observer 與 entry，先取消 queued host-origin wake（避免其推進成新 root turn），再取消實際 started root inputs，讓真實 stopped/interrupted terminal facts 經 observer 進入 `rootLifecycle` 鏈並以 pump disabled 持久化；在 actor drain 與 `targets.close()` 後以同一個 6 秒 bounded deadline 等待各 entry chain 排空，之後才移除 entry。關閉後才提交的新 `turn/start` 被拒絕，cleanup 後事件忽略；若 timeout 或無真實 terminal 不會偽造 receipt。Live DeepSeek harness timeout cleanup 以 2.5 秒 bounded wait 等真實 root lifecycle settle，並分開記錄 pre-cleanup/pre-close 與 post-close ledger/root truth。Deterministic Desktop shutdown regression 覆蓋 cancel 後立即 close、queued host completion wake 被取消或如實 stopped、pure root 回 idle 且無 lifecycle errors。

子代理工具呼叫預算：`createTeammateActorHost` / `createTeammatesService` 新增 host-owned 可選 `maxToolCalls`（正安全整數，非法值在開啟 ledger/actor 前以 TypeError 拒絕；省略時預設 `TEAMMATE_DEFAULT_MAX_TOOL_CALLS = 40`），經 `loc.execute` 的 core budget 以 `TOOL_CALL_LIMIT` 執行，不是模型參數或 pure protocol policy。Desktop 有設定 `config.maxToolCalls` 時 root 與 child 同用，未設定時 root 保持原本 core 行為、child 用 40。角色提示與 `subagent` 描述更新為真實能力：reviewer 唯讀靜態審閱、不可執行命令或測試；implementer 在獲授 edit 時處理實際改檔；test_engineer/diagnostician 只在 host 提供 operator-configured check 工具時可執行檢查，否則只有 read/search；有可執行檢查時才建議用 test_engineer 驗證，不提供繞過核准或 full-access 指示。

GA1：1) Desktop `desktopTeammateApprove` 與 actorHost defaultApprove 將 team board 權限拆分：`team_task_list`/`team_task_get` 僅 `read` 效果允許，`team_task_create`/`team_task_update` 僅 `execute` 允許，效果／工具名稱不符一律拒絕；真實 Desktop reviewer 子會話已驗證 list/create/get。2) 新增 host-owned 可選 `maxOutputTokens`（正安全整數，非法值先拒絕；省略保持模型既有預設）：service 轉交 actorHost，actorHost 傳入 `loc.execute`、modelFactory context、child binding 與 fake model request；Desktop 只在 `config.maxOutputTokens` 有值時傳入子會話，root 路徑不變；模型不可設定或提高，也不寫入 pure policy。3) 提示與工具描述加入有界靜態審閱（直接 verdict、截斷需明說 inconclusive/failed）、實作精簡並測試、測試者使用可用 checks、wait_agent/messages 是真實完成或失敗交付（`MODEL_TRUNCATED` 非遺失或 hang）、勿重複 reviewer 或無限期重試 deterministic failure、證據足夠即收尾勿耗盡 maxMembers；只作自然引導，不強迫工具角色、不宣稱虛假成功。4) failed summary 加入 typed `code`（如 `MODEL_TRUNCATED`/`TOOL_CALL_LIMIT`），`list_agents`/`wait_agent` agent view 新增 `lastReceipt{turnId,status,failureCode,summary}` 與 `failureCode`，即使 completion/failure mail 已 acknowledged（messages empty）仍可看到真實 terminal 狀態，不隱藏失敗。

GA4 operator 非終止處置（abandoned-unknown）：pure 新增 host-only `operator-abandon-quarantine`，精確符合 `recovery {code,turnId}` 的非 root 隔離回合才可標記；保留 running/activeTurnId/recovery，新增 nullable `disposition`/`lateTerminalFact`。取消該 member pending inbound mail 與 pending interrupts（新 status cancelled；acked/outbound 不動），不產生 receipt/answer/usage/completion；root 及獨立健康直屬 parent 各得一個 deterministic `operator-disposition` notice（structured notice、completion null、固定風險文案：副作用與成本未知、非成功、不可當無副作用重試）。Late terminal 只存 `lateTerminalFact`，不產生 receipt/message/wake/effect、不清 disposition。Service `operatorResolveQuarantine` host-stamps `desktop-window`、locked/stale retry/identical duplicate/no duplicate notice；rehydrate 被處置者不開 actor/model，且可從 child journal 審計 late terminal。Desktop 新增 `teammates/quarantine/read`（Team off 仍可讀 durable ledger，passive helper 無 actor/model/writer）與 `teammates/quarantine/abandon`（活躍 view/session/birth 授權，payload 僅 memberId/turnId/code/reason，拒絕 spoof 欄位）；`TeamRecoveryControl` JSX 保留作 standalone component-level 測試（分隔 Blocked 與 Abandoned-unknown、逐 member 明示確認＋必填原因、late terminal 與風險警告），但目前 renderer 未掛載；recovery 屬 operator host API/diagnostics，沒有目前 GUI。

C6b 新增 [team-board.mjs](src/team-board.mjs) 與 [team-board-tools.mjs](src/team-board-tools.mjs)，把純 `@ih-neo/agent-team` 即時任務板接上 durable local-session journal 與模型工具。公開入口匯出 `TEAM_BOARD_JOURNAL_KIND`（`ih-neo/team-board`）、`teamBoardJournalId`、`createTeamBoardService`、`TEAM_BOARD_TOOL_NAMES`、`createTeamBoardTools`。任務板 feature journal 與隊友 ledger 分開，header 綁定 root `sessionId`、`birth`、`rootId`、`rootName` 與 `config.maxTasks`；每列只保存 canonical pure `TeamBoardEvent`，重播逐列核對版本、連續 revision、授權結果、canonical command 與純轉換結果，重啟或非 canonical／重複／錯誤日誌 fail closed。Service 提供 `rootActor`、`actorForMember`、`read`／`state`／`list`／`get`／`transition`；root Lead actor 只由 config 固定，非 root actor 不得自帶 `lead:true`，CAS 仍以 `expectedRevision`／`expectedTaskRevision` 在 commit-log writer 內序列化檢查。

四個模型工具 `team_task_create`／`team_task_list`／`team_task_get`／`team_task_update` 對應任務板 create／list／get／update，schema 不接受 actor、owner、lead 或 grants；工具建立時绑定 host-derived actor 與 session，`ctx.sessionId` 不符即拒絕。子角色工具由 actor host 依實際 launched child 的 member id/name 建立 `lead:false` actor，root 工具使用固定 root actor；`team_task_update` 的 `reassign` 僅 root actor 可執行，目標字串由 host 從即時隊友清單解析成 member identity 後才送入純領域。Desktop 只在 opt-in Team mode 的 root service 建立對應 board journal，將四個工具與五個隊友工具一起掛到 root；同一 service 啟動的 live children 也在其 model frame 取得四個工具。完整契約、schema、actor 邊界、journal 格式、測試證據與已知限制見 [team-board.md](team-board.md)。

G1 新增被動人類唯讀投影：`readTeamBoardPassive(root, {sessionId,birth,config})` 只讀 commit-log generation 檔，不建立目錄、lock、journal、coordinator 或 mode；Desktop RPC `team-board/read {sessionId}` 回傳 `{supported,enabled,revision,maxTasks,tasks,reasonCode?}`，Team mode 關閉／尚未建立／損壞／legacy／唯讀均有安全空結果。Board service 與 tools 接受選填 `onChanged`，只於 durable append 成功後通知；Desktop host 將其轉為 `team-board/changed {sessionId,birth,revision}`，不喚醒隊友。目前右側欄切換按鈕旁專用 Neo 浮動 `模型工作能力` 面板加入 compact 唯讀 `TeamBoardControl`（三語、a11y、空狀態、角色 alert、session/birth/reopen/事件刷新與過期回應防護），與 TeamModeControl 同面板；沒有編輯控制且不改 legacy `TeamPanel`。Tools 只啟動工作，PTC 與 recovery 沒有目前 renderer UI。

## 註冊會話通知

嵌入程式可在開啟執行時指定受信任的本機回呼與事件。以下沿用前面的 `ws`、`location`、`writer` 和 `model`，只訂閱這個工作區的新完成及失敗事件。

```js
const active = await location.execute(writer, model, {
  notificationHooks: {
    handlers: { notify: (event) => console.log(event.type, event.revision) },
    grants: [{ workspaceId: ws.sessionScope, name: 'notify', events: ['turn/end', 'turn/failed'] }],
  },
})
try {
  await active.submit('one', '整理目前的變更')
  await active.session.settled('one')
} finally {
  await active.close()
}
```

每份執行各自註冊和釋放，重開不補送歷史。主機可在實際顯示或撤回問題與權限卡時，呼叫 `active.hooks.pending(type, visible)`。等待事件須另列入授權。回呼只會收到事件類型、適用時的修訂號及取消訊號，不能藉由回傳值決定核准。受信任的回呼與主機同程序執行，不應載入不明專案腳本。參見 [hooks 合約](../hooks/README.md)。

## Computer Use 政策核心（實驗性，僅邊界）

`local-session` 直接相依 `@ih-neo/computer-use`，並在公開入口靜態重新匯出它的核心符號：`createCua`、`createComputerUseRegistry`、`createConsentPort`、`ConsentStore`、`CuaError`、`NativeError`、`normalizeInputGap`、`decideInputGap`、`resolveWindowPoint`、`normalizeModifiers`、`assertMethod`、`disruptionLevel`、`systemInputAvailable` 與兩個方法清單常數。這些符號是 host 契約邊界；原始碼：[index.mjs](src/index.mjs)，套件說明：[computer-use README](../computer-use/README.md)。

**這不是已啟用的桌面控制功能。** 匯入 `local-session` 不會註冊或啟動任何 computer-use 提供者，不會新增 CUA 工具、REPL、權限核准卡、設定頁或截圖管線，既有桌面與 CLI 會話行為不變。核心是 DSH 設計的衍生政策套件（著作權與授權見 [LICENSE-DSH](../computer-use/LICENSE-DSH)），不含原生 Windows／macOS 驅動。要使用其 API，呼叫者必須自行注入 `NativeCuaPort`（實作實際 OS 動作）、`CuaConsent`／核准 UI、`ConsentStore` 持久化、會話範圍與政策，以及 `beforeInput` 輸入閘門和 `requestSystemInput` 首次系統輸入同意。`beforeInput`／`requestSystemInput` 在核心 API 是選填，省略時不會有預設保護；快照、並行與其他已知限制見 [安全與已知限制](../computer-use/README.md#安全與已知限制必讀)。完整滑鼠、鍵盤、視窗操作與使用者可見的電腦使用自動化仍待原生提供者與主機接線。

CLI 已提供一個誠實的狀態邊界：`ih-neo computer-use status [--json]`（[apps/cli/src/computer-use.mjs](../../apps/cli/src/computer-use.mjs)）透過本套件重新匯出的 `createComputerUseRegistry()` 檢查全新獨佔槽位，並呼叫 `normalizeInputGap()` 回報輸入間隔預設值；輸出明載 `experimental: true`、`nativeProvider: false`、`toolsEnabled: false`、`automationAvailable: false`。此命令不需要工作區、Gateway 或 runtime 環境，不註冊 provider、不執行任何 OS 動作。portable worker／CLI 的 esbuild 輸出已確認保留這兩個核心函式與 CLI 狀態程式碼，不再是只有 LICENSE 或被 tree-shake 的未用模組；仍沒有桌面自動化。驗收：`test/computer-use-public.test.mjs` 證明兩個公開邊界匯出同一組符號、匯入不註冊提供者，且建構 façade 必須有注入的 native 與 consent port；CLI 另見 [computer-use.test.mjs](../../apps/cli/test/computer-use.test.mjs)。

## 受隔離的唯讀快照 Node 檢查（R1 adapter，尚未接入 production 工具）

`local-session` 公開匯出與 unconfined workspace-checks 明確分開的 `runConfinedSnapshotCheck(input, signal?, onEvent?)`、`CONFINED_SNAPSHOT_CHECK_KIND`（`confined-snapshot-check-receipt`）與凍結的 `CONFINED_SNAPSHOT_CHECK_POLICY`：

```js
import { runConfinedSnapshotCheck } from '@ih-neo/local-session'

const receipt = await runConfinedSnapshotCheck(
  {
    operationId,
    revision,
    entry: 'scripts/check-pinned-deps.mjs',
    source,             // host 從不可變 Git revision 取得的 TestSource，不是 mutable workspace
    archiveDirectory,   // 主機絕對暫存目錄，現有 exportTestSource 在此輸出 <sha256>.tar
    workspace,          // 主機路徑，只用於 verifier 的 runtime-location 核對與身分，永不掛載
    node,               // 操作者釘選的外部 Linux Node 主機路徑
    expectedRuntimeSha256,
    ...(distribution && { distribution }), // Windows/WSL2 明示發行版；不會猜測
    ...(timeoutMs !== undefined && { timeoutMs }),
  },
  signal,
  onEvent,              // 原樣傳給 runNodeScript 的 stage/output 事件
)
```

Adapter 只呼叫既有的 `@ih-neo/test-artifacts` `exportTestSource` 與 `@ih-neo/proposal-verifier` `runNodeScript`（recipe `node:script-v1`），沒有新 bubblewrap／supervisor 實作。`source.revision` 必須等於 `revision`；完成匯出後把 tar 的 `file`／`sha256`／`bytes` 交給 verifier 重新核對。回傳收據保留 verifier 的全部觀察欄位（`runId`、`recipe`、`launched`、`exitCode`、`transportExit`、`stopRequested`、`treeDrained`、`streams`、`verdict`、`terminalReason`、`diagnostic`、`runtimeProfile` 等），另加 `kind: 'confined-snapshot-check-receipt'` 與 `confinement: { snapshotSource: 'committed-snapshot-tar', workspace: 'read-only', hostWorkspaceMounted: false, tmp: 'private-writable', network: 'isolated', stdin: 'closed' }`。`passed` 只代表腳本自然退出碼 0；逾時為 `incomplete`（實測 `treeDrained:true`、`exitCode:-9`），取消為 `stopped`（`stopRequested:true`、`treeDrained:true`）。啟動前取消回傳 `verdict:'stopped'`、`terminalReason:'stopped-before-start'`、`launched:false`、`treeDrained:false`；啟動前失敗（例如 `VERIFY_RUNTIME_CHANGED`、快照 revision 不符）回傳 `verdict:'unconfirmed'`、`terminalReason:'not-launched'`、`launched:false`，不會假裝成功或已啟動。

這只是公開程式介面 adapter；**沒有**接入 mutable workspace、既有 unconfined `run_workspace_check` preview、tools、renderer UI 或 production 流程。真實 guest 測試位於 `test/confined-snapshot-check.test.mjs`，以 `IH_NEO_TRUSTED_LINUX_NODE` 啟用（Windows 另以 `IH_NEO_TRUSTED_LINUX_DISTRO` 明示 WSL2 發行版）；未設定時該組測試明確 skip。測試 fixtures 與 tar 只在 repo 內被忽略的 `.tmp` 建立，假 host secret 僅為隨機測試標記，不是真實憑證。

## 操作者核准的 confined snapshot check：actor host 工具接線

`@ih-neo/local-session` 另公開明確分開的模型工具 `CONFINED_SNAPSHOT_CHECK_TOOL_NAME = 'run_confined_snapshot_check'`、`createConfinedSnapshotCheckRuntime()`、`createConfinedSnapshotCheckRuntimeFromEnv()`、`loadConfinedSnapshotCheckOperatorConfig()` 與 `createConfinedTeammateActorHost()`。這條路徑只執行操作者啟動時釘選的 committed Git revision 快照，與 unconfined `run_workspace_check` 的工具名、runtime、catalog、角色清單及核准回呼完全分開，沒有 fallback。

操作者只透過啟動環境變數 `IH_NEO_CONFINED_SNAPSHOT_CHECK_CONFIG` 指向主機絕對路徑 JSON 檔（不是模型參數）。檔案 schema（未知欄位一律拒絕）：

```json
{
  "version": 1,
  "runtime": {
    "node": "\\\\wsl.localhost\\Ubuntu-24.04\\home\\operator\\.cache\\node24\\bin\\node",
    "sha256": "<pinned lowercase sha256 of that exact Linux Node binary>",
    "distribution": "Ubuntu-24.04"
  },
  "source": { "kind": "git-committed-revision", "revision": "<fixed 40- or 64-hex committed Git revision>" },
  "checks": [{ "id": "snapshot-fixture", "title": "Snapshot fixture", "entry": "checks/fixture.mjs", "sourceKind": "git-committed-revision", "description": "optional", "timeoutMs": 5000 }],
  "archiveDirectory": "D:\\operator-scratch\\confined-archives",
  "roles": ["test_engineer"]
}
```

`createConfinedSnapshotCheckRuntime()` 在啟動時以 `@ih-neo/git-workspace` 的 `newProposalBinding`、`openGitProposal`、`contentSource(revision)` 真正捕獲不可變 `TestSource`（不是讀取 mutable workspace 檔案）；之後每次工具呼叫再由 adapter `exportTestSource` 輸出決定性 tar 並把 digest 交給 `runNodeScript` 重驗。工具 schema 只有 `{ "checkId": "<catalog enum>" }` 且 `additionalProperties: false`；模型不能提供 argv、env、cwd、path、runtime、timeout。actor host 只在 `confinedSnapshotChecks.roles` 包含該角色且有效能力含 `testExecute` 時注入工具，呼叫前要求新鮮核准（`confinedSnapshotChecks.approve` 或 host `approveTool`，預設拒絕），並把固定 entry/revision/runtime/confinement 而非命令交給核准者。

`createConfinedTeammateActorHost(options)` 是操作者到 host 的接線：讀取上述環境檔，通過驗證才把 runtime 注入 `createTeammateActorHost`；核准回呼由 `options.confinedSnapshotApproval` 提供，catalog 角色由檔案 `roles` 決定。沒有設定環境檔時回傳沒有此工具的普通 actor host；有設定但檔案壞掉或欄位不合法時啟動失敗（fail closed）。runtime 檔案缺失、平台不符或 SHA-256 不符時工具回傳 `verdict:'unconfirmed'`、`launched:false`、`terminalReason:'not-launched'` 的收據，不會執行或退回 unconfined。未設定 WSL 時真實 guest 測試 skip；`test/teammates-confined-snapshot-checks.test.mjs` 用假 model adapter 擷取真實請求 frame，並在真實 WSL2 Ubuntu24.04 + 官方 Linux Node 24.22.3 下證明核准後工具回傳 `passed` 收據、mutable workspace 漂移未進入快照。

Desktop production 啟動路徑：`apps/desktop/src/host.mjs` 在 host 建立時只從受信任的 host 程序環境變數 `IH_NEO_DESKTOP_CONFINED_SNAPSHOT_CHECKS_FILE` 讀取操作者 JSON 檔絕對路徑（沿用上述 schema 與 `createConfinedSnapshotCheckRuntimeFromEnv` 捕獲快照），與 unconfined `workspaceChecks` 完全分開。未設定時不建立 runtime、不授予 `testExecute`、不提供任何工具；設定但路徑非絕對、缺失、不可讀、非 JSON 或欄位不合法時 Desktop host 啟動直接失敗。`createTeammatesService` 只把同一 runtime 與 roles 傳給原有的 `createTeammateActorHost`，沿用同一個 actor host、actor/root storage、ledger、model client/selection 與 team board。`desktopTeammateApprove` 只在 execute、能力含 `testExecute`、角色列於操作者檔且携帶 `info.confinedSnapshotCheck` 時放行；renderer RPC、模型參數或 `createDesktopHost` config 欄位都不能設定或修改這條路徑，本次也未新增 UI、核准卡或 renderer RPC。`apps/desktop/test/confined-snapshot-checks-desktop.e2e.test.mjs` 覆蓋未設定/偽造 config 不啟用、無效檔啟動失敗，以及在真實 Desktop host + 假 model peer + 真實 WSL2 執行下 `test_engineer` frame 只有 `run_confined_snapshot_check`（沒有 `run_workspace_check`）並回傳 `passed` 收據。

## 操作者固定目錄的 confined snapshot shell command

同一個隔離 guest 亦提供獨立於 `run_confined_snapshot_check` 的 shell adapter：公開匯出 `runConfinedSnapshotCommand(input, signal?, onEvent?)`、`CONFINED_SNAPSHOT_COMMAND_KIND`（`confined-snapshot-command-receipt`）、凍結的 `CONFINED_SNAPSHOT_COMMAND_POLICY` 與純函式 `confinedSnapshotCommandPolicyDigest(input)`。它只呼叫既有的 `runShellCommand`（`shell:command-v1`）並原樣保留其全部收據欄位，再附加 `kind` 與 `confinement`；沒有新增 bubblewrap、command supervisor 或 Node recipe 路徑。adapter 只從已捕獲的 `TestSource` 以 `exportTestSource` 匯出 tar，`target` 由明示 `distribution` 選 `wsl2`，否則選 `linux`；`interactive` 固定 `false`（`limits.stdin: 'closed'`），`policyDigest` 由實際 target、operation/revision、runtime pin、command SHA-256 與凍結政策決定。成功收據的 `commandSha256`、`policyDigest`、`interactive`、`observedTarget`、`runtimeSha256`、`runtimeProfile`、`interpreter`、`isolation`、`launcher`、`streams`、`verdict`、`terminalReason`、`treeDrained` 等全部來自 `runShellCommand`。啟動前取消或拒絕（例如 `VERIFY_RUNTIME_UNAVAILABLE`、`VERIFY_RUNTIME_CHANGED`、`CONFINED_SNAPSHOT_SOURCE_MISMATCH`）回傳 `launched:false`、`streams:null`、`verdict:'unconfirmed'`、`terminalReason:'not-launched'`，不會改用宿主 shell；adapter 亦拒絕未知 plan 欄位，沒有 model argv/env/cwd/stdin 入口。

模型面向工具為 `CONFINED_SNAPSHOT_COMMAND_TOOL_NAME = 'run_confined_snapshot_command'`，schema 只有 `{ "commandId": "<operator catalog enum>" }` 且 `additionalProperties:false`。操作者 JSON 檔（沿用 `IH_NEO_CONFINED_SNAPSHOT_CHECK_CONFIG` 或 Desktop 的 `IH_NEO_DESKTOP_CONFINED_SNAPSHOT_CHECKS_FILE`）可加 `commands` 陣列；每筆只允許 `{ "id", "title", "command", "timeoutMs": optional }`，`command` 為操作者撰寫的固定 UTF-8 `sh` 文字（非空、無 NUL、至多 16384 bytes），未知欄位如 `argv`、`env`、`cwd`、`stdin` 或 `entry` 一律拒絕。`commands` 可與 `checks` 並存；只設定 commands 時可省略 checks。同一 runtime 的 `commandCatalog()` 與 `commandApprovalRequestFor(commandId)` 公開固定目錄及新鮮核准資料（精確 command 原文、`commandSha256`、`policyDigest`、target/runtime/revision/confinement），`runCommand(commandId)` 只把目錄原文交給 adapter，回傳收據另帶 `commandId`、`title`、`unconfined:false`。

actor host 僅在 `confinedSnapshotChecks.roles` 包含該角色且有效能力含 `testExecute` 時廣告此工具；`approveTool`/`confinedSnapshotApproval` 每次有效呼叫都收到新的 `info.confinedSnapshotCommand` 請求（不重用上一次批准），額外欄位在要求核准前即被拒絕。Desktop production 沿用同一個 operator-only 啟動檔與 env，不新增 renderer RPC、config 欄位或 UI；`desktopTeammateApprove` 只在 execute、角色受准且携帶 `info.confinedSnapshotCommand` 時放行。此能力重用 `testExecute`，並未新增 capability 名稱或 unconfined shell fallback。`test/confined-snapshot-command.test.mjs` 覆蓋 adapter 政策、缺 runtime／digest 不符 fail-closed，以及真實 WSL2 下固定 shell 讀自身快照檔、私有 `/tmp` 可寫、`/workspace` 唯讀、宿主 dummy secret 檔案／繼承環境／外部網路不可得、逾時 `incomplete`＋`treeDrained:true`、取消 `stopped`＋`treeDrained:true`；`test/teammates-confined-snapshot-commands.test.mjs` 覆蓋 operator schema、env 載入、每次新鮮核准、模型注入 command/argv/env/cwd/stdin 在呼叫 runner 與核准前被拒。
