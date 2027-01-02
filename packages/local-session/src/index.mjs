import {
  savedOutputTool,
  workspaceOutputs,
  publishedOutputRef,
  withRecordedOutputViews,
} from './saved-outputs.mjs'
import { createWorkspaceRelations } from './session-relations.mjs'
import { jobParentInput } from './job-origin.mjs'
import { createHash } from 'node:crypto'
import { lstat, mkdir, opendir, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveSettingsPath } from '@ih-neo/provider-config'
import { openRuntime } from './runtime-modules.mjs'
import { mountSessionTools } from './tool-profile.mjs'
import { modelUsageStore } from './usage-store.mjs'
import { localPrices, usageExpense } from './prices.mjs'
import { agentTurnRecords, agentUsageDetails, teamUsageDetails, turnUsage } from './teammate-usage.mjs'
import { checkEvidence, goalTurnIntegration, programChecks, turnVerification } from './teammate-verification.mjs'
import { catalogStamp } from './receipt-prices.mjs'
import { visitUsage } from './usage-rows.mjs'
import { readUsageSource, createUsageView } from './usage-view.mjs'
import { usageTimeZone } from './usage-scope.mjs'
import { sessionTodoList, sessionTodoTools } from './session-todos.mjs'
import { skillBrowser, projectSkillTool } from './session-skills.mjs'
import { projectNotes, readNotesTool } from './workspace-notes.mjs'
import { sessionGoal } from './session-goal.mjs'
import { watch as watchGoalSession } from 'node:fs'
import {
  goalRunStorage,
  isGoalInput,
  hasOriginalJobDispatch,
  observeCommittedJobCharges,
} from './goal-run-store.mjs'
import { goalSources } from './goal-sources.mjs'
import {
  guardGoalModel,
  sameGoalRound,
  saveGoalCost,
  syncGoalUsage,
  protectGoalTools,
  checkGoalStep,
  reserveGoalJob,
  allowGoalRetry,
} from './goal-run-model.mjs'
import { goalRoundTools, verifiedGoalObservation } from './goal-round-evidence.mjs'
import { activeProgress } from './active-progress.mjs'
import { localToolBatchPolicy } from './tool-repetition.mjs'
// Host contract boundary for the experimental computer-use policy core. This
// package is a static re-export only: no native port, approval port or tool is
// registered by local-session. Hosts must inject them explicitly.
export {
  ALWAYS_SYSTEM_INPUT_METHODS,
  CuaError,
  NativeError,
  ConsentStore,
  KEYBOARD_METHODS,
  SYSTEM_INPUT_METHODS,
  assertMethod,
  createComputerUseRegistry,
  createConsentPort,
  createCua,
  decideInputGap,
  disruptionLevel,
  isSystemInputMethod,
  normalizeInputGap,
  normalizeModifiers,
  resolveWindowPoint,
  systemInputAvailable,
} from '@ih-neo/computer-use'
// Injectable host boundary and gated SessionTool package for computer-use.
// Static re-export only: local-session does not create a host, register tools,
// attach a native provider, or wire any of this into production.
export {
  COMPUTER_USE_TOOLS,
  ComputerUseHostError,
  CuaHostError,
  HOST_ERROR_MESSAGES,
  MAX_SESSION_TOKENS,
  createComputerUseHost,
  createComputerUseInputGate,
  createComputerUseToolPackage,
  sanitizeError as sanitizeComputerUseHostError,
} from '@ih-neo/computer-use-host'
export { readRepeatNotice, committedRepeatNotice } from './tool-repetition.mjs'
export { workspaceFileChange, hasWorkspaceProgramEdits } from './workspace-turn-changes.mjs'
export { programReceipts } from './ptc-receipts.mjs'
export { isGoalInput } from './goal-run-store.mjs'
export { createGoalRunner } from './goal-runner.mjs'
export { sessionGoalV3, SESSION_GOAL_V3_JOURNAL_KIND } from './session-goal-v3.mjs'
export {
  TEAMMATES_DISPATCH_JOURNAL_KIND,
  TEAMMATES_LEDGER_KIND,
  createTeammatesLedger,
  teammatesLedgerIds,
} from './teammates-ledger.mjs'
export { createTeammatesSupervisor } from './teammates-supervisor.mjs'
import { directWorkspaceCheck } from './direct-workspace-check.mjs'
import { teammateChildSessionId } from './teammates-actor-host.mjs'
export {
  TEAMMATE_ACTOR_CAPABILITIES,
  createTeammateActorHost,
  createConfinedTeammateActorHost,
  normalizeTeammateMaxOutputTokens,
} from './teammates-actor-host.mjs'
export {
  TEAMMATES_POLICY_PROMPT,
  createTeammatesService,
  readTeammatesOperatorState,
} from './teammates-service.mjs'
export { TEAMMATE_TOOL_NAMES, createTeammatesTools } from './teammates-tools.mjs'
export { latestLead } from './teammates-delivery.mjs'
export { TEAM_BOARD_JOURNAL_KIND, createTeamBoardService, readTeamBoardPassive, teamBoardJournalId } from './team-board.mjs'
export { TEAM_BOARD_DEFAULT_MAX_TASKS } from '@ih-neo/agent-team'
export {
  TEAM_BOARD_MUTATE_TOOL_NAMES,
  TEAM_BOARD_READ_TOOL_NAMES,
  TEAM_BOARD_TOOL_NAMES,
  createTeamBoardTools,
} from './team-board-tools.mjs'
export { TEAMMATES_MODE_JOURNAL_KIND, teammatesMode } from './teammates-mode.mjs'
export { PTC_MODE_JOURNAL_KIND, ptcMode } from './ptc-mode.mjs'
export { goalV3Tools } from './goal-v3-tools.mjs'
export { committedGoalOutcome, goalVerificationDiagnostic } from './goal-verification-diagnostic.mjs'
export {
  requiresRecordedApproval, recoveryFileKey, toolNotStarted, recoveryArgsDigest, recoveryOperationKey, commandSucceeded,
} from './tool-recovery.mjs'
export {
  GOAL_V3_COORDINATOR_CODES,
  GOAL_V3_ROUND_INPUT_PREFIX,
  GOAL_V3_RUN_JOURNAL_KIND,
  createGoalV3Coordinator,
  goalV3RoundInputId,
  goalV3RoundPrompt,
  goalV3RunJournal,
  isGoalV3RoundInput,
} from './goal-v3-coordinator.mjs'
import { sessionToolCatalog } from './deferred-tools.mjs'
import {
  createPtcRunCodeTool,
  loadPtcQuickJsRuntime,
  normalizePtcConfig,
  readRecordedPtcRun,
  validatePtcToolDeclarations,
} from './ptc-host.mjs'
import { withPtcApprovalWait } from './ptc-approval-wait.mjs'
import { programMemory } from './ptc-registry.mjs'
import { teammateInstructions } from './teammates-service.mjs'
import {
  createTeamPresentationIndex, handledTeamNotice, retiredTeamReports, teamAssignmentStart, inlineTeamInputs,
  observedTeamNotices, readTeamActivity, settledTeamNoticeIds, supersededTeamNotice,
} from './teammates-delivery.mjs'
import { createPtcRunJournal } from './ptc-runs.mjs'
import { readPlanTool } from './read-plan.mjs'
import { chatDelegation } from './chat-delegation.mjs'
import { createSessionHooks } from '@ih-neo/hooks'
import * as fsLock from '@ih-neo/fs-lock'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { completedContext } from './completed-inputs.mjs'
import { connectedServices } from './connected-services.mjs'
import { officialDocsTool } from './official-docs.mjs'
import { workspaceForks } from './fork-sessions.mjs'
import { configuredInstructionBytes, guidanceSource, projectGuidance } from './project-instructions.mjs'
import { userInstructions } from './user-instructions.mjs'
import { discoverGuides, guideDirectories } from '@ih-neo/project-instructions'
import { ownerChanged } from '@ih-neo/session-fork'
import { readForkHistory } from './fork-history.mjs'
import { createUsageSummary, meteredModel } from '@ih-neo/model-usage'
import { jobMeasurements } from './model-job-usage.mjs'
import { usageReporter } from './usage-reporter.mjs'
import { retryJournal } from './retry-progress.mjs'
import { createUsageRequestReader } from './usage-requests.mjs'
import { copyTurnOrigin, inputImages, openTextSession, sameImages, sameReferences, sameTurnOrigin } from '@ih-neo/core'
import {
  assertTextJournalHeader,
  readTextJournal,
  readDiagnosticTextGeneration,
  commitLogJournal,
  findTextJournalInput,
  turnOriginJournalHeader,
} from '@ih-neo/commit-log-journal'
import {
  newProposalBinding,
  initialProposalFileNames,
  initialProposalFileBytes,
  initialProposalFilePage,
  stagedWorkspaceDiff,
  gitChangesTool,
  readGitChanges,
  readDirectoryStatus,
  prepareGitWorktree,
  openGitProposal,
  proposalBinding,
  trackedAndUnignoredFiles,
} from '@ih-neo/git-workspace'
import { effectiveInstructions, ihTextModel } from '@ih-neo/ih-text-model'
import { foregroundPrompt, promptVersion } from './prompts.mjs'
import {
  workspaceEditTools,
  workspaceFileByteReader,
  workspaceFileReader,
  workspaceItem as resolveWorkspaceItem,
  workspaceReadTool,
  workspaceBatchReadTool,
  workingFileNames,
  indexFileNames,
  findFilesTool,
  searchTextTool,
  workspaceReadFileDefinition,
  findFilesDefinition,
  searchTextDefinition,
} from '@ih-neo/workspace-tools'
export { searchFileIndex } from '@ih-neo/workspace-tools'
import { nodeTestTool } from '@ih-neo/proposal-verifier'
import { historyByteBudget, openToolResultPages, openActiveTurnWindow } from '@ih-neo/history-context'
import { openRecordedEvidence, missingTurnEvidence } from './recorded-evidence.mjs'
import { localFailure, withResource } from './resource.mjs'
import { takeSessionDiagnostics } from './session-diagnostics.mjs'
import { workspaceDeliveries } from './deliveries.mjs'
import { projectSources } from './project-sources.mjs'
import { projectSourceTools, sourceApproval } from './project-source-tools.mjs'
import { projectSourceHistory } from './project-source-history.mjs'
import { projectDeliveries } from './project-delivery.mjs'
import { operatorProposal, proposalRewind } from './proposal-rewind.mjs'
import { turnChanges } from './turn-changes.mjs'
import { workspaceRestores } from './workspace-restore.mjs'
import { isWorkspaceSession } from './workspace-access.mjs'
export { isWorkspaceSession } from './workspace-access.mjs'
import { workflows } from './workflows.mjs'
import { sessionPresets, presetTools } from './session-presets.mjs'
import { parseAgentPreset } from '@ih-neo/agent-preset'
import { webSearchSettings } from './web-search-settings.mjs'
import { sessionTitles, titleFallback } from './session-titles.mjs'
import { videoModel, videoTransport, isVideoInput } from './video-model.mjs'
import { codingReview } from './coding-suggestions.mjs'
import { relatedWork } from './related-code.mjs'
import { runSourceSearch } from './source-search.mjs'
export { localFailure, withResource }
export { createOperatorQuestions } from './operator-questions.mjs'
export { codingSubscriptions } from './coding-subscriptions.mjs'
export { patchStatus } from './patch-status.mjs'
import {
  restoreInputModel,
  selectModel,
  modelDirectory,
  hasDirectModelRoute,
  legacyToolSearchCapabilities,
  legacyProgrammaticCapabilities,
} from './model.mjs'
import { cacheContinuity, comparisonReceiptHash } from './cache-continuity.mjs'
import { subscriptionHistory } from './subscription-history.mjs'
import { createModelWork } from './model-work.mjs'
import { reviewedWorkspaceFile } from './reviewed-workspace-file.mjs'
import { turnPresentations, presentModel } from './model-presentation.mjs'
import { questionWaitPreferences } from './question-wait.mjs'
import { subagentCapacity } from './subagent-capacity.mjs'
export { explicitStopRequested, continuationRequested, holdRequested, readOnlyAssignment } from './operator-stop.mjs'
import { featureJournal } from './feature-journal.mjs'
import { sessionGoalV3 } from './session-goal-v3.mjs'
import { allowGoalV3Retry, goalV3Meter, readGoalV3TurnUsage, withGoalV3Receipts } from './goal-v3-usage.mjs'
import { GOAL_V3_TOOL_NAMES, goalClosingReply, goalV3Suggestion, goalV3Tools, goalV3TurnControl } from './goal-v3-tools.mjs'
import {
  createGoalV3Coordinator,
  goalV3RunJournal,
  isGoalV3RoundInput,
} from './goal-v3-coordinator.mjs'
import { renameWork } from './rename-work.mjs'
import { renameTools } from './rename-tools.mjs'
import { providerSettings } from './provider-settings.mjs'
import { reviewerSettings } from './reviewer-settings.mjs'
import { workspaceExtensions } from './workspace-extensions.mjs'
import { extensionMarket } from './extension-market.mjs'
import { automationStore } from './automations.mjs'
export { automationRunner, occurrenceInput } from './automations.mjs'
import { observeForegroundInput } from './meter-checkpoint-link.mjs'
import { workspaceInputMeter, turnInputDetails } from './input-meter.mjs'
import { legacyPlanAccess } from './plan-mode.mjs'
import { historyWithSummary, scopedTaskHistory } from './summary-window.mjs'
import { createWorkspaceJobs, jobStatusTool, startVerification } from './jobs.mjs'
export { publicJobReceipt } from './jobs.mjs'
import { referenceWork } from './reference-work.mjs'
import { projectTestRuntime } from './project-test-runtime.mjs'
import { projectTests } from './project-tests.mjs'
import { projectCommands } from './project-commands.mjs'
import { projectConfigBrowser } from './reference-projects.mjs'
import { typeCheckTool } from './typecheck.mjs'
import { sessionImageStore, inspectInputImages, inspectToolImages } from './images.mjs'
export { readImageFiles, checkImagePayloads, inspectToolImages } from './images.mjs'
export { historyByteBudget }
export { selectModel, restoreInputModel, modelDirectory, hasDirectModelRoute } from './model.mjs'

/** Keep actor transcripts available to recovery, diagnostics and usage reporting.
 * Only hide managed, host-only sessions from user conversation surfaces. Older
 * builds allowed opening a child, so preserve it if a human ever wrote there.
 * @param {string} id
 * @param {Parameters<typeof readTextJournal>[0]} log
 */
export function isTeammateTranscript(id, log) {
  if (!/^teammates-[a-f0-9]{32}$/.test(id)) return false
  let delivered = false
  for (const { fact } of readTextJournal(log)) {
    if (fact.type === 'steer/admitted' || fact.type === 'aside/admitted') return false
    if (fact.type !== 'input/admitted') continue
    if (fact.origin?.kind !== 'host' || fact.origin.purpose !== 'teammate') return false
    delivered = true
  }
  return delivered
}
export { verifyNativeRelocation } from './relocation/verify.mjs'
export { relocateNativeSession } from './relocation/transfer.mjs'
export {
  STATE_ROOT_BINDING_KIND,
  boundFeatureJournal,
} from './bound-journal.mjs'
export {
  STATE_ROOT_KIND,
  STATE_ROOT_MANIFEST,
  STATE_ROOT_SCHEMA,
  ensureStateRoot,
  readStateRoot,
  stateRootManifestPath,
} from './state-root.mjs'
export {
  STATE_JOURNAL_MIGRATION_AREAS,
  STATE_MIGRATION_INTENT_FILE,
  STATE_REPAIR_CONFIRM_TOKEN,
  STATE_RETENTION_CONFIRM_TOKEN,
  applyStateJournalRepair,
  applyStateJournalRetention,
  migrateBoundStateJournals,
  planStateJournalRepair,
  planStateJournalRetention,
  recoverStateJournalMigration,
} from './state-journal-migrate.mjs'
export {
  CONFINED_SNAPSHOT_CHECK_KIND,
  CONFINED_SNAPSHOT_CHECK_POLICY,
  runConfinedSnapshotCheck,
} from './confined-snapshot-check.mjs'
export {
  CONFINED_SNAPSHOT_COMMAND_KIND,
  CONFINED_SNAPSHOT_COMMAND_POLICY,
  confinedSnapshotCommandPolicyDigest,
  runConfinedSnapshotCommand,
} from './confined-snapshot-command.mjs'
export {
  CONFINED_SNAPSHOT_CHECK_TOOL_NAME,
  CONFINED_SNAPSHOT_COMMAND_TOOL_NAME,
  CONFINED_SNAPSHOT_CHECK_CONFIG_ENV,
  CONFINED_SNAPSHOT_CHECK_WARNING,
  CONFINED_SNAPSHOT_COMMAND_WARNING,
  normalizeConfinedSnapshotCheckConfig,
  loadConfinedSnapshotCheckOperatorConfig,
  createConfinedSnapshotCheckRuntime,
  createConfinedSnapshotCheckRuntimeFromEnv,
} from './confined-snapshot-check-host.mjs'
export { readForkHistory } from './fork-history.mjs'
export {
  PTC_RUN_RESULT_TYPE,
  PTC_RUN_RESULT_VERSION,
  readRecordedPtcRun,
} from './ptc-host.mjs'
export {
  PTC_RUN_JOURNAL_ENTRY_KIND,
  PTC_RUN_JOURNAL_ENTRY_VERSION,
  PTC_RUN_JOURNAL_KIND,
  PTC_RUN_JOURNAL_SCHEMA,
  canonicalPtcRunRecord,
  recoverCommittedProgram,
  createPtcRunJournal,
} from './ptc-runs.mjs'

const hash = (value) => createHash('sha256').update(value).digest('hex')
const pathKey = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
/** @typedef {import('./saved-outputs.mjs').SavedOutputReader} SavedOutputReader */
/** @typedef {import('./runtime-modules.mjs').RuntimeServices} RuntimeServices */
/** @typedef {import('./project-sources.mjs').ResolvedProjectSource} ResolvedProjectSource */
/** @typedef {{id:string,primaryFolderId:string,folders:readonly {id:string,project:string,directoryId:string,path:string,name?:string,membership?:string}[]}} ProjectSelection */
/** @typedef {NonNullable<import('@ih-neo/core').SessionOptions['requestApproval']>} CoreApproval */
/** @typedef {(...args:[call:Parameters<CoreApproval>[0],ctx:Parameters<CoreApproval>[1],effect:Parameters<CoreApproval>[2], modelWork?:Awaited<ReturnType<ReturnType<typeof createModelWork>['approval']>>, testRuntime?:Awaited<ReturnType<ReturnType<typeof projectTests>['approval']>>,command?:Awaited<ReturnType<ReturnType<typeof projectCommands>['approval']>>, policyInfo?:Parameters<CoreApproval>[3], approvalSignal?:AbortSignal, projectSource?:NonNullable<Awaited<ReturnType<typeof sourceApproval>>>,goalTool?:{builtIn:true,automatic?:"create"|"complete"|"edit"|"clear"|"replace"},builtInServiceRead?:string])=>ReturnType<CoreApproval>} LocalApproval */
/** @typedef {import('./runtime-modules.mjs').RuntimeEntry} RuntimeEntry */
/** @typedef {import('./tool-profile.mjs').ToolPackage} ToolPackage */

/** @typedef {typeof neoCommitLog} CommitLogStorage */

/** Reject malformed or half-implemented injected storage before using or composing paths. */
function commitLogGeneration(storage, workspace = false) {
  if (!storage || (typeof storage !== 'object' && typeof storage !== 'function'))
    throw new TypeError('A compatible commit-log storage module is required.')
  const generation = storage.COMMIT_LOG_GENERATION
  if (!Number.isSafeInteger(generation) || generation < 1)
    throw new TypeError('Commit-log storage must declare a positive integer format generation.')
  if (workspace && (typeof storage.openCommitLog !== 'function' || typeof storage.createCommitLog !== 'function'))
    throw new TypeError('Commit-log storage must implement openCommitLog and createCommitLog.')
  return generation
}

const privateLocation = () => localFailure('COMMAND_OUTPUT_LOCATION_INVALID',
  'Choose a project directory separate from Neo storage and settings.')

function containsPath(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

// Settings and output stores are created lazily. Bind both the configured
// name and its physical location, including a not-yet-created path below a link.
async function privateLocationPath(directory) {
  for (let parent = directory; ; parent = path.dirname(parent)) {
    try {
      return path.join(await realpath(parent), path.relative(parent, directory))
    } catch {
      if (path.dirname(parent) === parent) return directory
    }
  }
}

async function workspaceFileScope(stateRoot) {
  const settings = resolveSettingsPath()
  const configured = [stateRoot, path.join(stateRoot, 'managed-command-output'), path.dirname(settings), settings]
  const physical = await Promise.all(configured.map(privateLocationPath))
  const privatePaths = new Set([...configured, ...physical])
  return async (workspace, { dev, ino }) => {
    const excludedRoots = []
    for (const root of privatePaths) {
      if (containsPath(root, workspace)) {
        // Allow a linked checkout (or its subfolder), not the worktree store itself.
        const trees = path.join(root, 'worktrees')
        if ((root === stateRoot || root === physical[0]) && containsPath(trees, workspace)) {
          const child = path.relative(trees, workspace).split(path.sep)[0]
          if (child && (await lstat(path.join(trees, child, '.git')).catch(() => undefined))?.isFile()) continue
        }
        throw privateLocation()
      }
      if (containsPath(workspace, root) && !excludedRoots.some(dir => containsPath(dir, root)))
        excludedRoots.push(root)
    }
    return Object.freeze({ dev, ino, ...(excludedRoots.length && { excludedRoots: Object.freeze(excludedRoots) }) })
  }
}

function localState({ home = process.env.IH_NEO_HOME, storage = neoCommitLog } = {}) {
  const stateRoot = path.resolve(home || path.join(os.homedir(), '.ih-neo'))
  const sessionsRoot = path.join(stateRoot, 'sessions')
  async function openSettings() {
    // Settings, prices, provider CRUD and model adapters are Neo-owned. The
    // compatibility runtime argument is intentionally ignored; no directory
    // is statted and no environment variable selects a gateway.
    const load = await openRuntime()
    try {
      commitLogGeneration(storage)
    } catch (cause) {
      await load.close().catch(() => {})
      throw cause
    }
    let closed = false
    async function openPrices() {
      if (closed) throw localFailure('PACKAGE_HOST_CLOSED', 'The settings host is closed.')
      return localPrices(storage, path.join(stateRoot, 'settings'))
    }
    return Object.freeze({
      load,
      storage,
      storageId: hash(pathKey(sessionsRoot)),
      providerSettings: providerSettings(load),
      prices: Object.freeze({
        read: async () => (await openPrices()).read(),
        stamp: catalogStamp,
        save: async (revision, catalog, priceStamp) =>
          (await openPrices()).save(revision, catalog, priceStamp),
      }),
      async close() {
        closed = true
        return load.close()
      },
    })
  }
  return { stateRoot, sessionsRoot, openSettings }
}

/** Open device settings without selecting a workspace. Price storage is read lazily through the
 * injected commit-log module, which defaults to the Neo-owned @ih-neo/session-commit-log package.
 * `storage` is an explicit seam for compatible stores and fault-injection hosts; production
 * callers omit it. `runtime`/`home` environment defaults no longer select a Gateway directory.
 * @param {{home?: string, runtime?: string | RuntimeServices, storage?: CommitLogStorage}} [options]
 */
export async function openLocalSettings(options = {}) {
  return localState(options).openSettings()
}

/** Both hosts bind a journal to the same physical directory before requesting a writer. The optional
 * legacy `runtime` option is accepted for compatibility only and never read or loaded.
 * @param {string} directory
 * @param {{home?: string, runtime?: string | RuntimeServices, storage?: CommitLogStorage, lookupProject?:(owner:string)=>Promise<ProjectSelection|undefined>,toolPackages?: readonly ToolPackage[],instructionBytes?:number,launchChoice?:{profile:string|null, model:string}|null,maxParallelToolCalls?:number,modelExtension?:{capability:string,options?:Readonly<Record<string,unknown>>},nativeToolSearch?:{mode:'hosted'|'client'|'anthropic-server-regex'|'anthropic-server-bm25'},nativeProgrammatic?:{mode:'openai-hosted'|'anthropic-hosted-code-execution',programmaticOnly?:readonly string[],explicitDirect?:boolean},ptc?:false|(({mode:'registry'}|{tools:readonly string[],writeTools?:readonly string[]})&{limits?:Record<string,number>,execution?:Record<string,number>,maxTimeoutMs?:number,maxConcurrentCalls?:number}),managedCommands?:boolean}} [options]
 */
export async function localWorkspace(directory, options = {}) {
  if (typeof directory !== 'string' || !directory.trim())
    throw localFailure('INVALID_WORKSPACE', 'Choose a workspace directory.')
  const {
    launchChoice,
    toolPackages = [],
    instructionBytes,
    lookupProject,
    maxParallelToolCalls = 1,
    modelExtension,
    nativeToolSearch,
    nativeProgrammatic,
  } = options
  // Explicit host opt-in only. Without `ptc` no run_code is composed and the
  // hardened runtime module is never loaded. Shape errors fail before open.
  const ptcConfig =
    options.ptc === undefined || options.ptc === false ? undefined : normalizePtcConfig(options.ptc)
  // `location()` declares its own shadowing commit-log `options`; capture the
  // host gate here so nested `execute()` reads this outer option.
  const ptcGateOption = options.ptcGate
  if (ptcGateOption !== undefined && typeof ptcGateOption !== 'function')
    throw localFailure('INVALID_PTC_CONFIG', 'ptcGate must be a function.')
  if (ptcConfig)
    validatePtcToolDeclarations(ptcConfig, toolPackages, [
      { definition: workspaceReadFileDefinition, effect: 'read', concurrencySafe: true },
      { definition: findFilesDefinition, effect: 'read', concurrencySafe: true },
      { definition: searchTextDefinition, effect: 'read', concurrencySafe: true },
    ])
  const ptcRuntimeFactory = ptcConfig ? await loadPtcQuickJsRuntime() : undefined
  if (!Number.isSafeInteger(maxParallelToolCalls) || maxParallelToolCalls < 1)
    throw localFailure('INVALID_TOOL_PARALLELISM', 'maxParallelToolCalls must be a positive integer.')
  if (modelExtension !== undefined && (
    modelExtension === null || typeof modelExtension !== 'object' || Array.isArray(modelExtension) ||
    typeof modelExtension.capability !== 'string' || !modelExtension.capability.trim() ||
    (modelExtension.options !== undefined && (modelExtension.options === null || typeof modelExtension.options !== 'object' || Array.isArray(modelExtension.options)))
  ))
    throw localFailure('INVALID_MODEL_EXTENSION', 'modelExtension must be {capability, options?} with a non-empty adapter-owned token when supplied.')
  if (modelExtension !== undefined && (nativeToolSearch !== undefined || nativeProgrammatic !== undefined))
    throw localFailure('INVALID_MODEL_EXTENSION', 'Choose modelExtension or the legacy native capability aliases, not both.')
  if (nativeToolSearch !== undefined &&
    (nativeToolSearch === null || typeof nativeToolSearch !== 'object' || !Object.hasOwn(legacyToolSearchCapabilities, nativeToolSearch.mode)))
    throw localFailure('INVALID_NATIVE_TOOL_SEARCH', 'nativeToolSearch must be {mode:"hosted"|"client"|"anthropic-server-regex"|"anthropic-server-bm25"} when supplied.')
  if (nativeProgrammatic !== undefined && (
    nativeProgrammatic === null || typeof nativeProgrammatic !== 'object' || Array.isArray(nativeProgrammatic) ||
    !Object.hasOwn(legacyProgrammaticCapabilities, nativeProgrammatic.mode) ||
    (nativeProgrammatic.programmaticOnly !== undefined && (!Array.isArray(nativeProgrammatic.programmaticOnly) || nativeProgrammatic.programmaticOnly.some((name) => typeof name !== 'string' || !name.length) || new Set(nativeProgrammatic.programmaticOnly).size !== nativeProgrammatic.programmaticOnly.length)) ||
    (nativeProgrammatic.explicitDirect !== undefined && typeof nativeProgrammatic.explicitDirect !== 'boolean')
  ))
    throw localFailure('INVALID_NATIVE_PROGRAMMATIC', 'nativeProgrammatic must be {mode:"openai-hosted", programmaticOnly?:string[], explicitDirect?:boolean} when supplied.')
  // Explicit host opt-in only. The managed command package is imported lazily
  // and never loaded for ordinary workspaces that do not enable it.
  if (options.managedCommands !== undefined && typeof options.managedCommands !== 'boolean')
    throw localFailure('INVALID_MANAGED_COMMANDS', 'managedCommands must be a boolean when supplied.')
  // Session options are always neutral. Legacy host aliases are translated
  // here to the owning adapter's public canonical capability name.
  const resolvedModelExtension =
    modelExtension !== undefined
      ? { capability: modelExtension.capability, ...(modelExtension.options !== undefined && { options: modelExtension.options }) }
      : nativeToolSearch !== undefined
        ? { capability: legacyToolSearchCapabilities[nativeToolSearch.mode] }
        : nativeProgrammatic !== undefined
          ? {
              capability: legacyProgrammaticCapabilities[nativeProgrammatic.mode],
              ...((nativeProgrammatic.programmaticOnly?.length || nativeProgrammatic.explicitDirect) && {
                options: {
                  ...(nativeProgrammatic.programmaticOnly?.length && { programmaticOnly: [...nativeProgrammatic.programmaticOnly] }),
                  ...(nativeProgrammatic.explicitDirect && { explicitDirect: true }),
                },
              }),
            }
          : undefined
  const { stateRoot, sessionsRoot, openSettings } = localState(options)
  const workspace = await realpath(path.resolve(directory))
  const guideLimit = configuredInstructionBytes(instructionBytes)
  const directoryInfo = await stat(workspace, { bigint: true })
  if (!directoryInfo.isDirectory()) throw localFailure('INVALID_WORKSPACE', 'Workspace must be a directory.')
  const fileScope = await workspaceFileScope(stateRoot)
  const info = await fileScope(workspace, directoryInfo)
  const containsPrivateFiles = !!info.excludedRoots
  function requireSeparateGitRoot() {
    if (containsPrivateFiles) throw privateLocation()
  }
  const directoryId = hash(info.dev + ':' + info.ino)
  const workKey = pathKey(workspace)
  const withUserInstructions = userInstructions(stateRoot, workspace, info)
  const workspaceKey = hash(workKey)
  const pathRoot = path.join(sessionsRoot, workspaceKey)
  const usageRoot = path.join(stateRoot, 'usage', workspaceKey, directoryId)
  const todoRoot = path.join(stateRoot, 'todos', workspaceKey, directoryId)
  const alternateRoot = path.join(pathRoot, '.workspaces', directoryId)
  const statePath = pathKey(pathRoot)
  const sessionScope = hash(JSON.stringify([workKey, directoryId, statePath]))
  const navigationBirth = (id) => hash(JSON.stringify(['workspace-navigation/v1', sessionScope, id]))
  async function assertWorkspace() {
    const current = await stat(workspace, { bigint: true }).catch((error) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    })
    if (
      !current?.isDirectory() ||
      info.dev !== current.dev ||
      info.ino !== current.ino ||
      path.relative(workspace, await realpath(workspace)) !== ''
    )
      throw localFailure('WORKSPACE_CHANGED', '工作區資料夾已變更，請重新開啟。')
  }
  let managedCommandsSnapshot, managedCommandIssue
  if (containsPrivateFiles) {
    managedCommandIssue = 'COMMAND_OUTPUT_LOCATION_INVALID'
  } else if (options.managedCommands === true) {
    const { managedCommandTool } = await import('@ih-neo/managed-command')
    try {
      const tool = managedCommandTool({
        workspace,
        identity: { dev: info.dev, ino: info.ino },
        assertWorkspace,
        outputDir: path.join(stateRoot, 'managed-command-output'),
      })
      managedCommandsSnapshot = Object.freeze([tool])
    } catch (error) {
      // Never spill raw command output into a project or silently substitute a
      // less restricted runner. Other project tools need no command directory.
      if (error?.code !== 'COMMAND_OUTPUT_LOCATION_INVALID') throw error
      managedCommandIssue = 'COMMAND_OUTPUT_LOCATION_INVALID'
    }
  }
  const settings = await openSettings()
  const sources = projectSources({
    owner: sessionScope,
    directoryId,
    workspace,
    lookup: lookupProject,
    fileScope,
    assertWorkspace,
  })
  let storage, generation
  try {
    storage = settings.storage
    generation = 'session.v' + commitLogGeneration(storage, true) + '.jsonl'
  } catch (cause) {
    return withResource(settings, () => {
      throw cause
    })
  }
  const { load, prices } = settings
  const workspaceJobReaders = new WeakSet()
  /** @param {((job:any)=>void)} [onEvent] @param {((issue:{sessionId:string,jobId:string,code:string})=>void)} [onAccountingIssue] */
  const backgroundJobs = (onEvent, onAccountingIssue) => {
    const reader = createWorkspaceJobs({
      beforeDispatch: (job, signal) =>
        reserveGoalJob(goalRuns, (id, birth, fn) => withResourceFromGoal(id, birth, fn), job, signal),
      afterRetry: async (job, pending) => {
        if (!isGoalInput(jobParentInput(job))) return
        const current = await withResourceFromGoal(job.sessionId, job.birth, (domain) => domain.state())
        if (!allowGoalRetry(goalRuns.local(job.sessionId, job.birth), current, pending, job)) return false
      },
      afterUsage: async (job, receipt) => {
        if (!isGoalInput(jobParentInput(job))) return
        try {
          const owner = goalRuns.local(job.sessionId, job.birth)
          if (owner && !owner.closed) {
            try {
              await saveGoalCost(owner, jobParentInput(job), receipt)
              return
            } catch (e) {
              if (!owner.closed) throw e
            }
          }
          const floor = await goalRuns.read(job.sessionId, job.birth, async (d) => {
            if (!hasOriginalJobDispatch(d, job, receipt)) return
            // Only settled costs can advance the durable watermark. Retry
            // prefixes are visible lower bounds and may not complete a dispatch.
            const { usage } = await detachedUsage(job.sessionId, job.birth, d, false)
            return { goalId: d.state.goalId, known: usage.knownTokens }
          })
          if (floor)
            await withResourceFromGoal(job.sessionId, job.birth, (domain) =>
              domain.account(floor.goalId, floor.known, true),
            )
        } catch (e) {
          // The job-native usage append has already succeeded. A secondary accounting failure never
          // changes a real model outcome or causes a retry. Status can recover from the original receipts.
          try {
            onAccountingIssue?.({
              sessionId: job.sessionId,
              jobId: job.id,
              code: e.code ?? 'GOAL_USAGE_RECONCILE_PENDING',
            })
          } catch {}
        }
      },
      root: path.join(pathRoot, '.jobs', directoryId),
      navigationBirth,
      storage,
      onEvent,
      async sessionBirth(id) {
        const reader = await location(id).read(true)
        return reader && withResource(reader, (log) => log.records()[0].digest)
      },
    })
    workspaceJobReaders.add(reader)
    return reader
  }
  const presentationStore = (id, log) =>
    turnPresentations(
      storage,
      path.join(stateRoot, 'model-presentation', workspaceKey, directoryId),
      id,
      log.records()[0].digest,
      assertWorkspace,
    )
  const jobReader = backgroundJobs()
  const outputs = workspaceOutputs({ location, signal: load.signal })
  const relations = createWorkspaceRelations({
    location,
    candidates,
    assertWorkspace,
    jobs: jobReader,
    ownsJobs: (reader) => workspaceJobReaders.has(reader),
    signal: load.signal,
    proposalSnapshot: async (binding, signal) =>
      (await openGitProposal(workspace, binding)).fileSnapshot(signal),
  })
  const extensions = workspaceExtensions(
    storage,
    path.join(stateRoot, 'extension-preferences', workspaceKey),
    directoryId,
    assertWorkspace,
    toolPackages,
  )
  const questionWait = questionWaitPreferences(
    storage,
    path.join(stateRoot, 'question-wait'),
    workspaceKey,
    assertWorkspace,
  )
  const webSearch = webSearchSettings(
    storage,
    path.join(stateRoot, 'web-providers', workspaceKey),
    directoryId,
    assertWorkspace,
    load,
  )
  async function sessionUsage(ledger, id, birth, visitor) {
    const totals = createUsageSummary()
    const modelWork = await visitUsage({ ledger, jobs: jobReader, id, birth }, (receipt) => {
      totals.add(receipt)
      visitor?.(receipt)
    })
    return { usage: totals.snapshot(), modelWork }
  }
  const sessionUsagePage = createUsageRequestReader()
  const inputMeter = workspaceInputMeter()
  // One verified checkpoint, bound to the immutable native birth and cut. No history witness is persisted.
  let recentVerifiedSummary
  const comparisons = cacheContinuity({
    storage,
    scope: sessionScope,
    assertWorkspace,
    root: path.join(stateRoot, 'input-comparisons', workspaceKey, directoryId),
    async verifyReceipt({ sessionId, birth, purpose, previous, current, proof, observeVerifiedPrior }) {
      const order = (a, b) => a.step - b.step || (a.contextRetry ?? 0) - (b.contextRetry ?? 0)
      const same = (a, b) => a.inputId === b.inputId && a.start === b.start && order(a, b) === 0
      const match = (r) =>
        r &&
        r.sessionId === sessionId &&
        r.purpose === purpose &&
        same(r, previous) &&
        comparisonReceiptHash(r) === proof
      if (purpose === 'summary' || purpose === 'review') {
        const job = await jobReader.get(sessionId, previous.inputId, false, birth)
        return Boolean(
          job &&
            jobMeasurements(job).some(({ receipt }) => receipt.outcome !== 'retry-pending' && match(receipt)),
        )
      }
      let matched = false,
        gap = false,
        ahead = false
      await modelUsageStore(storage, usageRoot, sessionId, birth).read((r) => {
        if (r.purpose !== purpose) return
        if (match(r)) matched = r
        else if (purpose === 'turn' || previous.inputId === r.inputId) {
          if (same(r, current)) return
          if (order(r, current) >= 0 && (purpose === 'turn' || current.inputId === r.inputId)) ahead = true
          else if (order(r, previous) > 0) gap = true
        }
      })
      if (ahead) return 'out-of-order'
      if (!matched || gap) return false
      if (purpose === 'turn') observeVerifiedPrior?.(matched)
      return true
    },
  })
  let ownedAutoJobs
  const autoJobs = () => (ownedAutoJobs ??= backgroundJobs())
  const modelWork = createModelWork({
    teamRoot: path.join(stateRoot, 'agent-teams', workspaceKey, directoryId),
    teamLocks: () => fsLock,
    async teamChoices() {
      const direct = hasDirectModelRoute() && process.env.IH_NEO_MODEL
      const launch = launchChoice ?? (direct ? { profile: null, model: direct } : undefined)
      return (await modelDirectory(load, launch)).choices
    },
    ownsJobs: (jobs) => workspaceJobReaders.has(jobs),
    inspectJob: (id, jobId, birth) => jobReader.get(id, jobId, true, birth),
    compareInput: (birth, route, request, measurement) =>
      inputMeter.tap(comparisons.begin(birth, route, request), { birth, route, request, measurement }),
    workspace,
    identity: info,
    scope: sessionScope,
    root: path.join(stateRoot, 'history-summaries', workspaceKey, directoryId),
    storage,
    location,
    authorize: assertWorkspace,
    resolveModel: async (selection, maxOutputTokens, signal) => {
      await comparisons.prime()
      signal.throwIfAborted()
      return selectModel(load, {
        profile: selection.profile ?? undefined,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        maxOutputTokens,
      })
    },
  })
  const services = connectedServices({
    storage,
    stateRoot,
    scope: sessionScope,
    workspace,
    identity: info,
    assertWorkspace,
  })
  const notes = projectNotes(storage, path.join(stateRoot, 'notes'), sessionScope, assertWorkspace)
  const goalRuns = goalRunStorage(
    storage,
    path.join(stateRoot, 'goal-runs', workspaceKey, directoryId),
    sessionScope,
    assertWorkspace,
    detachedUsage,
  )
  async function detachedUsage(id, birth, data, displayPending = true) {
    const rows = await jobReader.forGoal(id, birth, data.roundsByGoal.get(data.state.goalId))
    if (!displayPending)
      return observeCommittedJobCharges(
        data,
        rows.filter((job) => job.usageReceipt),
      )
    // A foreground terminal measurement may already have replaced the retry
    // prefix when the host died before committing the goal cost. Keep that
    // observation visible without treating it as a reconciled goal charge.
    const observed = []
    if (data.dispatches.size !== data.costs.size) {
      await modelUsageStore(storage, usageRoot, id, birth).visit((receipt) => {
        if (receipt.purpose === 'turn' && isGoalInput(receipt.inputId)) observed.push(receipt)
      })
    }
    return observeCommittedJobCharges(data, rows, observed)
  }
  const goalFor = (id, log) =>
    sessionGoal(
      storage,
      path.join(stateRoot, 'goals', workspaceKey, directoryId),
      id,
      log.records()[0].digest,
      assertWorkspace,
    )
  const goalV3Root = path.join(stateRoot, 'goals-v3', workspaceKey, directoryId)
  const goalV3RunsRoot = path.join(stateRoot, 'goal-v3-runs', workspaceKey, directoryId)
  const emptyGoalV3View = (id) =>
    Object.freeze({ sessionId: id, goal: null, seq: 0, budget: null, rounds: null })
  // Sessions created before schema 4 have no host-attested turn origins. They never own
  // a v3 journal and cannot be attested after the fact: their port reads empty and denies
  // every mutation without touching disk. Existing legacy goal stores stay untouched.
  function goalV3ReadOnly(id) {
    const deny = async () => {
      await assertWorkspace()
      throw localFailure('GOAL_V3_SESSION_UNSUPPORTED', '只有 schema 4 會話可以寫入目標 v3 日誌。')
    }
    return Object.freeze({
      read: async () => {
        await assertWorkspace()
        return null
      },
      state: async () => {
        await assertWorkspace()
        return emptyGoalV3View(id)
      },
      lookup: async () => {
        await assertWorkspace()
        return null
      },
      command: deny,
      apply: deny,
      finalizeRoundLimit: deny,
    })
  }
  const goalMeterFor = (id, birth) =>
    goalV3Meter(storage, goalV3Root, id, birth, assertWorkspace, { stateRoot })
  const readGoalUsage = (id, birth, inputId) => readGoalV3TurnUsage(
    goalMeterFor(id, birth), modelUsageStore(storage, usageRoot, id, birth), id, inputId,
  )
  const goalV3For = (id, birth) =>
    sessionGoalV3(storage, goalV3Root, id, birth, assertWorkspace, {
      stateRoot, readUsage: inputId => readGoalUsage(id, birth, inputId),
    })
  const goalV3RunsFor = (id, birth) =>
    goalV3RunJournal(storage, goalV3RunsRoot, id, birth, assertWorkspace, { stateRoot })
  async function withResourceFromGoal(id, birth, fn) {
    return withResource(await location(id).read(), (log) => {
      if (log.records()[0].digest !== birth)
        throw localFailure('GOAL_SOURCE_CHANGED', '模型工作的原會話已變更。')
      return fn(goalFor(id, log))
    })
  }
  const legacyOwners = new Map()
  function safeSessionId(sessionId) {
    if (
      !sessionId ||
      typeof sessionId !== 'string' ||
      sessionId === '.' ||
      sessionId === '..' ||
      /[/\\]/.test(sessionId) ||
      path.win32.parse(sessionId).root
    )
      throw localFailure('INVALID_SESSION_ID', 'Invalid session ID.')
  }
  async function legacySession(sessionId) {
    safeSessionId(sessionId)
    let file
    try {
      file = await lstat(path.join(pathRoot, sessionId, generation), { bigint: true })
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return
      throw error
    }
    if (!file.isFile()) throw localFailure('SESSION_LOCATION_INVALID', '會話的位置不是一般檔案。')
    const previous = legacyOwners.get(sessionId)
    if (
      previous &&
      previous.dev === file.dev &&
      previous.ino === file.ino &&
      previous.ctimeNs === file.ctimeNs
    )
      return previous
    const reader = await storage.openCommitLog({ root: pathRoot, sessionId }, 'read')
    const owner = await withResource(reader, (log) => {
      const header = log.header()
      assertTextJournalHeader(sessionId, header)
      const belongs = header.workspace === workKey && header.directoryId === directoryId
      return {
        belongs,
        title: belongs ? titleFallback(log) : undefined,
        workspaceEdits: header.workspaceEdits === true,
        teammate: belongs && isTeammateTranscript(sessionId, log),
        birth: belongs ? log.records()[0]?.digest : undefined,
        oldPreferences: header.workspaceLayout === undefined,
        dev: file.dev,
        ino: file.ino,
        ctimeNs: file.ctimeNs,
      }
    })
    legacyOwners.set(sessionId, owner)
    return owner
  }
  // Retain the original public location. Only a colliding birth needs a separate physical directory.
  async function storageRoot(sessionId, creating = false) {
    safeSessionId(sessionId)
    const alternate = await lstat(path.join(alternateRoot, sessionId, generation)).catch((error) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    })
    // The common passive read can check the actual opened header without first scanning the same log.
    if (!alternate && !creating) return pathRoot
    const owner = await legacySession(sessionId)
    if (owner && !owner.belongs) return alternateRoot
    if (alternate && owner)
      throw localFailure('SESSION_LOCATION_CONFLICT', '同一會話有兩份已綁定的紀錄，請先核對來源。')
    return alternate ? alternateRoot : pathRoot
  }
  // The ordinary storage API takes an OS snapshot lease. Diagnostics must also work with a read-only state directory.
  async function diagnosticGeneration(id, signal, expectedBirth) {
    safeSessionId(id)
    const belongs = (header) => header.workspace === workKey && header.directoryId === directoryId
    const matches = (header, digest) =>
      belongs(header) && (expectedBirth === undefined || digest === expectedBirth)
    const read = (root, acceptBirth) =>
      readDiagnosticTextGeneration(root, id, storage.COMMIT_LOG_GENERATION, { signal, acceptBirth })
    const alternate = await lstat(path.join(alternateRoot, id, generation)).catch((e) => {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e
    })
    if (!alternate) return read(pathRoot, matches)
    let conflict = false
    await read(pathRoot, (header) => {
      conflict = belongs(header)
      return false
    })
    if (conflict) throw localFailure('SESSION_LOCATION_CONFLICT', '無法核對會話位置。')
    return read(alternateRoot, matches)
  }
  function activityGeneration(id, signal, birth) {
    return readTeamActivity(() => diagnosticGeneration(id, signal, birth), assertWorkspace, signal)
  }
  function readTurnRecords(id, snapshot, signal, history = snapshot.history()) {
    const ledger = modelUsageStore(storage, usageRoot, id, snapshot.records()[0].digest)
    return agentTurnRecords(ledger, id, history, signal)
  }
  const writers = new WeakMap()
  const activeToolImages = new Map()
  const search = (source, args, signal, progress) =>
    runSourceSearch({ workspace, ...info, ...source }, args, signal, progress)
  const images = (sessionId) =>
    sessionImageStore(
      path.join(pathRoot, '.images', directoryId, hash(sessionId)),
      (log) => writers.get(log) === sessionId,
    )
  async function files(proposal, signal, prior) {
    const names = proposal
      ? await proposal.fileNames(signal, prior?.revision)
      : await workingFileNames(workspace, trackedAndUnignoredFiles, signal, info)
    return names ? indexFileNames(names, signal) : prior
  }
  /** @param {string} sessionId @param {{propose?:boolean,workspaceEdits?:boolean,verifyNode?:string,preset?:import('@ih-neo/agent-preset').AgentPreset}} [options] */
  function location(
    sessionId,
    { propose = false, workspaceEdits = false, verifyNode, preset: initialPreset } = {},
  ) {
    if (verifyNode !== undefined && (typeof verifyNode !== 'string' || !path.isAbsolute(verifyNode)))
      throw localFailure(
        'VERIFY_RUNTIME_REQUIRED',
        'Select an absolute Linux Node executable outside the workspace.',
      )
    let preflightChecked = false
    let observedFork = false
    function check(header) {
      assertTextJournalHeader(sessionId, header)
      if (
        (header.schema !== 2 && header.schema !== 3 && header.schema !== 4) ||
        header.workspace !== workKey ||
        header.directoryId !== directoryId
      )
        throw localFailure('WORKSPACE_MISMATCH', 'The session does not belong to this workspace.')
      if (propose && !header.proposal)
        throw localFailure(
          'SESSION_NOT_PROPOSAL',
          'Select a new session ID with --propose to work on an isolated Git ref.',
        )
      if (header.proposal !== undefined) {
        requireSeparateGitRoot()
        proposalBinding(header.proposal)
      }
      if (verifyNode && !header.proposal)
        throw localFailure(
          'VERIFY_PROPOSAL_REQUIRED',
          'Verification requires an explicitly selected Git proposal.',
        )
    }
    let options = {
      root: pathRoot,
      sessionId,
      lease: { deadlineMs: 0 },
      preflightWrite: (view) => check(view.header),
    }
    async function read(optional = false) {
      await assertWorkspace()
      options = { ...options, root: await storageRoot(sessionId) }
      preflightChecked = false
      let reader
      try {
        reader = await storage.openCommitLog(options, 'read')
      } catch (cause) {
        if (optional && cause instanceof storage.CommitLogNotFoundError) return
        throw cause
      }
      try {
        const header = reader.header()
        assertTextJournalHeader(sessionId, header)
        if (
          options.root === pathRoot &&
          (header.workspace !== workKey || header.directoryId !== directoryId)
        ) {
          if (!optional) throw new storage.CommitLogNotFoundError(sessionId)
          await reader.close()
          return
        }
        check(header)
        observedFork = header.fork !== undefined
        preflightChecked = true
        return reader
      } catch (cause) {
        return withResource(reader, () => {
          throw cause
        })
      }
    }
    async function writer(existing) {
      await assertWorkspace()
      if (existing) {
        // A released legacy writer may repair a torn tail on open. Perform a passive check
        // even for a host that asks for the writer directly, then recheck its actual header.
        if (!preflightChecked) await withResource(await read(), () => {})
        preflightChecked = false
        let log
        try {
          log = await storage.openCommitLog(options, 'write')
        } catch (cause) {
          if (observedFork && cause?.name === 'SessionLockConflictError') throw ownerChanged()
          throw cause
        }
        try {
          check(log.header())
          writers.set(log, sessionId)
          return log
        } catch (cause) {
          return withResource(log, () => {
            throw cause
          })
        }
      }
      if (verifyNode && !propose)
        throw localFailure(
          'VERIFY_PROPOSAL_REQUIRED',
          'Create a new Git proposal with --propose before enabling its verifier.',
        )
      options = { ...options, root: await storageRoot(sessionId, true) }
      if (propose) requireSeparateGitRoot()
      const binding = propose ? await newProposalBinding(workspace) : undefined
      const authorized =
        !initialPreset && lookupProject ? await sources.capture({ proposal: !!binding }) : undefined
      await assertWorkspace()
      await mkdir(options.root, { recursive: true })
      const log = await storage.createCommitLog(options, {
        header: {
          ...turnOriginJournalHeader(sessionId),
          workspace: workKey,
          directoryId,
          workspaceLayout: 'physical-directory',
          historyFork: 'independent-v1',
          promptVersion,
          // Records the file source of a new desktop chat. Actual edit tools
          // still require a live operator admission and an approval decision.
          ...(workspaceEdits && !binding && !initialPreset && { workspaceEdits: true }),
          ...(initialPreset && { preset: parseAgentPreset(initialPreset) }),
          ...(authorized && { projectSources: authorized }),
          ...(binding && { proposal: binding }),
        },
      })
      writers.set(log, sessionId)
      return log
    }
    const permissionAudit = (log) =>
      featureJournal(
        storage,
        path.join(stateRoot, 'permission-audit', workspaceKey, directoryId, log.records()[0].digest),
        'decisions',
        { kind: 'ih-neo/permission-audit', schema: 1, sessionId, birth: log.records()[0].digest },
      )
    const priorReadOnly = (log, approveRelease) =>
      legacyPlanAccess(
        storage,
        path.join(stateRoot, 'plans', workspaceKey, directoryId),
        sessionId,
        log.records()[0].digest,
        async () => {
          await assertWorkspace()
          return !!log.open && !!log.header().proposal && (await approveRelease?.()) === true
        },
      )
    function usageStore(log) {
      check(log.header())
      return modelUsageStore(storage, usageRoot, sessionId, log.records()[0]?.digest, async () => {
        await assertWorkspace()
        if (!log.open || log.mode !== 'write' || writers.get(log) !== sessionId)
          throw localFailure(
            'MODEL_USAGE_WRITER_REQUIRED',
            'The original session writer is required to record usage.',
          )
      })
    }
    function tasks(log, signal) {
      check(log.header())
      const authorize =
        signal &&
        (async () => {
          signal.throwIfAborted()
          await assertWorkspace()
          signal.throwIfAborted()
          if (!log.open || log.mode !== 'write' || writers.get(log) !== sessionId)
            throw localFailure('TODO_WRITER_REQUIRED', '更新待辦清單需要原會話的執行權。')
        })
      return sessionTodoList(storage, todoRoot, sessionId, log.records()[0].digest, authorize)
    }
    /**
     * @param {Parameters<typeof commitLogJournal>[0]} log
     * @param {(import('@ih-neo/contracts').TextModel | import('@ih-neo/ih-text-model').IhStreamClient) & {binding?:import('@ih-neo/contracts').InputModelBinding,imageInput?:boolean}} client
     * @param {{maxToolCalls?:number,historyBytes?:number,teammateReads?:boolean,teammateTaskStart?:(current:{inputId:string,start:number})=>number,maxRequestBytes?:number,offerProposalTools?:boolean,goalV3Coordinator?:ReturnType<typeof createGoalV3Coordinator>,backgroundJobs?:ReturnType<typeof createWorkspaceJobs>,notificationHooks?:Pick<import('@ih-neo/hooks').SessionHookOptions,'handlers'|'grants'|'timeoutMs'>,onVerificationStage?:(stage:import('@ih-neo/proposal-verifier').VerificationStage)=>void,requestApproval?:LocalApproval,claimApproval?:import('@ih-neo/core').SessionOptions['claimApproval'],authorizeEffect?:import('@ih-neo/core').SessionOptions['authorizeEffect'],effectRecovery?:import('@ih-neo/core').SessionOptions['effectRecovery'],deferRestoredQueue?:boolean,allowGoalSuggestion?:(inputId:string)=>boolean,canCreateGoal?:(inputId:string,afterClearSeq:number,currentRef?:object)=>boolean,canResumeGoal?:(inputId:string,ref:object)=>boolean,hasCurrentGoalRef?:(inputId:string,ref:object)=>boolean,localReceipt?:(key:object)=>Promise<object|undefined>,recoveryContext?:(inputId:string)=>string|undefined,teamNoticeId?:string,operatorTools?:(inputId:string)=>readonly import('@ih-neo/contracts').SessionTool[],toolFilter?:(tool:import('@ih-neo/contracts').SessionTool)=>boolean,extraInstructions?:string,onPackageState?:(state:import('@ih-neo/package-host').PackageState)=>void,onModelUsage?:(notice:object)=>void,operatorQuestions?:ReturnType<typeof import('./operator-questions.mjs').createOperatorQuestions>,onTeamReport?:(report:any)=>Promise<void>,onTeamIssue?:(teamId:string)=>void,onPresentation?:(notice:object)=>void,queueSignal?:AbortSignal,onTodos?:(snapshot:import('@ih-neo/session-todos').TodoSnapshot & {turn?:{inputId:string,start:number}})=>void,onProjectGuidance?:(notice:object)=>void,signal?:AbortSignal}} [options]
     */
    async function execute(
      log,
      client,
      {
        maxToolCalls,
        onVerificationStage,
        historyBytes,
        teammateReads = false,
        teammateTaskStart,
        maxRequestBytes,
        offerProposalTools = propose,
        backgroundJobs,
        requestApproval,
        claimApproval,
        authorizeEffect,
        effectRecovery,
        deferRestoredQueue,
        allowGoalSuggestion,
        canCreateGoal,
        canResumeGoal,
        hasCurrentGoalRef,
        localReceipt,
        recoveryContext,
        teamNoticeId,
        operatorTools,
        toolFilter,
        extraInstructions,
        onPackageState,
        onModelUsage,
        onPresentation,
        operatorQuestions,
        onTeamReport,
        onTeamIssue,
        notificationHooks,
        onProjectGuidance,
        onTodos,
        queueSignal,
        signal,
        goalV3Coordinator,
      } = {},
    ) {
      const selectedModels = new Set()
      if (typeof client?.dispose === 'function') selectedModels.add(client)
      const disposeSelectedModels = async () => {
        const models = [...selectedModels]
        selectedModels.clear()
        await Promise.allSettled(models.map((model) => model.dispose?.()))
      }
      // Published only after image reconciliation succeeds; outer setup failures still use this cleanup.
      let toolImageSession, ptcMemory
      const releaseToolImages = () => {
        if (toolImageSession !== undefined && activeToolImages.get(sessionId) === toolImageSession) activeToolImages.delete(sessionId)
      }
      try {
      await assertWorkspace()
      check(log.header())
      await comparisons.prime()
      const binding = log.header().proposal
      const preset = log.header().preset === undefined ? undefined : parseAgentPreset(log.header().preset)
      const proposal = binding && (await openGitProposal(workspace, binding))
      const guides = projectGuidance({
        workspace,
        withUserInstructions,
        openSource: guidanceSource(workspace, info, proposal, guideLimit),
        kind: proposal ? 'proposal' : 'workspace',
        limit: guideLimit,
        maxRequestBytes,
        onNotice: onProjectGuidance,
        approvalState: () => session?.approvalState(),
      })
      const retainReadOnly = await priorReadOnly(log).restricted()
      const extensionState = await extensions.read()
      const enabled = new Set(extensionState.snapshot.bundleIds)
      // An enabled package that supersedes another enabled package replaces
      // its tool package for this session (for example controlled computer use
      // supersedes the read-only observe package). The superseded package stays
      // installed and reappears when the superseding package is disabled.
      const supersededPackages = new Set()
      for (const entry of extensionState.entries) {
        if (!entry.enabled || !Array.isArray(entry.supersedes)) continue
        for (const id of entry.supersedes) {
          if (id !== entry.id && enabled.has(id)) supersededPackages.add(id)
        }
      }
      const web = enabled.has('connected-services') ? await webSearch.providers(client.binding?.profile) : {}
      let nativeVerificationName
      let session, hooks
      const savedOutputs = savedOutputTool(log, (id) => session?.input(id), load.signal, ptcConfig?.limits,
        () => createPtcRunJournal(storage, path.join(stateRoot, 'ptc-runs', workspaceKey, directoryId),
          sessionId, log.records()[0].digest, assertWorkspace, { stateRoot }))
      // An interactive delegation grant is independent of write permission.
      // It is kept only for this input on this original actor.
      const delegation =
        onTeamReport && backgroundJobs && requestApproval && !preset && !retainReadOnly
          ? chatDelegation({
              id: sessionId,
              birth: log.records()[0].digest,
              teams: modelWork.teams,
              jobs: backgroundJobs,
              location,
              limits: { maxRequestBytes, maxOutputTokens: client.binding?.maxOutputTokens },
              onReport: onTeamReport,
            })
          : undefined
      const planPorts = []
      const todoWritable =
        !preset &&
        !retainReadOnly &&
        !proposal &&
        log.mode === 'write' &&
        writers.get(log) === sessionId
      let serviceTools = []
      const builtins = [
        ...(operatorQuestions ? [{ id: 'user-questions', mount: () => [operatorQuestions.tool] }] : []),
        {
          id: 'model-work',
          mount: () => [
            ...(delegation ? [delegation.tool] : []),
            ...modelWork.tools(sessionId, backgroundJobs, {
              maxRequestBytes,
              maxOutputTokens: client.binding?.maxOutputTokens,
            }),
          ],
        },
        {
          id: 'connected-services',
          mount: () => [
            officialDocsTool(),
            ...(web.search ? [web.search.tool] : []),
            ...(web.fetch ? [web.fetch.tool] : []),
            ...(serviceTools = services.tools(sessionId, proposal, backgroundJobs)),
            ...(!proposal
              ? references.tools({
                  sessionId,
                  birth: log.records()[0].digest,
                  proposal,
                  jobs: backgroundJobs,
                })
              : []),
          ],
        },
        {
          id: 'workspace-context',
          mount: () => [
            readNotesTool(notes),
            savedOutputs.tool,
            {
              deferred: true,
              effect: 'read',
              requiresLiveAdmission: false,
              definition: {
                name: 'read_session_goal',
                description:
                  'Read the user-set objective, status and completion evidence of this conversation.',
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
              },
              async execute(args, ctx) {
                ctx.signal.throwIfAborted()
                if (Object.keys(args).length)
                  return { errorCode: 'INVALID_GOAL_QUERY', content: 'Read takes no arguments.' }
                return { content: JSON.stringify(await goalFor(sessionId, log).read()) }
              },
            },
          ],
        },
        {
          id: 'project-skills',
          mount: () => [
            projectSkillTool(
              skillBrowser({ workspace, identity: info, root: sessionScope, proposal, assertWorkspace }),
            ),
          ],
        },
        {
          id: 'todos',
          mount: () =>
            sessionTodoTools({
              promptVersion: log.header().promptVersion,
              writable: todoWritable,
              serviceFor: (signal) => tasks(log, signal),
              sessionId,
              onChange: onTodos,
            }),
        },
        {
          id: 'files',
          async mount() {
            const files = proposal
              ? proposal.tools(offerProposalTools)
              : [await workspaceReadTool(workspace, info)]
            planPorts.push(...files)
            // A plan or a proposal must never gain the ordinary workspace reader.
            if (!proposal && !preset) files.push(await workspaceBatchReadTool(workspace, info))
            return files.map(guides.afterTool)
          },
        },
        {
          id: 'search',
          mount() {
            let proposalIndex
            let readers = [
              findFilesTool(async (signal) => {
                const index = await files(proposal, signal, proposalIndex)
                if (proposal) proposalIndex = index
                return index
              }),
              searchTextTool((args, signal) => search({ binding }, args, signal)),
            ]
            // Proposal find_files shares a revision cursor cache across calls;
            // keep proposal readers exclusive while ordinary workspace reads
            // keep the trusted concurrencySafe attestation from workspace-tools.
            if (proposal) readers = readers.map((tool) => ({ ...tool, concurrencySafe: false }))
            planPorts.push(...readers)
            return [...readers, ...related.tools({ sessionId, jobs: backgroundJobs, proposal })]
          },
        },
        {
          id: 'verification',
          async mount() {
            const selected = []
            if (proposal) {
              if (backgroundJobs) selected.push(...commands.tools(sessionId, backgroundJobs, verifyNode))
              selected.push(
                ...testWorkflow.tools({
                  id: sessionId,
                  original: { birth: log.records()[0].digest, proposal },
                  jobs: backgroundJobs,
                  node: verifyNode,
                  distribution: process.env.IH_NEO_WSL_DISTRO || 'Ubuntu',
                }),
              )
              selected.push(
                ...references.tools({
                  sessionId,
                  birth: log.records()[0].digest,
                  proposal,
                  jobs: backgroundJobs,
                }),
              )
              selected.push(
                ...renameTools(renames, { sessionId, jobs: backgroundJobs, writable: offerProposalTools }),
              )
              const types = (onStage) => typeCheckTool(proposal, workspace, onStage)
              selected.push(
                backgroundJobs
                  ? startVerification(
                      backgroundJobs,
                      types,
                      'start_typecheck',
                      'Start a background TypeScript check at an observed Git commit. The job receipt records diagnostics and completion.',
                    )
                  : types(),
              )
            }
            if (verifyNode) {
              nativeVerificationName = backgroundJobs ? 'start_tests' : 'verify_tests'
              const verifier = (onStage) =>
                nodeTestTool(proposal, {
                  workspace,
                  node: verifyNode,
                  distribution: process.env.IH_NEO_WSL_DISTRO || 'Ubuntu',
                  onStage,
                })
              selected.push(
                backgroundJobs
                  ? startVerification(
                      backgroundJobs,
                      verifier,
                      'start_tests',
                      'Start isolated Node tests for the exact Git proposal commit as a background job. The initial receipt acknowledges submission. Completion is reported separately; the conversation stays available.',
                    )
                  : verifier(onVerificationStage),
              )
            }
            if (backgroundJobs && (selected.length || (await backgroundJobs.list(sessionId)).length))
              selected.push(jobStatusTool(backgroundJobs, commands.present))
            return selected
          },
        },
      ]
      // New deferred tools document their use at discovery; keep the shared prompt prefix stable.
      const openedThrough = teamNoticeId || allowGoalSuggestion ? log.records().length - 1 : 0
      const teamPresentations = teamNoticeId ? createTeamPresentationIndex() : undefined
      let goalSuggestion
      let goalReply
      const closingReply = (id, start) => goalReply && goalReply.inputId === id && goalReply.start === start ? goalReply : undefined
      const systemPrompt = (available, inputId, request) => {
        const base = foregroundPrompt(
          { version: log.header().promptVersion, nativeVerificationName, proposal, preset },
          available,
        )
        const instructions = teamNoticeId && inputId
          ? teammateInstructions(extraInstructions, session?.input(inputId), openedThrough)
          : extraInstructions
        const prompt = typeof instructions === 'string' && instructions.length
          ? base + '\n\n' + instructions
          : base
        const reply = closingReply(inputId, request.start)
        if (reply) return prompt + '\n\n' + reply.notice
        const admitted = session?.input(inputId)?.origin
        if (admitted?.kind === 'goal') {
          const latest = currentGoalOrigin(inputId)
          if (latest?.revision > admitted.revision)
            return prompt + '\n\nThe goal changed during this round. Follow the latest objective and user directions. ' +
              'Keep all user requirements that still apply. Reuse verified results. Current update_goal arguments: ' +
              JSON.stringify({ goal_id: latest.goalId, revision: latest.revision })
        }
        if (!goalSuggestion || request.step !== request.start) return prompt
        const input = session?.input(inputId)
        if (!(input?.admitted > openedThrough)) return prompt
        return goalV3Suggestion({ ...goalSuggestion, request, input })
          .then(hint => hint ? prompt + '\n\n' + hint : prompt)
      }
      const imageStore = images(sessionId)
      await imageStore.reconcile(log)
      toolImageSession = { log, store: imageStore }
      const ledger = usageStore(log)
      const stillAuthorized = async inputId => !authorizeEffect || await authorizeEffect(inputId, 'model')
      const sameAside = request => {
        const aside = session?.asideState(request.inputId)
        return request.sessionId === sessionId && aside?.status === 'asking' &&
          aside.asideId === request.inputId && aside.admitted === request.start &&
          request.step === request.start && request.contextRetry === undefined
      }
      const goalBirth = log.records()[0].digest,
        goalDomain = goalFor(sessionId, log)
      const retries = retryStore(log).owner(id => session?.input(id), onModelUsage, {
        aside: id => session?.asideState(id),
        v3: () => goalV3Coordinator && authorizeEffect && goalV3RunsFor(sessionId, goalBirth).read(),
        command: id => goalV3For(sessionId, goalBirth).lookup(id),
        legacy: () => goalRuns.local(sessionId, goalBirth),
      })
      // An in-place edit changes which revision this live ticket may control.
      // Usage and the committed admission continue to use the original origin.
      const currentGoalOrigin = id => {
        const origin = session?.input(id)?.origin
        return goalV3Coordinator?.effectiveOrigin?.(id, origin) ?? origin
      }
      const permitGoalV3Retry = async request => {
        const input = session?.input(request.inputId)
        if (!goalV3Coordinator || input?.origin?.kind !== 'goal' || input.status !== 'started' ||
            input.start !== request.start) return false
        const view = await goalV3For(sessionId, goalBirth).state()
        const { goal } = view
        if (goal?.ref.id !== input.origin.goalId || goal.openRound !== input.origin.round ||
            goal.status === 'paused') return false
        // The host can still authorize a final answer after a model-reported completion.
        if (goal.status === 'active') {
          if (goal.ref.revision !== currentGoalOrigin(request.inputId)?.revision || goalV3Coordinator.activation() !== 'armed') return false
        } else if (!authorizeEffect) return false
        return allowGoalV3Retry(goalMeterFor(sessionId, goalBirth), ledger, view, request)
      }
      const reserveGoalAttempt = async request => {
        if (request.purpose !== 'turn' || !isGoalV3RoundInput(request.inputId)) return
        const input = session?.input(request.inputId)
        if (input?.origin?.kind !== 'goal' || input.start !== request.start ||
            !log.open || writers.get(log) !== sessionId)
          throw localFailure('GOAL_AUTHORITY_REQUIRED', '無法核對原目標回合。')
        // Context recovery issues a fresh physical request without a transport wait.
        if (request.contextRetry === 1 && request.attempt === 1 && !await permitGoalV3Retry(request))
          throw localFailure('MODEL_RETRY_DECLINED', '模型重試已停止。')
        return goalMeterFor(sessionId, goalBirth).reserve({ ...input.origin, inputId: input.inputId }, request)
      }
      const recordUsage = usageReporter({
        ledger: goalV3Coordinator
          ? withGoalV3Receipts(ledger, goalV3For(sessionId, goalBirth), id => session?.input(id))
          : ledger,
        readJobs: jobReader.observeUsage(sessionId, goalBirth),
        notify: onModelUsage,
        async permitRetry(pending) {
          if (!pending || pending.outcome !== 'retry-pending') return false
          if (pending.purpose === 'aside') return sameAside(pending)
          if (pending.purpose !== 'turn') return true
          if (!await stillAuthorized(pending.inputId)) return false
          if (isGoalV3RoundInput(pending.inputId)) return permitGoalV3Retry(pending)
          if (!isGoalInput(pending.inputId)) return true
          const current = await goalDomain.state()
          return allowGoalRetry(goalRuns.local(sessionId, goalBirth), current, pending)
        },
        account(receipt) {
          if (isGoalInput(receipt.inputId) && receipt.purpose === 'turn')
            return saveGoalCost(goalRuns.local(sessionId, goalBirth), receipt.inputId, receipt)
        },
      })
      const cacheDisabled = process.env.IH_NEO_PROMPT_CACHE === 'off'
      const argumentHistory = subscriptionHistory({
        directory: path.join(stateRoot, 'subscription-shapes'),
        scope: sessionScope,
        log,
        sessionId,
        binding: (inputId) => session?.input(inputId)?.binding,
        assertWorkspace,
        disabled: cacheDisabled,
      })
      // Key by the actual immutable binding admitted to this session, not a
      // mutable catalog choice. Restored models must establish capability anew.
      const imageRoutes = new WeakMap()
      const adapter = (selected) => {
        if (typeof selected?.dispose === 'function') selectedModels.add(selected)
        const inputDetails = turnInputDetails(onPresentation, selected.binding)
        const meterRoute = { ...selected.binding, protocol: selected.protocol }
        const model =
          typeof selected.generate === 'function'
            ? selected
            : ihTextModel(selected, '', imageStore.load, {
                namespace: sessionScope,
                disabled: cacheDisabled,
                subscriptionHistory: argumentHistory.bind(selected),
                onRetryProgress: retries.observe,
                takeRetry: retries.takeRetry,
                maxRequestBytes,
              })
        const metered = meteredModel(model, {
              async reserveAttempt(request, signal) {
                const aside = request.purpose === 'aside'
                if (request.purpose !== 'turn' && !(aside && request.attempt > 1)) return
                const binding = selected.binding
                const resume = !aside && await retries.reserve(request,
                  typeof selected.prepare === 'function' && typeof selected.generate !== 'function' ? binding : null)
                if ((resume || request.attempt > 1) && binding?.profile) {
                  // A captured, already prepared stream must not bypass removal
                  // or a route change made while waiting for the retry deadline.
                  const { choices } = await modelDirectory(load, null)
                  if (!choices.some(row => row.profile === binding.profile && row.model === binding.model))
                    throw localFailure('PROFILE_MODEL_UNAVAILABLE', '原模型已不可用。')
                  const verified = await restoreInputModel(load, binding, signal)
                  if (verified !== selected) await verified.dispose?.()
                }
                signal.throwIfAborted()
                // The model route is shared. The question has its own
                // admission and must never borrow a same-ID Goal's grant.
                if (aside) {
                  if (!sameAside(request)) throw localFailure('MODEL_RETRY_DECLINED', '原旁問已停止。')
                  return
                }
                const release = goalV3Coordinator ? await reserveGoalAttempt(request) : undefined
                let releaseRetry
                const unsent = async () => {
                  try { await releaseRetry?.() } finally { await release?.() }
                }
                try {
                  if (resume) {
                    if (!await stillAuthorized(request.inputId))
                      throw localFailure('MODEL_RETRY_DECLINED', '模型請求已停止。')
                    signal.throwIfAborted()
                    releaseRetry = await resume()
                  }
                  if (!await stillAuthorized(request.inputId))
                    throw localFailure('MODEL_RETRY_DECLINED', '模型請求已停止。')
                  return releaseRetry ? unsent : release
                } catch (error) {
                  await unsent()
                  throw error
                }
              },
              model: selected.binding?.model,
              profile: selected.binding?.profile,
              ...(selected.billingKind === 'subscription' && { billingKind: 'subscription' }),
              protocol: selected.protocol,
              beginPreparedInput: (request, measurement) =>
                observeForegroundInput({
                  comparisons,
                  inputMeter,
                  birth: goalBirth,
                  route: meterRoute,
                  request: {
                    ...request,
                    instructions: selected.displayInstructions
                      ? selected.displayInstructions(request)
                      : typeof selected.generate === 'function'
                        ? request.instructions
                        : effectiveInstructions('', request),
                  },
                  measurement,
                  deliver: inputDetails.deliver,
                  async readPresentation(previous, signal) {
                    if (!log.open) return
                    const rows = await presentationStore(sessionId, log).read([previous.inputId])
                    signal.throwIfAborted()
                    return rows.find(
                      (x) =>
                        x.inputId === previous.inputId &&
                        x.start === previous.start &&
                        x.step === previous.step &&
                        x.contextRetry === previous.contextRetry,
                    )
                  },
                }),
              ...recordUsage,
            })
        const presented = presentModel(
          guides.wrap(metered, systemPrompt, recoveryContext),
          presentationStore(sessionId, log),
          selected.binding,
          notice => {
            teamPresentations?.observe(notice)
            onPresentation?.(notice)
          },
          inputDetails.take,
        )
        return guardGoalModel(presented, {
          store: goalRuns,
          sessionId,
          birth: goalBirth,
          binding: selected.binding,
          domain: goalDomain,
          jobs: backgroundJobs,
          ledger,
        })
      }
      const fallback = adapter(client)
      const videos = new Map()
      const included = (p) =>
        !supersededPackages.has(p.id) && (!extensions.known.has(p.id) || enabled.has(p.id))
      const includedBuiltins = builtins.filter(included)
      const includedPackages = toolPackages.filter(included)
      // `requires` on workspace extension metadata is a catalog dependency, not
      // necessarily a package-host service dependency. When a superseding
      // package mounts without the superseded package, drop catalog-only
      // dependency links that are not supplied to this mount; genuine
      // package-host dependencies on unknown packages still fail closed there.
      const providedIds = new Set([
        ...includedBuiltins.map((p) => p.id),
        ...includedPackages.map((p) => p.id),
      ])
      const mountablePackages = includedPackages.map((p) => {
        if (!Array.isArray(p.requires)) return p
        const retained = p.requires.filter((id) => providedIds.has(id) || !extensions.known.has(id))
        return retained.length === p.requires.length ? p : { ...p, requires: retained }
      })
      const { tools: mounted, host: packages } = await mountSessionTools(
        includedBuiltins,
        mountablePackages,
        {
          onChange: onPackageState,
          signal,
        },
      )
      try {
        const workspaceWrites =
          operatorTools && !retainReadOnly && isWorkspaceSession(log.header())
        const extraSources =
          log.header().projectSources && lookupProject && !preset
            ? await projectSourceTools({
                roots: sources,
                header: log.header(),
                primary: workspaceWrites ? [...planPorts, ...workspaceEditTools(workspace, info, undefined,
                  authorizeEffect && (ctx => authorizeEffect(ctx.inputId, 'tool')))] : planPorts,
                writable: workspaceWrites || offerProposalTools,
                search: (root, args, signal) =>
                  runSourceSearch(
                    {
                      workspace: root.workspace,
                      dev: root.identity.dev,
                      ino: root.identity.ino,
                      excludedRoots: root.identity.excludedRoots,
                      binding: root.binding,
                    },
                    args,
                    signal,
                  ),
              })
            : []
        const goalV3Live =
          !!goalV3Coordinator &&
          typeof goalV3Coordinator.activation === 'function' &&
          typeof goalV3Coordinator.canArm === 'function' &&
          typeof goalV3Coordinator.arm === 'function' &&
          typeof goalV3Coordinator.wake === 'function' &&
          goalV3Coordinator.sessionId === sessionId &&
          goalV3Coordinator.birth === goalBirth &&
          isWorkspaceSession(log.header()) &&
          !retainReadOnly &&
          log.mode === 'write' &&
          writers.get(log) === sessionId
        // The PTC switch only controls new invocations. Evidence from older
        // runs remains readable under the same session and journal birth.
        const programEvidence = createPtcRunJournal(
          storage, path.join(stateRoot, 'ptc-runs', workspaceKey, directoryId),
          sessionId, goalBirth, assertWorkspace, { stateRoot },
        )
        const isSessionLocalWrite = name => (name === 'todo_write' || name === 'update_todos') &&
          mounted.some(t => t.definition.name === name && t.sessionLocalWrite === true)
        const goalStore = goalV3Live ? goalV3For(sessionId, goalBirth) : undefined
        const programReads = goalV3Live ? new Map() : undefined
        const control = goalStore && goalV3TurnControl({
          store: goalStore, legacy: goalDomain, activation: goalV3Coordinator, inputFor: id => session?.input(id),
          allowGoalSuggestion, canCreateGoal, hasCurrentGoalRef,
        })
        const goalV3Mounted = goalV3Live
          ? goalV3Tools({
              sessionId,
              store: goalStore,
              control,
              originFor: currentGoalOrigin,
              canCreateGoal,
              canResumeGoal,
              activation: goalV3Coordinator,
              evidenceSource: { log, workspace, proposal, assertWorkspace, jobs: backgroundJobs, localReceipt, hasCurrentGoalRef,
                info, activityGeneration, isTeammateTranscript,
                isSessionLocalWrite, programReads,
                readProgram: (log, key) => programEvidence.recover(log, key) },
            }).map((tool) => ({
              ...tool,
              async execute(args, ctx) {
                const origin = currentGoalOrigin(ctx.inputId)
                const output = await tool.execute(args, ctx)
                if (tool.effect === 'write' && !output?.errorCode) {
                  if (tool.definition.name === 'update_goal') {
                    const reply = goalClosingReply({ origin, start: session.input(ctx.inputId)?.start }, ctx, args.action, output)
                    if (reply) goalReply = reply
                    if (goalV3Coordinator.change && ['edit', 'clear', 'replace'].includes(args.action)) return output
                  }
                  try {
                    await goalV3Coordinator.wake()
                  } catch {
                    /* Coordinator errors fence themselves; tool output stays authoritative. */
                  }
                }
                return output
              },
            }))
          : []
        const baseTools = presetTools(preset, [
          ...(extraSources.length ? [...mounted, ...extraSources] : mounted),
          ...goalV3Mounted,
        ])
        // A scoped entry is created for each model step after role, admission,
        // permission and deferred-selection filtering. Fixed bindings keep the
        // programmatic host API's original additive behavior.
        let ptcMount, toolEntry
        let tools = baseTools
        if (ptcConfig && ptcRuntimeFactory && !preset && !proposal) {
          // Host gate is additive: explicit `ptc` config remains mandatory,
          // and a supplied gate must return literal true for this session
          // birth. Any rejection/throw is fail-closed (no run_code mounted).
          let allowed = true
          if (ptcGateOption !== undefined) {
            try {
              allowed =
                (await ptcGateOption({
                  sessionId,
                  birth: goalBirth,
                  header: log.header(),
                })) === true
            } catch {
              allowed = false
            }
          }
          if (allowed) {
            // Only the real built-in workspace write tools can be opted in to
            // PTC. Their descriptors come from the actual workspace tool
            // implementation; execution still resolves the live session tool
            // registry (operatorTools/toolFilter/live admission) in core.
            const trustedWriteTools = ptcConfig.writeTools.length
              ? workspaceEditTools(workspace, info).filter((tool) =>
                  ptcConfig.writeTools.includes(tool.definition.name),
                )
              : []
            // F3 independent evidence journal, bound to this session birth.
            // Construction is passive: the journal directory is created only
            // when a real run is appended, never on workspace open/read.
            const ptcRunRecorder = programEvidence
            const makeProgram = (bindings) => createPtcRunCodeTool({
              config: ptcConfig,
              createRuntime: ptcRuntimeFactory,
              tools: baseTools,
              hasDeferred: baseTools.some((tool) => tool.deferred === true),
              trustedWriteTools,
              bindings,
              goalGuidance: !!goalSuggestion,
              programReads,
              memory: ptcMemory,
              webResults: web.fetch && savedOutputs.web,
              onPresentation,
              recordRun: (record, metadata) => ptcRunRecorder.append(record, metadata),
              // Record what was mounted for this call. The registry may
              // contain a different implementation when a session reopens.
              recordCall: (operation, result) => ptcRunRecorder.recordCall(
                operation.effect === 'write' && isSessionLocalWrite(operation.tool)
                  ? { ...operation, sessionLocalWrite: true } : operation,
                result,
              ),
            })
            if (ptcConfig.mode === 'registry') {
              ptcMemory = await programMemory(() => session?.approvalState()?.revision)
              toolEntry = (bindings) => {
                const program = makeProgram(bindings)
                // Core copies definitions. Match the actual SDK offered to this
                // request, after admission and schema filtering, without parsing it.
                if (goalSuggestion)
                  goalSuggestion.program = GOAL_V3_TOOL_NAMES.every(name => program.names.includes(name))
                    ? program.tool.definition.description : undefined
                return guides.afterProgram(program.tool)
              }
            } else {
              ptcMount = makeProgram()
              tools = [...baseTools, ptcMount.tool]
            }
          }
        }
        const planTool =
          !preset &&
          enabled.has('code-mode') &&
          [2, promptVersion].includes(log.header().promptVersion) &&
          readPlanTool(
            planPorts,
            () => session.approvalState(),
            (ctx) => checkGoalStep(goalRuns, sessionId, goalBirth, goalDomain, ctx),
          )
        const visibleTools = typeof toolFilter === 'function' ? tools.filter(toolFilter) : tools
        const savedOutputMounted =
          visibleTools.includes(savedOutputs.tool) &&
          (!preset || preset.tools.includes(savedOutputs.tool.definition.name))
        const canReadSavedOutputs = savedOutputMounted && (maxToolCalls === undefined || maxToolCalls >= 2)
        const selectSavedOutputs = (selector) => {
          const readMode = !proposal && !preset && visibleTools.some(t => t.definition.name === 'read_file')
            ? (teammateReads ? 'teammate' : canReadSavedOutputs ? 'lead' : undefined) : undefined
          const project = (pick) => canReadSavedOutputs || readMode
            ? withRecordedOutputViews(log, historyBytes, pick, readMode) : pick
          const choose = project(selector)
          const task = teammateTaskStart && scopedTaskHistory(historyBytes, project)
          return async (turns, current) => {
            const floor = teammateTaskStart?.(current)
            // Filter before recall, output references, argument history and every
            // speculative fit probe, not just before transport.
            const visible = floor ? turns.filter(t => t.start >= floor) : turns
            await argumentHistory.prepare(visible, current)
            return floor ? task(visible, current) : choose(visible, current)
          }
        }
        const builtInGoals = goalV3Mounted.filter(tool => visibleTools.includes(tool))
        const serviceReads = new Set(serviceTools.filter(tool =>
          visibleTools.includes(tool) && tool.effect === 'read' && !tool.confirmEachCall &&
          ['list_connected_services', 'workspace_definition', 'workspace_calls'].includes(tool.definition.name),
        ).map(tool => tool.definition.name))
        if (control && allowGoalSuggestion && builtInGoals.length === GOAL_V3_TOOL_NAMES.length)
          goalSuggestion = { store: goalStore, activation: goalV3Coordinator, allowGoalSuggestion, canCreateGoal, control }
        const catalog = sessionToolCatalog(
          protectGoalTools(
            retainReadOnly
              ? visibleTools.filter((t) => t.effect === 'read' && !t.confirmEachCall)
              : planTool
                ? [...visibleTools, guides.afterTool(planTool)]
                : visibleTools,
            goalRuns,
            sessionId,
            goalBirth,
            goalDomain,
          ),
          log.header().promptVersion ?? 1,
          () => !!delegation?.eligible(session?.approvalState()?.inputId),
          { programRegistry: !!toolEntry, log,
            currentApproval: () => session?.approvalState()?.policy },
        )
        // Only the embedding host can register handlers. A repository file,
        // model call, or history replay cannot subscribe or extend this grant.
        if (notificationHooks) {
          hooks = createSessionHooks({
            workspaceId: sessionScope,
            afterRevision: log.records().length - 1,
            handlers: notificationHooks.handlers,
            grants: notificationHooks.grants,
            ...(notificationHooks.timeoutMs !== undefined && { timeoutMs: notificationHooks.timeoutMs }),
            signal: signal ? AbortSignal.any([load.signal, signal]) : load.signal,
          })
        }
        activeToolImages.set(sessionId, toolImageSession)
        const delivered = teamNoticeId
          ? new Set(await settledTeamNoticeIds(log, sessionId, teamNoticeId, presentationStore(sessionId, log), teamPresentations))
          : null
        session = await openTextSession(commitLogJournal(log), fallback, {
          completedContext,
          separateApprovalSignal: true,
          claimApproval,
          authorizeEffect,
          ...(goalV3Live && { closingReply }),
          effectRecovery,
          deferRestoredQueue,
          yieldToSteering: { waits: ['wait_agent'], sampling: true },
          ...(teamNoticeId && {
            handledHostInput: (input) => delivered.has(input.inputId) ||
              supersededTeamNotice(input, session?.snapshot().inputs) ||
              handledTeamNotice(log, sessionId, teamNoticeId, input, openedThrough, teamPresentations,
                revision => session?.eventsAfter(revision)),
            inlineHostInputs: (active, notices) =>
              inlineTeamInputs(log, sessionId, teamNoticeId, active, notices, teamPresentations, openedThrough),
          }),
          queueSignal,
          openToolBatchPolicy: ({ inputId }) => {
            // V3 records an attested origin on admission. Matching the
            // input prefix alone must never turn a human reminder into a stop.
            const automatic = goalV3Live && isGoalV3RoundInput(inputId) &&
              session?.input(inputId)?.origin?.kind === 'goal'
            return localToolBatchPolicy(automatic || sameGoalRound(goalRuns.local(sessionId, goalBirth), inputId))
          },
          toolsForInput: (id, inputId, grant) => {
            if (isVideoInput(inputId)) {
              const entry = videos.get(inputId)
              if (!entry) throw localFailure('VIDEO_SOURCE_MISSING', '本機影片不再可用，請重新選取。')
              return entry.tools
            }
            if (savedOutputMounted) savedOutputs.begin(grant)
            const rawGranted = !preset && !retainReadOnly && operatorTools ? operatorTools(inputId) : []
            const granted = typeof toolFilter === 'function' ? rawGranted.filter(toolFilter) : rawGranted
            if (preset || !isGoalInput(inputId)) return granted
            const owner = goalRuns.local(id, goalBirth)
            return [
              ...protectGoalTools(granted, goalRuns, id, goalBirth, goalDomain),
              ...goalRoundTools({
                workspace,
                sessionId: id,
                inputId,
                log,
                owner,
                jobs: backgroundJobs,
                ensure: () => sameGoalRound(owner, inputId),
              }),
            ]
          },
          inheritedTurns: readForkHistory(log.header())?.turns,
          fitHistoryToModel: historyBytes === undefined,
          selectHistory: selectSavedOutputs(
            historyWithSummary(
              historyBytes,
              modelWork.vault(sessionId, log.records()[0].digest),
              sessionId,
              log.records()[0].digest,
              {
                anchor: (cut) =>
                  cut.sourceSessionId === sessionId ? log.records()[cut.end]?.digest : undefined,
                previous: () => recentVerifiedSummary,
                remember: (entry) => {
                  recentVerifiedSummary = entry
                },
              },
            ),
          ),
          requestApproval:
            requestApproval &&
            (async (call, ctx, effect, policyInfo, approvalSignal) => {
              const projectSource = await sourceApproval(extraSources, sources, log.header(), call, effect)
              if (projectSource === null) return 'deny'
              const preview =
                call.name === 'start_team' && delegation
                  ? await delegation.approval(call, ctx, approvalSignal)
                  : await modelWork.approval(call, ctx, {
                      approvalSignal,
                      maxRequestBytes,
                      maxOutputTokens: client.binding?.maxOutputTokens,
                    })
              // An expired route has no recipient the operator could approve.
              if (call.name === 'start_team' && preview?.kind !== 'team') return 'deny'
              return withPtcApprovalWait(
                ctx.nestedCall === true ? ctx.callId : undefined,
                async () =>
                  requestApproval(
                    call,
                    ctx,
                    effect,
                    preview,
                    call.name === 'start_project_tests'
                      ? await testWorkflow.approval(ctx, verifyNode, approvalSignal)
                      : undefined,
                    ['start_project_command', 'start_project_shell'].includes(call.name)
                      ? await commands.approval(ctx, call, verifyNode, approvalSignal)
                      : undefined,
                    policyInfo,
                    approvalSignal,
                    projectSource,
                    builtInGoals.some(tool => tool.definition.name === call.name && tool.effect === effect)
                      ? { builtIn: true, automatic: policyInfo?.reevaluated ? undefined : await control?.automatic(call, ctx) }
                      : undefined,
                    effect === 'read' && serviceReads.has(call.name) ? call.name : undefined,
                  ),
              )
            }),
          openToolResultPages: (owner) =>
            openToolResultPages(
              owner,
              canReadSavedOutputs
                ? {
                    recordedRef: (revision, name, result) =>
                      publishedOutputRef(log, revision, name, result.content),
                  }
                : undefined,
            ),
          openActiveTurnWindow: owner => openActiveTurnWindow(owner,
            input => activeProgress(input, ptcMemory?.status(owner))),
          restoreModel: async (binding, signal) => {
            const restored = await restoreInputModel(load, binding, signal)
            const model = adapter(restored)
            imageRoutes.set(binding, restored.imageInput === true)
            return model
          },
          maxRequestBytes,
          maxParallelToolCalls,
          ...(resolvedModelExtension && { modelExtension: resolvedModelExtension }),
          ...((ptcMount || toolEntry) && { nestedToolCalls: true }),
          ...(toolEntry && { toolEntry }),
          tools: catalog.initial,
          openToolDiscovery: catalog.open,
          maxToolCalls,
        })
      } catch (cause) {
        releaseToolImages()
        hooks?.dispose()
        await argumentHistory.close()
        await disposeSelectedModels()
        return withResource(ledger, () =>
          withResource(packages, () => {
            throw cause
          }),
        )
      }
      const detachCheckpoint = session.subscribe((notice) => {
        if (notice.type === 'committed') argumentHistory.committed(notice.record)
        if (notice.type === 'committed' && hooks) void hooks.committed(notice.record)
        if (
          notice.type === 'committed' &&
          ['turn/end', 'turn/stopped', 'turn/failed', 'turn/interrupted', 'input/cancelled'].includes(
            notice.record.fact.type,
          )
        ) {
          void ptcMemory?.retire(notice.record.fact.inputId)
          videos.delete(notice.record.fact.inputId)
          delegation?.retire(notice.record.fact.inputId)
          modelWork.teams.endModelReview(sessionId, notice.record.fact.inputId)
        }
        if (
          notice.type === 'committed' &&
          ['turn/end', 'turn/stopped', 'turn/failed', 'turn/interrupted'].includes(notice.record.fact.type)
        )
          savedOutputs.retire(notice.record.fact.inputId, notice.record.fact.start)
        if (notice.type === 'committed' && notice.record.fact.type === 'turn/end') {
          void modelWork.auto.afterTurn(
            sessionId,
            { birth: goalBirth, inputId: notice.record.fact.inputId, end: notice.record.revision },
            backgroundJobs ?? autoJobs,
            { historyBytes, maxRequestBytes, maxOutputTokens: client.binding?.maxOutputTokens },
          )
        }
      })
      async function submit(
        id,
        text,
        selected = client,
        allowLiveTools = true,
        checked,
        refs = checked?.map((item) => item.ref),
        approval,
        goalTicket,
        video,
        interactive = false,
        origin,
        references,
      ) {
        const originalSelected = selected
        const externalSelected =
          selected !== client && typeof originalSelected?.dispose === 'function'
            ? originalSelected
            : undefined
        let adoptedExternal = externalSelected === undefined
        try {
        let turnOrigin
        let suppliedOrigin
        if (origin !== undefined) {
          try {
            suppliedOrigin = copyTurnOrigin(origin)
          } catch {
            throw localFailure('INVALID_TURN_ORIGIN', '輸入來源標記無效。')
          }
        }
        if (isGoalInput(id)) {
          const owner = goalRuns.local(sessionId, goalBirth)
          const round = owner.data?.rounds?.get(id)
          const state = owner.data?.state
          if (
            !sameGoalRound(owner, id) ||
            !goalTicket ||
            goalTicket !== owner.permit ||
            !round ||
            round.text !== text ||
            round.goalId !== state?.goalId ||
            !Number.isSafeInteger(round.number) ||
            round.number < 1 ||
            !Number.isSafeInteger(state?.controlRevision) ||
            state.controlRevision < 1
          )
            throw localFailure('GOAL_AUTHORITY_REQUIRED', '此輸入身分保留給已受理的目標回合。')
          // Goal origin comes only from the verified round reservation and its
          // owning goal state, never from the prompt text or a claimed label.
          turnOrigin = copyTurnOrigin({
            kind: 'goal',
            goalId: round.goalId,
            revision: state.controlRevision,
            round: round.number,
          })
          if (suppliedOrigin && !sameTurnOrigin(suppliedOrigin, turnOrigin))
            throw localFailure('INVALID_TURN_ORIGIN', '目標回合的來源與已受理的回合紀錄不符。')
        } else if (isGoalV3RoundInput(id)) {
          let ledger = null
          try {
            ledger = await goalV3RunsFor(sessionId, goalBirth).read()
          } catch {
            ledger = null
          }
          const ticket = ledger?.current
          let domain = null
          if (
            ledger?.sessionId === sessionId &&
            ledger?.birth === goalBirth &&
            ticket &&
            ticket.inputId === id &&
            ticket.phase === 'dispatching' &&
            ticket.goalId === ledger.goalId &&
            Number.isSafeInteger(ticket.revision) &&
            ticket.revision >= 1 &&
            Number.isSafeInteger(ticket.round) &&
            ticket.round >= 1
          ) {
            try {
              domain = await goalV3For(sessionId, goalBirth).state()
            } catch {
              domain = null
            }
          }
          if (
            !domain?.goal ||
            domain.goal.ref.id !== ticket.goalId ||
            domain.goal.ref.revision !== ticket.revision ||
            domain.goal.status !== 'active' ||
            domain.goal.openRound !== ticket.round
          )
            throw localFailure('GOAL_AUTHORITY_REQUIRED', '此輸入身分保留給已受理的目標回合。')
          // v3 goal origin comes only from the durable host reservation ticket,
          // never from the prompt text or a caller-supplied label.
          turnOrigin = copyTurnOrigin({
            kind: 'goal',
            goalId: ticket.goalId,
            revision: ticket.revision,
            round: ticket.round,
          })
          if (suppliedOrigin && !sameTurnOrigin(suppliedOrigin, turnOrigin))
            throw localFailure('INVALID_TURN_ORIGIN', '目標回合的來源與已受理的回合紀錄不符。')
        } else if (suppliedOrigin) {
          if (suppliedOrigin.kind === 'goal')
            throw localFailure('INVALID_TURN_ORIGIN', '只有已受理的目標回合可以標記為目標來源。')
          turnOrigin = suppliedOrigin
        }
        if (refs?.length && !selected.imageInput)
          throw localFailure('IMAGE_INPUT_UNSUPPORTED', '此模型未宣告圖片輸入。請更換模型或移除圖片。')
        if (video) {
          if (
            preset ||
            !isVideoInput(id) ||
            !selected.binding ||
            refs?.length ||
            typeof video.read !== 'function'
          )
            throw localFailure('VIDEO_ROUTE_UNAVAILABLE', '這次輸入無法讀取錄影。')
          const send = await videoTransport(load, selected, video.subscriptions)
          const clip = videoModel({
            client: selected,
            sessionId,
            inputId: id,
            scope: sessionScope,
            prompt: text,
            read: video.read,
            send,
          })
          videos.set(id, clip)
          // Side questions use the same ordinary text model and do not receive live video bytes.
          const plain = ihTextModel(selected, '', imageStore.load, {
            namespace: sessionScope,
            disabled: process.env.IH_NEO_PROMPT_CACHE === 'off',
            onRetryProgress: retries.observe,
          })
          selected = {
            ...selected,
            generate: (r, emit) => (r.purpose === 'aside' ? plain : clip).generate(r, emit),
            displayInstructions: (r) =>
              r.purpose === 'aside' ? effectiveInstructions('', r) : clip.instructions(r),
            prepare: (r) => (r.purpose === 'aside' ? plain : clip).prepare(r),
          }
        } else if (isVideoInput(id)) throw localFailure('VIDEO_SOURCE_MISSING', '請先重新選擇原影片。')
        await comparisons.prime()
        if (checked?.length) await imageStore.publish(log, checked)
        if (interactive && !goalTicket && !video && !session.input(id))
          delegation?.admit(id, selected.binding, onTeamIssue)
        const selectedModel = selected === client ? fallback : adapter(selected)
        if (externalSelected) {
          selectedModels.add(externalSelected)
          adoptedExternal = true
        }
        try {
          const fresh = !session.input(id)
          const admitted = await session.submit(id, text, {
            allowLiveTools,
            approval,
            ...(refs?.length && { images: refs }),
            ...(references !== undefined && { references }),
            // Existing schema-1..3 sessions keep their format and leave the
            // origin undefined instead of rewriting or forging attribution.
            ...(turnOrigin && log.header().schema === 4 && { origin: turnOrigin }),
            ...(selected.binding && {
              selected: {
                binding: selected.binding,
                model: selectedModel,
              },
            }),
          })
          if (fresh && admitted.binding && !imageRoutes.has(admitted.binding))
            imageRoutes.set(admitted.binding, !video && selected.imageInput === true)
          return admitted
        } catch (error) {
          if (externalSelected) {
            selectedModels.delete(externalSelected)
            await externalSelected.dispose?.().catch(() => {})
            adoptedExternal = true
          }
          throw error
        }
        } catch (error) {
          if (!adoptedExternal && externalSelected) await externalSelected.dispose?.().catch(() => {})
          throw error
        }
      }
      let closing
      const close = () =>
        (closing ??= (async () => {
          try {
            detachCheckpoint()
            hooks?.dispose()
            videos.clear()
            delegation?.close()
            savedOutputs.close()
            await withResource(argumentHistory, () =>
              withResource(ledger, () => withResource(packages, () => session.close())),
            )
          } catch (cause) {
            closing = undefined
            throw cause
          } finally {
            releaseToolImages()
            await ptcMemory?.close()
            await disposeSelectedModels()
          }
        })())
      return {
        session,
        submit,
        imageInputFor(inputId) {
          if (isVideoInput(inputId) || log.header().schema !== 4) return false
          return imageRoutes.get(session.input(inputId)?.binding)
        },
        retiredTeamReports: history =>
          retiredTeamReports(history, sessionId, teamNoticeId).resolve(teamPresentations),
        // The caller selects a route for this question only. Apply the same
        // metering, presentation and disposal lifecycle as a selected turn.
        async aside(id, text, selected) {
          if (!selected) return session.aside(id, text)
          try {
            return await session.aside(id, text, adapter(selected))
          } catch (error) {
            if (selected !== client && selectedModels.delete(selected))
              await selected.dispose?.().catch(() => {})
            throw error
          }
        },
        proposal,
        packages,
        webSearchEndpoint: web.search?.endpoint,
        webSearchBilling: web.searchBilling,
        webFetchEndpoint: web.fetch?.endpoint,
        webFetchBilling: web.fetchBilling,
        ...(hooks && { hooks: { pending: hooks.pending } }),
        close,
      }
      } catch (error) {
        releaseToolImages()
        await ptcMemory?.close()
        await disposeSelectedModels()
        throw error
      }
    }
    async function pricedUsage(log) {
      const receipts = []
      const { usage, modelWork } = await sessionUsage(
        usageStore(log),
        sessionId,
        log.records()[0].digest,
        (r) => receipts.push(r),
      )
      const list = await prices.read().catch(() => null)
      return {
        usage,
        modelWork,
        ...(list
          ? usageExpense(receipts, list.catalog)
          : { pricing: null, pricingIssue: 'PRICE_CATALOG_UNAVAILABLE' }),
      }
    }
    function retryStore(log) {
      check(log.header())
      return retryJournal(storage, usageRoot, stateRoot, sessionId, log.records()[0].digest, async () => {
        await assertWorkspace()
        if (!log.open || log.mode !== 'write' || writers.get(log) !== sessionId)
          throw localFailure('MODEL_USAGE_WRITER_REQUIRED', '無法核對原會話的執行權。')
      })
    }
    return {
      check,
      read,
      writer,
      execute,
      retryProgress: (log, inputId, step) => retryStore(log).read(inputId, step),
      asideRetries: log => retryStore(log).asideRetries(),
      pendingGoalRetry: (log, goalId) => retryStore(log).pendingGoal(goalId),
      usage: async (log) => (await sessionUsage(usageStore(log), sessionId, log.records()[0].digest)).usage,
      turnUsage: (log, inputId, start) => turnUsage(usageStore(log), sessionId, inputId, start),
      pricedUsage,
      goalPort: (log) => goalFor(sessionId, log),
      goalV3Port(log) {
        check(log.header())
        return log.header().schema === 4
          ? goalV3For(sessionId, log.records()[0].digest)
          : goalV3ReadOnly(sessionId)
      },
      goalSources(log, runId, before) {
        return goalRuns.read(sessionId, log.records()[0].digest, (d) => {
          if (!d.state || d.state.runId !== runId) throw localFailure('GOAL_CHANGED', '請重新開啟目標來源。')
          return goalSources(log, d).page({ before })
        })
      },
      watchGoalActivity(notice, failed) {
        const watcher = watchGoalSession(
          path.join(options.root, sessionId),
          { persistent: false },
          (_e, name) => {
            if (name === null || String(name).endsWith('.jsonl')) notice()
          },
        )
        watcher.on('error', failed)
        return () => watcher.close()
      },
      goalObservation: (log, inputId, data, goalJobs) =>
        verifiedGoalObservation(workspace, log, inputId, data, goalJobs),
      goalCharges: (log, owner, jobs) =>
        syncGoalUsage({
          owner,
          jobs,
          domain: goalFor(sessionId, log),
          ledger: usageStore(log),
          refreshLedger: true,
        }),
      priorReadOnly,
      recordPermission: (log, value) => permissionAudit(log).change(() => value, assertWorkspace),
      permissionHistory: (log) =>
        permissionAudit(log).read((rows, decode) =>
          rows.map((row) => {
            const { inputId, start, request, callId, kind, tool, repeat, policyRevision } = decode(row)
            return { inputId, start, request, callId, kind, repeat, policyRevision,
              ...(kind === 'goal-control' && ['create_goal', 'update_goal'].includes(tool) && { tool }) }
          }),
        ),
      display: (log, ids) => presentationStore(sessionId, log).read(ids),
      settledTeamNoticeIds: (log, teamId) =>
        settledTeamNoticeIds(log, sessionId, teamId, presentationStore(sessionId, log)),
      retiredTeamReports: (log, history, teamId) =>
        retiredTeamReports(history, sessionId, teamId).read(presentationStore(sessionId, log)),
      teamAssignmentStart: (snapshot, entryAt, teamId, inputId) =>
        teamAssignmentStart(snapshot, entryAt, sessionId, teamId, inputId),
      observedTeamNotices: (log, teamId, turn) =>
        observedTeamNotices(log, sessionId, teamId, turn, presentationStore(sessionId, log)),
      async todos(log) {
        const service = tasks(log)
        return service.forDisplay(await service.read(sessionId))
      },
    }
  }
  async function catalogEntry(directory, slot, id) {
    let file
    try {
      file = await lstat(path.join(directory, id, generation), { bigint: true })
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return
      throw error
    }
    if (!file.isFile()) throw localFailure('SESSION_LOCATION_INVALID', '會話的位置不是一般檔案。')
    return {
      id,
      slot,
      updatedAt: Number(file.mtimeMs),
      version: [slot, file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs].join(':'),
    }
  }
  async function sourceVersion(id) {
    safeSessionId(id)
    await assertWorkspace()
    const pair = await Promise.all([
      catalogEntry(alternateRoot, 'physical', id),
      catalogEntry(pathRoot, 'path', id),
    ])
    return pair
      .filter(Boolean)
      .map((x) => x.version)
      .join('|')
  }
  async function scanDirectory(directory, slot, signal, onIssue, include) {
    let dir
    try {
      dir = await opendir(directory)
    } catch (error) {
      if (error.code !== 'ENOENT') onIssue(error)
      return []
    }
    const rows = []
    for await (const entry of dir) {
      signal?.throwIfAborted()
      if (!entry.isDirectory() || (include && !include(entry.name))) continue
      try {
        const file = await catalogEntry(directory, slot, entry.name)
        if (file) rows.push(file)
      } catch (error) {
        if (error.code !== 'ENOENT') onIssue(error)
      }
    }
    return rows
  }
  async function candidates(
    signal,
    onIssue = (error) => {
      throw error
    },
    include,
  ) {
    await assertWorkspace()
    const [current, old] = await Promise.all([
      scanDirectory(alternateRoot, 'physical', signal, onIssue, include),
      scanDirectory(pathRoot, 'path', signal, onIssue, include),
    ])
    const rows = new Map()
    for (const file of [...current, ...old]) {
      const other = rows.get(file.id)
      rows.set(
        file.id,
        other
          ? {
              ...other,
              version: other.version + '|' + file.version,
              updatedAt: Math.max(other.updatedAt, file.updatedAt),
            }
          : file,
      )
    }
    await assertWorkspace()
    return [...rows.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  }
  const titles = sessionTitles({
    storage,
    root: path.join(stateRoot, 'session-titles'),
    scope: sessionScope,
    location,
    assertWorkspace,
    modelWork,
    async readObjective(id, birth) {
      return (await goalV3For(id, birth).read())?.objective
    },
  })
  async function list(
    onIssue = (error) => {
      throw error
    },
    withBirth = false,
  ) {
    const result = []
    const labels = await titles.snapshot().catch((error) => {
      onIssue(error)
      return new Map()
    })
    for (const { id, slot, updatedAt } of await candidates(undefined, onIssue)) {
      try {
        let title, legacyLocation, birth
        if (slot === 'path') {
          const owner = await legacySession(id)
          if (!owner?.belongs || owner.teammate) continue
          title = await titles.forOwner(labels, id, owner)
          birth = owner.birth
          legacyLocation = owner.oldPreferences
        } else {
          const reader = await location(id).read(true)
          if (!reader) continue
          title = await withResource(reader, (log) => {
            if (isTeammateTranscript(id, log)) return
            birth = log.records()[0].digest
            return titles.forLog(labels, log)
          })
          if (!birth) continue
        }
        result.push({
          id,
          updatedAt,
          ...(title && { title }),
          ...(legacyLocation && { legacyLocation: true }),
          ...(withBirth && birth && { birth }),
        })
      } catch (error) {
        onIssue(error)
      }
    }
    await assertWorkspace()
    return result
  }
  async function diff(binding) {
    return (await openGitProposal(workspace, binding)).diff()
  }
  /** Inspect the current workspace or proposal using the same rules as the live model, without acquiring a writer.
   * @param {string} id @param {readonly string[]} [paths] @param {AbortSignal} [signal]
   * @returns {Promise<import('@ih-neo/project-instructions').GuideChain & {limit:number}>} */
  async function instructions(id, paths = [], signal = load.signal) {
    await assertWorkspace()
    if (
      !Array.isArray(paths) ||
      paths.some((p) => typeof p !== 'string' || !p || path.win32.isAbsolute(p) || path.posix.isAbsolute(p))
    )
      throw localFailure('INVALID_INSTRUCTION_PATH', '請指定工作區內的相對路徑。')
    const targets = paths.map((p) => ({
      path: p === '.' ? '.' : p.replace(/[\\/]$/, ''),
      directory: p === '.' || /[\\/]$/.test(p),
    }))
    try {
      guideDirectories(targets)
    } catch {
      throw localFailure('INVALID_INSTRUCTION_PATH', '請指定工作區內的相對路徑。')
    }
    const log = await location(id).read(true)
    const binding = log && (await withResource(log, (r) => r.header().proposal))
    const kind = binding ? 'proposal' : 'workspace'
    if (!guideLimit) return { kind, limit: 0, directories: [], files: [] }
    const proposal = binding && (await openGitProposal(workspace, binding))
    const source = await guidanceSource(workspace, info, proposal, guideLimit)(signal)
    const project = await discoverGuides(source, targets, { signal, maxBytes: guideLimit })
    const chain = await withUserInstructions(project, guideLimit, signal)
    await assertWorkspace()
    return { ...chain, limit: guideLimit }
  }
  async function openUsageOverview(signal = load.signal) {
    const labels = await titles.snapshot().catch(() => new Map())
    const sources = [],
      at = new Date().toISOString(),
      zone = usageTimeZone()
    let issues = 0
    for (const { id, slot } of await candidates(signal, () => {
      issues++
    })) {
      signal.throwIfAborted()
      let identity
      try {
        if (slot === 'path') {
          identity = await legacySession(id)
          if (!identity?.belongs) continue
          identity = { ...identity, title: await titles.forOwner(labels, id, identity) }
        } else {
          const log = await location(id).read(true)
          if (!log) continue
          identity = await withResource(log, async (reader) => ({
            birth: reader.records()[0]?.digest,
            title: await titles.forLog(labels, reader),
          }))
        }
        const ledger = modelUsageStore(storage, usageRoot, id, identity.birth)
        sources.push(
          await readUsageSource({
            ledger,
            jobs: jobReader,
            id,
            birth: identity.birth,
            title: identity.title,
            signal,
          }),
        )
      } catch {
        signal.throwIfAborted()
        issues++
        if (identity)
          sources.push({ sessionId: id, title: identity.title, rows: [], issue: 'MODEL_USAGE_UNAVAILABLE' })
      }
    }
    signal.throwIfAborted()
    const priceList = await prices.read().catch(() => null)
    const view = await createUsageView({ sources, issues, priceList, at, signal, zone })
    return async (query) => {
      signal.throwIfAborted()
      await assertWorkspace()
      signal.throwIfAborted()
      return query === undefined ? view.statistics(signal) : view.select(query, signal)
    }
  }
  async function usageStatistics(signal = load.signal) {
    const read = await openUsageOverview(signal)
    return read()
  }
  async function fileSource(sessionId, propose, observed) {
    await assertWorkspace()
    const reader = !observed && (await location(sessionId).read(true))
    const header = observed || (reader && (await withResource(reader, (log) => log.header())))
    if (header?.proposal || (!header && propose)) requireSeparateGitRoot()
    if (header || !propose) return { binding: header?.proposal }
    const current = await stat(workspace, { bigint: true })
    if (current.ino !== info.ino || current.dev !== info.dev)
      throw localFailure('WORKSPACE_CHANGED', 'The workspace directory changed before file discovery.')
    return { initial: true }
  }
  async function projectOwner(id) {
    const reader = await location(id).read(true)
    if (!reader) return
    return withResource(reader, async (log) => {
      const binding = log.header().proposal
      return (
        binding && { birth: log.records()[0].digest, proposal: await openGitProposal(workspace, binding) }
      )
    })
  }
  const withProposal = operatorProposal(workspace, location, assertWorkspace)
  const fileRestore = workspaceRestores({
    storage,
    root: path.join(stateRoot, 'workspace-restores', workspaceKey, directoryId),
    location, assertWorkspace, workspace, identity: info,
  })
  const withLog = async (sessionId, signal, fn) => {
    signal.throwIfAborted()
    await assertWorkspace()
    return withResource(await location(sessionId).read(), async (log) => fn(log))
  }
  const runtimeSelection = projectTestRuntime(
    storage,
    path.join(stateRoot, 'test-runtime'),
    workspace,
    sessionScope,
    assertWorkspace,
  )
  const commands = projectCommands({
    storage,
    workspace,
    scope: sessionScope,
    root: path.join(stateRoot, 'project-commands', sessionScope),
    runtime: runtimeSelection,
    owner: projectOwner,
    assertWorkspace,
  })
  const testWorkflow = projectTests({
    storage,
    workspace,
    scope: sessionScope,
    assertWorkspace,
    root: path.join(stateRoot, 'project-tests', workspaceKey, directoryId),
    cacheRoot: process.env.IH_NEO_TEST_CACHE_DIR,
    runtime: runtimeSelection,
    owner: projectOwner,
  })
  const renames = renameWork({
    storage,
    workspace,
    root: path.join(stateRoot, 'rename-previews', workspaceKey, directoryId),
    assertWorkspace,
    async withOwner(id, signal, task) {
      signal.throwIfAborted()
      await assertWorkspace()
      const reader = await location(id).read(true)
      if (!reader) throw localFailure('RENAME_PROPOSAL_REQUIRED', '請先開啟已有 Git 提案的會話。')
      return withResource(reader, async (log) => {
        const binding = log.header().proposal
        if (!binding)
          throw localFailure('RENAME_PROPOSAL_REQUIRED', '本操作需要 Git 提案。實體工作區檔案會保留原狀。')
        const birth = log.records()[0].digest
        const tag = hash(JSON.stringify([sessionScope, birth, binding.ref, binding.base]))
        return task({ birth, tag, proposal: await openGitProposal(workspace, binding) })
      })
    },
  })
  const related = relatedWork({
    storage,
    root: path.join(stateRoot, 'related-code', workspaceKey, directoryId),
    identity: { workspace, ...info },
    assertWorkspace,
    async owner(id, q, signal, initialProposal) {
      signal.throwIfAborted()
      await assertWorkspace()
      const log = await location(id).read(true)
      const own = log
        ? await withResource(log, (r) => ({ birth: r.records()[0].digest, binding: r.header().proposal }))
        : { birth: navigationBirth(id) }
      if (own.binding) {
        const p = await openGitProposal(workspace, own.binding)
        return { ...own, revision: q.revision ?? (await p.status()).revision }
      }
      if (!log && (q.revision || initialProposal)) {
        requireSeparateGitRoot()
        return { ...own, initial: true, revision: q.revision ?? (await newProposalBinding(workspace)).base }
      }
      return own
    },
  })
  const listReferenceProjects = projectConfigBrowser()
  const references = referenceWork({
    storage,
    root: path.join(stateRoot, 'reference-pages', workspaceKey, directoryId),
    workspace,
    services,
    assertWorkspace,
  })
  const forks = workspaceForks({
    storage,
    storageRoot,
    location,
    images,
    assertWorkspace,
    writers,
    scope: sessionScope,
    workspace: workKey,
    directoryId,
  })
  return Object.freeze({
    workspace,
    stateRoot,
    assertWorkspace,
    /** Host-facing reader for independently recorded PTC run evidence (pure, no runtime/handler). */
    ptcRuns: (sessionId, birth) =>
      createPtcRunJournal(
        storage,
        path.join(stateRoot, 'ptc-runs', workspaceKey, directoryId),
        sessionId,
        birth,
        assertWorkspace,
        { stateRoot },
      ),
    workspaceChatTools: (log, authorizeWrite) => [
      ...(!containsPrivateFiles ? [gitChangesTool(workspace, assertWorkspace)] : []),
      ...workspaceEditTools(workspace, info, log
        ? (file, version, ctx) => reviewedWorkspaceFile(log, file, version, ctx)
        : undefined, authorizeWrite),
    ],
    /** Separate command authority, enabled only by the explicit managedCommands host opt-in. */
    ...(managedCommandIssue ? { managedCommandIssue } : {}),
    workspaceCommandTools: () => Object.freeze(managedCommandsSnapshot ? [...managedCommandsSnapshot] : []),
    ...(managedCommandsSnapshot?.length && !managedCommandIssue ? { directWorkspaceCheck } : {}),
    webSearch: webSearch.settings,
    titles,
    forks,
    goalRuns,
    prices,
    reviewerSettings: reviewerSettings(
      storage,
      path.join(stateRoot, 'approval-reviewers', workspaceKey),
      directoryId,
      assertWorkspace,
    ),
    extensions,
    market: extensionMarket(
      storage,
      path.join(stateRoot, 'extension-market', workspaceKey, directoryId),
      directoryId,
      assertWorkspace,
      load.signal,
    ),
    automations: automationStore(
      storage,
      path.join(stateRoot, 'automations', workspaceKey),
      directoryId,
      assertWorkspace,
    ),
    providerSettings: settings.providerSettings,
    questionWait,
    subagentCapacity: subagentCapacity(storage, path.join(stateRoot, 'subagent-capacity'), workspaceKey, assertWorkspace),
    modelWork,
    teams: modelWork.teams,
    services,
    notes,
    commands: Object.freeze({
      present: commands.present,
      listPlugins: commands.listPlugins,
      revokePlugin: commands.revokePlugin,
      /** @param {string} id @param {{revision:string,entry:string,timeoutMs?:number}} query @param {string} digest @param {AbortSignal} [signal] @param {string} [node] */
      approvePlugin: (id, query, digest, signal = load.signal, node) =>
        commands.approvePlugin(id, query, digest, signal, node),
      /** @param {string} id @param {{revision:string,timeoutMs?:number}&({entry:string}|{command:string,interactive?:boolean})} query @param {AbortSignal} [signal] @param {string} [node] */
      preview: (id, query, signal = load.signal, node) => commands.preview(id, query, signal, node),
      /** @param {string} id @param {{revision:string,timeoutMs?:number,operationId:string,digest:string}&({entry:string}|{command:string,interactive?:boolean})} request @param {ReturnType<typeof backgroundJobs>} jobs @param {AbortSignal} [signal] @param {string} [node] */
      start: (id, request, jobs, signal = load.signal, node) =>
        commands.start(id, request, jobs, signal, node),
      /** @param {string} id @param {{jobId:string,runId:string,requestId:string,text:string,eof:boolean}} input @param {ReturnType<typeof backgroundJobs>} jobs @param {AbortSignal} [signal] */
      write: (id, input, jobs, signal = load.signal) => commands.write(id, input, jobs, signal),
      /** @param {string} id @param {{id:string,stream:'stdout'|'stderr',offset?:number,limitBytes?:number}} args @param {ReturnType<typeof backgroundJobs>} jobs @param {AbortSignal} [signal] */
      page: (id, args, jobs, signal = load.signal) => commands.page(id, args, jobs, signal),
    }),
    projectTests: Object.freeze({
      /** @param {string} id @param {{revision?:string,packageDir?:string,search?:string,cursor?:string,view?:'packages'}} [args] @param {AbortSignal} [signal] @param {string} [node] */
      list: (id, args = {}, signal = load.signal, node) => testWorkflow.list(id, args, signal, node),
      /**
       * @param {string} id
       * @param {{operationId:string,revision:string,packageDir:string,installRoot?:string,script?:string,dependencyId?:string,timeoutMs?:number,runtimeKey?:string}} intent
       * @param {ReturnType<typeof createWorkspaceJobs>} jobs
       * @param {AbortSignal} [signal]
       * @param {{node?:string,prepare?:boolean,distribution?:string}} [options]
       */
      start(id, intent, jobs, signal = load.signal, options = {}) {
        if (Object.keys(options).some((k) => !['node', 'prepare', 'distribution'].includes(k)))
          throw localFailure('INVALID_PROJECT_TEST', '人員啟動的測試不可指定模型回合。')
        return testWorkflow.start(id, intent, jobs, signal, {
          node: options.node,
          prepare: options.prepare,
          distribution: options.distribution,
        })
      },
      /** @param {string} id @param {{revision:string,packageDir:string,dependencyId:string}} query @param {AbortSignal} [signal] */
      evict: (id, query, signal = load.signal) => testWorkflow.evict(id, query, signal),
      runtime: Object.freeze({
        status: testWorkflow.runtime.status,
        /** @param {{revision:number,node?:string,distribution?:string}} options @param {AbortSignal} [signal] */
        check: (options, signal = load.signal) =>
          testWorkflow.runtime.check(signal, {
            revision: options.revision,
            node: options.node,
            distribution: options.distribution ?? (process.env.IH_NEO_WSL_DISTRO || 'Ubuntu'),
          }),
        /** @param {string|null} file @param {number} revision @param {AbortSignal} [signal] */
        set: (file, revision, signal = load.signal) => testWorkflow.runtime.set(file, revision, signal),
      }),
    }),
    relatedCode: Object.freeze({
      start: (id, op, q, jobs, signal = load.signal, initialProposal = false) =>
        related.start(id, op, q, jobs, signal, undefined, initialProposal),
      page: (id, q, jobs, signal = load.signal) => related.page(id, q, jobs, signal),
    }),
    renames: Object.freeze({
      start: (id, op, q, jobs, signal = load.signal) => renames.start(id, op, q, jobs, signal),
      page: (id, q, jobs, signal = load.signal) => renames.page(id, q, jobs, signal),
      approval: (id, q, jobs, signal = load.signal) => renames.approval(id, q, jobs, signal),
      apply: (id, q, jobs, signal = load.signal) => renames.apply(id, q, jobs, signal),
      observe: (id, q, jobs, signal = load.signal) => renames.observe(id, q, jobs, signal),
    }),
    references: {
      async rescope(id, intent, jobs, signal = load.signal) {
        await assertWorkspace()
        signal.throwIfAborted()
        if (
          !intent ||
          Object.keys(intent).some((k) => !['id', 'project', 'operationId'].includes(k)) ||
          typeof intent.project !== 'string' ||
          !intent.project
        )
          throw localFailure('INVALID_REFERENCE_QUERY', '請選擇原查詢與新的專案設定。')
        const previous = await jobs.get(id, intent.id)
        const l = await location(id).read(true),
          owner =
            l &&
            (await withResource(l, (log) => ({
              birth: log.records()[0].digest,
              binding: log.header().proposal,
            })))
        if (
          previous?.kind !== 'find_references' ||
          previous.status !== 'completed' ||
          previous.sourceKind !== 'proposal' ||
          !owner?.binding ||
          owner.birth !== previous.birth
        )
          throw localFailure('REFERENCE_JOB_UNAVAILABLE', '無法在目前會話重開這份查詢。')
        const { query, revision } = previous.result
        return references.start(
          {
            sessionId: id,
            birth: owner.birth,
            proposal: await openGitProposal(workspace, owner.binding),
            jobs,
            operationId: intent.operationId,
            previousReference: previous.id,
          },
          {
            path: query.path,
            version: query.version,
            offset: query.offset,
            includeDeclaration: query.includeDeclaration,
            revision,
            project: intent.project,
          },
          signal,
        )
      },
      async projects(id, args, signal = load.signal) {
        await assertWorkspace()
        const reader = await location(id).read(true)
        const owner =
          reader &&
          (await withResource(reader, (log) => ({
            binding: log.header().proposal,
            birth: log.records()[0].digest,
          })))
        if (!owner?.binding) throw localFailure('NO_PROPOSAL', '請選擇已建立的 Git 提案會話。')
        const result = await listReferenceProjects(
          await openGitProposal(workspace, owner.binding),
          owner.birth,
          args,
          signal,
        )
        await assertWorkspace()
        const again = await location(id).read(true)
        if (!again || !(await withResource(again, (log) => log.records()[0].digest === owner.birth)))
          throw localFailure('REFERENCE_JOB_UNAVAILABLE', '原會話已變更。')
        signal.throwIfAborted()
        return result
      },
      async start(id, operationId, query, jobs, signal = load.signal) {
        const reader = await location(id).read(true)
        const owner =
          reader &&
          (await withResource(reader, (log) => ({
            binding: log.header().proposal,
            birth: log.records()[0].digest,
          })))
        if (query?.revision !== undefined && !owner?.binding)
          throw localFailure('NO_PROPOSAL', '這個會話尚未建立 Git 提案。')
        const proposal = query?.revision !== undefined && (await openGitProposal(workspace, owner.binding))
        return references.start(
          { sessionId: id, birth: owner?.birth ?? navigationBirth(id), operationId, proposal, jobs },
          query,
          signal,
        )
      },
      page: (id, query, jobs, signal = load.signal) =>
        references.page({ sessionId: id, jobs }, query, signal),
    },
    async goal(id, command, createOptions) {
      const loc = location(id, createOptions)
      let reader = await loc.read(!command || command?.type === 'create')
      if (!reader && command?.type === 'create') {
        if (
          command.actor !== 'user' ||
          command.expected !== null ||
          !command.objective?.trim() ||
          !command.commandId
        )
          throw localFailure('INVALID_GOAL_COMMAND', '請明確建立會話目標。')
        try {
          await withResource(await loc.writer(false), (l) => loc.check(l.header()))
        } catch (e) {
          if (!(e instanceof storage.CommitLogConflictError)) throw e
        }
        reader = await loc.read()
      }
      if (!reader) return null
      return withResource(reader, async log => {
        const domain = goalFor(id, log)
        if (!command) return domain.read()
        if (command.type !== 'create' || !isWorkspaceSession(log.header())) return domain.edit(command)
        // An earlier desktop may still be attached to this workspace. Use
        // the same creation lease as the current desktop, without adding a
        // second v3 event or changing proposal storage.
        const current = goalV3For(id, log.records()[0].digest)
        let result
        await current.command(command.commandId, async ({ goal }) => {
          if (goal && goal.status !== 'complete')
            throw localFailure('GOAL_V3_GOAL_EXISTS', '已有未完成的目標。請先修改或清除目前的目標。')
          result = await domain.edit(command)
        })
        return result
      })
    },
    /**
     * Host-only workspace-bound v3 goal service. Opens the original session
     * read-only to attest its birth digest, workspace identity and schema, then
     * returns a port over the separate goals-v3 journal root. Reading never
     * creates the journal. Schema 2/3 sessions receive an empty read-only port
     * that denies every command with GOAL_V3_SESSION_UNSUPPORTED.
     */
    async goalV3(sessionId, birth) {
      safeSessionId(sessionId)
      if (typeof birth !== 'string' || !/^[0-9a-f]{64}$/.test(birth))
        throw localFailure('INVALID_GOAL_V3_BIRTH', '請提供原會話的出生摘要。')
      const reader = await location(sessionId).read()
      const owner = await withResource(reader, (log) => ({
        schema: log.header().schema,
        birth: log.records()[0]?.digest,
      }))
      if (owner.birth !== birth)
        throw localFailure('GOAL_V3_BIRTH_MISMATCH', '目標 v3 儲存綁定的原會話已變更。')
      return owner.schema === 4 ? goalV3For(sessionId, birth) : goalV3ReadOnly(sessionId)
    },
    /**
     * Host-only factory for the process-local goal v3 activation coordinator.
     * The session must be a real schema-4 session with the attested birth; the
     * host injects its turn-driver port (captureAnchor/submit/cancel/turn/
     * pendingHuman/idle). Construction never arms, reads/writes no goal state
     * and persists no activation. Legacy schema-2/3 sessions are refused.
     */
    async goalV3Coordinator(sessionId, birth, options = {}) {
      safeSessionId(sessionId)
      if (typeof birth !== 'string' || !/^[0-9a-f]{64}$/.test(birth))
        throw localFailure('INVALID_GOAL_V3_BIRTH', '請提供原會話的出生摘要。')
      if (options === null || typeof options !== 'object' || Array.isArray(options))
        throw localFailure('INVALID_GOAL_COORDINATOR', '請提供目標協調器選項。')
      const unknown = Object.keys(options).filter((key) => !['host', 'now', 'prompt'].includes(key))
      if (unknown.length)
        throw localFailure('INVALID_GOAL_COORDINATOR', `未知的目標協調器選項：${unknown.join(', ')}`)
      const reader = await location(sessionId).read()
      const owner = await withResource(reader, (log) => ({
        schema: log.header().schema,
        birth: log.records()[0]?.digest,
      }))
      if (owner.birth !== birth)
        throw localFailure('GOAL_V3_BIRTH_MISMATCH', '目標 v3 儲存綁定的原會話已變更。')
      if (owner.schema !== 4)
        throw localFailure('GOAL_V3_SESSION_UNSUPPORTED', '只有 schema 4 會話可以使用目標 v3 協調器。')
      return createGoalV3Coordinator({
        sessionId,
        birth,
        store: goalV3For(sessionId, birth),
        ledger: goalV3RunsFor(sessionId, birth),
        ...(options.host !== undefined && { host: options.host }),
        ...(options.now !== undefined && { now: options.now }),
        ...(options.prompt !== undefined && { prompt: options.prompt }),
      })
    },
    /**
     * Host-only helper for a v3 goal-round terminal turn: aggregates the real
     * recorded turn usage against independent reservations for one input.
     */
    async goalV3TurnUsage(sessionId, birth, inputId) {
      safeSessionId(sessionId)
      if (typeof birth !== 'string' || !/^[0-9a-f]{64}$/.test(birth))
        throw localFailure('INVALID_GOAL_V3_BIRTH', '請提供原會話的出生摘要。')
      if (typeof inputId !== 'string' || !inputId)
        throw localFailure('INVALID_GOAL_V3_INPUT', '請提供目標回合輸入 ID。')
      const reader = await location(sessionId).read()
      const owner = await withResource(reader, (log) => ({
        birth: log.records()[0]?.digest,
      }))
      if (owner.birth !== birth)
        throw localFailure('GOAL_V3_BIRTH_MISMATCH', '目標 v3 儲存綁定的原會話已變更。')
      return readGoalUsage(sessionId, birth, inputId)
    },
    async typecheck(id, options = {}, signal = load.signal) {
      const reader = await location(id).read()
      const binding = await withResource(reader, (r) => r.header().proposal)
      if (!binding) throw localFailure('NO_PROPOSAL', '這個會話沒有 Git 提案。')
      const proposal = await openGitProposal(workspace, binding)
      const revision = options.revision ?? (await proposal.status()).revision
      const result = await typeCheckTool(proposal, workspace).execute(
        { revision, ...(options.project !== undefined && { project: options.project }) },
        { signal },
      )
      try {
        return JSON.parse(result.content)
      } catch {
        throw localFailure(result.errorCode ?? 'TYPECHECK_UNCONFIRMED', result.content)
      }
    },
    async skills(id) {
      const log = await location(id).read(true)
      const binding = log && (await withResource(log, (r) => r.header().proposal))
      const proposal = binding && (await openGitProposal(workspace, binding))
      return skillBrowser({ workspace, identity: info, root: sessionScope, proposal, assertWorkspace })
    },
    directoryId,
    sessionScope,
    storageId: settings.storageId,
    cacheComparison: Object.freeze({
      status: comparisons.status,
      configure: (command, signal = load.signal) => comparisons.edit(command, signal),
    }),
    autoSummary: modelWork.auto,
    openRecordedTurnEvidence: (id, receipt, signal = load.signal) =>
      openRecordedEvidence(location(id), receipt, signal),
    async recordedTurnEvidence(id, receipt, query, signal = load.signal) {
      const page = await openRecordedEvidence(location(id), receipt, signal)
      return page ? page(query, signal) : missingTurnEvidence
    },
    async inputMeterReading(id, args = {}) {
      const reader = await location(id).read(true)
      if (!reader) return null
      return withResource(reader, async (log) => {
        const records = readTextJournal(log),
          inputId = args.inputId ?? records.findLast((x) => x.fact.type === 'turn/start')?.fact.inputId
        if (
          typeof inputId !== 'string' ||
          !records.some((x) => x.fact.type === 'input/admitted' && x.fact.inputId === inputId)
        )
          return null
        const rows = await location(id).display(log, [inputId]),
          last = rows
            .filter((r) => args.step === undefined || r.step === args.step)
            .filter((r) => args.contextRetry === undefined || (r.contextRetry ?? 0) === args.contextRetry)
            .at(-1)
        if (!last) return null
        const { text, partialAnswer, ...numbers } = last
        return numbers
      })
    },
    close: async () =>
      withResource(
        {
          close: async () => {
            relations.dispose()
            await modelWork.auto.close()
            await ownedAutoJobs?.close()
            return withResource(inputMeter, () =>
              withResource(settings, () =>
                withResource(related, () =>
                  withResource(comparisons, () =>
                    withResource(goalRuns, () => withResource(services, () => forks.close())),
                  ),
                ),
              ),
            )
          },
        },
        () => modelWork.teams.close(),
      ),
    root: pathRoot,
    load,
    storage,
    images,
    inspectImages: (payloads, signal) => inspectInputImages(load, payloads, signal),
    /**
     * Trusted host-only seam for generated tool images. Validates raw pixels through the
     * same decoder and limits as user attachments, writes them content-addressed into the
     * active session's image store, and returns InputImage refs for ToolOutput.images.
     */
    async publishToolImages(sessionId, payloads, signal = load.signal) {
      safeSessionId(sessionId)
      await assertWorkspace()
      signal?.throwIfAborted()
      const checked = await inspectToolImages(payloads, signal)
      signal?.throwIfAborted()
      const active = activeToolImages.get(sessionId)
      if (
        !active ||
        !active.log.open ||
        active.log.mode !== 'write' ||
        writers.get(active.log) !== sessionId
      )
        throw localFailure(
          'IMAGE_WRITER_REQUIRED',
          'Generated tool images require the active session writer.',
        )
      await active.store.publish(active.log, checked)
      return inputImages(checked.map((item) => item.ref))
    },
    /** @param {string} id @param {import('./session-diagnostics.mjs').DiagnosticOptions} [options] @param {()=>import('./session-diagnostics.mjs').DiagnosticOwner|undefined} [observeLocalOwner] @returns {Promise<import('@ih-neo/session-diagnostics').SessionDiagnosticsReport>} */
    diagnostics(id, options = {}, observeLocalOwner) {
      return takeSessionDiagnostics(
        id,
        options,
        {
          authorize: async () => {
            safeSessionId(id)
            await assertWorkspace()
          },
          read: (signal) => diagnosticGeneration(id, signal, options.birth),
          check: (header) => location(id).check(header),
        },
        observeLocalOwner,
      )
    },
    // Host-selected roster only. No prompt, raw input, provider credential,
    // or child session locator goes back through the model or desktop bridge.
    async passiveTeamUsage(sessionId, birth, members, signal) {
      await assertWorkspace()
      const parent = await activityGeneration(sessionId, signal, birth)
      if (!parent || !isWorkspaceSession(parent.header()))
        throw localFailure('TEAMMATE_SESSION_MISMATCH', '無法核對主對話。')
      const sources = []
      const seen = new Set()
      for (const member of members) {
        signal?.throwIfAborted()
        const memberId = member.id
        const isRoot = member.parentId === null
        const id = isRoot ? sessionId : teammateChildSessionId({ sessionId, birth }, memberId)
        if (seen.has(id)) continue
        seen.add(id)
        let records
        try {
          const snapshot = isRoot ? parent : await activityGeneration(id, signal)
          if (snapshot && (isRoot || (id === member.sessionId && isTeammateTranscript(id, snapshot))))
            records = await readTurnRecords(id, snapshot, signal)
        } catch {
          // One unavailable member makes this a subtotal, not a zero-cost turn.
          signal?.throwIfAborted()
        }
        sources.push({ memberId, isRoot, records })
      }
      const catalog = await prices.read().catch(() => null)
      await assertWorkspace()
      signal?.throwIfAborted()
      return teamUsageDetails(sources, catalog?.catalog)
    },
    /** Show the route actually admitted for this member, never the current defaults. */
    async passiveTeammateModel(sessionId, birth, memberId) {
      await assertWorkspace()
      const child = teammateChildSessionId({ sessionId, birth }, memberId)
      const snapshot = await activityGeneration(child, undefined, undefined)
      if (!snapshot || !isTeammateTranscript(child, snapshot)) return undefined
      const binding = snapshot?.history().inputs.at(-1)?.binding
      if (!binding?.model) return undefined
      return {
        model: binding.model,
        ...(binding.profile && { profile: binding.profile }),
        ...(binding.reasoningEffort && { reasoningEffort: binding.reasoningEffort }),
      }
    },
    // The host resolves the member against the selected lead's verified roster.
    // Project only tool names and file labels, never prompts, provider traffic,
    // private reasoning, raw command arguments or an arbitrary child journal.
    async passiveTeammateActivity(sessionId, birth, memberId, signal, testTurnId) {
      const unavailable = () => localFailure('AGENT_RECORD_UNAVAILABLE', '無法核對子代理紀錄。')
      await assertWorkspace()
      const parent = await activityGeneration(sessionId, signal, birth)
      if (!parent || !isWorkspaceSession(parent.header())) throw unavailable()
      const child = teammateChildSessionId({ sessionId, birth }, memberId)
      const snapshot = await activityGeneration(child, signal, undefined)
      if (!snapshot) return { calls: [], total: 0, turns: 0 }
      if (!isTeammateTranscript(child, snapshot)) throw unavailable()
      const history = snapshot.history()
      const steps = new Map()
      let total = 0
      for (let revision = 1; revision <= history.headRevision; revision++) {
        signal?.throwIfAborted()
        const fact = history.entryAt(revision).record.fact
        if (fact.type === 'tool/request') {
          for (const call of fact.calls) {
            let path
            if (['read_file', 'edit_workspace_file', 'create_workspace_file', 'list_directory'].includes(call.name)) {
              try {
                const value = JSON.parse(call.argumentsJson).path
                if (typeof value === 'string' && value.length <= 512 && !/[\x00-\x1f]/.test(value)) path = value
              } catch {}
            }
            total++
            steps.set(revision + ':' + call.id, {
              name: call.name, ...(path && { path }), state: 'pending',
            })
            if (steps.size > 100) steps.delete(steps.keys().next().value)
          }
        } else if (fact.type === 'tool/result') {
          const entry = steps.get(fact.request + ':' + fact.callId)
          if (entry) {
            const request = history.entryAt(fact.request).record.fact
            const call = request.calls.find(c => c.id === fact.callId)
            const check = checkEvidence(entry.name, fact, call)
            if (check) {
              entry.check = check
              entry.state = check.status === 'passed' ? 'completed' : check.status
            } else entry.state = fact.errorCode ? 'failed' : 'completed'
            if (entry.name === 'run_code') {
              const nested = call && programChecks(call, fact)
              for (const [index, result] of nested ?? []) {
                total++
                steps.set('nested:' + revision + ':' + index, {
                  name: result.tool, check: result, state: result.status === 'passed' ? 'completed' : result.status,
                })
                if (steps.size > 100) steps.delete(steps.keys().next().value)
              }
            }
          }
        }
      }
      let usage = null
      try {
        const records = await readTurnRecords(child, snapshot, signal, history)
        const catalog = await prices.read().catch(() => null)
        usage = agentUsageDetails(records, catalog?.catalog)
      } catch {
        // A missing meter cannot make tool activity disappear.
        signal?.throwIfAborted()
      }
      await assertWorkspace()
      signal?.throwIfAborted()
      const latest = history.inputs.at(-1)
      const verification = testTurnId && latest?.inputId === testTurnId
        ? turnVerification(history, testTurnId, latest.start)
        : undefined
      const integration = latest?.status === 'completed'
        ? goalTurnIntegration(await goalV3For(sessionId, birth).read().catch(() => null), memberId, latest.inputId, history)
        : undefined
      signal?.throwIfAborted()
      return { calls: [...steps.values()], total, turns: history.inputs.length, usage,
        ...(integration && { integration }),
        ...(verification && { verification, verificationTurnId: testTurnId }) }
    },
    /** Passive header/birth snapshot for host projections that must not acquire a session lease. */
    async passiveSessionHeader(id) {
      safeSessionId(id)
      await assertWorkspace()
      // A completion can land during a passive capture. Re-read only that
      // transient case under the same workspace checks as activity details.
      const snapshot = await activityGeneration(id, load.signal, undefined)
      if (!snapshot) return undefined
      return {
        birth: snapshot.records()[0]?.digest,
        header: snapshot.header(),
      }
    },
    location,
    candidates,
    usageStatistics,
    openUsageOverview,
    async usageRequests(id, query = {}, signal = load.signal) {
      await assertWorkspace()
      const loc = location(id)
      return withResource(await loc.read(), async (log) => {
        const birth = log.records()[0].digest
        const page = await sessionUsagePage(
          {
            ledger: modelUsageStore(storage, usageRoot, id, birth),
            readPrices: prices.read,
            jobs: jobReader,
            scope: sessionScope,
            id,
            birth,
            signal,
          },
          query,
        )
        await assertWorkspace()
        signal.throwIfAborted()
        return page
      })
    },
    instructions,
    sourceVersion,
    relations,
    outputs,
    list,
    diff,
    async review(binding, request, signal) {
      await assertWorkspace()
      requireSeparateGitRoot()
      if (binding) return (await openGitProposal(workspace, binding)).review(request, signal)
      try {
        if (request?.gitView === 'status') return await readDirectoryStatus(workspace, assertWorkspace, signal)
        if (request?.gitView)
          return await readGitChanges(workspace, assertWorkspace, { view: request.gitView, path: request.path }, signal)
        return await stagedWorkspaceDiff(workspace, request, signal)
      } catch (e) {
        if (['GIT_REPOSITORY_REQUIRED', 'GIT_UNAVAILABLE', 'GIT_ROOT_REQUIRED'].includes(e.code))
          return { source: 'index', files: [], noRepository: true, reason: e.code }
        throw e
      }
    },
    async fileViewSourceKind(sessionId, propose, observed) {
      const { binding, initial } = await fileSource(sessionId, propose, observed)
      return binding || initial ? 'proposal' : 'workspace'
    },
    /** Resolve only an operator-selected physical workspace item.
     * @param {{ path: string, kind: 'file'|'folder', version?: string }} args */
    async workspaceItem(sessionId, propose, observed, args, signal) {
      signal.throwIfAborted()
      const { binding, initial } = await fileSource(sessionId, propose, observed)
      if (binding || initial)
        throw localFailure('WORKSPACE_PATH_DENIED', 'Git 提案不提供工作區實體路徑。')
      return resolveWorkspaceItem(workspace, info, args, signal)
    },
    /** Operator-only image and PDF reads share the text viewer's exact
     * session binding. A missing proposal file never selects a disk file.
     * @param {{ path: string, version?: string, revision?: string }} args
     * @returns {Promise<{ source: 'workspace'|'proposal', path: string, version: string, revision?: string, totalBytes: number, content: Uint8Array }>} */
    async previewFileBytes(sessionId, propose, observed, args, signal) {
      signal.throwIfAborted()
      const { binding, initial } = await fileSource(sessionId, propose, observed)
      signal.throwIfAborted()
      if (initial) return { source: 'proposal', ...(await initialProposalFileBytes(workspace, args, signal)) }
      if (binding) {
        const proposal = await openGitProposal(workspace, binding)
        return { source: 'proposal', ...(await proposal.readFileBytes(args, signal)) }
      }
      const read = await workspaceFileByteReader(workspace, info)
      return { source: 'workspace', ...(await read(args, signal)) }
    },
    async previewFile(sessionId, propose, observed, args, signal) {
      signal.throwIfAborted()
      const { binding, initial } = await fileSource(sessionId, propose, observed)
      signal.throwIfAborted()
      if (initial) return { source: 'proposal', ...(await initialProposalFilePage(workspace, args, signal)) }
      if (binding) {
        const proposal = await openGitProposal(workspace, binding)
        if (args.version && args.revision)
          return { source: 'proposal', ...(await proposal.readRecordedFilePage(args, signal)) }
        return { source: 'proposal', ...(await proposal.readFilePage(args, signal)) }
      }
      const readPage = await workspaceFileReader(workspace, info)
      return { source: 'workspace', ...(await readPage(args, signal)) }
    },
    async previewRecordedFile(binding, args, signal) {
      await assertWorkspace()
      signal.throwIfAborted()
      if (binding) {
        requireSeparateGitRoot()
        const proposal = await openGitProposal(workspace, binding)
        return { source: 'proposal', ...(await proposal.readRecordedFilePage(args, signal)) }
      }
      const read = await workspaceFileReader(workspace, info)
      return { source: 'workspace', ...(await read(args, signal)) }
    },
    async filePickerIndex(sessionId, propose, signal, observed) {
      signal.throwIfAborted()
      const { binding, initial } = await fileSource(sessionId, propose, observed)
      if (initial) return indexFileNames(await initialProposalFileNames(workspace, signal), signal)
      signal.throwIfAborted()
      return files(binding && (await openGitProposal(workspace, binding)), signal)
    },
    async searchText(sessionId, propose, observed, args, signal, progress, revision) {
      const source = await fileSource(sessionId, propose, observed)
      if (
        revision !== undefined &&
        (!source.binding || typeof revision !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision))
      )
        throw localFailure('SEARCH_REVISION_UNAVAILABLE', '搜尋指定提交需要同一份已建立的 Git 提案。')
      return search({ ...source, ...(revision && { revision }) }, args, signal, progress)
    },
    rewind: proposalRewind(withProposal),
    async prepareWorktree(signal) {
      await assertWorkspace()
      requireSeparateGitRoot()
      const plan = await prepareGitWorktree(workspace, path.join(stateRoot, 'worktrees'), signal)
      await assertWorkspace()
      return plan
    },
    fileRestore,
    turnChanges: turnChanges(withProposal, sources, withLog, fileRestore, {
      activityGeneration, isTeammateTranscript,
    }),
    presets: sessionPresets({ location, extensions, load, sessionScope }),
    workflow: workflows({
      location,
      root: path.join(stateRoot, 'workflows', workspaceKey, directoryId),
      storage,
      load,
      assertWorkspace,
    }),
    coding: codingReview(
      workspace,
      withProposal,
      (jobs) => workspaceJobReaders.has(jobs),
      modelWork.teams.mayApply,
    ),
    deliveries: workspaceDeliveries({
      storage,
      root: path.join(pathRoot, '.deliveries', directoryId),
      directoryId,
      async source(sessionId) {
        const loc = location(sessionId)
        const binding = await withResource(await loc.read(), (log) => log.header().proposal)
        if (!binding) throw localFailure('NO_PROPOSAL', '請選擇已建立的 Git 提案會話。')
        return openGitProposal(workspace, binding)
      },
    }),
    sources,
    sourceHistory: (header) => projectSourceHistory(header, sources),
    projectDeliveries: projectDeliveries({
      storage,
      sessionsRoot,
      location,
      roots: sources,
      owner: sessionScope,
    }),
    backgroundJobs,
  })
}

export function checkInputSelection(input, text, selection, images, approval, references) {
  if (
    input &&
    (input.text !== text ||
      !sameImages(input.images, images) ||
      !sameReferences(input.references, references) ||
      (approval !== undefined && (input.approval ?? 'scoped') !== approval) ||
      (input.binding &&
        selection &&
        (input.binding.profile !== selection.profile ||
          (selection.model !== undefined && input.binding.model !== selection.model) ||
          input.binding.reasoningEffort !== selection.reasoningEffort)))
  )
    throw localFailure(
      'INPUT_ID_CONFLICT',
      'INPUT_ID_CONFLICT: this input ID already belongs to another prompt or model selection.',
    )
  return input
}

export function submittedInput(log, inputId, text, selection, images, approval, references) {
  return checkInputSelection(findTextJournalInput(log, inputId), text, selection, images, approval, references)
}

/** Publish generated tool images through a workspace created by localWorkspace. */
export function publishToolImages(workspace, sessionId, payloads, signal) {
  if (!workspace || typeof workspace.publishToolImages !== 'function')
    throw localFailure('INVALID_WORKSPACE', 'A local workspace with an active session writer is required.')
  return workspace.publishToolImages(sessionId, payloads, signal)
}

export async function proposalStatus(workspace, binding, proposal) {
  if (!binding) return
  try {
    return await (proposal ?? (await openGitProposal(workspace, binding))).status()
  } catch (cause) {
    return { base: binding.base, ref: binding.ref, code: cause?.code ?? 'PROPOSAL_STATUS_UNAVAILABLE' }
  }
}
