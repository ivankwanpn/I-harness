import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'

const runtime = process.env.IH_AUDIT_GATEWAY
const toolName = 'foreground_fixture'
const inputId = 'foreground'
const firstCall = { id: 'first', name: toolName, argumentsJson: '{}' }
const siblingCall = { id: 'sibling', name: toolName, argumentsJson: '{}' }
const lateContent = 'Late producer value must not become a result.'
const unknownTurn = { code: 'TURN_OUTCOME_UNKNOWN' }
const deadlineMs = 60

async function reached(promise, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Did not reach: ' + label)), 4000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function facts(log) {
  return log
    .records()
    .flatMap(({ seq, ops }) =>
      ops.flatMap(({ patch }) => (patch?.neoTextFact ? [{ ...patch.neoTextFact, revision: seq - 1 }] : [])),
    )
}

const byType = (log, type) => facts(log).filter((fact) => fact.type === type)

function firstResult(session) {
  const next = Promise.withResolvers()
  const stop = session.subscribe((notice) => {
    if (notice.type !== 'committed' || notice.record.fact.type !== 'tool/result') return
    stop()
    next.resolve(notice.record.fact)
  })
  return next.promise
}

function fixture({ effect, timeoutMs, withSibling = false }) {
  const approvalEntered = Promise.withResolvers()
  const approval = Promise.withResolvers()
  const mounting = Promise.withResolvers()
  const mount = Promise.withResolvers()
  const invocation = Promise.withResolvers()
  const producer = Promise.withResolvers()
  const producerSettled = Promise.withResolvers()
  const approvals = []
  const mounts = []
  const invocations = []
  const requests = []
  const model = {
    async generate(request, emit) {
      requests.push(request)
      if (request.inputId === inputId && request.step === request.start)
        return { type: 'tools', calls: withSibling ? [firstCall, siblingCall] : [firstCall] }
      emit('Synthetic model completion.')
      return { type: 'end' }
    },
  }
  return {
    approvalEntered,
    approval,
    mounting,
    mount,
    invocation,
    producer,
    producerSettled,
    approvals,
    mounts,
    invocations,
    requests,
    model,
    toolPackage: {
      id: 'foreground-deadline-fixture',
      tools: [
        {
          definition: { name: toolName, description: 'Synthetic tool', inputSchema: { type: 'object' } },
          confirmEachCall: true,
          ...(effect !== undefined && { effect }),
          ...(timeoutMs !== undefined && { timeoutMs }),
        },
      ],
      async mount() {
        mounts.push(true)
        mounting.resolve()
        await mount.promise
        return {
          async execute(...args) {
            invocations.push(args)
            invocation.resolve(args)
            try {
              // This deliberately ignores both signals, like an external service that accepted the request.
              return await producer.promise
            } finally {
              producerSettled.resolve()
            }
          },
        }
      },
    },
    async requestApproval(call, context, actualEffect) {
      const received = { call, context, signal: context.signal, effect: actualEffect }
      approvals.push(received)
      approvalEntered.resolve(received)
      return approval.promise
    },
    release() {
      approval.resolve('deny')
      mount.resolve()
      producer.resolve({ content: lateContent })
    },
  }
}

async function space() {
  const root = process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir()
  const scratch = await mkdtemp(path.join(root, 'tool-package-deadline-'))
  const workspace = path.join(scratch, 'workspace')
  await mkdir(workspace)
  return { workspace, home: path.join(scratch, 'state') }
}

async function opened(paths, f, existing, run) {
  const { workspace, home } = paths
  return withResource(
    await localWorkspace(workspace, { home, runtime, toolPackages: [f.toolPackage] }),
    async (ws) => {
      const location = ws.location('deadline-case')
      return withResource(await location.writer(existing), async (log) => {
        return withResource(
          await location.execute(log, f.model, { requestApproval: f.requestApproval }),
          async (actor) => {
            try {
              return await run(actor, log)
            } catch (error) {
              // A red integration must release the fixture before the host joins it during close.
              f.release()
              throw error
            }
          },
        )
      })
    },
  )
}

async function admit(actor, f) {
  await actor.submit(inputId, 'Exercise the synthetic tool.', f.model, true, undefined, undefined, 'ask-all')
  return reached(f.approvalEntered.promise, 'operator approval')
}

function expectInvocation(args, approved, hasDeadline) {
  expect(args).toHaveLength(hasDeadline ? 4 : 3)
  expect(args[0]).toBe(toolName)
  expect(args[1]).toEqual({})
  expect(args[2]).toBe(approved.context)
  expect(args[2].signal).toBe(approved.signal)
  if (hasDeadline) {
    expect(args[3]).toBeInstanceOf(AbortSignal)
    expect(args[3]).not.toBe(approved.signal)
  }
  return args[3]
}

it.skipIf(!runtime)(
  'starts a declared read deadline after approval and lazy mount with a separate operation signal',
  async () => {
    const f = fixture({ effect: 'read', timeoutMs: deadlineMs })
    await opened(await space(), f, false, async (actor, log) => {
      const approved = await admit(actor, f)
      await delay(2 * deadlineMs)
      expect(actor.session.input(inputId)?.status).toBe('started')
      expect(f.invocations).toHaveLength(0)
      expect(actor.packages.state(f.toolPackage.id)?.phase).toBe('idle')
      expect(byType(log, 'tool/approval')).toEqual([])

      f.approval.resolve('allow')
      await reached(f.mounting.promise, 'lazy mount after approval')
      expect(byType(log, 'tool/approval')).toMatchObject([{ decision: 'allow', callId: firstCall.id }])
      await delay(2 * deadlineMs)
      expect(actor.session.input(inputId)?.status).toBe('started')
      expect(f.invocations).toHaveLength(0)
      expect(byType(log, 'tool/result')).toEqual([])

      f.mount.resolve()
      const child = expectInvocation(await reached(f.invocation.promise, 'read dispatch'), approved, true)
      const completed = await reached(
        actor.session.settled(inputId),
        'read timeout result and model continuation',
      )
      expect(completed.status).toBe('completed')
      expect(actor.session.unconfirmedTurn).toBeUndefined()
      expect(child.aborted).toBe(true)
      expect(child.reason).toMatchObject({ code: 'TOOL_TIMEOUT' })
      expect(approved.signal.aborted).toBe(false)
      expect(byType(log, 'tool/result')).toMatchObject([{ callId: firstCall.id, errorCode: 'TOOL_TIMEOUT' }])
      expect(JSON.parse(byType(log, 'tool/result')[0].content)).toMatchObject({
        status: 'timed-out',
        reason: 'deadline',
        cleanup: 'unconfirmed',
      })
      expect(f.requests).toHaveLength(2)
      expect(f.requests[1].messages.at(-1)).toMatchObject({ role: 'tool', errorCode: 'TOOL_TIMEOUT' })
      const prior = facts(log)
      f.producer.resolve({ content: lateContent })
      await reached(f.producerSettled.promise, 'late read completion')
      await setImmediate()
      expect(facts(log)).toEqual(prior)
    })
  },
  15000,
)

it.skipIf(!runtime)(
  'records plain Stop without a fake result for a dispatched explicit read',
  async () => {
    const f = fixture({ effect: 'read', timeoutMs: 60000 })
    await opened(await space(), f, false, async (actor, log) => {
      const approved = await admit(actor, f)
      f.approval.resolve('allow')
      f.mount.resolve()
      const child = expectInvocation(await reached(f.invocation.promise, 'read dispatch'), approved, true)
      expect(await reached(actor.session.cancel(inputId), 'read Stop')).toMatchObject({ status: 'stopped' })
      expect(child.aborted).toBe(true)
      expect(child.reason).toBe(approved.signal.reason)
      expect(actor.session.unconfirmedTurn).toBeUndefined()
      expect(byType(log, 'tool/result')).toEqual([])
      expect(byType(log, 'turn/stopped')).toHaveLength(1)
      expect(f.requests).toHaveLength(1)
      const prior = facts(log)
      f.producer.resolve({ content: lateContent })
      await reached(f.producerSettled.promise, 'late read completion')
      await setImmediate()
      expect(facts(log)).toEqual(prior)
    })
  },
  15000,
)

for (const [label, effect, cancel, rejectLate] of [
  ['write deadline', 'write', false, false],
  ['unclassified deadline', undefined, false, true],
  ['write Stop', 'write', true, true],
]) {
  it.skipIf(!runtime)(
    'persists an unresolved ' + label + ' across physical reopen until explicit acknowledgment',
    async () => {
      const f = fixture({ effect, timeoutMs: cancel ? 60000 : deadlineMs, withSibling: true })
      const paths = await space()
      const errorCode = cancel ? 'TOOL_CANCELLED_OUTCOME_UNKNOWN' : 'TOOL_TIMEOUT_OUTCOME_UNKNOWN'
      let held
      let start
      try {
        await opened(paths, f, false, async (actor, log) => {
          const approved = await admit(actor, f)
          expect(approved.effect).toBe(effect ?? 'unclassified')
          await actor.submit('queued', 'Wait behind the current input.')
          expect(actor.session.input('queued')?.status).toBe('queued')
          const receipt = firstResult(actor.session)
          f.approval.resolve('allow')
          f.mount.resolve()
          const child = expectInvocation(
            await reached(f.invocation.promise, label + ' dispatch'),
            approved,
            true,
          )
          const stopping = cancel
            ? actor.session.cancel(inputId).then(
                (state) => ({ state }),
                (error) => ({ error }),
              )
            : undefined
          const diagnostic = await reached(receipt, label + ' diagnostic receipt')
          expect(diagnostic).toMatchObject({
            inputId,
            callId: firstCall.id,
            errorCode,
          })
          expect(JSON.parse(diagnostic.content)).toMatchObject({
            status: 'outcome-unknown',
            reason: cancel ? 'cancelled' : 'deadline',
            cleanup: 'unconfirmed',
          })
          if (stopping) {
            const stopped = await reached(stopping, 'Stop handoff')
            if ('error' in stopped) expect(stopped.error).toMatchObject(unknownTurn)
            else expect(stopped.state.status).toBe('started')
          }
          await setImmediate()
          expect(child.aborted).toBe(true)
          if (cancel) expect(child.reason).toBe(approved.signal.reason)
          else expect(child.reason).toMatchObject({ code: 'TOOL_TIMEOUT' })
          expect(actor.session.unconfirmedTurn).toBe(inputId)
          const input = actor.session.input(inputId)
          expect(input?.status).toBe('started')
          start = input.start
          expect(actor.session.input('queued')?.status).toBe('queued')
          await expect(actor.session.settled(inputId)).rejects.toMatchObject(unknownTurn)
          held = facts(log)
          expect(byType(log, 'tool/request')).toMatchObject([{ calls: [firstCall, siblingCall] }])
          expect(byType(log, 'tool/result')).toMatchObject([
            {
              inputId,
              start,
              request: byType(log, 'tool/request')[0].revision,
              callId: firstCall.id,
              errorCode,
            },
          ])
          expect(byType(log, 'turn/start')).toMatchObject([{ inputId }])
          expect(byType(log, 'tool/approval')).toMatchObject([{ callId: firstCall.id, decision: 'allow' }])
          expect(
            held.filter(({ type }) =>
              ['turn/end', 'turn/stopped', 'turn/failed', 'turn/interrupted'].includes(type),
            ),
          ).toEqual([])
          expect(f.requests.map(({ inputId }) => inputId)).toEqual([inputId])
          expect(f.invocations).toHaveLength(1)
        })

        // Both the actor and the writer have closed while the original producer is still pending.
        await opened(paths, f, true, async (actor, log) => {
          await setImmediate()
          expect(actor.session.unconfirmedTurn).toBe(inputId)
          expect(actor.session.input(inputId)).toMatchObject({ start, status: 'started' })
          expect(actor.session.input('queued')?.status).toBe('queued')
          expect(facts(log)).toEqual(held)
          expect(f.approvals).toHaveLength(1)
          expect(f.invocations).toHaveLength(1)
          expect(f.requests.map(({ inputId }) => inputId)).toEqual([inputId])
          await expect(actor.submit('new', 'Attempt a new turn while held.')).rejects.toMatchObject(
            unknownTurn,
          )
          await expect(actor.session.acknowledgeInterruption(inputId, start + 1)).rejects.toMatchObject({
            code: 'CLAIM_MISMATCH',
          })

          if (rejectLate) f.producer.reject(Error(lateContent))
          else f.producer.resolve({ content: lateContent })
          await reached(f.producerSettled.promise, 'late producer settlement after reopen')
          await setImmediate()
          expect(actor.session.unconfirmedTurn).toBe(inputId)
          expect(actor.session.input('queued')?.status).toBe('queued')
          expect(facts(log)).toEqual(held)
          expect(f.invocations).toHaveLength(1)

          // The test double has now settled. Simulate the operator reconciling it before acknowledging.
          expect(await actor.session.acknowledgeInterruption(inputId, start)).toMatchObject({
            status: 'interrupted',
          })
          expect(
            await reached(actor.session.settled('queued'), 'queued input after acknowledgment'),
          ).toMatchObject({ status: 'completed' })
          expect(f.requests.map(({ inputId }) => inputId)).toEqual([inputId, 'queued'])
          expect(f.approvals).toHaveLength(1)
          expect(f.invocations).toHaveLength(1)
          expect(byType(log, 'tool/result')).toHaveLength(1)
          expect(byType(log, 'turn/interrupted')).toMatchObject([{ inputId, start }])
        })
      } finally {
        f.release()
      }
    },
    20000,
  )
}

for (const phase of ['approval', 'lazy mount']) {
  it.skipIf(!runtime)(
    'does not record an uncertain tool outcome when Stop wins during ' + phase,
    async () => {
      const f = fixture({ effect: 'write', timeoutMs: 60000 })
      await opened(await space(), f, false, async (actor, log) => {
        try {
          const { context } = await admit(actor, f)
          if (phase === 'lazy mount') {
            f.approval.resolve('allow')
            await reached(f.mounting.promise, 'mount before dispatch')
          }
          expect(await reached(actor.session.cancel(inputId), 'Stop before dispatch')).toMatchObject({
            status: 'stopped',
          })
          expect(context.signal.aborted).toBe(true)
          expect(actor.session.unconfirmedTurn).toBeUndefined()
          expect(byType(log, 'tool/approval')).toHaveLength(phase === 'approval' ? 0 : 1)
          expect(byType(log, 'tool/result')).toEqual([])
          expect(byType(log, 'turn/stopped')).toHaveLength(1)
          expect(f.invocations).toEqual([])
          expect(f.requests).toHaveLength(1)
        } finally {
          f.release()
        }
      })
    },
    15000,
  )
}

it.skipIf(!runtime)(
  'uses the original three-argument service invocation when no deadline is declared',
  async () => {
    const f = fixture({ effect: 'read' })
    await opened(await space(), f, false, async (actor, log) => {
      const approved = await admit(actor, f)
      f.approval.resolve('allow')
      f.mount.resolve()
      expectInvocation(await reached(f.invocation.promise, 'non-deadline dispatch'), approved, false)
      f.producer.resolve({ content: 'Normal producer result.' })
      expect(await reached(actor.session.settled(inputId), 'non-deadline completion')).toMatchObject({
        status: 'completed',
      })
      expect(byType(log, 'tool/result')).toMatchObject([{ content: 'Normal producer result.' }])
    })
  },
  15000,
)

it.skipIf(!runtime)(
  'rejects invalid extension deadline declarations before mounting or invoking the tool',
  async () => {
    for (const timeoutMs of [0, 1.5, 2_147_483_648, '60']) {
      const f = fixture({ effect: 'read', timeoutMs })
      f.mount.resolve()
      let openedActor = false
      await expect(
        opened(await space(), f, false, () => {
          openedActor = true
        }),
      ).rejects.toMatchObject({ code: 'TOOL_DEADLINE_INVALID' })
      expect(openedActor).toBe(false)
      expect(f.mounts).toEqual([])
      expect(f.invocations).toEqual([])
      expect(f.requests).toEqual([])
    }
  },
  15000,
)
