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
})
