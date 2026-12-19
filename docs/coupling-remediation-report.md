# Whole-project coupling audit and remediation

Baseline audit at987957051; final branch commits through5229741b5. Readonly reviews covered all89 original packages/2apps, then current whole workspace.

## Final verified boundary metrics

- check-boundaries:92 workspace packages,0 violations,0 legacy runtime debt.
- Current audit-imports .:92 packages,541 production edges, all access=package,0 undeclared runtime/type,0 cycles.
- All original89 packages have manifest README public entry tests test script. New @ih-neo/test-support has public exports/types/README/own tests and passed independent packed consumer probe.
- Production source has no references to @ih-neo/test-support or moved root fixtures.

## Remediated production/responsibility findings

- 5a5993d43 provider-native strategies removed from generic core/contracts/ih-text-model/model-runtime/composition wrappers; neutral opaque ModelExtensionPort/Request/Lookup; adapters own bind, request encoding, continuation and OpenAI client-search loop. Neutrality guard rejects provider vocabulary/wire names in core/portable contracts and client-search/provider dialect orchestration in bridge.
- b06e8cb96 provider-config legacy nativeToolSearch/nativeProgrammatic settings are opaque frozen plain JSON; generic runtime no vendor modes. OpenAI/Anthropic constructors authoritatively validate own modes/models/shape; unknown/cross-vendor/malformed fail closed; wellformed ineligible route/model default-off ordinary unchanged.
- 6d0f6c2f2 nested one-shot approval binding/policy revision/scope/evidence owned by @ih-neo/approval-policy; Desktop FIFO transports queue/cards and evaluates through public policy API. Top-level durable semantics unchanged.
- 7d0c421f8 local state manifest/staging/intent/revocation/rollback use strict handle fsync/public fs-lock durablePublish no-replace; injected failures no false durable/published/rolledBack claims. Remaining POSIX directory publication strict rename+parent fsync and Windows no durable unlink primitive documented, raw storage validation still debt.
- 88a4bbcf9 commit-log-journal copy final publication public fs-lock durablePublish; diagnostic format uses session-commit-log public generation/codec helpers; direct runtime deps declared/locked. Validation subset/streaming/path checks remain local.
- 98d7191a2 meteredModel forwards arbitrary attested capabilities (nativeProgrammatic regression); modelInput projects native fields exact frozen shape; boundary selftest derives real workspace count.

## Test boundary improvements

- 7de/7fde7f37a apps CLI/Desktop declare missing workspace/vitest devDeps offline locked. local-session owns copied wire fixtures;7 cross-package private helper reaches removed. Four adapter integration tests and five adapter runtime-compat type suites moved to consumer local-session, breaking test-only six-package SCC without devDependency cycle.
- 5229741b5 new independent @ih-neo/test-support owns fake model servers, reference/project-reference/atomic fixtures and image assets; six root audit helpers compatibility re-export only;89 test files migrated CLI11 desktop56 local-session15 root7; direct devDeps locked. Undeclared external tests178->0 and workspace29->0 as measured; many relative escapes removed.

## Accepted remaining debt (not production graph violations)

- Repository-level test harness references15 across13 files to probe*/portable-probe/qualify helpers; these are root integration harness subprocess entrypoints, not shipped package dependencies. Existing apps tests may still reach baseline/private local-session source seams; moving all is separate test harness refactor.
- Test-only public options testCrashAt/testFailAt/afterStage/beforePublish and process-global setModelRuntimeFactoryForTest remain injection seams; documented debt to move behind injected IO/test-support contract.
- Legacy rc4 programmaticOnly/explicitDirect core alias retained for direct caller compatibility; new path uses adapter-owned ports.
- R1 confined snapshot policy/orchestration remains in composition local-session using only public proposal-verifier/test-artifacts/git-workspace APIs; static import compliant, possible future ownership extraction.
- Portable builder still resolves historically private worker/asset source paths; should become package-owned public build exports.
- Existing per-package settings/sidebar entries predate work and are explicitly pending workbench redesign. New Team-only floating panel is user-approved DSH/Neo design exception.
- Full check:packages independent installs not rerun to completion; bounded affected packs/test-support/new deps verified. Some existing downstream relocation/dispatch spot failures require separate classification, not counted as repaired.

Goal scoped to confirmed actionable coupling violations is complete at5229741b5; residuals above require separate deliberate refactors and are not represented as zero debt. Published rc4 remains4747d7cde.