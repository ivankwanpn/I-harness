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
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const SECRET = 'C:\\Users\\SecretOwner\\private-notes.txt'
const inputMethods = new Set(['mouseMove', 'click', 'drag', 'scroll', 'typeText', 'pressKey'])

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

async function handle(request) {
  const { id, method, params } = request
  active++
  log({ event: 'start', id, method, pid: process.pid, active })
  const finish = (frame) => {
    active--
    log({ event: 'end', id, method, pid: process.pid, active })
    send({ id, ...frame })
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
    if (!validInput(method, params)) return finish({ ok: false, code: 'INVALID_ARGUMENT', message: SECRET })
    return finish({ ok: true, result: { dispatched: true, events: fakeEvents(method, params) } })
  }
  switch (method) {
    case 'lockState':
      if (lockSetting === 'worker-error') return finish({ ok: false, code: SECRET, message: SECRET })
      return finish({ ok: true, result: lockState() })
    case 'listApps':
      if (mode === 'bad-apps') return finish({ ok: true, result: { apps: [{ path: 'relative.exe', name: 'Bad' }] } })
      return finish({ ok: true, result: { apps } })
    case 'listWindows': {
      if (mode === 'unknown-code') return finish({ ok: false, code: SECRET, message: SECRET })
      if (mode === 'bad-hwnd') return finish({ ok: true, result: { windows: [{ hwnd: 'not-a-handle', title: 'x' }] } })
      const windows = windowsByPath.get(params.path) ?? []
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
      if (params.hwnd === 'c3d4') {
        return finish({ ok: true, result: { nodes: [{ role: 'window', name: 'Blank' }], truncated: true, hasUnreadableElements: true } })
      }
      const tree = alphaTree()
      return finish({
        ok: true,
        result: { nodes: [tree], truncated: params.maxElements < 4 || params.maxDepth < 2, hasUnreadableElements: false },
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
