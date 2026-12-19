import { expect, it, vi } from 'vitest'
import { openTextSession, replayTextHistory } from '@ih-neo/core'

const call = (id, name, args = {}) => ({ id, name, argumentsJson: JSON.stringify(args) })
const def = (name) => ({
  name,
  description: 'fixture native batch tool',
  inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
})
const tool = (name, run, extra = {}) => ({ definition: def(name), effect: 'read', execute: run, ...extra })
const tick = () => new Promise((resolve) => setImmediate(resolve))
async function until(predicate, limit = 2000) {
  for (let i = 0; i < limit; i++) {
    if (predicate()) return
    await tick()
  }
  throw Error('condition did not become true')
}
function journal(prefix = []) {
  const data = structuredClone(prefix),
    listeners = new Set()
  return {
    data,
    store: {
      sessionId: 'parallel',
      supportsToolFacts: true,
      supportsSteering: true,
      read: async () => data.slice(),
      subscribe(fn) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      async append(after, fact) {
        if (after !== data.length) throw Error('wrong revision')
        const record = { revision: after + 1, fact: structuredClone(fact) }
        data.push(record)
        for (const fn of listeners) fn(record)
        for (const fn of listeners) fn(structuredClone(record))
        return record
      },
    },
  }
}
const results = (data) => data.filter(({ fact }) => fact.type === 'tool/result').map(({ fact }) => fact)

function barrierBatch(ids, { extra = {}, name = 'safe', effect = 'read', concurrencySafe = true } = {}) {
  const gates = new Map(
    ids.map((id) => {
      const started = Promise.withResolvers(),
        release = Promise.withResolvers()
      return [id, { started, release }]
    }),
  )
  let active = 0,
    maxActive = 0
  const log = []
  const fixture = tool(
    name,
    async (args) => {
      const gate = gates.get(args.id)
      log.push(`start:${args.id}`)
      active++
      maxActive = Math.max(maxActive, active)
      gate.started.resolve()
      await gate.release.promise
      active--
      log.push(`end:${args.id}`)
      return { content: String(args.id).toUpperCase() }
    },
    { effect, concurrencySafe, ...extra },
  )
  return {
    fixture,
    gates,
    log,
    get active() {
      return active
    },
    get maxActive() {
      return maxActive
    },
    started(id) {
      return gates.get(id).started.promise
    },
    release(id) {
      gates.get(id).release.resolve()
    },
  }
}

it('overlaps only safe bodies within the cap, drains for an exclusive barrier, and commits/model-orders mixed results', async () => {
  const j = journal(),
    safe = barrierBatch(['a', 'b', 'c', 'e']),
    writeGates = {
      started: Promise.withResolvers(),
      release: Promise.withResolvers(),
    }
  let active = 0,
    maxActive = 0,
    writeOverlap = false
  const exclusive = tool(
    'write',
    async (args) => {
      writeOverlap = active > 0
      active++
      maxActive = Math.max(maxActive, active)
      writeGates.started.resolve()
      await writeGates.release.promise
      active--
      return { content: 'WRITE' }
    },
    { effect: 'write', concurrencySafe: true },
  )
  const safeRun = safe.fixture.execute
  safe.fixture.execute = async (args, ctx) => {
    active++
    maxActive = Math.max(maxActive, active)
    try {
      return await safeRun(args, ctx)
    } finally {
      active--
    }
  }
  const seen = []
  let turns = 0
  const model = {
    async generate(request) {
      if (turns++ === 0)
        return {
          type: 'tools',
          calls: [
            call('a', 'safe', { id: 'a' }),
            call('b', 'safe', { id: 'b' }),
            call('c', 'safe', { id: 'c' }),
            call('d', 'write'),
            call('e', 'safe', { id: 'e' }),
          ],
        }
      seen.push(...request.messages.filter((m) => m.role === 'tool').map((m) => m.content))
      return { type: 'end' }
    },
  }
  const session = await openTextSession(j.store, model, {
    tools: [safe.fixture, exclusive],
    maxParallelToolCalls: 2,
  })
  try {
    await session.submit('run', 'batch')
    await Promise.all([safe.started('a'), safe.started('b')])
    expect(safe.maxActive).toBe(2)
    expect(maxActive).toBe(2)
    expect(safe.log).toEqual(['start:a', 'start:b'])
    // b finishes first and releases a slot while a is still running; c starts on that release.
    safe.release('b')
    await safe.started('c')
    expect(results(j.data)).toHaveLength(0)
    safe.release('c')
    await until(() => safe.log.includes('end:c'))
    expect(safe.log).toEqual(['start:a', 'start:b', 'end:b', 'start:c', 'end:c'])
    expect(results(j.data)).toHaveLength(0)
    expect(writeGates.started.settled).toBeUndefined()
    safe.release('a')
    await writeGates.started.promise
    expect(writeOverlap).toBe(false)
    expect(safe.log).not.toContain('start:e')
    expect(results(j.data).map((r) => r.content)).toEqual(['A', 'B', 'C'])
    await tick()
    expect(safe.log).not.toContain('start:e')
    writeGates.release.resolve()
    await safe.started('e')
    expect(results(j.data).map((r) => r.content)).toEqual(['A', 'B', 'C', 'WRITE'])
    expect(safe.log.at(-1)).toBe('start:e')
    safe.release('e')
    expect((await session.settled('run')).status).toBe('completed')
    expect(maxActive).toBeLessThanOrEqual(2)
    expect(seen).toEqual(['A', 'B', 'C', 'WRITE', 'E'])
    expect(results(j.data).map((r) => r.callId)).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(replayTextHistory(j.data).inputs[0].status).toBe('completed')
  } finally {
    for (const id of ['a', 'b', 'c', 'e']) safe.gates.get(id).release.resolve()
    writeGates.release.resolve()
    await session.close()
  }
})

it('keeps the default serial path: no overlap without explicit opt-in', async () => {
  const j = journal(),
    safe = barrierBatch(['a', 'b'])
  const model = {
    async generate() {
      return j.data.some((r) => r.fact.type === 'turn/end')
        ? { type: 'end' }
        : {
            type: 'tools',
            calls: [call('a', 'safe', { id: 'a' }), call('b', 'safe', { id: 'b' })],
          }
    },
  }
  // End after the tool result rather than recursively re-requesting the same batch.
  let requested = 0
  model.generate = async () => {
    if (requested++ === 0)
      return {
        type: 'tools',
        calls: [call('a', 'safe', { id: 'a' }), call('b', 'safe', { id: 'b' })],
      }
    return { type: 'end' }
  }
  const session = await openTextSession(j.store, model, { tools: [safe.fixture] })
  try {
    await session.submit('run', 'batch')
    await safe.started('a')
    await tick()
    await tick()
    expect(safe.log).toEqual(['start:a'])
    expect(safe.maxActive).toBe(1)
    safe.release('a')
    await safe.started('b')
    expect(safe.maxActive).toBe(1)
    safe.release('b')
    expect((await session.settled('run')).status).toBe('completed')
    expect(results(j.data).map((r) => r.content)).toEqual(['A', 'B'])
  } finally {
    safe.release('a')
    safe.release('b')
    await session.close()
  }
})

it.each([
  ['missing flag', { concurrencySafe: undefined }],
  ['false flag', { concurrencySafe: false }],
  ['non-true classifier', { concurrencySafe: () => 'yes' }],
  ['throwing classifier', { concurrencySafe: () => { throw Error('state unavailable') } }],
  ['deferred dynamic tool', { concurrencySafe: true, deferred: true }],
  ['unclassified effect even with an affirmative flag', { concurrencySafe: true, effect: 'unclassified' }],
  ['session-only write', { effect: 'write', sessionLocalWrite: true }, 'ask-changes'],
])('treats a tool with %s as an exclusive barrier', async (_, extra, approval) => {
  const j = journal(),
    safe = barrierBatch(['a', 'b'], { extra })
  let requested = 0
  const model = {
    async generate() {
      if (requested++ === 0)
        return {
          type: 'tools',
          calls: [call('a', 'safe', { id: 'a' }), call('b', 'safe', { id: 'b' })],
        }
      return { type: 'end' }
    },
  }
  const session = await openTextSession(j.store, model, {
    tools: [safe.fixture],
    maxParallelToolCalls: 2,
  })
  try {
    await session.submit('run', 'batch', { approval })
    await safe.started('a')
    await tick()
    await tick()
    expect(safe.log).toEqual(['start:a'])
    safe.release('a')
    await safe.started('b')
    expect(safe.maxActive).toBe(1)
    safe.release('b')
    expect((await session.settled('run')).status).toBe('completed')
  } finally {
    safe.release('a')
    safe.release('b')
    await session.close()
  }
})

it('re-reads a state-sensitive classifier immediately before launch and falls back to an exclusive barrier', async () => {
  const j = journal(),
    gates = new Map(['a', 'b', 'c'].map((id) => [id, { started: Promise.withResolvers(), release: Promise.withResolvers() }]))
  let active = 0,
    maxActive = 0,
    cChecks = 0
  const log = []
  const fixture = tool(
    'safe',
    async (args) => {
      const gate = gates.get(args.id)
      log.push(`start:${args.id}`)
      active++
      maxActive = Math.max(maxActive, active)
      gate.started.resolve()
      await gate.release.promise
      active--
      return { content: String(args.id).toUpperCase() }
    },
    {
      concurrencySafe: (args) => {
        if (args.id !== 'c') return true
        cChecks++
        return cChecks === 1
      },
    },
  )
  const seen = []
  let requested = 0
  const model = {
    async generate(request) {
      if (requested++ === 0)
        return {
          type: 'tools',
          calls: ['a', 'b', 'c'].map((id) => call(id, 'safe', { id })),
        }
      seen.push(...request.messages.filter((m) => m.role === 'tool').map((m) => m.content))
      return { type: 'end' }
    },
  }
  const session = await openTextSession(j.store, model, { tools: [fixture], maxParallelToolCalls: 2 })
  try {
    await session.submit('run', 'batch')
    await until(() => gates.has('a') && gates.has('b'))
    await Promise.all([gates.get('a').started.promise, gates.get('b').started.promise])
    gates.get('b').release.resolve()
    await until(() => cChecks >= 2)
    await tick()
    expect(log).toEqual(['start:a', 'start:b'])
    expect(results(j.data)).toHaveLength(0)
    gates.get('a').release.resolve()
    await gates.get('c').started.promise
    expect(results(j.data).map((r) => r.content)).toEqual(['A', 'B'])
    expect(log).toEqual(['start:a', 'start:b', 'start:c'])
    gates.get('c').release.resolve()
    expect((await session.settled('run')).status).toBe('completed')
    expect(maxActive).toBe(2)
    expect(seen).toEqual(['A', 'B', 'C'])
  } finally {
    for (const gate of gates.values()) gate.release.resolve()
    await session.close()
  }
})

it.each([
  ['confirmEachCall read tool under ask-changes', { confirmEachCall: true }, 'ask-changes'],
  ['explicit confirmation for a session write', { effect: 'write', sessionLocalWrite: true, confirmEachCall: true }, 'ask-changes'],
  ['execute even with a session write flag', { effect: 'execute', sessionLocalWrite: true }, 'ask-changes'],
  ['approval-required safe read under ask-all', {}, 'ask-all'],
])('keeps %s exclusive with sequential approvals and ordered receipts', async (_, extra, approval) => {
  const j = journal(),
    safe = barrierBatch(['a', 'b'], { extra })
  let requested = 0
  const model = {
    async generate() {
      if (requested++ === 0)
        return {
          type: 'tools',
          calls: [call('a', 'safe', { id: 'a' }), call('b', 'safe', { id: 'b' })],
        }
      return { type: 'end' }
    },
  }
  let pending = 0,
    maxPending = 0
  const session = await openTextSession(j.store, model, {
    tools: [safe.fixture],
    maxParallelToolCalls: 2,
    requestApproval: async () => {
      pending++
      maxPending = Math.max(maxPending, pending)
      await tick()
      pending--
      return 'allow'
    },
  })
  try {
    await session.submit('run', 'batch', { approval })
    await safe.started('a')
    await tick()
    await tick()
    expect(safe.log).toEqual(['start:a'])
    expect(j.data.filter((r) => r.fact.type === 'tool/approval')).toHaveLength(1)
    safe.release('a')
    await safe.started('b')
    expect(safe.maxActive).toBe(1)
    expect(maxPending).toBe(1)
    expect(j.data.filter((r) => r.fact.type === 'tool/approval')).toHaveLength(2)
    safe.release('b')
    expect((await session.settled('run')).status).toBe('completed')
    expect(results(j.data).map((r) => r.callId)).toEqual(['a', 'b'])
    expect(replayTextHistory(j.data).inputs[0].status).toBe('completed')
  } finally {
    safe.release('a')
    safe.release('b')
    await session.close()
  }
})

it('cancels started safe bodies, reports actual and cancelled receipts plus skipped calls in model order, and replays', async () => {
  const j = journal()
  const gates = new Map()
  const aborted = {}
  let active = 0,
    maxActive = 0
  const safe = tool('safe', async (args, ctx) => {
    const gate = { started: Promise.withResolvers(), release: Promise.withResolvers() }
    gates.set(args.id, gate)
    active++
    maxActive = Math.max(maxActive, active)
    gate.started.resolve()
    await new Promise((resolve) => {
      ctx.signal.addEventListener('abort', resolve, { once: true })
      gate.release.promise.then(resolve)
    })
    aborted[args.id] = ctx.signal.aborted
    active--
    if (args.id === 'b') throw ctx.signal.reason
    return { content: args.id.toUpperCase() }
  }, { concurrencySafe: true })
  const model = {
    generate: vi.fn(async () => ({
      type: 'tools',
      calls: ['a', 'b', 'c'].map((id) => call(id, 'safe', { id })),
    })),
  }
  const session = await openTextSession(j.store, model, {
    tools: [safe],
    maxParallelToolCalls: 2,
  })
  try {
    await session.submit('run', 'batch')
    await until(() => gates.has('a') && gates.has('b'))
    await Promise.all([gates.get('a').started.promise, gates.get('b').started.promise])
    const cancelling = session.cancel('run')
    await until(() => aborted.a === true && aborted.b === true)
    expect(gates.has('c')).toBe(false)
    gates.get('a').release.resolve()
    expect((await cancelling).status).toBe('stopped')
    expect(maxActive).toBe(2)
    expect(model.generate).toHaveBeenCalledTimes(1)
    expect(results(j.data).map((r) => [r.callId, r.content, r.errorCode])).toEqual([
      ['a', 'A', undefined],
      ['b', 'Cancelled after dispatch; the tool returned no result.', 'TOOL_CANCELLED'],
      ['c', 'Skipped before dispatch because the turn stopped.', 'TOOL_CANCELLED_BEFORE_DISPATCH'],
    ])
    expect(replayTextHistory(j.data).inputs[0].status).toBe('stopped')
    expect(session.unconfirmedTurn).toBeUndefined()
  } finally {
    for (const gate of gates.values()) gate.release.resolve()
    await session.close()
  }
})

it('stops at a parallel batch policy decision without issuing another model step', async () => {
  const j = journal(),
    safe = barrierBatch(['a', 'b'])
  let requested = 0
  const model = {
    async generate() {
      requested++
      if (requested === 1)
        return {
          type: 'tools',
          calls: [call('a', 'safe', { id: 'a' }), call('b', 'safe', { id: 'b' })],
        }
      return { type: 'end' }
    },
  }
  let preparedWith = 0,
    committed = 0
  const session = await openTextSession(j.store, model, {
    tools: [safe.fixture],
    maxParallelToolCalls: 2,
    openToolBatchPolicy: () => ({
      reset() {},
      prepare({ results }) {
        preparedWith = results.length
        return {
          stopCode: 'POLICY_STOP',
          commit() {
            committed++
            return true
          },
        }
      },
    }),
  })
  try {
    await session.submit('run', 'batch')
    await Promise.all([safe.started('a'), safe.started('b')])
    safe.release('b')
    safe.release('a')
    expect(await session.settled('run')).toMatchObject({ status: 'failed', code: 'POLICY_STOP' })
    expect(safe.maxActive).toBe(2)
    expect(preparedWith).toBe(2)
    expect(committed).toBe(1)
    expect(requested).toBe(1)
    expect(results(j.data).map((r) => r.content)).toEqual(['A', 'B'])
    expect(replayTextHistory(j.data).inputs[0].status).toBe('failed')
  } finally {
    safe.release('a')
    safe.release('b')
    await session.close()
  }
})

it('drains and aborts started siblings before a fatal body failure and never starts queued calls', async () => {
  const j = journal()
  const startedA = Promise.withResolvers(),
    releaseA = Promise.withResolvers(),
    startedB = Promise.withResolvers(),
    abortedB = Promise.withResolvers()
  let cStarted = false
  const safe = tool('safe', async (args, ctx) => {
    if (args.id === 'a') {
      startedA.resolve()
      await releaseA.promise
      throw Error('read failed')
    }
    if (args.id === 'b') {
      startedB.resolve()
      ctx.signal.addEventListener('abort', () => abortedB.resolve(), { once: true })
      await new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }))
    }
    cStarted = true
    return { content: 'never' }
  }, { concurrencySafe: true })
  const model = {
    generate: vi.fn(async () => ({
      type: 'tools',
      calls: ['a', 'b', 'c'].map((id) => call(id, 'safe', { id })),
    })),
  }
  const session = await openTextSession(j.store, model, { tools: [safe], maxParallelToolCalls: 2 })
  try {
    await session.submit('run', 'batch')
    await Promise.all([startedA.promise, startedB.promise])
    releaseA.resolve()
    await abortedB.promise
    expect(await session.settled('run')).toMatchObject({ status: 'failed', component: 'tool', code: 'TOOL_FAILED' })
    expect(cStarted).toBe(false)
    expect(model.generate).toHaveBeenCalledTimes(1)
    expect(j.data.some((r) => r.fact.type === 'tool/result')).toBe(false)
    expect(j.data.at(-1).fact.type).toBe('turn/failed')
    expect(replayTextHistory(j.data).inputs[0].status).toBe('failed')
  } finally {
    releaseA.resolve()
    await session.close()
  }
})

it('delays an approval-policy switch until overlapping safe receipts commit, then applies it before the next step', async () => {
  const j = journal(),
    safe = barrierBatch(['a', 'b'])
  const seenPolicies = []
  let requested = 0
  const model = {
    async generate(request) {
      seenPolicies.push(request.approval)
      if (requested++ === 0)
        return {
          type: 'tools',
          calls: [call('a', 'safe', { id: 'a' }), call('b', 'safe', { id: 'b' })],
        }
      return { type: 'end' }
    },
  }
  const session = await openTextSession(j.store, model, {
    tools: [safe.fixture],
    maxParallelToolCalls: 2,
  })
  try {
    await session.submit('run', 'batch')
    await Promise.all([safe.started('a'), safe.started('b')])
    const state = session.approvalState()
    let switched = false
    const switching = session
      .setApproval('run', state.start, state.revision, 'ask-all')
      .then((next) => {
        switched = true
        return next
      })
    await tick()
    await tick()
    expect(switched).toBe(false)
    expect(j.data.some((r) => r.fact.type === 'turn/approval-policy')).toBe(false)
    safe.release('b')
    safe.release('a')
    const next = await switching
    expect(next.policy).toBe('ask-all')
    expect((await session.settled('run')).status).toBe('completed')
    expect(j.data.filter((r) => r.fact.type === 'tool/result').map((r) => r.fact.callId)).toEqual(['a', 'b'])
    const policyAt = j.data.findIndex((r) => r.fact.type === 'turn/approval-policy')
    const lastResultAt = j.data.findLastIndex((r) => r.fact.type === 'tool/result')
    expect(policyAt).toBeGreaterThan(lastResultAt)
    expect(seenPolicies.at(-1)).toBe('ask-all')
    expect(replayTextHistory(j.data).inputs[0].status).toBe('completed')
  } finally {
    safe.release('a')
    safe.release('b')
    await session.close()
  }
})

it('preserves the existing unknown-outcome hold, aborts and drains siblings, and never starts queued calls', async () => {
  const j = journal()
  const startedA = Promise.withResolvers(),
    startedB = Promise.withResolvers(),
    abortedB = Promise.withResolvers()
  let cStarted = false
  const safe = tool('safe', async (args, ctx) => {
    if (args.id === 'a') {
      startedA.resolve()
      return { content: 'lost', errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true }
    }
    if (args.id === 'b') {
      startedB.resolve()
      ctx.signal.addEventListener('abort', () => abortedB.resolve(), { once: true })
      await new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }))
    }
    cStarted = true
    return { content: 'never' }
  }, { concurrencySafe: true })
  const model = {
    generate: vi.fn(async () => ({
      type: 'tools',
      calls: ['a', 'b', 'c'].map((id) => call(id, 'safe', { id })),
    })),
  }
  const session = await openTextSession(j.store, model, { tools: [safe], maxParallelToolCalls: 2 })
  try {
    await session.submit('run', 'batch')
    await Promise.all([startedA.promise, startedB.promise])
    await abortedB.promise
    await expect(session.settled('run')).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
    expect(cStarted).toBe(false)
    expect(session.unconfirmedTurn).toBe('run')
    const held = results(j.data)
    expect(held).toHaveLength(1)
    expect(held[0]).toMatchObject({
      callId: 'a',
      errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
    })
    expect(replayTextHistory(j.data).inputs[0].status).toBe('started')
  } finally {
    await session.close().catch(() => {})
  }
})

it('rejects non-positive or fractional parallel opt-in values', async () => {
  const j = journal()
  const model = { generate: async () => ({ type: 'end' }) }
  for (const value of [0, -1, 1.5, Number.NaN]) {
    await expect(
      openTextSession(j.store, model, { maxParallelToolCalls: value }),
    ).rejects.toMatchObject({ code: 'INVALID_TOOL_PARALLELISM' })
  }
})

it('applies admitted steering only after the complete ordered parallel batch', async () => {
  const j = journal(),
    safe = barrierBatch(['a', 'b'])
  let observed
  let requested = 0
  const model = {
    async generate(request) {
      if (requested++ === 0)
        return {
          type: 'tools',
          calls: [call('a', 'safe', { id: 'a' }), call('b', 'safe', { id: 'b' })],
        }
      observed = {
        tools: request.messages.filter((m) => m.role === 'tool').map((m) => m.content),
        last: request.messages.at(-1),
      }
      return { type: 'end' }
    },
  }
  const session = await openTextSession(j.store, model, {
    tools: [safe.fixture],
    maxParallelToolCalls: 2,
  })
  try {
    await session.submit('run', 'batch')
    await Promise.all([safe.started('a'), safe.started('b')])
    const steering = session.steer('s', 'Change course')
    await tick()
    expect(j.data.some((r) => r.fact.type === 'steer/applied')).toBe(false)
    safe.release('b')
    safe.release('a')
    await steering
    expect((await session.settled('run')).status).toBe('completed')
    expect(observed.tools).toEqual(['A', 'B'])
    expect(observed.last).toMatchObject({ role: 'user', content: 'Change course' })
    const lastResult = j.data.findLastIndex((r) => r.fact.type === 'tool/result')
    const applied = j.data.findIndex((r) => r.fact.type === 'steer/applied')
    expect(applied).toBeGreaterThan(lastResult)
    expect(replayTextHistory(j.data).inputs[0].status).toBe('completed')
  } finally {
    safe.release('a')
    safe.release('b')
    await session.close()
  }
})

it('cancels a pending approval without dispatching and records truthful skipped receipts for the whole batch', async () => {
  const j = journal()
  const approvalStarted = Promise.withResolvers()
  const execute = vi.fn(async () => ({ content: 'must not run' }))
  const safe = tool('safe', execute, { concurrencySafe: true })
  let requested = 0
  const model = {
    async generate() {
      if (requested++ === 0)
        return {
          type: 'tools',
          calls: [call('a', 'safe', { id: 'a' }), call('b', 'safe', { id: 'b' })],
        }
      return { type: 'end' }
    },
  }
  const session = await openTextSession(j.store, model, {
    tools: [safe],
    maxParallelToolCalls: 2,
    requestApproval: (_call, _ctx, _effect, _info, signal) =>
      new Promise((_, reject) => {
        approvalStarted.resolve()
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
  })
  try {
    await session.submit('run', 'batch', { approval: 'ask-all' })
    await approvalStarted.promise
    expect((await session.cancel('run')).status).toBe('stopped')
    expect(execute).not.toHaveBeenCalled()
    expect(results(j.data).map((r) => [r.callId, r.errorCode])).toEqual([
      ['a', 'TOOL_CANCELLED_BEFORE_DISPATCH'],
      ['b', 'TOOL_CANCELLED_BEFORE_DISPATCH'],
    ])
    expect(j.data.some((r) => r.fact.type === 'tool/approval')).toBe(false)
    expect(replayTextHistory(j.data).inputs[0].status).toBe('stopped')
  } finally {
    await session.close()
  }
})
