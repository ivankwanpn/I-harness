import { once } from 'node:events'
import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createGoalRunner, localWorkspace } from '@ih-neo/local-session'
import { readTextJournal } from '@ih-neo/commit-log-journal'

const id = 'legacy'
const selection = { model: 'fixture', profile: null }
const binding = { ...selection, version: 1, fingerprint: 'a'.repeat(64) }
const request = (operationId, expected, prior) => ({
  operationId, expected, selection, mode: 'read', approval: 'ask-all',
  ...(prior && { resume: { runId: prior.runId, version: prior.version } }),
})

async function fixture({ beforeAdmission, execute } = {}) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-legacy-goal-'))
  onTestFinished(() => root.remove())
  const project = join(root.path, 'project')
  await mkdir(project)
  const ws = await localWorkspace(project, { home: join(root.path, 'state'), runtime: process.env.IH_AUDIT_GATEWAY })
  onTestFinished(() => ws.close())
  const goal = await ws.goal(id, {
    type: 'create', actor: 'user', commandId: 'goal', expected: null, objective: 'Verify the saved report.',
  })
  const generate = vi.fn(async (r, emit) => {
    r.onUsage({ attempt: 1, usage: { inputTokens: 2, outputTokens: 1, inputTokenSemantics: 'includes-cache' } })
    if (execute && r.step === r.start)
      return { type: 'tools', calls: [{ name: 'inspect_report', id: 'original', argumentsJson: '{}' }] }
    emit('Checked.')
    return { type: 'end' }
  })
  const client = { binding, generate }
  const loc = ws.location(id)
  const log = await loc.writer(true)
  onTestFinished(() => log.close())
  const inspect = vi.fn(execute)
  const actor = await loc.execute(log, client, {
    operatorTools: () => [{
      definition: { name: 'inspect_report', description: 'Inspect the report', inputSchema: { type: 'object' } },
      effect: 'read', requiresLiveAdmission: false, execute: inspect,
    }],
    requestApproval: async () => 'allow',
  })
  onTestFinished(() => actor.close())
  const resolve = vi.fn(() => binding)
  const submit = vi.fn(async (_id, round, anchor, ticket) => {
    await beforeAdmission?.(ticket)
    ticket.check()
    return actor.submit(round.inputId, round.text, client, false, undefined, undefined, anchor.approval, ticket)
  })
  const host = {
    resolve, submit,
    isLocal: (_id, inputId) => ['queued', 'started'].includes(actor.session.input(inputId)?.status),
    async cancelOwned(_id, inputId) {
      if (actor.session.input(inputId)) await actor.session.cancel(inputId)
    },
  }
  let runner = createGoalRunner(ws, host)
  async function reopenRunner() {
    await runner.close()
    runner = createGoalRunner(ws, host)
  }
  onTestFinished(() => runner.close())
  const counts = () => ws.goalRuns.read(id, log.records()[0].digest, (d) => ({
    rounds: d.rounds.size, submissions: submit.mock.calls.length,
    inputs: actor.session.snapshot().inputs.length, dispatches: d.dispatches.size,
    received: generate.mock.calls.length, tools: inspect.mock.calls.length, costs: d.costs.size,
  }))
  const wake = () => { for (let i = 0; i < 4; i++) runner.wake(id) }
  return { ws, get runner() { return runner }, reopenRunner, goal, resolve, generate, counts, wake, log, actor }
}

const noWork = { rounds: 0, submissions: 0, inputs: 0, dispatches: 0, received: 0, tools: 0, costs: 0 }

it.each(['before delivery', 'during model resolution'])('a stop %s invalidates a pending first resume', async (when) => {
  const f = await fixture()
  const releaseHuman = f.runner.userPending(id)
  await f.runner.start(id, request('run', f.goal.ref))
  await f.runner.stop(id, 'run')
  const prior = await f.runner.inspect(id)
  expect(prior).toMatchObject({ phase: 'paused', runId: 'run', owned: false })
  const delayed = request('delayed', f.goal.ref, prior)
  const deliver = () => Promise.allSettled([f.runner.start(id, delayed)])
  let attempt
  if (when === 'before delivery') {
    await f.runner.stop(id, prior.runId)
    await f.reopenRunner()
    attempt = deliver()
  } else {
    const resolving = Promise.withResolvers()
    const route = Promise.withResolvers()
    onTestFinished(() => route.resolve(binding))
    f.resolve.mockImplementationOnce(() => {
      resolving.resolve()
      return route.promise
    })
    attempt = deliver()
    await resolving.promise
    await f.runner.stop(id, prior.runId)
    route.resolve(binding)
  }
  const [reply] = await attempt
  releaseHuman()
  f.wake()
  // Join either the durable stop or a real delivery if the older request won.
  const observed = await vi.waitFor(async () => {
    const run = await f.runner.inspect(id)
    const counts = await f.counts()
    expect(!run.owned || counts.received > 0).toBe(true)
    return { phase: run.phase, owned: run.owned, counts }
  }, { timeout: 5000 })
  expect(observed).toEqual({ phase: 'paused', owned: false, counts: noWork })
  expect(reply).toMatchObject({ status: 'rejected', reason: { code: 'GOAL_RESUME_REQUIRED' } })
  expect(await f.runner.lookup(id, 'delayed')).toBeNull()
  const current = await f.runner.inspect(id)
  expect(current.version).toBeGreaterThan(prior.version)
  const fresh = request('fresh', (await f.ws.goal(id)).ref, current)
  expect(await f.runner.start(id, fresh)).toMatchObject({ runId: 'run', owned: true })
  expect(await f.runner.start(id, fresh)).toMatchObject({ runId: 'run' })
  await vi.waitFor(() => expect(f.generate).toHaveBeenCalledOnce(), { timeout: 5000 })
  const { inputId } = f.generate.mock.calls[0][0]
  expect(await f.actor.session.settled(inputId)).toMatchObject({ status: 'completed' })
  await f.runner.stop(id, 'run')
  expect(await f.counts()).toEqual({
    rounds: 1, submissions: 1, inputs: 1, dispatches: 1, received: 1, tools: 0, costs: 1,
  })
}, 15000)

it('revokes a reserved ticket before admission and rejects stale run, version or goal reference', async () => {
  const reserved = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const f = await fixture({ beforeAdmission(ticket) {
    reserved.resolve(ticket)
    return gate.promise
  } })
  onTestFinished(() => gate.resolve())
  const initial = request('run', f.goal.ref)
  await f.runner.start(id, initial)
  const ticket = await reserved.promise
  const active = await f.runner.inspect(id)
  const stale = request('late-version', f.goal.ref, active)
  const revoked = once(ticket.signal, 'abort')
  const stopped = f.runner.stop(id, active.runId)
  await revoked
  gate.resolve()
  await stopped
  const prior = await f.runner.inspect(id)
  expect(prior).toMatchObject({ phase: 'paused', owned: false, current: active.current, round: 1 })
  expect(prior.version).toBeGreaterThan(active.version)
  expect(() => ticket.check()).toThrow()
  await expect(f.runner.start(id, stale)).rejects.toMatchObject({ code: 'GOAL_RESUME_REQUIRED' })
  const wrongRun = request('wrong-run', f.goal.ref, { ...prior, runId: 'other' })
  await expect(f.runner.start(id, wrongRun)).rejects.toMatchObject({ code: 'GOAL_RESUME_REQUIRED' })
  const wrongRef = request('wrong-ref', f.goal.ref, prior)
  const paused = await f.ws.goal(id, { type: 'pause', commandId: 'pause', actor: 'user', expected: f.goal.ref })
  const latest = await f.ws.goal(id, { type: 'resume', commandId: 'resume', actor: 'user', expected: paused.ref })
  expect(latest.ref.revision).toBeGreaterThan(f.goal.ref.revision)
  await expect(f.runner.start(id, wrongRef)).rejects.toMatchObject({ code: 'GOAL_NOT_ACTIVE' })
  f.wake()
  expect(await f.runner.start(id, initial)).toMatchObject({ phase: 'paused', owned: false, version: prior.version })
  expect(await f.counts()).toEqual({ ...noWork, rounds: 1, submissions: 1 })
}, 15000)

it('retains one accepted result when the main turn stops, even after a repeated resume and further wakes', async () => {
  const accepted = Promise.withResolvers()
  const result = Promise.withResolvers()
  const f = await fixture({ execute: async (_, context) => {
    accepted.resolve(context)
    return result.promise
  } })
  onTestFinished(() => result.resolve({ content: 'cleanup' }))
  const releaseHuman = f.runner.userPending(id)
  await f.runner.start(id, request('run', f.goal.ref))
  await f.runner.stop(id, 'run')
  const prior = await f.runner.inspect(id)
  expect(await f.counts()).toEqual(noWork)
  const resume = request('continue', f.goal.ref, prior)
  await f.runner.start(id, resume)
  releaseHuman()
  const context = await accepted.promise
  const before = { rounds: 1, submissions: 1, inputs: 1, dispatches: 1, received: 1, tools: 1, costs: 1 }
  expect(await f.counts()).toEqual(before)
  expect(await f.runner.start(id, resume)).toMatchObject({ runId: 'run', current: context.inputId, round: 1 })
  f.wake()
  expect(f.runner.ownsInput(id, context.inputId)).toBe(true)
  const cancelled = once(context.signal, 'abort')
  const stopping = f.runner.stop(id) // Desktop cancel path, without an explicit runId.
  await cancelled
  f.wake()
  result.resolve({ content: 'original receipt' })
  await stopping
  f.wake()
  const stopped = await f.runner.inspect(id)
  expect(stopped).toMatchObject({ phase: 'paused', owned: false, round: 1, usage: { knownTokens: 3, missing: 0 } })
  expect(await f.runner.start(id, resume)).toMatchObject({ phase: 'paused', owned: false, version: stopped.version })
  expect(await f.counts()).toEqual(before)
  const journal = readTextJournal(f.log).map((r) => r.fact)
  const receipts = journal.filter((fact) => fact.type === 'tool/result')
  expect(receipts).toMatchObject([{
    inputId: context.inputId, start: context.start, callId: 'original', content: 'original receipt',
  }])
  expect(receipts[0].errorCode).toBeUndefined()
  expect(journal.filter((fact) => fact.type === 'turn/stopped')).toHaveLength(1)
  expect(f.actor.session.input(context.inputId).status).toBe('stopped')
}, 15000)
