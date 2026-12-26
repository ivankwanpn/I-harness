import {
  openFork,
  verifyFork,
  denied,
  readForkOperation,
  ownerChanged,
  newForkRequest,
} from '@ih-neo/session-fork'
import { readTextJournal, turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { promptVersion } from './prompts.mjs'
import { mkdir } from 'node:fs/promises'
import { captureForkHistory, readForkHistory } from './fork-history.mjs'
import { withResource, localFailure } from './resource.mjs'
import { isWorkspaceSession } from './workspace-access.mjs'

export function workspaceForks({
  storage,
  storageRoot,
  location,
  images,
  assertWorkspace,
  writers,
  scope,
  workspace,
  directoryId,
}) {
  const active = new Set()
  const pending = new Set()
  let closed = false
  const available = () => {
    if (closed) throw localFailure('FORK_HOST_CLOSED', '分支服務已關閉。')
  }
  const contention = (e) => e?.code === 'COMMIT_LOG_EXISTS' || e?.name === 'SessionLockConflictError'
  async function passive(id) {
    const loc = location(id)
    try {
      return await loc.read(true)
    } catch (e) {
      if (e instanceof storage.CommitLogNotFoundError) return
      throw e
    }
  }
  const port = {
    scope,
    contention,
    async observe(id) {
      available()
      const reader = await passive(id)
      return reader && withResource(reader, (r) => r.header())
    },
    async create(id, fields, directoryEdits) {
      available()
      await assertWorkspace()
      const root = await storageRoot(id, true)
      await mkdir(root, { recursive: true })
      const history = readForkHistory(fields)
      const parent = history.draft ?? history.turns.at(-1)
      const input = history.draft ?? parent?.messages[0]
      const firstLine = (parent?.origin ?? input?.origin)?.kind === 'goal' ? undefined : input?.content
      const branchTitle =
        '分支' + (firstLine ? ' · ' + firstLine.trim().split(/\r?\n/, 1)[0].slice(0, 90) : '')
      const log = await storage.createCommitLog(
        { root, sessionId: id, lease: { deadlineMs: 0 } },
        {
          header: {
            ...turnOriginJournalHeader(id),
            promptVersion,
            workspace,
            directoryId,
            workspaceLayout: 'physical-directory',
            branchTitle,
            ...fields,
            ...(directoryEdits && { workspaceEdits: true }),
          },
        },
      )
      writers.set(log, id)
      return log
    },
    async acquire(id, guard) {
      available()
      await assertWorkspace()
      const root = await storageRoot(id),
        loc = location(id)
      let writer
      try {
        writer = await storage.openCommitLog(
          {
            root,
            sessionId: id,
            lease: { deadlineMs: 0 },
            preflightWrite: (view) => {
              loc.check(view.header)
              guard(view.header)
            },
          },
          'write',
        )
      } catch (e) {
        if (e instanceof storage.CommitLogNotFoundError) throw denied()
        throw e
      }
      try {
        loc.check(writer.header())
        guard(writer.header())
        writers.set(writer, id)
        return writer
      } catch (e) {
        return withResource(writer, () => {
          throw e
        })
      }
    },
    owns: (writer) => writer.open && writers.get(writer) === writer.sessionId,
  }
  async function source(id, sourceProof, work) {
    available()
    const log = await passive(id)
    if (!log) throw denied()
    return withResource(log, (reader) => {
      const header = reader.header()
      if (header.fork) verifyFork(scope, header.fork.operation, sourceProof, header)
      else if (header.historyFork !== 'independent-v1' || header.origin === 'fork') throw denied()
      return work(reader)
    })
  }
  /** @param {string} sourceSessionId @param {{before?:string,through?:string,sourceProof?:string}} [selection] */
  async function point(sourceSessionId, selection = {}) {
    const { before, through, sourceProof } = selection
    if (before !== undefined && through !== undefined)
      throw localFailure('INVALID_FORK_BOUNDARY', '請選擇一個分支切點。')
    return source(sourceSessionId, sourceProof, (log) => {
      const records = readTextJournal(log),
        raw = log.records()
      const bound = before !== undefined ? 'before' : 'through',
        input = before ?? through
      const fact =
        bound === 'before'
          ? records.find((r) => r.fact.type === 'input/admitted' && r.fact.inputId === input)
          : records.findLast(
              (r) => r.fact.type === 'turn/end' && (input === undefined || r.fact.inputId === input),
            )
      if (!fact && (input !== undefined || records.length))
        throw localFailure('FORK_BOUNDARY_UNAVAILABLE', '找不到這個可分支的輸入或已完成回合。')
      const revision = fact?.revision ?? 0
      return {
        sourceSessionId,
        sourceAnchor: revision + '.' + raw[revision].digest,
        boundary: bound,
        sourceInputId: input,
      }
    })
  }
  async function acquire(ticket, { recover = false, sourceProof } = {}) {
    available()
    const op = readForkOperation(ticket?.operation)
    // Bind this one fork to the source we actually captured, not to a flag
    // from the caller. An existing birth keeps its original capabilities.
    // A new chat never inherits the source's grants, actors or Git proposal.
    let directoryEdits = false
    const handle = await openFork(
      { ...port, create: (id, fields) => port.create(id, fields, directoryEdits) },
      op,
      ticket?.proof,
      recover
        ? undefined
        : () =>
            source(op.sourceSessionId, sourceProof, async (r) => {
              const history = await captureForkHistory(r, op, images(op.sourceSessionId).load)
              directoryEdits = isWorkspaceSession(r.header()) &&
                !(await location(op.sourceSessionId).priorReadOnly(r).restricted())
              return history
            }),
    )
    let released = false
    const lease = {
      get writer() {
        return handle.writer
      },
      ready() {
        if (released || closed || !active.has(lease)) throw ownerChanged()
        return handle.ready()
      },
      // Explicitly hand this original native writer to an execution in the same host.
      take() {
        lease.ready()
        released = true
        active.delete(lease)
        return handle.writer
      },
      async close() {
        if (released) return
        await handle.close()
        released = true
        active.delete(lease)
      },
    }
    active.add(lease)
    try {
      await assertWorkspace()
      lease.ready()
      return lease
    } catch (e) {
      return withResource(lease, () => {
        throw e
      })
    }
  }
  async function close() {
    closed = true
    await Promise.allSettled([...pending])
    const result = await Promise.allSettled([...active].map((h) => h.close()))
    const errors = result.filter((r) => r.status === 'rejected').map((r) => r.reason)
    if (errors.length) throw new AggregateError(errors, 'Could not release fork writers')
  }
  /** @param {import('@ih-neo/session-fork/tickets').ForkTicket} ticket @param {{recover?:boolean,sourceProof?:string}} [options] */
  function open(ticket, options) {
    available()
    const job = acquire(ticket, options)
    pending.add(job)
    const retire = () => pending.delete(job)
    void job.then(retire, retire)
    return job
  }
  /** @param {string} sourceId @param {{before?:string,through?:string,sourceProof?:string}} [options] */
  async function request(sourceId, options) {
    const p = await point(sourceId, options)
    return newForkRequest(p.sourceSessionId, p.sourceAnchor, p.boundary, { sourceInputId: p.sourceInputId })
  }
  return { point, request, open, close }
}
