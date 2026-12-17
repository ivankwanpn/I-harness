import { expect, test, vi } from 'vitest'
import { createComputerUseHost, createComputerUseInputGate } from '../src/index.ts'
import { createFakeNative, createPresenter, prepareWindow } from './helpers.mjs'

function manualGate(options = {}) {
  let time = options.start ?? 0
  const sleeps = []
  const gate = createComputerUseInputGate({
    sample: options.sample ?? (() => ({})),
    now: options.now ?? (() => time),
    sleep:
      options.sleep ??
      (async (ms) => {
        sleeps.push(ms)
        time += ms
      }),
    ...(options.policy === undefined ? {} : { policy: options.policy }),
  })
  return {
    gate,
    sleeps,
    get time() {
      return time
    },
  }
}

const request = { method: 'click', useSystemInput: false }

test('validates options and accepts the same policy shape as the core', () => {
  expect(() => createComputerUseInputGate(null)).toThrow(TypeError)
  expect(() => createComputerUseInputGate([])).toThrow(TypeError)
  expect(() => createComputerUseInputGate({})).toThrow(TypeError)
  expect(() => createComputerUseInputGate({ sample: () => ({}), now: 'clock' })).toThrow(TypeError)
  expect(() => createComputerUseInputGate({ sample: () => ({}), sleep: 'timer' })).toThrow(TypeError)
  expect(() => createComputerUseInputGate({ sample: () => ({}), policy: { quietForMs: 0 } })).toThrow(TypeError)
  expect(() => createComputerUseInputGate({ sample: () => ({}), policy: 'sometimes' })).toThrow(TypeError)
})

test('proceeds immediately with no qualifying activity and skips sampling when policy is off', async () => {
  const idle = manualGate({ sample: () => ({}) })
  await expect(idle.gate.beforeInput(request)).resolves.toBe('proceed')
  expect(idle.sleeps).toEqual([])

  let offSamples = 0
  const off = createComputerUseInputGate({
    sample: () => {
      offSamples += 1
      return null
    },
    now: () => 100,
    sleep: async () => {
      throw new Error('off policy must not sleep')
    },
    policy: 'off',
  })
  await expect(off.beforeInput(request)).resolves.toBe('proceed')
  expect(offSamples).toBe(0)
})

test('waits out the quiet interval using sampled timestamps and then proceeds', async () => {
  const harness = manualGate({ sample: () => ({ keyboardAt: 0 }) })
  await expect(harness.gate.beforeInput(request)).resolves.toBe('proceed')
  expect(harness.sleeps).toEqual([500])
  expect(harness.time).toBe(500)
})

test('refuses USER_ACTIVE at the deadline when sampled keyboard activity stays recent', async () => {
  let time = 0
  const sleeps = []
  let samples = 0
  const gate = createComputerUseInputGate({
    sample: () => {
      samples += 1
      return { keyboardAt: time }
    },
    now: () => time,
    sleep: async (ms) => {
      sleeps.push(ms)
      time += ms
    },
  })
  await expect(gate.beforeInput(request)).resolves.toBe('USER_ACTIVE')
  expect(sleeps.reduce((total, ms) => total + ms, 0)).toBe(2000)
  expect(sleeps.every((ms) => ms > 0 && ms <= 500)).toBe(true)
  expect(time).toBe(2000)
  expect(samples).toBe(5)
})

test('waits for unreadable samples and returns INPUT_GAP_TIMEOUT only at the deadline', async () => {
  const unreadable = manualGate({ sample: () => null })
  await expect(unreadable.gate.beforeInput(request)).resolves.toBe('INPUT_GAP_TIMEOUT')
  expect(unreadable.sleeps).toEqual([2000])

  let calls = 0
  const recovers = manualGate({
    sample: () => {
      calls += 1
      return calls === 1 ? null : {}
    },
  })
  await expect(recovers.gate.beforeInput(request)).resolves.toBe('proceed')
  expect(recovers.sleeps).toEqual([2000])
  expect(calls).toBe(2)

  const small = { quietForMs: 100, maxWaitMs: 300 }
  for (const malformed of [
    undefined,
    'quiet',
    42,
    [],
    new Date(0),
    new Map(),
    { keyboardAt: Number.NaN },
    { pointerAt: Infinity },
    { keyboardAt: '1' },
  ]) {
    const bad = manualGate({ sample: () => malformed, policy: small })
    await expect(bad.gate.beforeInput(request)).resolves.toBe('INPUT_GAP_TIMEOUT')
    expect(bad.sleeps).toEqual([300])
  }
  const throwing = manualGate({
    sample: () => {
      throw new Error('SAMPLER-SECRET')
    },
    policy: small,
  })
  await expect(throwing.gate.beforeInput(request)).resolves.toBe('INPUT_GAP_TIMEOUT')
  expect(throwing.sleeps).toEqual([300])
})

test('honors the keyboard versus all events policy and partial overrides', async () => {
  const keyboardOnly = manualGate({ start: 1000, sample: () => ({ pointerAt: 990 }) })
  await expect(keyboardOnly.gate.beforeInput(request)).resolves.toBe('proceed')
  expect(keyboardOnly.sleeps).toEqual([])

  const all = manualGate({
    start: 1000,
    sample: () => ({ pointerAt: 950 }),
    policy: { events: 'all' },
  })
  await expect(all.gate.beforeInput(request)).resolves.toBe('proceed')
  expect(all.sleeps).toEqual([450])
  expect(all.time).toBe(1450)

  const tight = manualGate({
    start: 0,
    sample: () => ({ keyboardAt: 50 }),
    policy: { quietForMs: 500, maxWaitMs: 100 },
  })
  await expect(tight.gate.beforeInput(request)).resolves.toBe('USER_ACTIVE')
  expect(tight.sleeps).toEqual([100])
})

test('fails closed on clock, sleep and abort problems without hanging', async () => {
  let samples = 0
  const badNow = manualGate({
    now: () => {
      throw new Error('CLOCK-SECRET')
    },
    sample: () => {
      samples += 1
      return {}
    },
  })
  await expect(badNow.gate.beforeInput(request)).resolves.toBe('INPUT_GAP_TIMEOUT')
  expect(samples).toBe(0)

  const nonFinite = manualGate({ now: () => Number.NaN })
  await expect(nonFinite.gate.beforeInput(request)).resolves.toBe('INPUT_GAP_TIMEOUT')

  const throwingSleep = manualGate({
    sample: () => ({ keyboardAt: 0 }),
    sleep: async () => {
      throw new Error('SLEEP-SECRET')
    },
  })
  await expect(throwingSleep.gate.beforeInput(request)).resolves.toBe('INPUT_GAP_TIMEOUT')

  const frozenClock = manualGate({
    sample: () => ({ keyboardAt: 0 }),
    sleep: async () => {},
  })
  await expect(frozenClock.gate.beforeInput(request)).resolves.toBe('INPUT_GAP_TIMEOUT')

  const preAborted = new AbortController()
  preAborted.abort()
  let abortedSamples = 0
  const aborted = createComputerUseInputGate({
    sample: () => {
      abortedSamples += 1
      return {}
    },
    now: () => 0,
    sleep: async () => {},
  })
  await expect(aborted.beforeInput(request, { signal: preAborted.signal })).resolves.toBe('INPUT_GAP_TIMEOUT')
  expect(abortedSamples).toBe(0)

  const controller = new AbortController()
  let sleepSamples = 0
  const midWait = createComputerUseInputGate({
    sample: () => {
      sleepSamples += 1
      return { keyboardAt: 0 }
    },
    now: () => 0,
    sleep: async () => {
      controller.abort()
    },
  })
  await expect(midWait.beforeInput(request, { signal: controller.signal })).resolves.toBe('INPUT_GAP_TIMEOUT')
  expect(sleepSamples).toBe(1)
})

test('default sleep uses timers bounded by the core policy', async () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(1000)
    const gate = createComputerUseInputGate({
      sample: () => ({ keyboardAt: 900 }),
    })
    let settled = false
    const pending = gate.beforeInput(request).then((result) => {
      settled = true
      return result
    })
    await vi.advanceTimersByTimeAsync(399)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toBe('proceed')
    expect(settled).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

test('composes with the host as its inputGate and gates native dispatch on quiet', async () => {
  const fake = createFakeNative()
  const presenter = createPresenter()
  let time = 0
  const sleeps = []
  const gate = createComputerUseInputGate({
    sample: () => ({ keyboardAt: 0 }),
    now: () => time,
    sleep: async (ms) => {
      sleeps.push(ms)
      time += ms
    },
  })
  const host = createComputerUseHost({
    native: fake.native,
    presenter: presenter.presenter,
    inputGate: gate,
  })
  const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
  await session.getAccessibilityTree({ appHandle, windowId })
  await expect(
    session.click({ appHandle, windowId, target: { elementId: 'el-1' } }),
  ).resolves.toEqual({ dispatched: true })
  expect(sleeps).toEqual([500])
  expect(time).toBe(500)
  expect(fake.calls('dispatch')).toHaveLength(1)
  expect(fake.calls('dispatch')[0].args[2]).toMatchObject({
    method: 'click',
    target: { elementId: 'el-1' },
    useSystemInput: false,
  })
  await session.close()
  await host.dispose()
})

test('host composition refuses USER_ACTIVE before native dispatch when user input continues', async () => {
  const fake = createFakeNative()
  const presenter = createPresenter()
  let time = 0
  const gate = createComputerUseInputGate({
    sample: () => ({ keyboardAt: time }),
    now: () => time,
    sleep: async (ms) => {
      time += ms
    },
  })
  const host = createComputerUseHost({
    native: fake.native,
    presenter: presenter.presenter,
    inputGate: gate,
  })
  const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
  await session.getAccessibilityTree({ appHandle, windowId })
  await expect(
    session.click({ appHandle, windowId, target: { elementId: 'el-1' } }),
  ).rejects.toMatchObject({ code: 'USER_ACTIVE', outcomeUnknown: false })
  expect(time).toBe(2000)
  expect(fake.calls('dispatch')).toHaveLength(0)
  await session.close()
  await host.dispose()
})
