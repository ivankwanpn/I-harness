import { createRetainedCleanupOperation, finishRetainedCleanupOperation, closeCoordinatorWithRetainedCleanupOperation } from '@i-harness/session-persistence/internal/retained-inspection'
import { createAgentProcessReadRunner } from './agent-process-read.ts'
import type { ContextResultRef } from "@i-harness/context-output"
import type { ManagedArtifactRef } from "@i-harness/core-session"
import { createModelWaitSettings } from "./model-wait-settings.ts"
import { readFile, mkdir } from "node:fs/promises"
import { createHash } from "node:crypto"
import { dirname, join, isAbsolute } from "node:path"
import { createFileProviderRuntime, type FileProviderRuntimeOptions } from "@i-harness/provider-runtime/file"
import { buildModelClient } from "@i-harness/provider"
import { prepareModelRequest, withPreparedSignal, snapshotModelData, type LLMRequest, type ModelClient } from "@i-harness/llm-seam"
import { createUsageStore } from "@i-harness/usage-stats"
import { createUsageCapture } from "./usage-capture.ts"
import { createDesktopTimingTrace } from "./timing-trace.ts"
import {createUsageHandlers} from './usage-host.ts'
import { createUsageObservationSink } from './usage-observation-sink.ts'
import { safeCompactionDiagnostic } from "./context-diagnostics.ts"
import { deriveSessionTitle, rewindCuts, semanticSeedResultRefs } from "@i-harness/core-session"
import { deriveGoal, renderGoalContext } from "@i-harness/goal"
import { createIsolatedReviewerPool, type GuardianIsolatedConfig } from "@i-harness/guard-approval"
import { isOwnedTitleSnapshot, maybeAutoTitle } from "@i-harness/session-title"
import { createForkSessionController, createSessionCoordinator } from "@i-harness/session-persistence"
import { createJsonlSelectedForkController, createSelectedForkController } from "./selected-fork.ts"
import { createJsonlBackend } from "@i-harness/session-persistence-jsonl"
import { createJsonlCommitCoordinator } from "@i-harness/session-persistence-jsonl/internal/commit-coordinator"
import { asSessionCoordinator } from "@i-harness/session-persistence/internal/commit-facade"
import { taskDocumentStorageContract } from "@i-harness/session-persistence/internal/task-state"
import { createFileBackedSessionQuery } from "@i-harness/session-query"
import { openMemoryStore } from "@i-harness/memory"
import { createDesktopMemory } from "./memory-wire.ts"
import type { SessionService, SessionProjectContext, SessionAssembly } from "@i-harness/session-executor"
import { createDurableSessionLoader, createSessionService, createInstructionEnvironment, readPendingRewindIntents, readSessionQueueState, type SessionServiceOptions } from "@i-harness/session-executor"
import { acquireChildManagedExecution } from '../../session-executor/src/host-managed-execution.ts'
import { mountChildShellTools } from '@i-harness/session-executor'
import { reportTaskProjectionIssues } from './task-projection-diagnostics.ts'
import { createFsWatchService } from '@i-harness/fs-watch'
import { createSdkServer } from "@i-harness/sdk/server"
import { resolveSettingsPath, SettingsStore, PROVIDER_PROTOCOLS, type SettingsProviderProtocol, type SettingsContextSubsystems } from "@i-harness/settings"
import { commitModelSwitch, switchJsonlModel, withSessionModelTransition } from "./model-switch.ts"
import { createSessionManagement } from "./session-management.ts"
import { readListedSessions } from "./catalog-rows.ts"
import { createCommitDashboardSummaryCache } from './commit-dashboard-summary.ts'
import { createJsonlDashboardSummaryCache, describeSavedSession, describeSession, loadCatalogSession } from "./session-dashboard-summary.ts"
import { createGatewayForkHost } from './fork-session.ts'
import { assertOutsideForkController } from '../../session-persistence/src/fork-controller.ts'
import { createContextPicker } from "./context-picker.ts"
import { createDraftSession } from "./draft-session.ts"
import { createConversationVisibility, createConversationQuery, createSessionRuntimeVisibility } from "./session-visibility.ts"
import { createCommitLogConversationSearch, createCoordinatorLineage } from "./session-search.ts"
import { createDesktopSubagents } from "./session-subagents.ts"
import { createInstructionViews } from './instructions/views.ts'
import { createInstructionSettings } from './instructions/settings.ts'
import { createDesktopRewind } from "./rewind.ts"
import { createDesktopPlugins } from "./plugins.ts"
import { pluginExtensions, expandPluginPrompt, mountedHookAuthority } from "./plugin-mount.ts"
import { createDesktopTerminal } from "./terminal.ts"
import { createDesktopSchedules } from "./schedules.ts"
import { createDesktopWorkState } from "./work-state.ts"
import { createAgentSettings, worktreePermissions } from "./agent-settings.ts"
import { createWslSettings, type WslSettingsOptions } from "./wsl-settings.ts"
import { validateDesktopSettingsDocument } from "./settings-file.ts"
import { createSubagentSettings } from "./subagent-settings.ts"
import { createHookSettings } from "./hook-settings.ts"
import { createDesktopMcp } from "./mcp-settings.ts"
import { createDesktopResources } from "./resources.ts"
import { createEffectiveLocalInputs } from "./effective-local-inputs.ts"
import { createProjectFiles } from "./project-files.ts"
import { createProjectContentSearch } from "./project-content-search.ts"
import { createSessionManagementFence } from "./session-management-fence.ts"
import { createConversationResultReader } from './result-reader.ts'
import { createCodeModeSettings, createDesktopExecution } from "./execution.ts"
import { createExecutionHostObservation } from "./execution-host-observation.ts"
import { createAgentProcesses } from "./agent-processes.ts"
import { createDesktopDiagnostics } from "./environment-diagnostics.ts"
import { createApprovalRulesAdapter, notifyApprovalRuleChanges } from "./approval-rules.ts"
import { createOwnedApprovalBindings } from "./owned-approval-bindings.ts"
import { createOwnedGatewayNative } from './owned-gateway-native.ts'
import { createOwnedGatewayInstructions } from './owned-gateway-instructions.ts'
import { createOwnedGatewayTaskOptions } from './owned-gateway-task.ts'
import { createOwnedGatewayPromptParts } from './owned-gateway-prompt-parts.ts'
import { createOwnedGatewaySelectionOwner } from './owned-gateway-selection-owner.ts'
import { composeOwnedGatewayDefault } from './owned-gateway-default.ts'
import { mountOwnedGatewayGuardian } from './owned-gateway-guardian.ts'
import { DEFAULT_AGENT_PRESET } from '../../preset/src/index.ts'
import { createGenerationLifecycle } from '../../session-executor/src/lifecycle/generation-actions.ts'
import { createOwnedMetadataFold } from '../../session-executor/src/lifecycle/owned-metadata-fold.ts'
import { summaryFactory } from '../../session-executor/src/context-composition.ts'
import { createCodeTextRetention } from '../../session-executor/src/lifecycle/code-text-retention.ts'
import { renderNativeContextRecovery } from '../../session-executor/src/context-output.ts'
import { registerCodeMode } from '../../code-mode/src/index.ts'
import { resolveWslAgentShell,agentShellPrompt } from '@i-harness/shell'
import { resolveWslWorkingDirectory } from '@i-harness/sandbox'
import { createOwnedIndexJobBindings } from "./owned-index-jobs.ts"
import { onOriginalHostAssembly } from "../../session-executor/src/host-assembly-observer.ts"
import { originalManagedExecutionFor, originalManagedRuntimeFor, prepareOriginalManagedRuntime, retainManagedExecutionCleanup } from '../../session-executor/src/host-managed-execution.ts'
import { enrollFirstPartySelection } from '../../session-executor/src/first-party-selection.ts'
import { createManagedWorkflowUi } from './managed-workflow-ui.ts'
import { approvalPolicyIdentity } from "./approval-policy-identity.ts"
import { createAutoTitleSettings } from "./auto-title.ts"
import { createModelRetrySettings } from "./model-retry-settings.ts"
import type { RuntimeInputs } from "@i-harness/plugin-registry"
import { createDesktopWorkflow, createDesktopGoalTools } from "./workflow.ts"
import { createDesktopApprovalHistory } from "./approval-history.ts"
import { createAgentShellSettings } from "./agent-shell.ts"
import { watchSettings } from "@i-harness/settings"
import { resolveHookTrustPath } from "@i-harness/hooks"
import { makeNotification, SelectedResultsForkOperationError, type RpcMessage } from "@i-harness/sdk"
import { createDesktopRouter, createGatewayWrite } from "./router.ts"
import { createInteractionBridge } from "./interaction.ts"
import { createProjectScopeBroker } from "./project-scope.ts"
import { createDesktopInput, type DesktopInputProjectCheck } from "./input.ts"
import { createNativeContextRuntime } from "./context-runtime.ts"
import { managedResultRefs } from '@i-harness/core-session'
import { createContextSubsystemSettings } from "./context-subsystems.ts"
import { createCodeRetrievalTools } from "@i-harness/code-retrieval"
import { createCredentialStore } from "@i-harness/credentials"
import { createCodexManagement } from "@i-harness/coding-plans"
import { createCodingPlans } from "./coding-plans.ts"
import type { DesktopProfileServices } from "./configuration-host.ts"
import { DesktopHostStartupError } from "./host-startup-error.ts"
export { DesktopHostStartupError } from "./host-startup-error.ts"
import { openInteractionPersistence } from "./interaction-persistence.ts"
import { createWorkspaceReview } from "./review.ts"
import { createModelReview } from "./model-review.ts"
import type { DesktopHandlers, SandboxState } from "./types.ts"

export interface DesktopHostOptions {
  workspace: string
  isolatedWorktree?: true
  sessionDir: string
  profile?: DesktopProfileServices
  settingsPath?: string
  credentialsPath?: string
  wslSettings?: WslSettingsOptions
  workspaceRuntime?: ReturnType<typeof import("@i-harness/workspace-runtime").createWorkspaceRuntime>
  /** Trusted host dependency only; never read from saved settings or RPC data. */
  buildProviderClient?: FileProviderRuntimeOptions["buildClient"]
  /** Fixed for this host lifetime; false explicitly retains legacy recording. */
  experimentalUsageObservations?:boolean
  /** Durable session store; defaults to the JSONL coordinator, or to the
   *  commit-log coordinator when IH_SESSION_STORE=commit-log. */
  sessionStore?: 'jsonl' | 'commit-log'
  onWrite: (frame: RpcMessage) => void
}

export interface DesktopHost {
  hasActiveWork?(): boolean
  handleLine(line: string): Promise<void>
  close(): Promise<void>
}

const DESKTOP_GUARDIAN_POLICY = "Review every Agent tool call. Approve only clearly safe, in-scope actions. Return allow when a person should decide because the action is risky or uncertain. Deny clearly malicious or out-of-scope actions. Never execute a tool yourself."

type StartupCleanup = () => void | Promise<void>

export async function createDesktopHost(options: DesktopHostOptions): Promise<DesktopHost> {
  const acquired: StartupCleanup[] = []
  async function rollback() {
    // Pop after success: a failed owner can still depend on earlier owners.
    while (acquired.length) {
      await acquired[acquired.length - 1]!()
      acquired.pop()
    }
  }
  try {
    const host = await startDesktopHost(options, close => acquired.push(close))
    acquired.length = 0
    return host
  } catch (cause) {
    try { await rollback() }
    catch (cleanup) {
      let retry: Promise<void> | undefined
      throw new DesktopHostStartupError(cause, cleanup, () => retry ??= rollback().finally(() => { retry = undefined }))
    }
    throw cause
  }
}

async function startDesktopHost(options: DesktopHostOptions, defer: (cleanup: StartupCleanup) => void): Promise<DesktopHost> {
  if (!isAbsolute(options.workspace) || !isAbsolute(options.sessionDir)) {
    throw new Error("workspace and sessionDir must be absolute paths")
  }
  const recordObservations=options.experimentalUsageObservations!==false
  const settingsPath = options.profile?.settingsPath ?? resolveSettingsPath(options.settingsPath === undefined ? {} : { path: options.settingsPath })
  const credentialsPath = options.profile?.credentialsPath ?? options.credentialsPath ?? join(dirname(settingsPath), "credentials.json")
  const settings = new SettingsStore({ path: settingsPath })
  // A fresh missing profile selects this store's native first-run defaults.
  await settings.loadObserved({ validate: validateDesktopSettingsDocument })
  const usageStore = options.profile?.usageStore ?? createUsageStore(join(dirname(settingsPath), "usage-stats"))
  const usageObservations=recordObservations?createUsageObservationSink({record:value=>usageStore.recordObservation(value)}):undefined
  defer(() => usageObservations?.close())
  const timing = createDesktopTimingTrace(options.workspace)
  defer(() => timing?.close())
  const usageCapture = createUsageCapture({ observationMode:!!usageObservations,passiveObserver:usageObservations?.observer,workspace: options.workspace, record: record => usageStore.record(record), projectFor: id => projects.projectFor(id),projectSnapshotFor:id=>projects.projectSnapshotFor(id),
    timing,
    onRequestFacts: facts => options.onWrite(makeNotification("desktop/context/diagnostic", facts)),
    onWarning: warnings => options.onWrite(makeNotification("desktop/usage/recording-warning", { workspace: options.workspace, warnings })) })
  const usageStats:NonNullable<DesktopHandlers['usageStats']>=createUsageHandlers(usageStore,{recordingMode:usageObservations?'observations':'legacy',warnings:()=>[...usageCapture.warnings(),...(usageObservations?.warnings()??[])]})
  const initialPolicy = worktreePermissions(settings.get(), options.isolatedWorktree)
  let mode = initialPolicy.sandboxMode
  let sandboxRevision = 0
  let windowsSandboxBackend = settings.get().windowsSandboxBackend
  let wslExecution = { ...settings.get().wslExecution }
  let webSearchMode = settings.get().webSearchMode
  let approvalMode = initialPolicy.approvalMode
  const codexAccounts = options.profile?.accounts ?? createCodexManagement({ directory: join(dirname(credentialsPath), "coding-plans", "openai-codex") })
  const runtime = createFileProviderRuntime({ settingsPath, credentialsPath, codex: codexAccounts,
    passiveUsageWorkspace:usageObservations?options.workspace:undefined,
    passiveUsageProjectSnapshotFor:usageObservations?id=>projects.projectSnapshotFor(id):undefined,
    buildClient: usageCapture.buildClient(options.buildProviderClient ?? buildModelClient) })
  const codingPlans = options.profile?.codingPlans ?? createCodingPlans(codexAccounts, runtime)
  if (!options.profile) defer(() => codingPlans.close())
  await mkdir(options.sessionDir, { recursive: true })
  // An explicit host option wins; then the settings document; then the
  // environment. Absent everywhere keeps the legacy store.
  const configuredStore = settings.get().sessionStore
  const commitLogStore = options.sessionStore
    ? options.sessionStore === 'commit-log'
    : configuredStore !== undefined ? configuredStore === 'commit-log' : process.env.IH_SESSION_STORE === 'commit-log'
  const coordinator = commitLogStore
    ? asSessionCoordinator(createJsonlCommitCoordinator(options.sessionDir, {
        lock: { enabled: true, lockRoot: options.sessionDir },
        originalExecutionFoldFactory: createOwnedMetadataFold,
      }))
    : createSessionCoordinator(createJsonlBackend(options.sessionDir, { fixedCapabilities: true }), {
        lock: { enabled: true, lockRoot: options.sessionDir },
        originalExecutionFoldFactory: createOwnedMetadataFold,
      })
  defer(() => coordinator.close())
  const compactionSignals = new Map<string, AbortSignal>()
  const isConversation = createConversationVisibility(coordinator)
  const fence = createSessionManagementFence()
  const savedDashboardSummary = createJsonlDashboardSummaryCache()
  const commitDashboardSummary = commitLogStore ? createCommitDashboardSummaryCache() : undefined
  let management: ReturnType<typeof createSessionManagement>
  const drainSession = async (id: string) => { await service.closeSession(id); await approvals.flush() }
  const projects = createProjectScopeBroker(coordinator, options.workspace, createSessionRuntimeVisibility(coordinator), { fence, assertIdle: id => management.assertIdle(id), drainSession,
    async authorityChanged(ids) { await Promise.all([service.reconcileExecutionAuthority(ids), ownedNative.reconcileChildSearches(ids)]) } })
  defer(() => projects.close())
  const projectContexts = new Map<string, () => SessionProjectContext | undefined>()
  const executionAuthorities = new Map<string, NonNullable<SessionServiceOptions["executionAuthority"]>>()
  const extensionInputs = new Map<string, RuntimeInputs>()
  const approvals = createDesktopApprovalHistory(coordinator)
  const reviewerPool = createIsolatedReviewerPool()
  const agentShell = createAgentShellSettings(settingsPath)
  let workspaceRuntime: Promise<NonNullable<DesktopHostOptions["workspaceRuntime"]>> | undefined
  const managedRuntime = () => options.workspaceRuntime ? Promise.resolve(options.workspaceRuntime)
    : (workspaceRuntime ??= import("@i-harness/workspace-runtime").then(module => module.createWorkspaceRuntime({ cacheRoot: join(dirname(settingsPath), "workspace-runtime") })))
  const wslSettings = createWslSettings(settingsPath, {
    listDistributions: async () => (await import("@i-harness/sandbox-wsl")).listWslDistributions(),
    inspectRuntime: async distribution => (await import("@i-harness/sandbox-wsl")).inspectWslRuntime(distribution, [options.workspace]),
    diagnoseDependencies: async configuration => (await managedRuntime()).diagnose(configuration),
    repairDependencies: async configuration => (await managedRuntime()).repair(configuration),
    ...options.wslSettings,
  })
  const notifyWorkflow = (sessionId: string) => options.onWrite(makeNotification("desktop/workflow/changed", { sessionId }))
  const modelBindingFor: NonNullable<SessionServiceOptions["modelBindingFor"]> = async (sessionId, meta) => {
    const state = await runtime.resolveModel(meta?.modelSelection === undefined
      ? {}
      : { sessionSelection: meta.modelSelection })
    if (state.status !== "ready") return state
    const { client, ...binding } = state.binding
    const mapRequest = (request: LLMRequest): LLMRequest => {
        const compactSignal = compactionSignals.get(sessionId)
        const signal = compactSignal && request.signal
          ? AbortSignal.any([compactSignal, request.signal])
          : compactSignal ?? request.signal
        signal?.throwIfAborted()
        return { ...request, sessionId: request.sessionId ?? sessionId, ...(signal ? { signal } : {}) }
    }
    const model: ModelClient = {
      get executionIdentity() { return client.executionIdentity },
      stream: request => client.stream(mapRequest(request)),
      async prepare(request) {
        const captured = snapshotModelData(request)
        const prepared = await prepareModelRequest(client, mapRequest(captured))
        return withPreparedSignal(prepared, () => compactionSignals.get(sessionId))
      },
    }
    return { status: "ready", binding: { ...binding, model } }
  }
  // The derived in-memory search index belongs to this workspace gateway
  // process. Never call global query cleanup when closing an individual host.
  const indexedSessionQuery = commitLogStore ? undefined : createFileBackedSessionQuery({ storeRoot: options.sessionDir })
  if (indexedSessionQuery) defer(() => indexedSessionQuery.close())
  const sessionQuery = createConversationQuery(coordinator,
    indexedSessionQuery?.searchConversations ?? createCommitLogConversationSearch(coordinator),
    indexedSessionQuery?.lineage ?? createCoordinatorLineage(coordinator))
  const nativeCredentials=createCredentialStore(credentialsPath)
  const ownedIndexJobs=createOwnedIndexJobBindings()
  const indexJobOwners=new Map<string,WeakRef<SessionAssembly>>()
  const liveIndexJobOwners=()=>{
    const owners:SessionAssembly[]=[]
    for(const [id,reference] of indexJobOwners) {
      const assembly=reference.deref()
      if(!assembly || service.liveAssembly(id)!==assembly)indexJobOwners.delete(id)
      else owners.push(assembly)
    }
    return owners
  }
  const nativeContext=await createNativeContextRuntime({workspace:options.workspace,storageRoot:join(options.sessionDir,"native-context"),coordinator,
    projectFor:projects.nativeScopeFor,
    resultReadScopeFor:projects.resultReadScopeFor,
    withBindingObservation:projects.withBindingObservation,
    retainSelectedProjectRead:projects.retainSelectedBindingRead.bind(projects),
    prepareBootstrapInheritance:projects.prepareBootstrapInheritance,
    prepareTaskChildInheritance:projects.prepareTaskChildInheritance,
    prepareSelectedInheritance:projects.prepareSelectedInheritance.bind(projects),
    acquireColdTargetPolicy:projects.acquireColdTargetPolicy.bind(projects),
    references:key=>settings.get().contextSubsystems.workspaceOverrides[key]?.references ?? settings.get().contextSubsystems.references,
    hasVisibleResultRef:async(id,ref)=>{const execution=originalManagedExecutionFor(service,id);if(!execution)return undefined;const observation=execution.observe(),visible=observation.hasVisibleResultRef('version' in ref?{kind:'managed',ref}:{kind:'legacy',id:ref.id});observation.assertCurrent();return visible},
    visibleRefsFor:async id=>{
      const observed=nativeContext.observations.current(id)
      if (observed?.kind === 'managed-task') { observed.assertCurrent(); return observed.artifacts.map(artifact => artifact.ref) }
      const snapshot=observed?.view ?? service.liveSession(id) ?? (await coordinator.snapshot!(id)).session
      observed?.assertCurrent()
      const cuts=rewindCuts(snapshot)
      return [...semanticSeedResultRefs(snapshot), ...snapshot.events.flatMap<ContextResultRef | ManagedArtifactRef>(event=>!cuts.some(cut=>event.seq!==undefined&&event.seq>=cut.cutFrom&&event.seq<cut.markerSeq)?event.type==="context/result-ref"?[event.ref]:managedResultRefs(event):[])]
    },
    resolveCredential:ref=>nativeCredentials.resolve(ref),
    registerJob:(access,job)=>{
      if(access.sessionId===nativeContext.humanSessionId)return undefined
      // Child tools share the owning parent's runtime/registry. Resolve only
      // currently live ownership; registration never constructs an assembly.
      const owner=service.liveAssembly(access.sessionId) ?? liveIndexJobOwners().find(assembly=>assembly.subagentState().agentTable.some(entry=>entry.sessionId===access.sessionId && entry.status==='running'))
      if(owner?.registerBackgroundJob)return owner.registerBackgroundJob({id:job.jobId,kind:'code-context',label:'Index code sources (cancel preserves stored index)',cancel:job.cancel})
      return ownedIndexJobs.register(access.sessionId,{id:job.jobId,kind:'code-context',label:'Index code sources (cancel preserves stored index)',cancel:job.cancel})
    },
  })
  defer(() => nativeContext.close())
  const contextSubsystems=createContextSubsystemSettings({settingsPath,workspaceKey:nativeContext.workspaceKey,workspaceId:nativeContext.workspaceId,
    contextOutput:nativeContext.contextOutput,codeRetrieval:nativeContext.codeRetrieval,
    onReferencesChanged: async references => {
      await projects.configureReferences(references.map(reference => reference.path))
      await nativeContext.configureReferences(references)
    },actionSessionId:nativeContext.humanSessionId})
  await contextSubsystems.syncPolicy(); nativeContext.syncAutoRefresh()
  // A synchronous busy wait here would also stall unrelated workspaces.
  const memory = openMemoryStore({ path: join(options.sessionDir, "memory.sqlite"), scope: options.workspace,
    lazy: true, busyTimeoutMs: options.profile ? 0 : undefined })
  const workspaceMemory = createDesktopMemory(memory, !!options.profile)
  defer(() => { workspaceMemory.stop(); memory.close() })
  const additionalTools = [...workspaceMemory.tools, ...createDesktopGoalTools((id) => service.liveSession(id), notifyWorkflow,id=>service.liveAssembly(id)?.metadataFacts),...createCodeRetrievalTools(nativeContext.codeRetrieval, { exposure: 'direct' })]
  const instructionWatch = createFsWatchService()
  defer(() => instructionWatch.close())
  const plugins = createDesktopPlugins(join(dirname(settingsPath), "plugins"), { watch: instructionWatch, workspace: options.workspace })
  defer(() => plugins.close())
  const terminal = createDesktopTerminal(options.workspace)
  defer(() => terminal.close())
  let roleModelsEnabled = settings.get().plugins.subagentModel
  let autoCompactionEnabled = settings.get().compaction.auto
  const subagents = createSubagentSettings(settingsPath, roleModelsEnabled, { onEnabledChanged(next) { roleModelsEnabled = next } })
  const mcpPath = join(dirname(settingsPath), "mcp-servers.json")
  const mcp = options.profile?.mcp ?? createDesktopMcp(mcpPath)
  let applyingMcp = false
  if (!options.profile) defer(() => mcp.close())
  const autoTitle = createAutoTitleSettings(settingsPath)
  const ownedApprovalBindings = createOwnedApprovalBindings()
  const approvalRulesBase = createApprovalRulesAdapter({ ownedPolicyIdentity: ownedApprovalBindings.identity, filePath: join(options.sessionDir, "approval-rules-v1.json"), policyIdentity: assembly => {
    const project = assembly.sessionId ? projectContexts.get(assembly.sessionId) : undefined
    const inputs = assembly.sessionId ? extensionInputs.get(assembly.sessionId) : undefined
    return project && inputs ? approvalPolicyIdentity(assembly, { workspace: options.workspace, sandbox: mode, approval: approvalMode, project, executionAuthority: executionAuthorities.get(assembly.sessionId!),
      hookConfigs: inputs.hookConfigs, hookAuthority: () => mountedHookAuthority(assembly, inputs.hookConfigs), grantPaths: [resolveHookTrustPath(dirname(settingsPath)), join(dirname(settingsPath), "hook-authoring-grants.json")], pluginAuthority: inputs }) : undefined
  } })
  const approvalRulesChanged = () => { try { options.onWrite(makeNotification("desktop/approval-rules/changed", { workspace: options.workspace })) } catch { /* settings UI refresh is best effort */ } }
  const approvalRules = notifyApprovalRuleChanges(approvalRulesBase, approvalRulesChanged)

  const instructionEnvironment = createInstructionEnvironment({ settingsPath, watch: instructionWatch })
  defer(() => instructionEnvironment.close())
  const isolatedGuardianFor=(sessionId:string):GuardianIsolatedConfig=>({
      pool: reviewerPool,
      permissionContext: () => `${options.workspace}\n${mode}\n${approvalMode}`,
      resolveBinding: async (selection) => {
        const fingerprint = async () => createHash("sha256").update(await readFile(settingsPath, "utf8").catch(() => "")).update(await readFile(credentialsPath, "utf8").catch(() => "")).digest("hex")
        const before = await fingerprint()
        const chosen = selection ?? (await coordinator.profile(sessionId)).meta.modelSelection
        const state = await runtime.resolveModel(chosen ? { sessionSelection: chosen } : {})
        if (state.status !== "ready") throw new Error(state.reason)
        const after = await fingerprint()
        return { client: usageCapture.bind(state.binding.client, sessionId), contextWindow: state.binding.contextWindow, maxOutputTokens: state.binding.maxOutputTokens, budgetBinding: state.binding.budgetBinding,
          reasoningEffort: selection ? state.binding.reasoningEffort : undefined,
          identity: { provider: state.binding.providerId, model: state.binding.modelId, protocol: state.binding.protocol,
            ...(selection?.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}), ...(before === after ? { configurationKey: after } : {}) } }
      },
      onReview: async (record) => { await approvals.append(sessionId, record); notifyWorkflow(sessionId) },
    })
  const ownedAuthorityFor = async (id: string) => {
    const { project, authority } = await projects.executionContextFor(id)
    projectContexts.set(id, project)
    executionAuthorities.set(id, authority)
    return authority
  }
  const wslExecutionFor=()=>{const captured={...wslExecution};if(windowsSandboxBackend!=='wsl'||!captured.workspaceDependencies)return captured;return managedRuntime().then(async runtime=>{const resolved=await runtime.resolve(captured,{installIfMissing:true});if(resolved.status==='missing'||resolved.status==='unavailable')throw Error(resolved.detail);return {...captured,...resolved.runtimePath?{runtimePath:[...resolved.runtimePath]}:{}}})}
  const ownedNative=createOwnedGatewayNative({
    authorityFor:ownedAuthorityFor,mode:()=>mode,modeRevision:()=>sandboxRevision,executionOptions:async()=>({windowsSandboxBackend,wslExecution:await wslExecutionFor()}),
    async resolveShell(_id,config,authority){
      if(config.windowsSandboxBackend!=='wsl')return agentShell.resolve
      const wsl=config.wslExecution
      if(!wsl)throw Error('Original WSL execution configuration unavailable')
      const currentDirectory=()=>resolveWslWorkingDirectory(options.workspace,authority())
      const directory=currentDirectory()
      const inspected=await (await import('@i-harness/sandbox-wsl')).inspectWslRuntime(wsl.distribution,[directory])
      const unmapped=resolveWslAgentShell(wsl)
      const mapped=resolveWslAgentShell(wsl,inspected.paths.find(path=>path.windows===directory)?.linux)
      return ()=>currentDirectory()===directory?mapped:unmapped
    },
    resultOptions:id=>({workspace:options.workspace,coordinator,sessionId:id,contextOutput:nativeContext.contextOutput,contextOutputSourceFor:nativeContext.sourceFor,contextOutputLegacyReadObservation:nativeContext.withLegacyReadObservation,projectContext:()=>projectContexts.get(id)?.()}),
  })
  const ownedInstructions=createOwnedGatewayInstructions({workspace:options.workspace,environment:instructionEnvironment,authorityFor:ownedAuthorityFor})
  const ownedSelection=createOwnedGatewaySelectionOwner({plugins,mcp,workspace:options.workspace,configDir:dirname(settingsPath)})
  const ownedBindings=new Map<string,()=>import('../../session-executor/src/managed-assembly.ts').ManagedExecutionModelBinding>(),ownedHookContexts=new Map<string,()=>string>(),ownedTaskInputs=new Map<string,Awaited<ReturnType<NonNullable<NonNullable<SessionServiceOptions['managedRuntime']>['ownedTask']>['options']>>>()
  const ownedChildHosts=new Map<string,ReturnType<typeof import('../../session-executor/src/context/instructions/child-host.ts').createChildInstructionHost>>()
  const inheritedModelBinding = (value: import('../../session-executor/src/managed-assembly.ts').ManagedExecutionModelBinding) => ({
    identity:value.model,executionIdentity:value.model.executionIdentity,contextMetadata:value.contextMetadata,budgetBinding:value.budgetBinding,
    contextWindow:value.contextWindow,maxOutputTokens:value.maxOutputTokens,reasoningEffort:value.reasoningEffort,
  })
  const ownedTaskOptions:NonNullable<NonNullable<SessionServiceOptions['managedRuntime']>['ownedTask']>['options']=async(original,live)=>{
    const id=original.domain.sessionId,binding=()=>{const read=ownedBindings.get(id);if(!read)throw Error('Original model binding unavailable');return read()},hook=()=>{const read=ownedHookContexts.get(id);if(!read)throw Error('Original hook context unavailable');return read()}
    if(!original.instructions)throw Error('Original instruction binding unavailable')
    const parts=createOwnedGatewayPromptParts(original,{workspace:options.workspace,rewindEnabled:true,mode:observation=>ownedNative.modeFor(id,observation),authority:original.instructions.authority,project:()=>projectContexts.get(id)?.(),shell:()=>ownedNative.agentShellFor(id)})
    const result=await createOwnedGatewayTaskOptions({bindChildHost(childId,host){if(childId!==id||ownedChildHosts.has(id))throw Error('Original child instruction host already bound');original.retain(()=>{if(ownedChildHosts.get(id)===host)ownedChildHosts.delete(id)});ownedChildHosts.set(id,host)},coordinator,prepareTaskChild:nativeContext.prepareTaskChild,resolveModel:selection=>runtime.resolveModel({sessionSelection:selection}),roleSelectionFor:subagents.selectionFor,roleToolsFor:(role)=>settings.get().agents.roleTools?.[role],allowSubagentModelSelection:()=>roleModelsEnabled,autoCompactionEnabled:()=>autoCompactionEnabled,
      childShellFactory:async({ctx,tools,session,sessionId,factOwner,allowedTools,isToolAllowed,retainCleanup})=>{
        if(!sessionId)return
        if (session.header?.origin === 'subagent' && session.header.semanticSeed) {
          await ownedNative.mountTaskChildSearch({ ctx, tools, session, factOwner, sessionId, parentSessionId: id, retainCleanup,
            allowed: name => isToolAllowed(name) && original.tools.get(name) !== undefined },
            { coordinator, workspace: options.workspace, authority: () => projects.authorityFor(sessionId, { requireUnarchived: true }),
              assertParentCurrent: () => original.assertLifetimeCurrent() })
          return
        }
        let acquired:Awaited<ReturnType<typeof acquireChildManagedExecution>>
        try{acquired=await acquireChildManagedExecution(service,sessionId)}catch{return}
        const retained:(()=>void|Promise<void>)[]=[]
        const release=async()=>{while(retained.length){await retained.at(-1)!();retained.pop()}await acquired.release()}
        let mount:ReturnType<typeof mountChildShellTools>|undefined
        try{
          const host=await ownedNative.acquireExecution(sessionId,cleanup=>retained.push(cleanup),acquired.execution)
          const output=await ownedNative.acquireOutput(sessionId,cleanup=>retained.push(cleanup))
          mount=mountChildShellTools({ctx,tools,workspace:options.workspace,execution:acquired.execution,host,output:output.service,
            allowedTools,isToolAllowed,searchOwner:{session,factOwner},release})
          retainCleanup(mount.dispose)
        }catch(cause){
          // Best effort: without a child execution host the child keeps the
          // previous (unavailable) behavior; a spawn must not fail because of it.
          try { await (mount?.dispose() ?? release()) }
          catch (cleanup) { throw new AggregateError([cause, cleanup], 'Original child Shell cleanup incomplete') }
        }
      },
      childOptions:{generationFactoryFor:(owner,sessionId,selected)=>(action,deps)=>createGenerationLifecycle(owner.view,sessionId,action,{enabled:false,selectedClient:selected},usageObservations?{...deps,beforeDrain:deps?.beforeDrain??(async()=>{}),passiveGeneration:usageObservations.observer}:deps),summaryFactory,
       readInheritedModelBinding(){const {model,...metadata}=binding();return {client:model,...metadata}},
       inheritedBindingForStep:()=>inheritedModelBinding(binding()),
       get contextWindow(){return binding().contextWindow},get budgetBinding(){return binding().budgetBinding},get contextMetadata(){return binding().contextMetadata},get reasoningEffort(){return binding().reasoningEffort},get maxOutputTokens(){return binding().maxOutputTokens},
       inheritedSystemContext:child=>[parts.project(),hook(),...(ownedNative.agentShellFor(id).executionTarget==='wsl'?[agentShellPrompt(ownedNative.agentShellFor(id))]:[]),child?renderNativeContextRecovery(nativeContext.contextOutput,child):''].filter(Boolean).join('\n\n'),
       codeModeFactory:(ctx,tools,mountOptions)=>registerCodeMode(ctx,tools,{retainText:createCodeTextRetention({service:nativeContext.contextOutput,sessionId:mountOptions.sessionId,sourceFor:nativeContext.sourceFor}),...mountOptions,config:codeSettings.resolve()})}})(original,live)
    original.assertCurrent();original.retain(()=>{if(ownedTaskInputs.get(id)===result)ownedTaskInputs.delete(id)});ownedTaskInputs.set(id,result);return result
  }
  const serviceOptions: SessionServiceOptions = {
    passiveGeneration:usageObservations?.observer,
    prepareTaskChild:nativeContext.prepareTaskChild,
    instructionEnvironment,
    telemetry: { wantsTurnTokenEstimate: false, wantsProviderPrefixContinuity: false, close() {}, emit(event) {
      if (timing && typeof event.data.sessionId === "string") {
        if (event.type === "turn/start") timing.mark("turn-start", event.data.sessionId)
        if (event.type === "provider/call") timing.mark("request-projected", event.data.sessionId)
        if (event.type === "provider/context" && event.data.operation !== "summary") timing.mark("request-assessed", event.data.sessionId)
        if (event.type === "tool/start") timing.mark("tool-start", event.data.sessionId)
      }
      if (event.type !== "compaction/attempt" && !(event.type === "provider/context" && event.data.operation === "summary")) return
      const compaction = safeCompactionDiagnostic({ ...event.data, operation: event.type === "compaction/attempt" ? "attempt" : "summary" })
      if (compaction) { try { options.onWrite(makeNotification("desktop/context/diagnostic", { sessionId: event.data.sessionId, compaction })) } catch { /* Observer isolation. */ } }
    } },
    videoAudioAnalyzer: input => runtime.analyzeVideoAudio?.(input) ?? Promise.resolve({ status: "unconfigured", reason: "Video audio analysis is unavailable in this provider runtime." }),
    sessionOperation: fence,
    projectContextFor: async id => { const getter = await projects.forSession(id); projectContexts.set(id, getter); return getter },
    executionAuthorityFor: async id => { const get = await projects.authorityFor(id); executionAuthorities.set(id, get); return get },
    windowsSandboxBackendFor: () => windowsSandboxBackend,
    wslExecutionFor,
    webSearchModeFor: () => webSearchMode,
    webCacheRoot: join(options.sessionDir, "web-cache"),
    agentShell: agentShell.resolve,
    jobStatusEvents: true,
    codeMode: () => codeSettings.resolve(),
    additionalSystemPrompt(session) {
      return renderGoalContext(deriveGoal(session))
    },
    roleSelectionFor: subagents.selectionFor,
    roleToolsFor: (role) => settings.get().agents.roleTools?.[role],
    allowSubagentModelSelection: () => roleModelsEnabled,
    autoCompactionEnabled: () => autoCompactionEnabled,
    resolveRoleModel: (selection) => runtime.resolveModel({ sessionSelection: selection }),
    extensionsFor: async (id) => { const inputs = await createEffectiveLocalInputs(options.workspace, dirname(settingsPath), await plugins.inputs()); extensionInputs.set(id, inputs); return pluginExtensions(inputs, dirname(settingsPath), id, (messages) => plugins.report(id, messages), await mcp.active(), options.workspace, () => approvalMode) },
    transformPrompt: expandPluginPrompt,
    rewindStoreRoot: options.sessionDir,
    additionalTools,
    contextOutput:nativeContext.contextOutput,
    contextOutputSourceFor:nativeContext.sourceFor,
    contextOutputLegacyReadObservation:nativeContext.withLegacyReadObservation,
    resultReadScopeFor:projects.resultReadScopeFor,
    sessionQuery,
    workspace: options.workspace,
    sandbox: mode,
    allowRuntimeSandboxChanges: true,
    approvalMode: () => approvalMode,
    guardian: { policy: DESKTOP_GUARDIAN_POLICY, enabled: () => approvalMode === "delegate", fallbackToHumanOnFailure: true, allowModelSelection: true, execution: "isolated", isolated: isolatedGuardianFor },
    modelPolicy: "required",
    // Desktop readiness resolves the model/credential through the settings and
    // management planes. Open the main generation action before that work so a
    // Stop can close durable managed work while the resolver is held (the
    // ordering the cold manual-compaction path already has).
    earlyGenerationOpen: true,
    modelBindingFor,
    modelMetadataFor: (_sessionId, meta) => runtime.describeModelBindingMetadata?.(meta?.modelSelection ? { sessionSelection: meta.modelSelection } : {}),
    afterSuccessfulSubmit: async (sessionId, assembly, limits, action) => {
      if (!autoTitle.enabled()) return
      const { meta } = await coordinator.profile(sessionId)
      action.assertOpen()
      if (meta.title?.trim()) return
      await maybeAutoTitle({
        session: assembly.session,
        action,
        model: assembly.model,
        coordinator,
        sessionId,
        ...limits,
        // Some providers spend the first tokens on internal reasoning before
        // emitting title text. This remains far below a full session budget.
        titleMaxOutputTokens: 2_048,
        timeoutMs: 8_000,
      })
      const title = deriveSessionTitle(assembly.session)?.title
      if (!title) return
      await coordinator.flush(sessionId)
      const latest = await coordinator.profile(sessionId)
      if (!latest.meta.title?.trim()) await coordinator.updateMeta(sessionId, { title })
    },
    loadMeta: async (sessionId) => (await coordinator.profile(sessionId)).meta,
    coordinator,
    sessionFor: createDurableSessionLoader(coordinator),
    compact: { auto: settings.get().compaction.auto },
    managedRuntime: {
      systemPrompt: DEFAULT_AGENT_PRESET.systemPrompt, tools: [], originalFilesystem: true, requireFilesystemPolicy: true,
      originalSchedule: true, originalApproval: true, approvalMode: () => approvalMode, sandboxMode: () => mode,
      compact: { auto: settings.get().compaction.auto }, autoCompactionEnabled: () => autoCompactionEnabled,
      acquireInstructions: ownedInstructions, ownedShell: { ...ownedNative, agentShell: agentShell.resolve },
      ownedCode: { configFor: () => codeSettings.resolve(), acquireOutput: ownedNative.acquireOutput },
      ownedTask: { options: ownedTaskOptions }, ownedWorkflow: true,
      ownedRewind: { root: options.sessionDir, workspace: options.workspace },
      ownedTitle: { get enabled() { return autoTitle.enabled() }, titleMaxOutputTokens: 2048, timeoutMs: 8000 },
      async mountDefaultSurface(original, live) {
        const id=original.domain.sessionId
        if(!live.task||!live.output||!live.shell||!live.parentNotify||!original.instructions)throw Error('Original Gateway owners unavailable')
        const task=live.task,output=live.output,instructions=original.instructions
        if(ownedBindings.has(id))throw Error('Original model binding already installed')
        original.retain(()=>{if(ownedBindings.get(id)===live.taskModelBinding)ownedBindings.delete(id)})
        ownedBindings.set(id,live.taskModelBinding)
        const parts=createOwnedGatewayPromptParts(original,{workspace:options.workspace,rewindEnabled:true,mode:observation=>ownedNative.modeFor(id,observation),authority:instructions.authority,project:()=>projectContexts.get(id)?.(),shell:()=>ownedNative.agentShellFor(id)})
        if(!ownedTaskInputs.has(id))throw Error('Original Task options unavailable')
        await mountOwnedGatewayGuardian(original,task,{get parentModel(){return live.modelBinding().model},get contextWindow(){return live.modelBinding().contextWindow},get budgetBinding(){return live.modelBinding().budgetBinding},get contextMetadata(){return live.modelBinding().contextMetadata},get reasoningEffort(){return live.modelBinding().reasoningEffort},get maxOutputTokens(){return live.modelBinding().maxOutputTokens},inheritedBindingForStep:()=>inheritedModelBinding(live.modelBinding()),summaryFactory,resolveModel:selection=>runtime.resolveModel({sessionSelection:selection}),roleSelectionFor:subagents.selectionFor,allowSubagentModelSelection:()=>true,autoCompactionEnabled:()=>autoCompactionEnabled,policyText:DESKTOP_GUARDIAN_POLICY,enabled:()=>approvalMode==='delegate',fallbackToHumanOnFailure:true,isolated:isolatedGuardianFor(id),breaker:{coordinator,sessionId:id},childSessions:{coordinator,parentSessionId:id}})
        return composeOwnedGatewayDefault(original,{
          task,indexJobs:ownedIndexJobs,selection:ownedSelection,bindings:ownedApprovalBindings,output:output.service,subagentStaleAfterMs:600000,
          bindHookContext(read){if(ownedHookContexts.has(id))throw Error('Original hook context already installed');original.retain(()=>{if(ownedHookContexts.get(id)===read)ownedHookContexts.delete(id)});ownedHookContexts.set(id,read)},
          leaves:{workspace:options.workspace,webCacheRoot:join(options.sessionDir,'web-cache'),webSearchMode:()=>webSearchMode,resolveCredential:ref=>nativeCredentials.resolve(ref),sessionQuery,videoAudioAnalyzer:input=>runtime.analyzeVideoAudio?.(input)??Promise.resolve({status:'unconfigured',reason:'Video audio analysis is unavailable in this provider runtime.'}),additionalTools:[...workspaceMemory.tools,...createCodeRetrievalTools(nativeContext.codeRetrieval, { exposure: 'direct' })]},
          extensions:{roles:task.roles,workspace:options.workspace,configDir:dirname(settingsPath),startSource:(()=>{const observed=original.execution.observe(),source=observed.hasConversationMessages?'resume':'startup';observed.assertCurrent();return source})(),report:messages=>plugins.report(id,messages),interaction,policy:()=>({workspace:options.workspace,sandbox:mode,approval:approvalMode,project:()=>projectContexts.get(id)?.(),executionAuthority:executionAuthorities.get(id),hookConfigs:[],grantPaths:[resolveHookTrustPath(dirname(settingsPath)),join(dirname(settingsPath),'hook-authoring-grants.json')],pluginAuthority:{}})},
          surface:{policyPrompt:parts.policy,shellPrompt:parts.shell,projectPrompt:parts.project,schemas:live.modelToolSchemas,goalChanged:()=>notifyWorkflow(id),async reconcileAuthority(){instructions.manager.diagnostics.invalidate();ownedChildHosts.get(id)?.invalidateDiagnostics();await ownedNative.reconcile(id)}},
        })
      },
    },
  }
  enrollFirstPartySelection(Object.freeze({options:serviceOptions,prepare:ownedSelection.prepare,refresh:ownedSelection.refresh,release:ownedSelection.release}))
  const service: SessionService = createSessionService(serviceOptions)
  defer(() => service.close())
  const codeSettings = createCodeModeSettings(settingsPath, service)
  const rawInput = createDesktopInput(coordinator, service, {
    managedPreparation: true,
    prepare: async (id, text) => expandPluginPrompt(await service.assemblyFor(id), text),
    onStatus: (sessionId, running, error, modelFailure, errorCode) => options.onWrite(makeNotification("session/status", {
      sessionId, status: running ? "queued" : error ? "error" : "completed",
      ...(error ? { error } : {}), ...(modelFailure ? { modelFailure } : {}), ...(errorCode ? { errorCode } : {}),
    })),
  })
  const admitInput = (id: string, raw: Parameters<typeof rawInput.admit>[1], checkProjectScope?: DesktopInputProjectCheck) => {
    const admit = () => fence.run(id, () => rawInput.admit(id, raw, checkProjectScope))
    if (!timing || !raw.clientToken) return admit()
    timing.mark("gateway-received", id, raw.clientToken)
    return admit().then(result => {
      timing.mark("gateway-admitted", id, raw.clientToken)
      return result
    }, error => {
      timing.mark("gateway-rejected", id, raw.clientToken)
      throw error
    })
  }
  const input = {
    ...rawInput,
    admit: admitInput,
    checkProjectScope: (id: string) => projects.state(id),
    resume: (id: string) => fence.run(id, () => rawInput.resume(id)),
    cancel: (id: string, inputId: string) => fence.run(id, () => rawInput.cancel(id, inputId)),
  }
  const interaction = createInteractionBridge(options.onWrite, {
    approvalRules,
    approvalMode: () => approvalMode,
    persistence: await openInteractionPersistence(options.sessionDir, options.workspace),
    recover: async ({ request, inputId, text, signal }) => {
      signal.throwIfAborted()
      const admission = await admitInput(request.sessionId, { inputId, text, delivery: "queue", start: false })
      if (signal.aborted) await input.cancel(request.sessionId, admission.inputId)
      signal.throwIfAborted()
    },
  })
  defer(() => interaction.close())
  const agentSettings = createAgentSettings(settingsPath, { sandboxMode: mode, windowsSandboxBackend, wslExecution, webSearchMode, autoCompaction: settings.get().compaction.auto, approvalMode }, {
    isolatedWorktree: options.isolatedWorktree,
    onWindowsSandboxBackendChanged(next) { windowsSandboxBackend = next },
    onWslExecutionChanged(next) { wslExecution = { ...next } },
    onWebSearchModeChanged(next) { webSearchMode = next },
    executionStatus: () => service.executionBackendStatus(),
    async onSandboxModeChanged(next) {
      if (mode !== next) { mode = next; sandboxRevision++ }
      const results = await Promise.allSettled([ownedNative.reconcileAll(), service.updateSandboxMode(next)])
      const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
      if (failures.length) throw new AggregateError(failures, 'Sandbox mode update incomplete')
    },
    onApprovalModeChanged(next) { approvalMode = next },
    onAutoCompactionChanged(next) { autoCompactionEnabled = next },
  })
  // Reloading a session retires its live interaction cards first: the tool call
  // they belong to no longer exists after the session is closed, so leaving a
  // card approving/remembering it would grant a rule for a vanished operation.
  const reloadSession = async (sessionId: string) => {
    interaction.cancelSession(sessionId)
    await drainSession(sessionId)
    // D-01: a reload is the natural point to CHECK the task projection against
    // durable child sessions. Read-only: reconcile remains an explicit request.
    const issues = await reportTaskProjectionIssues(service, sessionId)
    // S-07: a pending rewind intent means files may have been restored without
    // the marker; surface it through the same reload diagnostic notification.
    const pendingRewinds = await readPendingRewindIntents(coordinator.storageRoot, sessionId).catch(() => [])
    const kinds = [...issues.map(issue => issue.kind), ...pendingRewinds.map(() => "rewind-intent-pending" as const)].slice(0, 32)
    if (kinds.length > 0) {
      try {
        options.onWrite(makeNotification("desktop/tasks/projection", { sessionId, issues: kinds }))
      } catch { /* diagnostics must not break a reload */ }
    }
  }
  const stopPluginObserver = plugins.bindRefresh(() => service.refreshExtensions())
  defer(() => stopPluginObserver.close())
  const offInteraction = onOriginalHostAssembly(service,(assembly) => { interaction.attach(assembly);liveIndexJobOwners();if(assembly.sessionId)indexJobOwners.set(assembly.sessionId,new WeakRef(assembly)) })
  defer(offInteraction)
  const sessionSubagents = createDesktopSubagents(coordinator, service, {
    async readResult(access, ref, args) {
      const sameScope = async () => { if ((await nativeContext.sourceFor(access.sessionId)).sourceId !== (await nativeContext.sourceFor(access.ownerSessionId)).sourceId) throw new Error("Child result source is outside the current parent scope") }
      await sameScope()
      const page = await nativeContext.contextOutput.readResult({ sessionId: access.ownerSessionId }, { ref, ...args })
      await sameScope()
      return page
    },
    onChanged: sessionId => options.onWrite(makeNotification("desktop/session/subagents/changed", { sessionId })) })
  defer(() => sessionSubagents.close())
  const instructions = createInstructionViews(coordinator, service, async input => {
    const { meta } = await coordinator.profile(input.sessionId)
    if (!await isConversation(input.sessionId, meta)) throw new Error('Conversation unavailable')
    const parent = await projects.nativeScopeFor(input.sessionId)
    if (!input.childSessionId) return JSON.stringify(parent)
    const child = await projects.nativeScopeFor(input.childSessionId)
    if (child.projectId !== parent.projectId) throw new Error('Child is outside the parent project')
    return JSON.stringify([parent, child])
  }, event => options.onWrite(makeNotification('desktop/instructions/changed', event)))
  const review = createWorkspaceReview(options.workspace)
  const modelReview = createModelReview({
    sessionDir: options.sessionDir,
    capture: review.capture,
    resolveModel: selection => runtime.resolveModel(selection),
  })
  defer(() => modelReview.close())
  defer(() => review.close())
  const projectContentSearch = createProjectContentSearch(options.workspace)
  const managedWorkflowUis=new Map<string,{execution:import('../../session-persistence/src/execution-internal.ts').ManagedExecutionAttachment;ui:ReturnType<typeof createManagedWorkflowUi>}>()
  const workflowUiFor=(id:string)=>{const runtime=originalManagedRuntimeFor(service,id);if(!runtime)return undefined;const existing=managedWorkflowUis.get(id);if(existing?.execution===runtime.execution){runtime.assertCurrent();return existing.ui}if(existing)throw Error('Original managed workflow owner changed');const retain=(close:()=>Promise<void>)=>retainManagedExecutionCleanup(service,id,runtime.execution,close);const ui=createManagedWorkflowUi({id,...runtime,retain,coordinator,service,async jobEvents(documentJobIds){runtime.assertCurrent();const observation=runtime.execution.observe(),events=await observation.jobStatusEvents(documentJobIds);observation.assertCurrent();runtime.assertCurrent();return events},async lastStepSince(ordinal){runtime.assertCurrent();const observation=runtime.execution.observe(),end=await observation.lastStepEndSince(ordinal);observation.assertCurrent();runtime.assertCurrent();return end}});retain(async()=>{if(managedWorkflowUis.get(id)?.ui===ui)managedWorkflowUis.delete(id)});managedWorkflowUis.set(id,{execution:runtime.execution,ui});return ui}
  const rawWorkflow = createDesktopWorkflow(coordinator, service, { reviews: approvals.read, onChanged: notifyWorkflow,managed:workflowUiFor,async managedForMutation(id){const runtime=await prepareOriginalManagedRuntime(service,id);return runtime?workflowUiFor(id):undefined},
    onRunningChanged: (sessionId, running, error) => options.onWrite(makeNotification("session/status", { sessionId, status: running ? "queued" : error ? "error" : "completed", ...(error ? { error } : {}) })) })
  const workflow = { ...rawWorkflow, mutate: (id: string, command: unknown) => fence.run(id, () => rawWorkflow.mutate(id, command)) }
  management = createSessionManagement(coordinator, service, isConversation, { workspace: options.workspace, sessionDir: options.sessionDir, fence,
    ...(commitDashboardSummary ? { navigationCatalog: () => commitDashboardSummary.forListing(options.sessionDir, coordinator, () => false) } : {}),
    projectFor: projects.projectFor, onVisibilityWithdrawn: id => instructions.revokeSession(id), moveProject: projects.move, pendingInteractions: async id => interaction.pending(id),
    activeWork: async id => (await workflow.read(id)).goalRun?.running === true, drainSession })
  const schedules = createDesktopSchedules(coordinator, service)
  const rewind = createDesktopRewind(options.sessionDir, options.workspace, coordinator, service, fence)
  const workState = createDesktopWorkState(coordinator, service, { managed:{current:id=>originalManagedExecutionFor(service,id),retain:(id,execution,close)=>retainManagedExecutionCleanup(service,id,execution,close)},sessionFor: async (id) => {
    const state = await service.modelState(id)
    return state.status === "ready" ? (await service.assemblyFor(id)).session : await createDurableSessionLoader(coordinator)(id)
  } })
  const execution = createDesktopExecution(coordinator, service)
  const executionObservation = createExecutionHostObservation(coordinator, projects, service, execution)
  const conversationRead = createConversationResultReader(coordinator, service, isConversation, fence)
  const agentProcesses = createAgentProcesses(coordinator, service, { runRead: createAgentProcessReadRunner({ coordinator, service, isConversation, fence, resultReadScopeFor: projects.resultReadScopeFor, readResultPage: conversationRead }) })
  const coldProcessLists = new Map<string, Set<Promise<void>>>()
  function readProcessList(id: string) {
    const cold = !service.liveAssembly(id) && !service.pendingAssemblyMount(id) && !originalManagedExecutionFor(service, id)
    const read = agentProcesses.read(id)
    if (cold) {
      let lists = coldProcessLists.get(id)
      if (!lists) { lists = new Set(); coldProcessLists.set(id, lists) }
      const active = lists
      const done = () => {
        active.delete(settled)
        if (active.size === 0 && coldProcessLists.get(id) === active) coldProcessLists.delete(id)
      }
      const settled = read.then(done, done)
      active.add(settled)
    }
    return read
  }
  const resources = createDesktopResources(options.workspace, () => plugins.inputs(), { configDir: dirname(settingsPath),
    refresh: source => source === "global" && options.profile ? options.profile.refreshResources() : service.refreshExtensions() })
  const createDraft = createDraftSession(coordinator)
  const handlers: DesktopHandlers = {
    hasActiveWork: (): boolean => applyingMcp || base.hasActiveWork() || interaction.hasPending() || input.hasActiveWork()
      || workflow.hasActiveWork() || terminal.hasActiveWork() || nativeContext.hasActiveWork()
      || modelReview.hasActiveWork()
      || ownedIndexJobs.hasActiveWork() || (!options.profile && codexAccounts.hasActiveLogin()),
    hasActiveProfileWork: options.profile ? () => codexAccounts.hasActiveLogin() : undefined,
    workspace: options.workspace, autoTitle, modelRetry: createModelRetrySettings(settingsPath), modelWait: createModelWaitSettings(settingsPath), codeSettings, approvalRules, usageStats,
    assertSession: async id => { const { meta } = await coordinator.profile(id); if (!await isConversation(id, meta)) throw new Error("Conversation unavailable") },
    executionObservation,
    execution: { ...execution, stop: (id, cellId) => fence.run(id, () => execution.stop(id, cellId)) },
    agentProcesses: { ...agentProcesses, read: readProcessList, control: (id, command) => fence.run(id, () => agentProcesses.control(id, command)) },
    beforeSessionWarm: id => coldProcessLists.get(id)?.values().next().value?.then(() => !shutdownRequested),
    diagnostics: createDesktopDiagnostics(service, { shell: agentShell, sessionStore: commitLogStore ? 'commit-log' : 'jsonl', workspace: options.workspace }),
    taskProjection: async (id, options) => {
      if (!service.taskProjectionIntegrity) throw new Error("Task projection unavailable")
      return service.taskProjectionIntegrity(id, options)
    },
    draftSession: async (clientToken: string) => {
      const created = await createDraft(clientToken)
      // The empty durable draft is a real sidebar row. Without this notification
      // a failed/queued first send leaves it visible only after the next refresh.
      try { options.onWrite(makeNotification("desktop/session/navigation/changed", { sessionId: created.sessionId })) } catch { /* refresh is best effort */ }
      return created
    },
    sessionReload: reloadSession,
    contextPicker: createContextPicker(options.workspace, coordinator, review, { visible: isConversation, projectFor: projects.projectFor, query: sessionQuery }),
    workflow, agentShell, wslSettings, input, projects: { ...projects, bind: (id, projectId) => fence.run(id, () => projects.bind(id, projectId)) },
    resources,
    projectFiles: createProjectFiles(options.workspace, review),
    projectContentSearch,
    mcp,
    hooks: createHookSettings(dirname(settingsPath), async () => (await createEffectiveLocalInputs(options.workspace, dirname(settingsPath), await plugins.inputs())).hookConfigs, () => service.refreshExtensions(), { workspace: options.workspace }),
    subagents, sessionSubagents, instructions, instructionSettings: createInstructionSettings(settingsPath),
    agentSettings,
    contextSubsystems,
    terminal,
    schedules: { ...schedules, create: (id, command) => fence.run(id, () => schedules.create(id, command)), delete: (id, scheduleId) => fence.run(id, () => schedules.delete(id, scheduleId)) },
    workState: { ...workState, writeTodos: (id, command) => fence.run(id, () => workState.writeTodos(id, command)) },
    plugins: { ...(options.profile?.pluginRoutes(plugins) ?? plugins), commands: async () => (await resources.effectiveInputs()).commandDescriptors.map(({ name, description, argumentHints }) => ({ name, description, argumentHints })) },
    rewind,
    sessions: { ...management, batch: async command => { const result = await management.batch(command); if (command.action === "delete") for (const row of result.results) if (row.ok) approvalRules.removeSession(row.sessionId); return result },
      mutate: async (id, action, title) => { const result = await management.mutate(id, action, title); if (action === "delete") approvalRules.removeSession(id); return result } },
    provider: runtime,
    codingPlans,
    memory: workspaceMemory,
    compact: (sessionId, instructions, signal) => fence.exclusive(sessionId, async () => {
      signal.throwIfAborted()
      compactionSignals.set(sessionId, signal)
      try {
        const result = await service.compact(sessionId, instructions, signal)
        await coordinator.flush(sessionId)
        return result
      } finally { compactionSignals.delete(sessionId) }
    }, async () => {
      signal.throwIfAborted()
      const state = await readSessionQueueState(service, sessionId)
      if (state.running || state.queued > 0) throw new Error("session is busy")
    }),
    sessionQuery,
    sandboxState: (): SandboxState => ({ mode, source: "settings", wired: true }),
    interaction,
    review,
    modelReview,
  }
  const internalIds = new Set<string>()
  const forkController=createForkSessionController(coordinator,createGatewayForkHost({workspace:options.workspace,coordinator,projects,nativeContext,
    releaseReadyTarget: !commitLogStore,
    assertAvailable(){if(shutdownRequested)throw new Error('Desktop host is closing')}}))
  // Selected-results (v2) forks are host-supported on both stores. The commit
  // log captures the v3 seed from the store's own snapshot; the JSONL store uses
  // the dedicated public `public-results-v1` route through its selected-source
  // holder and the original cold qualification.
  /** The commit-log path keeps its historical private intent for an unbound
   *  source. The original broker only prepares project or unassigned bootstrap
   *  intents, so the JSONL path names an unbound source explicitly unassigned. */
  const selectedProjectOf = (absent: { kind: 'unmanaged' } | { kind: 'unassigned' }) => async (sourceSessionId: string) => {
    const value = await coordinator.getDocument('desktop-session-project-' + createHash('sha256').update(sourceSessionId).digest('hex')) as { projectId?: string } | undefined
    return typeof value?.projectId === 'string' ? { kind: 'project' as const, projectId: value.projectId } : absent
  }
  const selectedFork = commitLogStore ? createSelectedForkController({ coordinator,
    contextOutput: nativeContext.contextOutput,
    projectOf: selectedProjectOf({ kind: 'unmanaged' }),
    taskDocumentEmpty: () => taskDocumentStorageContract.empty(),
    assertAvailable() { if (shutdownRequested) throw new Error('Desktop host is closing') },
  }) : createJsonlSelectedForkController({ coordinator, runtime: nativeContext,
    projectOf: selectedProjectOf({ kind: 'unassigned' }),
    assertAvailable() { if (shutdownRequested) throw new Error('Desktop host is closing') },
  })
  const base = createSdkServer(service, {
    readResultPage: conversationRead,
    supportsResultDependencyMembership: true,
    coordinator,
    prepareForkSession:request=>forkController.prepare(request),
    executeForkSession:(command,control)=>forkController.execute(command,control),
    // The legacy (JSONL) coordinator retains the selected fork target's birth
    // document in its managed registry. A child's first turn must acquire its
    // own execution attachment, so release the committed ready target once the
    // fork outcome is durable (the selected counterpart of `releaseReadyTarget`
    // above). The commit-log store's child birth is an ordinary journal and
    // keeps no such document.
    executeSelectedForkSession: async (command, control) => {
      const outcome = await selectedFork.execute(command, control)
      if (!commitLogStore && (outcome.kind === 'ready' || outcome.kind === 'adopted')) {
        // Release only the fork's BIRTH document. Once a child turn has bound an
        // execution attachment, closing it by id would retire that live
        // execution document and the next turn would require reconciliation.
        try { await coordinator.closeManagedBirthDocument?.(command.operation.invocation.targetSessionId) }
        catch (cause) {
          throw new SelectedResultsForkOperationError(command.operation, 'cleanup', {
            cause,
            hostError: {
              version: 2, kind: 'session-fork-error', operation: command.operation, capture: 'captured',
              reason: 'cleanup-incomplete', lastOutcome: outcome,
            },
          })
        }
      }
      return outcome
    },
    prepareSelectedForkSession: request => selectedFork.prepare(request),
    modelState: async (sessionId) => {
      await coordinator.profile(sessionId)
      return service.modelState(sessionId)
    },
    setSessionModel: async (sessionId, selection) => {
      const durable = { provider: selection.provider, model: selection.model, ...(selection.reasoningEffort !== undefined ? { reasoningEffort: selection.reasoningEffort } : {}) }
      const transient = { ...durable, ...(selection.protocol !== undefined ? { protocol: selection.protocol as SettingsProviderProtocol } : {}) }
      const persist = () => coordinator.updateMeta(sessionId, { modelSelection: durable })
      await withSessionModelTransition(service, fence, sessionId, async (assertIdle) => {
        const { meta } = await coordinator.profile(sessionId)
        if (selection.protocol !== undefined && !(PROVIDER_PROTOCOLS as readonly string[]).includes(selection.protocol)) throw new Error("Invalid model protocol")
        const state = await modelBindingFor(sessionId, { ...meta, modelSelection: transient })
        if (state.status !== "ready") throw new Error(state.reason)
        await assertIdle()
        const saved = meta.modelSelection
        if (saved?.provider === durable.provider && saved.model === durable.model && saved.reasoningEffort === durable.reasoningEffort && saved.protocol === undefined) {
          // A wire override is live-only and does not change the saved header.
          service.rebindModel(sessionId, state.binding)
        } else if (commitLogStore) {
          await commitModelSwitch(service, sessionId, state.binding, persist)
        } else {
          await switchJsonlModel(service, sessionId, state.binding, {
            hasDocument: () => coordinator.hasManagedDocument?.(sessionId) ?? false,
            hasActiveWorkflow: () => workflow.hasActiveWork(sessionId),
            persist,
          })
        }
      })
    },
    createSession: async () => ({ sessionId: (await coordinator.create()).id }),
    listSessions: () => {
      const committed = commitDashboardSummary?.forListing(options.sessionDir, coordinator,
        id => !originalManagedExecutionFor(service, id) && !service.liveSession(id))
      return readListedSessions(committed ?? coordinator, ids => {
        const saved = savedDashboardSummary.forListing(options.sessionDir, ids)
        return async (id, header) => {
          let title = header.title
          const execution = originalManagedExecutionFor(service, id)
          if (execution) {
            const observation = execution.observe()
            const turnCount = observation.turnCount
            const projection = observation.metadata.title
            if (projection.kind === 'available' && isOwnedTitleSnapshot(projection.snapshot)) {
              const currentTitle = projection.snapshot.title
              if (currentTitle && (currentTitle.source === 'user' || title === undefined)) title = currentTitle.title
            }
            observation.assertCurrent()
            return { title, turnCount }
          }
          const live = service.liveSession(id)
          const load = () => loadCatalogSession(coordinator, id, header)
          return live ? describeSession(live, title) : committed
            ? committed.summary(id, async () => describeSavedSession(await load(), title))
            : saved(id, header, load)
        }
      })
    },
    onWrite: createGatewayWrite(options.onWrite, handlers, internalIds),
  })
  defer(() => base.close())
  const router = createDesktopRouter(base, options.onWrite, handlers, internalIds)
  let closing: Promise<void> | undefined
  let shutdownRequested = false
  let shutdownComplete = false
  const cleaned = new Set<string>()
  const trustWatcher = watchSettings([resolveHookTrustPath(dirname(settingsPath)), mcpPath], async (path) => {
    if (shutdownRequested) return
    await (path === mcpPath ? mcp.observeChange() : plugins.refresh()).catch(() => { /* Settings surfaces expose live refresh failures. */ })
  }, { service: instructionWatch })
  defer(() => { shutdownRequested = true; return trustWatcher.close() })
  let policySync: Promise<void> | undefined
  let policyChanged = false
  let retryPolicy = false
  let policyCovered = false
  let policyTimer: ReturnType<typeof setTimeout> | undefined
  const clearPolicyTimer = () => {
    if (policyTimer !== undefined) clearTimeout(policyTimer)
    policyTimer = undefined
  }
  const updatePolicyTimer = () => {
    if (shutdownRequested || policySync || (policyCovered && !retryPolicy)) {
      clearPolicyTimer()
      return
    }
    if (policyTimer !== undefined) return
    policyTimer = setTimeout(() => {
      policyTimer = undefined
      syncPolicy()
    }, 1000)
    policyTimer.unref?.()
  }
  const syncPolicy = () => {
    if (shutdownRequested) return
    policyChanged = true
    if (policySync) return
    clearPolicyTimer()
    const job = Promise.resolve().then(async () => {
      do {
        policyChanged = false
        // Read policy once under the provider lease. Apply role enablement
        // under that lease; apply context changes in its own serial lane after
        // the lease settles. A change during this batch triggers a trailing read.
        let contextSettings: SettingsContextSubsystems | undefined
        const agentPolicy = agentSettings.sync(saved => {
          contextSettings = saved.contextSubsystems
          subagents.syncEnabled(saved.plugins.subagentModel)
        })
        const observed = agentPolicy.then(() => contextSettings, () => contextSettings)
        const results = await Promise.allSettled([
          agentPolicy,
          contextSubsystems.syncPolicy(observed).then(() => nativeContext.syncAutoRefresh()),
        ])
        retryPolicy = results.some(result => result.status === "rejected")
        if (retryPolicy) console.warn("[desktop] agent settings refresh failed")
      } while (policyChanged && !shutdownRequested)
    })
    policySync = job
    const settled = () => {
      policySync = undefined
      if (policyChanged && !shutdownRequested) syncPolicy()
      else updatePolicyTimer()
    }
    void job.then(settled, () => { retryPolicy = true; settled() })
  }
  const policyWatcher = watchSettings(settingsPath, syncPolicy, { service: instructionWatch })
  defer(async () => { shutdownRequested = true; clearPolicyTimer(); await policyWatcher.close(); await policySync })
  syncPolicy()
  policyWatcher.subscribeState(state => {
    policyCovered = state.kind === "covered"
    updatePolicyTimer()
  })
  const offMcpRefresh = mcp.bindRefresh(async () => {
    applyingMcp = true
    try { await plugins.refresh() } finally { applyingMcp = false }
  })
  defer(offMcpRefresh)
  const offResourceChange = options.profile?.onResourceChange(() => plugins.refresh(), plugins)
  if (offResourceChange) defer(offResourceChange)
  return {
    hasActiveWork: () => shutdownRequested || router.hasActiveWork(),
    handleLine: (line) => shutdownRequested ? Promise.reject(new Error("Desktop host is closing")) : router.handleLine(line),
    close: () => {
      assertOutsideForkController(coordinator)
      executionObservation.fence()
      if (shutdownComplete) return Promise.resolve()
      if (closing) return closing
      const cleanupOperation = createRetainedCleanupOperation()
      shutdownRequested = true
      clearPolicyTimer()
      offMcpRefresh()
      offResourceChange?.()
      workspaceMemory.stop()
      let pluginFenceFailure: { cause: unknown } | undefined
      try { stopPluginObserver.dispose() } catch (cause) { pluginFenceFailure = { cause } }
      instructionEnvironment.dispose()
      const attempt = (async () => {
        const failures: Array<{ name: string; cause: unknown }> = []
        const once = async (name: string, dispose: () => void | Promise<void>) => {
          if (cleaned.has(name)) return
          try { await dispose(); cleaned.add(name) }
          catch (cause) { failures.push({ name, cause }) }
        }
        if (pluginFenceFailure) failures.push({ name: "plugin observer fence", cause: pluginFenceFailure.cause })
        await once("trust watcher fence", () => trustWatcher.dispose())
        await once("policy watcher fence", () => policyWatcher.dispose())
        await once("interaction", () => interaction.close())

        await once("terminal", () => terminal.close())
        await once("interaction subscription", () => offInteraction())
        await once("input", () => input.close())
        await once("project content search", () => projectContentSearch.close())
        await once("work state", () => workState.close())
        await once("router", () => router.close())
        await once("execution observation", () => executionObservation.close(cleanupOperation))
        await once('fork controller',()=>forkController.close())
        // Join every selected-fork holder before the native context that owns
        // its source claims is closed; a blocked close keeps its debt reported.
        await once('selected fork controller',()=>selectedFork.close?.()??Promise.resolve())
        if (!options.profile) await once("coding plans", () => codingPlans.close())
        await once("WSL settings", () => wslSettings.close())
        await once("session subagents", () => sessionSubagents.close())
        await once('instruction subscriptions', () => instructions.close())
        const forksJoined=cleaned.has('router')&&cleaned.has('fork controller')&&cleaned.has('execution observation')
        if(forksJoined)await once("projects", () => projects.close())
        await once("review", () => review.close())
        await once("model review", () => modelReview.close())
        if(forksJoined)await once("workflow", () => workflow.close())
        if(forksJoined)await once("session service", () => service.close())
        if(forksJoined&&cleaned.has('session service'))await once('usage observations',async()=>{await usageObservations?.close()})
        if(forksJoined)await once("native context", () => nativeContext.close())
        await once("approvals", () => approvals.flush())
        await once("plugin observer", () => stopPluginObserver.close())
        await once("plugins", () => plugins.close())
        // A refresh may await creating session assemblies. Fence early, but
        // join only after their owners can settle shutdown dependencies.
        await once("trust watcher", () => trustWatcher.close())
        if (!options.profile) await once("MCP settings", () => mcp.close())
        await once("policy watcher", () => policyWatcher.close())
        if (cleaned.has('session service')) await once('instructions', () => instructionEnvironment.close())
        if (cleaned.has('trust watcher') && cleaned.has('policy watcher') && cleaned.has('instructions') && cleaned.has('plugins') && cleaned.has('plugin observer')) await once('instruction watch', () => instructionWatch.close())
        await once("policy refresh", async () => { await policySync })
        await once("memory", () => memory.close())
        if (cleaned.has("session service")) await once("developer timing trace", () => timing?.close())
        if (indexedSessionQuery) await once("session search", () => indexedSessionQuery.close())
        if (forksJoined&&cleaned.has("session service")&&cleaned.has('native context')) await once("coordinator", () => closeCoordinatorWithRetainedCleanupOperation(coordinator, cleanupOperation))
        if (failures.length) throw new AggregateError(failures.map(item => item.cause),
          `Desktop host cleanup incomplete: ${failures.map(item => item.name).join(", ")}`)
        commitDashboardSummary?.clear()
        shutdownComplete = true
      })().finally(() => finishRetainedCleanupOperation(cleanupOperation))
      closing = attempt
      void attempt.finally(() => { if (closing === attempt) closing = undefined }).catch(() => {})
      return attempt
    },
  }
}
