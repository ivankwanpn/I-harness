import { describe, expect, it } from 'vitest'
import {
  associateOriginalHeldState,
  originalHeldStateFor,
} from '../src/original-held-state.ts'

function originalLock() {
  let state = true
  return {
    get held() {
      return state
    },
    set held(value) {
      state = value
    },
  }
}

describe('original held state issuer', () => {
  it('reads the untouched original getter and rejects replacement or a forged receiver', () => {
    const lock = {
      get held() {
        return true
      },
    }
    associateOriginalHeldState(lock)
    const state = originalHeldStateFor(lock)
    expect(state).toBeDefined()
    expect(state.read()).toBe(true)
    expect(() => state.read.call({})).toThrow('Original held state receiver required')
    expect(() => associateOriginalHeldState(lock)).toThrow('Original held getter required')

    Object.defineProperty(lock, 'held', {
      configurable: true,
      get() {
        return true
      },
    })
    expect(() => originalHeldStateFor(lock)).toThrow('Changed original held getter')
  })

  it('rejects proxies, missing getters and setters paired with the getter', () => {
    const proxied = new Proxy(originalLock(), {})
    expect(() => associateOriginalHeldState(proxied)).toThrow('Original held getter required')
    expect(originalHeldStateFor(proxied)).toBeUndefined()
    expect(() => associateOriginalHeldState({ held: true })).toThrow('Original held getter required')
    const withSetter = originalLock()
    associateOriginalHeldState(withSetter)
    expect(() => originalHeldStateFor(withSetter)).toThrow('Changed original held getter')
    expect(originalHeldStateFor(undefined)).toBeUndefined()
  })
})
