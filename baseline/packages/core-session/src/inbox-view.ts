import type { SessionView } from './managed/types.ts'
import { readPendingInputs } from './input-lifecycle.ts'
import { managedViewSessionId } from './managed/view.ts'

/** Sole readonly pending fold. Observation never acquires mutation authority. */
export function readInbox(session: SessionView, fromSeq = session.header?.seedLength ?? 0, sessionId = managedViewSessionId(session) ?? session.header?.sessionId) {
  const pending = () => readPendingInputs(session, sessionId, fromSeq)
  return { pending, isPending: (inputId: string) => pending().some(input => input.inputId === inputId) }
}
