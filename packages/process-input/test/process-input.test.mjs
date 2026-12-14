import { getEventListeners } from 'node:events'
import { expect, it, vi } from 'vitest'
import { createProcessInputChannel, ProcessInputError } from '@ih-neo/process-input'

const binding = Object.freeze({ sessionId: 's', birth: 'b', jobId: 'job', runId: 'run' })
const input = Object.freeze({ requestId: 'r1', text: '讀🐈\n', eof: false })
const request = Object.freeze({ ...binding, ...input })
const next = Object.freeze({ ...request, requestId: 'r2' })
const receipt = Object.freeze({ ...binding, requestId: 'r1', bytes: 8, eof: false, confirmed: true })

it('sends only the approved bytes, then a separate EOF, preserving both receipts', async () => {
  const send = vi.fn(async () => true)
  const channel = createProcessInputChannel(binding, send)
  expect(send).not.toHaveBeenCalled()
  const first = await channel.dispatch(request)
  expect(first).toStrictEqual(receipt)
  expect(Object.isFrozen(first)).toBe(true)
  const [[payload, signal]] = send.mock.calls
  expect(payload).toStrictEqual(input)
  expect(signal.aborted).toBe(false)
  const end = { ...next, text: '', eof: true }
  const last = await channel.dispatch(end)
  expect(last).toStrictEqual({ ...receipt, requestId: 'r2', bytes: 0, eof: true })
  expect(send).toHaveBeenLastCalledWith({ requestId: 'r2', text: '', eof: true }, signal)
  expect(signal.aborted).toBe(true)
  await expect(channel.dispatch({ ...request })).resolves.toBe(first)
  await expect(channel.dispatch(end)).resolves.toBe(last)
  await expect(channel.dispatch(next)).rejects.toMatchObject({ code: 'PROCESS_INPUT_CONFLICT' })
  await expect(channel.dispatch({ ...next, requestId: 'r3' })).rejects.toMatchObject({
    code: 'PROCESS_INPUT_CLOSED',
  })
  expect(send).toHaveBeenCalledTimes(2)
})

it('accepts a full 4096 UTF-8 bytes including paired surrogates and optional final data', async () => {
  const send = vi.fn(() => true)
  const channel = createProcessInputChannel(binding, send)
  const full = '🐈'.repeat(1024)
  await expect(channel.dispatch({ ...request, text: full + 'a' })).rejects.toMatchObject({
    code: 'PROCESS_INPUT_INVALID',
  })
  await expect(channel.dispatch({ ...request, text: 'a'.repeat(4096) })).resolves.toMatchObject({
    bytes: 4096,
  })
  const end = { ...next, text: full, eof: true }
  await expect(channel.dispatch(end)).resolves.toMatchObject({ bytes: 4096, confirmed: true, eof: true })
  expect(send.mock.calls[1][0]).toStrictEqual({ requestId: 'r2', text: full, eof: true })
  expect(send).toHaveBeenCalledTimes(2)
})

it('rejects invalid requests without reserving IDs, polling, or calling the sender', async () => {
  const send = vi.fn(() => true)
  const channel = createProcessInputChannel(binding, send)
  const bad = [
    ...['', ' ', ' padded', 'n\0', '\udfff', '字'.repeat(86), null, undefined, 7].map((requestId) => ({
      requestId,
    })),
    ...[
      '',
      'x\0y',
      '\ud800',
      'x\udc00',
      '\ud800a\udfff',
      'a'.repeat(4097),
      '語'.repeat(1366),
      undefined,
      3,
      {},
      null,
    ].map((text) => ({ text })),
    { eof: 'true' },
    { eof: 0 },
    { eof: undefined },
    { extra: 'private' },
    { eof: true, text: '\0' },
  ]
  for (const fields of bad) {
    await expect(channel.dispatch({ ...request, ...fields })).rejects.toMatchObject({
      code: 'PROCESS_INPUT_INVALID',
    })
  }
  await expect(channel.dispatch(null)).rejects.toBeInstanceOf(ProcessInputError)
  expect(send).not.toHaveBeenCalled()
  await expect(channel.dispatch({ ...request, text: ' \r\n' })).resolves.toMatchObject({ bytes: 3 })
  channel.close()
})

it('rejects invalid owners, senders and timer bounds at construction', () => {
  const send = vi.fn()
  for (const bad of [
    null,
    {},
    { ...binding, runId: '' },
    { ...binding, birth: 1 },
    { ...binding, extra: 'x' },
  ]) {
    expect(() => createProcessInputChannel(bad, send)).toThrow('PROCESS_INPUT_INVALID')
  }
  expect(() => createProcessInputChannel(binding, null)).toThrow('PROCESS_INPUT_INVALID')
  for (const ackTimeoutMs of [0, -1, 1.5, 2_147_483_648, Infinity, NaN, '1']) {
    expect(() => createProcessInputChannel(binding, send, { ackTimeoutMs })).toThrow('PROCESS_INPUT_INVALID')
  }
  expect(send).not.toHaveBeenCalled()
})

it('checks every owner field before dispatch and before replay', async () => {
  const send = vi.fn(() => true)
  const channel = createProcessInputChannel(binding, send)
  for (const key of Object.keys(binding)) {
    await expect(channel.dispatch({ ...request, [key]: 'other' })).rejects.toMatchObject({
      code: 'PROCESS_INPUT_BINDING_MISMATCH',
    })
  }
  expect(send).not.toHaveBeenCalled()
  await channel.dispatch(request)
  channel.close()
  for (const key of Object.keys(binding)) {
    await expect(channel.dispatch({ ...request, [key]: 'other' })).rejects.toMatchObject({
      code: 'PROCESS_INPUT_BINDING_MISMATCH',
    })
  }
  expect(send).toHaveBeenCalledTimes(1)
})

it('snapshots identities and data, with no inherited fields, getters or raw exceptions', async () => {
  const owner = { ...binding }
  const original = { ...request }
  const send = vi.fn(() => true)
  const channel = createProcessInputChannel(owner, send)
  owner.birth = 'replacement'
  const read = vi.fn(() => 'replacement')
  const accessor = Object.defineProperty({ ...request }, 'text', { get: read })
  const trap = new Proxy(request, {
    ownKeys() {
      throw new Error('private details')
    },
  })
  for (const bad of [Object.create(request), accessor, trap]) {
    await expect(channel.dispatch(bad)).rejects.toMatchObject({ message: 'PROCESS_INPUT_INVALID' })
  }
  expect(read).not.toHaveBeenCalled()
  const result = channel.dispatch(original)
  Object.assign(original, { ...owner, text: 'replacement', eof: true })
  expect(await result).toStrictEqual(receipt)
  expect(send.mock.calls[0][0]).toStrictEqual(input)
  expect(Object.isFrozen(send.mock.calls[0][0])).toBe(true)
  expect(send).toHaveBeenCalledTimes(1)
  channel.close()
})

it('reserves before a reentrant send and never queues other requests', async () => {
  const ack = Promise.withResolvers()
  let replay
  const send = vi.fn(() => {
    replay = channel.dispatch({ ...request })
    return ack.promise
  })
  const channel = createProcessInputChannel(binding, send)
  const result = channel.dispatch(request)
  await expect(channel.dispatch(next)).rejects.toMatchObject({ code: 'PROCESS_INPUT_BUSY' })
  for (const changed of [{ text: '閱🐈\n' }, { eof: true }]) {
    await expect(channel.dispatch({ ...request, ...changed })).rejects.toMatchObject({
      code: 'PROCESS_INPUT_CONFLICT',
    })
  }
  ack.resolve(true)
  const first = await result
  expect(await replay).toBe(first)
  expect(send).toHaveBeenCalledTimes(1)
  send.mockImplementationOnce(() => true)
  await expect(channel.dispatch(next)).resolves.toStrictEqual({ ...receipt, requestId: 'r2' })
  await expect(channel.dispatch(request)).resolves.toBe(first)
  expect(send).toHaveBeenCalledTimes(2)
  channel.close()
})

it.each([
  [
    'throw',
    () => {
      throw new Error('private details')
    },
  ],
  ['reject', () => Promise.reject(new Error('private details'))],
  ['negative reply', () => false],
  ['missing reply', () => undefined],
  ['unexpected reply', () => ({ confirmed: true, secret: 'private details' })],
])('treats %s as unconfirmed, redacts details and prevents another send', async (_, reply) => {
  const send = vi.fn(reply)
  const channel = createProcessInputChannel(binding, send)
  const result = await channel.dispatch(request)
  expect(result).toStrictEqual({ ...receipt, confirmed: false })
  expect(send.mock.calls[0][1].aborted).toBe(true)
  await expect(channel.dispatch(request)).resolves.toBe(result)
  await expect(channel.dispatch({ ...request, text: 'changed' })).rejects.toMatchObject({
    code: 'PROCESS_INPUT_CONFLICT',
  })
  await expect(channel.dispatch(next)).rejects.toMatchObject({ code: 'PROCESS_INPUT_CLOSED' })
  expect(send).toHaveBeenCalledTimes(1)
})

it('times out a lost reply once, clears timers and ignores a late acknowledgement', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers()
  onTestFinished(() => vi.useRealTimers())
  const ack = Promise.withResolvers()
  const send = vi.fn(() => ack.promise)
  const channel = createProcessInputChannel(binding, send, { ackTimeoutMs: 15 })
  const caller = new AbortController()
  const first = channel.dispatch(request, caller.signal)
  const duplicate = channel.dispatch(request)
  expect(vi.getTimerCount()).toBe(1)
  await vi.advanceTimersByTimeAsync(14)
  const signal = send.mock.calls[0][1]
  expect(signal.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(signal.aborted).toBe(true)
  expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
  expect(vi.getTimerCount()).toBe(0)
  const missed = await first
  expect(missed).toStrictEqual({ ...receipt, confirmed: false })
  expect(await duplicate).toBe(missed)
  ack.resolve(true)
  await expect(channel.dispatch(request)).resolves.toBe(missed)
  await expect(channel.dispatch(next)).rejects.toMatchObject({ code: 'PROCESS_INPUT_CLOSED' })
  expect(send).toHaveBeenCalledTimes(1)
})

it('rejects a pre-cancelled request without exposing the reason or reserving its ID', async () => {
  const send = vi.fn(() => true)
  const channel = createProcessInputChannel(binding, send)
  const signal = AbortSignal.abort(new Error('private reason'))
  await expect(channel.dispatch(request, signal)).rejects.toMatchObject({
    name: 'ProcessInputError',
    code: 'PROCESS_INPUT_CANCELLED',
    message: 'PROCESS_INPUT_CANCELLED',
  })
  expect(send).not.toHaveBeenCalled()
  await expect(channel.dispatch(request)).resolves.toStrictEqual(receipt)
  channel.close()
})

it('limits in-flight cancellation to the original run and retains its unconfirmed receipt', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers()
  onTestFinished(() => vi.useRealTimers())
  const caller = new AbortController()
  const ack = Promise.withResolvers()
  const send = vi.fn(() => ack.promise)
  const channel = createProcessInputChannel(binding, send)
  const otherAck = Promise.withResolvers()
  const otherSend = vi.fn(() => otherAck.promise)
  const other = createProcessInputChannel({ ...binding, runId: 'other' }, otherSend)
  const second = other.dispatch({ ...request, runId: 'other' })
  const first = channel.dispatch(request, caller.signal)
  const lease = send.mock.calls[0][1]
  const reason = new Error('private reason')
  caller.abort(reason)
  expect(lease.aborted).toBe(true)
  expect(lease.reason).not.toBe(reason)
  expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
  expect(otherSend.mock.calls[0][1].aborted).toBe(false)
  expect(vi.getTimerCount()).toBe(1)
  const missed = await first
  expect(missed).toStrictEqual({ ...receipt, confirmed: false })
  ack.resolve(true)
  await expect(channel.dispatch(request)).resolves.toBe(missed)
  await expect(channel.dispatch(next)).rejects.toMatchObject({ code: 'PROCESS_INPUT_CLOSED' })
  expect(send).toHaveBeenCalledTimes(1)
  otherAck.resolve(true)
  await expect(second).resolves.toStrictEqual({ ...receipt, runId: 'other' })
  expect(vi.getTimerCount()).toBe(0)
  other.close()
})

it('does not let a duplicate caller cancel or replace an active dispatch', async () => {
  const caller = new AbortController()
  const duplicate = new AbortController()
  const ack = Promise.withResolvers()
  const send = vi.fn(() => ack.promise)
  const channel = createProcessInputChannel(binding, send)
  const first = channel.dispatch(request, caller.signal)
  const replay = channel.dispatch(request, duplicate.signal)
  expect(getEventListeners(duplicate.signal, 'abort')).toHaveLength(0)
  duplicate.abort()
  const again = channel.dispatch(request, duplicate.signal)
  expect(send.mock.calls[0][1].aborted).toBe(false)
  ack.resolve(true)
  const result = await first
  expect(result).toStrictEqual(receipt)
  expect(await replay).toBe(result)
  expect(await again).toBe(result)
  await expect(channel.dispatch(request, duplicate.signal)).resolves.toBe(result)
  expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
  expect(send).toHaveBeenCalledTimes(1)
  channel.close()
})

it('detaches a confirmed request before its caller can abort a later send', async () => {
  const caller = new AbortController()
  const ack = Promise.withResolvers()
  const send = vi.fn(() => ack.promise).mockResolvedValueOnce(true)
  const channel = createProcessInputChannel(binding, send)
  const first = await channel.dispatch(request, caller.signal)
  const second = channel.dispatch(next)
  caller.abort()
  expect(send.mock.calls[1][1].aborted).toBe(false)
  ack.resolve(true)
  await expect(second).resolves.toStrictEqual({ ...receipt, requestId: 'r2' })
  await expect(channel.dispatch(request)).resolves.toBe(first)
  channel.close()
})

it('honours cancellation inside send even when the sender immediately returns true', async () => {
  const caller = new AbortController()
  const channel = createProcessInputChannel(binding, () => {
    caller.abort()
    return true
  })
  await expect(channel.dispatch(request, caller.signal)).resolves.toStrictEqual({
    ...receipt,
    confirmed: false,
  })
  await expect(channel.dispatch(next)).rejects.toMatchObject({ code: 'PROCESS_INPUT_CLOSED' })
})

it('preserves a synchronous acknowledgement before an immediate caller abort', async () => {
  const caller = new AbortController()
  const channel = createProcessInputChannel(binding, () => true)
  const first = channel.dispatch(request, caller.signal)
  caller.abort()
  await expect(first).resolves.toStrictEqual(receipt)
  await expect(channel.dispatch(next)).resolves.toStrictEqual({ ...receipt, requestId: 'r2' })
  channel.close()
})

it('preserves an acknowledgement returned synchronously before the host closes', async () => {
  const send = vi.fn(() => true)
  const channel = createProcessInputChannel(binding, send)
  const result = channel.dispatch(request)
  channel.close()
  await expect(result).resolves.toStrictEqual(receipt)
  await expect(channel.dispatch(request)).resolves.toBe(await result)
  await expect(channel.dispatch(next)).rejects.toMatchObject({ code: 'PROCESS_INPUT_CLOSED' })
  expect(send).toHaveBeenCalledTimes(1)
})

it('closes before sending and during a synchronous dispatch without reopening on abort', async () => {
  const unused = vi.fn()
  const closed = createProcessInputChannel(binding, unused)
  closed.close()
  await expect(closed.dispatch(request)).rejects.toMatchObject({ code: 'PROCESS_INPUT_CLOSED' })
  expect(unused).not.toHaveBeenCalled()

  let retry
  const onAbort = vi.fn(() => {
    retry = channel.dispatch(next)
  })
  const send = vi.fn((_, signal) => {
    signal.addEventListener('abort', onAbort)
    channel.close()
    return true
  })
  const channel = createProcessInputChannel(binding, send)
  const result = channel.dispatch(request)
  await expect(retry).rejects.toMatchObject({ code: 'PROCESS_INPUT_CLOSED' })
  await expect(result).resolves.toStrictEqual({ ...receipt, confirmed: false })
  channel.close()
  expect(onAbort).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledTimes(1)
})

it('revokes an unresponsive sender without affecting a replacement run with the same job and request IDs', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers()
  onTestFinished(() => vi.useRealTimers())
  const oldAck = Promise.withResolvers()
  const oldSend = vi.fn(() => oldAck.promise)
  const old = createProcessInputChannel(binding, oldSend)
  const caller = new AbortController()
  const first = old.dispatch(request, caller.signal)
  old.close()
  expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0)
  expect(vi.getTimerCount()).toBe(0)
  expect(oldSend.mock.calls[0][1].aborted).toBe(true)
  const lost = await first
  expect(lost).toStrictEqual({ ...receipt, confirmed: false })

  const owner = { ...binding, runId: 'replacement' }
  const currentAck = Promise.withResolvers()
  const send = vi.fn(() => currentAck.promise)
  const current = createProcessInputChannel(owner, send)
  await expect(current.dispatch(request)).rejects.toMatchObject({ code: 'PROCESS_INPUT_BINDING_MISMATCH' })
  const second = current.dispatch({ ...owner, ...input })
  oldAck.reject(new Error('late private error'))
  old.close()
  await expect(old.dispatch(request)).resolves.toBe(lost)
  await expect(old.dispatch(next)).rejects.toMatchObject({ code: 'PROCESS_INPUT_CLOSED' })
  expect(send.mock.calls[0][1].aborted).toBe(false)
  currentAck.resolve(true)
  await expect(second).resolves.toStrictEqual({ ...receipt, ...owner })
  expect(vi.getTimerCount()).toBe(0)
  current.close()
  expect(oldSend).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledTimes(1)
})
