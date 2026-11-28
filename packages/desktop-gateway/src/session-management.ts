import { readCatalogRows, type DisplayCatalogSource } from "./catalog-rows.ts"
import { loadCatalogSession, sameCatalogHeader } from "./session-dashboard-summary.ts"
import { isConversationMetadata } from "./session-visibility.ts"
import { ForkAdmissionError, type SessionCoordinator, type SessionMeta } from "@i-harness/session-persistence"
import type { SessionService } from "@i-harness/session-executor"
import { navigationDocumentKey, parseSessionNavigation, type SessionNavigation } from './session-navigation.ts'
export type { SessionNavigation } from './session-navigation.ts'
import { readInbox, committedFactSeqs, deriveSessionTitle } from "@i-harness/core-session"
import { recoverColdSessionRewind, sessionArtifactManifest } from "./session-artifacts.ts"
import { createSessionManagementFence, type SessionManagementFence } from "./session-management-fence.ts"
import { originalManagedExecutionFor } from '../../session-executor/src/host-managed-execution.ts'
import { acquireManagedExecution } from '../../session-persistence/src/execution-internal.ts'

export type SessionManagementAction = "rename" | "archive" | "restore" | "pin" | "unpin" | "read" | "unread" | "delete"
export interface SessionBatchCommand { action: "archive" | "restore" | "delete" | "move"; sessionIds: string[]; projectId?: string; expectedOwners?: Record<string, string | null> }
export interface SessionBatchResult { results: ({ sessionId: string; ok: true; projectId?: string; executionWorkspace?: string } | { sessionId: string; ok: false; error: string })[] }

export interface SessionManagementOptions {
  navigationCatalog?(): DisplayCatalogSource
  /** Original metadata owner calls this after committed visibility withdrawal. */
  onVisibilityWithdrawn?(sessionId: string): void
  projectFor?(sessionId: string): Promise<string | undefined>
  workspace?: string
  sessionDir?: string
  fence?: SessionManagementFence
  pendingInteractions?(sessionId: string): Promise<readonly unknown[]>
  /** Host-owned work that can be between turns, such as the automatic Goal loop. */
  activeWork?(sessionId: string): Promise<boolean>
  /** Stop idle runtime/title/approval producers and await their persistence. */
  drainSession?(sessionId: string): Promise<void>
  moveProject?(sessionId: string, expectedOwner: string | undefined, projectId: string | undefined): Promise<{ sessionId: string; projectId?: string; executionWorkspace: string }>
}
const actions = new Set<SessionManagementAction>(["rename", "archive", "restore", "pin", "unpin", "read", "unread", "delete"])
const navigationActions = new Set<SessionManagementAction>(["pin", "unpin", "read", "unread"])
interface ManagedAgentState { formatVersion?: unknown; agentTable?: { path?: string; sessionId?: string; status?: string; mailbox?: unknown[]; lastInboxSeq?: number }[]; jobs?: { status?: string }[] }

export function createSessionManagement(coordinator: SessionCoordinator, service: SessionService, visible: (id: string, meta: SessionMeta) => Promise<boolean> = async (_id, meta) => isConversationMetadata(meta), options: SessionManagementOptions = {}) {
  const writes = new Map<string, Promise<unknown>>()
  const fence = options.fence ?? createSessionManagementFence()
  const documentKey = navigationDocumentKey
  async function navigationFor(id: string): Promise<SessionNavigation> {
    return parseSessionNavigation(await coordinator.getDocument(documentKey(id)))
  }
  function serial<T>(id: string, action: () => Promise<T>): Promise<T> {
    const job = (writes.get(id) ?? Promise.resolve()).catch(() => undefined).then(action)
    writes.set(id, job)
    void job.finally(() => { if (writes.get(id) === job) writes.delete(id) }).catch(() => undefined)
    return job
  }
  async function assertIdle(id: string, inspectArtifacts = true, allowPending = false): Promise<void> {
    if (await options.activeWork?.(id)) throw new Error("Session has active workflow work")
    const queue = service.queueState(id)
    if (queue.running || (!allowPending && queue.queued) || service.tasks(id).some(task => (allowPending ? task.status === "running" : ["queued", "running"].includes(task.status)))) throw new Error("Session is busy")
    const assembly = service.liveAssembly?.(id)
    if (assembly) {
      if (!assembly.liveResources) throw new Error("Live resource inspection is unavailable")
      const resources = assembly.liveResources()
      if (resources.backgroundJobs?.length) throw new Error("Session has active background producers")
      if (resources.codeCells.some(cell => cell.status === "running") || resources.terminals.some(terminal => terminal.status === "running")) throw new Error("Session has active Code Mode cells or processes")
    }
    if (!coordinator.snapshot) throw new Error("Durable session inspection is unavailable")
    await coordinator.flush(id)
    const snapshot = (await coordinator.snapshot(id)).session
    if (!allowPending && readInbox(snapshot).pending().length) throw new Error("Session has pending durable inputs")
    let inTurn = false
    for (const event of snapshot.events) { if (event.type === "turn/start") inTurn = true; if (event.type === "turn/end") inTurn = false }
    if (inTurn && !allowPending) throw new Error("Session has an unfinished durable turn")
    // A live assembly's registries ARE the current durable projection; its
    // snapshot document is write-behind and may still be an older in-flight
    // write (a just-killed job can be persisted as "running" for a moment).
    // Decide on the authoritative live state when this session has one, and
    // read the document only for a cold session whose registries are gone.
    const liveState = assembly?.subagentState?.()
    const state = (liveState ?? await coordinator.getDocument(id)) as ManagedAgentState | undefined
    const idleChildren = new Set<string>()
    async function inspectAgents(state: ManagedAgentState | undefined) {
      if (state === undefined) return
      if (!state || (state.formatVersion !== 1 && state.formatVersion !== 2) || !Array.isArray(state.agentTable) || !Array.isArray(state.jobs)) throw new Error("Session durable agent state is invalid")
      if (state.agentTable.some(row => !row || !["running", "waiting", "completed", "killed", "error"].includes(row.status ?? "") || !Array.isArray(row.mailbox)) || state.jobs.some(row => !row || !["running", "completed", "killed", "error"].includes(row.status ?? ""))) throw new Error("Session durable agent rows are invalid")
      if (state.agentTable.some(row => row.status === "running") || (!allowPending && state.agentTable.some(row => (row.mailbox?.length ?? 0) > 0)) || state.jobs.some(row => row.status === "running")) throw new Error("Session has active or pending durable agents/inbox")
      for (const row of state.agentTable) {
        if (row.status !== "waiting") continue
        // Waiting is also the reusable state of a settled child. Its durable
        // inbox, not the status label alone, determines whether work remains.
        if (!row.sessionId || row.sessionId === id || (!allowPending && row.lastInboxSeq !== undefined && (!Number.isInteger(row.lastInboxSeq) || row.lastInboxSeq < 0))) throw new Error("Session has active or pending durable agents/inbox")
        await coordinator.flush(row.sessionId)
        const child = service.liveSession?.(row.sessionId) ?? (await coordinator.snapshot!(row.sessionId)).session
        let ended = false
        const cells = new Set<string>()
        for (const event of child.events) {
          if (event.type === "turn/start") ended = false
          if (event.type === "turn/end") ended = true
          if (!allowPending && event.type === "subagent/inbox" && (event.seq ?? 0) > (row.lastInboxSeq ?? -1)) throw new Error("Session has active or pending durable agents/inbox")
          if (event.type === "code/cell") { if (event.state === "started") cells.add(event.cellId); else cells.delete(event.cellId) }
        }
        if ((!ended && !allowPending) || cells.size || (!allowPending && readInbox(child).pending().length) || service.queueState(row.sessionId).running || (!allowPending && service.queueState(row.sessionId).queued)) throw new Error("Session has active or pending durable agents/inbox")
        const resources = service.liveAssembly?.(row.sessionId)?.liveResources?.()
        const ownerResources = assembly?.liveResources?.(row.sessionId)
        if ([resources, ownerResources].some(resources => resources?.backgroundJobs?.length)) throw new Error("Session has active background producers")
        if ([resources, ownerResources].some(resources => resources?.codeCells.some(cell => cell.status === "running") || resources?.terminals.some(terminal => terminal.status === "running"))) throw new Error("Session has active Code Mode cells or processes")
        if (row.path) idleChildren.add(row.path)
      }
    }
    await inspectAgents(state)
    // The copied live registry also catches a child that started before its
    // next persisted snapshot, even when its task has an older terminal result.
    if (assembly?.subagentState) await inspectAgents(assembly.subagentState())
    if (!allowPending && service.tasks(id).some(task => task.status === "waiting" && (task.group !== "subagent" || !idleChildren.has(task.id)))) throw new Error("Session is busy")
    const tasks = await coordinator.getDocument(`task-${id}`) as { formatVersion?: unknown; tasks?: { status?: string }[]; notifications?: { status?: string }[] } | undefined
    if (tasks !== undefined) {
      if (!tasks || (tasks.formatVersion !== 1 && tasks.formatVersion !== 2) || !Array.isArray(tasks.tasks) || !Array.isArray(tasks.notifications)) throw new Error("Session durable task state is invalid")
      if (tasks.tasks.some(row => !row || !["accepted", "running", "completed", "error", "cancelled", "recovery-required"].includes(row.status ?? "")) || tasks.notifications.some(row => !row || !["pending", "delivered", "woken", "error", "suppressed"].includes(row.status ?? ""))) throw new Error("Session durable task rows are invalid")
      if (!allowPending && (tasks.tasks.some(row => ["accepted", "running", "recovery-required"].includes(row.status ?? "")) || tasks.notifications.some(row => ["pending", "delivered", "error"].includes(row.status ?? "")))) throw new Error("Session has pending durable tasks/outbox")
    }
    if (!allowPending && (await options.pendingInteractions?.(id))?.length) throw new Error("Session has pending interactions")
    // turn/end reaches the event log before its rewind journal I/O completes.
    // Join only that live finalizer; cold unresolved recordings remain guarded.
    await assembly?.rewind?.drain?.()
    if (inspectArtifacts && options.sessionDir && options.workspace) await sessionArtifactManifest(options.sessionDir, options.workspace, id)
    // A previously admitted short writer can schedule a turn while the durable
    // inspection awaits. Refuse that new live work before entering the drain.
    const latestQueue = service.queueState(id)
    if (latestQueue.running || (!allowPending && latestQueue.queued)) throw new Error("Session is busy")
  }
  async function navigationSnapshot(onlyId?: string) {
    const catalog = options.navigationCatalog?.() ?? coordinator
    const { rows, partial } = await readCatalogRows(catalog, () => async id => {
      await writes.get(id)
      const profile = await catalog.profile(id)
      if (!await visible(id, profile.meta)) return undefined
      const projectId = await options.projectFor?.(id)
      return [id, { ...await navigationFor(id), ...(projectId ? { projectId } : {}), ...(onlyId === undefined ? {} : { archived: profile.meta.archived === true }) }] as const
    }, false, onlyId)
    return { entries: Object.fromEntries(rows), partial }
  }
  async function archivedSnapshot() {
    const { rows, partial } = await readCatalogRows(coordinator, (_ids, markPartial) => async id => {
      const profile = await coordinator.profile(id)
      if (!profile.meta.archived || !await visible(id, profile.meta)) return undefined
      const projectId = await options.projectFor?.(id)
      let title = profile.meta.title
      try {
        const session = await loadCatalogSession(coordinator, id, profile.meta)
        if (!session) { markPartial(); return undefined }
        const committed = deriveSessionTitle(session)
        if (committed?.source === 'user' || title === undefined) title = committed?.title
      } catch { markPartial() }
      const observedProject = await options.projectFor?.(id)
      const observed = await coordinator.profile(id)
      // The project binding is a separate document. Check both sides of the
      // snapshot and verify the archive's revision after its owner lookup.
      if (observed.meta.sessionId !== id || observed.updatedAt !== profile.updatedAt ||
          !sameCatalogHeader(profile.meta, observed.meta) || observedProject !== projectId || !await visible(id, observed.meta)) {
        markPartial()
        return undefined
      }
      return { id, title, updatedAt: profile.updatedAt, ...(projectId ? { projectId } : {}) }
    })
    return { sessions: rows, ...(partial ? { listingPartial: true } : {}) }
  }
  const manager = {
    fence,
    assertIdle: (id: string) => assertIdle(id),
    withForkSource<T>(id: string, use: () => Promise<T>): Promise<T> {
      const idle = async () => {
        try { await assertIdle(id) }
        catch (cause) {
          if (cause instanceof Error && /^(Session is busy|Session has (?:active|pending|an unfinished))/.test(cause.message)) throw new ForkAdmissionError('busy', { cause })
          throw cause
        }
      }
      return serial(id, () => fence.exclusive(id, async () => {
        const { meta } = await coordinator.profile(id)
        if (meta.archived || !await visible(id, meta)) throw new ForkAdmissionError('source-unavailable')
        await idle(); await coordinator.flush(id)
        return use()
      }, idle))
    },
    navigationSnapshot,
    async navigation(onlyId?: string): Promise<Record<string, SessionNavigation>> {
      return (await navigationSnapshot(onlyId)).entries
    },
    archivedSnapshot,
    async archived() {
      const result = await archivedSnapshot()
      // Legacy callers use absence to decide whether a session can be opened.
      if (result.listingPartial) throw Error("Incomplete archived session list")
      return result.sessions
    },
    mutate(sessionId: string, action: SessionManagementAction, title?: string) {
      return serial(sessionId, async () => {
        if (!actions.has(action)) throw new Error("Invalid session action")
        if (action === "rename" && (typeof title !== "string" || !title.trim() || title.length > 256)) throw new Error("Invalid session title")
        if (action === "delete") {
          const receipt = await coordinator.deletionReceipt?.(sessionId)
          if (receipt) {
            const meta = { formatVersion: 1, sessionId, createdAt: "", ...receipt.visibility }
            if (meta.origin === "subagent" || meta.origin === "approval-review" || (meta.origin === "team" && meta.parentSession) || !await visible(sessionId, meta)) throw new Error("Session is unavailable")
            if (!coordinator.deleteOwnedSession || !options.sessionDir || !options.workspace || !options.pendingInteractions || !options.drainSession) throw new Error("Permanent deletion is unavailable for this backend/runtime")
            // The store's durable closure already forbids new writers. Resume
            // only its exact manifest, under the coordinator's write lease.
            await fence.retire(sessionId)
            const queue = service.queueState(sessionId)
            if (queue.running || queue.queued || service.tasks(sessionId).some(task => ["queued", "running", "waiting"].includes(task.status)) || (await options.pendingInteractions(sessionId)).length) throw new Error("Session is busy")
            const assembly = service.liveAssembly?.(sessionId)
            if (assembly) {
              if (!assembly.liveResources) throw new Error("Live resource inspection is unavailable")
              const resources = assembly.liveResources()
              if (resources.backgroundJobs?.length) throw new Error("Session has active background producers")
              if (resources.codeCells.some(cell => cell.status === "running") || resources.terminals.some(terminal => terminal.status === "running")) throw new Error("Session has active Code Mode cells or processes")
            }
            for (const id of await coordinator.list()) if ((await coordinator.profile(id)).meta.parentSession === sessionId) throw new Error("Session has descendants; coordinated deletion is unavailable")
            await options.drainSession(sessionId)
            await coordinator.deleteOwnedSession(sessionId, receipt.manifest)
            return { sessionId }
          }
        }
        const profile = await coordinator.profile(sessionId)
        if (profile.meta.origin === "subagent" || profile.meta.origin === "approval-review" || (profile.meta.origin === "team" && profile.meta.parentSession) || !await visible(sessionId, profile.meta)) throw new Error("Session is unavailable")
        const allowPending = profile.meta.archived
        if (navigationActions.has(action)) {
          return fence.run(sessionId, async () => {
          const navigation = await navigationFor(sessionId)
          const updated = { ...navigation, ...(action === "pin" || action === "unpin" ? { pinned: action === "pin" } : { unread: action === "unread" }) }
          await coordinator.putDocument(documentKey(sessionId), { version: 1, ...updated })
          return { sessionId }
          })
        }
        if (action === 'rename') {
          return fence.run(sessionId, async () => {
            const execution = originalManagedExecutionFor(service, sessionId) ?? await acquireManagedExecution(coordinator, sessionId)
            const document = execution.owner
            const action = document.beginAction()
            try {
              committedFactSeqs(await action.facts.metadata.admit({ type: 'session/title', title: title!.trim(), source: 'user', messageSeqs: [] }))
              await coordinator.putDocument(`session-title/${sessionId}`, { formatVersion: 1, title: title!.trim(), source: 'user' })
            } finally { action.finish() }
            return { sessionId }
          })
        }
        if (action === "archive") {
          // Archiving is reversible: pending inputs, interactions and tasks stay
          // in the saved conversation. Only running work blocks it.
          return fence.run(sessionId, async () => {
            await assertIdle(sessionId, false, true)
            // The metadata write adopts a live writer. Release exactly that
            // adoption: without a prior live owner it must not outlive the
            // archive, while a genuinely live session keeps its owner.
            const alreadyLive = coordinator.hasLiveOwnership?.(sessionId) ?? coordinator.ownerOf(sessionId)
            try { await coordinator.updateMeta(sessionId, { archived: true }) }
            finally { if (!alreadyLive) await coordinator.releaseOwnership(sessionId) }
            options.onVisibilityWithdrawn?.(sessionId)
            return { sessionId }
          })
        }
        const recoverInterrupted = action === "delete"
        return fence.exclusive(sessionId, async cleanupOperation => {
          // Recovery writes filesystem artifacts, so hold the durable lease in
          // addition to the local fence. Read-only snapshots hold no lease.
          const borrowed = recoverInterrupted && !(coordinator.hasLiveOwnership?.(sessionId) ?? coordinator.ownerOf(sessionId))
          if (recoverInterrupted) await coordinator.adoptOwnership(sessionId)
          try {
            if (recoverInterrupted) {
              // Preflight only inspected work: an already admitted writer may
              // have changed durable state while the fence drained it. Prove
              // idle again and never recover a process-local recorder.
              await assertIdle(sessionId, false, allowPending)
              if (!service.liveAssembly?.(sessionId) && options.sessionDir && options.workspace) {
                await recoverColdSessionRewind(options.sessionDir, options.workspace, sessionId)
              }
            }
            await assertIdle(sessionId, true, allowPending)
            if (action === "delete") {
              if (!coordinator.deleteOwnedSession || !options.sessionDir || !options.workspace || !options.pendingInteractions || !options.drainSession) throw new Error("Permanent deletion is unavailable for this backend/runtime")
              for (const id of await coordinator.list()) if ((await coordinator.profile(id)).meta.parentSession === sessionId) throw new Error("Session has descendants; coordinated deletion is unavailable")
              await options.drainSession(sessionId)
              await assertIdle(sessionId, true, allowPending)
              const manifest = await sessionArtifactManifest(options.sessionDir, options.workspace, sessionId)
              // Keep admission closed even if cleanup partially fails after durable closure.
              await fence.retire(sessionId, cleanupOperation)
              await coordinator.deleteOwnedSession(sessionId, manifest)
              return { sessionId }
            }
            await coordinator.updateMeta(sessionId, { archived: false })
            return { sessionId }
          } finally { if (borrowed) await coordinator.releaseOwnership(sessionId) }
        }, () => assertIdle(sessionId, !recoverInterrupted, allowPending))
      })
    },
    async batch(command: SessionBatchCommand): Promise<SessionBatchResult> {
      if (!command || !["archive", "restore", "delete", "move"].includes(command.action) || !Array.isArray(command.sessionIds) || command.sessionIds.length < 1 || command.sessionIds.length > 100 || command.sessionIds.some(id => typeof id !== "string" || !id || id.length > 256) || new Set(command.sessionIds).size !== command.sessionIds.length) throw new Error("Invalid explicit session batch")
      const results: SessionBatchResult["results"] = []
      for (const sessionId of command.sessionIds) {
        try {
          if (command.action === "move") {
            if (!options.moveProject || !command.expectedOwners || !Object.hasOwn(command.expectedOwners, sessionId)) throw new Error("Project move requires the expected current owner")
            const profile = await coordinator.profile(sessionId)
            if (profile.meta.origin === "subagent" || profile.meta.origin === "approval-review" || (profile.meta.origin === "team" && profile.meta.parentSession) || !await visible(sessionId, profile.meta)) throw new Error("Session is unavailable")
            const moved = await serial(sessionId, () => options.moveProject!(sessionId, command.expectedOwners![sessionId] ?? undefined, command.projectId))
            results.push({ ...moved, ok: true })
          } else { await manager.mutate(sessionId, command.action); results.push({ sessionId, ok: true }) }
        } catch (error) { results.push({ sessionId, ok: false, error: error instanceof Error ? error.message : String(error) }) }
      }
      return { results }
    },
  }
  return manager
}
