import { createHash, randomBytes } from 'node:crypto'
import { resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeAxStates } from '@ih-neo/computer-use'
import type {
  ActionResult,
  ApplicationSelector,
  AxNode,
  AxReadOptions,
  AxSnapshot,
  CuaAppInfo,
  CuaCapabilities,
  CuaMethod,
  CuaScreenshot,
  CuaWindowInfo,
  NativeCall,
  NativeCuaPort,
  WindowSize,
} from '@ih-neo/computer-use'
import {
  DEFAULT_INPUT_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  WindowsWorkerClient,
  isRecord,
  windowsError,
  type WindowsWorkerLaunch,
  type WindowsWorkerReleaseCall,
} from './worker-client.ts'
import {
  WINDOWS_ELEMENT_METHODS,
  WINDOWS_INPUT_METHODS,
  WINDOWS_LIFECYCLE_METHODS,
  mapElementCall,
  mapInputCall,
  type ValidatedInputCall,
} from './input.ts'

const READ_METHODS: readonly CuaMethod[] = Object.freeze([
  'listApps',
  'findApps',
  'getApp',
  'listWindows',
  'getState',
  'screenshot',
] as const)

function makeCapabilities(
  allowInput: boolean,
  sessionLocked: boolean | null,
): CuaCapabilities {
  return Object.freeze({
    platform: 'windows',
    methods: allowInput
      ? Object.freeze(
          [...READ_METHODS, ...WINDOWS_INPUT_METHODS, ...WINDOWS_ELEMENT_METHODS, ...WINDOWS_LIFECYCLE_METHODS],
        )
      : READ_METHODS,
    appLevelAccessibility: false,
    systemInput: allowInput,
    keyboard: allowInput ? Object.freeze(['window'] as const) : Object.freeze([] as const),
    browser: false,
    coordinateSpace: 'screenshot-pixels',
    sessionLocked,
  })
}

type LockKey = 'unknown' | 'unlocked' | 'locked'

function lockKey(sessionLocked: boolean | null): LockKey {
  return sessionLocked === null ? 'unknown' : sessionLocked ? 'locked' : 'unlocked'
}

/** Frozen capability objects per mode and observed lock state. `getCapabilities` re-probes every call. */
const CAPABILITIES: Readonly<Record<'read' | 'input', Readonly<Record<LockKey, CuaCapabilities>>>> = Object.freeze({
  read: Object.freeze({
    unknown: makeCapabilities(false, null),
    unlocked: makeCapabilities(false, false),
    locked: makeCapabilities(false, true),
  }),
  input: Object.freeze({
    unknown: makeCapabilities(true, null),
    unlocked: makeCapabilities(true, false),
    locked: makeCapabilities(true, true),
  }),
})

const DEFAULT_MAX_ELEMENTS = 250
const MAX_ELEMENTS = 1000
const DEFAULT_MAX_DEPTH = 8
const MAX_DEPTH = 32
const MAX_AX_ROLE_LENGTH = 128
const MAX_AX_NAME_LENGTH = 2000
const MAX_TITLE_LENGTH = 4096
const MAX_CAPTURE_SIDE = 16384
const MAX_CAPTURE_PIXELS = 67_108_864
const MAX_ACTIVITY_AGE_MS = 0xffffffff
const PNG_SIGNATURE_HEX = '89504e470d0a1a0a'

type HeldButton = 'left' | 'right' | 'middle'
type HeldInput =
  | { readonly kind: 'mouse'; readonly button: HeldButton }
  | { readonly kind: 'key'; readonly vk: number }

/** Raw PNG bytes handed to the host-owned attachment sink. This package writes no files. */
export interface WindowsScreenshotInput {
  readonly png: Uint8Array
  readonly width: number
  readonly height: number
}

export type WindowsSaveAttachment = (input: WindowsScreenshotInput) => Promise<string> | string

/**
 * Latest system-wide mouse/keyboard input activity in the caller's clock, or no fields when the
 * worker observed no activity. Windows reports one combined last-input tick, so when measured
 * both fields carry the same conservative timestamp.
 */
export interface WindowsInputActivity {
  readonly keyboardAt?: number
  readonly pointerAt?: number
}

export interface WindowsNativeCuaPortOptions {
  /**
   * Worker entry point. Defaults to the bundled `worker.ps1` next to this module. A `.ps1`
   * override is launched through PowerShell; any other file is launched as
   * `powershellPath ?? process.execPath` followed by the script (used to run Node fake workers).
   */
  readonly workerScript?: string
  /** PowerShell executable for `.ps1` workers, or the interpreter for a test worker. Defaults to `powershell.exe`. */
  readonly powershellPath?: string
  /** Timeout for handshake and metadata/AX requests in milliseconds. Default 8000. */
  readonly requestTimeoutMs?: number
  /** Timeout for window capture requests in milliseconds. Default 15000. */
  readonly screenshotTimeoutMs?: number
  /**
   * Opt in to guarded, system-only real input. Default false keeps the provider strictly
   * read-only: only discovery, accessibility reads and screenshots are advertised or accepted.
   */
  readonly allowInput?: boolean
  /** Timeout for one input dispatch in milliseconds. Default 30000. On expiry the worker is killed. */
  readonly inputTimeoutMs?: number
  /** Host sink that stores screenshot PNG bytes and resolves to a durable attachment ID. */
  readonly saveAttachment?: WindowsSaveAttachment
}

/** The Windows port. `dispose` stops the worker; every NativeCuaPort method matches the core contract. */
export interface WindowsNativeCuaPort extends NativeCuaPort {
  /**
   * Read-only sampling of the desktop's last system input age (no input is sent). Available in
   * both read-only and input modes whenever the worker can be started. Rejects with a sanitized
   * NativeError when unavailable. Windows reports synthetic input too, including this provider's
   * own output, so a host quiet gate should treat an own action as needing a fresh quiet interval.
   */
  getInputActivity(): Promise<WindowsInputActivity>
  dispose(): Promise<void>
}

interface AppEntry {
  readonly path: string
  readonly name: string
  readonly pid?: number
}

interface AppRecord extends AppEntry {
  readonly token: string
}

interface HandleRecord {
  readonly appToken: string
  readonly path: string
  readonly name: string
}

interface WindowRecord {
  readonly appHandle: string
  readonly appToken: string
  readonly hwnd: string
}

interface WindowListEntry {
  readonly windowId: string
  readonly hwnd: string
  readonly title?: string
  readonly minimized: boolean
}

interface SnapshotRecord {
  readonly session: number
  readonly appHandle: string
  readonly windowId: string
  readonly snapshotId: string
  readonly elements: ReadonlyMap<string, number>
}

interface ParsedSnapshot {
  readonly snapshot: AxSnapshot
  readonly snapshotId: string
  readonly elements: ReadonlyMap<string, number>
}

const ELEMENT_METHOD_SET: ReadonlySet<string> = new Set(WINDOWS_ELEMENT_METHODS)
const MAX_SNAPSHOT_ID_LENGTH = 128
const SNAPSHOT_ID_PATTERN = /^[A-Za-z0-9._-]+$/

function malformed(): never {
  throw windowsError('NATIVE_OPERATION', 'The Windows worker returned malformed data.')
}

function boundedTimeout(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw new TypeError(name + ' must be a positive integer no greater than ' + MAX_TIMEOUT_MS + '.')
  }
  return value
}

function optionalPath(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim().length === 0) throw new TypeError(name + ' must be a non-empty string.')
  return value
}

function workerLaunch(options: WindowsNativeCuaPortOptions, allowInput: boolean): WindowsWorkerLaunch {
  const workerScript = optionalPath(options.workerScript, 'workerScript')
  const script = workerScript === undefined
    ? fileURLToPath(new URL('./worker.ps1', import.meta.url))
    : resolve(workerScript)
  const powershellPath = optionalPath(options.powershellPath, 'powershellPath')
  const mode = allowInput ? 'input' : 'read-only'
  if (/\.ps1$/i.test(script)) {
    return {
      command: powershellPath ?? 'powershell.exe',
      args: Object.freeze([
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Sta',
        '-File',
        script,
        '-Mode',
        mode,
      ]),
    }
  }
  return { command: powershellPath ?? process.execPath, args: Object.freeze([script, '--mode', mode]) }
}

function appToken(session: number, path: string): string {
  const digest = createHash('sha256').update(win32.normalize(path).toLowerCase()).digest('hex').slice(0, 24)
  return 'winapp.' + session + '.' + digest
}

function normalizePath(path: string): string {
  return win32.normalize(path).toLowerCase()
}

function parseApps(raw: unknown): readonly AppEntry[] {
  if (!isRecord(raw) || !Array.isArray(raw.apps)) throw malformed()
  const entries: AppEntry[] = []
  for (const item of raw.apps) {
    if (!isRecord(item) || typeof item.path !== 'string' || !win32.isAbsolute(item.path)) throw malformed()
    if (typeof item.name !== 'string') throw malformed()
    const name = item.name.trim()
    if (name.length === 0 || name.length > 2048) throw malformed()
    if (item.pid === undefined) {
      entries.push({ path: item.path, name })
    } else {
      if (typeof item.pid !== 'number' || !Number.isSafeInteger(item.pid) || item.pid <= 0) throw malformed()
      entries.push({ path: item.path, name, pid: item.pid })
    }
  }
  return entries
}

function appInfo(record: AppRecord): CuaAppInfo {
  return record.pid === undefined
    ? { id: record.token, name: record.name, identity: null, isRunning: true }
    : { id: record.token, name: record.name, identity: null, isRunning: true, pid: record.pid }
}

function selectorFor(record: AppRecord): ApplicationSelector {
  return { id: record.token, name: record.name, attributes: { executable: [record.path] } }
}

function readAxLimits(options: AxReadOptions): { readonly maxElements: number; readonly maxDepth: number } {
  if (!isRecord(options)) throw windowsError('INVALID_ARGUMENT')
  let maxElements = DEFAULT_MAX_ELEMENTS
  let maxDepth = DEFAULT_MAX_DEPTH
  if (options.maxElements !== undefined) {
    if (typeof options.maxElements !== 'number' || !Number.isSafeInteger(options.maxElements) || options.maxElements <= 0) {
      throw windowsError('INVALID_ARGUMENT')
    }
    maxElements = Math.min(options.maxElements, MAX_ELEMENTS)
  }
  if (options.maxDepth !== undefined) {
    if (typeof options.maxDepth !== 'number' || !Number.isSafeInteger(options.maxDepth) || options.maxDepth <= 0) {
      throw windowsError('INVALID_ARGUMENT')
    }
    maxDepth = Math.min(options.maxDepth, MAX_DEPTH)
  }
  return { maxElements, maxDepth }
}

/** Validate the worker tree, enforce the same bounds again and replace raw nodes with opaque IDs. */
function parseSnapshot(
  raw: unknown,
  session: number,
  serial: number,
  maxElements: number,
  maxDepth: number,
): ParsedSnapshot {
  if (!isRecord(raw) || !Array.isArray(raw.nodes)) throw malformed()
  const snapshotId = raw.snapshotId
  if (
    typeof snapshotId !== 'string' ||
    snapshotId.length === 0 ||
    snapshotId.length > MAX_SNAPSHOT_ID_LENGTH ||
    !SNAPSHOT_ID_PATTERN.test(snapshotId)
  ) {
    throw malformed()
  }
  let flaggedTruncated = false
  let unreadable = false
  if (raw.truncated !== undefined) {
    if (typeof raw.truncated !== 'boolean') throw malformed()
    flaggedTruncated = raw.truncated
  }
  if (raw.hasUnreadableElements !== undefined) {
    if (typeof raw.hasUnreadableElements !== 'boolean') throw malformed()
    unreadable = raw.hasUnreadableElements
  }
  const state = { count: 0, truncated: false }
  const prefix = 'ax.' + session + '.' + serial + '.'
  const elements = new Map<string, number>()
  const providerIndexes = new Set<number>()

  function visit(value: unknown, depth: number): AxNode | undefined {
    if (!isRecord(value) || typeof value.role !== 'string' || typeof value.name !== 'string') throw malformed()
    if (state.count >= maxElements) {
      state.truncated = true
      return undefined
    }
    const providerIndex = value.index
    if (
      typeof providerIndex !== 'number' ||
      !Number.isSafeInteger(providerIndex) ||
      providerIndex < 0 ||
      providerIndex >= MAX_ELEMENTS ||
      providerIndexes.has(providerIndex)
    ) {
      throw malformed()
    }
    providerIndexes.add(providerIndex)
    let role = value.role.trim()
    if (role.length === 0) role = 'element'
    if (role.length > MAX_AX_ROLE_LENGTH) {
      role = role.slice(0, MAX_AX_ROLE_LENGTH)
      state.truncated = true
    }
    let name = value.name
    if (name.length > MAX_AX_NAME_LENGTH) {
      name = name.slice(0, MAX_AX_NAME_LENGTH)
      state.truncated = true
    }
    let rawChildren: readonly unknown[] | undefined
    if (value.children !== undefined && value.children !== null) {
      if (!Array.isArray(value.children)) throw malformed()
      rawChildren = value.children
    }
    const index = state.count++
    let children: AxNode[] | undefined
    if (rawChildren !== undefined && rawChildren.length > 0) {
      if (depth >= maxDepth) {
        state.truncated = true
      } else {
        for (const child of rawChildren) {
          if (state.count >= maxElements) {
            state.truncated = true
            break
          }
          const parsed = visit(child, depth + 1)
          if (parsed !== undefined) (children ??= []).push(parsed)
        }
      }
    }
    const id = prefix + index
    // The worker index is the provider's pre-order position in its retained element list.
    // It can differ from the Node-visible index when depth truncation skipped provider subtrees.
    elements.set(id, providerIndex)
    const states = normalizeAxStates(value.states)
    if (value.states != null && !states) throw malformed()
    return { id, role, name, ...(states && { states }), ...(children && { children }) }
  }

  const nodes: AxNode[] = []
  for (const item of raw.nodes) {
    if (state.count >= maxElements) {
      state.truncated = true
      break
    }
    const parsed = visit(item, 0)
    if (parsed !== undefined) nodes.push(parsed)
  }
  return {
    snapshot: { nodes, truncated: flaggedTruncated || state.truncated, hasUnreadableElements: unreadable },
    snapshotId,
    elements,
  }
}

/** Validate base64 PNG framing and IHDR dimensions, and require the worker's size to agree. */
function decodeScreenshot(base64: unknown, reportedWidth: unknown, reportedHeight: unknown): WindowsScreenshotInput {
  const invalid = (): never => {
    throw windowsError('SCREENSHOT_INVALID')
  }
  if (typeof base64 !== 'string') return invalid()
  if (base64.length === 0 || base64.length % 4 !== 0) return invalid()
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return invalid()
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.length < 33 || bytes.subarray(0, 8).toString('hex') !== PNG_SIGNATURE_HEX) return invalid()
  if (bytes.toString('latin1', 12, 16) !== 'IHDR') return invalid()
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  if (width <= 0 || height <= 0 || width > MAX_CAPTURE_SIDE || height > MAX_CAPTURE_SIDE || width * height > MAX_CAPTURE_PIXELS) return invalid()
  if (reportedWidth !== width || reportedHeight !== height) return invalid()
  return { png: new Uint8Array(bytes), width, height }
}

/** Convert the worker's wrap-safe age in milliseconds to caller-clock timestamps. */
function parseInputActivity(raw: unknown, now: number): WindowsInputActivity {
  if (!isRecord(raw) || !('ageMs' in raw)) throw windowsError('INPUT_ACTIVITY_UNAVAILABLE')
  const age = raw.ageMs
  if (age === null) return {}
  if (typeof age !== 'number' || !Number.isSafeInteger(age) || age < 0 || age > MAX_ACTIVITY_AGE_MS) {
    throw windowsError('INPUT_ACTIVITY_UNAVAILABLE')
  }
  // GetLastInputInfo reports one combined mouse/keyboard tick. Publishing the same conservative
  // timestamp in both fields lets a keyboard-only or all-events host gate wait for any activity.
  const at = now - age
  if (!Number.isFinite(at)) throw windowsError('INPUT_ACTIVITY_UNAVAILABLE')
  return { keyboardAt: at, pointerAt: at }
}

/** The release acknowledgement must confirm every tracked up event and no leftovers. */
function parseReleaseAck(raw: unknown, expected: number): void {
  if (
    !isRecord(raw) ||
    raw.dispatched !== true ||
    raw.released !== expected ||
    raw.remaining !== 0
  ) {
    throw windowsError('INPUT_RELEASE_FAILED')
  }
}

/**
 * Create a Windows native port backed by a bounded PowerShell worker. Read-only by default.
 * With `allowInput: true` the port additionally advertises guarded, system-only input.
 * The factory is synchronous and spawns nothing until the first operation. On any platform
 * other than Windows every operation rejects with `WINDOWS_ONLY`.
 */
export function createWindowsNativeCuaPort(options: WindowsNativeCuaPortOptions = {}): WindowsNativeCuaPort {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('Windows native port options must be an object.')
  }
  const requestTimeoutMs = boundedTimeout(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 'requestTimeoutMs')
  const screenshotTimeoutMs = boundedTimeout(options.screenshotTimeoutMs, DEFAULT_SCREENSHOT_TIMEOUT_MS, 'screenshotTimeoutMs')
  if (options.allowInput !== undefined && typeof options.allowInput !== 'boolean') {
    throw new TypeError('allowInput must be a boolean.')
  }
  const allowInput = options.allowInput === true
  const inputTimeoutMs = boundedTimeout(options.inputTimeoutMs, DEFAULT_INPUT_TIMEOUT_MS, 'inputTimeoutMs')
  if (options.saveAttachment !== undefined && typeof options.saveAttachment !== 'function') {
    throw new TypeError('saveAttachment must be a function.')
  }
  const saveAttachment = options.saveAttachment
  const platform = process.platform
  const launch = workerLaunch(options, allowInput)
  const client = new WindowsWorkerClient({ launch, requestTimeoutMs, inputEnabled: allowInput })

  let boundSession = 0
  const discovered = new Map<string, AppRecord>()
  const handles = new Map<string, HandleRecord>()
  const windows = new Map<string, WindowRecord>()
  const windowsByHandle = new Map<string, Map<string, string>>()
  let handleSerial = 0
  let windowSerial = 0
  let snapshotSerial = 0
  let activeSnapshot: SnapshotRecord | undefined
  /** Ordered acquisition mirror of the live worker's tracked held buttons/keys. */
  const heldInputs: HeldInput[] = []
  /** A previous worker held input when it was lost, so release may be impossible. */
  let lostHeldInput = false
  let disposePromise: Promise<void> | undefined

  function assertWindows(): void {
    if (platform !== 'win32') throw windowsError('WINDOWS_ONLY')
  }

  /** A new worker incarnation invalidates every application, window and snapshot token. */
  function syncSession(): void {
    const session = client.session
    if (session === boundSession) return
    boundSession = session
    discovered.clear()
    handles.clear()
    windows.clear()
    windowsByHandle.clear()
    handleSerial = 0
    windowSerial = 0
    snapshotSerial = 0
    activeSnapshot = undefined
    if (heldInputs.length > 0) {
      heldInputs.length = 0
      lostHeldInput = true
    }
  }

  function removeHeld(matches: (entry: HeldInput) => boolean): void {
    for (let index = heldInputs.length - 1; index >= 0; index--) {
      const entry = heldInputs[index]
      if (entry !== undefined && matches(entry)) {
        heldInputs.splice(index, 1)
        return
      }
    }
  }

  /** Mirror a confirmed toggle/key transition after the worker acknowledged it. */
  function applyHeldTransition(mapped: ValidatedInputCall): void {
    if (mapped.method === 'toggleMouse') {
      const button = mapped.params.button as HeldButton
      if (mapped.params.direction === 'down') {
        heldInputs.push({ kind: 'mouse', button })
      } else {
        removeHeld((entry) => entry.kind === 'mouse' && entry.button === button)
      }
      return
    }
    if (mapped.method === 'sendKeyEvent') {
      const vk = mapped.params.vk as number
      if (mapped.params.direction === 'down') {
        heldInputs.push({ kind: 'key', vk })
      } else {
        removeHeld((entry) => entry.kind === 'key' && entry.vk === vk)
      }
    }
  }

  async function refreshApps(): Promise<readonly AppRecord[]> {
    const raw = await client.call('listApps', {}, requestTimeoutMs)
    const entries = parseApps(raw)
    discovered.clear()
    const records: AppRecord[] = []
    for (const entry of entries) {
      const token = appToken(client.session, entry.path)
      const existing = discovered.get(token)
      if (existing !== undefined) {
        if (normalizePath(existing.path) !== normalizePath(entry.path)) throw malformed()
        continue
      }
      const record: AppRecord = entry.pid === undefined
        ? { token, path: entry.path, name: entry.name }
        : { token, path: entry.path, name: entry.name, pid: entry.pid }
      discovered.set(token, record)
      records.push(record)
    }
    return records
  }

  function requireHandle(appHandle: unknown): HandleRecord {
    if (typeof appHandle !== 'string' || appHandle.length === 0) throw windowsError('INVALID_ARGUMENT')
    const handle = handles.get(appHandle)
    if (handle === undefined) {
      throw appHandle.startsWith('winhandle.') ? windowsError('STALE_APP') : windowsError('INVALID_ARGUMENT')
    }
    return handle
  }

  function requireWindow(appHandle: string, windowId: unknown): WindowRecord {
    if (typeof windowId !== 'string' || windowId.length === 0) throw windowsError('INVALID_ARGUMENT')
    const record = windows.get(windowId)
    if (record === undefined || record.appHandle !== appHandle) throw windowsError('STALE_WINDOW')
    return record
  }

  async function unsupported(): Promise<never> {
    assertWindows()
    throw windowsError('UNSUPPORTED_METHOD')
  }

  function parseActionAck(raw: unknown): ActionResult {
    if (!isRecord(raw) || raw.dispatched !== true) throw malformed()
    const events = raw.events
    if (events !== undefined && (typeof events !== 'number' || !Number.isSafeInteger(events) || events <= 0)) {
      throw malformed()
    }
    return { dispatched: true }
  }

  async function refreshWindows(appHandle: string, handle: HandleRecord): Promise<readonly WindowListEntry[]> {
    const raw = await client.call('listWindows', { path: handle.path }, requestTimeoutMs)
    if (!isRecord(raw) || !Array.isArray(raw.windows)) throw malformed()
    const previous = windowsByHandle.get(appHandle) ?? new Map<string, string>()
    const next = new Map<string, string>()
    const entries: WindowListEntry[] = []
    for (const item of raw.windows) {
      if (!isRecord(item) || typeof item.hwnd !== 'string' || !/^[0-9a-fA-F]{1,16}$/.test(item.hwnd)) throw malformed()
      if (typeof item.title !== 'string' || item.title.length > MAX_TITLE_LENGTH) throw malformed()
      if (item.minimized !== undefined && typeof item.minimized !== 'boolean') throw malformed()
      const hwnd = item.hwnd.toLowerCase()
      if (next.has(hwnd)) continue
      let token = previous.get(hwnd)
      if (token === undefined) {
        token = 'winwindow.' + client.session + '.' + (++windowSerial) + '.' + randomBytes(6).toString('hex')
        windows.set(token, { appHandle, appToken: handle.appToken, hwnd })
      }
      next.set(hwnd, token)
      const minimized = item.minimized === true
      entries.push(
        item.title.length > 0
          ? { windowId: token, hwnd, title: item.title, minimized }
          : { windowId: token, hwnd, minimized },
      )
    }
    for (const [hwnd, token] of previous) {
      if (!next.has(hwnd)) {
        windows.delete(token)
        if (activeSnapshot?.windowId === token) activeSnapshot = undefined
      }
    }
    windowsByHandle.set(appHandle, next)
    return entries
  }

  async function dispatchInput(appHandle: string, windowId: string, call: NativeCall): Promise<ActionResult> {
    assertWindows()
    // Reject unsupported methods, background-only routes and malformed arguments before the worker.
    const mapped = mapInputCall(call)
    return client.task(async () => {
      syncSession()
      const handle = requireHandle(appHandle)
      const record = requireWindow(appHandle, windowId)
      const raw = await client.call(
        mapped.method,
        { hwnd: record.hwnd, path: handle.path, ...mapped.params },
        inputTimeoutMs,
      )
      const ack = parseActionAck(raw)
      applyHeldTransition(mapped)
      return ack
    })
  }

  async function dispatchElement(appHandle: string, windowId: string, call: NativeCall): Promise<ActionResult> {
    assertWindows()
    // Unknown actions and malformed arguments are rejected before the worker or token lookup.
    const mapped = mapElementCall(call)
    return client.task(async () => {
      syncSession()
      const handle = requireHandle(appHandle)
      const record = requireWindow(appHandle, windowId)
      const snapshot = activeSnapshot
      if (
        snapshot === undefined ||
        snapshot.session !== client.session ||
        snapshot.appHandle !== appHandle ||
        snapshot.windowId !== windowId
      ) {
        throw windowsError('STALE_SNAPSHOT')
      }
      const index = snapshot.elements.get(mapped.elementId)
      if (index === undefined) throw windowsError('STALE_SNAPSHOT')
      const raw = await client.call(
        mapped.method,
        { hwnd: record.hwnd, path: handle.path, snapshotId: snapshot.snapshotId, index, ...mapped.params },
        inputTimeoutMs,
      )
      return parseActionAck(raw)
    })
  }

  async function dispatchLifecycle(
    kind: 'activate' | 'show',
    appHandle: string,
    windowId: string | undefined,
  ): Promise<ActionResult> {
    assertWindows()
    if (windowId !== undefined && (typeof windowId !== 'string' || windowId.length === 0)) {
      throw windowsError('INVALID_ARGUMENT')
    }
    return client.task(async () => {
      syncSession()
      const handle = requireHandle(appHandle)
      let record: WindowRecord
      let token: string
      if (windowId !== undefined) {
        record = requireWindow(appHandle, windowId)
        token = windowId
      } else {
        const entries = await refreshWindows(appHandle, handle)
        const candidate = kind === 'activate' ? entries.find((entry) => !entry.minimized) : entries[0]
        if (candidate === undefined) throw windowsError('WINDOW_NOT_FOUND')
        const found = windows.get(candidate.windowId)
        if (found === undefined) throw malformed()
        record = found
        token = candidate.windowId
      }
      const raw = await client.call(kind, { hwnd: record.hwnd, path: handle.path }, inputTimeoutMs)
      if (!isRecord(raw) || raw.dispatched !== true) throw malformed()
      const foregroundChanged = raw.foregroundChanged
      if (foregroundChanged !== true && foregroundChanged !== false && foregroundChanged !== null) throw malformed()
      return { dispatched: true, foregroundChanged, windowId: token }
    })
  }

  /**
   * Runs once before an idle live worker is closed. The worker emits ups for its tracked held
   * buttons/keys in reverse acquisition order and reports how many it accepted and what remains.
   * Node accepts only an exact count with no leftovers; never spawns a replacement to release.
   */
  async function releaseHeldBeforeClose(call: WindowsWorkerReleaseCall): Promise<void> {
    if (heldInputs.length === 0) return
    const expected = heldInputs.length
    let raw: unknown
    try {
      raw = await call('releaseHeld', {}, inputTimeoutMs)
    } catch {
      throw windowsError('INPUT_RELEASE_FAILED')
    }
    parseReleaseAck(raw, expected)
    heldInputs.length = 0
  }

  return {
    async getInputActivity(): Promise<WindowsInputActivity> {
      assertWindows()
      return client.task(async () => {
        syncSession()
        const raw = await client.call('activity', {}, requestTimeoutMs)
        return parseInputActivity(raw, Date.now())
      })
    },

    async getCapabilities(): Promise<CuaCapabilities> {
      assertWindows()
      const locked = await client.task(async () => {
        const raw = await client.call('lockState', {}, requestTimeoutMs)
        if (!isRecord(raw)) throw malformed()
        const value = raw.locked
        if (value !== null && typeof value !== 'boolean') throw malformed()
        return value
      })
      return CAPABILITIES[allowInput ? 'input' : 'read'][lockKey(locked)]
    },

    async listApps(): Promise<readonly CuaAppInfo[]> {
      assertWindows()
      return client.task(async () => {
        syncSession()
        return (await refreshApps()).map(appInfo)
      })
    },

    async findApps(query: string | null): Promise<readonly CuaAppInfo[]> {
      assertWindows()
      return client.task(async () => {
        syncSession()
        if (query !== null && typeof query !== 'string') throw windowsError('INVALID_ARGUMENT')
        const apps = await refreshApps()
        if (query === null || query.length === 0) return apps.map(appInfo)
        const needle = query.toLowerCase()
        return apps
          .filter((app) => app.name.toLowerCase().includes(needle) || app.path.toLowerCase().includes(needle))
          .map(appInfo)
      })
    },

    async resolveApp(selector: string): Promise<ApplicationSelector> {
      assertWindows()
      return client.task(async () => {
        syncSession()
        if (typeof selector !== 'string' || selector.trim().length === 0) throw windowsError('INVALID_ARGUMENT')
        const apps = await refreshApps()
        if (selector.startsWith('winapp.')) {
          const found = apps.find((app) => app.token === selector)
          if (found !== undefined) return selectorFor(found)
          throw windowsError('STALE_APP')
        }
        const looksLikePath = /^[A-Za-z]:[\\/]/.test(selector) || selector.startsWith('\\\\') || selector.startsWith('//')
        let matches: readonly AppRecord[]
        if (looksLikePath) {
          const wanted = normalizePath(selector)
          matches = apps.filter((app) => normalizePath(app.path) === wanted)
        } else {
          const wanted = selector.toLowerCase()
          matches = apps.filter((app) => {
            const base = win32.basename(app.path).toLowerCase()
            return app.name.toLowerCase() === wanted || base === wanted || base.replace(/\.exe$/i, '') === wanted
          })
        }
        if (matches.length > 1) throw windowsError('AMBIGUOUS_APP')
        const match = matches[0]
        if (match === undefined) throw windowsError('APP_NOT_FOUND')
        return selectorFor(match)
      })
    },

    async selectApp(appId: string): Promise<string> {
      assertWindows()
      return client.task(() => {
        syncSession()
        if (typeof appId !== 'string' || appId.length === 0) throw windowsError('INVALID_ARGUMENT')
        const app = discovered.get(appId)
        if (app === undefined) throw appId.startsWith('winapp.') ? windowsError('STALE_APP') : windowsError('APP_NOT_FOUND')
        const handle = 'winhandle.' + client.session + '.' + (++handleSerial) + '.' + randomBytes(6).toString('hex')
        handles.set(handle, { appToken: app.token, path: app.path, name: app.name })
        return handle
      })
    },

    launchApp(_appId: string): Promise<ActionResult> {
      return unsupported()
    },

    async listWindows(appHandle: string): Promise<readonly CuaWindowInfo[]> {
      assertWindows()
      return client.task(async () => {
        syncSession()
        const handle = requireHandle(appHandle)
        const entries = await refreshWindows(appHandle, handle)
        return entries.map((entry): CuaWindowInfo =>
          entry.title !== undefined ? { windowId: entry.windowId, title: entry.title } : { windowId: entry.windowId },
        )
      })
    },

    async windowSize(appHandle: string, windowId: string): Promise<WindowSize> {
      assertWindows()
      return client.task(async () => {
        syncSession()
        const handle = requireHandle(appHandle)
        const record = requireWindow(appHandle, windowId)
        const raw = await client.call('windowSize', { hwnd: record.hwnd, path: handle.path }, requestTimeoutMs)
        if (!isRecord(raw) || typeof raw.width !== 'number' || typeof raw.height !== 'number') throw malformed()
        if (!Number.isSafeInteger(raw.width) || !Number.isSafeInteger(raw.height)) throw malformed()
        if (raw.width <= 0 || raw.height <= 0 || raw.width > 65536 || raw.height > 65536) throw malformed()
        return { width: raw.width, height: raw.height }
      })
    },

    activate(appHandle: string, windowId?: string): Promise<ActionResult> {
      if (!allowInput) return unsupported()
      return dispatchLifecycle('activate', appHandle, windowId)
    },

    show(appHandle: string, windowId?: string): Promise<ActionResult> {
      if (!allowInput) return unsupported()
      return dispatchLifecycle('show', appHandle, windowId)
    },

    async readAccessibility(
      appHandle: string,
      windowId: string | undefined,
      options: AxReadOptions,
    ): Promise<AxSnapshot> {
      assertWindows()
      return client.task(async () => {
        syncSession()
        // A new read attempt invalidates the previous observation, even when it fails.
        activeSnapshot = undefined
        if (windowId === undefined) {
          throw windowsError('UNSUPPORTED_METHOD', 'Accessibility is available only for an explicit window.')
        }
        const handle = requireHandle(appHandle)
        const record = requireWindow(appHandle, windowId)
        const limits = readAxLimits(options)
        const raw = await client.call(
          'readAccessibility',
          { hwnd: record.hwnd, path: handle.path, maxElements: limits.maxElements, maxDepth: limits.maxDepth },
          requestTimeoutMs,
        )
        const parsed = parseSnapshot(raw, client.session, ++snapshotSerial, limits.maxElements, limits.maxDepth)
        if (allowInput) {
          activeSnapshot = Object.freeze({
            session: client.session,
            appHandle,
            windowId,
            snapshotId: parsed.snapshotId,
            elements: parsed.elements,
          })
        }
        return parsed.snapshot
      })
    },

    async screenshot(appHandle: string, windowId: string): Promise<CuaScreenshot> {
      assertWindows()
      if (saveAttachment === undefined) throw windowsError('SCREENSHOT_SINK_UNAVAILABLE')
      const capture = await client.task(async () => {
        syncSession()
        const handle = requireHandle(appHandle)
        const record = requireWindow(appHandle, windowId)
        const raw = await client.call(
          'screenshot',
          { hwnd: record.hwnd, path: handle.path },
          screenshotTimeoutMs,
        )
        if (!isRecord(raw)) throw windowsError('SCREENSHOT_INVALID')
        return decodeScreenshot(raw.png, raw.width, raw.height)
      })
      let attachment: unknown
      try {
        attachment = await saveAttachment(capture)
      } catch {
        throw windowsError('SAVE_ATTACHMENT_FAILED')
      }
      if (typeof attachment !== 'string' || attachment.length === 0) throw windowsError('SAVE_ATTACHMENT_FAILED')
      return { attachment, width: capture.width, height: capture.height }
    },

    async dispatch(appHandle: string, windowId: string, call: NativeCall): Promise<ActionResult> {
      if (!allowInput) return unsupported()
      assertWindows()
      if (isRecord(call) && typeof call.method === 'string' && ELEMENT_METHOD_SET.has(call.method)) {
        return dispatchElement(appHandle, windowId, call)
      }
      return dispatchInput(appHandle, windowId, call)
    },

    dispose(): Promise<void> {
      disposePromise ??= (async () => {
        let closeError: unknown
        let closeFailed = false
        try {
          await client.disposeWithRelease(releaseHeldBeforeClose)
        } catch (error) {
          closeError = error
          closeFailed = true
        }
        // Residual held input, a failed release or a worker lost while holding input means the
        // release could not be confirmed. Report it even if the process itself closed cleanly.
        if (lostHeldInput || heldInputs.length > 0) throw windowsError('INPUT_RELEASE_FAILED')
        if (closeFailed) throw closeError
      })()
      return disposePromise
    },
  }
}
