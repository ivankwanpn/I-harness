import { afterEach, expect, it, vi } from 'vitest'
import { windowApprovals } from '../src/window-approvals.mjs'

afterEach(() => {
  vi.restoreAllMocks()
})

function handleFixture(initial = { stdout: 'partial\n', stderr: '', exitCode: null, truncated: false }) {
  const done = Promise.withResolvers()
  let state = { ...initial }
  let finished = false
  const stop = vi.fn(async (reason = 'stopped', timeoutMs) => {
    if (finished) return
    finished = true
    const status = reason === 'timeout' ? 'timed-out' : reason === 'cancelled' ? 'cancelled' : 'stopped'
    const errorCode =
      reason === 'timeout' ? 'TOOL_TIMEOUT' : reason === 'cancelled' ? 'TOOL_CANCELLED' : 'COMMAND_STOPPED'
    state = {
      ...state,
      exitCode: null,
      status,
      cleanup: 'terminated',
      ...(timeoutMs !== undefined && { timeoutMs }),
    }
    done.resolve({ errorCode, content: JSON.stringify(state) })
  })
  return {
    handle: { done: done.promise, partial: () => state, finished: () => finished, stop },
    emit(text) {
      state = { ...state, stdout: state.stdout + text }
    },
    finish(exitCode = 0) {
      if (finished) return
      finished = true
      state = { ...state, exitCode }
      done.resolve({ content: JSON.stringify(state) })
    },
    stop,
  }
}

function liveHandle(handles, signal) {
  const item = handleFixture()
  handles.push(item)
  if (signal) signal.addEventListener('abort', () => void item.stop('cancelled'), { once: true })
  return item.handle
}

function resolvedHandle(result) {
  return {
    done: Promise.resolve(result),
    partial: () => ({ stdout: '', stderr: '', exitCode: null, truncated: false }),
    finished: () => true,
    stop: vi.fn(async () => {}),
  }
}

function setup({ start, onLocalCommands } = {}) {
  const lifetime = new AbortController()
  const handles = []
  const runner = {
    shell: 'powershell',
    run: vi.fn(),
    start: vi.fn(async (request, signal, validate) => {
      if (start) return start({ request, signal, validate, handles })
      return liveHandle(handles, signal)
    }),
  }
  const owner = windowApprovals({ scope: 'workspace-fixture', runner, lifetime: lifetime.signal, onLocalCommands })
  const id = 'local'
  const birth = 'a'.repeat(64)
  owner.select(id, { policy: 'full-access', birth })
  const grant = owner.current(id, birth)
  const turn = new AbortController()
  const ctx = {
    sessionId: id,
    inputId: 'input',
    start: 2,
    request: 3,
    callId: 'command',
    signal: turn.signal,
  }
  const source = { birth, proposalRef: null, policy: 'full-access' }
  const audit = vi.fn(async () => {})
  const call = (name, args, callId = 'command') => ({
    name,
    id: callId,
    argumentsJson: JSON.stringify(args),
  })
  const decide = (name, args, callCtx = ctx) =>
    owner.decide({
      call: call(name, args, callCtx.callId),
      ctx: callCtx,
      original: callCtx,
      effect: name === 'check_local_command' ? 'read' : 'execute',
      source,
      grant,
      audit,
    })
  const tools = Object.fromEntries(
    owner.localTools(id, birth).map((tool) => [tool.definition.name, tool]),
  )
  return { lifetime, owner, runner, handles, id, birth, grant, ctx, turn, source, audit, decide, tools }
}

async function startBackground(f, command, callId = command) {
  const args = { command, run_in_background: true }
  const ctx = { ...f.ctx, callId }
  expect(await f.decide('run_local_command', args, ctx)).toBe('allow')
  return f.tools.run_local_command.execute(args, ctx)
}

it('keeps a foreground command alive as a background job at its timeout and exposes check and stop tools', async () => {
  const f = setup()
  const args = { command: 'slow-build', timeoutMs: 25 }
  expect(await f.decide('run_local_command', args)).toBe('allow')
  const result = await f.tools.run_local_command.execute(args, f.ctx)
  const payload = JSON.parse(result.content)
  expect(payload).toMatchObject({
    status: 'running',
    timeoutMs: 25,
    stdout: 'partial\n',
    note: expect.stringContaining('check_local_command'),
  })
  expect(payload.jobId).toMatch(/^[0-9a-f]{32}$/)
  expect(f.runner.start).toHaveBeenCalledTimes(1)
  expect(f.runner.start.mock.calls[0][0]).toEqual({ command: 'slow-build', timeoutMs: 25 })
  expect(f.handles[0].stop).not.toHaveBeenCalled()

  const listed = JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content)
  expect(listed.commands).toMatchObject([
    { id: payload.jobId, status: 'running', running: true, command: 'slow-build', timeoutMs: 25 },
  ])

  const page = JSON.parse(
    f.tools.check_local_command.execute(
      { id: payload.jobId, stream: 'stdout', offset: 0, limit: 4 },
      f.ctx,
    ).content,
  )
  expect(page).toMatchObject({ stream: 'stdout', offset: 0, nextOffset: 4, text: 'part' })

  f.handles[0].emit('more\n')
  f.handles[0].finish(0)
  await Promise.resolve()
  const finished = JSON.parse(
    f.tools.check_local_command.execute({ id: payload.jobId }, f.ctx).content,
  )
  expect(finished).toMatchObject({ status: 'completed', running: false, exitCode: 0 })
  expect(finished.stdout.tail).toBe('partial\nmore\n')

  const secondArgs = { command: 'another', timeoutMs: 20 }
  expect(await f.decide('run_local_command', secondArgs)).toBe('allow')
  const second = JSON.parse(
    (await f.tools.run_local_command.execute(secondArgs, f.ctx)).content,
  )
  const stopArgs = { id: second.jobId }
  expect(f.tools.stop_local_command.execute(stopArgs, f.ctx).errorCode).toBe(
    'LOCAL_COMMAND_NOT_AUTHORIZED',
  )
  expect(await f.decide('stop_local_command', stopArgs)).toBe('allow')
  const stopped = JSON.parse(
    (await f.tools.stop_local_command.execute(stopArgs, f.ctx)).content,
  )
  expect(stopped).toMatchObject({
    id: second.jobId,
    status: 'stopped',
    errorCode: 'COMMAND_STOPPED',
    cleanup: 'terminated',
  })
  expect(f.handles[1].stop).toHaveBeenCalledExactlyOnceWith('stopped')
  await f.owner.close()
})

it('starts a background command immediately and ignores the foreground timeout', async () => {
  const f = setup()
  const args = { command: 'long-job', run_in_background: true, timeoutMs: 10 }
  expect(await f.decide('run_local_command', args)).toBe('allow')
  const result = await f.tools.run_local_command.execute(args, f.ctx)
  const payload = JSON.parse(result.content)
  expect(payload).toMatchObject({ status: 'running', stdout: 'partial\n' })
  expect(payload).not.toHaveProperty('timeoutMs')
  expect(f.runner.start.mock.calls[0][0]).toEqual({ command: 'long-job', timeoutMs: 10 })

  // The turn no longer owns the promoted job.
  f.turn.abort()
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(f.handles[0].stop).not.toHaveBeenCalled()
  expect(JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands).toHaveLength(1)
  await f.owner.close()
})

it('reports TOOL_CANCELLED and stops the process when the turn is cancelled before the timeout', async () => {
  const f = setup()
  const args = { command: 'slow', timeoutMs: 60_000 }
  expect(await f.decide('run_local_command', args)).toBe('allow')
  const pending = f.tools.run_local_command.execute(args, f.ctx)
  await expect.poll(() => f.handles.length).toBe(1)
  f.turn.abort()
  const result = await pending
  expect(result).toMatchObject({ errorCode: 'TOOL_CANCELLED' })
  expect(JSON.parse(result.content)).toMatchObject({
    status: 'cancelled',
    cleanup: 'terminated',
  })
  expect(f.handles[0].stop).toHaveBeenCalledExactlyOnceWith('cancelled')
  expect(JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands).toEqual([])
  await f.owner.close()
})

it('rejects malformed background command requests without touching a job', async () => {
  const f = setup()
  expect(f.tools.check_local_command.execute({ id: 'nope' }, f.ctx)).toMatchObject({
    errorCode: 'INVALID_LOCAL_COMMAND_ID',
  })
  expect(
    f.tools.check_local_command.execute({ id: 'a'.repeat(32), stream: 'stdin' }, f.ctx).errorCode,
  ).toBe('INVALID_LOCAL_COMMAND_REQUEST')
  expect(f.tools.check_local_command.execute({ stream: 'stdout' }, f.ctx).errorCode).toBe(
    'INVALID_LOCAL_COMMAND_REQUEST',
  )
  expect(
    f.tools.check_local_command.execute({ id: 'a'.repeat(32), limit: 2 }, f.ctx).errorCode,
  ).toBe('INVALID_LOCAL_COMMAND_REQUEST')
  expect(f.tools.check_local_command.execute({ id: 'a'.repeat(32) }, f.ctx)).toMatchObject({
    errorCode: 'LOCAL_COMMAND_NOT_FOUND',
  })
  expect(f.tools.stop_local_command.execute({}, f.ctx).errorCode).toBe('INVALID_LOCAL_COMMAND_ID')
  await f.owner.close()
})

it('rejects the 25th immediate background command before spawning with a plain capacity limit', async () => {
  const f = setup()
  const jobIds = []
  for (let index = 0; index < 24; index += 1) {
    const result = await startBackground(f, `job-${index}`, `start-${index}`)
    const payload = JSON.parse(result.content)
    expect(payload.status).toBe('running')
    expect(payload.jobId).toMatch(/^[0-9a-f]{32}$/)
    jobIds.push(payload.jobId)
  }
  expect(new Set(jobIds).size).toBe(24)
  expect(f.runner.start).toHaveBeenCalledTimes(24)
  expect(f.handles).toHaveLength(24)
  expect(
    JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands,
  ).toHaveLength(24)

  const limited = await startBackground(f, 'job-25', 'start-25')
  expect(limited.errorCode).toBe('LOCAL_COMMAND_BACKGROUND_LIMIT')
  expect(limited.errorCode).not.toBe('COMMAND_STOPPED')
  expect(limited).not.toHaveProperty('jobId')
  expect(typeof limited.content).toBe('string')
  expect(limited.content).toContain('Too many background local commands are already running.')
  expect(limited.content).toContain('limit is 24 active background commands')
  expect(limited.content).toContain('Nothing was started.')
  expect(limited.content).not.toMatch(/^\{/)
  expect(f.runner.start).toHaveBeenCalledTimes(24)
  expect(f.handles).toHaveLength(24)
  expect(f.handles.every((item) => item.stop.mock.calls.length === 0)).toBe(true)
  const listed = JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands
  expect(listed).toHaveLength(24)
  expect(listed.every((item) => item.running)).toBe(true)
  await f.owner.close()
})

it('frees capacity after a background command finishes or is stopped', async () => {
  const f = setup()
  for (let index = 0; index < 24; index += 1)
    expect((await startBackground(f, `wave-${index}`, `wave-${index}`)).errorCode).toBeUndefined()
  expect((await startBackground(f, 'overflow-1', 'overflow-1')).errorCode).toBe(
    'LOCAL_COMMAND_BACKGROUND_LIMIT',
  )
  expect(f.runner.start).toHaveBeenCalledTimes(24)

  f.handles[0].finish(0)
  await Promise.resolve()
  const nextResult = await startBackground(f, 'job-25', 'job-25')
  const next = JSON.parse(nextResult.content)
  expect(nextResult.errorCode).toBeUndefined()
  expect(next.status).toBe('running')
  expect(next.jobId).toMatch(/^[0-9a-f]{32}$/)
  expect(f.runner.start).toHaveBeenCalledTimes(25)
  expect(
    JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands.filter(
      (item) => item.running,
    ),
  ).toHaveLength(24)

  expect((await startBackground(f, 'overflow-2', 'overflow-2')).errorCode).toBe(
    'LOCAL_COMMAND_BACKGROUND_LIMIT',
  )
  expect(f.runner.start).toHaveBeenCalledTimes(25)

  const stopArgs = { id: next.jobId }
  const stopCtx = { ...f.ctx, callId: 'stop-25' }
  expect(await f.decide('stop_local_command', stopArgs, stopCtx)).toBe('allow')
  const stopped = JSON.parse((await f.tools.stop_local_command.execute(stopArgs, stopCtx)).content)
  expect(stopped).toMatchObject({
    id: next.jobId,
    status: 'stopped',
    errorCode: 'COMMAND_STOPPED',
  })
  expect(f.handles.at(-1).stop).toHaveBeenCalledWith('stopped')

  const afterStop = await startBackground(f, 'job-26', 'job-26')
  expect(afterStop.errorCode).toBeUndefined()
  expect(JSON.parse(afterStop.content).status).toBe('running')
  expect(f.runner.start).toHaveBeenCalledTimes(26)
  expect(
    JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands.filter(
      (item) => item.running,
    ),
  ).toHaveLength(24)
  await f.owner.close()
})

it('reserves capacity across awaited starts so racing background calls cannot exceed the limit', async () => {
  const pending = []
  const f = setup({
    start: ({ signal }) => {
      const deferred = Promise.withResolvers()
      pending.push({ deferred, signal })
      return deferred.promise
    },
  })
  const calls = []
  for (let index = 0; index < 30; index += 1) {
    const args = { command: `race-${index}`, run_in_background: true }
    const ctx = { ...f.ctx, callId: `race-${index}` }
    expect(await f.decide('run_local_command', args, ctx)).toBe('allow')
    calls.push({ args, ctx })
  }
  const results = calls.map(({ args, ctx }) => f.tools.run_local_command.execute(args, ctx))
  expect(f.runner.start).toHaveBeenCalledTimes(24)
  expect(pending).toHaveLength(24)
  expect(JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands).toEqual([])

  for (const item of pending) item.deferred.resolve(liveHandle(f.handles, item.signal))
  const settled = await Promise.all(results)
  const running = settled.filter((result) => result.errorCode === undefined)
  const limited = settled.filter(
    (result) => result.errorCode === 'LOCAL_COMMAND_BACKGROUND_LIMIT',
  )
  expect(running).toHaveLength(24)
  expect(limited).toHaveLength(6)
  expect(f.runner.start).toHaveBeenCalledTimes(24)
  expect(new Set(running.map((result) => JSON.parse(result.content).jobId)).size).toBe(24)
  for (const result of running) expect(JSON.parse(result.content)).toMatchObject({ status: 'running' })
  for (const result of limited) {
    expect(result).not.toHaveProperty('jobId')
    expect(result.content).toMatch(/too many background local commands are already running/i)
  }
  const listed = JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands
  expect(listed).toHaveLength(24)
  expect(listed.every((item) => item.running)).toBe(true)
  await f.owner.close()
})

it('releases reserved capacity when runner.start throws or refuses to start', async () => {
  const refusal = {
    errorCode: 'LOCAL_COMMAND_NOT_AUTHORIZED',
    content: 'Local command access expired.',
  }
  const f = setup({
    start: ({ request, signal, handles }) => {
      if (request.command === 'throws') throw Error('fixture start failure')
      if (request.command === 'refuses') return resolvedHandle(refusal)
      return liveHandle(handles, signal)
    },
  })
  for (let index = 0; index < 23; index += 1)
    expect((await startBackground(f, `job-${index}`, `job-${index}`)).errorCode).toBeUndefined()
  expect(f.runner.start).toHaveBeenCalledTimes(23)

  const thrown = await startBackground(f, 'throws', 'throws')
  expect(thrown).toEqual({
    errorCode: 'COMMAND_START_FAILED',
    content: 'Could not start the local shell.',
  })
  expect(f.runner.start).toHaveBeenCalledTimes(24)

  const refused = await startBackground(f, 'refuses', 'refuses')
  expect(refused).toEqual(refusal)
  expect(f.runner.start).toHaveBeenCalledTimes(25)

  const twentyFourth = await startBackground(f, 'job-23', 'job-23')
  expect(JSON.parse(twentyFourth.content)).toMatchObject({ status: 'running' })
  expect(f.runner.start).toHaveBeenCalledTimes(26)
  expect(
    JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands.filter(
      (item) => item.running,
    ),
  ).toHaveLength(24)

  const limited = await startBackground(f, 'overflow', 'overflow')
  expect(limited.errorCode).toBe('LOCAL_COMMAND_BACKGROUND_LIMIT')
  expect(f.runner.start).toHaveBeenCalledTimes(26)
  await f.owner.close()
})

it('releases reserved capacity when a background command finishes immediately before attach', async () => {
  const f = setup({
    start: ({ request, signal, handles }) => {
      if (request.command === 'quick') {
        const item = handleFixture({
          stdout: 'quick\n',
          stderr: '',
          exitCode: null,
          truncated: false,
        })
        item.finish(0)
        return item.handle
      }
      return liveHandle(handles, signal)
    },
  })
  for (let index = 0; index < 23; index += 1)
    expect((await startBackground(f, `job-${index}`, `job-${index}`)).errorCode).toBeUndefined()

  const quick = await startBackground(f, 'quick', 'quick')
  expect(quick.errorCode).toBeUndefined()
  expect(JSON.parse(quick.content)).toMatchObject({ stdout: 'quick\n', exitCode: 0 })
  expect(quick.content).not.toContain('jobId')
  expect(f.runner.start).toHaveBeenCalledTimes(24)
  expect(JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands).toHaveLength(
    23,
  )

  const twentyFourth = await startBackground(f, 'job-23', 'job-23')
  expect(JSON.parse(twentyFourth.content)).toMatchObject({ status: 'running' })
  expect(f.runner.start).toHaveBeenCalledTimes(25)
  expect(
    JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands.filter(
      (item) => item.running,
    ),
  ).toHaveLength(24)
  const limited = await startBackground(f, 'overflow', 'overflow')
  expect(limited.errorCode).toBe('LOCAL_COMMAND_BACKGROUND_LIMIT')
  expect(f.runner.start).toHaveBeenCalledTimes(25)
  await f.owner.close()
})

it('stops a late handle without creating a job when the host closes during start', async () => {
  const deferred = Promise.withResolvers()
  const f = setup({
    start: ({ request, signal, handles }) => {
      if (request.command === 'slow-start') return deferred.promise
      return liveHandle(handles, signal)
    },
  })
  for (let index = 0; index < 23; index += 1)
    expect((await startBackground(f, `job-${index}`, `job-${index}`)).errorCode).toBeUndefined()
  const pending = startBackground(f, 'slow-start', 'slow-start')
  await expect.poll(() => f.runner.start.mock.calls.length).toBe(24)
  expect(f.handles).toHaveLength(23)

  // The in-flight reservation already occupies the last slot.
  const overflow = await startBackground(f, 'overflow', 'overflow')
  expect(overflow.errorCode).toBe('LOCAL_COMMAND_BACKGROUND_LIMIT')
  expect(f.runner.start).toHaveBeenCalledTimes(24)

  await f.owner.close()
  const late = handleFixture()
  deferred.resolve(late.handle)
  const result = await pending
  expect(result.errorCode).toBe('COMMAND_STOPPED')
  expect(JSON.parse(result.content)).toMatchObject({ status: 'stopped' })
  expect(result.content).not.toContain('jobId')
  expect(late.stop).toHaveBeenCalledTimes(1)
  expect(late.stop).toHaveBeenCalledWith('stopped')
  const listed = JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands
  expect(listed.filter((item) => item.running)).toEqual([])
  expect(listed.some((item) => item.command === 'slow-start')).toBe(false)

  const afterClose = await startBackground(f, 'after-close', 'after-close')
  expect(afterClose.errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
  expect(f.runner.start).toHaveBeenCalledTimes(24)
})

it('stops in-flight starts and clears reservations when the host lifetime aborts', async () => {
  const deferred = Promise.withResolvers()
  const f = setup({
    start: ({ request, signal, handles }) => {
      if (request.command === 'slow-start') return deferred.promise
      return liveHandle(handles, signal)
    },
  })
  const existing = await startBackground(f, 'existing', 'existing')
  expect(JSON.parse(existing.content)).toMatchObject({ status: 'running' })
  const pending = startBackground(f, 'slow-start', 'slow-start')
  await expect.poll(() => f.runner.start.mock.calls.length).toBe(2)

  f.lifetime.abort()
  const late = handleFixture()
  deferred.resolve(late.handle)
  const result = await pending
  expect(result.errorCode).toBe('COMMAND_STOPPED')
  expect(result.content).not.toContain('jobId')
  expect(late.stop).toHaveBeenCalledExactlyOnceWith('stopped')
  await f.owner.close()
  const listed = JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands
  expect(listed.filter((item) => item.running)).toEqual([])
  expect(listed.some((item) => item.command === 'slow-start')).toBe(false)
})

it('keeps the truthful timeout fallback when foreground promotion has no background capacity', async () => {
  const f = setup()
  for (let index = 0; index < 24; index += 1)
    expect((await startBackground(f, `job-${index}`, `job-${index}`)).errorCode).toBeUndefined()
  const args = { command: 'foreground-slow', timeoutMs: 10 }
  const ctx = { ...f.ctx, callId: 'foreground-slow' }
  expect(await f.decide('run_local_command', args, ctx)).toBe('allow')
  const result = await f.tools.run_local_command.execute(args, ctx)
  expect(result.errorCode).toBe('TOOL_TIMEOUT')
  expect(result.errorCode).not.toBe('LOCAL_COMMAND_BACKGROUND_LIMIT')
  expect(JSON.parse(result.content)).toMatchObject({ status: 'timed-out', timeoutMs: 10 })
  expect(f.runner.start).toHaveBeenCalledTimes(25)
  expect(f.handles).toHaveLength(25)
  expect(f.handles[24].stop).toHaveBeenCalledExactlyOnceWith('timeout', 10)
  const listed = JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands
  expect(listed).toHaveLength(24)
  expect(listed.filter((item) => item.running)).toHaveLength(24)
  expect(listed.some((item) => item.command === 'foreground-slow')).toBe(false)
  await f.owner.close()
})

it('keeps the original launch time when a foreground command is promoted to a background job', async () => {
  let time = Date.UTC(2026, 0, 1, 0, 0, 0)
  vi.spyOn(Date, 'now').mockImplementation(() => time)
  const launchTimes = []
  const f = setup({
    start: ({ signal, handles }) => {
      launchTimes.push(Date.now())
      return liveHandle(handles, signal)
    },
  })
  const args = { command: 'slow-build', timeoutMs: 25 }
  expect(await f.decide('run_local_command', args)).toBe('allow')
  const launchedAt = time
  const pending = f.tools.run_local_command.execute(args, f.ctx)
  // The runner is invoked before execute yields control back to this test.
  expect(f.handles).toHaveLength(1)
  expect(launchTimes).toEqual([launchedAt])
  // The foreground wait runs for five seconds before promotion.
  time = launchedAt + 5_000
  const payload = JSON.parse((await pending).content)
  expect(payload).toMatchObject({ status: 'running', timeoutMs: 25 })
  expect(payload.jobId).toMatch(/^[0-9a-f]{32}$/)
  expect(f.handles[0].stop).not.toHaveBeenCalled()

  const promoted = JSON.parse(
    f.tools.check_local_command.execute({ id: payload.jobId }, f.ctx).content,
  )
  expect(promoted).toMatchObject({
    id: payload.jobId,
    status: 'running',
    running: true,
    startedAt: new Date(launchedAt).toISOString(),
    durationMs: 5_000,
  })

  // 1.5 seconds of background runtime after the promotion add to the wait.
  time = launchedAt + 6_500
  f.handles[0].finish(0)
  await Promise.resolve()
  const finished = JSON.parse(
    f.tools.check_local_command.execute({ id: payload.jobId }, f.ctx).content,
  )
  expect(finished).toMatchObject({
    id: payload.jobId,
    status: 'completed',
    running: false,
    startedAt: new Date(launchedAt).toISOString(),
    durationMs: 6_500,
  })
  await f.owner.close()
})

it('stamps an immediate background job at launch rather than at attach', async () => {
  let time = Date.UTC(2026, 0, 1, 1, 0, 0)
  vi.spyOn(Date, 'now').mockImplementation(() => time)
  const launchTimes = []
  const f = setup({
    start: ({ signal, handles }) => {
      launchTimes.push(Date.now())
      // Handing back the live handle takes 40 ms after the launch call.
      time += 40
      return liveHandle(handles, signal)
    },
  })
  const launchedAt = time
  const started = await startBackground(f, 'long-job', 'long-job')
  expect(JSON.parse(started.content)).toMatchObject({ status: 'running' })
  expect(launchTimes).toEqual([launchedAt])
  expect(time).toBe(launchedAt + 40)

  let listed = JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands
  expect(listed).toMatchObject([
    {
      command: 'long-job',
      status: 'running',
      running: true,
      startedAt: new Date(launchedAt).toISOString(),
      durationMs: 40,
    },
  ])

  time = launchedAt + 1_500
  f.handles[0].finish(0)
  await Promise.resolve()
  listed = JSON.parse(f.tools.check_local_command.execute({}, f.ctx).content).commands
  expect(listed).toMatchObject([
    {
      command: 'long-job',
      status: 'completed',
      running: false,
      exitCode: 0,
      startedAt: new Date(launchedAt).toISOString(),
      durationMs: 1_500,
    },
  ])
  await f.owner.close()
})

it('emits owner-bound background transitions and reads the output only on demand', async () => {
  const updates = []
  const f = setup({ onLocalCommands: (sessionId, birth, rows) => updates.push({sessionId,birth,rows}) })
  try {
    const [one,two] = await Promise.all(['first','second'].map(async id =>
      JSON.parse((await startBackground(f, 'same command', id)).content).jobId))
    expect(one).not.toBe(two)
    expect(updates).toHaveLength(2)
    expect(updates[1]).toMatchObject({sessionId:f.id,birth:f.birth,rows:[{status:'running'},{status:'running'}]})
    expect(JSON.stringify(updates)).not.toContain('partial')
    expect(f.owner.localActivity('other',f.birth)).toEqual([])
    expect(f.owner.localDetails(f.id,'other',one)).toBeNull()
    f.handles[0].emit('tail only')
    expect(f.owner.localDetails(f.id,f.birth,one).stdout.tail).toContain('tail only')
    f.handles[0].finish(7)
    await vi.waitFor(() => expect(updates.at(-1).rows.find(r=>r.id===one)).toMatchObject({
      status:'failed', exitCode:7,
    }))
    await f.owner.stopOwner(f.id,f.birth)
    expect(updates.some(n=>n.rows.some(r=>r.id===two && r.status==='stopping'))).toBe(true)
    expect(updates.at(-1).rows.find(r=>r.id===two).status).toBe('stopped')
    expect(JSON.stringify(updates)).not.toContain('tail only')
  } finally { await f.owner.close() }
})
