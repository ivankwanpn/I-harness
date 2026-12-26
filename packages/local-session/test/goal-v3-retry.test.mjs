import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'

const sessionId = 'retry'
const usage = (inputTokens, outputTokens = 0) => ({ inputTokens, outputTokens, inputTokenSemantics: 'includes-cache' })
const retry = phase => ({ type: 'retry', retry: { phase, maxRetries: 2, code: 'SERVER' } })

async function run(client, { budgetTokens, previous = 0, history = false } = {}) {
  const temp = await mkdtempDisposable(join(tmpdir(), 'neo-goal-retry-'))
  onTestFinished(() => temp.remove())
  const workspace = join(temp.path, 'project')
  await mkdir(workspace)
  return withResource(await localWorkspace(workspace, { home: join(temp.path, 'state') }), async ws => {
    const loc = ws.location(sessionId, { workspaceEdits: true })
    return withResource(await loc.writer(false), async log => {
      const birth = log.records()[0].digest
      const store = await ws.goalV3(sessionId, birth)
      const { goal } = await store.apply({
        type: 'create', commandId: 'A', expected: null, actor: 'user', objective: 'Review the fixture', budgetTokens,
      })
      if (previous) await store.apply({
        type: 'record-usage', actor: 'host', expected: goal.ref, commandId: 'prior', tokens: previous,
      })
      // Enough completed history to exercise a real, smaller context-recovery candidate.
      if (history) for (const inputId of ['first', 'second']) {
        for (const neoTextFact of [
          { type: 'input/admitted', inputId, text: 'Read the fixture' },
          { type: 'turn/start', inputId },
          { type: 'turn/end', inputId, start: log.records().length + 1, answer: 'A'.repeat(60000) },
        ]) await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })
      }
      let actor, active
      const dispatches = []
      const measure = id => ws.goalV3TurnUsage(sessionId, birth, id)
      const host = {
        captureAnchor: () => null, captureControlAnchor: () => ({ anchor: {} }),
        async submit(dispatch) {
          dispatches.push(dispatch.inputId)
          active = dispatch
          await actor.submit(dispatch.inputId, dispatch.text)
        },
        async turn(id) {
          const input = actor.session.input(id)
          return input ? { status: input.status, usage: await measure(id) } : { status: 'absent' }
        },
        idle: () => !active || actor.session.input(active.inputId)?.status !== 'completed',
        pendingHuman: () => false, cancel: id => actor.session.cancel(id),
      }
      const coordinator = await ws.goalV3Coordinator(sessionId, birth, { host })
      actor = await loc.execute(log, client({ store, coordinator, dispatch: () => active }), {
        goalV3Coordinator: coordinator,
        authorizeEffect: (id, kind) => id === active.inputId && active.authorize(kind),
        requestApproval: () => 'allow',
      })
      try {
        expect(await coordinator.armFromControl({
          sessionId, action: 'create', commandId: 'A', goalId: 'A', revision: 1,
        })).toBe(true)
        await coordinator.wake()
        const result = await actor.session.settled(active.inputId)
        await coordinator.wake()
        const state = await store.state()
        expect(state.goal).toMatchObject({ openRound: null, roundsStarted: 1, roundsClosed: 1 })
        await store.reconcileUsage('A')
        await coordinator.wake()
        expect(await store.state()).toEqual(state)
        expect(dispatches).toHaveLength(1)
        const tools = actor.session.eventsAfter(result.start).filter(({ fact }) => fact.type === 'tool/result')
        return { result, state, total: await measure(active.inputId), tools }
      } finally {
        await coordinator.close()
        await actor.close()
      }
    })
  })
}

it.each([
  ['exact limit', 10, usage(6, 1), false, 7],
  ['below limit', 11, usage(6, 1), true, 12],
  ['missing output', 11, { inputTokens: 6, inputTokenSemantics: 'includes-cache' }, false, 6],
  ['no counters', 11, undefined, false, null],
  ['no configured limit', undefined, undefined, true, 5],
])('checks a v3 transport retry against previous charges and the sealed prefix (%s)',
  async (_, budgetTokens, first, allowed, knownTokens) => {
    const calls = []
    const { result, state, total } = await run(() => ({
      async *stream() {
        calls.push(1)
        if (first) yield { type: 'usage', usage: first }
        yield retry('waiting')
        yield retry('attempting')
        calls.push(2)
        yield { type: 'usage', usage: usage(5) }
        yield { type: 'text/chunk', text: 'Done' }
        yield { type: 'end' }
      },
    }), { budgetTokens, previous: 3 })
    expect(calls).toEqual(allowed ? [1, 2] : [1])
    expect(result.status).toBe(allowed ? 'completed' : 'failed')
    expect(total).toMatchObject({ attempts: calls.length, knownTokens, complete: first?.outputTokens !== undefined })
    expect(state.goal.usedTokens).toBe(3 + (knownTokens ?? 0))
    expect(!!state.usagePending).toBe(first?.outputTokens === undefined)
  }, 20000)

it.each(['pause', 'stop', 'late charge'])('checks %s again after transport backoff', async change => {
  const calls = []
  const { result, state, total } = await run(({ store, coordinator, dispatch }) => ({
    async *stream() {
      calls.push('first')
      yield { type: 'usage', usage: usage(7) }
      yield retry('waiting')
      calls.push('waiting')
      const expected = (await store.read()).ref
      if (change === 'pause') await store.apply({ type: 'pause', actor: 'user', commandId: 'pause', expected })
      if (change === 'stop') await coordinator.stop(dispatch().inputId)
      if (change === 'late charge') await store.apply({
        type: 'record-usage', actor: 'host', commandId: 'late', tokens: 3, expected,
      })
      yield retry('attempting')
      calls.push('retry')
      yield { type: 'end' }
    },
  }), { budgetTokens: 10 })
  expect(calls).toEqual(['first', 'waiting'])
  expect(result.status).toBe('failed')
  expect(state.goal.status).toBe(change === 'late charge' ? 'active' : 'paused')
  expect(state.goal.usedTokens).toBe(change === 'late charge' ? 10 : 7)
  expect(total).toMatchObject({ attempts: 1, knownTokens: 7, complete: true })
}, 20000)

it.each(['finish', 'retry'])('counts earlier tool steps without interrupting a normal step or replaying work (%s)',
  async action => {
    const calls = []
    const first = action === 'finish' ? 10 : 6
    const { result, state, total, tools } = await run(() => ({
      async *stream() {
        if (!calls.length) {
          calls.push('tool')
          yield { type: 'usage', usage: usage(first) }
          yield { type: 'tool_call', call: { id: 'lookup', name: 'tool_search', args: { names: ['read_file'] } } }
        } else {
          calls.push('next')
          yield { type: 'usage', usage: usage(5) }
          if (action === 'retry') {
            yield retry('waiting')
            yield retry('attempting')
            calls.push('retry')
          }
          yield { type: 'text/chunk', text: 'Done' }
        }
        yield { type: 'end' }
      },
    }), { budgetTokens: 10 })
    expect(calls).toEqual(['tool', 'next'])
    expect(tools).toHaveLength(1)
    expect(result.status).toBe(action === 'retry' ? 'failed' : 'completed')
    expect(state.budget).toMatchObject({ exhausted: true, usedTokens: first + 5, overBy: first - 5 })
    expect(total).toMatchObject({ attempts: 2, receipts: 2, knownTokens: first + 5, complete: true })
  }, 20000)

it('combines sealed attempts once and declines only the next transport request at the limit', async () => {
  const calls = []
  const { result, state, total } = await run(() => ({
    async *stream() {
      for (const tokens of [6, 4]) {
        calls.push(tokens)
        yield { type: 'usage', usage: usage(tokens) }
        yield retry('waiting')
        yield retry('attempting')
      }
      calls.push('extra')
      yield { type: 'end' }
    },
  }), { budgetTokens: 10 })
  expect(calls).toEqual([6, 4])
  expect(result.status).toBe('failed')
  expect(state.goal.usedTokens).toBe(10)
  expect(total).toMatchObject({ attempts: 2, receipts: 1, knownTokens: 10, complete: true })
}, 20000)

it.each([
  ['exact limit', 10, usage(10), false, false],
  ['below limit', 11, usage(10), true, false],
  ['missing counters', 11, undefined, false, false],
  ['no configured limit', undefined, undefined, true, false],
  ['transport retry after context recovery', 14, usage(10), true, true],
])('checks context recovery before issuing its physical call (%s)', async (_, budgetTokens, first, allowed, retryAgain) => {
  const rejected = Error('Context rejected before output')
  const sent = [], prepared = []
  const { result, state, total } = await run(() => ({
    activeContextReset: 'stateless',
    isContextRejection: error => error === rejected,
    generate() { throw Error('Expected a prepared request') },
    async prepare(request) {
      const bytes = Buffer.byteLength(JSON.stringify(request.messages))
      prepared.push(request.contextRetry)
      return {
        measurement: { bodyBytes: bytes, coverage: 'complete', estimatedInputTokens: Math.ceil(bytes / 4), inputCeilingTokens: 200000 },
        async generate(emit) {
          sent.push(request.contextRetry)
          if (!request.contextRetry) {
            if (first) request.onUsage({ attempt: 1, usage: first })
            throw rejected
          }
          request.onUsage({ attempt: 1, usage: usage(4) })
          if (retryAgain) {
            if (await request.onRetryWait(1) === false || await request.beforeRetry(2) === false)
              throw Error('Transport retry declined')
            sent.push('transport')
          }
          emit('Done')
          return { type: 'end' }
        },
      }
    },
  }), { budgetTokens, history: true })
  expect(prepared).toContain(1)
  expect(sent).toEqual(allowed ? [undefined, 1] : [undefined])
  expect(result.status).toBe(allowed && !retryAgain ? 'completed' : 'failed')
  expect(total).toMatchObject({ attempts: sent.length, receipts: sent.length, complete: !!first })
  expect(state.goal.usedTokens).toBe((first?.inputTokens ?? 0) + (allowed ? 4 : 0))
}, 20000)
