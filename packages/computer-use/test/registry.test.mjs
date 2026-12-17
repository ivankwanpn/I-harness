import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createComputerUseRegistry } from '../src/index.ts'

test('registers one provider and names the occupied provider on a second attempt', () => {
  const registry = createComputerUseRegistry()
  assert.equal(registry.provider, undefined)
  const release = registry.register('cua-windows')
  assert.equal(registry.provider, 'cua-windows')
  assert.throws(() => registry.register('cua-macos'), /already registered: cua-windows/)
  assert.throws(() => registry.register('cua-windows'), /already registered: cua-windows/)
  release()
  assert.equal(registry.provider, undefined)
})

test('a disposer is idempotent and cannot release a later registration', () => {
  const registry = createComputerUseRegistry()
  const first = registry.register('first')
  first()
  first()
  assert.equal(registry.provider, undefined)
  const second = registry.register('second')
  assert.equal(registry.provider, 'second')
  first()
  assert.equal(registry.provider, 'second')
  second()
  assert.equal(registry.provider, undefined)
})

test('rejects an empty provider name without taking the slot', () => {
  const registry = createComputerUseRegistry()
  assert.throws(() => registry.register(''), TypeError)
  assert.throws(() => registry.register('   '), TypeError)
  assert.equal(registry.provider, undefined)
})
