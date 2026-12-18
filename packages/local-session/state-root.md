# State-root identity (R4A coherent subset — NOT full architecture)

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
- Wiring: only the state-root-scoped `ptc-runs` journal (`createPtcRunJournal` called from `localWorkspace` with `stateRoot`) uses `boundFeatureJournal`. Existing `ptc-host.test.mjs` 28 tests pass with bound fresh journals.

## Not implemented / explicit gaps

- **No offline `migrateStateJournals` API or CLI mode.** No staged copy/hash verification/source revocation/crash-window handling; legacy unbound journals remain in place.
- **Not bound:** `.ptc-mode`, `.teammates-mode`, teammates service ledger/dispatch/actor bindings, goals-v3/goal-v3-runs, session-goal/team board/other feature journals. `ptcMode`/`teammatesMode`/`teammates-ledger` constructors still call plain `featureJournal`; `boundFeatureJournal` is available for future wiring.
- **No Desktop PTC gate change:** Desktop still catches all mode-read errors as false; `RELOCATION_REQUIRED` propagation is not wired for Desktop modes because those journals are not yet bound and the Desktop root-to-manifest mapping is unresolved.
- **`relocateNativeSession` unchanged**; it does not inspect/reject bound teammate journals.
- **No retention GC/cleanup design.**
- Existing ptc-runs legacy journals remain readable; fresh PTC run writes through `localWorkspace.ptcRuns()` now create the state-root manifest and a bound header.
