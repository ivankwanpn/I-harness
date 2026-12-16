import { expect, it, onTestFinished, vi } from 'vitest'
import { openTextSession } from '@ih-neo/core'
import { PackageError } from '@ih-neo/package-host'
import { mountSessionTools } from '../src/tool-profile.mjs'

const definition = { name: 'lazy', description: 'Fixture', inputSchema: { type: 'object' } }
const call = { id: 'one', name: definition.name, argumentsJson: '{}' }
const privateDetail = 'FIXTURE_PRIVATE_DETAIL'

async function profile(effect, mount, timeoutMs) {
  const { host, tools } = await mountSessionTools([], [
    { id: 'optional', tools: [{ definition, effect, timeoutMs }], mount },
  ])
  onTestFinished(() => host.close())
  return { host, tools }
}

async function open(effect, mount, timeoutMs) {
  const { host, tools } = await profile(effect, mount, timeoutMs)
  const records = [],
    listeners = new Set()
  const journal = {
    sessionId: 'setup',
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
  const generate = vi.fn(async ({ inputId, step, start }) =>
    inputId === 'run' && step === start ? { type: 'tools', calls: [call] } : { type: 'end' },
  )
  const session = await openTextSession(journal, { generate }, { tools })
  onTestFinished(() => session.close())
  await session.submit('run', 'Use the fixture.')
  const results = () => records.map(({ fact }) => fact).filter((fact) => fact.type === 'tool/result')
  return { host, session, generate, results }
}

it.each([
  ['write', 60000],
  ['execute', undefined],
  ['unclassified', 60000],
  ['read', undefined],
  [undefined, 60000],
])('stops during lazy mount (%s) without dispatching or holding the queue', async (effect, timeoutMs) => {
  const mounting = Promise.withResolvers(),
    ready = Promise.withResolvers(),
    execute = vi.fn()
  const { host, session, results } = await open(
    effect,
    () => {
      mounting.resolve()
      return ready.promise
    },
    timeoutMs,
  )
  try {
    await mounting.promise
    await session.submit('next', 'Continue.')
    expect(await session.cancel('run')).toMatchObject({ status: 'stopped' })
    expect(session.unconfirmedTurn).toBeUndefined()
    expect(await session.settled('next')).toMatchObject({ status: 'completed' })
    if (effect === 'read' || effect === undefined) expect(results()).toEqual([])
  } finally {
    ready.resolve({ execute })
  }
  await host.mount('optional')
  expect(execute).not.toHaveBeenCalled()
})

it('checks cancellation again after resolving the execution method', async () => {
  const controller = new AbortController()
  const execute = vi.fn()
  const { tools } = await profile('write', () => ({
    get execute() {
      controller.abort(Error(privateDetail))
      return execute
    },
  }))
  expect(await tools[0].execute({}, { signal: controller.signal })).toEqual({
    errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH',
    content: 'The tool call was cancelled before dispatch.',
  })
  expect(execute).not.toHaveBeenCalled()
})

function failDuringCleanup(scope) {
  let retry = false
  scope.onDispose(() => {
    if (retry) return
    retry = true
    throw Error(privateDetail)
  })
  throw Error(privateDetail)
}

it.each([
  [
    'write',
    'PACKAGE_MOUNT_FAILED',
    () => {
      throw Object.assign(Error(privateDetail), { code: privateDetail })
    },
  ],
  [
    'execute',
    'PACKAGE_MOUNT_FAILED',
    () => {
      throw new PackageError(privateDetail, 'optional')
    },
  ],
  ['write', 'PACKAGE_CLEANUP_FAILED', failDuringCleanup],
  ['execute', 'INVALID_TOOL_PACKAGE', () => ({})],
  [
    'unclassified',
    'INVALID_TOOL_PACKAGE',
    () => ({
      get execute() {
        throw Error(privateDetail)
      },
    }),
  ],
])('returns a safe refusal for %s setup failure (%s)', async (effect, errorCode, mount) => {
  const { session, generate, results } = await open(effect, mount)
  expect(await session.settled('run')).toMatchObject({ status: 'completed' })
  expect(session.unconfirmedTurn).toBeUndefined()
  expect(results()).toMatchObject([{ errorCode, content: expect.stringMatching(/not dispatched/i) }])
  expect(JSON.stringify(results())).not.toContain(privateDetail)
  expect(generate.mock.calls[1][0].messages.at(-1)).toMatchObject({
    role: 'tool',
    errorCode,
    isError: true,
    content: results()[0].content,
  })
})

it.each([
  ['write', undefined],
  ['execute', 60000],
  ['unclassified', undefined],
])('holds the turn if the %s service itself throws a package error', async (effect, timeoutMs) => {
  const execute = vi.fn(() => {
    throw new PackageError('PACKAGE_MOUNT_FAILED', privateDetail)
  })
  const lookup = vi.fn(() => execute)
  const service = Object.defineProperty({}, 'execute', { get: lookup })
  const { session, results } = await open(effect, () => service, timeoutMs)
  await expect(session.settled('run')).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
  expect(session.unconfirmedTurn).toBe('run')
  expect(lookup).toHaveBeenCalledOnce()
  expect(execute).toHaveBeenCalledOnce()
  expect(execute.mock.contexts[0]).toBe(service)
  expect(results()).toMatchObject([{ errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN' }])
  expect(JSON.stringify(results())).not.toContain(privateDetail)
})

it('keeps a read failure as a failed turn without an uncertain result', async () => {
  const { session, results } = await open('read', () => ({
    async execute() {
      throw Object.assign(Error(privateDetail), { code: 'READ_FAILED' })
    },
  }))
  expect(await session.settled('run')).toMatchObject({ status: 'failed', code: 'READ_FAILED' })
  expect(session.unconfirmedTurn).toBeUndefined()
  expect(results()).toEqual([])
})

it('preserves an uncertain cancellation once a write without a deadline has started', async () => {
  const issued = Promise.withResolvers()
  const { session, results } = await open('write', () => ({
    async execute(name, args, { signal }) {
      issued.resolve()
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      throw signal.reason
    },
  }))
  await issued.promise
  await expect(session.cancel('run')).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
  expect(session.unconfirmedTurn).toBe('run')
  expect(results()).toMatchObject([{ errorCode: 'TOOL_CANCELLED_OUTCOME_UNKNOWN' }])
})

it('returns a tool timeout to the model and continues the turn instead of holding it', async () => {
  const issued = Promise.withResolvers()
  const { session, generate, results } = await open(
    'write',
    () => ({
      async execute(_name, _args, _context, operation) {
        issued.resolve(operation)
        await new Promise((resolve) => operation.addEventListener('abort', resolve, { once: true }))
        return { content: 'late producer value' }
      },
    }),
    25,
  )
  const operation = await issued.promise
  expect(await session.settled('run')).toMatchObject({ status: 'completed' })
  expect(operation.aborted).toBe(true)
  expect(session.unconfirmedTurn).toBeUndefined()
  expect(results()).toMatchObject([{ errorCode: 'TOOL_TIMEOUT' }])
  expect(JSON.parse(results()[0].content)).toMatchObject({
    status: 'timed-out',
    reason: 'deadline',
    cleanup: 'unconfirmed',
  })
  expect(generate).toHaveBeenCalledTimes(2)
  expect(generate.mock.calls[1][0].messages.at(-1)).toMatchObject({
    role: 'tool',
    errorCode: 'TOOL_TIMEOUT',
    isError: true,
  })
})

it('returns TOOL_CANCELLED and stops the turn when Stop aborts a budgeted write', async () => {
  const issued = Promise.withResolvers()
  const { session, results } = await open(
    'write',
    () => ({
      async execute(_name, _args, _context, operation) {
        issued.resolve(operation)
        await new Promise((resolve) => operation.addEventListener('abort', resolve, { once: true }))
        return { content: 'late producer value' }
      },
    }),
    60000,
  )
  const operation = await issued.promise
  expect(await session.cancel('run')).toMatchObject({ status: 'stopped' })
  expect(operation.aborted).toBe(true)
  expect(session.unconfirmedTurn).toBeUndefined()
  expect(results()).toMatchObject([{ errorCode: 'TOOL_CANCELLED' }])
  expect(JSON.parse(results()[0].content)).toMatchObject({
    status: 'cancelled',
    reason: 'cancelled',
    cleanup: 'unconfirmed',
  })
})
