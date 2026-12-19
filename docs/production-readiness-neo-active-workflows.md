# Neo 主動工作流 production-readiness 報告

> 本文保留 2026-12-18 的測試結果與當時入口。後續介面和一般工作區核準行為已變更。請以[桌面驗收紀錄](desktop-acceptance-2026-12-19.md)和[工作台使用說明](desktop.md)為準。

日期：2026-12-18（Asia/Hong_Kong）

分支：`feat/codex-tool-output`

判定基準：完成 I／J 真實模型及 packaged GUI 驗證、consumer audits 與最新 relevant regression 後嘅 handoff。程式碼最後修復為 `63e45d7bd`；其後只新增本報告。

> **最新判定（後續 GA round）：見 [scoped GA sign-off](ga-signoff-neo-active-workflows.md)。** Windows x64 operator-supervised delivered workflows 已簽核 scoped GA，附 explicit preview/risk-gate exclusions 同 full CUA audit environment exception。以下原始 preview 判定保留作修復前基線；仍未發布／改 release。 本報告不改版本、不建立 tag／release、不合併 `main`。既有 `v0.2.1-neo-rc.3` 安裝及 release 保持原狀。

> **當時的介面配置**　 renderer 的 Tools 選單只啟動工作；Team 控制（`TeamModeControl`）、PTC 人類 opt-in（`PtcModeControl`）與 compact 唯讀 `TeamBoardControl` 位於右側欄切換按鈕旁的工具列切換所開的既有 Neo 浮動「模型工作能力」面板，沒有新增側欄分頁／頁面／套件按鈕。PTC 預設仍唯讀；只有 operator 啟動環境 `IH_NEO_DESKTOP_PTC_WRITE_TOOLS` 明選受控寫入工具時，host status 的 `readOnly:false, guardedWriteTools:true` 才會令控制項顯示受控寫入措辭；每個巢狀寫入呼叫仍逐次使用既有 normal approval card。Recovery 目前仍沒有 renderer GUI，屬 operator host API/diagnostics。以下 packaged GUI 與 GA4 的舊 Tools-menu 位置／UI 點擊記錄保留作歷史證據，不代表最新 UI；host RPC 授權／gates／journals 不變。

> **Post-rc4 DSH-gap follow-up：** published rc4 notes 保留歷史；branch 其後加入 migration／retention native kernel writer lease coordination，及 Desktop F2 guarded PTC nested writes operator opt-in `IH_NEO_DESKTOP_PTC_WRITE_TOOLS`（預設 read-only；normal per-call approval card；nested approvals non-repeatable/no grants/deadlock fixed）。未重新發佈／覆寫 rc4。

## 1. 已交付能力及證據邊界

| 能力 | 交付 | 真實驗證／剩餘限制 |
| --- | --- | --- |
| E1 gated workspace checks | `@ih-neo/workspace-checks`、Desktop startup-only operator catalog、fresh main-process confirmation | 真 child test_engineer 呼叫、真 Node process、passed/failed/denied receipts；**explicitly unconfined** |
| E2 六角色 workflow | 真 Desktop fake-adapter test-fix-retest-review、role capability truth | reviewer 無 edit；test_engineer 無 direct edit、只有 operator checks 時可 execute |
| F PTC | QuickJS WASM guest、Desktop human opt-in 控制項（既有「模型工作能力」浮動面板）、預設 read-only、operator env opt-in guarded writes、independent durable ptc-runs journal | Desktop 預設 read-only；operator 啟用後每個巢狀寫入經既有 normal per-call approval card；PTC control 只切換 durable mode 並顯示 host capability，不能啟用寫入工具；quickjs isolation 不是 OS sandbox |
| G1 board | passive durable read model、dedicated floating panel 的 compact read-only human projection | 真模型自然使用 board 仍 0；human 無繞過 CAS 嘅編輯 |
| G2 provider-native tool search | OpenAI hosted + client-executed；Anthropic Messages server regex/bm25、durable native replay、explicit provider-config wire | OpenAI hosted recording fetch production-path pass；OpenAI client 以 controlled fake SSE＋real core/local-session round-trip／reopen 通過；**Anthropic R3** 以 controlled fake SSE＋settings→runtime→production bridge→ih-text-model→core→recording fetch 下一 user turn replay 通過（未另測 reopen）；**OpenAI／Anthropic live account 均未測** |
| G3 teammates recovery | pure quarantine、passive pre-open classify、真 OS forced-kill proof、Desktop bounded close-drain | root lifecycle 同 close race 已修；operator nonterminal disposition host API 已交付（目前無 recovery GUI，見 §9）；goal coordinator orphan integration 未完成 |
| I DeepSeek 真模型 | opt-in live harness、已記錄 usage/latency／reference tariff | deepseek-flash reasoning max；結果 mixed，見下 |
| J packaged GUI | 真 portable Electron artifact、真 renderer/MCP/sandboxed prompt／Win32 native MessageBox | 修好三個 packaging／IPC blockers；見下 |

文件入口：[tool discovery standards](tool-discovery-invocation-standards.md)、[PTC broker](ptc-host-brokered.md)、[live DeepSeek validation](live-deepseek.md)、[workspace-checks README](../packages/workspace-checks/README.md)、[teammates service](../packages/local-session/teammates-service.md)、[teammates desktop](../packages/local-session/teammates-desktop.md)、[desktop](../docs/desktop.md)。

## 2. 真實 DeepSeek 驗證結果

憑證只從本機既有設定載入到 process memory／environment；未寫入 repo、stdout、log、commit 或留存 evidence。最終執行 5 個 workflow；所有 reported generations 用 `deepseek-flash`、`reasoning:{effort:'max'}`、output cap 8192、無 forced tool_choice。金額全是 registry scenario reference estimate，**不是 invoice**。

| Flow | Result | Reported tokens | Reference estimate (USD) |
| --- | --- | --- | --- |
| Todo N=3 | **負面：自發 todo_write 0/3**；三個樣本都真正修好 bugs／加 tests／通過 hidden checks | N=3 total 210,871 | peak 0.028025868／off 0.014012934 |
| Basic tool loop | **PASS**：真 read_file → raw result → 正確 final facts | 5,603 | peak 0.000214176／off 0.000107088 |
| Goal | **PASS**：自發 create_goal、真正 human→automatic goal-origin round→work→test→update complete、rev2 disarmed、無多餘 turn | 52,665 | peak 0.005340456／off 0.002670228 |
| PTC read-only | **負面採用**：default-off／human enable／direct run_code offered 正常，但模型自發 0/1；用 ordinary parallel reads 正確完成 | 11,474 | peak 0.002623944／off 0.001311972 |
| Team1（wall90s／root24） | 自發4 roles；artifacts pass；verifier 無 executable tools、timeout | 301,382 | peak 0.06176754／off 0.03088377 |
| Check | **PASS**：自發 test_engineer→1 confirmed operator check→真 exit1／expected0 actual650→root 準確診斷、無 mutation、clean exit | 51,454 | peak 0.00617862／off 0.00308931 |
| Team2（wall90s／root24；checks offered） | 自發 implementers2+reviewers2，**冇 test_engineer**、checks0；真 timeout；root receipt 見 provider DSML text | 254,233 | peak 0.04980618／off 0.02490309 |
| Team3（wall150s／cap40） | implementers0／root自己改；自發 testers2＋reviewers3；3 real checks pass；仍然 timeout | 355,298 | peak 0.089649384／off 0.044824692 |
| Team4（wall150s／cap40；child cap+guidance） | **implementers2真改檔，testers2真跑3 checks pass**；root冇改檔；仍然 timeout（reviewer2 failed、過度 retries） | 442,360 | peak 0.071891604／off 0.035945802 |

早期 Trie／harness debug 另有未完整保存 usage 的 calls，尤其 I1 記錄有 16 個額外成功 calls；不可把上表 token 當整段開發總賬。Host price catalog 未配置，billing 實額未知。

### 真模型學到什麼

- DeepSeek Flash max 在真正 production Desktop host 可以自然完成 Goal auto-round、工具呼叫、operator check 流程。
- Guided Team4 真係改善分工：implementers 做 edits，test_engineer 做 executable checks。靜態 guidance 有用，但唔應宣稱已穩定。
- **Team 整體 completion 未達 production reliability**：相同 cap/wall 的 Team3/4 都 timeout；reviewer failures／wait-retry coordination 係模型行為問題，不可用加 wall／cap／更 token 掩蓋。
- Todo 自發使用隨 context：單代理 coding 0/3；Team root 自然使用 1–3 次。樣本小且 task-dependent，**未有可信 adoption rate**。
- Board tools 自發0；PTC voluntary0/1。唔刷 rate、唔用 forced tool_choice／prompt patch 假造成效。

### Provider DSML text defect

Team2 root 在耗盡工具預算後嘅 tools-disabled final request（HTTP#26）收到真正 `message/output_text`：816字元純文字 DSML-like `subagent` invocation，無任何 function_call items／arguments。Neo adapter 按協議保存為 completed answer／receipt；**冇執行 pseudo-call**，亦唔應 regex strip 或自動 parse 成工具。Harness 只加 sanitized detector；Team3/4 completed child answers 未再見。此為 upstream provider/model protocol violation，需保留為已知風險。

## 3. Packaged GUI smoke 與三個修復

以 production portable builder 出 ignored artifact：Electron 44.11.5、bundled Node 24.22.3、clean commit、943 files／約524MB；冇改 release。CUA 對自建 launcher access approval 超時後依規則停用該 app CUA；用 Windows UI Automation、Win32 messages、CDP trusted mouse 對真 packaged Electron 操作。只對 ignored test copy 加 loopback CDP instrumentation；production commits 無 instrumentation。實際互動紀錄嘅 key 掃描結果 absent，artifact 清理後只保留 ignored PNG evidence。

真 bug 修復：

1. `0c4abf293`：portable 漏 stage `workspace-check-confirm.cjs`，真啟動 `Cannot find module` crash；已補 runtime allowlist 及 closure assertion。
2. `cfc10c8e4`：bundled worker dynamic require `node:crypto` crash；改為 host-injected createHash，main／worker 各自注入原生實作，保留 CJS lazy fallback。
3. `c661bc4b6`：Desktop main RPC allowlist 漏 `ptc/mode/read`、`ptc/mode`，PTC toggle 永遠 unavailable；已加入 workspace-only allowlist，home 仍不可 mutation。

真實互動結果：

- Packaged GUI 成功用 isolated DeepSeek route 顯示 `deepseek-flash`／`Max`，真 textarea send → 真 API → 顯示 `NEO_PACKAGED_GUI_OK`。
- 歷史 packaged GUI（舊 UI 位置）：修復後 Tools menu 顯示 Team／read-only PTC default-off／enabled；真 click 後兩者 enabled；Task board 顯示唯讀修訂0／0 tasks。最新位置以頂部更正為準：Tools 只啟動工作；Team mode＋唯讀 Team board 專用浮動面板；PTC／recovery 無目前 GUI。
- 真 sandboxed full-access warning：untrusted JS click 被 `event.isTrusted` 拒絕；CDP trusted mouse 確認後模式才改。只對 isolated temp workspace。
- 真 DeepSeek root 自發用 live test_engineer teammate；child 呼叫 operator check `gui-native-confirm-smoke`。
- **真 Win32 #32770 native dialog** 顯示 exact packaged node.exe argv、cwd、timeout10000、UNCONFINED warning：
  - 第一次 Win32 BM_CLICK **Deny** → receipt denied／approval-denied、exitCode null、duration0、冇 spawn、冇 mutation、冇重試。
  - 第二次 fresh dialog **Allow once** → 真 process exit0、104ms、stdout `NEO_GUI_NATIVE_CHECK_OK\n`、closeObserved true、same commandDigest。Full-access 冇繞過逐次確認。
- 真正 titlebar close 後 main 退出；重開同一 isolated home 保留會話、Team＋PTC enabled、board read-only（此為當時舊 UI；durable host 狀態不受最新 UI 修正影響）；再 close 亦乾淨。
- Ignored 截圖位置：`.tmp/gui-j/evidence/01-start.png` … `08-real-check-result.png`（唔入 git）。

未在 packaged GUI 實際互動：Goal human dock（programmatic fake + live Goal 已證，Dock 有 JSDOM test）、真 PTC run_code 執行（live harness 0/1 voluntary）、actual Teams listing visual。Native full-access modal 已用真 dialog 操作；operator check dialog 更用真 Win32 MessageBox。

## 4. 安全與資源邊界

- Workspace check 係 **unconfined host-user code execution**；不是沙盒。explicit opt-in、fixed operator argv、shell:false、fresh consent、bounded output/timeout／cancel tree kill limitations、truthful receipts。不要對不受信任 repo 開啟。
- PTC QuickJS 係 engine-level isolation；Desktop production 預設只讀，operator startup env 明選後才有 guarded write tools，每次巢狀寫入沿用正常 policy approval、非 outer blanket。PTC control 只顯示能力及切換人類 opt-in，沒有獨立寫入核准面板。沒有 OS sandbox／seccomp／VM guarantee。
- Teammate children default host-owned `maxToolCalls=40` per turn；Desktop configured cap applies both root/children；model 不能設定／提高。Root absent cap behavior不變。超過 cap truthful failed／TOOL_CALL_LIMIT。
- 真 OS forced-kill recovery：started ambiguous → quarantine，不自動付費喚醒；verified completed terminal → 零 provider call 恢復一次。Stubborn provider 可能仍在遠端消耗未知費用；Neo 唔知 invoice。
- 新 durable journals 用 featureJournal／commit-log integrity。無 relocation allowlists／retention policy／operator manual reconcile；搬 home 後未保證自動認可。

## 5. 未完成 production gaps（release blockers for GA）

1. **Team natural completion reliability**：真模型 runs timeout；需診斷 reviewer failures、wait/retry/stop policy、completion criteria；不能只拉長 wall。
2. **Todo/Board/PTC voluntary adoption** 未證明；需更大公平樣本／更有價值 programmatic 用例，且接受 negative。
3. **OS confinement**：tests／PTC／writes 無抵抗 host-user 惡意 code 的 OS boundary；full Electron security review 未做。
4. **PTC write UX**：Desktop 預設仍 read-only；operator-enabled guarded writes 使用既有 normal approval card 顯示及核准每次巢狀寫入；PTC control 只顯示 host capability，沒有獨立 PTC 寫入面板；journal relocation／retention 未做。
5. **其他 provider-native wire**：已實作 default-off controlled slices：OpenAI hosted/client-executed search、OpenAI hosted programmatic、Anthropic server search（regex/bm25）與 Anthropic hosted programmatic wire（gates/fold/replay/config plumbing）；Anthropic programmatic 非完整 host container lifecycle、request 固定 20260120；OpenAI／Anthropic live account 均未驗；Anthropic client `tool_reference` host-originated emission／error-result stream 未實作。
6. **Recovery operator UX**：blocked teammates 冇 UI／manual disposition；root/main orphan 與 goal coordinator 未整合；quarantine pending mail 唔自動 resume。
7. **CLI v3 goal／relocation**：冇新 CLI v3 goal entry（Desktop human dock／host API 可作替代）；新 journals 冇 relocation allowlists。
8. **Packaged QA coverage**：只 portable Windows x64；未簽 installer／update path／真正 packaged Goal dock、PTC execution。免責：不是全 repo 全平台 certification。
9. **Live-provider A/B 成本／自發率**：未受控大樣本；只有 above synthetic scenario estimates，冇 invoice；OpenAI 未驗。

## 6. GA follow-up：真 Team 可重複自然完成（2026-12-18 後續）

上述 preview 判定保留為修復前基線。之後 GA goal 已針對 Team4 diagnosis 修正：

- `2530098db`：Desktop board read/mutate approval mapping 分開；host-owned child `maxOutputTokens` 只在 operator 指定時一致傳到 root+children；failed summary/agent view 暴露 typed `MODEL_TRUNCATED`／`TOOL_CALL_LIMIT`、`lastReceipt`；reviewer/verifier bounded concise guidance、parent避免重複 reviewer／無限 retry、容量提示。Acknowledged mail 仍單次 delivery，唔 replay。
- `1188a46d3`：live harness／docs 記 root+child output budget 真 provider requests。

用真 DeepSeek Flash reasoning max，明確 calibrated bounds：output cap16,384、root+child tool cap40、wall240,000ms、Node24.22.3。三個連續 independent fresh samples，Team5–7 全部 exit0、error:null、自然完成、root pre/post idle一致、冇 timeout cancellation：

| Sample | Latency | Roles spawned | MODEL_TRUNCATED child turns | Checks real pass | Root receipts | Total tokens | Peak ref USD |
| --- | ---: | --- | ---: | ---: | --- | ---: | ---: |
| Team5 | 154,742ms | implementer×2, test_engineer×1, reviewer×1 | 0 | 2／2 | 6 completed, idle | 641,791 | 0.076998648 |
| Team6 | 206,370ms | implementer×2, test_engineer×1, reviewer×1 | 1（verifier 後 completed） | 4／4 | 8 completed, idle | 702,595 | 0.102294288 |
| Team7 | 204,983ms | implementer×2, test_engineer×1, reviewer×1 | 1（reviewer 後 completed） | 2／2 | 6 completed, idle | 489,471 | 0.086737512 |

- **同 bounds success rate 3/3**；全部 task verify PASS（只改兩個 owned sources、suite4/4、hidden checks pass）、DSML false、所有 reported requests max_output_tokens16384 reasoning max。
- Team6/7 唔係 zero-failure：provider max-output incomplete truthful failed child turn；root 根據 typed failure／verified evidence完成重試後自然收尾，冇 root failed receipt、冇 timeout、冇 TOOL_CALL_LIMIT。
- Team6 root 自發 todo2次；Team7 root todo0。Board 自發仍然0；root board denials已修，Team6 reviewer 成功用過 board read。
- 成本只上述 reference scenario estimates，非 invoice。Calibrated bounds 同 Team1–4 不同，唔可以合併為同一成功率，亦只覆蓋同一個 two-module+review+checks fixture；未證明所有 Team 任務。

## 7. GA2 security/threat gate 決定

- 真 OS confinement 未實作：workspace checks 明確永久列為 **operator-only preview**，不算 GA sandbox。新 startup config 必須 `acknowledgeUnconfinedPreview:true`，缺少／false／非 true 拒絕；保留每次 fresh native consent、fixed argv、bounded receipts。詳見 [unconfined preview threat gate](unconfined-workspace-checks-preview-threat-gate.md)。
- PTC Desktop production 預設 **read-only**；operator startup env 明選後才啟用 guarded write tools，冇 outer blanket，每筆巢狀寫入沿用既有 normal per-call approval card；人類 PTC mode control 只切換 durable opt-in 並反映 host 回報能力。QuickJS engine isolation 不是 OS sandbox。此為書面 risk gate，不假稱已完成 OS 隔離。

## 8. GA3 public protocols 正式處置

見 [GA3 public provider protocol disposition](ga3-public-protocol-disposition.md)。GA 廣告已實作／controlled-test 驗證嘅 OpenAI Responses hosted 及 client-executed tool search（eligible direct API route、default-off、provider settings＋host 雙閘門）、Anthropic Messages server tool search `anthropic-server-regex`／`anthropic-server-bm25`（official direct API-key route、explicit model list、default-off、雙閘門），以及所有供應商共用嘅 canonical host tool discovery／host PTC。OpenAI hosted programmatic calling 與 Anthropic Programmatic Tool Calling 已加入 default-off controlled wire slices（wire／gates／fold／replay／config plumbing，**未做 live 呼叫、非完整 host container orchestration**；見相關 slice notes）；Anthropic error-result stream 與 host-originated client `tool_reference` tool-result parts 保留 gap。Client-executed 只回 host-held authorized definitions，永不接受 provider schema 安裝 handler；live OpenAI account 與 Anthropic live 均未測，保留 honest untested。

## 9. GA4 recovery／product-gap 處置

見 [GA4 recovery and product-gap disposition](ga4-recovery-product-gap-disposition.md)。**Operator nonterminal disposition host API/diagnostics 已交付 `57d216126`**（目前 renderer 無 recovery GUI；JSX 只保留 standalone component-level 測試）：

- Host-only `operator-abandon-quarantine`、immutable `abandoned-unknown` disposition、零假 terminal/receipt/usage；pending mail/wake/interrupt cancel、planner suppress、root＋healthy parent一次 unknown notice、late terminal只 audit。真 Desktop integration 覆蓋 Team-off passive read、valid RPC host-stamps、one root notice/input、restart zero model、late audit only；保留的 standalone `TeamRecoveryControl` 有 per-member confirm/reason＋付費喚醒警告 component-level 測試，但目前未掛載 renderer。
- Root-goal orphan integration 保持 truthful isolation／restart disarmed；未宣稱同一狀態機。
- CLI 已有 operation-ID `ih-neo goal` lifecycle；Desktop 有 human Goal v3 dock／auto-round；兩者 protocol 不同，作明確可用替代而非冒充 v3 CLI。
- 新 feature journals 暫冇 relocation allowlists／retention；old `relocate` 不可推論支援。

## 10. GA5 final verification snapshot（2026-12-18 後續）

- 最新 broad relevant Node24 regression：**22 files／130 tests pass**（pure teammates 全部、local recovery／orphan-kill／shutdown／ledger／supervisor／actor／service／workspace checks、Desktop recovery RPC／Team mode／UI controls、gated workflow、offline live harness）。Root tsc／boundaries 91 clean。
- Rebuilt clean ignored portable artifact from commit `57d216126`（其後只 docs）：943 files、524,378,792 bytes、payload SHA256 `cae6781454f47813e9126a5958180c9da6c0904dcc72b6bcd6d0f14d0a2031ee`、Electron44.11.5、Node24.22.3。
- 真新 packaged negative gate：缺 `acknowledgeUnconfinedPreview:true` 啟動即退出，stderr 實際訊息要求 acknowledgement。Valid ack true：真 title I-Harness、alive、4 children、stderr空；own processes已清理。最新 renderer 沒有 recovery GUI，因此不應做 packaged recovery UI click；recovery 由 host RPC integration 覆蓋，保留的 JSX 由 component-level JSDOM 測試覆蓋。此為目前 UI 範圍，不是可點擊 GUI 已驗證。
- Full packaged consumer audit `audit/probe-independent-packages.mjs` **未取得 pass**：兩次 exit1，`pnpm … prepack` lifecycle 報 system Node v22.23.2（pnpm warns engine current v22）及 `Promise.withResolvers` TS lib error even after prepending bundled Node24-bin to PATH；係 audit harness 用錯 Node toolchain 阻塞，唔係斷言源碼 regression，也唔可當全 pass。之前 workspace-checks／PTC／QuickJS 個別 packed audits 已通過，但此次全量 consumer audit 仍未完成。
- 後續診斷：以 wrapper 明確用 bundled Node24 執行 pnpm JS 後，audit 真正揭露兩個 prepack TypeScript build 錯：`core/src/session.ts` 用 `Promise.withResolvers` 但 `core/tsconfig.build.json` 缺 ES2024 lib；依賴 core source 的 `commit-log-journal` 同樣缺 lib。已修兩個 build config（commit `7fa65a8d1`），root／兩 packages tsc 通過。重跑 audit 後已成功完成 packages prepare／pack／獨立安裝階段，最後在 `consumer-computer-use` 真 CUA 行為測試遇 host `CuaError INPUT_GAP_TIMEOUT: could not confirm a quiet desktop`（外部桌面非 quiet，action未dispatch），非先前 prepack regression；full audit 仍未全 pass，屬環境 integration 阻塞。
- **Targeted packed consumer audit PASS（後續）**：修正 audit 執行 toolchain（temporary wrapper 以 bundled Node24 跑 pnpm JS）後，再發現並補上純隊友 package 缺 independent public-use example。`audit/probe-independent-packages.mjs --only core,commit-log-journal,teammates,workspace-checks` exit0：真正 pack tarballs、獨立安裝、typecheck、公開入口執行四個 consumers（包括 teammates create→spawn→launch→send→plan→replay）。Full audit 仍未 pass（`consumer-computer-use` 外部 quiet-desktop 環境）；targeted pass 不冒充 full audit。
- GA5 sign-off：**尚未簽發**。需解決 packaged consumer audit 真正使用 Node24 toolchain、重做新 recovery UI packaged smoke，以及決定／接受剩餘 risk-gate（unconfined preview only、PTC writes operator-only、relocation/retention limitation、GA1 limited fixture）。

## 11. Review／驗收指引

1. Read commits `c9ca45f59` → `05db4be68`（真實模型、root lifecycle、packaging fixes、child cap）；以及本報告 commit。
2. 睇 [live-deepseek.md](live-deepseek.md) 的 opt-in 安全要求、實際結果／負面採用。Live harness 只在 env `DEEPSEEK_RESPONSES_API_KEY` 存在時 call API；不要承諾 deterministic rate。
3. 跑 offline tests：live harness、portable-runtime、workspace-confirm、PTC UI/host、teammates actor/service/mode/shutdown、ptc protocol／journal、consumer audits。最新結果如下。

### 最新全目錄／相關回歸結果（唔係全綠）

獨立測試工程師先對 `05db4be68` 跑 bundled Node v24.22.3：

- root `tsc --noEmit` exit0；boundaries exit0（91 packages、0 violations、0 legacy debt）。
- `packages/teammates/test`：5 files／46 tests pass；`packages/workspace-checks/test`：1 file／12 pass；offline live audit：1 file／14 pass。
- `apps/desktop/test` whole-dir（同 local-session 同時跑）：150 files，96 pass／5 fail／49 skip；1088 tests，828 pass／26 fail／234 skip。21 個 failures 係 `video-reads.test.mjs` 缺 `IH_AUDIT_GATEWAY` 嘅 env-gated integration。其餘5個 failures 分佈4 files（desktop-home、home-host、project-navigation、model-editor），當時報 HOST_OFFLINE／搜尋 worker ended。
- `packages/local-session/test` whole-dir：128 files，108 pass／6 fail／14 skip；1058 tests，902 pass／27 fail／129 skip。23 failures 係明確 env-gated：global-instructions 18＋session-hooks 5 要 `IH_AUDIT_GATEWAY`。其餘4個係 deterministic branch regressions，已修復如下。

修復 `63e45d7bd` 後 root 再驗：

- 四個原本失敗 local files（model-ownership-auto-summary、legacy-runtime-retired、optional-load、team-recovery）：**4 files／15 tests pass、3 existing skips**。
- `workspace-checks` unit：1 file／12 pass；bundled Node 直接 import TS entry exit0；root `tsc` pass；boundaries clean。
- Desktop 四個原失敗 files 在重 load 結束後順序重跑：model-editor **17 pass**；desktop-home＋home-host＋project-navigation **3 files／21 tests pass**，合共 **4 files／38 tests pass**。所以嗰5個 failures 無法在 serial rerun 重現，分類為並行全目錄測試嘅環境干擾，唔係已證實 branch regression。
- 仍**未得到 whole-dir 全綠**：主要剩 env-gated integration tests 未配置 gateway；未重跑其他 packages／apps/cli／其他 audit；未做全平台 packaged certification。唔會把 targeted／serial green 寫成 full repo green。

4. 想真人 review desktop：在非 release 新 ignored 目錄重新用 production portable builder build；operator catalog 只放無害固定命令。真 check dialog 會警告 unconfined；默認 Deny。
5. Release 前需要 product owner 明確批准：version/tag、publish／upload、覆寫 release、簽章 certificate、更新 installed app、任何 live provider spend。呢個 goal **全部未做**。
