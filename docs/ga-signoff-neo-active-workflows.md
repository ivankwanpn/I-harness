# Neo 主動工作流 GA sign-off（scoped, Windows x64）

> 這份簽核只適用於下列版本與指定流程。後來的桌面版曾在系統代理環境遇到打包問題。後續修正與尚未驗證的發版情境見[桌面驗收紀錄](desktop-acceptance-2026-12-19.md)。

日期：2026-12-18。Branch `feat/codex-tool-output`，GA code baseline `7fa65a8d1`（audit example/docs after `06f536a49`；最新 docs commit 随后）。**未合併 main、未 publish／tag／upload／改 release／更新 installed app。**

## 判定

**Scoped GA sign-off：Windows x64、operator-supervised 一般工作區對話內建 active workflows 可作 production GA 交付。** 不包括下列 preview／operator-only／unsupported surfaces；它們明文 risk-gated，不暗示 parity。

## GA scope 已交付

- First-class Todo、Goal v3 auto-round human dock、六角色 live teammates、read-only task board、gate 化 read-only PTC host SDK。
- Host-owned bounded child tool/output budgets；truthful shutdown／orphan recovery；operator `abandoned-unknown` disposition／blocked UI，不偽造 terminal。
- OpenAI Responses hosted tool search eligible route default-off；canonical host discovery fallback；gateway/provider 安全接線。

## 真實驗收證據

- Real DeepSeek `deepseek-flash` reasoning max through production Desktop host: Goal自發 create→auto goal-origin round→真工作/測試→complete rev2 disarmed；basic tools loop；gated check真 exit receipt。Todo voluntary單代理0/3 negative、PTC0/1 negative、Board0 honest，不刷率。
- Calibrated repeated Team5–7 same bounds output16384／toolcap40／wall240s：**3/3 natural exit0 clean completion**，root idle一致 receipts，implementers true edits、test_engineer real checks 8 passed receipts、reviewer static，task4/4 hidden pass。Team6/7各一次 truthful MODEL_TRUNCATED child recovered；非zero-failure，只同一fixture。
- True OS forced-kill recovery helper process；graceful Desktop close-drain；real packaged Electron Windows x64 portable launch and native #32770 workspace-check Deny→denied no spawn／Allow once→exit0 stdout104ms；restart persisted modes。
- Latest broad relevant regression **22 files／130 tests passed**；root tsc、91-package boundaries clean。
- Real packed consumer audits PASS for `core`、`commit-log-journal`、`teammates`、`workspace-checks` after fixing genuine core/journal ES2024 prepack configs and adding independent teammates public API example. Clean portable artifact from57d216126: 943 files,524,378,792 bytes,payload SHA `cae678…`。
- Packaged GA2 ack negative truly rejected with stderr acknowledgement requirement；valid ack started title I-Harness alive4children stderr empty。

## Explicit exclusions／conditions

1. **Unconfined workspace checks**: operator-only preview requires startup `acknowledgeUnconfinedPreview:true` + every-call fresh native consent; NOT OS sandbox, excluded from default GA capabilities. See threat gate.
2. **PTC**: Desktop production read-only human opt-in QuickJS engine isolation; host-programmatic writes advanced operator-only, no Desktop UI. Not OS containment.
3. **Protocols**: only OpenAI Responses hosted tool search eligible route; Anthropic native/tool reference or programmatic calling、OpenAI client-executed search/programmatic calling NON-GOALS; canonical host fallback. OpenAI live account not tested per user proxy limitation；Anthropic live untested。
4. **Recovery**: operator nonterminal disposition delivered with unknown outcome and possible paid notice turn；no automatic cancellation of remote provider costs；journals relocation/retention not supported；operatorId is channel label not strong human identity。
5. **Quality caveats**: Team reliability demonstrated only representative two-module fixture N=3 calibrated, not universal model success/cost SLA. Provider DSML text defect in exhausted tools request remains upstream risk，Neo不parse/strip。No OS sandbox for PTC beyond QuickJS engine.
6. **Final audit environment exception**: Full `probe-independent-packages` under bundled Node24 successfully passes package prepare/pack/install/typecheck across packages then stops at genuine `consumer-computer-use` host safety gate `INPUT_GAP_TIMEOUT` because desktop could not confirm quiet；two retries same external environment condition, action not dispatched. Not a product exception bypass；targeted packed consumers for all changed packages PASS。Packaged GA4 recovery UI only JSDOM＋true Desktop RPC integration, not latest packaged renderer interactive click。These are residual verification gaps, not hidden passes。

## Release actions still requiring explicit user authorization

Merge main、version bump、tag、GitHub release upload、signing、replace existing installer/rc.3、live provider spend budget approval are NOT performed。

**Signed engineering recommendation:** ship delivered GA-scope workflows to operator-supervised users with above exclusions; keep preview flags default off and disclosures visible. Expand evidence for diverse Team workloads and run full CUA consumer audit on a quiet dedicated host before broader unsupported-surface claims.
