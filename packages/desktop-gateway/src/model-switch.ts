import { readSessionQueueState, type SessionService } from "@i-harness/session-executor"
import type { SessionManagementFence } from "./session-management-fence.ts"

/** Own the model transition before resolving a new binding. The same fence
 * tracks input admission, so an already admitted write finishes first. */
export function withSessionModelTransition<T>(
  service: Pick<SessionService, "queueAsync" | "queueState">,
  fence: Pick<SessionManagementFence, "exclusive">,
  sessionId: string,
  change: (assertIdle: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const assertIdle = async () => {
    const queue = await readSessionQueueState(service, sessionId)
    if (queue.running || queue.queued > 0) throw new Error("Session is busy: finish queued inputs before changing the model")
  }
  return fence.exclusive(sessionId, async () => {
    await assertIdle()
    return change(assertIdle)
  }, assertIdle)
}

/** A JSONL model-selection rewrite changes the metadata revision held by a
 * resident writer and its Task captures. Retire that writer while idle, then
 * publish the selected wire only after the new header has been acknowledged.
 * The caller owns the transition fence. */
export async function switchJsonlModel(
  service: Pick<SessionService, "inspectActivity" | "closeSession" | "rebindModel">,
  sessionId: string,
  binding: Parameters<SessionService["rebindModel"]>[1],
  options: { hasDocument(): boolean; hasActiveWorkflow(): boolean; persist(): Promise<unknown> },
): Promise<void> {
  const activity = service.inspectActivity?.(sessionId)
  if (!activity || activity.active || options.hasActiveWorkflow()) throw new Error("Session is busy: finish active work before changing the saved model")
  if (activity.live || options.hasDocument()) await service.closeSession(sessionId)
  await options.persist()
  service.rebindModel(sessionId, binding)
}

/** Caller holds the session transition fence. Successful changes
 * preserve the live assembly. Failed persistence evicts the transient binding,
 * so the next access resolves the actual durable selection instead of reporting
 * a model that was never saved. */
export async function commitModelSwitch(
  service: Pick<SessionService, "rebindModel" | "closeSession">,
  sessionId: string,
  binding: Parameters<SessionService["rebindModel"]>[1],
  persist: () => Promise<unknown>,
): Promise<void> {
  service.rebindModel(sessionId, binding)
  try { await persist() }
  catch (error) { await service.closeSession(sessionId); throw error }
}
