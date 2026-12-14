import { describe, expect, it } from 'vitest'
import { createDelegatedSessions, delegationLimits } from '../src/index.ts'

const parent = Object.freeze({ kind: 'conversation', sessionId: 'owner', workspaceId: 'project' })
const request = (childId, changes = {}) => ({
  kind: 'delegated-read-only',
  childId,
  purpose: 'review',
  brief: 'Review the parser changes.',
  readRefs: ['parser'],
  ...changes,
})

// Result delivery, cancellation observation, and release of the worker are independently controllable.
function fixture(options = {}) {
  const runs = []
  const port = {
    run(task, { signal, report }) {
      const exit = Promise.withResolvers()
      const worker = { task, signal, report, exit, aborts: 0 }
      signal.addEventListener(
        'abort',
        () => {
          worker.aborts++
        },
        { once: true },
      )
      runs.push(worker)
      return exit.promise
    },
  }
  const sessions = createDelegatedSessions({ parent, readGrants: ['parser', 'grammar'], port, ...options })
  return { sessions, runs }
}

describe('supervised child tasks', () => {
  it('reserves once, freezes the approved brief and reads, and publishes the actual result', async () => {
    const grants = ['grammar', 'parser']
    const { sessions, runs } = fixture({ readGrants: grants })
    const input = request('review', { readRefs: [...grants].reverse() })
    const opened = sessions.open(input)
    input.brief = 'Changed after submission'
    input.readRefs.length = 0
    grants.push('private')
    const retry = request('review', { readRefs: ['grammar', 'parser'] })
    expect(sessions.open(retry)).toBe(opened)
    expect(() => sessions.open({ ...retry, purpose: 'coding' })).toThrow(
      expect.objectContaining({ code: 'CHILD_ID_CONFLICT' }),
    )
    expect(() => sessions.open(request('new', { readRefs: ['private'] }))).toThrow(
      expect.objectContaining({ code: 'READ_NOT_GRANTED' }),
    )

    const events = []
    const journalReady = Promise.withResolvers()
    const delivery = sessions.publish('review', async (event) => {
      events.push(event)
      if (event.sequence === 1) await journalReady.promise
    })
    await Promise.resolve()
    expect(runs).toHaveLength(1)
    const [worker] = runs
    expect(worker.task).toEqual({ ...retry, parent })
    expect(Object.isFrozen(worker.task.readRefs)).toBe(true)
    const report = { status: 'completed', result: 'Parser accepts trailing commas.' }
    expect(worker.report(report)).toBe(true)
    report.result = 'Replaced by caller'
    expect(worker.report({ status: 'failed', error: 'Duplicate report' })).toBe(false)
    expect(sessions.query('review')).toBe(opened)
    worker.exit.resolve()
    const final = await sessions.join('review')
    expect(events).toEqual([opened])
    journalReady.resolve()
    await delivery
    expect(final).toMatchObject({
      status: 'completed',
      result: 'Parser accepts trailing commas.',
      sequence: 2,
    })
    expect(events).toEqual([opened, final])
    expect(sessions.open(retry)).toBe(final)
    expect(sessions.query('review')).toBe(final)
    expect(runs).toHaveLength(1)
  })

  it('treats independent forks as caller-owned and keeps equal child IDs in two parents separate', async () => {
    const fork = { ...parent, kind: 'independent-fork', sessionId: 'human-fork' }
    const first = fixture()
    const second = fixture({ parent: fork })
    expect(() => fixture({ parent: { ...parent, kind: 'delegated-read-only' } })).toThrow(TypeError)
    expect(() => first.sessions.open(request('human-fork', { kind: 'independent-fork' }))).toThrow(TypeError)
    expect(() => first.sessions.open(request('spoofed', { parent: fork }))).toThrow(TypeError)
    expect(first.sessions.query('human-fork')).toBeUndefined()
    await expect(first.sessions.stop('human-fork')).rejects.toMatchObject({ code: 'UNKNOWN_CHILD' })
    first.sessions.open(request('shared-id'))
    second.sessions.open(request('shared-id'))
    await Promise.resolve()
    expect(second.runs[0].task.parent).toEqual(fork)
    const stopping = first.sessions.stop('shared-id')
    expect(second.runs[0].signal.aborted).toBe(false)
    first.runs[0].report({ status: 'cancelled' })
    first.runs[0].exit.resolve()
    second.runs[0].report({ status: 'completed', result: 'Fork review done.' })
    second.runs[0].exit.resolve()
    expect((await stopping).status).toBe('cancelled')
    expect((await second.sessions.join('shared-id')).status).toBe('completed')
  })

  it('checks UTF-8 and capability bounds before dispatch, and validates worker reports', async () => {
    const { sessions, runs } = fixture()
    const wide = '界'.repeat(Math.floor(delegationLimits.briefBytes / 3) + 1)
    for (const changes of [
      { brief: wide },
      { brief: ' ' },
      { readRefs: Array(delegationLimits.readRefs + 1).fill('x') },
      { readRefs: ['parser', 'parser'] },
      { permissions: { write: true } },
    ]) {
      expect(() => sessions.open(request('admission', changes))).toThrow(TypeError)
    }
    expect(sessions.query('admission')).toBeUndefined()
    sessions.open(
      request('admission', {
        purpose: 'coding',
        brief: 'x'.repeat(delegationLimits.briefBytes),
        readRefs: [],
      }),
    )
    await Promise.resolve()
    const [worker] = runs
    expect(() =>
      worker.report({ status: 'completed', result: '💡'.repeat(delegationLimits.resultBytes / 4 + 1) }),
    ).toThrow(TypeError)
    expect(() => worker.report({ status: 'cancelled', result: 'extra' })).toThrow(TypeError)
    worker.report({ status: 'failed', error: 'No parser input was granted.' })
    worker.exit.resolve()
    expect(await sessions.join('admission')).toMatchObject({
      status: 'failed',
      error: 'No parser input was granted.',
    })
  })

  it('stops only one sibling and joins it after its worker has finished cleanup', async () => {
    const { sessions, runs } = fixture()
    sessions.open(request('grammar'))
    sessions.open(request('types'))
    await Promise.resolve()
    const [grammar, types] = runs
    let joined = false
    const waiting = sessions.join('grammar').then((event) => {
      joined = true
      return event
    })
    const stop = sessions.stop('grammar')
    const repeated = sessions.stop('grammar')
    expect(sessions.query('grammar').status).toBe('stop-requested')
    expect(grammar.aborts).toBe(1)
    expect(types.signal.aborted).toBe(false)
    grammar.report({ status: 'cancelled' })
    types.report({ status: 'completed', result: 'Types are consistent.' })
    types.exit.resolve()
    expect((await sessions.join('types')).result).toBe('Types are consistent.')
    expect(joined).toBe(false)
    grammar.exit.resolve()
    const final = await stop
    expect(final).toMatchObject({ status: 'cancelled', sequence: 3 })
    expect(await repeated).toBe(final)
    expect(await waiting).toBe(final)
    const history = []
    await sessions.publish('grammar', (e) => {
      history.push(e.status)
    })
    expect(history).toEqual(['opened', 'stop-requested', 'cancelled'])
  })

  it('cancels before worker startup and allows independent, resumable event delivery', async () => {
    const { sessions, runs } = fixture()
    sessions.open(request('withdrawn'))
    const stopped = sessions.stop('withdrawn')
    const first = []
    const interrupted = sessions.publish('withdrawn', async (event) => {
      if (event.sequence === 2) throw new Error('journal offline')
      first.push(event.sequence)
    })
    expect((await stopped).status).toBe('cancelled')
    await expect(interrupted).rejects.toThrow('journal offline')
    await sessions.publish(
      'withdrawn',
      (event) => {
        first.push(event.sequence)
      },
      1,
    )
    expect(first).toEqual([1, 2, 3])
    expect(runs).toHaveLength(0)
  })

  it('preserves a racing result and records a missing result distinctly even after stop', async () => {
    const { sessions, runs } = fixture()
    sessions.open(request('reported'))
    sessions.open(request('silent'))
    await Promise.resolve()
    runs[0].report({ status: 'completed', result: 'Already finished.' })
    const stopped = sessions.stop('reported')
    const missing = sessions.stop('silent')
    runs.forEach((worker) => worker.exit.resolve())
    expect(await stopped).toMatchObject({ status: 'completed', result: 'Already finished.' })
    expect(await missing).toMatchObject({ status: 'lost', sequence: 3 })
    expect(runs[1].report({ status: 'completed', result: 'Late reply.' })).toBe(false)
    expect(sessions.open(request('silent')).status).toBe('lost')
  })

  it('refuses a successful join if the port loses its cleanup confirmation', async () => {
    const { sessions, runs } = fixture()
    sessions.open(request('disconnected'))
    await Promise.resolve()
    const [worker] = runs
    const known = { status: 'completed', result: 'Provisional review.' }
    worker.report(known)
    worker.exit.reject(new Error('worker connection closed'))
    await expect(sessions.join('disconnected')).rejects.toMatchObject({ code: 'QUIESCENCE_UNCONFIRMED' })
    const state = sessions.query('disconnected')
    expect(state).toMatchObject({ status: 'unconfirmed', reported: known })
    expect(worker.signal.aborted).toBe(true)
    await expect(sessions.stop('disconnected')).rejects.toMatchObject({ code: 'QUIESCENCE_UNCONFIRMED' })
    expect(sessions.open(request('disconnected'))).toBe(state)
    expect(runs).toHaveLength(1)
  })

  it('recovers journalled IDs without restarting workers or assuming an interrupted child stopped', async () => {
    const live = fixture()
    live.sessions.open(request('finished'))
    live.sessions.open(request('interrupted'))
    await Promise.resolve()
    const finishing = live.sessions.stop('finished')
    live.runs[0].report({ status: 'cancelled' })
    live.runs[0].exit.resolve()
    const complete = await finishing
    const interrupted = live.sessions.stop('interrupted')
    const prefix = live.sessions.query('interrupted')
    const recovered = structuredClone([complete, prefix])
    const restart = fixture({ recovered })
    expect(restart.sessions.open(request('finished'))).toEqual(complete)
    expect(await restart.sessions.join('finished')).toEqual(complete)
    expect(restart.sessions.open(request('interrupted'))).toMatchObject({
      status: 'unconfirmed',
      sequence: 3,
    })
    await expect(restart.sessions.join('interrupted')).rejects.toMatchObject({
      code: 'QUIESCENCE_UNCONFIRMED',
    })
    const history = []
    await restart.sessions.publish('interrupted', (e) => {
      history.push(e.status)
    })
    expect(history).toEqual(['opened', 'stop-requested', 'unconfirmed'])
    expect(restart.runs).toHaveLength(0)
    expect(() => fixture({ parent: { ...parent, workspaceId: 'other' }, recovered })).toThrow(
      'different parent scope',
    )
    expect(() => fixture({ readGrants: [], recovered })).toThrow(
      expect.objectContaining({ code: 'READ_NOT_GRANTED' }),
    )
    expect(() => fixture({ recovered: [{ ...complete, sequence: 1 }] })).toThrow('sequence')
    live.runs[1].exit.resolve()
    expect((await interrupted).status).toBe('lost')
  })
})
