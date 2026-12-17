import assert from 'node:assert/strict'
import { test } from 'vitest'
import { CuaError, resolveWindowPoint } from '../src/index.ts'

const window = { width: 1000, height: 500 }

function code(expected, fn) {
  assert.throws(fn, (error) => error instanceof CuaError && error.code === expected)
}

test('absolute coordinates need a screenshot', () => {
  code('SCREENSHOT_REQUIRED', () => resolveWindowPoint({ window, observed: false }, { x: 10, y: 10 }))
})

test('absolute coordinates are screenshot pixels scaled to the window and clamped', () => {
  const state = {
    window,
    screenshot: { width: 500, height: 250, window },
    observed: true,
  }
  assert.deepEqual(resolveWindowPoint(state, { x: 100, y: 50 }), { x: 200, y: 100 })
  assert.deepEqual(resolveWindowPoint(state, { x: 0, y: 0 }), { x: 0, y: 0 })
  assert.deepEqual(resolveWindowPoint(state, { x: 500, y: 250 }), { x: 999, y: 499 })
  assert.deepEqual(resolveWindowPoint(state, { x: 1e9, y: 1e9 }), { x: 999, y: 499 })
})

test('a screenshot captured at the same size keeps pixel coordinates unchanged', () => {
  const state = {
    window,
    screenshot: { width: 1000, height: 500, window },
    observed: true,
  }
  assert.deepEqual(resolveWindowPoint(state, { x: 123, y: 456 }), { x: 123, y: 456 })
})

test('resizing after a screenshot rejects absolute coordinates with WINDOW_CHANGED', () => {
  const resized = { width: 1200, height: 600 }
  const state = {
    window: resized,
    screenshot: { width: 500, height: 250, window },
    observed: true,
  }
  code('WINDOW_CHANGED', () => resolveWindowPoint(state, { x: 100, y: 50 }))
})

test('relative coordinates need an observation and accept only integers from 0 to 999', () => {
  code('OBSERVATION_REQUIRED', () => resolveWindowPoint({ window, observed: false }, { x: 500, y: 500, relative: true }))
  const state = { window, observed: true }
  assert.deepEqual(resolveWindowPoint(state, { x: 500, y: 500, relative: true }), { x: 500, y: 250 })
  assert.deepEqual(resolveWindowPoint(state, { x: 0, y: 0, relative: true }), { x: 0, y: 0 })
  assert.deepEqual(resolveWindowPoint(state, { x: 999, y: 999, relative: true }), { x: 999, y: 499 })
  code('INVALID_ARGUMENT', () => resolveWindowPoint(state, { x: -1, y: 0, relative: true }))
  code('INVALID_ARGUMENT', () => resolveWindowPoint(state, { x: 1000, y: 0, relative: true }))
  code('INVALID_ARGUMENT', () => resolveWindowPoint(state, { x: 1.5, y: 0, relative: true }))
})

test('relative coordinates clamp at the inside edge of small windows', () => {
  const state = { window: { width: 100, height: 50 }, observed: true }
  assert.deepEqual(resolveWindowPoint(state, { x: 999, y: 999, relative: true }), { x: 99, y: 49 })
  assert.deepEqual(resolveWindowPoint(state, { x: 500, y: 500, relative: true }), { x: 50, y: 25 })
  assert.deepEqual(resolveWindowPoint(state, { x: 0, y: 0, relative: true }), { x: 0, y: 0 })
})

test('a screenshot establishes relative coordinates as well', () => {
  const state = { window, screenshot: { width: 500, height: 250, window }, observed: true }
  assert.deepEqual(resolveWindowPoint(state, { x: 500, y: 500, relative: true }), { x: 500, y: 250 })
})

test('rejects invalid absolute coordinates and an invalid relative flag', () => {
  const state = { window, screenshot: { width: 500, height: 250, window }, observed: true }
  code('INVALID_ARGUMENT', () => resolveWindowPoint(state, { x: -1, y: 0 }))
  code('INVALID_ARGUMENT', () => resolveWindowPoint(state, { x: Number.NaN, y: 0 }))
  code('INVALID_ARGUMENT', () => resolveWindowPoint(state, { x: 0, y: Infinity }))
  code('INVALID_ARGUMENT', () => resolveWindowPoint(state, { x: '10', y: 0 }))
  code('INVALID_ARGUMENT', () => resolveWindowPoint(state, { x: 0, y: 0, relative: 'yes' }))
  code('INVALID_ARGUMENT', () => resolveWindowPoint({ window: { width: 0, height: 500 }, observed: true }, { x: 0, y: 0, relative: true }))
})
