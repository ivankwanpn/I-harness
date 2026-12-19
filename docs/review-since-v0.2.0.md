# 由已發佈 v0.2.0 到目前分支：變更、驗證、界限及審核說明

- 文件日期：2026-12-19（Asia/Hong_Kong）
- Repository：**ivankwanpn/I-harness**
- 已發佈穩定基準：GitHub Release **v0.2.0** → commit **5625241bc601572cc027c836fd1f8f6f8c173fbd**
- 功能 HEAD：branch **feat/codex-tool-output** → **28d6eee5874e20bfb314d31dc41e0684066c1b2a**
- 範圍：功能 HEAD **28d6eee58** 為止；本文件隨後以同一身份獨立 commit／push，不修改功能程式碼
- 狀態：**feature branch 審核文件；未合併 main、未建立新穩定版、未改 published rc4／installed app。**

## 0. 給審核者的一頁摘要

由 v0.2.0 到功能 HEAD 共 **192 個提交**，全部同一 GitHub 帳號身份、無 merge commit。這批工作由「可用桌面工作台」走向「Neo 自有 runtime、可控代理工作流、可審核 durable state」：

1. **Desktop 日常 UX**：工作回合分組、命令及 diff 預覽、核准模式、錯誤可理解性、draft 恢復。
2. **Neo 自有 runtime／protocol adapters**：HTTP、image validation、fs-lock、commit log、credential refs、provider config、model runtime／wire；OpenAI-compatible Chat、Anthropic Messages、Gemini API、Bedrock、Responses／Codex；逐步移除 legacy gateway runtime。
3. **代理工作流**：first-class Todo、durable Goal v3 auto-continuation／human dock、六角色 live teammates、共享 task board、bounded shutdown／orphan recovery、operator disposition。
4. **工具能力**：canonical discovery、受控並行批次、QuickJS PTC read-only 起步、operator-only guarded nested writes、hosted native search／programmatic calling default-off 切片。
5. **Computer-use／verification 基礎**：預設關閉 Windows preview、截圖→模型 loop、per-call consent；unconfined workspace check preview 與 confined WSL2 snapshot 分開。
6. **Durable state／遷移**：八個 allowlist bound journals offline relocate／retain、durable intent、crash recovery、kernel writer lease；只覆蓋明列區域。
7. **真實使用驅動修正**：真 DeepSeek API／真 packaged CUA 找到 PTC worker 漏打包、nested 建檔失敗、核准等待 timeout、managed command lifecycle 等真問題。
8. **最新能力 run_command**：ordinary 工作區可前景跑真 tests／CLI，**逐次 fresh operator approval、原文可見、host-user 權限明示、非 sandbox**；位於已發佈 rc4 tag 之後，**尚未隨新 release 發佈**。

**定調**：以現有文件所列 *operator-supervised、Windows x64、本機可信任工作區* 用途審核。它有很多真實端到端證據，但**不是 universal all-green、不是已簽章軟件、不是惡意程式碼 OS sandbox**。要分開接受「日常本機開發可用」與「不受信任內容隔離」兩種標準。

## 1. 提交者身份、登入賬號與分支對齊

| 檢查 | 實際結果 |
|---|---|
| Git author／committer config | **ivankwanpn <213307026+ivankwanpn@users.noreply.github.com>** |
| gh auth status | Logged in to github.com account **ivankwanpn** (keyring)；Active account: true；protocol HTTPS |
| gh api user | login **ivankwanpn**、id **213307026**、html_url https://github.com/ivankwanpn |
| Remote | origin https://github.com/ivankwanpn/I-harness.git（fetch／push 相同） |
| v0.2.0..HEAD 作者及提交者 | **192/192** 均為 ivankwanpn <213307026+ivankwanpn@users.noreply.github.com> |
| 簽名 | git log --format=%G?：192 個均 N，即**未經 GPG／SSH cryptographic signature 驗證** |
| Branch 對齊 | 本地 HEAD 與 git ls-remote origin refs/heads/feat/codex-tool-output 同為 28d6eee58…；left／right 0 0 |
| 主分支 | origin/main 仍 5625241bc…（v0.2.0 baseline）；**未合併** |

**判斷**：提交者 metadata、GitHub 已登入 active account、numeric user id 與 noreply email 全部一致，可確認為已登入 **ivankwanpn** 賬號。Git metadata 可按設定填寫；這裡證明帳號設定與 CLI 登入一致，不是硬件金鑰簽章。如供應鏈政策要 signed commits／release，仍要另加簽章。

## 2. 已發佈、預先版與未發佈 HEAD

| Release | 類型 | Tag 指向 | 關係 |
|---|---|---|---|
| v0.2.0 | GitHub **Latest** stable | 5625241bc…（origin/main） | 本次 baseline |
| v0.2.1-neo-rc.1 | Pre-release | GitHub 有 release；本地未保留同名 tag | rc 起點 |
| v0.2.1-neo-rc.2 | Pre-release | fd95f5803… | computer-use preview、Windows native worker |
| v0.2.1-neo-rc.3 | Pre-release | 6d9b70edc… | owned-install overlay 升級、關閉重啟、startup 修正 |
| v0.2.1-neo-rc.4 | Pre-release | 4747d7cde… | rc4 內容到4747；明示非穩定版、不宣稱 universal GA |
| 功能 HEAD | **未發佈** | 28d6eee58… | 比 rc4 tag **多24 commits**；package version 字樣仍 0.2.1-neo-rc.4，但內容已超出 published rc4 |

v0.2.0→rc4 168 commits；rc4→HEAD 24 commits。rc1–rc4 均 Pre-release、未簽章；只有 v0.2.0 是 Latest stable。文件中的 GA 是 **scoped engineering sign-off**，不是 GitHub 已發佈 universal stable。本次冇 bump version、tag、upload、更新 installed app、覆寫 rc4 或 merge main；final ignored portable 只在本機 isolated test path。

## 3. v0.2.0 後的工作（按主題）

完整192條可用 §8 指令重現。以下列交付內容、代表 commits，不逐字複製 subject。

### 3.1 Desktop 日常使用與透明度

82e55685b、09b8d1ca7、1e1b8b13c、52d462637、9a4a175dc、c022e7dde、94c9b24e6、e2944e498、da46b89fa。

- 完成回合 fold 成工作群組；host-attested approvals 不再當人手步驟重複顯示。
- Tool row 顯示原始 command、摘要長 command、request-to-result 時長；真背景啟動時間另存；真 recorded-edit diff／彩色 inline diff／line-ending changes；review 由 recorded edits 出發，bounded diff 工作。
- Rows truthfully distinguish background／diff／failed／cancelled／timeout；模型錯誤按供應商碼解釋。
- 核准模式记忆、scoped approvals 與 full-access confirm 邊界修正。移除不可靠 composer drafts 後，ad6e04e31 以 scoped recovery 修復合法 draft 重開恢復、清除不可用 persisted model choice。

### 3.2 移除 legacy gateway：Neo 自有 runtime

09eaef2f5、da46b89fa、54c258be8、10d06f40e、60c6680a8、9471e91e8、c8df69bf6、ac31206cf、a9895c3d8、00bf705e3、cb960ac35、5501a91eb、3b9458c0d、b46f86a74。

- Neo-owned HTTP transport、image validation、fs-lock、standalone session commit-log（production storage 已遷）、private-files／credential refs、provider-config、Codex subscription accounts、model-runtime-core／model-wire。
- 自有 adapters：OpenAI-compatible Chat Completions、Anthropic Messages、Gemini API、AWS Bedrock ConverseStream、OpenAI Responses／Codex subscription；production routes 由 Neo 接手；legacy gateway runtime loading 同 portable gateway directory requirement 移除。
- 5a5993d43、b06e8cb96、7752b6313 將 provider-native orchestration／mode validation 從 core 移至 adapter-owned ModelExtensionPort／opaque options，移除 legacy native orchestration；neutrality guard 防 provider vocabulary 回流。
- 係 runtime ownership 重構，不等於所有歷史 provider 行為／外部 live certification 已完成。

### 3.3 可審核、可靠、可恢復執行生命週期

750fdec4d、47e0438ca、b83183da8、452694866、e79972b56、64e1fa09b、788ad379f、6d0f6c2f2、f321cc09a、42284bd31。

- Local commands：timeout／取消回 confirmed stop 或 truthful 狀態；tool timeout 告知模型，不永久 hold turn；可保留 timed-out command 為背景 job；spawn 前 reserve capacity；revoke full access 停止 owned background commands。
- Approval fallback、pending-attempt diagnostics、stale retry release、truthful stop semantics；nested approval binding／policy revision／scope／evidence 收歸 approval-policy，Desktop FIFO transports／cards。
- State-root ownership identity bind modes／teammates／goal-run journals；native writer lease 協調 migration／retention，防舊新 writer 同時權威。
- Durable intent、Windows write-through、POSIX directory sync、crash-recoverable revoke-before-publish；unknown outcome 不假成功。
- 文件保留 durability debt：Windows 冇 durable unlink primitive；部分 directory publication／fsync strict best-effort；raw storage validation 等未全部重構。

### 3.4 代理工作流：Todo、Goal v3、Team、Task Board

f8c2a1770、5ce848da2、f9cc891ec、d11df7d65、646fa10c7、cab5be2c1、8c5c9a0e1、55d3caf04、fe5c2181e、69b0bbfc7、200fe4a11、b6fee7e73、98c284fdf、b186fde67、c1d6c0132、abe6e1e92。

- **Todo**：durable session todos first-class workflow，跨 reopen／goal round 保留。
- **Goal v3**：versioned lifecycle、revision-neutral usage／rounds、host-attested turn origin、durable adapters／tools、Desktop activation 同 auto-continuation、human-only explicit resume／status dock；usage 明示 auto-continuation charges（9e126caa9）。
- **Teammates**：獨立 runtime protocol、六角色 capability ceilings、durable ledger、at-most-once supervisor、real inherited-model child actors、Desktop opt-in Team mode／human-only controls。
- **Task board**：live shared domain、root／child model tools、read-only human projection、Tools-menu view。
- **Bounds／recovery**：bounded child tool／output budgets；truthful truncation terminal；Desktop bounded close drain；真 OS killed orphan recovery／quarantine；operator-only abandoned-unknown disposition，不偽造 terminal／receipt／usage。
- 都係 **opt-in、有界、operator-supervised**；唔係所有模型保證完成任務 SLA。

### 3.5 Tool discovery、並行、PTC、hosted native protocol

4494be951、c8473409b、610322eac、8223b2463、f770ff9fb、07fdb253f、2910f2519、48cc015f5、a4054635c、4eec6181f、0fc5a3e51、782eaafdf、d2c309b0d、e4806db7c、157e82bae、9fe1c674f、a2633e8ef、3e031e43d、6cf49783d、508a6431b、ceb5c21bf。

- canonical tool_search／get_tool_details＋compatibility aliases；fail-closed concurrency-safe read-only native batches（有界，只 overlap 明列安全工具）。
- typed PTC protocol／guest SDK／broker；QuickJS WASM capability-confined runner、supervised async bridge、host-owned approval／deadline。
- Desktop production 起步 read-only human opt-in；operator-only guarded nested writes（IH_NEO_DESKTOP_PTC_WRITE_TOOLS）仍逐 call approval，無 outer blanket；QuickJS engine isolation 唔係 OS sandbox。
- Independent per-run evidence journal；concurrent nested approvals FIFO one card at time；QuickJS wall timeout 等 exact trusted nested approval 時暫停，免人未決定就被 timeout 殺。
- Portable真帶 worker.mjs／worker.js／wasm；早前 packaged缺 worker 真 bug已修（6cf49783d）。後續真 CUA驗到 ModelWorkPanel PTC opt-in wording、packaged run_code、nested approvals。
- Hosted slices default-off、adapter-owned：OpenAI client search、Anthropic server regex／bm25 search、OpenAI hosted programmatic calling、Anthropic hosted code execution。**R3 只 controlled fake SSE／recording fetch 經 production layers，不是 live provider certification。**

### 3.6 Computer-use（default-off preview）

653ae8d85、b088ce5d3、122c6290c、3bd179dc0、66546fdde、4848f7bb6、ab26ddbbc。

Policy core、gated host boundary、Windows native read-only provider、opt-in CLI／Desktop runtime、tool image pipeline；截圖→模型 loop、native activity sampling、held-input release；controlled computer-use 逐 call approval、system consent、quiet gating；independent review hardening。係 **preview／operator opt-in**，唔係 universal GA／全平台 parity；私隱及系統 consent 邊界獨立於 §6 commands。

### 3.7 Verification／workspace checks

a4054635c、3f2ee4c7f、8975e4a37、b66bb16db、36a519c50、80d56afcf、547d609c1。

- **run_workspace_check unconfined** 只 operator preview：startup acknowledgement＋每次 fresh native consent，明示非 sandbox，不列入預設 GA。
- **run_confined_snapshot_check** 另一工具：operator trusted host env 絕對路徑 JSON catalog；模型只傳 checkId；重用 WSL2 bubblewrap verifier、固定 committed Git revision、read-only／network-isolated guest。
- 真 Windows native #32770 Deny→不 spawn；Allow once→真 exit receipt。R1 只 WSL2 Ubuntu24.04＋Linux Node24.22.3 驗過；缺 WSL guest test skip；唔係新增 macOS／Windows 原生 confinement provider。Fixed-catalog confined shell commands 同 arbitrary unconfined 分開。

### 3.8 Durable journal relocation／retention

0df8f37cc、c0ef4752a、774eb9f19、a0fa9aacd、8fdb3b8b2、0a196d399、79fcc07c5、6f8098705、987957051、7d0c421f8。

- Offline staged migration CLI **ih-neo relocate journals**：dry-run／staging／tamper checks再 explicit apply。
- Allowlist 八區：state-scoped ptc-runs／goal-v3-runs／goals-v3；workspace-scoped ptc-mode／teammates-mode；逐個 teammates-events／teammates-dispatch／teammates-actor。
- Retention 預設唯讀，--apply 才刪精確來源重複 generation；無自動排程 GC／age-size policy、無跨 apps rollback。
- Durable intent／revoke-before-publish／leases；**不守 lease raw writer仍可 race**；舊 pre-fix dual-active 要人手處理；不是所有 journals 已遷。

### 3.9 工程邊界、independent packages、測試工具

fb090e011、7fde7f37a、5229741b5、da8f9b980、7fa65a8d1、3988e048f、06f536a49、aab791450。

- Whole-project coupling audit：provider orchestration 離開 core／公共 contracts；approval-policy ownership；durable publish primitives；public @ih-neo/test-support；apps 宣告 devDeps；adapter tests移 consumer ownership。
- 報告當時：check-boundaries 92 packages／0 violations／0 legacy runtime debt；import audit92 packages／541 production edges／0 undeclared runtime type／0 cycles；原89 packages有manifest／README／public entry／tests／test script；89 test files遷移。
- **不是 zero debt**：root test harness subprocess refs、test-only injection seams、provider-config legacy vocabulary、R1 orchestration位置、portable builder private source assumptions、舊 settings UI、部分POSIX／Windows durability primitives仍 accepted debt；見 coupling-remediation-report.md。
- Independent consumer audits已有PTC／QuickJS／teammates等；full check:packages未全部重跑完成，targeted pass唔等於全量PASS。

### 3.10 rc4 後24個未發佈提交（特別要審）

以下全部 **不在 published rc4 資產內**：

- 79fcc07c5 migration／retention 與 native kernel writer lease
- a2633e8ef operator-only guarded PTC nested writes；修 nested Desktop approval deadlock
- 547d609c1 fixed-catalog confined snapshot shell commands
- 3e031e43d concurrent PTC nested approval FIFO cards
- 6f8098705 cross-root migration crash-recoverable，避免 dual-active
- 987957051 native journal generation durable publish：Windows write-through／POSIX dir sync
- 98d7191a2 metering保留 model capabilities；boundary count test
- 7d0c421f8 manifests／migration transitions public strict durable publish
- 6d0f6c2f2 nested approval binding／evidence 歸 approval-policy
- 5a5993d43 provider-native orchestration 移 adapter-owned extension ports
- b06e8cb96 native mode validation 歸 protocol adapters
- 88a4bbcf9 copied journals public durable publication／canonical primitives
- 7fde7f37a declare app test deps；adapter compatibility tests consumer ownership
- 5229741b5 @ih-neo/test-support 公開 fixtures；移除 private test reaches
- da8f9b980 coupling audit／修復／accepted debt docs
- 7752b6313 neutral model-extension cutover；移除 legacy native orchestration
- ad6e04e31 scoped draft recovery／清不可用 persisted model choice
- 9e126caa9 Goal dock 明示 auto-continuation token charges
- ceb5c21bf ModelWorkPanel 人手 PTC opt-in／truthful capability wording
- 6cf49783d portable bundle QuickJS worker／wasm；staged runtime真回傳
- 508a6431b QuickJS wall timeout exact trusted nested approval waiting期間暫停
- 5607edc55 workspace nested file creation 安全自動建 missing parents
- eacac9acb ordinary managed foreground run_command：fresh per-call approval、host-user明示
- 28d6eee58 independent review fixes：cleanup settlement／PowerShell failures／async spawn／UTF8 tail／retention／audit

## 4. 最新能力：ordinary run_command 究竟係咩

真 Max 長任務顯示「模型寫到2,328行、34 tests，但Neo冇工具跑，只能承認 runtime未驗證」。因此依 DSH policy seam、Pi簡潔child lifecycle、ZCode process-tree cleanup、**OpenCode V2保守授權方向**新增：

- 新獨立 **packages/managed-command**（@ih-neo/managed-command）：manifest／public JS entry／types／README／tests齊；packed consumer可獨立用，runtime零外部依賴，contracts僅type dependency。
- Ordinary Desktop explicit **managedCommands:true**；只實際送出且獲准寫 workspace的**人類輸入**收到；read-only、teammates、proposal、preset、無live input不繼承。
- **effect:'execute'、confirmEachCall:true、requiresLiveAdmission:true**；獨立 workspaceCommandTools()，唔混入workspace writes／PTC。
- **Full-access都唔自動放行**：host明確將run_command同cua_control排喺full-access bypass外，必經真人approvals.ask；每次／重試新token；card只有拒絕／允許一次，無記住／always。
- Card 顯示完整原文 command、canonical workspace cwd、timeout、host-user權限警告、其他檔案／network可達、非沙盒、stdin closed、程序樹限制、只限今次。
- Schema只有command、optional timeoutMs；無cwd／env／stdin／background參數。Timeout100–600000ms、default120000ms；Windows系統Windows PowerShell fresh process；POSIX /bin/sh -c；stdin closed；前景非互動。
- Env全新allowlist，不繼承完整user env；private run dirs作TEMP／HOME；只accident-scrubbing，唔係secret isolation。
- Output每stream尾32KiB tail（UTF8 boundary安全）；完整raw上限每stream16MiB private spill（狀態根目錄managed-command-output，工作區外）；每新run前只prune自己UUID dirs，最多32次／7日；raw不遮罩秘密。
- Timeout／abort殺process tree；Windows taskkill /T /F、POSIX process group；逃脫後代揸pipe都bounded settle cleanup-unconfirmed／outcomeUnknown:true，不永久hang。
- Nonzero exit係正常completed receipt，不自動retry；PowerShell native code同cmdlet／terminating failure truthfully非零；real async spawn ENOENT係spawn-failed，不假completed。

**真 packaged CUA（ignored manual UAT，不是CI fixture）**：真DeepSeek Flash Max在isolated workspace自主生成habit-loop-v2 **10 files、約2,328行**。最初只靜態評審；加入工具後模型自己提出並經fresh cards跑node --test、大型PowerShell add／checkin／list／stats／invalid／corrupt JSON smoke、project／cleanup inspection。真stdout：**34 tests、34 pass、0 fail、約7.8–8.2秒**；expected exit codes **0／1／2／3全部符合**；.smoke-data清理後不存在。Independent review後final hardened artifact（source clean28d6eee58、525,311,093bytes、payload SHA f8ddbe5e…b0591f）再真Max跑cd habit-loop-v2; node --test，真receipt exitCode0 completed，模型按receipt回報34/34。實際PATH Node係v22.23.2，唔係bundled Node24；外部bundled Node24獨立驗過34pass。Tool只前景、無persistent cwd／shell state／互動stdin／background；模型要自己串命令。

## 5. 驗證證據與範圍（不可拼成全綠）

| 範圍／基線 | 已核實證據 | 不代表 |
|---|---|---|
| GA sign-off baseline約7fa65a8d1 | Real DeepSeek Flash Max production Desktop host：Goal auto-round→真工作／測試→complete disarm；真OS killed teammate orphan recovery；packaged Windows x64 launch；native Deny no spawn／Allow exit receipt | 唔係最新HEAD全面重跑；只Windows x64 operator-supervised scoped GA |
| Team calibration | Bounded output16384／toolcap40／wall240s，同一two-module fixture **3/3 natural clean completion**；implementers真改檔、test_engineer真checks共8 pass receipts | Team6/7各曾MODEL_TRUNCATED後recover；非zero-failure；非universal success／cost SLA |
| rc4 R3 slices | bundled Node24 broad R3 **45 files／477 tests pass**；native-programmatic E2E等 **5 files／26 tests pass**；controlled fake SSE／recording fetch經production layers | 無live OpenAI／Anthropic calls、無hosted container lifecycle、無新packaged provider E2E；全部default-off |
| rc4 R1 confined check | 真WSL2 Ubuntu24.04／Linux Node24.22.3／real host＋fake model；mutable workspace drift不入snapshot | 其他OS未驗、缺WSL guest test skip；唔係arbitrary command sandbox |
| rc4 R4 migration／retention | offline staging／tamper／CLI regressions、durable intent crash recovery／leases | 只八allowlist journals；raw noncooperating writer仍可race；無auto GC／全apps rollback |
| Coupling audit | check-boundaries 92 packages／0 violations／0 legacy debt；import audit541 edges／0 undeclared type／0 cycles；targeted packed consumers pass | 文件明列accepted debt；full check:packages未重跑完成 |
| Post-rc4 managed command | package real-process **16/16**；facade／UI／host combined **4 files26 tests pass**；root tsc pass；boundary current93 packages0 violations；packed independent consumer audit exit0 | Host主覆蓋ordinary writable／readonly／fullaccess；未逐個live E2E mode switch／goal round／teammate combos |
| Real CUA recent fixes | 真DeepSeek Responses／Chat／Messages plain＋tools；Messages Max真approve／deny；真Max habit-loop-v2自己跑tests／CLI smoke；真PTC guarded writes／nested approvals／timeout pause；Goal budget／pause | ignored isolated manual UAT、私人真API creds，不等於repo CI每次證據；evidence files未入git |

歷史報告保留非全綠：production-readiness留更早whole-dir runs失敗／skip／env-gated tests，部分parallel interference；之後只targeted reruns。GA §6記full consumer audit在genuine consumer-computer-use host safety gate **INPUT_GAP_TIMEOUT**（desktop quiet confirmation）停低，兩次相同外部環境，action未派送；targeted packed consumers pass。**Full audit／whole repo all-tests未PASS，係residual verification gap，不是隱藏通過。**

## 6. 真實界限與影響判斷

### 6.1 最新 managed command

| 界限 | 日常本機影響 | 高風險／不受信任影響 | 處理 |
|---|---|---|---|
| Command批准後host-user權限：可讀其他accessible files、寫其他路徑、用network | **低**：正常開發者信任自己terminal／repo；跑tests正係目的；UI逐次原文可見 | **高**：不可信repo／instructions／模型輸出可令測試build script讀憑證／外傳；批准唔係containment | 非沙盒明示；env scrub只防意外；高風險另用OS sandbox／低權限帳戶／VM／離線機器 |
| Per-call fresh approval，連full-access都問 | **中低**：安全可trace；長任務多commands多cards／人手延遲，full-access用戶或覺煩 | 降自動誤執行，但人仍可慣性allow | 第一版保守；無durable allow-all／prefix grants，避V1／ZCode複雜bypass |
| Windows taskkill best effort、check-to-spawn TOCTOU、escape descendants | **低**：正常tests自然退出；timeout parent+grandchild真tests殺到；罕見detached daemon／刻意逃脫才unconfirmed | **高**：惡意並行程式可換workspace／逃tree／留process；唔係security boundary | bounded settle＋outcomeUnknown；docs／card明示；唔係container-grade |
| Raw spill不遮罩、可能留秘密 | **低中**：host-private state、私隨機dirs、mode意圖、7日／32次有限retention；自己機器 | **中高**：共享machine／同帳號惡意程式可讀；output可能意外含tokens；Windows POSIX mode enforce有限 | 不放workspace／公開log URL；有限retention；未來可更保守／redact；tools已scrub env |
| PowerShell semantics、Node PATH繼承 | **低**：Windows內建PowerShell，普通node／npm tests可用；與cmd／Git Bash／pwsh7語法有差 | 非主要安全問題 | Description明示平台shell；實跑Node PATH v22差異由模型誠實列；未有自選shell |
| Foreground only、stdin closed、無persistent shell／background | **中低**：典型tests／build smoke夠；互動debugger／server／watch未支援 | 降attack surface | 第一版bounded scope；真Max自己成功串cd; node --test同PS smoke |

**判斷**：對一般operator-supervised本機開發，剩餘界限影響 **唔大**：有清楚consent、真exit、bounded output／time、timeout／cancel、truthful uncertainty，自主test→debug loop已真跑通。**唔可以話安全全面解決**：若要求處理不受信任repo／plugin／remote users／共享高敏感機器，host-authority、無OS containment係重大gap，要額外sandbox或清楚限制部署。

### 6.2 其他分支級界限（與命令分開）

- **Scoped GA唔係universal GA**：Windows x64 operator-supervised；computer-use preview、unconfined checks、PTC writes、hosted slices都default-off／risk-gated；部分較早docs描述已由後續HEAD修正，以最新文件為準。
- **R3 protocols**：無live provider calls、partial container lifecycle、caller metadata唔係host授權邊界；全面產品化要再生命週期＋live acceptance。
- **Team quality**：3/3同一calibrated fixture，兩次曾truthful MODEL_TRUNCATED recovery；唔可承諾任意工作成功／固定成本。
- **Recovery**：abandoned-unknown保留unknown、可能喚醒付費turn、不能自動取消remote cost；operator id只channel label；root-goal orphan與teammate quarantine未統一狀態機；recovery／PTC最新packaged renderer互動未全面覆蓋，主要host RPC／component tests。
- **State durability**：raw storage validation、Windows durable unlink、部分directory fsync、非合作writer race、非allowlist journals未完成；正常關機／合作writer有防護，唔係formal proof everywhere。
- **Verification debt**：full pnpm check:packages／whole repo tests未all-green；targeted只affected scope；full audit gateway timeout真未完成，要quiet dedicated host／Proper Node24 toolchain重跑。
- **Unsigned**：GitHub CLI帳號確認；commits同既有rc releases未cryptographically signed；release signing正式廣泛GA前另決定。

## 7. 真run／review發現而修復的品質例子

1. rc3 packaged漏staging desktop-requests.cjs → 真startup修復。
2. R3 opaque continuation canonical JSON重開後key order變，replay fingerprint假拒絕 → canonicalize＋12新E2E。
3. Portable漏QuickJS worker／wasm → packaged run_code真不能跑；已bundle＋staged value42／timeout tests。
4. Nested workspace files只existing dirs：真Max由零開發flail目錄slash／path aliases；5607edc55 confined nonrecursive mkdir、拒symlink／junction／traversal、rollback own empty dirs；真Max即成功建10files。
5. Ordinary agent冇command tool：真Max生成34tests承認未runtime validated；§4 managed command補上，真Max自己跑34/34。
6. Independent review managed command：cleanup永久hang、PowerShell失敗假exit0、async spawn假completed、UTF8拆字、raw spill無限累積／partial orphan、audit缺case；全部修＋regression，final hardened artifact真Max重驗。
7. PTC真nested approvals deadlock／QuickJS等核准timeout誤殺已修並真CUA重驗。

## 8. 審核者重現入口

~~~powershell
git fetch origin
git switch feat/codex-tool-output
git rev-parse HEAD
git log --reverse --oneline v0.2.0..28d6eee58   # 192 commits
git diff --stat v0.2.0..28d6eee58
git diff --stat v0.2.1-neo-rc.4..28d6eee58     # unpublished
git show --stat eacac9acb
git show --stat 28d6eee58
git log v0.2.1-neo-rc.4..HEAD --format='%H %an <%ae> | %cn <%ce> | %G? | %s'
gh auth status
gh api user --jq '{login,id,html_url}'
~~~

功能HEAD diff summary：**1069 files changed、236,219 insertions(+)、10,005 deletions(-)**；包括production、tests、docs、licenses／generated assets，唔係236k production LOC。Boundary新package後 **93 workspace packages／0 violations**。Final ignored portable receipt（非發佈）：525,311,093 bytes、payload SHA-256 **f8ddbe5e6ab2f2a327fb1d28866958b689a9f0e409db78320ea47d8436b0591f**、source clean28d6eee58。

Node >=24（repo bundled Node24.22.3；系統Node22會令部分套件mkdtempDisposable失敗，係環境版本非 product defect）：

~~~powershell
node node_modules/vitest/vitest.mjs run packages/managed-command/test/managed-command.test.mjs packages/local-session/test/managed-commands.test.mjs apps/desktop/test/managed-command-approval.test.jsx apps/desktop/test/managed-command-host.test.mjs
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node scripts/check-boundaries.mjs
node audit/probe-independent-packages.mjs <temp-output-dir> --only managed-command
~~~

Root最後managed command combined **26 passed**、tsc exit0、boundaries 93 packages0 violations；packed managed-command audit exit0（14 invalid cases、zero real shell spawns）。其他里程碑引用各自報告基線，唔宣稱HEAD同一次全量run。主要證據：

- [Production readiness](./production-readiness-neo-active-workflows.md)
- [GA sign-off（scoped，Windows x64）](./ga-signoff-neo-active-workflows.md)
- [GA3 protocol disposition](./ga3-public-protocol-disposition.md)
- [GA4 recovery disposition](./ga4-recovery-product-gap-disposition.md)
- [rc4 expansion verification log](./rc4-expansion-verification-log.md)
- [Coupling remediation report](./coupling-remediation-report.md)
- [Model extension ownership](./model-extension-ownership.md)
- [Managed command README](../packages/managed-command/README.md)
- [rc4 release notes](./releases/v0.2.1-neo-rc.4.md)

## 9. 結論與待授權發佈動作

Feature branch有真實、可重跑、多層次證據，保留negative／incomplete結果，亦修過多個真run找到的defect。作 **operator-supervised本機Windows x64工作台** 審核，工程上可交付審查；如要宣稱universal GA／不受信任程式碼安全執行／所有protocols完整產品化，§6仍有實作同驗證gap。

本次只授權身份核查、文件、commit／push現有feature branch。**未做亦未獲本次授權**：merge main、stable version bump、新tag／GitHub release、覆寫rc4、簽章、更新installed app。
