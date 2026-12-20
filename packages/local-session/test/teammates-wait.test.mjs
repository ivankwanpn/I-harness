import { getEventListeners } from 'node:events'
import { expect, it, vi } from 'vitest'
import { notifyTeammateCommit, waitForTeammateState } from '../src/teammates-wait.mjs'

const root = 'team/one'
const events = 'events-one'
const sample = (read) => ({ ids: { events }, read })
const untilReady = (state, expired) => state.ready ? 'ready' : expired ? 'timeout' : undefined

it('does not miss a commit during the initial read, even with a stalled fallback clock', async () => {
  const stopped = new AbortController()
  const sleep = vi.fn(async () => { throw Error('Should not sleep') })
  const read = vi.fn()
    .mockImplementationOnce(async () => {
      notifyTeammateCommit(root, events)
      notifyTeammateCommit(root, events)
      return { state: { ready: false } }
    })
    .mockResolvedValueOnce({ state: { ready: true } })
  expect(await waitForTeammateState(root, sample(read), stopped.signal, 30_000, { sleep }, untilReady)).toBe('ready')
  expect(read).toHaveBeenCalledTimes(2)
  expect(sleep).not.toHaveBeenCalled()
  expect(getEventListeners(stopped.signal, 'abort')).toHaveLength(0)
})

it('keeps separate journals independent, rechecks a remote change and never extends the deadline', async () => {
  let time = 0
  const closing = new AbortController()
  const reads = []
  const reader = sample(async () => {
    reads.push(time)
    notifyTeammateCommit('team/other', events)
    notifyTeammateCommit(root, 'events-other')
    if (reads.length > 4) throw Error('Unrelated journal woke this wait')
    return { state: { ready: time >= 4000 } }
  })
  const timing = { now: () => time, sleep: async (ms) => { time += ms } }
  expect(await waitForTeammateState(root, reader, closing.signal, 5000, timing, untilReady)).toBe('ready')
  expect(reads).toEqual([0, 2000, 4000])
  time = 0
  reads.length = 0
  expect(await waitForTeammateState(root, reader, closing.signal, 2050, timing, untilReady)).toBe('timeout')
  expect(reads).toEqual([0, 2000, 2050])
  expect(getEventListeners(closing.signal, 'abort')).toHaveLength(0)
})

it('rechecks the target after unrelated changes and measures one deadline from admission', async () => {
  const closing = new AbortController()
  let clock = 10, round = 0
  const pauses = []
  const reader = sample(async () => ({ state: { ready: false } }))
  const result = await waitForTeammateState(root, reader, closing.signal, 700, {
    now: () => clock,
    sleep(ms) {
      pauses.push(ms)
      if (++round <= 2) {
        clock += 125
        notifyTeammateCommit(root, events)
      } else clock += ms
    },
  }, untilReady)
  expect(result).toBe('timeout')
  expect(pauses).toEqual([700, 575, 450])
})

it('does not publish a stale read or start another read when cancellation wins in flight', async () => {
  const closing = new AbortController()
  const controller = new AbortController()
  const reader = sample(vi.fn(async () => {
    notifyTeammateCommit(root, events)
    controller.abort()
    return { state: { ready: true } }
  }))
  const observe = vi.fn(untilReady)
  const wait = () => waitForTeammateState(root, reader, closing.signal, 5000, { signal: controller.signal }, observe)
  await expect(wait()).rejects.toMatchObject({ code: 'TEAMMATE_ABORTED' })
  await expect(wait()).rejects.toMatchObject({ code: 'TEAMMATE_ABORTED' })
  expect(reader.read).toHaveBeenCalledOnce()
  expect(observe).not.toHaveBeenCalled()
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  expect(getEventListeners(closing.signal, 'abort')).toHaveLength(0)
})

it('clears the long timer and both subscriptions on stop, read failure and zero-time probes', async () => {
  const controller = new AbortController()
  const closing = new AbortController()
  const timing = { signal: controller.signal }
  const entered = Promise.withResolvers()
  const read = vi.fn(async () => {
    entered.resolve()
    return { state: { ready: false } }
  })
  vi.useFakeTimers()
  try {
    const scheduled = vi.getTimerCount()
    const pending = waitForTeammateState(root, sample(read), closing.signal, 300_000, timing, untilReady)
    await entered.promise
    await Promise.resolve()
    expect(vi.getTimerCount()).toBe(scheduled + 1)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'TEAMMATE_ABORTED' })
    expect(vi.getTimerCount()).toBe(scheduled)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    expect(getEventListeners(closing.signal, 'abort')).toHaveLength(0)
    read.mockRejectedValueOnce(new Error('cannot read ledger'))
    await expect(waitForTeammateState(root, sample(read), closing.signal, 100, {}, untilReady)).rejects.toThrow('cannot read ledger')
    expect(await waitForTeammateState(root, sample(read), closing.signal, 0, {}, untilReady)).toBe('timeout')
    expect(getEventListeners(closing.signal, 'abort')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(scheduled)
    expect(read).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
  }
})
