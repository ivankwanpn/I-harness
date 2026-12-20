// Node fake worker for @ih-neo/computer-use-windows tests. It speaks the same JSON Lines
// protocol as src/worker.ps1 but touches no Windows API. Behaviour is selected through env.
import { appendFileSync } from 'node:fs'

const args = process.argv.slice(2)
const modeIndex = args.indexOf('--mode')
const workerMode = modeIndex >= 0 ? (args[modeIndex + 1] ?? '') : 'read-only'
const inputEnabled = workerMode === 'input'
const mode = process.env.FAKE_WORKER_MODE ?? 'normal'
const lockSetting = process.env.FAKE_LOCK_STATE ?? 'unknown'
const inputError = process.env.FAKE_INPUT_ERROR
const inputResult = process.env.FAKE_INPUT_RESULT
const logPath = process.env.FAKE_WORKER_LOG
const delayMethod = process.env.FAKE_DELAY_METHOD
const delayMs = Number(process.env.FAKE_DELAY_MS ?? '0')
const minimizedHwnds = new Set(String(process.env.FAKE_MINIMIZED_HWND ?? '').split(',').filter(Boolean))
const lifecycleResult = process.env.FAKE_LIFECYCLE_RESULT
const axShape = process.env.FAKE_AX_SHAPE
const activityResult = process.env.FAKE_ACTIVITY_RESULT
const activityAgeMs = process.env.FAKE_ACTIVITY_AGE_MS
const activityNowTick = process.env.FAKE_ACTIVITY_NOW_TICK
const activityLastTick = process.env.FAKE_ACTIVITY_LAST_TICK
const releaseResult = process.env.FAKE_RELEASE_RESULT
const crashMethod = process.env.FAKE_CRASH_METHOD
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const SECRET = 'C:\\Users\\SecretOwner\\private-notes.txt'
const inputMethods = new Set(['mouseMove', 'click', 'toggleMouse', 'drag', 'scroll', 'typeText', 'pressKey', 'sendKeyEvent'])
const elementMethods = new Set(['invoke', 'performAction', 'setValue', 'selectText'])
const lifecycleMethods = new Set(['activate', 'show'])
const elementActions = new Set([
  'invoke', 'toggle', 'expand', 'collapse', 'select', 'addToSelection', 'removeFromSelection', 'scrollIntoView',
])

const apps = [
  { path: 'C:\\Apps\\Alpha\\alpha.exe', name: 'Alpha Tool', pid: 101 },
  { path: 'C:\\Apps\\Beta\\beta.exe', name: 'Beta Viewer', pid: 202 },
  { path: 'C:\\Apps\\Dup\\one.exe', name: 'Duplicate Name', pid: 301 },
  { path: 'C:\\Apps\\Dup\\two.exe', name: 'Duplicate Name', pid: 302 },
]
const windowsByPath = new Map([
  ['C:\\Apps\\Alpha\\alpha.exe', [{ hwnd: 'a1b2', title: 'Alpha Main' }, { hwnd: 'c3d4', title: '' }]],
  ['C:\\Apps\\Beta\\beta.exe', [{ hwnd: 'b001', title: 'Beta Main' }]],
])
const sizes = new Map([['a1b2', 640], ['c3d4', 200], ['b001', 800]])
let active = 0
let lockAlternate = 0
let snapshotSerial = 0
let currentSnapshot = null
const heldInputs = []

function log(entry) {
  if (logPath) appendFileSync(logPath, JSON.stringify(entry) + '\n')
}
function send(frame) {
  process.stdout.write(JSON.stringify(frame) + '\n')
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
function alphaTree() {
  return {
    role: 'window',
    name: 'Alpha Window',
    children: [
      { role: 'group', name: 'Panel', children: [{ role: 'button', name: 'OK' }] },
      { role: 'button', name: 'Cancel' },
    ],
  }
}
function indexTree(node, counter) {
  const indexed = { ...node, index: counter.next++ }
  if (Array.isArray(node.children)) indexed.children = node.children.map((child) => indexTree(child, counter))
  return indexed
}
function lockState() {
  switch (lockSetting) {
    case 'unlocked': return { locked: false }
    case 'locked': return { locked: true }
    case 'alternate': {
      const step = lockAlternate++
      return { locked: step % 3 === 0 ? false : step % 3 === 1 ? true : null }
    }
    case 'malformed': return { locked: 'maybe' }
    case 'missing': return {}
    default: return { locked: null }
  }
}
function insideWindow(hwnd, x, y) {
  const width = sizes.get(hwnd)
  if (width === undefined) return false
  const height = Math.round(width * 0.75)
  return typeof x === 'number' && Number.isFinite(x) && x >= 0 && x < width &&
    typeof y === 'number' && Number.isFinite(y) && y >= 0 && y < height
}
function validInput(method, params) {
  if (method === 'mouseMove' || method === 'click' || method === 'scroll') {
    return insideWindow(params.hwnd, params.x, params.y)
  }
  if (method === 'drag') {
    return insideWindow(params.hwnd, params.fromX, params.fromY) && insideWindow(params.hwnd, params.toX, params.toY)
  }
  if (method === 'typeText') return typeof params.text === 'string' && params.text.length > 0 && params.text.length <= 4096
  if (method === 'pressKey') return Number.isInteger(params.vk) && Array.isArray(params.modifiers)
  return false
}
function fakeEvents(method, params) {
  const modifiers = Array.isArray(params.modifiers) ? params.modifiers.length : 0
  switch (method) {
    case 'mouseMove': return 1
    case 'click': return 1 + 2 * modifiers + 2 * params.count
    case 'drag': return 1 + 2 * modifiers + 2 + 12
    case 'scroll': return 1 + Math.abs(params.verticalSteps) + Math.abs(params.horizontalSteps)
    case 'typeText': return 2 * params.text.length
    case 'pressKey': return 2 + 2 * modifiers
    default: return 1
  }
}
function fakeInputResult() {
  switch (inputResult) {
    case 'missing-dispatched': return { ok: true, result: {} }
    case 'missing-events': return { ok: true, result: { dispatched: true } }
    case 'false-dispatched': return { ok: true, result: { dispatched: false, events: 1 } }
    case 'string-dispatched': return { ok: true, result: { dispatched: 'true', events: 1 } }
    case 'zero-events': return { ok: true, result: { dispatched: true, events: 0 } }
    case 'negative-events': return { ok: true, result: { dispatched: true, events: -1 } }
    case 'string-events': return { ok: true, result: { dispatched: true, events: '2' } }
    case 'fractional-events': return { ok: true, result: { dispatched: true, events: 1.5 } }
    case 'null-result': return { ok: true, result: null }
    case 'array-result': return { ok: true, result: [] }
    default: return undefined
  }
}

function fakeLifecycleResult() {
  switch (lifecycleResult) {
    case 'unchanged': return { ok: true, result: { dispatched: true, foregroundChanged: false } }
    case 'unknown-foreground': return { ok: true, result: { dispatched: true, foregroundChanged: null } }
    case 'missing-foreground': return { ok: true, result: { dispatched: true } }
    case 'string-foreground': return { ok: true, result: { dispatched: true, foregroundChanged: 'yes' } }
    case 'missing-dispatched': return { ok: true, result: { foregroundChanged: true } }
    case 'false-dispatched': return { ok: true, result: { dispatched: false, foregroundChanged: false } }
    case 'null-result': return { ok: true, result: null }
    case 'array-result': return { ok: true, result: [] }
    default: return { ok: true, result: { dispatched: true, foregroundChanged: true } }
  }
}

function fakeActivityResult() {
  switch (activityResult) {
    case 'never': return { ok: true, result: { ageMs: null } }
    case 'error': return { ok: false, code: 'INPUT_ACTIVITY_UNAVAILABLE', message: SECRET }
    case 'unknown-error': return { ok: false, code: SECRET, message: SECRET }
    case 'missing': return { ok: true, result: {} }
    case 'negative': return { ok: true, result: { ageMs: -1 } }
    case 'fractional': return { ok: true, result: { ageMs: 12.5 } }
    case 'string': return { ok: true, result: { ageMs: '250' } }
    case 'too-large': return { ok: true, result: { ageMs: 4294967296 } }
    case 'bool': return { ok: true, result: { ageMs: true } }
    case 'null-result': return { ok: true, result: null }
    case 'array-result': return { ok: true, result: [] }
    case 'wrapped': {
      // Simulates the worker's unsigned 32-bit tick subtraction across the rollover boundary.
      const nowTick = Number(activityNowTick ?? '0')
      const lastTick = Number(activityLastTick ?? '0')
      return { ok: true, result: { ageMs: (nowTick - lastTick) >>> 0 } }
    }
    default: {
      const ageMs = activityAgeMs === undefined ? 0 : Number(activityAgeMs)
      return { ok: true, result: { ageMs } }
    }
  }
}

function heldMouseIndex(button) {
  return heldInputs.findIndex((entry) => entry.kind === 'mouse' && entry.button === button)
}

function heldKeyIndex(vk) {
  return heldInputs.findIndex((entry) => entry.kind === 'key' && entry.vk === vk)
}

function heldCollision(method, params) {
  const mods = Array.isArray(params.modifiers) ? params.modifiers : []
  const holdsKey = (vk) => heldInputs.some((entry) => entry.kind === 'key' && entry.vk === vk)
  if (method === 'click' || method === 'drag') {
    return heldMouseIndex(params.button) >= 0 || mods.some(holdsKey)
  }
  if (method === 'pressKey') return heldKeyIndex(params.vk) >= 0 || mods.some(holdsKey)
  return false
}

function applyHeldInput(method, params) {
  if (method === 'toggleMouse') {
    const { button, direction } = params
    if (button !== 'left' && button !== 'right' && button !== 'middle') return 'UNSUPPORTED_INPUT'
    if (direction !== 'down' && direction !== 'up') return 'INVALID_ARGUMENT'
    if (!hasWindow(params.path, params.hwnd)) return 'WINDOW_NOT_FOUND'
    const index = heldMouseIndex(button)
    if (direction === 'down') {
      if (index >= 0) return 'INVALID_ARGUMENT'
      heldInputs.push({ kind: 'mouse', button })
      return null
    }
    if (index < 0) return 'INVALID_ARGUMENT'
    heldInputs.splice(index, 1)
    return null
  }
  if (method === 'sendKeyEvent') {
    const { vk, direction } = params
    if (!Number.isInteger(vk) || vk < 1 || vk > 254) return 'UNSUPPORTED_INPUT'
    if (direction !== 'down' && direction !== 'up') return 'INVALID_ARGUMENT'
    if (!hasWindow(params.path, params.hwnd)) return 'WINDOW_NOT_FOUND'
    const index = heldKeyIndex(vk)
    if (direction === 'down') {
      if (index >= 0) return 'INVALID_ARGUMENT'
      heldInputs.push({ kind: 'key', vk })
      return null
    }
    if (index < 0) return 'INVALID_ARGUMENT'
    heldInputs.splice(index, 1)
    return null
  }
  return null
}

function hasWindow(path, hwnd) {
  return (windowsByPath.get(path) ?? []).some((entry) => entry.hwnd === hwnd)
}

function snapshotFailure(params) {
  if (currentSnapshot === null || params.snapshotId !== currentSnapshot.id || params.hwnd !== currentSnapshot.hwnd) {
    return 'STALE_SNAPSHOT'
  }
  if (!Number.isInteger(params.index) || params.index < 0 || params.index >= currentSnapshot.count) return 'STALE_SNAPSHOT'
  return null
}

function validElement(method, params) {
  if (snapshotFailure(params) !== null) return false
  switch (method) {
    case 'invoke': return true
    case 'performAction': return typeof params.action === 'string' && elementActions.has(params.action)
    case 'setValue': return typeof params.value === 'string' && params.value.length <= 4096
    case 'selectText':
      return typeof params.text === 'string' && params.text.length > 0 && params.text.length <= 4096 &&
        (params.mode === 'select' || params.mode === 'before' || params.mode === 'after')
    default: return false
  }
}

async function handle(request) {
  const { id, method, params } = request
  active++
  log({ event: 'start', id, method, pid: process.pid, active })
  const finish = (frame) => {
    active--
    log({ event: 'end', id, method, pid: process.pid, active })
    send({ id, ...frame })
  }
  if (crashMethod && method === crashMethod) {
    active--
    process.stderr.write('fatal while handling ' + SECRET + '\n')
    process.exit(7)
  }
  if (method === delayMethod && delayMs > 0) await sleep(delayMs)
  if (mode === 'timeout' && method === (process.env.FAKE_HANG_METHOD ?? 'windowSize')) {
    log({ event: 'hang', id, method, pid: process.pid })
    return
  }
  if (mode === 'malformed') {
    active--
    process.stdout.write('not-json ' + SECRET + '\n')
    return
  }
  if (mode === 'wrong-id') {
    active--
    send({ id: id + 100, ok: true, result: {} })
    return
  }
  if (mode === 'crash' && method === 'windowSize') {
    active--
    process.stderr.write('fatal while reading ' + SECRET + '\n')
    process.exit(3)
  }
  if (mode === 'oversize') {
    active--
    process.stdout.write('x'.repeat(16 * 1024 * 1024 + 2048))
    return
  }
  if (method === 'releaseHeld') {
    if (!inputEnabled) return finish({ ok: false, code: 'INVALID_ARGUMENT' })
    log({ event: 'input', id, method, pid: process.pid, params })
    log({
      event: 'release',
      id,
      pid: process.pid,
      order: heldInputs.slice().reverse().map((entry) => entry.kind === 'mouse' ? entry.button : 'vk:' + entry.vk),
    })
    if (mode === 'input-crash' || releaseResult === 'crash') {
      active--
      process.stderr.write('fatal while releasing ' + SECRET + '\n')
      process.exit(7)
    }
    const count = heldInputs.length
    const success = () => {
      heldInputs.length = 0
      return finish({ ok: true, result: { dispatched: true, released: count, remaining: 0 } })
    }
    switch (releaseResult) {
      case 'error': return finish({ ok: false, code: 'INPUT_FAILED', message: SECRET })
      case 'unknown-error': return finish({ ok: false, code: SECRET, message: SECRET })
      case 'missing-dispatched': return finish({ ok: true, result: { released: count, remaining: 0 } })
      case 'false-dispatched': return finish({ ok: true, result: { dispatched: false, released: count, remaining: 0 } })
      case 'missing-released': return finish({ ok: true, result: { dispatched: true, remaining: 0 } })
      case 'short-released': return finish({ ok: true, result: { dispatched: true, released: Math.max(0, count - 1), remaining: 0 } })
      case 'extra-released': return finish({ ok: true, result: { dispatched: true, released: count + 1, remaining: 0 } })
      case 'remaining': return finish({ ok: true, result: { dispatched: true, released: count, remaining: 1 } })
      case 'missing-remaining': return finish({ ok: true, result: { dispatched: true, released: count } })
      case 'negative': return finish({ ok: true, result: { dispatched: true, released: -1, remaining: 0 } })
      case 'string': return finish({ ok: true, result: { dispatched: true, released: String(count), remaining: 0 } })
      case 'fractional': return finish({ ok: true, result: { dispatched: true, released: count + 0.5, remaining: 0 } })
      case 'null-result': return finish({ ok: true, result: null })
      case 'array-result': return finish({ ok: true, result: [] })
      default: return success()
    }
  }
  if (elementMethods.has(method) || lifecycleMethods.has(method)) {
    if (!inputEnabled) return finish({ ok: false, code: 'INVALID_ARGUMENT' })
    log({ event: 'input', id, method, pid: process.pid, params })
    if (mode === 'input-crash') {
      active--
      process.stderr.write('fatal while sending ' + SECRET + '\n')
      process.exit(6)
    }
    if (lockSetting !== 'unlocked') return finish({ ok: false, code: 'SESSION_LOCKED', message: SECRET })
    if (inputError) return finish({ ok: false, code: inputError, message: SECRET })
    if (lifecycleMethods.has(method)) {
      if (!hasWindow(params.path, params.hwnd)) return finish({ ok: false, code: 'WINDOW_NOT_FOUND', message: SECRET })
      return finish(fakeLifecycleResult())
    }
    const failure = snapshotFailure(params)
    if (failure !== null) return finish({ ok: false, code: failure, message: SECRET })
    if (!validElement(method, params)) return finish({ ok: false, code: 'INVALID_ARGUMENT', message: SECRET })
    if (inputResult) return finish(fakeInputResult())
    return finish({ ok: true, result: { dispatched: true, events: 1 } })
  }
  if (inputMethods.has(method)) {
    if (!inputEnabled) return finish({ ok: false, code: 'INVALID_ARGUMENT' })
    log({ event: 'input', id, method, pid: process.pid, params })
    if (mode === 'input-crash') {
      active--
      process.stderr.write('fatal while sending ' + SECRET + '\n')
      process.exit(6)
    }
    if (inputError) return finish({ ok: false, code: inputError, message: SECRET })
    if (inputResult) return finish(fakeInputResult())
    if (method === 'toggleMouse' || method === 'sendKeyEvent') {
      const failure = applyHeldInput(method, params)
      if (failure !== null) return finish({ ok: false, code: failure, message: SECRET })
      return finish({ ok: true, result: { dispatched: true, events: 1 } })
    }
    if (heldCollision(method, params)) return finish({ ok: false, code: 'INVALID_ARGUMENT', message: SECRET })
    if (!validInput(method, params)) return finish({ ok: false, code: 'INVALID_ARGUMENT', message: SECRET })
    return finish({ ok: true, result: { dispatched: true, events: fakeEvents(method, params) } })
  }
  switch (method) {
    case 'activity':
      return finish(fakeActivityResult())
    case 'lockState':
      if (lockSetting === 'worker-error') return finish({ ok: false, code: SECRET, message: SECRET })
      return finish({ ok: true, result: lockState() })
    case 'listApps':
      if (mode === 'bad-apps') return finish({ ok: true, result: { apps: [{ path: 'relative.exe', name: 'Bad' }] } })
      return finish({ ok: true, result: { apps } })
    case 'listWindows': {
      if (mode === 'unknown-code') return finish({ ok: false, code: SECRET, message: SECRET })
      if (mode === 'bad-hwnd') return finish({ ok: true, result: { windows: [{ hwnd: 'not-a-handle', title: 'x' }] } })
      const windows = (windowsByPath.get(params.path) ?? []).map((entry) => ({
        ...entry,
        minimized: minimizedHwnds.has(entry.hwnd),
      }))
      return finish({ ok: true, result: { windows } })
    }
    case 'windowSize': {
      if (mode === 'errors') return finish({ ok: false, code: 'WINDOW_NOT_FOUND', message: SECRET })
      const width = sizes.get(params.hwnd)
      if (width === undefined) return finish({ ok: false, code: 'WINDOW_NOT_FOUND' })
      return finish({ ok: true, result: { width, height: Math.round(width * 0.75) } })
    }
    case 'readAccessibility': {
      if (mode === 'errors') return finish({ ok: false, code: SECRET, message: SECRET })
      if (mode === 'bad-ax') return finish({ ok: true, result: { nodes: [{ role: 7, name: 'bad' }] } })
      snapshotSerial++
      const snapshotId = 'fake-snapshot-' + snapshotSerial
      const counter = { next: 0 }
      if (params.hwnd === 'c3d4') {
        const blank = indexTree({ role: 'window', name: 'Blank' }, counter)
        if (inputEnabled) currentSnapshot = { id: snapshotId, hwnd: params.hwnd, count: counter.next }
        log({ event: 'ax', id, snapshotId, hwnd: params.hwnd })
        return finish({ ok: true, result: { nodes: [blank], truncated: true, hasUnreadableElements: true, snapshotId } })
      }
      const tree = indexTree(alphaTree(), counter)
      if (mode === 'reported-state') {
        tree.states = null
        tree.children[0].states = ['selected', 'expanded']
        tree.children[1].states = ['unchecked']
      }
      if (mode === 'bad-state') tree.children[1].states = ['checked', 'unchecked']
      if (inputEnabled) currentSnapshot = { id: snapshotId, hwnd: params.hwnd, count: counter.next }
      log({ event: 'ax', id, snapshotId, hwnd: params.hwnd })
      if (axShape === 'missing-snapshot') {
        return finish({ ok: true, result: { nodes: [tree], truncated: false, hasUnreadableElements: false } })
      }
      if (axShape === 'missing-index') {
        const { index, ...withoutIndex } = tree
        return finish({ ok: true, result: { nodes: [withoutIndex], truncated: false, hasUnreadableElements: false, snapshotId } })
      }
      if (axShape === 'fractional-index') {
        return finish({
          ok: true,
          result: { nodes: [{ ...tree, index: 0.5 }], truncated: false, hasUnreadableElements: false, snapshotId },
        })
      }
      if (axShape === 'negative-index') {
        return finish({
          ok: true,
          result: { nodes: [{ ...tree, index: -1 }], truncated: false, hasUnreadableElements: false, snapshotId },
        })
      }
      if (axShape === 'string-index') {
        return finish({
          ok: true,
          result: { nodes: [{ ...tree, index: '0' }], truncated: false, hasUnreadableElements: false, snapshotId },
        })
      }
      return finish({
        ok: true,
        result: { nodes: [tree], truncated: params.maxElements < 4 || params.maxDepth < 2, hasUnreadableElements: false, snapshotId },
      })
    }
    case 'screenshot': {
      if (mode === 'errors') return finish({ ok: false, code: 'SCREENSHOT_UNAVAILABLE', message: SECRET })
      if (mode === 'bad-png') return finish({ ok: true, result: { png: Buffer.from('not a png').toString('base64'), width: 1, height: 1 } })
      if (mode === 'wrong-dims') return finish({ ok: true, result: { png: PNG_1X1, width: 2, height: 1 } })
      return finish({ ok: true, result: { png: PNG_1X1, width: 1, height: 1 } })
    }
    default:
      return finish({ ok: false, code: 'INVALID_ARGUMENT' })
  }
}

log({ event: 'boot', pid: process.pid, mode, workerMode, inputEnabled })
if (mode === 'no-ready') {
  process.stderr.write('diagnostic ' + SECRET + '\n')
  process.stdin.on('data', () => {})
  process.stdin.on('end', () => process.exit(0))
} else if (mode === 'bad-ready') {
  send({ event: 'ready', protocol: 99, input: inputEnabled })
  process.stdin.on('data', () => {})
  process.stdin.on('end', () => process.exit(0))
} else if (mode === 'stderr-exit') {
  process.stderr.write('diagnostic ' + SECRET + '\n')
  process.exit(4)
} else {
  const ready = { event: 'ready', protocol: 1, input: inputEnabled }
  if (mode === 'wrong-input-ready') ready.input = !inputEnabled
  if (mode === 'missing-input-ready') delete ready.input
  send(ready)
  let pending = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    pending += chunk
    for (;;) {
      const newline = pending.indexOf('\n')
      if (newline < 0) break
      const line = pending.slice(0, newline).trim()
      pending = pending.slice(newline + 1)
      if (line.length === 0) continue
      handle(JSON.parse(line)).catch(() => {
        active--
        process.exit(5)
      })
    }
  })
  if (mode === 'ignore-eof') {
    process.stdin.on('end', () => {
      setInterval(() => {}, 1000)
    })
  } else {
    process.stdin.on('end', () => process.exit(0))
  }
}
