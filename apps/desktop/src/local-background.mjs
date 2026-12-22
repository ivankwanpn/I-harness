import { randomBytes } from 'node:crypto'

/** Ids returned to the model for promoted local commands. */
export const LOCAL_COMMAND_ID = /^[0-9a-f]{32}$/
const previewChars = 200
const tailChars = 1_200
const defaultPage = 8_192
const maxPage = 16_384

const tail = (text, limit) => (text.length <= limit ? text : '…' + text.slice(text.length - limit + 1))

function payloadOf(result) {
  try {
    const value = JSON.parse(result?.content ?? '')
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {
    // Malformed output is not evidence that the command failed or stopped.
  }
  return { stdout: '', stderr: '', truncated: false, status: 'unconfirmed' }
}

function commandPreview(command) {
  const line = command.trim().split(/\r?\n/).find(Boolean) ?? command
  return line.length > previewChars ? line.slice(0, previewChars - 1) + '…' : line
}

export function terminalCommandStatus(payload) {
  if (!payload || payload.cleanup === 'unconfirmed' || payload.outcomeUnknown) return
  if (['stopped', 'cancelled', 'timed-out'].includes(payload.status))
    return payload.cleanup === 'terminated' ? payload.status : undefined
  if (!Number.isSafeInteger(payload.exitCode)) return
  const status = payload.exitCode === 0 ? 'completed' : 'failed'
  if (payload.status === undefined || payload.status === status) return status
}

function statusOf(job) {
  if (!job.outcome) return 'running'
  if (job.outcome.outcomeUnknown || /UNCONFIRMED|UNKNOWN/.test(job.outcome.errorCode ?? '')) return 'unconfirmed'
  return terminalCommandStatus(payloadOf(job.outcome)) ?? 'unconfirmed'
}

/**
 * In-memory owner of local commands kept running after their foreground call
 * returned. Like DSH's promoted bash jobs, they belong to the current desktop
 * host. Exiting the host stops them. Hiding the window leaves them running.
 */
export function createLocalBackground({ lifetime, maxActive = 24, maxTerminal = 24, now = Date.now, onChange } = {}) {
  const jobs = new Map()
  const reservations = new Set()
  let closing
  let closed = false
  function prune() {
    const terminal = [...jobs.values()]
      .filter((job) => job.outcome)
      .sort((a, b) => a.finishedAt - b.finishedAt)
    while (terminal.length > maxTerminal) jobs.delete(terminal.shift().id)
  }
  function unavailable() {
    return closed || lifetime?.aborted === true
  }
  function activeCount() {
    let count = reservations.size
    for (const job of jobs.values()) if (!job.outcome) count += 1
    return count
  }
  // A reservation claims one active slot before a caller spawns a process.
  // attach() turns that claim into a visible job without rechecking capacity;
  // release() returns the slot when the process was refused, finished, or the
  // host closed before it could be attached.
  function reserve({ sessionId, birth, command, timeoutMs, startedAt } = {}) {
    if (unavailable() || activeCount() >= maxActive) return undefined
    const reservation = Object.freeze({
      sessionId,
      birth,
      command,
      timeoutMs: timeoutMs ?? null,
      startedAt: Number.isFinite(startedAt) ? startedAt : null,
    })
    reservations.add(reservation)
    return reservation
  }
  function release(reservation) {
    return reservations.delete(reservation)
  }
  // Publish owner-scoped status only. Output stays behind the explicit detail
  // request; the progress list must never read a running process's streams.
  function activity(owner) {
    if (!owner?.birth || !owner.sessionId) return []
    return [...jobs.values()].filter(job => owned(job, owner))
      .sort((a, b) => Number(!!a.outcome) - Number(!!b.outcome) || b.startedAt - a.startedAt)
      .map(job => {
        const result = job.outcome && payloadOf(job.outcome)
        const status = !job.outcome && job.stopping ? 'stopping' : statusOf(job)
        return {
          id: job.id, status, startedAt: job.startedAt,
          ...(job.outcome && { durationMs: job.finishedAt - job.startedAt }),
          exitCode: Number.isSafeInteger(result?.exitCode) ? result.exitCode : null,
          command: commandPreview(job.command),
        }
      })
  }
  function changed(job) {
    try { onChange?.(job.sessionId, job.birth, activity(job)) }
    catch { /* A disconnected viewer must never affect command settlement. */ }
  }
  function settle(job, result) {
    if (job.outcome) return
    job.outcome = result
    job.finishedAt = now()
    prune()
    changed(job)
  }
  function attach(reservation, handle, startedAt, admittedId) {
    if (!reservations.delete(reservation)) return undefined
    if (unavailable()) return undefined
    prune()
    const id = admittedId ?? randomBytes(16).toString('hex')
    if (!LOCAL_COMMAND_ID.test(id) || jobs.has(id)) return undefined
    const job = {
      id,
      sessionId: reservation.sessionId,
      birth: reservation.birth,
      command: reservation.command,
      timeoutMs: reservation.timeoutMs,
      // Keep the caller's launch time when a process was spawned before it was
      // reserved or attached; otherwise use the reservation's stamp or the clock.
      startedAt: Number.isFinite(startedAt) ? startedAt : (reservation.startedAt ?? now()),
      finishedAt: null,
      outcome: null,
      handle,
      stopping: undefined,
      settled: undefined,
    }
    jobs.set(id, job)
    changed(job)
    job.settled = handle.done.then(
      (result) => {
        settle(job, result)
      },
      () => {
        settle(job, {
          errorCode: 'LOCAL_COMMAND_OUTCOME_UNKNOWN',
          content: JSON.stringify({ status: 'unconfirmed', stdout: '', stderr: '', truncated: false }),
        })
      },
    )
    return job
  }
  function start({ sessionId, birth, command, timeoutMs, handle, startedAt } = {}) {
    const reservation = reserve({ sessionId, birth, command, timeoutMs, startedAt })
    return reservation ? attach(reservation, handle) : undefined
  }
  function owned(job, owner) {
    return (
      job && owner && job.sessionId === owner.sessionId && job.birth === owner.birth ? job : undefined
    )
  }
  function get(owner, id) {
    if (typeof id !== 'string' || !LOCAL_COMMAND_ID.test(id)) return undefined
    return owned(jobs.get(id), owner)
  }
  function summary(job) {
    const payload = job.outcome ? payloadOf(job.outcome) : job.handle.partial()
    const stdout = typeof payload.stdout === 'string' ? payload.stdout : ''
    const stderr = typeof payload.stderr === 'string' ? payload.stderr : ''
    const status = statusOf(job)
    return {
      id: job.id,
      status,
      running: status === 'unconfirmed' ? null : !job.outcome,
      exitCode: Number.isSafeInteger(payload.exitCode) ? payload.exitCode : null,
      timeoutMs: job.timeoutMs,
      startedAt: new Date(job.startedAt).toISOString(),
      durationMs: (job.finishedAt ?? now()) - job.startedAt,
      command: commandPreview(job.command),
      truncated: payload.truncated === true,
      stdout: { length: stdout.length, tail: tail(stdout, tailChars) },
      stderr: { length: stderr.length, tail: tail(stderr, tailChars) },
      ...(job.outcome?.errorCode !== undefined && { errorCode: job.outcome.errorCode }),
      ...(typeof payload.cleanup === 'string' && { cleanup: payload.cleanup }),
      ...(typeof payload.note === 'string' && { note: payload.note }),
    }
  }
  function list(owner) {
    return [...jobs.values()]
      .filter((job) => job.sessionId === owner?.sessionId && job.birth === owner?.birth)
      .sort((a, b) => b.startedAt - a.startedAt)
      .map(summary)
  }
  function read(job, stream, offset, limit) {
    if (!['stdout', 'stderr'].includes(stream)) return undefined
    const payload = job.outcome ? payloadOf(job.outcome) : job.handle.partial()
    const text = typeof payload[stream] === 'string' ? payload[stream] : ''
    const start = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
    const size = Number.isSafeInteger(limit) ? Math.min(maxPage, Math.max(4, limit)) : defaultPage
    let end = Math.min(text.length, start + size)
    // Never cut a UTF-16 surrogate pair between pages.
    if (end > start && end < text.length) {
      const high = text.charCodeAt(end - 1)
      const low = text.charCodeAt(end)
      if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) end -= 1
    }
    const page = text.slice(start, end)
    const nextOffset = end < text.length ? end : null
    return {
      ...summary(job),
      stream,
      offset: start,
      length: text.length,
      nextOffset,
      text: page,
    }
  }
  // A job has at most one termination request. Explicit stops, owner-wide
  // revocation and host shutdown share it so racing callers never signal the
  // same process twice, and a job that already finished is only awaited.
  function requestStop(job) {
    if (job.outcome) return Promise.resolve()
    if (job.stopping) return job.stopping
    const stopping = (async () => {
      let signalled = false
      try {
        if (!job.outcome && job.handle.finished?.() !== true) await job.handle.stop('stopped')
        signalled = true
      } catch {
        // The handle's final result still decides the job outcome.
      }
      // A failed stop request must not leave close() or revocation waiting
      // forever for a handle that is still running; a later done still settles it.
      if (!signalled && !job.outcome && job.handle.finished?.() !== true) return
      await job.handle.done.catch(() => {})
      await job.settled
    })()
    job.stopping = stopping
    changed(job)
    // Keep sharing this attempt while it is in flight. If it ends without
    // stopping or settling the job (for example handle.stop rejected while the
    // process is still running), forget it so a later stop/stopOwner/close retries.
    const clear = () => {
      if (job.stopping === stopping && !job.outcome) {
        job.stopping = undefined
        changed(job)
      }
    }
    stopping.then(clear, clear)
    return stopping
  }
  async function stop(job) {
    await requestStop(job)
    return summary(job)
  }
  // Withdrawing a grant stops the active jobs and pending launches owned by
  // exactly that session birth. Work attached after this call (for example
  // under a later grant) is not part of the snapshot and keeps running.
  function stopOwner(sessionId, birth) {
    if (typeof sessionId !== 'string' || !sessionId || typeof birth !== 'string' || !birth)
      return Promise.resolve([])
    for (const reservation of [...reservations]) {
      if (reservation.sessionId === sessionId && reservation.birth === birth)
        reservations.delete(reservation)
    }
    const owned = [...jobs.values()].filter(
      (job) => !job.outcome && job.sessionId === sessionId && job.birth === birth,
    )
    if (!owned.length) return Promise.resolve([])
    return Promise.allSettled(owned.map((job) => requestStop(job))).then(() =>
      owned.map((job) => summary(job)),
    )
  }
  function close() {
    if (closing) return closing
    closed = true
    reservations.clear()
    closing = (async () => {
      const active = [...jobs.values()].filter((job) => !job.outcome)
      await Promise.allSettled(active.map((job) => requestStop(job)))
    })()
    return closing
  }
  lifetime?.addEventListener('abort', () => void close(), { once: true })
  return {
    start,
    reserve,
    attach,
    release,
    get,
    list,
    activity,
    read,
    stop,
    stopOwner,
    close,
    summary,
    get closed() {
      return unavailable()
    },
    get maxActive() {
      return maxActive
    },
  }
}
