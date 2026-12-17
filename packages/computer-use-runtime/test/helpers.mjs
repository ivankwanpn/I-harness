/** In-process read-only fake NativeCuaPort. It records every call and never touches an OS API. */

// Deterministic 5x3 RGB PNG fixture (same pixels as test/fixtures/images.mjs PNG).
export const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAUAAAADCAIAAADUVFKvAAAAGElEQVR4nGNkYPitqvkYjph4xb8iI3Q+AIgAEL+UzqFgAAAAAElFTkSuQmCC'
export const PNG_WIDTH = 5
export const PNG_HEIGHT = 3

export const READ_ONLY_METHODS = [
  'listApps',
  'findApps',
  'getApp',
  'listWindows',
  'getState',
  'screenshot',
]

export function capabilities(overrides = {}) {
  return {
    platform: 'win32',
    methods: [...READ_ONLY_METHODS],
    appLevelAccessibility: false,
    systemInput: false,
    keyboard: [],
    browser: false,
    coordinateSpace: 'screenshot-pixels',
    sessionLocked: false,
    ...overrides,
  }
}

export function createReadOnlyFakeNative(options = {}) {
  const state = {
    capabilities: capabilities(options.capabilities),
    apps: [
      { id: 'app-demo', name: 'Demo', identity: null, isRunning: true },
      { id: 'app-notes', name: 'Notes', identity: null, isRunning: true },
    ],
    selector: {
      id: 'app-demo',
      name: 'Demo',
      attributes: { aumid: ['DEMO.AUMID'], executable: ['C:\\fixture\\demo.exe'] },
    },
    windows: [{ windowId: 'raw-provider-window-1', title: 'Demo Window' }],
    size: { width: 1000, height: 500 },
    snapshot: {
      nodes: [
        { id: 'el-1', role: 'button', name: 'Save', secretExtra: 'drop-me' },
        { id: 'el-2', role: 'text', name: 'Hello' },
      ],
      truncated: false,
    },
    screenshot: { attachment: 'must-not-be-returned', width: 500, height: 250 },
    calls: [],
    hooks: {},
    disposeCalls: 0,
  }
  const record = (method, args) => {
    state.calls.push({ method, args })
    const hook = state.hooks[method]
    if (hook?.impl) return hook.impl(...args)
    return undefined
  }
  const native = {
    async getCapabilities() {
      const hook = record('getCapabilities', [])
      return hook === undefined ? state.capabilities : hook
    },
    async listApps() {
      const hook = record('listApps', [])
      return hook === undefined ? state.apps : hook
    },
    async findApps(query) {
      const hook = record('findApps', [query])
      if (hook !== undefined) return hook
      return state.apps.filter((app) => query === null || app.name.toLowerCase().includes(query.toLowerCase()))
    },
    async resolveApp(selector) {
      const hook = record('resolveApp', [selector])
      return hook === undefined ? state.selector : hook
    },
    async selectApp(appId) {
      const hook = record('selectApp', [appId])
      return hook === undefined ? 'raw-provider-app-handle-DO-NOT-EXPOSE' : hook
    },
    async launchApp(appId) {
      record('launchApp', [appId])
      return { dispatched: true }
    },
    async activate(appHandle, windowId) {
      record('activate', [appHandle, windowId])
      return { dispatched: true }
    },
    async show(appHandle, windowId) {
      record('show', [appHandle, windowId])
      return { dispatched: true }
    },
    async listWindows(appHandle) {
      const hook = record('listWindows', [appHandle])
      return hook === undefined ? state.windows : hook
    },
    async windowSize(appHandle, windowId) {
      const hook = record('windowSize', [appHandle, windowId])
      return hook === undefined ? { ...state.size } : hook
    },
    async readAccessibility(appHandle, windowId, readOptions) {
      const hook = record('readAccessibility', [appHandle, windowId, readOptions])
      return hook === undefined ? state.snapshot : hook
    },
    async screenshot(appHandle, windowId) {
      const hook = record('screenshot', [appHandle, windowId])
      return hook === undefined ? state.screenshot : hook
    },
    async dispatch(appHandle, windowId, call) {
      const hook = record('dispatch', [appHandle, windowId, call])
      return hook === undefined ? { dispatched: true } : hook
    },
    async dispose() {
      state.disposeCalls += 1
      state.calls.push({ method: 'dispose', args: [] })
      const hook = state.hooks.dispose
      if (hook?.impl) return hook.impl()
      return undefined
    },
  }
  const calls = (method) => state.calls.filter((entry) => entry.method === method)
  return { native, state, calls }
}

export function makeScope() {
  const controller = new AbortController()
  const disposers = []
  return {
    controller,
    disposers,
    scope: {
      signal: controller.signal,
      onDispose(release) {
        disposers.push(release)
      },
    },
  }
}

export function toolContext(sessionId = 'cli-session', signal = new AbortController().signal) {
  return { sessionId, signal }
}
