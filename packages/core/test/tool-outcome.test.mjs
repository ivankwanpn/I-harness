import { expect, it, vi } from 'vitest'
import { isUnconfirmedToolCode, openTextSession, replayTextHistory } from '@ih-neo/core'

const batch = ['first', 'second'].map((id) => ({ id, name: 'operation', argumentsJson: '{}' }))
const held = { code: 'TURN_OUTCOME_UNKNOWN', inputId: 'run' }

it('recognises every shared unconfirmed outcome code, including unconfirmed command cleanup', () => {
  for (const code of [
    'TOOL_TIMEOUT_OUTCOME_UNKNOWN',
    'TOOL_CANCELLED_OUTCOME_UNKNOWN',
    'TOOL_EXECUTION_OUTCOME_UNKNOWN',
    'PROCESS_INPUT_UNCONFIRMED',
    'COMMAND_CLEANUP_UNCONFIRMED',
  ])
    expect(isUnconfirmedToolCode(code), code).toBe(true)
  for (const code of ['COMMAND_TIMEOUT', 'COMMAND_CANCELLED', 'TOOL_TIMEOUT', undefined, null, 7])
    expect(isUnconfirmedToolCode(code), String(code)).toBe(false)
})

function fixture(effect, run, calls = batch) {
  const records = [],
    listeners = new Set()
  const journal = {
    sessionId: 'test',
    supportsToolFacts: true,
    read: async () => structuredClone(records),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async append(after, fact) {
      if (after !== records.length) throw Error('Unexpected revision')
      const record = { revision: after + 1, fact: structuredClone(fact) }
      records.push(record)
      for (const listener of listeners) listener(record)
      return record
    },
  }
  const generate = vi.fn(async ({ inputId, messages }) =>
    inputId === 'run' && messages.at(-1).role === 'user' ? { type: 'tools', calls } : { type: 'end' },
  )
  const tool = {
    definition: { name: 'operation', description: 'fixture', inputSchema: { type: 'object' } },
    effect,
    execute: vi.fn(run),
  }
  return {
    records,
    generate,
    execute: tool.execute,
    open: (options) => openTextSession(journal, { generate }, { tools: [tool], ...options }),
  }
}

it.each(['write', 'execute', 'unclassified'])(
  'holds a dispatched %s that loses its reply and never issues its sibling, even after reopening',
  async (effect) => {
    const effects = [],
      issued = Promise.withResolvers(),
      release = Promise.withResolvers()
    const f = fixture(effect, async (_, { callId }) => {
      effects.push(callId)
      issued.resolve()
      await release.promise
      throw Error('fixture-only detail')
    })
    const requestApproval = vi.fn(async () => 'allow'),
      notices = [],
      session = await f.open({ requestApproval })
    try {
      session.subscribe((notice) => notices.push(notice))
      await session.submit('run', 'apply', { approval: 'ask-all' })
      await issued.promise
      await session.submit('next', 'continue')
      const waiting = session.settled('run')
      release.resolve()
      await expect(waiting).rejects.toMatchObject(held)
      expect(session.unconfirmedTurn).toBe('run')
      expect(requestApproval).toHaveBeenCalledOnce()
      expect(effects).toEqual(['first'])
      expect(notices.filter((n) => n.type === 'committed').map((n) => n.record)).toEqual(f.records)
      expect(notices.at(-1)).toMatchObject({ type: 'fault', error: held })
      expect(f.records[2].fact).toMatchObject({ type: 'tool/request', calls: batch })
      const results = f.records.filter((r) => r.fact.type === 'tool/result')
      expect(results).toHaveLength(1)
      expect(results[0].fact).toMatchObject({
        inputId: 'run',
        start: 2,
        request: 3,
        callId: 'first',
        errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
      })
      expect(JSON.parse(results[0].fact.content)).toMatchObject({ status: 'outcome-unknown' })
      expect(results[0].fact.content).not.toContain('fixture-only detail')
      await expect(session.submit('other', 'later')).rejects.toMatchObject(held)
    } finally {
      release.resolve()
      await session.close()
    }

    const cold = await f.open({ requestApproval })
    try {
      expect(cold.eventsAfter(0)).toEqual(f.records)
      expect(replayTextHistory(f.records).inputs.map((i) => i.status)).toEqual(['started', 'queued'])
      expect(cold.unconfirmedTurn).toBe('run')
      await expect(cold.settled('run')).rejects.toMatchObject(held)
      await expect(cold.cancel('run')).rejects.toMatchObject(held)
      await expect(cold.resumeQueuedInput('next', cold.input('next').admitted)).rejects.toMatchObject(held)
      expect((await cold.submit('run', 'apply')).status).toBe('started')
      expect(f.generate).toHaveBeenCalledOnce()
      expect((await cold.acknowledgeInterruption('run', 2)).status).toBe('interrupted')
      expect((await cold.settled('next')).status).toBe('completed')
      expect((await cold.submit('run', 'apply')).status).toBe('interrupted')
      expect(f.generate).toHaveBeenCalledTimes(2)
      expect(requestApproval).toHaveBeenCalledOnce()
      expect(effects).toEqual(['first'])
    } finally {
      await cold.close()
    }
  },
)

it.each([
  ['invalid arguments', 'MODEL_INVALID_TOOL_CALL'],
  ['preparation', 'PREPARE_FAILED'],
  ['approval', 'APPROVAL_FAILED'],
  ['read', 'READ_FAILED'],
])('does not hold a turn after a failure in %s', async (stage, code) => {
  const fail = () => {
    throw Object.assign(Error('fixture failure'), { code })
  }
  const calls = stage === 'invalid arguments' ? [{ ...batch[0], argumentsJson: '[' }] : batch
  const f = fixture(stage === 'read' ? 'read' : 'write', fail, calls)
  const session = await f.open({
    toolsForInput: (_, id) => (stage === 'preparation' && id === 'run' ? fail() : []),
    requestApproval: stage === 'approval' ? fail : async () => 'allow',
  })
  try {
    await session.submit('run', 'apply', { approval: 'ask-all' })
    expect(await session.settled('run')).toMatchObject({ status: 'failed', code })
    expect(session.unconfirmedTurn).toBeUndefined()
    expect(f.execute).toHaveBeenCalledTimes(stage === 'read' ? 1 : 0)
    expect(f.records.some((r) => r.fact.type === 'tool/result')).toBe(false)
    await session.submit('next', 'continue')
    expect((await session.settled('next')).status).toBe('completed')
  } finally {
    await session.close()
  }
})

it.each([
  ['invalid output', {}, 'TOOL_EXECUTION_OUTCOME_UNKNOWN'],
  [
    'lost output',
    {
      get content() {
        throw Error('lost')
      },
    },
    'TOOL_EXECUTION_OUTCOME_UNKNOWN',
  ],
  [
    'reported timeout',
    { content: 'deadline', errorCode: 'TOOL_TIMEOUT_OUTCOME_UNKNOWN', outcomeUnknown: true },
    'TOOL_TIMEOUT_OUTCOME_UNKNOWN',
  ],
  [
    'unconfirmed command cleanup',
    {
      content: JSON.stringify({ status: 'cleanup-unconfirmed', cleanupConfirmed: false }),
      errorCode: 'COMMAND_CLEANUP_UNCONFIRMED',
      outcomeUnknown: true,
    },
    'COMMAND_CLEANUP_UNCONFIRMED',
  ],
])('preserves the hold for %s after dispatch', async (_, output, errorCode) => {
  const f = fixture('execute', async () => output, [batch[0]])
  const prepare = vi.fn(),
    session = await f.open({ openToolBatchPolicy: () => ({ prepare, reset() {} }) })
  try {
    await session.submit('run', 'apply')
    await expect(session.settled('run')).rejects.toMatchObject(held)
    expect(f.records.at(-1).fact).toMatchObject({ type: 'tool/result', callId: 'first', errorCode })
    if (output.outcomeUnknown) expect(f.records.at(-1).fact.content).toBe(output.content)
    expect(prepare).not.toHaveBeenCalled()
    expect(f.generate).toHaveBeenCalledOnce()
  } finally {
    await session.close()
  }
})

it('keeps the turn paused for unconfirmed command cleanup without dispatching a sibling or starting queued work', async () => {
  const output = {
    content: JSON.stringify({ status: 'cleanup-unconfirmed', cleanupConfirmed: false }),
    errorCode: 'COMMAND_CLEANUP_UNCONFIRMED',
    outcomeUnknown: true,
  }
  const issued = Promise.withResolvers(),
    release = Promise.withResolvers(),
    f = fixture('execute', async () => {
      issued.resolve()
      await release.promise
      return output
    }),
    session = await f.open()
  try {
    await session.submit('run', 'run a managed command')
    await issued.promise
    await session.submit('next', 'later')
    const waiting = session.settled('run')
    release.resolve()
    await expect(waiting).rejects.toMatchObject(held)
    expect(session.unconfirmedTurn).toBe('run')
    expect(f.execute).toHaveBeenCalledOnce()
    expect(f.execute.mock.calls[0][1].callId).toBe('first')
    expect(f.records.filter((r) => r.fact.type === 'tool/result')).toMatchObject([
      {
        fact: {
          callId: 'first',
          errorCode: 'COMMAND_CLEANUP_UNCONFIRMED',
          content: output.content,
        },
      },
    ])
    expect(f.generate).toHaveBeenCalledOnce()
    expect(session.input('next')?.status).toBe('queued')
    await expect(session.submit('other', 'still blocked')).rejects.toMatchObject(held)
    await expect(session.resumeQueuedInput('next', session.input('next').admitted)).rejects.toMatchObject(held)
  } finally {
    release.resolve()
    await session.close()
  }
})

it.each(['tool/request', 'tool/approval', 'tool/result'])(
  'stops before the next dispatch when cancelled at the %s receipt',
  async (type) => {
    const stopped = Promise.withResolvers(),
      f = fixture('write', async () => ({ content: 'written' })),
      session = await f.open({ requestApproval: async () => 'allow' })
    try {
      session.subscribe(({ record }) => {
        if (record?.fact.type === type) stopped.resolve(session.cancel('run'))
      })
      await session.submit('run', 'apply', { approval: type === 'tool/approval' ? 'ask-all' : 'scoped' })
      expect((await stopped.promise).status).toBe('stopped')
      const issued = type === 'tool/result' ? 1 : 0
      expect(f.execute).toHaveBeenCalledTimes(issued)
      expect(session.unconfirmedTurn).toBeUndefined()
      expect(f.records.filter((r) => r.fact.type === 'tool/result')).toHaveLength(issued)
    } finally {
      await session.close()
    }
  },
)

it.each([
  ['cancel', 'abort', 'TOOL_CANCELLED_OUTCOME_UNKNOWN'],
  ['cancel', 'failure', 'TOOL_EXECUTION_OUTCOME_UNKNOWN'],
  ['close', 'failure', 'TOOL_EXECUTION_OUTCOME_UNKNOWN'],
  ['cancel', 'success', undefined],
])('drains a write on %s and preserves a late %s', async (operation, outcome, code) => {
  const issued = Promise.withResolvers()
  const f = fixture('write', async (_, { signal }) => {
    issued.resolve()
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
    if (outcome === 'abort') throw signal.reason
    if (outcome === 'failure') throw Error('lost reply')
    return { content: 'written' }
  })
  const session = await f.open()
  try {
    await session.submit('run', 'apply')
    await issued.promise
    if (operation === 'close') await session.close()
    else if (code) await expect(session.cancel('run')).rejects.toMatchObject(held)
    else expect((await session.cancel('run')).status).toBe('stopped')
    const results = f.records.filter((r) => r.fact.type === 'tool/result')
    expect(results).toHaveLength(1)
    expect(results[0].fact).toMatchObject({
      callId: 'first',
      ...(code ? { errorCode: code } : { content: 'written' }),
    })
    expect(replayTextHistory(f.records).inputs[0].status).toBe(code ? 'started' : 'stopped')
    expect(f.execute).toHaveBeenCalledOnce()
    expect(f.generate).toHaveBeenCalledOnce()
  } finally {
    await session.close()
  }
})

it('allows recovery when a write tool explicitly reports that preparation failed', async () => {
  const refusal = { content: 'unavailable', errorCode: 'NOT_READY' }
  const f = fixture('write', async () => refusal, [batch[0]])
  const session = await f.open()
  try {
    await session.submit('run', 'apply')
    expect((await session.settled('run')).status).toBe('completed')
    expect(session.unconfirmedTurn).toBeUndefined()
    expect(f.generate.mock.calls[1][0].messages.at(-1)).toMatchObject({ ...refusal, isError: true })
  } finally {
    await session.close()
  }
})

it('preserves a host-specific unknown outcome when the original turn can still verify the result', async () => {
  const f = fixture('execute', async () => ({
    content:'external service lost its receipt', errorCode:'FIXTURE_DISCONNECTED', outcomeUnknown:true,
  }),[batch[0]])
  const session = await f.open({ effectRecovery: { check: () => undefined, observe: () => true } })
  try {
    await session.submit('run','deliver once')
    expect((await session.settled('run')).status).toBe('completed')
    const row = f.records.find(r => r.fact.type === 'tool/result')
    expect(row.fact).toMatchObject({outcomeUnknown:true,errorCode:'FIXTURE_DISCONNECTED'})
    expect(f.execute).toHaveBeenCalledOnce()
    expect(f.generate).toHaveBeenCalledTimes(2)
    expect(replayTextHistory(f.records)).toEqual(session.snapshot())
    const invalid = structuredClone(f.records)
    delete invalid.find(r => r.fact.type === 'tool/result').fact.errorCode
    expect(() => replayTextHistory(invalid)).toThrow('Invalid text-session history')
  } finally { await session.close() }
})
