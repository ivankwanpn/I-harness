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
    // An unparseable result is reported as a failed command without raw host detail.
  }
  return { stdout: '', stderr: '', truncated: false, status: 'failed' }
}

function commandPreview(command) {
  const line = command.trim().split(/\r?\n/).find(Boolean) ?? command
  return line.length > previewChars ? line.slice(0, previewChars - 1) + '…' : line
}

function statusOf(job) {
  if (!job.outcome) return 'running'
  const payload = payloadOf(job.outcome)
  if (typeof payload.status === 'string') return payload.status
  return payload.exitCode === 0 ? 'completed' : 'failed'
}

/**
 * In-memory owner of local commands kept running after their foreground call
 * returned. Like DSH's promoted bash jobs, they belong to the current desktop
 * host: closing the window stops them and a later process cannot address them.
 */
export function createLocalBackground({ lifetime, maxActive = 24, maxTerminal = 24, now = Date.now } = {}) {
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
  function attach(reservation, handle, startedAt) {
    if (!reservations.delete(reservation)) return undefined
    if (unavailable()) return undefined
    prune()
    const id = randomBytes(16).toString('hex')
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
    }
    jobs.set(id, job)
    handle.done.then(
      (result) => {
        job.outcome = result
        job.finishedAt = now()
        prune()
      },
      () => {
        job.outcome = {
          errorCode: 'COMMAND_EXECUTION_FAILED',
          content: JSON.stringify({ status: 'failed', stdout: '', stderr: '', truncated: false }),
        }
        job.finishedAt = now()
        prune()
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
    return {
      id: job.id,
      status: statusOf(job),
      running: !job.outcome,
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
  async function stop(job) {
    if (!job.outcome) {
      await job.handle.stop('stopped')
      await job.handle.done.catch(() => {})
    }
    return summary(job)
  }
  function close() {
    if (closing) return closing
    closed = true
    reservations.clear()
    closing = (async () => {
      const active = [...jobs.values()].filter((job) => !job.outcome)
      await Promise.allSettled(
        active.map(async (job) => {
          await job.handle.stop('stopped')
          await job.handle.done.catch(() => {})
        }),
      )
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
    read,
    stop,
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
