import assert from 'node:assert/strict'
import { test } from 'vitest'
import { ConsentStore, CuaError, createConsentPort, createCua } from '../src/index.ts'

const METHODS = [
  'listApps', 'findApps', 'getApp', 'launchApp', 'activate', 'show', 'listWindows', 'getState', 'screenshot',
  'invoke', 'performAction', 'setValue', 'selectText', 'mouseMove', 'click', 'toggleMouse', 'drag', 'scroll',
  'typeText', 'paste', 'pressKey', 'sendKeyEvent',
]

function capabilities(overrides = {}) {
  return {
    platform: 'windows',
    methods: [...METHODS],
    appLevelAccessibility: false,
    systemInput: true,
    keyboard: ['window'],
    browser: false,
    coordinateSpace: 'screenshot-pixels',
    sessionLocked: false,
    ...overrides,
  }
}

const INITIAL_SNAPSHOT = {
  nodes: [
    { id: 'e1', role: 'button', name: 'OK' },
    { id: 'group', role: 'group', name: 'Group', children: [{ id: 'e2', role: 'button', name: 'Child' }] },
  ],
}

function fakeNative(options = {}) {
  const state = {
    capabilities: capabilities(options.capabilities),
    size: { width: 1000, height: 500 },
    snapshot: options.snapshot ?? INITIAL_SNAPSHOT,
    screenshot: { attachment: 'attachment-1', width: 500, height: 250 },
    calls: [],
  }
  const record = (name, args) => state.calls.push([name, ...args])
  const native = {
    async getCapabilities() {
      record('getCapabilities', [])
      return state.capabilities
    },
    async listApps() {
      record('listApps', [])
      return [{ id: 'app-1', name: 'Notepad', identity: null, isRunning: true }]
    },
    async findApps(query) {
      record('findApps', [query])
      return []
    },
    async resolveApp(selector) {
      record('resolveApp', [selector])
      return { id: 'app-1', name: 'Notepad', attributes: { aumid: ['NOTEPAD'] } }
    },
    async selectApp(appId) {
      record('selectApp', [appId])
      return 'handle-1'
    },
    async launchApp(appId) {
      record('launchApp', [appId])
      return { dispatched: true }
    },
    async listWindows(appHandle) {
      record('listWindows', [appHandle])
      return [{ windowId: 'w1', title: 'Untitled' }]
    },
    async windowSize(appHandle, windowId) {
      record('windowSize', [appHandle, windowId])
      return { ...state.size }
    },
    async activate(appHandle, windowId) {
      record('activate', [appHandle, windowId])
      return { dispatched: true, foregroundChanged: true, windowId: windowId ?? 'w1' }
    },
    async show(appHandle, windowId) {
      record('show', [appHandle, windowId])
      return { dispatched: true, windowId: windowId ?? 'w1' }
    },
    async readAccessibility(appHandle, windowId, options) {
      record('readAccessibility', [appHandle, windowId, options])
      return state.snapshot
    },
    async screenshot(appHandle, windowId) {
      record('screenshot', [appHandle, windowId])
      return state.screenshot
    },
    async dispatch(appHandle, windowId, call) {
      record('dispatch', [appHandle, windowId, call])
      return { dispatched: true }
    },
  }
  return { native, state }
}

function consentWith(answers = []) {
  const store = new ConsentStore()
  const asks = []
  const consent = createConsentPort(store, async (selector, scope) => {
    asks.push({ selector, scope })
    const answer = answers.shift()
    if (answer === undefined) throw new Error('Unexpected consent prompt for ' + selector.id)
    return answer
  })
  return { store, consent, asks }
}

function makeCua(options = {}) {
  const fake = fakeNative(options.native)
  const consent = options.consent ?? consentWith([{ decision: 'allow', remember: true }])
  const cua = createCua({
    native: fake.native,
    consent: consent.consent,
    session: options.session ?? { conversationId: 'c1' },
    policy: options.policy,
    beforeInput: 'beforeInput' in options ? options.beforeInput : async () => 'proceed',
    requestSystemInput: 'requestSystemInput' in options ? options.requestSystemInput : async () => 'granted',
  })
  return { cua, state: fake.state, consent }
}

const dispatches = (state) => state.calls.filter(([name]) => name === 'dispatch').map((entry) => entry[3])
const callsNamed = (state, name) => state.calls.filter(([entry]) => entry === name)
const code = (expected, fn) =>
  assert.rejects(fn, (error) => error instanceof CuaError && error.code === expected)

async function openWindow(cua) {
  const app = await cua.getApp('notepad')
  return { app, window: app.getWindow('w1') }
}

test('getApp asks once, remembers the answer, and returns a reusable application object', async () => {
  const consent = consentWith([{ decision: 'allow', remember: true }])
  const { cua, state } = makeCua({ consent })
  const app = await cua.getApp('notepad')
  assert.equal(app.appId, 'app-1')
  assert.equal(app.name, 'Notepad')
  assert.equal(app.appHandle, 'handle-1')
  assert.equal(consent.asks.length, 1)
  assert.equal(consent.asks[0].selector.id, 'app-1')
  assert.equal(consent.asks[0].scope.conversationId, 'c1')
  const again = await cua.getApp('notepad')
  assert.equal(again.appHandle, 'handle-1')
  assert.equal(consent.asks.length, 1, 'a saved allow needs no second prompt')
  assert.equal(callsNamed(state, 'selectApp').length, 2)
})

test('getApp refuses denied and dismissed requests without selecting the application', async () => {
  const denied = makeCua({ consent: consentWith([{ decision: 'deny', remember: false }]) })
  await code('APP_ACCESS_DENIED', () => denied.cua.getApp('notepad'))
  assert.equal(callsNamed(denied.state, 'selectApp').length, 0)
  const dismissed = makeCua({ consent: consentWith([{ decision: 'dismissed' }]) })
  await code('APP_APPROVAL_DISMISSED', () => dismissed.cua.getApp('notepad'))
  assert.equal(callsNamed(dismissed.state, 'selectApp').length, 0)
})

test('a saved denial refuses without prompting', async () => {
  const consent = consentWith([])
  consent.store.decide({ id: 'app-1', name: 'Notepad' }, { conversationId: 'earlier' }, 'deny', true)
  const { cua } = makeCua({ consent })
  await code('APP_ACCESS_DENIED', () => cua.getApp('notepad'))
  assert.equal(consent.asks.length, 0)
})

test('a delegated subagent cannot prompt, and uses the root conversation session grant', async () => {
  const consent = consentWith([])
  const { cua: blocked } = makeCua({
    consent,
    session: { conversationId: 'child', rootConversationId: 'root', delegated: true },
  })
  await code('APP_APPROVAL_UNAVAILABLE', () => blocked.getApp('notepad'))
  assert.equal(consent.asks.length, 0)

  consent.store.decide(
    { id: 'app-1', name: 'Notepad', attributes: { aumid: ['NOTEPAD'] } },
    { conversationId: 'root' },
    'allow',
    false,
  )
  const { cua: allowed } = makeCua({
    consent,
    session: { conversationId: 'child', rootConversationId: 'root', delegated: true },
  })
  const app = await allowed.getApp('notepad')
  assert.equal(app.name, 'Notepad')
  assert.equal(consent.asks.length, 0)
})

test('reads capabilities once per facade and exposes discovery and state', async () => {
  const { cua, state } = makeCua()
  await cua.getCapabilities()
  await cua.listApps()
  assert.equal((await cua.findApps('note')).length, 0)
  assert.deepEqual(await cua.findApps(null), [])
  const summary = await cua.getState()
  assert.deepEqual(summary.browsers, [])
  assert.equal(summary.apps[0].name, 'Notepad')
  assert.equal(callsNamed(state, 'getCapabilities').length, 1)
  assert.deepEqual(callsNamed(state, 'findApps').map((entry) => entry[1]), ['note', null])
})

test('rejects unsupported methods, missing keyboard support and a locked session', async () => {
  const withoutClick = makeCua({ native: { capabilities: { methods: METHODS.filter((method) => method !== 'click') } } })
  const first = await openWindow(withoutClick.cua)
  await first.window.getScreenshot()
  await code('UNSUPPORTED_METHOD', () => first.window.click({ x: 10, y: 10 }))
  assert.equal(dispatches(withoutClick.state).length, 0)

  const noKeyboard = makeCua({ native: { capabilities: { keyboard: [] } } })
  const second = await openWindow(noKeyboard.cua)
  await code('KEYBOARD_UNSUPPORTED', () => second.window.pressKey('A'))
  await code('KEYBOARD_UNSUPPORTED', () => second.window.typeText('hello'))

  const locked = makeCua({ native: { capabilities: { sessionLocked: true } } })
  await code('SESSION_LOCKED', () => locked.cua.getApp('notepad'))
  assert.equal(callsNamed(locked.state, 'resolveApp').length, 0)
})

test('element operations need a snapshot from the latest read and use nested element IDs', async () => {
  const { cua, state } = makeCua()
  const { window } = await openWindow(cua)
  await code('STALE_SNAPSHOT', () => window.invoke('e1'))
  await window.getAccessibilityTree()
  await window.invoke('e1')
  assert.deepEqual(dispatches(state).at(-1), { method: 'invoke', elementId: 'e1' })
  await code('STALE_SNAPSHOT', () => window.invoke('missing'))

  state.snapshot = { nodes: [{ id: 'e9', role: 'button', name: 'New' }] }
  await window.getAccessibilityTree()
  await code('STALE_SNAPSHOT', () => window.invoke('e1'))
  await window.invoke('e9')
  assert.deepEqual(dispatches(state).at(-1), { method: 'invoke', elementId: 'e9' })
})

test('application-level accessibility needs the capability and shares its snapshot with windows', async () => {
  const plain = makeCua()
  const plainApp = await plain.cua.getApp('notepad')
  await code('UNSUPPORTED_METHOD', () => plainApp.getAccessibilityTree())

  const { cua, state } = makeCua({ native: { capabilities: { appLevelAccessibility: true } } })
  const app = await cua.getApp('notepad')
  const snapshot = await app.getAccessibilityTree({ maxDepth: 3, showDiff: true })
  assert.equal(snapshot.nodes.length, 2)
  const read = callsNamed(state, 'readAccessibility').at(-1)
  assert.equal(read[2], undefined, 'application-level read names no window')
  assert.deepEqual(read[3], { maxDepth: 3, showDiff: true })
  const window = app.getWindow('w1')
  await window.invoke('e2')
  assert.deepEqual(dispatches(state).at(-1), { method: 'invoke', elementId: 'e2' })
})

test('screenshot pixels map to window pixels, and a resize invalidates the screenshot and observation', async () => {
  const { cua, state } = makeCua()
  const { window } = await openWindow(cua)
  await code('SCREENSHOT_REQUIRED', () => window.click({ x: 100, y: 50 }))
  await window.getScreenshot()
  await window.click({ x: 100, y: 50 })
  assert.deepEqual(dispatches(state).at(-1), {
    method: 'click',
    target: { x: 200, y: 100 },
    button: 'left',
    count: 1,
    modifiers: [],
    holdMs: 0,
    useSystemInput: false,
  })

  state.size = { width: 1200, height: 600 }
  await code('WINDOW_CHANGED', () => window.click({ x: 100, y: 50 }))
  await code('OBSERVATION_REQUIRED', () => window.mouseMove({ x: 500, y: 500, relative: true }))
  await window.getScreenshot()
  await window.mouseMove({ x: 500, y: 500, relative: true })
  assert.deepEqual(dispatches(state).at(-1), {
    method: 'mouseMove',
    target: { x: 600, y: 300 },
    useSystemInput: false,
  })
})

test('validates click options and holds, and rejects the win modifier on keyboard input', async () => {
  const { cua, state } = makeCua()
  const { window } = await openWindow(cua)
  await window.getScreenshot()
  await window.click({ x: 10, y: 10 }, { holdMs: 800, count: 2, button: 'right', modifiers: ['win', 'ctrl', 'ctrl'] })
  assert.deepEqual(dispatches(state).at(-1), {
    method: 'click',
    target: { x: 20, y: 20 },
    button: 'right',
    count: 2,
    modifiers: ['win', 'ctrl'],
    holdMs: 800,
    useSystemInput: false,
  })
  await code('MAX_HOLD_EXCEEDED', () => window.click({ x: 10, y: 10 }, { holdMs: 5001 }))
  await code('INVALID_ARGUMENT', () => window.click({ x: 10, y: 10 }, { holdMs: -1 }))
  await code('INVALID_ARGUMENT', () => window.click({ x: 10, y: 10 }, { holdMs: 1.5 }))
  await code('INVALID_ARGUMENT', () => window.click({ x: 10, y: 10 }, { count: 3 }))
  await code('INVALID_ARGUMENT', () => window.click({ x: 10, y: 10 }, { button: 'back' }))
  await code('INVALID_ARGUMENT', () => window.pressKey('A', ['win']))

  const stricter = makeCua({ policy: { maxClickHoldMs: 100 } })
  const strictWindow = await openWindow(stricter.cua)
  await strictWindow.window.getScreenshot()
  await strictWindow.window.click({ x: 10, y: 10 }, { holdMs: 100 })
  await code('MAX_HOLD_EXCEEDED', () => strictWindow.window.click({ x: 10, y: 10 }, { holdMs: 101 }))
})

test('toggleMouse pairs down and up on one window and release follows its press', async () => {
  const { cua, state } = makeCua()
  const { window } = await openWindow(cua)
  await code('INVALID_ARGUMENT', () => window.toggleMouse('left', 'up'))
  await window.toggleMouse('left', 'down')
  assert.deepEqual(dispatches(state).at(-1), {
    method: 'toggleMouse',
    button: 'left',
    direction: 'down',
    useSystemInput: false,
  })
  await code('INVALID_ARGUMENT', () => window.toggleMouse('left', 'down'))
  await code('INVALID_ARGUMENT', () => window.toggleMouse('left', 'up', { useSystemInput: true }))
  await window.toggleMouse('left', 'up')
  assert.deepEqual(dispatches(state).at(-1), { method: 'toggleMouse', button: 'left', direction: 'up' })
  await code('INVALID_ARGUMENT', () => window.toggleMouse('left', 'up'))
})

test('system input is refused when blocked by the profile or unsupported by the provider', async () => {
  const blocked = makeCua({ policy: { blockSystemInput: true } })
  const first = await openWindow(blocked.cua)
  await first.window.getScreenshot()
  await code('SYSTEM_INPUT_DISABLED', () => first.window.click({ x: 10, y: 10 }, { useSystemInput: true }))

  const unsupported = makeCua({ native: { capabilities: { systemInput: false } } })
  const second = await openWindow(unsupported.cua)
  await second.window.getScreenshot()
  await code('SYSTEM_INPUT_UNAVAILABLE', () => second.window.click({ x: 10, y: 10 }, { useSystemInput: true }))
  assert.equal(dispatches(unsupported.state).length, 0)
})

test('a delegated subagent cannot request system input', async () => {
  const consent = consentWith([])
  consent.store.decide(
    { id: 'app-1', name: 'Notepad', attributes: { aumid: ['NOTEPAD'] } },
    { conversationId: 'root' },
    'allow',
    true,
  )
  const { cua, state } = makeCua({
    consent,
    session: { conversationId: 'child', rootConversationId: 'root', delegated: true },
  })
  const { window } = await openWindow(cua)
  await code('SYSTEM_INPUT_DENIED', () => window.click({ x: 10, y: 10 }, { useSystemInput: true }))
  assert.equal(dispatches(state).length, 0)
})

test('the first explicit system input asks the operator once per facade', async () => {
  const answers = ['denied', 'denied']
  let prompts = 0
  const denied = makeCua({
    requestSystemInput: async () => {
      prompts += 1
      return answers.shift()
    },
  })
  const first = await openWindow(denied.cua)
  await first.window.getScreenshot()
  await code('SYSTEM_INPUT_DENIED', () => first.window.click({ x: 10, y: 10 }, { useSystemInput: true }))
  await code('SYSTEM_INPUT_DENIED', () => first.window.click({ x: 10, y: 10 }, { useSystemInput: true }))
  assert.equal(prompts, 1, 'a refusal is remembered for this session')

  let grantedPrompts = 0
  const granted = makeCua({
    requestSystemInput: async () => {
      grantedPrompts += 1
      return 'granted'
    },
  })
  const second = await openWindow(granted.cua)
  await second.window.getScreenshot()
  await second.window.click({ x: 10, y: 10 }, { useSystemInput: true })
  await second.window.click({ x: 20, y: 20 }, { useSystemInput: true })
  await second.window.click({ x: 30, y: 30 })
  assert.equal(grantedPrompts, 1)
  const sent = dispatches(granted.state)
  assert.equal(sent[0].useSystemInput, true)
  assert.equal(sent[1].useSystemInput, true)
  assert.equal(sent[2].useSystemInput, false)
})

test('the input gate refuses a dispatch before the provider is called', async () => {
  const results = ['USER_ACTIVE', 'proceed']
  const requests = []
  const { cua, state } = makeCua({
    beforeInput: async (request) => {
      requests.push(request)
      return results.shift()
    },
  })
  const { window } = await openWindow(cua)
  await window.getScreenshot()
  await code('USER_ACTIVE', () => window.click({ x: 10, y: 10 }))
  assert.equal(dispatches(state).length, 0)
  await window.click({ x: 10, y: 10 })
  assert.equal(dispatches(state).length, 1)
  assert.deepEqual(requests, [
    { method: 'click', useSystemInput: false },
    { method: 'click', useSystemInput: false },
  ])
})

test('dispatches drag, scroll, text and key calls with the documented shapes', async () => {
  const { cua, state } = makeCua()
  const { window } = await openWindow(cua)
  await window.getScreenshot()
  await window.getAccessibilityTree()
  await window.drag({ x: 100, y: 50 }, { elementId: 'e1' }, { button: 'middle', modifiers: ['shift'] })
  await window.scroll({ x: 100, y: 50 }, { x: 0, y: 120 })
  await window.typeText('hello')
  await window.paste('pasted')
  await window.pressKey('S', ['ctrl', 'shift'])
  await window.sendKeyEvent('Shift', 'down')
  await window.performAction('e1', 'toggle', { on: true })
  await window.setValue('e1', 'value')
  await window.selectText('e1', 'abc', 'after')
  assert.deepEqual(dispatches(state), [
    {
      method: 'drag',
      from: { x: 200, y: 100 },
      to: { elementId: 'e1' },
      button: 'middle',
      modifiers: ['shift'],
      useSystemInput: false,
    },
    { method: 'scroll', target: { x: 200, y: 100 }, delta: { x: 0, y: 120 } },
    { method: 'typeText', text: 'hello' },
    { method: 'paste', text: 'pasted' },
    { method: 'pressKey', key: 'S', modifiers: ['ctrl', 'shift'], useSystemInput: false },
    { method: 'sendKeyEvent', key: 'Shift', direction: 'down', useSystemInput: false },
    { method: 'performAction', elementId: 'e1', action: 'toggle', actionArguments: { on: true } },
    { method: 'setValue', elementId: 'e1', value: 'value' },
    { method: 'selectText', elementId: 'e1', text: 'abc', mode: 'after' },
  ])
})

test('delegates application actions and validates selectors and discovery queries', async () => {
  const { cua } = makeCua()
  await code('INVALID_ARGUMENT', () => cua.getApp(''))
  await code('INVALID_ARGUMENT', () => cua.findApps(42))
  const app = await cua.getApp('notepad')
  assert.throws(() => app.getWindow(''), (error) => error instanceof CuaError && error.code === 'INVALID_ARGUMENT')
  assert.deepEqual(await app.getWindows(), [{ windowId: 'w1', title: 'Untitled' }])
  assert.deepEqual(await app.launch(), { dispatched: true })
  assert.deepEqual(await app.activate(), { dispatched: true, foregroundChanged: true, windowId: 'w1' })
  assert.deepEqual(await app.show(), { dispatched: true, windowId: 'w1' })
})

test('rejects malformed action arguments and text values', async () => {
  const { cua } = makeCua()
  const { window } = await openWindow(cua)
  await window.getAccessibilityTree()
  await code('INVALID_ARGUMENT', () => window.performAction('e1', ''))
  await code('INVALID_ARGUMENT', () => window.performAction('e1', 'toggle', []))
  await code('INVALID_ARGUMENT', () => window.setValue('e1', 42))
  await code('INVALID_ARGUMENT', () => window.selectText('e1', 'abc', 'side'))
  await code('INVALID_ARGUMENT', () => window.typeText(42))
  await code('INVALID_ARGUMENT', () => window.pressKey(''))
  await code('INVALID_ARGUMENT', () => window.sendKeyEvent('A', 'sideways'))
  await code('INVALID_ARGUMENT', () => window.scroll({ elementId: 'e1' }, { x: 0, y: '1' }))
  await code('INVALID_ARGUMENT', () => window.click({ x: 10, y: 10 }, 'options'))
})

test('a failed capabilities lookup is not cached permanently', async () => {
  const fake = fakeNative()
  const original = fake.native.getCapabilities
  let attempts = 0
  fake.native.getCapabilities = async () => {
    attempts += 1
    if (attempts === 1) throw new Error('capability probe failed')
    return original.call(fake.native)
  }
  const wrapped = createCua({
    native: fake.native,
    consent: consentWith([]).consent,
    session: { conversationId: 'c1' },
  })
  await assert.rejects(() => wrapped.getCapabilities(), /capability probe failed/)
  const capabilities = await wrapped.getCapabilities()
  assert.equal(capabilities.platform, 'windows')
  assert.equal(attempts, 2)
  await wrapped.getCapabilities()
  assert.equal(attempts, 2, 'a successful lookup stays cached')
})

test('refuses unrecognized authorization decisions instead of selecting the application', async () => {
  const fake = fakeNative()
  const cua = createCua({
    native: fake.native,
    consent: {
      authorize: () => ({ decision: 'granted' }),
      ask: async () => ({ decision: 'dismissed' }),
      record() {},
    },
    session: { conversationId: 'c1' },
  })
  await code('INVALID_ARGUMENT', () => cua.getApp('notepad'))
  assert.equal(callsNamed(fake.state, 'selectApp').length, 0)
})

test('refuses a malformed operator answer without storing or selecting the application', async () => {
  const malformed = makeCua({ consent: consentWith([{ decision: 'allow', remember: 'yes' }]) })
  await code('INVALID_ARGUMENT', () => malformed.cua.getApp('notepad'))
  assert.equal(callsNamed(malformed.state, 'selectApp').length, 0)
  assert.equal(malformed.consent.store.saved().length, 0)
  assert.deepEqual(malformed.consent.store.snapshot().sessions, [])
})

test('typeText, paste and scroll are always system input even without a useSystemInput option', async () => {
  let prompts = 0
  const gateRequests = []
  const blocked = makeCua({
    policy: { blockSystemInput: true },
    requestSystemInput: async () => {
      prompts += 1
      return 'granted'
    },
    beforeInput: async (request) => {
      gateRequests.push(request)
      return 'proceed'
    },
  })
  const { window } = await openWindow(blocked.cua)
  await window.getAccessibilityTree()
  for (const attempt of [
    () => window.typeText('x'),
    () => window.paste('x'),
    () => window.scroll({ elementId: 'e1' }, { x: 0, y: 1 }),
  ]) {
    await code('SYSTEM_INPUT_DISABLED', attempt)
  }
  assert.equal(prompts, 0)
  assert.deepEqual(gateRequests, [])
  assert.equal(dispatches(blocked.state).length, 0)

  // Explicit six keep their background route when the option is omitted or false.
  await window.click({ elementId: 'e1' })
  await window.click({ elementId: 'e1' }, { useSystemInput: false })
  await window.pressKey('A')
  assert.deepEqual(
    dispatches(blocked.state).map((call) => [call.method, call.useSystemInput]),
    [
      ['click', false],
      ['click', false],
      ['pressKey', false],
    ],
  )
  assert.deepEqual(gateRequests, [
    { method: 'click', useSystemInput: false },
    { method: 'click', useSystemInput: false },
    { method: 'pressKey', useSystemInput: false },
  ])
  await code('SYSTEM_INPUT_DISABLED', () => window.click({ elementId: 'e1' }, { useSystemInput: true }))
  assert.equal(prompts, 0)

  let unsupportedPrompts = 0
  const unsupported = makeCua({
    native: { capabilities: { systemInput: false } },
    requestSystemInput: async () => {
      unsupportedPrompts += 1
      return 'granted'
    },
  })
  const other = await openWindow(unsupported.cua)
  await other.window.getAccessibilityTree()
  for (const attempt of [
    () => other.window.typeText('x'),
    () => other.window.paste('x'),
    () => other.window.scroll({ elementId: 'e1' }, { x: 0, y: 1 }),
  ]) {
    await code('SYSTEM_INPUT_UNAVAILABLE', attempt)
  }
  assert.equal(unsupportedPrompts, 0)
  assert.equal(dispatches(unsupported.state).length, 0)
})

test('always-system methods ask once, pass useSystemInput true to the gate, and keep native call shapes', async () => {
  let prompts = 0
  const gateRequests = []
  const { cua, state } = makeCua({
    requestSystemInput: async () => {
      prompts += 1
      return 'granted'
    },
    beforeInput: async (request) => {
      gateRequests.push(request)
      return 'proceed'
    },
  })
  const { window } = await openWindow(cua)
  await window.getAccessibilityTree()
  await window.typeText('hi')
  await window.paste('p')
  await window.scroll({ elementId: 'e1' }, { x: 0, y: 3 })
  await window.click({ elementId: 'e1' })
  await window.click({ elementId: 'e1' }, { useSystemInput: true })
  await window.click({ elementId: 'e1' }, { useSystemInput: false })
  assert.equal(prompts, 1)
  assert.deepEqual(gateRequests, [
    { method: 'typeText', useSystemInput: true },
    { method: 'paste', useSystemInput: true },
    { method: 'scroll', useSystemInput: true },
    { method: 'click', useSystemInput: false },
    { method: 'click', useSystemInput: true },
    { method: 'click', useSystemInput: false },
  ])
  const sent = dispatches(state)
  assert.deepEqual(sent.slice(0, 3), [
    { method: 'typeText', text: 'hi' },
    { method: 'paste', text: 'p' },
    { method: 'scroll', target: { elementId: 'e1' }, delta: { x: 0, y: 3 } },
  ])
  assert.deepEqual(sent.slice(3).map((call) => call.useSystemInput), [false, true, false])
})

test('missing, throwing or malformed system-input approval fails closed and caches the denial', async () => {
  const missing = makeCua({ requestSystemInput: undefined })
  const missingWindow = await openWindow(missing.cua)
  await missingWindow.window.getAccessibilityTree()
  await code('SYSTEM_INPUT_DENIED', () => missingWindow.window.typeText('x'))
  await code('SYSTEM_INPUT_DENIED', () => missingWindow.window.click({ elementId: 'e1' }, { useSystemInput: true }))
  assert.equal(dispatches(missing.state).length, 0)

  for (const answer of ['dismissed', 'approved', { granted: true }, undefined, null, 1]) {
    let prompts = 0
    const made = makeCua({
      requestSystemInput: async () => {
        prompts += 1
        return answer
      },
    })
    const opened = await openWindow(made.cua)
    await opened.window.getAccessibilityTree()
    await code('SYSTEM_INPUT_DENIED', () => opened.window.typeText('x'))
    await code('SYSTEM_INPUT_DENIED', () => opened.window.click({ elementId: 'e1' }, { useSystemInput: true }))
    await code('SYSTEM_INPUT_DENIED', () => opened.window.paste('x'))
    assert.equal(prompts, 1, 'a refusal is cached for this facade')
    assert.equal(dispatches(made.state).length, 0)
  }

  let prompts = 0
  const throwing = makeCua({
    requestSystemInput: async () => {
      prompts += 1
      throw new Error('APPROVAL-SECRET-TOKEN')
    },
  })
  const throwingWindow = await openWindow(throwing.cua)
  await throwingWindow.window.getAccessibilityTree()
  const error = await throwingWindow.window.typeText('x').then(
    () => null,
    (reason) => reason,
  )
  assert.ok(error instanceof CuaError)
  assert.equal(error.code, 'SYSTEM_INPUT_DENIED')
  assert.equal(error.message.includes('APPROVAL-SECRET-TOKEN'), false)
  await code('SYSTEM_INPUT_DENIED', () => throwingWindow.window.click({ elementId: 'e1' }, { useSystemInput: true }))
  assert.equal(prompts, 1)
  assert.equal(dispatches(throwing.state).length, 0)
})

test('system-input approval is requested only after block, capability and delegation checks', async () => {
  let blockedPrompts = 0
  const blocked = makeCua({
    policy: { blockSystemInput: true },
    requestSystemInput: async () => {
      blockedPrompts += 1
      return 'granted'
    },
  })
  const blockedWindow = await openWindow(blocked.cua)
  await blockedWindow.window.getAccessibilityTree()
  await code('SYSTEM_INPUT_DISABLED', () => blockedWindow.window.typeText('x'))
  await code('SYSTEM_INPUT_DISABLED', () => blockedWindow.window.click({ elementId: 'e1' }, { useSystemInput: true }))
  assert.equal(blockedPrompts, 0)

  let unsupportedPrompts = 0
  const unsupported = makeCua({
    native: { capabilities: { systemInput: false } },
    requestSystemInput: async () => {
      unsupportedPrompts += 1
      return 'granted'
    },
  })
  const unsupportedWindow = await openWindow(unsupported.cua)
  await unsupportedWindow.window.getAccessibilityTree()
  await code('SYSTEM_INPUT_UNAVAILABLE', () => unsupportedWindow.window.typeText('x'))
  await code('SYSTEM_INPUT_UNAVAILABLE', () =>
    unsupportedWindow.window.click({ elementId: 'e1' }, { useSystemInput: true }),
  )
  assert.equal(unsupportedPrompts, 0)

  let delegatedPrompts = 0
  const consent = consentWith([])
  consent.store.decide(
    { id: 'app-1', name: 'Notepad', attributes: { aumid: ['NOTEPAD'] } },
    { conversationId: 'root' },
    'allow',
    true,
  )
  const delegated = makeCua({
    consent,
    session: { conversationId: 'child', rootConversationId: 'root', delegated: true },
    requestSystemInput: async () => {
      delegatedPrompts += 1
      return 'granted'
    },
  })
  const delegatedWindow = await openWindow(delegated.cua)
  await delegatedWindow.window.getAccessibilityTree()
  await code('SYSTEM_INPUT_DENIED', () => delegatedWindow.window.typeText('x'))
  await code('SYSTEM_INPUT_DENIED', () =>
    delegatedWindow.window.click({ elementId: 'e1' }, { useSystemInput: true }),
  )
  assert.equal(delegatedPrompts, 0)
  assert.equal(dispatches(delegated.state).length, 0)
})

test('missing, throwing or unknown input gates fail closed with a fixed INPUT_GAP_TIMEOUT', async () => {
  const expectedMessage =
    'The input-gap check could not confirm a quiet desktop by its deadline; the action was not dispatched.'
  const missing = makeCua({ beforeInput: undefined })
  const missingWindow = await openWindow(missing.cua)
  await missingWindow.window.getAccessibilityTree()
  for (const attempt of [
    () => missingWindow.window.invoke('e1'),
    () => missingWindow.window.click({ elementId: 'e1' }),
    () => missingWindow.window.typeText('x'),
  ]) {
    const error = await attempt().then(
      () => null,
      (reason) => reason,
    )
    assert.ok(error instanceof CuaError)
    assert.equal(error.code, 'INPUT_GAP_TIMEOUT')
    assert.equal(error.message, expectedMessage)
  }
  assert.equal(dispatches(missing.state).length, 0)

  const throwing = makeCua({
    beforeInput: async () => {
      throw new Error('GATE-SECRET-TOKEN')
    },
  })
  const throwingWindow = await openWindow(throwing.cua)
  await throwingWindow.window.getAccessibilityTree()
  const thrown = await throwingWindow.window.click({ elementId: 'e1' }).then(
    () => null,
    (reason) => reason,
  )
  assert.ok(thrown instanceof CuaError)
  assert.equal(thrown.code, 'INPUT_GAP_TIMEOUT')
  assert.equal(thrown.message, expectedMessage)
  assert.equal(thrown.message.includes('GATE-SECRET-TOKEN'), false)
  assert.equal(dispatches(throwing.state).length, 0)

  for (const result of [undefined, null, true, 1, 'PROCEED', ' proceed', { decision: 'proceed' }]) {
    const made = makeCua({ beforeInput: async () => result })
    const opened = await openWindow(made.cua)
    await opened.window.getAccessibilityTree()
    const error = await opened.window.click({ elementId: 'e1' }).then(
      () => null,
      (reason) => reason,
    )
    assert.ok(error instanceof CuaError)
    assert.equal(error.code, 'INPUT_GAP_TIMEOUT')
    assert.equal(error.message, expectedMessage)
    assert.equal(dispatches(made.state).length, 0)
  }

  for (const refusal of ['USER_ACTIVE', 'INPUT_GAP_TIMEOUT', 'DESKTOP_QUEUE_TIMEOUT']) {
    const made = makeCua({ beforeInput: async () => refusal })
    const opened = await openWindow(made.cua)
    await opened.window.getAccessibilityTree()
    await code(refusal, () => opened.window.click({ elementId: 'e1' }))
    assert.equal(dispatches(made.state).length, 0)
  }
})

test('only an explicit false sessionLocked permits desktop operations while getCapabilities reports raw truth', async () => {
  for (const locked of [null, undefined, 'false', 0, 'unknown']) {
    const { cua, state } = makeCua({ native: { capabilities: { sessionLocked: locked } } })
    assert.equal((await cua.getCapabilities()).sessionLocked, locked)
    await code('SESSION_LOCKED', () => cua.listApps())
    await code('SESSION_LOCKED', () => cua.findApps(null))
    await code('SESSION_LOCKED', () => cua.getState())
    await code('SESSION_LOCKED', () => cua.getApp('notepad'))
    assert.equal(callsNamed(state, 'listApps').length, 0)
    assert.equal(callsNamed(state, 'findApps').length, 0)
    assert.equal(callsNamed(state, 'resolveApp').length, 0)
    assert.equal(callsNamed(state, 'selectApp').length, 0)
  }

  const fake = fakeNative()
  delete fake.state.capabilities.sessionLocked
  const missingField = createCua({
    native: fake.native,
    consent: consentWith([]).consent,
    session: { conversationId: 'c1' },
    beforeInput: async () => 'proceed',
  })
  assert.equal((await missingField.getCapabilities()).sessionLocked, undefined)
  await code('SESSION_LOCKED', () => missingField.listApps())

  const { cua, state } = makeCua()
  const { app, window } = await openWindow(cua)
  await window.getAccessibilityTree()
  await window.getScreenshot()
  const baselineCalls = state.calls.length
  for (const locked of [null, undefined, 'false', 0, 'unknown']) {
    state.capabilities.sessionLocked = locked
    assert.equal((await cua.getCapabilities()).sessionLocked, locked)
    await code('SESSION_LOCKED', () => cua.listApps())
    await code('SESSION_LOCKED', () => cua.findApps(null))
    await code('SESSION_LOCKED', () => cua.getState())
    await code('SESSION_LOCKED', () => cua.getApp('notepad'))
    await code('SESSION_LOCKED', () => app.launch())
    await code('SESSION_LOCKED', () => app.activate())
    await code('SESSION_LOCKED', () => app.show())
    await code('SESSION_LOCKED', () => app.getWindows())
    await code('SESSION_LOCKED', () => app.getAccessibilityTree())
    await code('SESSION_LOCKED', () => window.getAccessibilityTree())
    await code('SESSION_LOCKED', () => window.getScreenshot())
    await code('SESSION_LOCKED', () => window.invoke('e1'))
    await code('SESSION_LOCKED', () => window.mouseMove({ elementId: 'e1' }))
    await code('SESSION_LOCKED', () => window.click({ elementId: 'e1' }))
    await code('SESSION_LOCKED', () => window.typeText('x'))
    await code('SESSION_LOCKED', () => window.pressKey('A'))
    await code('SESSION_LOCKED', () => window.scroll({ elementId: 'e1' }, { x: 0, y: 1 }))
  }
  assert.equal(state.calls.length, baselineCalls)
  state.capabilities.sessionLocked = false
  await window.click({ elementId: 'e1' })
  assert.equal(dispatches(state).length, 1)
})
