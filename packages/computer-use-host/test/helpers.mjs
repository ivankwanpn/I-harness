export const ALL_METHODS = [
  'listApps',
  'findApps',
  'getApp',
  'launchApp',
  'activate',
  'show',
  'listWindows',
  'getState',
  'screenshot',
  'invoke',
  'performAction',
  'setValue',
  'selectText',
  'mouseMove',
  'click',
  'toggleMouse',
  'drag',
  'scroll',
  'typeText',
  'paste',
  'pressKey',
  'sendKeyEvent',
]

export const RAW_APP_HANDLE = 'raw-provider-app-handle-DO-NOT-EXPOSE'
export const RAW_WINDOW_ID = 'raw-provider-window-1-DO-NOT-EXPOSE'

export function capabilities(overrides = {}) {
  return {
    platform: 'fixture',
    methods: [...ALL_METHODS],
    appLevelAccessibility: false,
    systemInput: true,
    keyboard: ['window'],
    browser: false,
    coordinateSpace: 'screenshot-pixels',
    sessionLocked: false,
    ...overrides,
  }
}

export function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

/**
 * In-process fake NativeCuaPort. It records every call and never touches an OS
 * API. Tests can override hooks for dispatch/read failures or pending work.
 */
export function createFakeNative(options = {}) {
  const state = {
    capabilities: capabilities(options.capabilities),
    apps: [{ id: 'app-demo', name: 'Demo', identity: null, isRunning: true, pid: 4242 }],
    selector: {
      id: 'app-demo',
      name: 'Demo',
      attributes: { aumid: ['DEMO.AUMID'], executable: ['C:\\fixture\\demo.exe'] },
    },
    windows: [{ windowId: RAW_WINDOW_ID, title: 'Demo Window' }],
    size: { width: 1000, height: 500 },
    snapshot: {
      nodes: [
        { id: 'el-1', role: 'button', name: 'Save', secretExtra: 'drop-me' },
        { id: 'group-1', role: 'group', name: 'Group', children: [{ id: 'el-2', role: 'text', name: 'Hello' }] },
      ],
      truncated: false,
    },
    screenshot: { attachment: 'host-attachment-1', width: 500, height: 250 },
    calls: [],
    hooks: {},
    disposeCalls: 0,
  }
  const record = (method, args) => {
    state.calls.push({ method, args })
    const hook = state.hooks[method]
    if (hook?.onCall) hook.onCall(args)
  }
  const native = {
    async getCapabilities() {
      record('getCapabilities', [])
      if (state.hooks.getCapabilities?.impl) return state.hooks.getCapabilities.impl()
      return state.capabilities
    },
    async listApps() {
      record('listApps', [])
      if (state.hooks.listApps?.impl) return state.hooks.listApps.impl()
      return state.apps
    },
    async findApps(query) {
      record('findApps', [query])
      if (state.hooks.findApps?.impl) return state.hooks.findApps.impl(query)
      return state.apps.filter((app) => query === null || app.name.toLowerCase().includes(query.toLowerCase()))
    },
    async resolveApp(selector) {
      record('resolveApp', [selector])
      if (state.hooks.resolveApp?.impl) return state.hooks.resolveApp.impl(selector)
      return state.selector
    },
    async selectApp(appId) {
      record('selectApp', [appId])
      if (state.hooks.selectApp?.impl) return state.hooks.selectApp.impl(appId)
      return RAW_APP_HANDLE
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
      record('listWindows', [appHandle])
      if (state.hooks.listWindows?.impl) return state.hooks.listWindows.impl(appHandle)
      return state.windows
    },
    async windowSize(appHandle, windowId) {
      record('windowSize', [appHandle, windowId])
      if (state.hooks.windowSize?.impl) return state.hooks.windowSize.impl(appHandle, windowId)
      return { ...state.size }
    },
    async readAccessibility(appHandle, windowId, readOptions) {
      record('readAccessibility', [appHandle, windowId, readOptions])
      if (state.hooks.readAccessibility?.impl) {
        return state.hooks.readAccessibility.impl(appHandle, windowId, readOptions)
      }
      return state.snapshot
    },
    async screenshot(appHandle, windowId) {
      record('screenshot', [appHandle, windowId])
      if (state.hooks.screenshot?.impl) return state.hooks.screenshot.impl(appHandle, windowId)
      return state.screenshot
    },
    async dispatch(appHandle, windowId, call) {
      record('dispatch', [appHandle, windowId, call])
      if (state.hooks.dispatch?.impl) return state.hooks.dispatch.impl(appHandle, windowId, call)
      return { dispatched: true }
    },
  }
  if (options.withDispose !== false) {
    native.dispose = async () => {
      state.disposeCalls += 1
      record('dispose', [])
      if (state.hooks.dispose?.impl) return state.hooks.dispose.impl()
    }
  }
  const calls = (method) => state.calls.filter((entry) => entry.method === method)
  return { native, state, calls }
}

export function createPresenter(options = {}) {
  const appAnswers = [...(options.appAnswers ?? [])]
  const systemAnswers = [...(options.systemAnswers ?? [])]
  const appRequests = []
  const systemRequests = []
  const take = (queue, fallback, input) => {
    const next = queue.length > 0 ? queue.shift() : fallback
    if (next instanceof Error) throw next
    if (typeof next === 'function') return next(input)
    return next
  }
  const presenter = {
    async requestApplicationAccess(input) {
      appRequests.push(input)
      if (options.onAppRequest) {
        const custom = options.onAppRequest(input, appRequests.length)
        if (custom !== undefined) return custom
      }
      return take(appAnswers, { decision: 'allow', remember: false }, input)
    },
    async requestSystemInput(input) {
      systemRequests.push(input)
      if (options.onSystemRequest) {
        const custom = options.onSystemRequest(input, systemRequests.length)
        if (custom !== undefined) return custom
      }
      return take(systemAnswers, 'denied', input)
    },
  }
  return { presenter, appAnswers, systemAnswers, appRequests, systemRequests }
}

export function createGate(results = []) {
  const queue = [...results]
  const requests = []
  return {
    requests,
    gate: {
      beforeInput(request) {
        requests.push({ ...request })
        const next = queue.length > 0 ? queue.shift() : 'proceed'
        if (next instanceof Error) throw next
        if (typeof next === 'function') return next(request)
        return next
      },
    },
  }
}

export function waitFor(predicate, message = 'condition') {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const poll = () => {
      let matched = false
      try {
        matched = predicate()
      } catch {
        matched = false
      }
      if (matched) {
        resolve()
        return
      }
      if (Date.now() - started > 2000) {
        reject(new Error('Timed out waiting for ' + message))
        return
      }
      setTimeout(poll, 2)
    }
    poll()
  })
}

/** Open a session, consent to Demo and list its windows. */
export async function prepareWindow(host, scope, options = {}) {
  const session = await host.openSession(scope)
  const app = await session.getApp('Demo')
  const windows = await session.listWindows(app.appHandle)
  return { session, app, appHandle: app.appHandle, window: windows[0], windowId: windows[0].windowId }
}
