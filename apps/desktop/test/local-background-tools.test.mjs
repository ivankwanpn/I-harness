import { expect, it, vi } from 'vitest'
import { windowApprovals } from '../src/window-approvals.mjs'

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

function setup() {
  const lifetime = new AbortController()
  const handles = []
  const runner = {
    shell: 'powershell',
    run: vi.fn(),
    start: vi.fn(async (_request, signal) => {
      const item = handleFixture()
      handles.push(item)
      signal.addEventListener('abort', () => void item.stop('cancelled'), { once: true })
      return item.handle
    }),
  }
  const owner = windowApprovals({ scope: 'workspace-fixture', runner, lifetime: lifetime.signal })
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
