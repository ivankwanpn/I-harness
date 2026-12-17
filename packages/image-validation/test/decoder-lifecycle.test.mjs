import { afterEach, beforeEach, expect, it, vi } from 'vitest'
vi.mock('node:child_process', { spy: true })
import { fork } from 'node:child_process'
import { InvalidImageError, validateImage } from '@ih-neo/image-validation'
import { imageInput, pngWithIdat, rgbPng } from './fixtures.mjs'

const info = { width: 1, height: 1, frames: 1 }
const png = (index) => imageInput(rgbPng(1, 1, [index, 0, 0]), 'image/png')
const forks = () => vi.mocked(fork).mock.calls.length

beforeEach(() => {
  vi.mocked(fork).mockClear()
})
afterEach(() => {
  vi.useRealTimers()
})

/** Let validateImage's post-acquire continuations run and return the spawned decoders. */
async function spawnedChildren(count) {
  for (let turn = 0; turn < 100; turn++) {
    await Promise.resolve()
    if (forks() >= count) {
      return vi.mocked(fork).mock.results.slice(-count).map((result) => {
        expect(result.type).toBe('return')
        return result.value
      })
    }
  }
  throw new Error(`Expected ${count} decoder children to be spawned`)
}
async function spawnedChild() {
  const [child] = await spawnedChildren(1)
  return child
}

/** Kill implementation where SIGTERM is ignored and only SIGKILL reaches the real child. */
function forwardingSigkill(child, signals) {
  const originalKill = child.kill.bind(child)
  return vi.spyOn(child, 'kill').mockImplementation((signal) => {
    signals.push(signal ?? 'SIGTERM')
    return signal === 'SIGKILL' ? originalKill('SIGKILL') : true
  })
}

it('spawns one decoder per uncached success or refusal and serves repeats from the cache', async () => {
  const valid = png(201)
  expect(await validateImage(valid)).toEqual(info)
  expect(forks()).toBe(1)
  expect(await validateImage(valid)).toEqual(info)
  expect(forks()).toBe(1)

  const corrupt = imageInput(pngWithIdat(1, 1, Buffer.from('bad zlib payload')), 'image/png')
  expect(await validateImage(corrupt).catch((error) => error)).toBeInstanceOf(InvalidImageError)
  expect(forks()).toBe(2)
  const cached = await validateImage(corrupt).catch((error) => error)
  expect(cached).toBeInstanceOf(InvalidImageError)
  expect(cached.message).toBe('Invalid image: image cannot be fully decoded or exceeds dimension/frame limits')
  expect(forks()).toBe(2)
}, 30000)

it('kills the decoder on abort and settles only after that child has exited', async () => {
  const controller = new AbortController()
  const reason = new Error('abort the running decoder')
  const pending = validateImage(png(202), { signal: controller.signal })
  const child = await spawnedChild()
  expect(child.pid).toBeGreaterThan(0)
  const kill = vi.spyOn(child, 'kill')
  const settled = pending.catch((error) => error)
  controller.abort(reason)
  const error = await settled
  expect(error).toBe(reason)
  expect(error).not.toBeInstanceOf(InvalidImageError)
  expect(kill).toHaveBeenCalled()
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  kill.mockRestore()
  expect(forks()).toBe(1)

  // The aborted decode was not cached; the next call starts a fresh child and succeeds.
  expect(await validateImage(png(202))).toEqual(info)
  expect(forks()).toBe(2)
}, 30000)

it('kills the decoder at the 5 second deadline and settles only after exit', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const pending = validateImage(png(203))
  const child = await spawnedChild()
  expect(child.pid).toBeGreaterThan(0)
  const kill = vi.spyOn(child, 'kill')
  const settled = pending.catch((error) => error)
  await vi.advanceTimersByTimeAsync(5000)
  const error = await settled
  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(InvalidImageError)
  expect(error.message).toBe('Image validation timed out after 5 seconds')
  expect(kill).toHaveBeenCalled()
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  kill.mockRestore()
  vi.useRealTimers()
  expect(forks()).toBe(1)

  // The timeout was not cached; the same bytes decode when a slot is available again.
  expect(await validateImage(png(203))).toEqual(info)
  expect(forks()).toBe(2)
}, 30000)

it('escalates to SIGKILL after the grace period when a timed-out decoder ignores SIGTERM', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const pending = validateImage(png(204))
  const child = await spawnedChild()
  const signals = []
  const kill = forwardingSigkill(child, signals)
  const settled = pending.catch((error) => error)
  await vi.advanceTimersByTimeAsync(5000)
  expect(signals).toEqual(['SIGTERM'])
  await vi.advanceTimersByTimeAsync(1000)
  const error = await settled
  expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(InvalidImageError)
  expect(error.message).toBe('Image validation timed out after 5 seconds')
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  kill.mockRestore()
  vi.useRealTimers()
  // The forced exit still settles with the original timeout error and releases the slot.
  expect(await validateImage(png(204))).toEqual(info)
}, 30000)

it('escalates to SIGKILL after the grace period when an aborted decoder ignores SIGTERM', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const controller = new AbortController()
  const reason = new Error('abort after the grace period')
  const pending = validateImage(png(205), { signal: controller.signal })
  const child = await spawnedChild()
  const signals = []
  const kill = forwardingSigkill(child, signals)
  const settled = pending.catch((error) => error)
  controller.abort(reason)
  expect(signals).toEqual(['SIGTERM'])
  await vi.advanceTimersByTimeAsync(1000)
  const error = await settled
  expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
  expect(error).toBe(reason)
  expect(error).not.toBeInstanceOf(InvalidImageError)
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  kill.mockRestore()
  vi.useRealTimers()
}, 30000)

it('rejects with a bounded infrastructure error and releases both slots when SIGKILL is also ignored', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const first = validateImage(png(206))
  const second = validateImage(png(207))
  const children = await spawnedChildren(2)
  const signals = []
  const killSpies = children.map((child) =>
    vi.spyOn(child, 'kill').mockImplementation((signal) => {
      signals.push(signal ?? 'SIGTERM')
      return true
    }),
  )
  const settled = Promise.all([first.catch((error) => error), second.catch((error) => error)])
  await vi.advanceTimersByTimeAsync(5000)
  expect(signals).toEqual(['SIGTERM', 'SIGTERM'])
  await vi.advanceTimersByTimeAsync(1000)
  expect(signals).toEqual(['SIGTERM', 'SIGTERM', 'SIGKILL', 'SIGKILL'])
  await vi.advanceTimersByTimeAsync(1000)
  const outcomes = await settled
  for (const error of outcomes) {
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(InvalidImageError)
    expect(error.message).toBe('Image validator decoder did not exit after termination')
  }
  expect(signals).toEqual(['SIGTERM', 'SIGTERM', 'SIGKILL', 'SIGKILL'])
  // The caller settled at the bounded deadline while the simulated children had not exited.
  expect(children.every((child) => child.exitCode === null && child.signalCode === null)).toBe(true)
  for (const kill of killSpies) kill.mockRestore()
  vi.useRealTimers()

  // Both concurrency slots were released; two fresh validations run immediately.
  const fresh = await Promise.all([validateImage(png(208)), validateImage(png(209))])
  expect(fresh).toEqual([info, info])
}, 30000)
