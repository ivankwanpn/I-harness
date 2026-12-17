import { expect, it, vi } from 'vitest'
import { windowApprovals } from '../src/window-approvals.mjs'

function makeHandle({ gated = false } = {}) {
  const done = Promise.withResolvers()
  const gate = gated ? Promise.withResolvers() : undefined
  let state = { stdout: 'partial\n', stderr: '', exitCode: null, truncated: false }
  let finished = false
  const stop = vi.fn(async (reason = 'stopped', timeoutMs) => {
    if (gate) await gate.promise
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
    stop,
    finish(exitCode = 0) {
      if (finished) return
      finished = true
      state = { ...state, exitCode }
      done.resolve({ content: JSON.stringify(state) })
    },
    release() {
      gate?.resolve()
    },
  }
}

function setup({ gated = () => false, start } = {}) {
  const lifetime = new AbortController()
  const handles = []
  const runner = {
    shell: 'powershell',
    run: vi.fn(),
    start: vi.fn(async (request) => {
      if (start) return start({ request, handles })
      const item = makeHandle({
        gated: typeof gated === 'function' ? gated(request, handles.length) : gated,
      })
      handles.push(item)
      return item.handle
    }),
  }
  const owner = windowApprovals({ scope: 'workspace-fixture', runner, lifetime: lifetime.signal })
  return { lifetime, owner, runner, handles }
}

function bind(f, id, birth) {
  const grant = f.owner.current(id, birth)
  const turn = new AbortController()
  const ctx = {
    sessionId: id,
    inputId: 'input-' + id,
    start: 2,
    request: 3,
    callId: 'command',
    signal: turn.signal,
  }
  const source = { birth, proposalRef: null, policy: 'full-access' }
  const audit = vi.fn(async () => {})
  const decide = (name, args, callCtx = ctx) =>
    f.owner.decide({
      call: { name, id: callCtx.callId, argumentsJson: JSON.stringify(args) },
      ctx: callCtx,
      original: callCtx,
      effect: name === 'check_local_command' ? 'read' : 'execute',
      source,
      grant,
      audit,
    })
  const tools = Object.fromEntries(
    f.owner.localTools(id, birth).map((tool) => [tool.definition.name, tool]),
  )
  const run = async (name, args, callId = name) => {
    const callCtx = { ...ctx, callId }
    const decision = await decide(name, args, callCtx)
    if (decision !== 'allow') return { decision }
    const result = await tools[name].execute(args, callCtx)
    return { decision, result }
  }
  const start = (command, callId = command) =>
    run('run_local_command', { command, run_in_background: true }, callId)
  const list = () => JSON.parse(tools.check_local_command.execute({}, ctx).content).commands
  return { id, birth, grant, turn, ctx, source, audit, decide, tools, run, start, list }
}

it('stops promoted and immediate background jobs when full access is withdrawn', async () => {
  const f = setup()
  const id = 'session-a'
  const birth = 'a'.repeat(64)
  f.owner.select(id, { policy: 'full-access', birth })
  const actor = bind(f, id, birth)
  const oldGrant = actor.grant
  expect(oldGrant).toMatchObject({ policy: 'full-access', birth })

  const immediate = JSON.parse((await actor.start('immediate-job')).result.content)
  expect(immediate).toMatchObject({ status: 'running' })
  expect(f.handles[0].stop).not.toHaveBeenCalled()

  const promoted = JSON.parse(
    (await actor.run('run_local_command', { command: 'promoted-job', timeoutMs: 5 })).result.content,
  )
  expect(promoted).toMatchObject({ status: 'running', timeoutMs: 5 })
  expect(f.handles[1].stop).not.toHaveBeenCalled()
  expect(actor.list().filter((job) => job.running)).toHaveLength(2)

  const revoking = f.owner.select(id, { policy: 'ask-all', birth })
  expect(revoking).toBeInstanceOf(Promise)
  expect(f.owner.current(id, birth)).toMatchObject({ policy: 'ask-all' })
  expect(f.owner.current(id, birth)).not.toBe(oldGrant)
  // Stops begin synchronously during select, exactly once per job.
  expect(f.handles[0].stop).toHaveBeenCalledExactlyOnceWith('stopped')
  expect(f.handles[1].stop).toHaveBeenCalledExactlyOnceWith('stopped')
  expect(await actor.decide('run_local_command', { command: 'late', run_in_background: true })).toBe('deny')

  await revoking
  await f.owner.whenStopped()
  expect(f.handles[0].stop).toHaveBeenCalledTimes(1)
  expect(f.handles[1].stop).toHaveBeenCalledTimes(1)
  const listed = actor.list()
  expect(listed).toHaveLength(2)
  expect(
    listed.every((job) => job.running === false && job.status === 'stopped' && job.errorCode === 'COMMAND_STOPPED'),
  ).toBe(true)
  expect(listed.find((job) => job.id === promoted.jobId)).toMatchObject({
    status: 'stopped',
    timeoutMs: 5,
    running: false,
  })

  // Selecting the same non-full policy again is idempotent.
  expect(f.owner.select(id, { policy: 'ask-all', birth })).toBeUndefined()
  await f.owner.whenStopped()
  expect(f.handles[0].stop).toHaveBeenCalledTimes(1)
  expect(f.handles[1].stop).toHaveBeenCalledTimes(1)
  await f.owner.close()
})

it('keeps jobs across same-birth full-access revisions and stops old births without touching the new grant', async () => {
  const f = setup({ gated: (request) => request.command.startsWith('old-') })
  const id = 'session-a'
  const birthA = 'a'.repeat(64)
  const birthB = 'b'.repeat(64)
  f.owner.select(id, { policy: 'full-access', birth: birthA })
  const first = bind(f, id, birthA)
  await first.start('old-1', 'old-1')

  // A new selection revision for the same birth keeps full access active.
  expect(f.owner.select(id, { policy: 'full-access', birth: birthA })).toBeUndefined()
  expect(f.owner.current(id, birthA)).not.toBe(first.grant)
  expect(f.owner.current(id, birthA)?.policy).toBe('full-access')
  expect(f.handles[0].stop).not.toHaveBeenCalled()
  expect(await first.decide('run_local_command', { command: 'stale', run_in_background: true })).toBe('deny')
  const second = bind(f, id, birthA)
  expect((await second.start('old-2', 'old-2')).result.errorCode).toBeUndefined()
  expect(f.handles[1].stop).not.toHaveBeenCalled()

  // Replacing the full grant with a new birth revokes the old owner only.
  const replacing = f.owner.select(id, { policy: 'full-access', birth: birthB })
  expect(replacing).toBeInstanceOf(Promise)
  expect(f.handles[0].stop).toHaveBeenCalledExactlyOnceWith('stopped')
  expect(f.handles[1].stop).toHaveBeenCalledExactlyOnceWith('stopped')
  expect(f.owner.current(id, birthA)).toBeUndefined()
  expect(f.owner.current(id, birthB)).toMatchObject({ policy: 'full-access' })

  // Old stops are still in flight. Work under the new grant must survive.
  const newer = bind(f, id, birthB)
  const fresh = await newer.start('new-1', 'new-1')
  expect(fresh.decision).toBe('allow')
  const freshPayload = JSON.parse(fresh.result.content)
  expect(freshPayload).toMatchObject({ status: 'running' })
  expect(f.handles[2].stop).not.toHaveBeenCalled()

  f.handles[0].release()
  f.handles[1].release()
  await replacing
  await f.owner.whenStopped()
  expect(f.handles[0].stop).toHaveBeenCalledTimes(1)
  expect(f.handles[1].stop).toHaveBeenCalledTimes(1)
  expect(f.handles[2].stop).not.toHaveBeenCalled()
  expect(newer.list()).toMatchObject([
    { id: freshPayload.jobId, status: 'running', running: true },
  ])
  expect(first.list().filter((job) => job.running)).toEqual([])
  expect(first.list().map((job) => job.status)).toEqual(['stopped', 'stopped'])
  await f.owner.close()
})

it('stops only the exact session birth and never stops unrelated jobs on non-full switches', async () => {
  const f = setup()
  const sessionA = 'session-a'
  const sessionB = 'session-b'
  const birthA = 'a'.repeat(64)
  const birthB = 'b'.repeat(64)
  f.owner.select(sessionA, { policy: 'full-access', birth: birthA })
  const a = bind(f, sessionA, birthA)
  await a.start('a-1', 'a-1')
  f.owner.select(sessionB, { policy: 'full-access', birth: birthA })
  const b = bind(f, sessionB, birthA)
  const bPayload = JSON.parse((await b.start('b-1', 'b-1')).result.content)
  expect(f.handles).toHaveLength(2)

  // Switching between non-full modes on a session without a full grant stops nothing.
  expect(f.owner.select('session-c', { policy: 'ask-all', birth: 'c'.repeat(64) })).toBeUndefined()
  expect(f.owner.select('session-c', { policy: 'scoped', birth: 'c'.repeat(64) })).toBeUndefined()
  expect(f.owner.select('session-c', { policy: 'ask-changes', birth: 'c'.repeat(64) })).toBeUndefined()
  expect(f.owner.current('session-c', 'c'.repeat(64))).toMatchObject({ policy: 'ask-changes' })
  expect(f.handles[0].stop).not.toHaveBeenCalled()
  expect(f.handles[1].stop).not.toHaveBeenCalled()

  // Revoking session-a stops its jobs only, not session-b with the same birth.
  const revoking = f.owner.select(sessionA, { policy: 'scoped', birth: birthA })
  await revoking
  expect(f.handles[0].stop).toHaveBeenCalledExactlyOnceWith('stopped')
  expect(f.handles[1].stop).not.toHaveBeenCalled()
  expect(f.owner.current(sessionA, birthA)).toMatchObject({ policy: 'scoped' })
  expect(f.owner.current(sessionB, birthA)).toMatchObject({ policy: 'full-access' })
  expect(b.list()).toMatchObject([{ id: bPayload.jobId, status: 'running', running: true }])

  // More non-full switches for session-a do not trigger another stop.
  expect(f.owner.select(sessionA, { policy: 'ask-all', birth: birthA })).toBeUndefined()
  expect(f.owner.select(sessionA, { policy: 'ask-changes', birth: birthA })).toBeUndefined()
  expect(f.handles[0].stop).toHaveBeenCalledTimes(1)
  expect(f.handles[1].stop).not.toHaveBeenCalled()

  // A later full grant under another birth stops only its own birth's jobs.
  f.owner.select(sessionA, { policy: 'full-access', birth: birthB })
  const c = bind(f, sessionA, birthB)
  await c.start('c-1', 'c-1')
  const revokingB = f.owner.select(sessionA, { policy: 'ask-all', birth: birthB })
  await revokingB
  expect(f.handles[2].stop).toHaveBeenCalledExactlyOnceWith('stopped')
  expect(f.handles[0].stop).toHaveBeenCalledTimes(1)
  expect(f.handles[1].stop).not.toHaveBeenCalled()
  expect(b.list()).toMatchObject([{ id: bPayload.jobId, status: 'running', running: true }])
  await f.owner.close()
  expect(f.handles[0].stop).toHaveBeenCalledTimes(1)
  expect(f.handles[1].stop).toHaveBeenCalledTimes(1)
  expect(f.handles[2].stop).toHaveBeenCalledTimes(1)
})

it('handles rapid policy changes and re-grants while an earlier stop is still in flight', async () => {
  const f = setup({ gated: (request) => request.command === 'old' })
  const id = 'session-a'
  const birth = 'a'.repeat(64)
  f.owner.select(id, { policy: 'full-access', birth })
  const first = bind(f, id, birth)
  const oldJob = JSON.parse((await first.start('old', 'old')).result.content)
  expect(oldJob.status).toBe('running')

  const revoking = f.owner.select(id, { policy: 'ask-all', birth })
  expect(f.handles[0].stop).toHaveBeenCalledExactlyOnceWith('stopped')
  // Rapid non-full selections do not queue another stop.
  expect(f.owner.select(id, { policy: 'ask-all', birth })).toBeUndefined()
  expect(f.owner.select(id, { policy: 'scoped', birth })).toBeUndefined()
  expect(f.owner.select(id, { policy: 'ask-changes', birth })).toBeUndefined()
  expect(f.handles[0].stop).toHaveBeenCalledTimes(1)

  // Re-grant full access for the same birth before the old stop finishes.
  expect(f.owner.select(id, { policy: 'full-access', birth })).toBeUndefined()
  const regranted = bind(f, id, birth)
  const fresh = JSON.parse((await regranted.start('fresh', 'fresh')).result.content)
  expect(fresh.status).toBe('running')
  expect(f.handles[1].stop).not.toHaveBeenCalled()

  f.handles[0].release()
  await revoking
  await f.owner.whenStopped()
  expect(f.handles[0].stop).toHaveBeenCalledTimes(1)
  expect(f.handles[1].stop).not.toHaveBeenCalled()
  const listed = regranted.list()
  expect(listed.find((job) => job.id === oldJob.jobId)).toMatchObject({
    status: 'stopped',
    running: false,
  })
  expect(listed.find((job) => job.id === fresh.jobId)).toMatchObject({
    status: 'running',
    running: true,
  })
  // The previous receipt still belongs to the old grant object.
  expect(await first.decide('run_local_command', { command: 'late', run_in_background: true })).toBe('deny')

  // A later revocation stops the job that survived the first cleanup, once.
  const secondRevoking = f.owner.select(id, { policy: 'ask-all', birth })
  await secondRevoking
  await f.owner.whenStopped()
  expect(f.handles[1].stop).toHaveBeenCalledExactlyOnceWith('stopped')
  expect(f.handles[0].stop).toHaveBeenCalledTimes(1)
  expect(regranted.list().every((job) => !job.running)).toBe(true)
  await f.owner.close()
})

it('releases background capacity only after revoked jobs finish stopping', async () => {
  const f = setup({ gated: (request) => request.command.startsWith('old-') })
  const id = 'session-a'
  const birth = 'a'.repeat(64)
  f.owner.select(id, { policy: 'full-access', birth })
  const first = bind(f, id, birth)
  for (let index = 0; index < 24; index += 1) {
    const started = await first.start(`old-${index}`, `old-${index}`)
    expect(started.decision).toBe('allow')
    expect(JSON.parse(started.result.content)).toMatchObject({ status: 'running' })
  }
  expect(f.runner.start).toHaveBeenCalledTimes(24)
  const limited = await first.start('old-overflow', 'old-overflow')
  expect(limited.result.errorCode).toBe('LOCAL_COMMAND_BACKGROUND_LIMIT')
  expect(f.runner.start).toHaveBeenCalledTimes(24)

  const revoking = f.owner.select(id, { policy: 'ask-all', birth })
  for (const item of f.handles) expect(item.stop).toHaveBeenCalledExactlyOnceWith('stopped')
  // The old processes are still stopping, so their slots are not reusable yet.
  f.owner.select(id, { policy: 'full-access', birth })
  const regranted = bind(f, id, birth)
  const blocked = await regranted.start('fresh-0', 'fresh-0')
  expect(blocked.decision).toBe('allow')
  expect(blocked.result.errorCode).toBe('LOCAL_COMMAND_BACKGROUND_LIMIT')
  expect(f.runner.start).toHaveBeenCalledTimes(24)
  expect(first.list().every((job) => job.running)).toBe(true)

  for (const item of f.handles) item.release()
  await revoking
  await f.owner.whenStopped()
  const stopped = first.list()
  expect(stopped).toHaveLength(24)
  expect(stopped.every((job) => job.running === false && job.status === 'stopped')).toBe(true)

  const fresh = await regranted.start('fresh-1', 'fresh-1')
  expect(fresh.decision).toBe('allow')
  expect(JSON.parse(fresh.result.content)).toMatchObject({ status: 'running' })
  expect(f.runner.start).toHaveBeenCalledTimes(25)
  expect(regranted.list().filter((job) => job.running)).toHaveLength(1)
  await f.owner.close()
})

it('treats an absent or unusable selection as withdrawal and lets close await pending stops once', async () => {
  const f = setup({ gated: (request) => request.command === 'pending' })
  const id = 'session-a'
  const birth = 'a'.repeat(64)
  f.owner.select(id, { policy: 'full-access', birth })
  const actor = bind(f, id, birth)
  await actor.start('first', 'first')
  const revoking = f.owner.select(id, null)
  expect(revoking).toBeInstanceOf(Promise)
  expect(f.owner.current(id, birth)).toBeUndefined()
  expect(f.handles[0].stop).toHaveBeenCalledExactlyOnceWith('stopped')
  await revoking
  expect(f.handles[0].stop).toHaveBeenCalledTimes(1)
  expect(actor.list()).toMatchObject([{ status: 'stopped', running: false }])

  // A missing birth withdraws instead of leaving a prior full grant behind.
  f.owner.select(id, { policy: 'full-access', birth })
  const again = bind(f, id, birth)
  await again.start('second', 'second')
  const cleared = f.owner.select(id, { policy: 'ask-all' })
  expect(cleared).toBeInstanceOf(Promise)
  expect(f.owner.current(id, birth)).toBeUndefined()
  expect(f.owner.current(id, 'b'.repeat(64))).toBeUndefined()
  await cleared
  expect(f.handles[1].stop).toHaveBeenCalledExactlyOnceWith('stopped')

  // Closing while an owner stop is still pending shares that single stop.
  f.owner.select(id, { policy: 'full-access', birth })
  const third = bind(f, id, birth)
  const pendingPayload = JSON.parse((await third.start('pending', 'pending')).result.content)
  const pending = f.owner.select(id, { policy: 'ask-all', birth })
  expect(f.handles[2].stop).toHaveBeenCalledExactlyOnceWith('stopped')
  const closing = f.owner.close()
  expect(f.handles[2].stop).toHaveBeenCalledTimes(1)
  f.handles[2].release()
  await Promise.all([pending, closing])
  expect(f.handles[2].stop).toHaveBeenCalledTimes(1)
  expect(third.list().find((job) => job.id === pendingPayload.jobId)).toMatchObject({
    status: 'stopped',
    running: false,
  })
})

it('stops background jobs when the host lifetime aborts without double-stopping pending revocations', async () => {
  const f = setup({ gated: (request) => request.command === 'pending' })
  const id = 'session-a'
  const birth = 'a'.repeat(64)
  f.owner.select(id, { policy: 'full-access', birth })
  const actor = bind(f, id, birth)
  await actor.start('ordinary', 'ordinary')
  await actor.start('pending', 'pending')
  const revoking = f.owner.select(id, { policy: 'ask-all', birth })
  expect(f.handles[0].stop).toHaveBeenCalledExactlyOnceWith('stopped')
  expect(f.handles[1].stop).toHaveBeenCalledExactlyOnceWith('stopped')

  f.lifetime.abort()
  expect(f.owner.current(id, birth)).toBeUndefined()
  const closing = f.owner.close()
  for (const item of f.handles) item.release()
  await Promise.all([revoking, closing])
  await f.owner.whenStopped()
  expect(f.handles[0].stop).toHaveBeenCalledTimes(1)
  expect(f.handles[1].stop).toHaveBeenCalledTimes(1)
  expect(actor.list()).toHaveLength(2)
  expect(actor.list().every((job) => job.status === 'stopped' && !job.running)).toBe(true)
})

it('shares one handle stop between stop_local_command and a concurrent revocation', async () => {
  const f = setup({ gated: (request) => request.command === 'shared' })
  const id = 'session-a'
  const birth = 'a'.repeat(64)
  f.owner.select(id, { policy: 'full-access', birth })
  const actor = bind(f, id, birth)
  const started = JSON.parse((await actor.start('shared', 'shared')).result.content)
  const stopArgs = { id: started.jobId }
  const stopCtx = { ...actor.ctx, callId: 'stop' }
  expect(await actor.decide('stop_local_command', stopArgs, stopCtx)).toBe('allow')
  const toolStopping = actor.tools.stop_local_command.execute(stopArgs, stopCtx)
  await expect.poll(() => f.handles[0].stop.mock.calls.length).toBe(1)

  const revoking = f.owner.select(id, { policy: 'ask-all', birth })
  expect(f.handles[0].stop).toHaveBeenCalledTimes(1)
  expect(
    await actor.decide('stop_local_command', stopArgs, { ...stopCtx, callId: 'stop-late' }),
  ).toBe('deny')
  f.handles[0].release()
  const [stopped] = await Promise.all([toolStopping, revoking])
  expect(JSON.parse(stopped.content)).toMatchObject({
    id: started.jobId,
    status: 'stopped',
    running: false,
  })
  await f.owner.whenStopped()
  expect(f.handles[0].stop).toHaveBeenCalledTimes(1)
  await f.owner.close()
})

it('does not promote a foreground command whose full access was withdrawn during its wait', async () => {
  const f = setup()
  const id = 'session-a'
  const birth = 'a'.repeat(64)
  f.owner.select(id, { policy: 'full-access', birth })
  const actor = bind(f, id, birth)
  const args = { command: 'foreground-slow', timeoutMs: 25 }
  const callCtx = { ...actor.ctx, callId: 'foreground' }
  expect(await actor.decide('run_local_command', args, callCtx)).toBe('allow')
  const pending = actor.tools.run_local_command.execute(args, callCtx)
  await expect.poll(() => f.handles.length).toBe(1)

  const revoking = f.owner.select(id, { policy: 'ask-all', birth })
  await revoking
  const result = await pending
  expect(result).toMatchObject({ errorCode: 'COMMAND_STOPPED' })
  expect(JSON.parse(result.content)).toMatchObject({ status: 'stopped', cleanup: 'terminated' })
  expect(result.content).not.toContain('jobId')
  expect(f.handles[0].stop).toHaveBeenCalledExactlyOnceWith('stopped')
  expect(actor.list()).toEqual([])
  await f.owner.close()
})

it('does not promote an old foreground command after revoke and same-birth regrant during its wait', async () => {
  const f = setup()
  const id = 'session-a'
  const birth = 'a'.repeat(64)
  f.owner.select(id, { policy: 'full-access', birth })
  const actor = bind(f, id, birth)
  const args = { command: 'foreground-slow', timeoutMs: 20 }
  const callCtx = { ...actor.ctx, callId: 'foreground' }
  expect(await actor.decide('run_local_command', args, callCtx)).toBe('allow')
  const pending = actor.tools.run_local_command.execute(args, callCtx)
  await expect.poll(() => f.handles.length).toBe(1)

  // Withdraw full access and immediately grant it again for the same birth.
  const revoking = f.owner.select(id, { policy: 'ask-all', birth })
  expect(revoking).toBeInstanceOf(Promise)
  await revoking
  expect(f.owner.select(id, { policy: 'full-access', birth })).toBeUndefined()
  const regranted = bind(f, id, birth)
  expect(f.owner.current(id, birth)).toMatchObject({ policy: 'full-access' })
  expect(regranted.grant).not.toBe(actor.grant)
  expect(f.handles[0].stop).not.toHaveBeenCalled()

  const result = await pending
  expect(result).toMatchObject({ errorCode: 'COMMAND_STOPPED' })
  const payload = JSON.parse(result.content)
  expect(payload).toMatchObject({ status: 'stopped', cleanup: 'terminated' })
  expect(payload).not.toHaveProperty('jobId')
  expect(result.content).not.toContain('jobId')
  expect(f.handles[0].stop).toHaveBeenCalledExactlyOnceWith('stopped')
  expect(actor.list()).toEqual([])
  expect(regranted.list()).toEqual([])
  await f.owner.close()
  expect(f.handles[0].stop).toHaveBeenCalledTimes(1)
})

it('still promotes when only a same-birth full-access revision rotation happens during the wait', async () => {
  const f = setup()
  const id = 'session-a'
  const birth = 'a'.repeat(64)
  f.owner.select(id, { policy: 'full-access', birth })
  const actor = bind(f, id, birth)
  const args = { command: 'foreground-slow', timeoutMs: 20 }
  const callCtx = { ...actor.ctx, callId: 'foreground' }
  expect(await actor.decide('run_local_command', args, callCtx)).toBe('allow')
  const pending = actor.tools.run_local_command.execute(args, callCtx)
  await expect.poll(() => f.handles.length).toBe(1)

  // A new selection revision for the same birth keeps full access active.
  expect(f.owner.select(id, { policy: 'full-access', birth })).toBeUndefined()
  const rotated = bind(f, id, birth)
  expect(rotated.grant).not.toBe(actor.grant)
  expect(f.handles[0].stop).not.toHaveBeenCalled()

  const payload = JSON.parse((await pending).content)
  expect(payload).toMatchObject({ status: 'running', timeoutMs: 20 })
  expect(payload.jobId).toMatch(/^[0-9a-f]{32}$/)
  expect(f.handles[0].stop).not.toHaveBeenCalled()
  expect(rotated.list()).toMatchObject([
    { id: payload.jobId, status: 'running', running: true, timeoutMs: 20 },
  ])
  await f.owner.close()
  expect(f.handles[0].stop).toHaveBeenCalledExactlyOnceWith('stopped')
})

it('refuses a background command approved before revocation and cancels an in-flight start once', async () => {
  const deferred = Promise.withResolvers()
  const f = setup({
    start: ({ request, handles }) => {
      if (request.command === 'slow-start') return deferred.promise
      const item = makeHandle()
      handles.push(item)
      return item.handle
    },
  })
  const id = 'session-a'
  const birth = 'a'.repeat(64)
  f.owner.select(id, { policy: 'full-access', birth })
  const actor = bind(f, id, birth)

  // Approved while full access was active, but dispatched only after withdrawal.
  const staleArgs = { command: 'stale', run_in_background: true }
  const staleCtx = { ...actor.ctx, callId: 'stale' }
  expect(await actor.decide('run_local_command', staleArgs, staleCtx)).toBe('allow')

  // A background start that is still waiting for its handle holds a reservation.
  const slowArgs = { command: 'slow-start', run_in_background: true }
  const slowCtx = { ...actor.ctx, callId: 'slow-start' }
  expect(await actor.decide('run_local_command', slowArgs, slowCtx)).toBe('allow')
  const inFlight = actor.tools.run_local_command.execute(slowArgs, slowCtx)
  await expect.poll(() => f.runner.start.mock.calls.length).toBe(1)

  const revoking = f.owner.select(id, { policy: 'ask-all', birth })
  await revoking
  // The old receipt cannot start a background command after revocation.
  const stale = await actor.tools.run_local_command.execute(staleArgs, staleCtx)
  expect(stale).toMatchObject({ errorCode: 'LOCAL_COMMAND_NOT_AUTHORIZED' })
  expect(f.runner.start).toHaveBeenCalledTimes(1)

  const late = makeHandle()
  f.handles.push(late)
  deferred.resolve(late.handle)
  const cancelled = await inFlight
  expect(cancelled).toMatchObject({ errorCode: 'COMMAND_STOPPED' })
  expect(JSON.parse(cancelled.content)).toMatchObject({ status: 'stopped', cleanup: 'terminated' })
  expect(cancelled.content).not.toContain('jobId')
  expect(late.stop).toHaveBeenCalledExactlyOnceWith('stopped')
  expect(actor.list()).toEqual([])

  // The invalidated reservation released the slot for a fresh full grant.
  f.owner.select(id, { policy: 'full-access', birth })
  const regranted = bind(f, id, birth)
  const fresh = JSON.parse((await regranted.start('fresh', 'fresh')).result.content)
  expect(fresh).toMatchObject({ status: 'running' })
  expect(regranted.list().filter((job) => job.running)).toHaveLength(1)
  await f.owner.close()
})

it('cancels an in-flight background start across revoke and same-birth regrant without touching new jobs', async () => {
  const deferred = Promise.withResolvers()
  const f = setup({
    start: ({ request, handles }) => {
      if (request.command === 'slow-start') return deferred.promise
      const item = makeHandle()
      handles.push(item)
      return item.handle
    },
  })
  const id = 'session-a'
  const birth = 'a'.repeat(64)
  f.owner.select(id, { policy: 'full-access', birth })
  const actor = bind(f, id, birth)

  // A receipt issued under the old grant must not run after revoke and regrant.
  const staleArgs = { command: 'stale', run_in_background: true }
  const staleCtx = { ...actor.ctx, callId: 'stale' }
  expect(await actor.decide('run_local_command', staleArgs, staleCtx)).toBe('allow')

  const slowArgs = { command: 'slow-start', run_in_background: true }
  const slowCtx = { ...actor.ctx, callId: 'slow-start' }
  expect(await actor.decide('run_local_command', slowArgs, slowCtx)).toBe('allow')
  const inFlight = actor.tools.run_local_command.execute(slowArgs, slowCtx)
  await expect.poll(() => f.runner.start.mock.calls.length).toBe(1)

  const revoking = f.owner.select(id, { policy: 'ask-all', birth })
  expect(revoking).toBeInstanceOf(Promise)
  await revoking
  expect(f.owner.select(id, { policy: 'full-access', birth })).toBeUndefined()
  const regranted = bind(f, id, birth)
  expect(regranted.grant).not.toBe(actor.grant)
  const stale = await actor.tools.run_local_command.execute(staleArgs, staleCtx)
  expect(stale).toMatchObject({ errorCode: 'LOCAL_COMMAND_NOT_AUTHORIZED' })
  expect(f.runner.start).toHaveBeenCalledTimes(1)

  // A new job under the new grant starts while the old start is still pending.
  const freshPayload = JSON.parse((await regranted.start('fresh', 'fresh')).result.content)
  expect(freshPayload).toMatchObject({ status: 'running' })
  expect(f.handles).toHaveLength(1)
  expect(f.handles[0].stop).not.toHaveBeenCalled()

  const late = makeHandle()
  f.handles.push(late)
  deferred.resolve(late.handle)
  const cancelled = await inFlight
  expect(cancelled).toMatchObject({ errorCode: 'COMMAND_STOPPED' })
  expect(JSON.parse(cancelled.content)).toMatchObject({ status: 'stopped', cleanup: 'terminated' })
  expect(cancelled.content).not.toContain('jobId')
  expect(late.stop).toHaveBeenCalledExactlyOnceWith('stopped')
  expect(f.handles[0].stop).not.toHaveBeenCalled()
  expect(regranted.list()).toMatchObject([
    { id: freshPayload.jobId, status: 'running', running: true },
  ])
  await f.owner.close()
  expect(late.stop).toHaveBeenCalledTimes(1)
})

it('keeps a promoted background job running across an ordinary turn stop while full access remains', async () => {
  const f = setup()
  const id = 'session-a'
  const birth = 'a'.repeat(64)
  f.owner.select(id, { policy: 'full-access', birth })
  const actor = bind(f, id, birth)
  const started = JSON.parse(
    (
      await actor.run('run_local_command', { command: 'detached', timeoutMs: 5 }, 'detached')
    ).result.content,
  )
  expect(started).toMatchObject({ status: 'running', timeoutMs: 5 })
  actor.turn.abort()
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(f.handles[0].stop).not.toHaveBeenCalled()
  expect(f.owner.current(id, birth)).toMatchObject({ policy: 'full-access' })
  expect(actor.list()).toMatchObject([{ id: started.jobId, status: 'running', running: true }])
  await f.owner.close()
  expect(f.handles[0].stop).toHaveBeenCalledExactlyOnceWith('stopped')
})
