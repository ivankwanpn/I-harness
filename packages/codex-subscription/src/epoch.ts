import { randomUUID } from "node:crypto"

/**
 * Stable per session/subject/workspace execution epoch. Called only with the
 * tuple already read under the management token lock. A new login creates a
 * new session ID, so its epoch changes.
 */
export function createLiveExecutionEpoch(): (profile: {
  sessionId: string
  subject: string
  workspaceId: string
}) => string {
  let current: { sessionId: string; subject: string; workspaceId: string; epoch: string } | undefined
  return (profile) => {
    if (
      !current ||
      current.sessionId !== profile.sessionId ||
      current.subject !== profile.subject ||
      current.workspaceId !== profile.workspaceId
    ) {
      current = {
        sessionId: profile.sessionId,
        subject: profile.subject,
        workspaceId: profile.workspaceId,
        epoch: randomUUID(),
      }
    }
    return current.epoch
  }
}
