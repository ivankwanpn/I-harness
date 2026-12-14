import { newForkRequest } from '@ih-neo/session-fork'
import { readForkTicket, saveForkTicket } from '@ih-neo/session-fork/tickets'
import path from 'node:path'

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const failure = (code, message) => Object.assign(Error(message), { code })
/** The desktop main process holds the credential. Renderer state contains only a UI intent id. */
export function desktopForkClient({ home, scope, rpc, codec }) {
  if (!/^[a-f0-9]{64}$/.test(scope)) throw failure('INVALID_WORKSPACE', '無法核對工作區。')
  const directory = path.join(home, 'fork-tickets', scope),
    file = (id) => path.join(directory, id + '.ticket')
  return async function branch({ sessionId, intentId, before, through, sourceSelection }) {
    if (
      !uuid.test(intentId) ||
      typeof sessionId !== 'string' ||
      !sessionId ||
      (before !== undefined && through !== undefined) ||
      (before !== undefined && typeof before !== 'string') ||
      (through !== undefined && typeof through !== 'string')
    )
      throw failure('INVALID_FORK_OPERATION', '分支要求缺少有效的切點。')
    let ticket = await readForkTicket(file(intentId), codec)
    if (ticket) {
      if (
        ticket.operation.operationId !== intentId ||
        ticket.operation.sourceSessionId !== sessionId ||
        ticket.operation.sourceInputId !== (before ?? through) ||
        ticket.operation.boundary !== (before === undefined ? 'through' : 'before')
      )
        throw failure('FORK_TICKET_CONFLICT', '這次要求屬於另一個分支。')
      try {
        return await rpc('fork/open', { ticket, recover: true, sourceSelection })
      } catch (e) {
        if (e.code !== 'FACT_OWNER_PROOF_REQUIRED') throw e
      }
    }
    const parentId = sessionId.startsWith('fork-') ? sessionId.slice(5) : undefined
    const parent = parentId && uuid.test(parentId) ? await readForkTicket(file(parentId), codec) : undefined
    const sourceProof = parent?.operation.targetSessionId === sessionId ? parent.proof : undefined
    if (!ticket) {
      const pinned = await rpc('fork/point', { sessionId, before, through, sourceProof, sourceSelection })
      sourceSelection ??= pinned.sourceSelection
      const request = newForkRequest(sessionId, pinned.sourceAnchor, pinned.boundary, {
        operationId: intentId,
        sourceInputId: pinned.sourceInputId,
      })
      ticket = await saveForkTicket(file(intentId), request, codec)
    }
    if (ticket.operation.operationId !== intentId || ticket.operation.sourceInputId !== (before ?? through))
      throw failure('FORK_TICKET_CONFLICT', '私人收據與這次選取不符。')
    return rpc('fork/open', { ticket, sourceProof, sourceSelection })
  }
}
