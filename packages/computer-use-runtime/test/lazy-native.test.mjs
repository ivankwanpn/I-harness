import { describe, expect, it } from 'vitest'
import { createLazyWindowsNativePort } from '../src/lazy-windows-native.ts'
import { createReadOnlyFakeNative } from './helpers.mjs'

describe('lazy Windows native adapter', () => {
  it('does not call the provider factory until the first native operation and reuses one provider', async () => {
    const fake = createReadOnlyFakeNative()
    let factoryCalls = 0
    const lazy = createLazyWindowsNativePort(() => {
      factoryCalls += 1
      return fake.native
    })
    expect(factoryCalls).toBe(0)
    expect(fake.state.calls).toHaveLength(0)

    const caps = await lazy.getCapabilities()
    expect(caps.sessionLocked).toBe(false)
    expect(factoryCalls).toBe(1)
    expect(fake.calls('getCapabilities')).toHaveLength(1)

    await Promise.all([lazy.listApps(), lazy.findApps('dem')])
    await lazy.resolveApp('Demo')
    expect(factoryCalls).toBe(1)
    expect(fake.calls('listApps')).toHaveLength(1)
    expect(fake.calls('findApps')).toHaveLength(1)
    expect(fake.calls('resolveApp')).toHaveLength(1)

    await lazy.dispose()
    await lazy.dispose()
    expect(fake.state.disposeCalls).toBe(1)
    expect(factoryCalls).toBe(1)
    await expect(lazy.listApps()).rejects.toThrow(/disposed/)
    expect(factoryCalls).toBe(1)
  })

  it('disposes before first use without constructing a provider and rejects later work', async () => {
    let factoryCalls = 0
    const lazy = createLazyWindowsNativePort(() => {
      factoryCalls += 1
      throw new Error('factory must not run')
    })
    await expect(lazy.dispose()).resolves.toBeUndefined()
    expect(factoryCalls).toBe(0)
    await expect(lazy.getCapabilities()).rejects.toThrow(/disposed/)
    expect(factoryCalls).toBe(0)
  })

  it('propagates a dispose failure once without retrying and still refuses later operations', async () => {
    const fake = createReadOnlyFakeNative()
    let factoryCalls = 0
    const lazy = createLazyWindowsNativePort(() => {
      factoryCalls += 1
      return fake.native
    })
    await lazy.getCapabilities()
    fake.state.hooks.dispose = {
      impl: () => {
        throw new Error('raw-dispose-error')
      },
    }
    await expect(lazy.dispose()).rejects.toThrow('raw-dispose-error')
    await expect(lazy.dispose()).rejects.toThrow('raw-dispose-error')
    expect(fake.state.disposeCalls).toBe(1)
    expect(factoryCalls).toBe(1)
    await expect(lazy.listApps()).rejects.toThrow(/disposed/)
  })

  it('requires a factory function', () => {
    expect(() => createLazyWindowsNativePort(null)).toThrow(TypeError)
  })

  it('forwards getInputActivity lazily and fails closed when the provider cannot sample', async () => {
    const fake = createReadOnlyFakeNative()
    let activity = { keyboardAt: 123 }
    fake.native.getInputActivity = async () => {
      fake.state.calls.push({ method: 'getInputActivity', args: [] })
      return activity
    }
    let factoryCalls = 0
    const lazy = createLazyWindowsNativePort(() => {
      factoryCalls += 1
      return fake.native
    })
    expect(factoryCalls).toBe(0)
    await expect(lazy.getInputActivity()).resolves.toEqual({ keyboardAt: 123 })
    expect(factoryCalls).toBe(1)
    activity = {}
    await expect(lazy.getInputActivity()).resolves.toEqual({})
    expect(fake.calls('getInputActivity')).toHaveLength(2)
    await lazy.dispose()

    const bare = createLazyWindowsNativePort(() => createReadOnlyFakeNative().native)
    await expect(bare.getInputActivity()).rejects.toThrow(/input-activity/)
    await bare.dispose()
  })
})
