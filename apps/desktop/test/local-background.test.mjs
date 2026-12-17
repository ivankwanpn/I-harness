import { describe, expect, it, vi } from 'vitest'
import { createLocalBackground, LOCAL_COMMAND_ID } from '../src/local-background.mjs'

function fakeHandle({ output = '', exitCode = 0 } = {}) {
  const done = Promise.withResolvers()
  let text = output
  let finished = false
  let current = { exitCode: null, stdout: output, stderr: '', truncated: false }
  const handle = {
    done: done.promise,
    partial: () => current,
    finished: () => finished,
    append(chunk) {
      text += chunk
      current = { ...current, stdout: text }
    },
    finish(code = exitCode, finalOutput) {
      if (finished) return
      finished = true
      if (finalOutput !== undefined) text = finalOutput
      current = { exitCode: code, stdout: text, stderr: '', truncated: false }
      done.resolve({ content: JSON.stringify(current) })
    },
    stop: vi.fn(async (reason, timeoutMs) => {
      if (finished) return
      finished = true
      const status = reason === 'timeout' ? 'timed-out' : 'stopped'
      const errorCode = reason === 'timeout' ? 'TOOL_TIMEOUT' : 'COMMAND_STOPPED'
      done.resolve({
        errorCode,
        content: JSON.stringify({
          ...current,
          exitCode: null,
          status,
          cleanup: 'terminated',
          ...(timeoutMs !== undefined && { timeoutMs }),
        }),
      })
    }),
  }
  return handle
}

function gatedHandle({ output = '' } = {}) {
  const gate = Promise.withResolvers()
  const done = Promise.withResolvers()
  let text = output
  let finished = false
  let current = { exitCode: null, stdout: output, stderr: '', truncated: false }
  const handle = {
    done: done.promise,
    partial: () => current,
    finished: () => finished,
    finish(code = 0) {
      if (finished) return
      finished = true
      current = { exitCode: code, stdout: text, stderr: '', truncated: false }
      done.resolve({ content: JSON.stringify(current) })
    },
    stop: vi.fn(async () => {
      await gate.promise
      if (finished) return
      finished = true
      done.resolve({
        errorCode: 'COMMAND_STOPPED',
        content: JSON.stringify({
          ...current,
          exitCode: null,
          status: 'stopped',
          cleanup: 'terminated',
        }),
      })
    }),
  }
  return { handle, release: () => gate.resolve(), stop: handle.stop }
}

function flakyHandle({ output = '', failures = 1 } = {}) {
  const done = Promise.withResolvers()
  let current = { exitCode: null, stdout: output, stderr: '', truncated: false }
  let finished = false
  let attempts = 0
  const handle = {
    done: done.promise,
    partial: () => current,
    finished: () => finished,
    stop: vi.fn(async (reason = 'stopped') => {
      attempts += 1
      if (attempts <= failures) throw new Error('fixture stop failure ' + attempts)
      if (finished) return
      finished = true
      current = {
        ...current,
        exitCode: null,
        status: reason === 'stopped' ? 'stopped' : 'cancelled',
        cleanup: 'terminated',
      }
      done.resolve({
        errorCode: reason === 'stopped' ? 'COMMAND_STOPPED' : 'TOOL_CANCELLED',
        content: JSON.stringify(current),
      })
    }),
  }
  return { handle, stop: handle.stop }
}

const owner = { sessionId: 'session-a', birth: 'a'.repeat(64) }

describe('local background commands', () => {
  it('keeps running commands addressable only by their own session and birth', async () => {
    const lifetime = new AbortController()
    const background = createLocalBackground({ lifetime: lifetime.signal })
    const handle = fakeHandle({ output: 'partial\n' })
    const job = background.start({ ...owner, command: 'long.mjs', timeoutMs: 50, handle })
    expect(job.id).toMatch(LOCAL_COMMAND_ID)
    expect(background.get(owner, job.id)).toBe(job)
    expect(background.get({ ...owner, sessionId: 'session-b' }, job.id)).toBeUndefined()
    expect(background.get({ ...owner, birth: 'b'.repeat(64) }, job.id)).toBeUndefined()
    expect(background.get(owner, 'not-an-id')).toBeUndefined()

    expect(background.list(owner)).toMatchObject([
      { id: job.id, status: 'running', running: true, command: 'long.mjs', timeoutMs: 50 },
    ])
    expect(background.list({ ...owner, sessionId: 'session-b' })).toEqual([])

    handle.append('more\n')
    expect(background.summary(job)).toMatchObject({
      running: true,
      stdout: { length: 13, tail: 'partial\nmore\n' },
    })
    expect(background.read(job, 'stdout', 0, 8)).toMatchObject({
      stream: 'stdout',
      offset: 0,
      length: 13,
      nextOffset: 8,
      text: 'partial\n',
    })
    expect(background.read(job, 'stdout', 8, 8)).toMatchObject({
      offset: 8,
      nextOffset: null,
      text: 'more\n',
    })
    expect(background.read(job, 'stdin', 0, 8)).toBeUndefined()

    handle.finish(0, 'finished output\n')
    await Promise.resolve()
    expect(background.summary(job)).toMatchObject({
      status: 'completed',
      running: false,
      exitCode: 0,
      stdout: { tail: 'finished output\n' },
    })

    await background.stop(job)
    expect(handle.stop).not.toHaveBeenCalled()
    await lifetime.abort()
    await background.close()
  })

  it('stops a running job and closes active jobs on host shutdown', async () => {
    const lifetime = new AbortController()
    const background = createLocalBackground({ lifetime: lifetime.signal })
    const first = fakeHandle({ output: 'one\n' })
    const second = fakeHandle({ output: 'two\n' })
    const job = background.start({ ...owner, command: 'one', handle: first })
    background.start({ ...owner, command: 'two', handle: second })

    expect(await background.stop(job)).toMatchObject({
      id: job.id,
      status: 'stopped',
      errorCode: 'COMMAND_STOPPED',
      cleanup: 'terminated',
    })
    expect(first.stop).toHaveBeenCalledExactlyOnceWith('stopped')

    await background.close()
    expect(second.stop).toHaveBeenCalledExactlyOnceWith('stopped')
    expect(background.start({ ...owner, command: 'late', handle: fakeHandle() })).toBeUndefined()
  })

  it('caps active jobs and retains a bounded number of finished jobs', async () => {
    const lifetime = new AbortController()
    const background = createLocalBackground({ lifetime: lifetime.signal, maxActive: 1, maxTerminal: 1 })
    const first = fakeHandle()
    const job = background.start({ ...owner, command: 'one', handle: first })
    expect(background.start({ ...owner, command: 'two', handle: fakeHandle() })).toBeUndefined()

    first.finish(0, 'done')
    await Promise.resolve()
    const finished = background.summary(job)
    expect(finished.status).toBe('completed')

    const third = fakeHandle({ output: 'three\n' })
    const next = background.start({ ...owner, command: 'three', handle: third })
    expect(next).toBeDefined()

    third.finish(1, 'failed\n')
    await Promise.resolve()
    expect(background.summary(next)).toMatchObject({ status: 'failed', exitCode: 1 })
    expect(background.list(owner).map(({ id }) => id)).toEqual([next.id])
    await background.close()
  })

  it('reserves capacity before attaching a handle and releases an abandoned reservation', async () => {
    const lifetime = new AbortController()
    const background = createLocalBackground({ lifetime: lifetime.signal, maxActive: 1 })
    expect(background.closed).toBe(false)
    expect(background.maxActive).toBe(1)

    const first = background.reserve({ ...owner, command: 'first' })
    expect(first).toBeDefined()
    expect(background.list(owner)).toEqual([])
    expect(background.reserve({ ...owner, command: 'second' })).toBeUndefined()
    expect(background.start({ ...owner, command: 'third', handle: fakeHandle() })).toBeUndefined()
    expect(background.attach({}, fakeHandle())).toBeUndefined()

    expect(background.release(first)).toBe(true)
    expect(background.release(first)).toBe(false)
    expect(background.attach(first, fakeHandle())).toBeUndefined()

    const handle = fakeHandle({ output: 'accepted\n' })
    const job = background.start({ ...owner, command: 'fourth', handle })
    expect(job).toMatchObject({ command: 'fourth', timeoutMs: null })
    expect(background.attach(first, fakeHandle())).toBeUndefined()
    expect(background.reserve({ ...owner, command: 'fifth' })).toBeUndefined()

    handle.finish(0, 'done\n')
    await Promise.resolve()
    const fifth = background.reserve({ ...owner, command: 'fifth', timeoutMs: 25 })
    expect(fifth).toBeDefined()
    const fifthJob = background.attach(fifth, fakeHandle({ output: 'fifth\n' }))
    expect(fifthJob).toMatchObject({ command: 'fifth', timeoutMs: 25 })
    expect(background.attach(fifth, fakeHandle())).toBeUndefined()
    expect(background.list(owner)).toHaveLength(2)
    await background.close()
  })

  it('invalidates pending reservations when the host closes or its lifetime aborts', async () => {
    const lifetime = new AbortController()
    const background = createLocalBackground({ lifetime: lifetime.signal, maxActive: 1 })
    const pending = background.reserve({ ...owner, command: 'pending' })
    expect(pending).toBeDefined()
    const closing = background.close()
    expect(background.closed).toBe(true)
    expect(background.reserve({ ...owner, command: 'late-reserve' })).toBeUndefined()
    expect(background.attach(pending, fakeHandle())).toBeUndefined()
    expect(background.start({ ...owner, command: 'late-start', handle: fakeHandle() })).toBeUndefined()
    await closing
    expect(background.list(owner)).toEqual([])

    const aborted = new AbortController()
    const second = createLocalBackground({ lifetime: aborted.signal })
    const held = second.reserve({ ...owner, command: 'in-flight' })
    expect(held).toBeDefined()
    aborted.abort()
    expect(second.closed).toBe(true)
    expect(second.attach(held, fakeHandle())).toBeUndefined()
    await second.close()
    expect(second.list(owner)).toEqual([])

    const alreadyAborted = new AbortController()
    alreadyAborted.abort()
    const third = createLocalBackground({ lifetime: alreadyAborted.signal })
    expect(third.closed).toBe(true)
    expect(third.reserve({ ...owner, command: 'never' })).toBeUndefined()
  })

  it('never splits a UTF-16 surrogate pair across output pages', () => {
    const lifetime = new AbortController()
    const background = createLocalBackground({ lifetime: lifetime.signal })
    const handle = fakeHandle({ output: 'abc🚀d' })
    const job = background.start({ ...owner, command: 'emoji', handle })
    const page = background.read(job, 'stdout', 0, 4)
    expect(page.text).toBe('abc')
    expect(page.nextOffset).toBe(3)
    expect(background.read(job, 'stdout', page.nextOffset, 4).text).toBe('🚀d')
  })

  it('rejects started jobs after the host lifetime has ended', async () => {
    const lifetime = new AbortController()
    const background = createLocalBackground({ lifetime: lifetime.signal })
    lifetime.abort()
    await background.close()
    expect(background.start({ ...owner, command: 'late', handle: fakeHandle() })).toBeUndefined()
  })

  it('keeps a launch timestamp across promotion and measures elapsed time from it', async () => {
    const lifetime = new AbortController()
    let time = 10_000
    const background = createLocalBackground({ lifetime: lifetime.signal, now: () => time })
    const handle = fakeHandle()
    // Spawned at t=10_000; the foreground wait ended and promotion ran at t=40_000.
    const job = background.start({
      ...owner,
      command: 'promoted',
      timeoutMs: 30_000,
      handle,
      startedAt: 10_000,
    })
    expect(job.startedAt).toBe(10_000)
    expect(background.summary(job)).toMatchObject({
      running: true,
      startedAt: new Date(10_000).toISOString(),
      durationMs: 0,
    })
    time = 40_000
    expect(background.summary(job)).toMatchObject({
      running: true,
      startedAt: new Date(10_000).toISOString(),
      durationMs: 30_000,
    })
    time = 42_500
    handle.finish(0, 'done\n')
    await Promise.resolve()
    expect(background.summary(job)).toMatchObject({
      status: 'completed',
      running: false,
      startedAt: new Date(10_000).toISOString(),
      durationMs: 32_500,
    })
    expect(background.get(owner, job.id)).toBe(job)
    await background.close()
  })

  it('carries a reserved launch timestamp into attach and defaults to the clock', async () => {
    const lifetime = new AbortController()
    let time = 5_000
    const background = createLocalBackground({ lifetime: lifetime.signal, now: () => time })
    const reserved = background.reserve({ ...owner, command: 'reserved', startedAt: 5_000 })
    time = 5_400
    const attached = background.attach(reserved, fakeHandle())
    expect(attached.startedAt).toBe(5_000)
    expect(background.summary(attached).durationMs).toBe(400)

    const plain = background.reserve({ ...owner, command: 'plain' })
    time = 6_000
    const defaulted = background.attach(plain, fakeHandle())
    expect(defaulted.startedAt).toBe(6_000)
    expect(background.summary(defaulted).durationMs).toBe(0)

    const early = background.reserve({ ...owner, command: 'early' })
    time = 7_000
    const stamped = background.attach(early, fakeHandle(), 6_500)
    expect(stamped.startedAt).toBe(6_500)
    expect(background.summary(stamped).durationMs).toBe(500)

    time = 8_000
    const direct = background.start({ ...owner, command: 'direct', handle: fakeHandle() })
    expect(direct.startedAt).toBe(8_000)
    expect(background.summary(direct)).toMatchObject({
      startedAt: new Date(8_000).toISOString(),
      durationMs: 0,
    })
    await background.close()
  })

  it('stops only the exact owner, is idempotent and releases capacity after stop completes', async () => {
    const lifetime = new AbortController()
    const background = createLocalBackground({ lifetime: lifetime.signal, maxActive: 3 })
    const otherBirth = { sessionId: owner.sessionId, birth: 'b'.repeat(64) }
    const otherSession = { sessionId: 'session-b', birth: owner.birth }
    const first = fakeHandle({ output: 'one\n' })
    const second = fakeHandle({ output: 'two\n' })
    const third = fakeHandle({ output: 'three\n' })
    const one = background.start({ ...owner, command: 'one', handle: first })
    background.start({ ...otherBirth, command: 'two', handle: second })
    background.start({ ...otherSession, command: 'three', handle: third })
    expect(background.start({ ...owner, command: 'overflow', handle: fakeHandle() })).toBeUndefined()

    const revoking = background.stopOwner(owner.sessionId, owner.birth)
    expect(first.stop).toHaveBeenCalledExactlyOnceWith('stopped')
    expect(second.stop).not.toHaveBeenCalled()
    expect(third.stop).not.toHaveBeenCalled()
    expect(await revoking).toMatchObject([
      { id: one.id, status: 'stopped', running: false, errorCode: 'COMMAND_STOPPED' },
    ])
    expect(background.list(owner)).toMatchObject([{ id: one.id, status: 'stopped', running: false }])
    expect(background.list(otherBirth)).toMatchObject([{ status: 'running', running: true }])
    expect(background.list(otherSession)).toMatchObject([{ status: 'running', running: true }])

    // Repeating the owner stop is idempotent, including for an empty owner.
    await background.stopOwner(owner.sessionId, owner.birth)
    expect(await background.stopOwner('missing-session', owner.birth)).toEqual([])
    expect(await background.stopOwner(undefined, undefined)).toEqual([])
    expect(first.stop).toHaveBeenCalledTimes(1)
    expect(second.stop).not.toHaveBeenCalled()
    expect(third.stop).not.toHaveBeenCalled()

    // The freed slot is reusable, and the new job is not touched by the old revocation.
    const replacement = fakeHandle({ output: 'replacement\n' })
    const next = background.start({ ...owner, command: 'replacement', handle: replacement })
    expect(next).toMatchObject({ command: 'replacement' })
    expect(background.summary(next)).toMatchObject({ status: 'running', running: true })
    expect(replacement.stop).not.toHaveBeenCalled()
    await background.close()
  })

  it('invalidates in-flight reservations for the revoked owner without touching other owners', async () => {
    const lifetime = new AbortController()
    const background = createLocalBackground({ lifetime: lifetime.signal, maxActive: 2 })
    const other = { sessionId: 'session-b', birth: 'b'.repeat(64) }
    const held = background.reserve({ ...owner, command: 'held' })
    const otherHeld = background.reserve({ ...other, command: 'other-held' })
    expect(await background.stopOwner(owner.sessionId, owner.birth)).toEqual([])
    expect(background.attach(held, fakeHandle())).toBeUndefined()
    expect(background.attach(otherHeld, fakeHandle())).toMatchObject({ command: 'other-held' })

    // The revoked reservation no longer occupies the owner's capacity.
    const again = background.reserve({ ...owner, command: 'after-regrant' })
    expect(again).toBeDefined()
    expect(background.attach(again, fakeHandle())).toMatchObject({ command: 'after-regrant' })
    await background.close()
  })

  it('holds capacity until an owner stop completes and then releases it', async () => {
    const lifetime = new AbortController()
    const background = createLocalBackground({ lifetime: lifetime.signal, maxActive: 1 })
    const old = gatedHandle({ output: 'old\n' })
    background.start({ ...owner, command: 'old', handle: old.handle })
    const stopping = background.stopOwner(owner.sessionId, owner.birth)
    expect(old.stop).toHaveBeenCalledExactlyOnceWith('stopped')

    // The process has not finished stopping yet, so its slot is still occupied.
    expect(background.start({ ...owner, command: 'next', handle: fakeHandle() })).toBeUndefined()
    old.release()
    expect(await stopping).toMatchObject([{ status: 'stopped', running: false }])
    expect(background.start({ ...owner, command: 'next', handle: fakeHandle() })).toMatchObject({
      command: 'next',
    })
    await background.close()
  })

  it('does not sweep jobs for the same owner that start after an owner stop was requested', async () => {
    const lifetime = new AbortController()
    const background = createLocalBackground({ lifetime: lifetime.signal, maxActive: 2 })
    const old = gatedHandle({ output: 'old\n' })
    const oldJob = background.start({ ...owner, command: 'old', handle: old.handle })
    const stopping = background.stopOwner(owner.sessionId, owner.birth)
    const newer = fakeHandle({ output: 'new\n' })
    const newJob = background.start({ ...owner, command: 'new', handle: newer })
    expect(newJob).toMatchObject({ command: 'new' })
    expect(newer.stop).not.toHaveBeenCalled()

    old.release()
    expect(await stopping).toMatchObject([{ id: oldJob.id, status: 'stopped', running: false }])
    expect(background.summary(newJob)).toMatchObject({ status: 'running', running: true })
    expect(newer.stop).not.toHaveBeenCalled()
    const listed = background.list(owner)
    expect(listed.find((job) => job.id === oldJob.id)).toMatchObject({
      status: 'stopped',
      running: false,
    })
    expect(listed.find((job) => job.id === newJob.id)).toMatchObject({
      status: 'running',
      running: true,
    })
    await background.close()
  })

  it('does not double-stop jobs that finish, are stopped explicitly or close during revocation', async () => {
    const lifetime = new AbortController()
    const background = createLocalBackground({ lifetime: lifetime.signal, maxActive: 2 })
    const finished = fakeHandle({ output: 'done\n' })
    const finishedJob = background.start({ ...owner, command: 'finished', handle: finished })
    finished.finish(0, 'done\n')
    // The handle already finished, but its done callback has not run yet.
    const racing = background.stopOwner(owner.sessionId, owner.birth)
    expect(finished.stop).not.toHaveBeenCalled()
    expect(await racing).toMatchObject([
      { id: finishedJob.id, status: 'completed', running: false },
    ])
    expect(finished.stop).not.toHaveBeenCalled()

    const explicit = fakeHandle({ output: 'explicit\n' })
    const explicitJob = background.start({ ...owner, command: 'explicit', handle: explicit })
    const viaTool = background.stop(explicitJob)
    const viaOwner = background.stopOwner(owner.sessionId, owner.birth)
    await Promise.all([viaTool, viaOwner])
    expect(explicit.stop).toHaveBeenCalledExactlyOnceWith('stopped')

    const closing = gatedHandle({ output: 'closing\n' })
    const closingJob = background.start({ ...owner, command: 'closing', handle: closing.handle })
    const ownerStopping = background.stopOwner(owner.sessionId, owner.birth)
    const closingHost = background.close()
    expect(closing.stop).toHaveBeenCalledExactlyOnceWith('stopped')
    closing.release()
    await Promise.all([ownerStopping, closingHost])
    expect(closing.stop).toHaveBeenCalledTimes(1)
    expect(background.summary(closingJob)).toMatchObject({ status: 'stopped', running: false })
  })

  it('does not leave revocation or close waiting forever when a handle refuses to stop', async () => {
    const lifetime = new AbortController()
    const background = createLocalBackground({ lifetime: lifetime.signal })
    const done = Promise.withResolvers()
    let finished = false
    const handle = {
      done: done.promise,
      partial: () => ({ exitCode: null, stdout: '', stderr: '', truncated: false }),
      finished: () => finished,
      stop: vi.fn(async () => {
        throw new Error('fixture stop failure')
      }),
    }
    const job = background.start({ ...owner, command: 'stubborn', handle })
    expect(await background.stopOwner(owner.sessionId, owner.birth)).toMatchObject([
      { id: job.id, status: 'running', running: true },
    ])
    expect(handle.stop).toHaveBeenCalledTimes(1)
    await background.close()
    expect(background.closed).toBe(true)
    finished = true
    done.resolve({
      content: JSON.stringify({ exitCode: 0, stdout: '', stderr: '', truncated: false }),
    })
    await expect.poll(() => background.summary(job).running).toBe(false)
    expect(background.summary(job)).toMatchObject({ status: 'completed' })
  })

  it('retries an explicit stop after a failed attempt while the job is still running', async () => {
    const lifetime = new AbortController()
    const background = createLocalBackground({ lifetime: lifetime.signal })
    const flaky = flakyHandle({ output: 'flaky\n' })
    const job = background.start({ ...owner, command: 'flaky', handle: flaky.handle })

    expect(await background.stop(job)).toMatchObject({
      id: job.id,
      status: 'running',
      running: true,
    })
    expect(flaky.stop).toHaveBeenCalledExactlyOnceWith('stopped')
    expect(await background.stop(job)).toMatchObject({
      id: job.id,
      status: 'stopped',
      running: false,
      errorCode: 'COMMAND_STOPPED',
    })
    expect(flaky.stop).toHaveBeenCalledTimes(2)
    // A terminal job is not stopped again.
    await background.stop(job)
    expect(flaky.stop).toHaveBeenCalledTimes(2)
    await background.close()
  })

  it('retries failed owner stops on a later stopOwner or close without duplicating in-flight attempts', async () => {
    const lifetime = new AbortController()
    const background = createLocalBackground({ lifetime: lifetime.signal })
    const first = flakyHandle({ output: 'first\n' })
    const second = flakyHandle({ output: 'second\n' })
    const firstJob = background.start({ ...owner, command: 'first', handle: first.handle })
    const secondJob = background.start({ ...owner, command: 'second', handle: second.handle })

    // An in-flight attempt is shared with a racing explicit stop.
    const firstTry = background.stopOwner(owner.sessionId, owner.birth)
    const racingExplicit = background.stop(firstJob)
    expect(first.stop).toHaveBeenCalledTimes(1)
    expect(second.stop).toHaveBeenCalledTimes(1)
    expect(await firstTry).toMatchObject([
      { id: firstJob.id, status: 'running', running: true },
      { id: secondJob.id, status: 'running', running: true },
    ])
    expect(await racingExplicit).toMatchObject({
      id: firstJob.id,
      status: 'running',
      running: true,
    })
    expect(first.stop).toHaveBeenCalledTimes(1)
    expect(second.stop).toHaveBeenCalledTimes(1)

    // A later owner stop retries because neither job was stopped or settled.
    expect(await background.stopOwner(owner.sessionId, owner.birth)).toMatchObject([
      { id: firstJob.id, status: 'stopped', running: false },
      { id: secondJob.id, status: 'stopped', running: false },
    ])
    expect(first.stop).toHaveBeenCalledTimes(2)
    expect(second.stop).toHaveBeenCalledTimes(2)
    await background.close()
    expect(first.stop).toHaveBeenCalledTimes(2)
    expect(second.stop).toHaveBeenCalledTimes(2)

    // A failed owner stop is also retried by a later close.
    const closingLifetime = new AbortController()
    const closingBackground = createLocalBackground({ lifetime: closingLifetime.signal })
    const last = flakyHandle({ output: 'last\n' })
    const lastJob = closingBackground.start({ ...owner, command: 'last', handle: last.handle })
    expect(await closingBackground.stopOwner(owner.sessionId, owner.birth)).toMatchObject([
      { id: lastJob.id, status: 'running', running: true },
    ])
    expect(last.stop).toHaveBeenCalledTimes(1)
    await closingBackground.close()
    expect(last.stop).toHaveBeenCalledTimes(2)
    expect(closingBackground.summary(lastJob)).toMatchObject({
      status: 'stopped',
      running: false,
      errorCode: 'COMMAND_STOPPED',
    })
  })
})
