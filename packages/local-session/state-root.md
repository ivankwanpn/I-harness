# State-root identity + offline migration (selected state-scoped bound journals)

This slice adds the foundational state-root manifest and a bound-journal helper; it does **not** claim complete R4A relocation coverage.

## Implemented

- `src/state-root.mjs`
  - `<stateRoot>/.ih-neo-state.json` shape `{kind:'ih-neo/state-root',schema:1,stateId:<64 lowercase hex>}`, generated with 32 random bytes.
  - `ensureStateRoot(stateRoot)` is writable-only lazy creation: `mkdir` then exclusive `open(..., 'wx', 0o600)`, fsync best effort, and concurrent `EEXIST` callers converge by reading the completed manifest (small bounded race retry for in-progress writer). It never replaces/repairs an existing manifest. Malformed/invalid manifests throw `STATE_ROOT_INVALID`.
  - `readStateRoot(stateRoot)` is passive: missing file → `null` legacy root; it never creates directories, files, locks or manifest.
  - `stateRootManifestPath`, constants exported; manifest path never leaves the supplied root.
- `src/bound-journal.mjs`
  - `boundFeatureJournal(storage, root, id, header, {stateRoot})` returns `{read,change,append}` compatible with `featureJournal`.
  - New writable journals lazily ensure the manifest, then create the commit log with digest-covered header field `stateBinding: {kind:'ih-neo/state-root-binding',schema:1,stateId,journalId:id}`. Missing-journal reads remain passive and create nothing.
  - Bound journals validate the commit log header binding and current root manifest on read/write. Missing or mismatched manifest throws `RELOCATION_REQUIRED` before default projection, new writer creation, append or ledger create. Correct-root reopen works unchanged.
  - Legacy unbound journals (original header without `stateBinding`) remain readable and writable in place unchanged; no manifest is created and no silent adoption occurs.
  - Note: binding lives in the commit-log header, not a reserved appended row. This keeps existing featureJournal rows/revisions untouched but means explicit append-only adoption of a legacy prefix cannot be implemented without a redesign; migration is not implemented in this slice.
- Wiring (optional `stateRoot`, omitted preserves legacy behavior):
  - `ptc-runs`: `createPtcRunJournal` localWorkspace calls pass actual `stateRoot`.
  - `.ptc-mode`: `ptcMode(storage, root, sessionId, birth, authorize, {stateRoot})`; bounded read delegates to the validating journal reader (legacy omitted behavior keeps original passive raw reader); Desktop gate/status/set pass `ws.stateRoot`.
  - `.teammates-mode`: `teammatesMode(..., {stateRoot})`; Desktop calls pass `ws.stateRoot`.
  - `goals-v3`: `sessionGoalV3(..., {stateRoot})`; `goal-v3-runs`: `goalV3RunJournal(..., {stateRoot})`; localWorkspace `goalV3For`/`goalV3RunsFor` pass actual `stateRoot`.
  - teammates service ledger + dispatch: `createTeammatesLedger(..., {stateRoot})` binds both journals; supervisor forwards `stateRoot`; `createTeammatesService({stateRoot})` forwards to ledger reader, supervisor, actor binding journal (`createTeammateActorHost({stateRoot})`) and passive `readTeammatesOperatorState`; Desktop teammateServiceFor/read pass `ws.stateRoot`. `localWorkspace` facade exposes read-only `stateRoot`.
- Desktop PTC gate (`ptcGate`) and `ptcModeStatus` rethrow `RELOCATION_REQUIRED` instead of returning false/mode-invalid; other errors preserve prior behavior. PTC mode set propagates errors normally.

## Not implemented / explicit gaps

- **Offline migration covers eight allowlisted bound journal areas: state-scoped `ptc-runs`/`goal-v3-runs`/`goals-v3`, workspace-scoped `ptc-mode`/`teammates-mode`, and explicit teammate-service `teammates-events`/`teammates-dispatch`/`teammates-actor`**; other teammate-service files, v1/v2 session-goal, session logs/history and other journals are not migrated. Details below.
- **Still unbound:** session-goal (v1/v2), team board, permission audit/plans, model presentation, summaries, workflows and other feature journals outside this selected slice. Direct callers omitting `stateRoot` intentionally remain legacy/unbound (including existing local-session unit fixtures).
- **`relocateNativeSession` unchanged**; it does not inspect/reject bound teammate journals.
- **No retention GC/cleanup design.**
- Existing legacy unbound journals remain readable/writable; fresh selected writes with real `stateRoot` create the state-root manifest and bound headers. Desktop regression helpers that inspect bound teammate ledgers must pass the same `stateRoot`.

## Offline bound-journal migration (`state-journal-migrate.mjs`)

`migrateBoundStateJournals({sourceRoot,targetRoot,journals}, options?)` exported from local-session.

- Explicit locator list required: `journals: [{area,relativePath}]`, nonempty, unique/non-overlapping.
  - Supported areas: `ptc-runs` (header kind `ih-neo/ptc-runs`), `goal-v3-runs` (`ih-neo/goal-v3-run`), `goals-v3` (`ih-neo/session-goal-v3`), `ptc-mode` (`ih-neo/ptc-mode`), `teammates-mode` (`ih-neo/teammate-mode`), `teammates-events` (`ih-neo/teammates`), `teammates-dispatch` (`ih-neo/teammates-dispatch`) and `teammates-actor` (`ih-neo/teammates-actor`).
  - State-scoped relativePath: `<area>/<64hex workspaceKey>/<64hex directoryId>/<64hex birth>`.
  - `goals-v3` main goal journal: `goals-v3/<64hex workspaceKey>/<64hex directoryId>/<64hex birth>` (real `<stateRoot>/goals-v3/<workspaceKey>/<directoryId>/<birth>/session.v<N>.jsonl`), header kind `ih-neo/session-goal-v3` schema 1 with matching sessionId/birth/binding stateId/journalId. Staged rows are validated with production `sessionGoalV3(...).state()` against the staged manifest. Legacy unbound goals-v3 is refused `STATE_MIGRATION_LEGACY_UNBOUND`.
  - Workspace-scoped mode relativePath: `sessions/<64hex workspaceKey>/.ptc-mode/<64hex birth>` or `sessions/<64hex workspaceKey>/.teammates-mode/<64hex birth>` — the real `<stateRoot>/sessions/<workspaceKey>/<ws.root>/.ptc-mode/<birth>/session.v<N>.jsonl` layout. Only that exact allowlisted mode journal generation is copied; sibling session logs/history, other modes and `.teammates-service/*` subtrees are ignored and never copied. POSIX separators only, no absolute/traversal/dot/empty segments; no recursive tree scan.
  - Teammate-service relativePaths (one explicit exact journal; no recursive subtree scan):
    - `teammates-events`: `sessions/<64hex workspaceKey>/.teammates-service/<16hex birthPrefix>/ledger/<64hex eventJournalId>` (header `ih-neo/teammates`).
    - `teammates-dispatch`: `sessions/<64hex workspaceKey>/.teammates-service/<16hex birthPrefix>/ledger/<64hex dispatchJournalId>` (header `ih-neo/teammates-dispatch`).
    - `teammates-actor`: `sessions/<64hex workspaceKey>/.teammates-service/<16hex birthPrefix>/actors/<64hex actorBindingJournalId>` (header `ih-neo/teammates-actor`).
  - Teammate IDs are checked: ledger IDs equal `teammatesLedgerIds(sessionId,birth)` event/dispatch hashes and `birth.slice(0,16)` equals path prefix; header `rootId` and `config.rootSessionId` cross-check; staged rows validated by real `createTeammatesLedger.read()/readDispatches()`. Actor binding ID equals sha256 of `JSON.stringify(['ih-neo/teammates-actor-log/v1',rootSessionId,rootBirth,memberId])`, `rootBirth.slice(0,16)` matches prefix, and staged rows must equal the bound member identity header.
  - Owner directory (`<journalRoot>/<birth>`) must contain only the single allowlisted commit-log generation file (`session.v<COMMIT_LOG_GENERATION>.jsonl`). Unknown files fail `STATE_MIGRATION_UNKNOWN_FILE`.
- Roots: absolute canonical real directories; source must exist and have valid `.ih-neo-state.json`; target must be absent or an empty fresh directory; same/nested/overlapping source and target rejected. Each path segment of selected journals and the manifest must be non-symlink/non-reparse; regular generation file only.
- Source journals must be already bound: raw header must carry `stateBinding` with kind/schema/journalId and stateId exactly equal to source manifest. Missing binding is refused with `STATE_MIGRATION_LEGACY_UNBOUND` (never copied/adopted); missing/invalid source manifest or mismatched binding refused before staging.
- Staging: private random sibling directory beside target; ordinary exclusive `open(...,'wx',0o600)` writes of manifest + journal bytes (no hardlinks); SHA-256 and byte size verified for source bytes and staged copy. Optional test hooks `afterStage({stagingRoot})` and `beforePublish({stagingRoot,targetRoot,sourceRoot})`.
- Validation before publish: staged journal copies are read through the real `boundFeatureJournal` reader against the copied target manifest (lock artifacts directed to a separate temporary lock root, never published); source is re-stat/re-hashed immediately before publish and must be unchanged (`STATE_MIGRATION_SOURCE_CHANGED` otherwise).
- Publish: target empty dir if pre-existing is removed and staging is atomically renamed to target; staged tree includes the copied `.ih-neo-state.json` (same `stateId`) and exact journal byte copies, so digests/rows/history stay identical. Target manifest is the commit marker. After publish the source manifest is atomically renamed to a unique `.ih-neo-state.revoked-<hex>.json` marker; source journal bytes are left intact.
- Failures before publish remove only owned staging/lock dirs; target stays absent or empty and source stays untouched/active. After publish there is no rollback; if source revocation fails the API throws `STATE_MIGRATION_REVOKE_FAILED` with `published:true` and both roots may be active until operator action.
- **Native writer lease coordination:** Neo feature journals already use `@ih-neo/session-commit-log` kernel writer leases and handle fsync. Migration derives each source journal id from `stateBinding.journalId` and native `lockRoot` = featureJournal `root` (parent of the `<journalId>` owner directory; default commit-log `lockRoot=options.root`). Before integrity copy/hash/reverification it acquires exclusive `acquireCommitLease(journalId,{lockRoot,deadlineMs:100})` for every selected source journal in deterministic sorted relativePath order, holds all through staging validation, target publish and source manifest revocation, and releases all in `finally`. A busy legitimate writer yields `STATE_MIGRATION_SOURCE_BUSY` naming area:relativePath, no target publish/staging leftovers and source untouched; earlier acquired leases are released. Raw writers ignoring native leases are not protected; target journals are not active at source paths and are not locked during staging.
- Crash window: after target rename (active target with same stateId) and before source manifest rename, both roots can temporarily be active; callers must run migration offline with all writers stopped. No directory fsync durability guarantee is claimed beyond per-file fsync best effort. No retention GC.
- Test hooks exist for staged tamper and source mutation injection; locks coordinate with legitimate native lease-holding writers only.

## CLI (`ih-neo relocate journals`)

`ih-neo relocate journals --source-home DIR --target-home DIR --journal <area>:<relativePath> [--journal ...]`

- Distinct command beside unchanged `ih-neo relocate ...` native-session transfer and `ih-neo relocate verify ...`; `--help` includes all three forms.
- `--source-home` / `--target-home` must be absolute normalized state-root paths (no relative, dot segments, forward-slash non-normalized Windows form). At least one explicit `--journal` is required; unknown flags/positionals, missing colon/relativePath, unknown areas and duplicate locators fail with `CLI_RELOCATE_JOURNAL_USAGE` plus usage/help. Traversal or malformed relative paths reach the migration API and fail `STATE_MIGRATION_INVALID_LOCATOR` before writes.
- Calls `migrateBoundStateJournals` directly. Success prints one JSON line `{ok:true,stateId,source,target,sourceRevoked:true,journals:[{area,relativePath,sha256,bytes}]}` — no journal row contents or secrets; `source`/`target` are operator-entered root paths only. Migration errors retain their codes (`STATE_MIGRATION_*`, `RELOCATION_REQUIRED`) and exit nonzero with no success JSON or partial-publish claim. No CLI discovery/list command.
- CLI allowlist is derived from `STATE_JOURNAL_MIGRATION_AREAS`, so `goals-v3`, mode locators and explicit teammate-service roles are accepted beside state-scoped locators.

## Explicit-retention cleanup (opt-in source duplicate deletion only)

`planStateJournalRetention({sourceRoot,targetRoot,journals})` is strictly read-only and returns `{ok:true,stateId,sourceRoot,targetRoot,eligible,alreadyRetained?,reason?,journals:[{area,relativePath,status,reason?,sha256?,bytes?,errorCode?}]}`.

- Plan is a read-only snapshot: it never creates lock files, deletes, renames or mutates sources/targets. Apply rechecks freshly under writer leases.

- Root eligibility requires: sourceRoot/targetRoot real canonical non-symlink directories; target active with valid `.ih-neo-state.json`; source active manifest absent; valid source `.ih-neo-state.revoked-<hex>.json` marker(s) with `stateId` matching active target. Active source, missing/invalid target manifest, missing/invalid/mismatched revoked marker or unsafe roots make every item `ineligible` with truthful reason; no mutation.
- Each explicit locator goes through the same 8-area allowlist/shape/bound-header validation. Source owner dir must contain only exact current bound generation file; target corresponding generation must exist, be regular/non-symlink with only expected owner file, bound `stateId===target stateId`, and SHA-256 + byte size exactly equal source. Source/target mismatch, tampered target, missing target, unknown files or symlink/reparse yield per-item `ineligible` (never delete). Source file absent while target remains valid under matching revoked marker/target -> `already-retained` (idempotent).
- `applyStateJournalRetention({sourceRoot,targetRoot,journals},{confirm})` requires explicit confirmation (`STATE_RETENTION_CONFIRM_TOKEN='apply-verified-retention'`, or `confirm:true`/`apply:true` for API callers); otherwise `STATE_RETENTION_CONFIRMATION_REQUIRED`. It recomputes a fresh plan; any ineligible item throws `STATE_RETENTION_PLAN_INELIGIBLE` with `.plan` and deletes nothing. Allowed statuses only `eligible` / `already-retained`.
- **Native lease acquisition before any unlink:** after confirm/plan and ineligible checks, apply derives native source lease targets for all `eligible` items and acquires all exclusive `acquireCommitLease(...)` leases in sorted relativePath order before the first fresh re-verification or unlink. Any conflict releases earlier leases and throws `STATE_RETENTION_SOURCE_BUSY` (area:relativePath) with zero deletions. All leases stay held through every re-verify/unlink and are released in `finally`; already-retained-only calls skip lease acquisition.
- Before each allowed unlink it recomputes a fresh single-item plan, rechecks source stateId/hash/size and regular-file lstat, then ordinary `unlink` only of the exact source generation file. It never deletes target, revoked markers, sourceRoot/targetRoot, empty dirs or sibling logs. Per-item results are `removed` / `already-retained` / `failed` with code; `ok:false` if any failed; no rollback across items and crash between items leaves truthful observable state for a repeat plan/apply. Legitimate native writers are excluded while leases are held; raw writers ignoring leases can still race.
- CLI: `ih-neo relocate journals-retain --source-home DIR --target-home DIR --journal <area>:<relativePath> [--journal ...] [--apply]`. Default is read-only dry-run plan; only explicit `--apply` performs cleanup. Unknown flags/malformed locators fail `CLI_RELOCATE_JOURNAL_USAGE` nonzero. Output is one JSON receipt; ineligible plan on `--apply` exits nonzero via `STATE_RETENTION_PLAN_INELIGIBLE` with no success output and no deletions. Repeated `--apply` reports `{ok:true,applied:false,results:[{status:'already-retained'}]}` idempotently.
- No age/size auto-retention, no scheduled cleanup, no retention GC policy. Only explicit operator invocation.
- Native Neo writers holding their normal kernel lease block migration/retention cleanup (`STATE_MIGRATION_SOURCE_BUSY` / `STATE_RETENTION_SOURCE_BUSY`); after process exit/OS lease release retry succeeds. Raw writers ignoring the lease remain unprotected. Existing commit-log handle fsync remains; migration/retention staging adds no directory fsync guarantee, and offline dual-active/revocation crash windows remain.

### Workspace-scoped gap

- Teammates-service migration is explicit per journal role/id; there is no recursive `.teammates-service` copy and no claim over other service entries (`board`, locks, unrelated files). Operators must select both ledger journals/all actor bindings they intend to keep; migrating a subset is supported but does not claim completeness.
- `goals-v3` main goal journals and `goal-v3-runs` tickets are separately allowlisted; migrating one does not imply the other. `session-goal` v1/v2, team board, permission audit/plans, summaries, workflows etc. remain unbound/unmigrated.
- Workspace modes are migrated by their actual path under `stateRoot/sessions/<workspaceKey>`, not arbitrary workspace directories; caller must supply the same locator shape.
