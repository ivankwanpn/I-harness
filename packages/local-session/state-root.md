# State-root identity (R4A bound-journal subset — offline migration still NOT implemented)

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

- **No offline `migrateStateJournals` API or CLI mode.** No staged copy/hash verification/source revocation/crash-window handling; legacy unbound journals remain in place.
- **Still unbound:** session-goal (v1/v2), team board, permission audit/plans, model presentation, summaries, workflows and other feature journals outside this selected slice. Direct callers omitting `stateRoot` intentionally remain legacy/unbound (including existing local-session unit fixtures).
- **`relocateNativeSession` unchanged**; it does not inspect/reject bound teammate journals.
- **No retention GC/cleanup design.**
- Existing legacy unbound journals remain readable/writable; fresh selected writes with real `stateRoot` create the state-root manifest and bound headers. Desktop regression helpers that inspect bound teammate ledgers must pass the same `stateRoot`.
