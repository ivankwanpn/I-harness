import { CuaError } from './errors.ts'
import type { WindowSize } from './types.ts'

/** The latest screenshot and the window size it was captured at. */
export interface ScreenshotFrame {
  /** Encoded screenshot pixels. */
  readonly width: number
  readonly height: number
  readonly window: WindowSize
}

/**
 * What the facade knows about one window's geometry.
 * - `screenshot`: the latest returned screenshot, or undefined before any.
 * - `observed`: a successful accessibility read covering this window or a
 *   screenshot at the current size. Selecting the window alone does not set it.
 */
export interface WindowGeometryState {
  readonly window: WindowSize
  readonly screenshot?: ScreenshotFrame | undefined
  readonly observed: boolean
}

export interface PointRequest {
  readonly x: number
  readonly y: number
  readonly relative?: boolean | undefined
}

export interface WindowPoint {
  readonly x: number
  readonly y: number
}

function windowDimension(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new CuaError('INVALID_ARGUMENT', 'Window ' + name + ' must be a positive number.')
  }
  return value
}

function clamp(value: number, max: number): number {
  if (!Number.isFinite(value) || value < 0) return 0
  return value > max ? max : value
}

/**
 * Resolve a model-supplied window target to window-local pixels.
 *
 * - Default: pixels in the latest screenshot. Needs a screenshot, and fails
 *   with `WINDOW_CHANGED` if the window size changed after that screenshot.
 *   Screenshot pixels are scaled to the window's current dimensions and
 *   clamped inside it.
 * - `relative: true`: integers 0..999 scaled to the window dimensions and
 *   clamped inside it. Requires an accessibility observation covering the
 *   window or a screenshot at the current size (`OBSERVATION_REQUIRED`).
 * - Moving the window without resizing never invalidates coordinates.
 */
export function resolveWindowPoint(state: WindowGeometryState, target: PointRequest): WindowPoint {
  const width = windowDimension(state.window.width, 'width')
  const height = windowDimension(state.window.height, 'height')
  if (typeof target !== 'object' || target === null) {
    throw new CuaError('INVALID_ARGUMENT', 'A pointer target needs coordinates.')
  }
  if (target.relative === true) {
    if (
      !Number.isInteger(target.x) ||
      !Number.isInteger(target.y) ||
      target.x < 0 ||
      target.x > 999 ||
      target.y < 0 ||
      target.y > 999
    ) {
      throw new CuaError('INVALID_ARGUMENT', 'Relative coordinates must be integers from 0 to 999.')
    }
    if (!state.observed) {
      throw new CuaError(
        'OBSERVATION_REQUIRED',
        'Observe the window with getAccessibilityTree() or getScreenshot() before using relative coordinates.',
      )
    }
    return {
      x: clamp(Math.round((target.x / 1000) * width), width - 1),
      y: clamp(Math.round((target.y / 1000) * height), height - 1),
    }
  }
  if (target.relative !== undefined && target.relative !== false) {
    throw new CuaError('INVALID_ARGUMENT', 'relative must be true, false or omitted.')
  }
  if (
    typeof target.x !== 'number' ||
    typeof target.y !== 'number' ||
    !Number.isFinite(target.x) ||
    !Number.isFinite(target.y) ||
    target.x < 0 ||
    target.y < 0
  ) {
    throw new CuaError('INVALID_ARGUMENT', 'Absolute coordinates must be finite, non-negative numbers.')
  }
  const screenshot = state.screenshot
  if (screenshot === undefined) {
    throw new CuaError('SCREENSHOT_REQUIRED', 'Take a screenshot before using absolute coordinates.')
  }
  if (screenshot.width <= 0 || screenshot.height <= 0) {
    throw new CuaError('INVALID_ARGUMENT', 'The screenshot has no pixel dimensions.')
  }
  if (screenshot.window.width !== width || screenshot.window.height !== height) {
    throw new CuaError(
      'WINDOW_CHANGED',
      'The window changed size since the last screenshot; take a new screenshot before using absolute coordinates.',
    )
  }
  return {
    x: clamp(Math.round((target.x * width) / screenshot.width), width - 1),
    y: clamp(Math.round((target.y * height) / screenshot.height), height - 1),
  }
}
