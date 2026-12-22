import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createGoalRunner, localWorkspace } from '@ih-neo/local-session'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'

const sessionId = 'legacy-direction'
const instruction = '先不要繼續，告訴我進度'
const human = { kind: 'human' }
const selection = { model: 'test', profile: null }
const binding = { ...selection, version: 1, fingerprint: 'a'.repeat(64) }
const report = args => ({
  type: 'tools', calls: [{ id: 'progress', name: 'report_goal_round', argumentsJson: JSON.stringify(args) }],
})
const blocked = { status: 'blocked', reason: 'Waiting for the operator.' }

async function fixture(mode) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-legacy-direction-'))
  onTestFinished(() => root.remove())
  const project = join(root.path, 'project')
  await mkdir(project)
  const ws = await localWorkspace(project, { home: join(root.path, 'home') })
  onTestFinished(() => ws.close())
  const goal = await ws.goal(sessionId, {
    type: 'create', actor: 'user', expected: null, commandId: 'a', objective: 'Review the supplied report.',
  })
  const loc = ws.location(sessionId)
  const log = await loc.writer(true)
  onTestFinished(() => log.close())
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const rounds = [], answers = [], received = []
  const client = {
    binding,
    async generate(request, emit) {
      received.push(request.inputId)
      request.onUsage({ attempt: 1, usage: { inputTokens: 3, outputTokens: 2, inputTokenSemantics: 'includes-cache' } })
      const latest = request.messages.findLast(row => row.role === 'user')?.content
      if (request.inputId === 'question' || latest === instruction || latest === '繼續') {
        answers.push(request.inputId)
        emit('Progress reported.')
      } else if (request.inputId !== rounds[0]) {
        if (request.step === request.start) return report(blocked)
        emit('Waiting.')
      } else if (request.step === request.start && mode !== 'missing') {
        return report({ status: 'continue', reason: 'Read the source.', nextAction: 'Run the previous plan.' })
      } else {
        entered.resolve()
        await release.promise
        emit('Old answer.')
      }
      return { type: 'end' }
    },
  }
  const actor = await loc.execute(log, client, { requestApproval: async () => 'allow' })
  onTestFinished(() => actor.close())
  const reviewGoal = vi.fn(async () => ({ jobId: 'review', report: blocked }))
  const host = {
    resolve: () => binding,
    holdRequested: text => text === instruction,
    continuationRequested: text => text === '繼續',
    isLocal: (_id, id) => !!actor.session.input(id),
    async submit(_id, round, anchor, ticket) {
      rounds.push(round.inputId)
      ticket.check()
      return actor.submit(round.inputId, round.text, client, false, undefined, undefined, anchor.approval, ticket)
    },
  }
  const scope = { ...ws, modelWork: { ...ws.modelWork, reviewGoal } }
  const runner = createGoalRunner(scope, host)
  onTestFinished(() => runner.close())
  onTestFinished(() => release.resolve())
  const request = { operationId: 'start', expected: goal.ref, selection, mode: 'read', approval: 'ask-all' }
  await runner.start(sessionId, request)
  await entered.promise
  const wake = async () => {
    for (let i = 0; i < 4; i++) runner.wake(sessionId)
    await vi.waitFor(async () => {
      const active = await runner.inspect(sessionId)
      expect(!active.owned || !!actor.session.input(rounds[1])).toBe(true)
    }, { timeout: 5000 })
    return runner.inspect(sessionId)
  }
  return { log, runner, actor, client, release, rounds, answers, received, reviewGoal, wake, scope }
}

it.each(['continue', 'missing', 'queue', 'queue with dormant entries'])(
  'answers a new human direction without reviewing or continuing the legacy round (%s)',
  async mode => {
    const f = await fixture(mode)
    const original = f.rounds[0]
    const queued = mode.startsWith('queue')
    let actor = f.actor
    const dormant = mode === 'queue with dormant entries' ? ['old-one', 'old-two'] : []
    if (dormant.length) {
      // Reopen after the original answer but before the driver interprets
      // its report. Earlier queue entries cannot inherit the fresh prompt.
      f.release.resolve()
      expect((await actor.session.settled(original)).status).toBe('completed')
      await f.actor.close()
      for (const inputId of dormant)
        await f.log.append({ ops: [{ kind: 'meta', patch: { neoTextFact: {
          type: 'input/admitted', inputId, text: 'Unrelated draft', origin: human,
        } } }] })
      actor = await f.scope.location(sessionId).execute(f.log, f.client, { deferRestoredQueue: true })
      onTestFinished(() => actor.close())
      expect(actor.session.queueDormant).toBe(true)
    }
    const ask = () => queued
      ? actor.submit('question', instruction, undefined, false, undefined, undefined, undefined, undefined, undefined, true, human)
      : actor.session.steer('direction', instruction, { origin: human })
    await ask()
    await ask()
    f.release.resolve()
    expect((await actor.session.settled(original)).status).toBe('completed')
    if (queued) expect((await actor.session.settled('question')).answer).toBe('Progress reported.')
    const state = await f.wake()
    expect(f.answers).toEqual([queued ? 'question' : original])
    expect(f.reviewGoal).not.toHaveBeenCalled()
    expect(f.rounds).toEqual([original])
    expect(state).toMatchObject({ phase: 'paused', owned: false, current: null, round: 1, code: 'GOAL_USER_REDIRECTED' })
    expect(state.usage.attempts).toBe(f.received.filter(id => id === original).length)
    const history = openTextEventHistory(f.log)
    expect(history.inputs.filter(i => i.status === 'queued').map(i => i.inputId)).toEqual(dormant)
    expect(f.received.filter(id => dormant.includes(id))).toHaveLength(0)
    if (!queued) expect(history.steering).toMatchObject([{ status: 'applied', origin: human }])
    const cold = createGoalRunner(f.scope, { resolve: () => { throw Error('Passive reopen dispatched') } })
    try {
      cold.wake(sessionId)
      expect(await cold.inspect(sessionId)).toMatchObject({ phase: 'paused', owned: false, round: 1 })
      expect(openTextEventHistory(f.log).headRevision).toBe(history.headRevision)
    } finally { await cold.close() }
  }, 20000,
)

it.each(['explicit continue', 'team update'])('keeps the prior plan for %s', async mode => {
  const f = await fixture('continue')
  const team = mode === 'team update'
  await f.actor.session.steer('direction', team ? instruction : '繼續', {
    origin: team ? { kind: 'host', purpose: 'team-report' } : human,
  })
  f.release.resolve()
  await f.actor.session.settled(f.rounds[0])
  await f.wake()
  expect(f.rounds).toHaveLength(2)
  await f.actor.session.settled(f.rounds[1])
  await f.runner.stop(sessionId, 'start')
}, 20000)
