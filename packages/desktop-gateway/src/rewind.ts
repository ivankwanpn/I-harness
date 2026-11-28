import {originalManagedRewindFor} from '../../session-executor/src/host-managed-rewind.ts'
import { createHash } from "node:crypto"
import { createRewindIntentLog, readSessionQueueState, withRewindFacts } from '@i-harness/session-executor'
import type { SessionCoordinator } from "@i-harness/session-persistence"
import type { SessionService } from "@i-harness/session-executor"
import { RewindStore, RewindService, createGitProbeForStore, type RewindMode } from "@i-harness/rewind"
import type { SessionManagementFence } from "./session-management-fence.ts"

export function createDesktopRewind(root: string, workspace: string, coordinator: SessionCoordinator, service: SessionService, fence: SessionManagementFence) {
  const engine = async (sessionId: string) => {
    await coordinator.profile(sessionId)
    const managed=originalManagedRewindFor(service,sessionId)
    if(managed?.kind==='unavailable')throw Error('Original managed Rewind unavailable')
    if(managed?.kind==='ready')await managed.drain()
    const store = managed?.kind==='ready'?managed.store:new RewindStore({ root, sessionId, workspace })
    return {rewind:new RewindService({ store, workspace, gitProbe: createGitProbeForStore(store, workspace) }),managed}
  }
  const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
  function assertLiveIdle(sessionId: string) {
    const queue = service.queueState(sessionId)
    if (queue.running || queue.queued || service.tasks(sessionId).some(task => ["queued", "running", "waiting"].includes(task.status))) {
      throw new Error("Session is busy")
    }
  }
  async function assertIdle(sessionId: string) {
    assertLiveIdle(sessionId)
    const queue = await readSessionQueueState(service, sessionId)
    if (queue.running || queue.queued) throw new Error("Session is busy")
    assertLiveIdle(sessionId)
  }
  return {
    async points(sessionId: string) { const {rewind,managed}=await engine(sessionId);const value=await rewind.points();if(managed?.kind==='ready')managed.assertCurrent();return value },
    async plan(sessionId: string, target: number, mode: RewindMode) {
      const {rewind,managed}=await engine(sessionId);const plan = await rewind.plan(target, mode)
      if(managed?.kind==='ready')managed.assertCurrent()
      return { ...plan, fingerprint: fingerprint(plan) }
    },
    execute(sessionId: string, target: number, mode: RewindMode, expected: string) {
      // Rewind changes both the conversation and its files. Use the same
      // admission fence as other structural operations so an input admitted
      // during preflight is accounted for before restoration begins.
      return fence.exclusive(sessionId, async () => {
        const {rewind,managed} = await engine(sessionId)
        const intent = createRewindIntentLog(coordinator.storageRoot, sessionId, target, mode)
        if (managed?.kind === 'ready') {
          const plan = await rewind.plan(target, mode)
          if (fingerprint(plan) !== expected) throw new Error("Rewind preview changed; preview again before confirming")
          await assertIdle(sessionId)
          return managed.execute(appendEvent => rewind.execute(target, mode, { appendEvent }), intent)
        }
        if (managed?.kind === 'writer-only') await service.closeSession(sessionId)
        await coordinator.flush(sessionId)
        // Obtain ownership even for a cold session, before any file restoration.
        const live = await service.writableSessionFor?.(sessionId) ?? service.liveSession(sessionId)
        const document = await coordinator.openManagedDocument(sessionId)
        if (live && live !== document.view) throw Object.assign(new Error('Rewind requires the owned document view'), { code: 'FACT_OWNER_UNSUPPORTED' })
        const plan = await rewind.plan(target, mode)
        if (fingerprint(plan) !== expected) throw new Error("Rewind preview changed; preview again before confirming")
        // Re-observe queue state under the acquired writer's lease. A cold
        // preflight alone could precede a different owner's last admission.
        await assertIdle(sessionId)
        return withRewindFacts(document, appendEvent => rewind.execute(target, mode, { appendEvent }), intent)
      }, () => assertIdle(sessionId))
    },
  }
}
