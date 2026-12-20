import { describe, expect, it } from 'vitest'
import {
  COMPUTER_USE_TOOLS,
  HOST_ERROR_MESSAGES,
  createComputerUseHost,
  createComputerUseToolPackage,
} from '../src/index.ts'
import {
  RAW_APP_HANDLE,
  RAW_WINDOW_ID,
  createFakeNative,
  createGate,
  createPresenter,
} from './helpers.mjs'

function makeScope() {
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

function contextFor(sessionId, signal = new AbortController().signal) {
  return {
    liveAdmission: true,
    sessionId,
    inputId: 'input-1',
    start: 1,
    request: 2,
    callId: 'call-1',
    signal,
  }
}

async function setup(overrides = {}) {
  const fake = overrides.fake ?? createFakeNative()
  const presenterKit = overrides.presenterKit ?? createPresenter(overrides.presenterOptions)
  const gateKit = overrides.gateKit ?? createGate(overrides.gateResults)
  const presenter = overrides.presenter === undefined ? presenterKit.presenter : overrides.presenter
  const hostOptions = {
    native: fake.native,
    presenter,
    inputGate: overrides.inputGate === undefined ? gateKit.gate : overrides.inputGate,
    ...(overrides.allowSystemInput === undefined ? {} : { allowSystemInput: overrides.allowSystemInput }),
  }
  if (overrides.inputGate === null) delete hostOptions.inputGate
  const host = createComputerUseHost(hostOptions)
  const packageOptions = { host, ...(overrides.scopeFor === undefined ? {} : { scopeFor: overrides.scopeFor }) }
  const pkg = createComputerUseToolPackage(packageOptions)
  const mount = makeScope()
  const service = pkg === undefined ? undefined : await pkg.mount(mount.scope)
  return { host, fake, presenterKit, gateKit, pkg, service, mount }
}

async function parseObserve(service, args, context) {
  const output = await service.execute('cua_observe', args, context)
  expect(output.errorCode).toBeUndefined()
  return JSON.parse(output.content)
}

describe('tool package gating and metadata', () => {
  it('returns undefined unless a real host has both a native provider and an application presenter', () => {
    const nativeOnly = createComputerUseHost({ native: createFakeNative().native })
    expect(createComputerUseToolPackage({ host: nativeOnly })).toBeUndefined()
    expect(createComputerUseToolPackage({ host: createComputerUseHost() })).toBeUndefined()

    const fake = createFakeNative()
    const noAppPresenter = createComputerUseHost({
      native: fake.native,
      presenter: { requestSystemInput: async () => 'denied' },
    })
    expect(noAppPresenter.providerAvailable).toBe(true)
    expect(noAppPresenter.presenterAvailable).toBe(false)
    expect(createComputerUseToolPackage({ host: noAppPresenter })).toBeUndefined()

    const spoof = {
      providerAvailable: true,
      presenterAvailable: true,
      consentStore: noAppPresenter.consentStore,
      openSession() {},
    }
    expect(createComputerUseToolPackage({ host: spoof })).toBeUndefined()
    expect(createComputerUseToolPackage(undefined)).toBeUndefined()
    expect(createComputerUseToolPackage(null)).toBeUndefined()
    expect(createComputerUseToolPackage({})).toBeUndefined()
    expect(createComputerUseToolPackage({ host: nativeOnly, scopeFor: 'not-a-function' })).toBeUndefined()

    const presenterKit = createPresenter()
    const gateKit = createGate()
    const host = createComputerUseHost({
      native: fake.native,
      presenter: presenterKit.presenter,
      inputGate: gateKit.gate,
    })
    const pkg = createComputerUseToolPackage({ host })
    expect(pkg).toBeDefined()
    expect(pkg.id).toBe('computer-use')
    expect(pkg.tools).toHaveLength(5)
    // Creation performs no native call and shows no prompt or gate check.
    expect(fake.state.calls).toHaveLength(0)
    expect(presenterKit.appRequests).toHaveLength(0)
    expect(presenterKit.systemRequests).toHaveLength(0)
    expect(gateKit.requests).toHaveLength(0)
    expect(createComputerUseToolPackage({ host, scopeFor: 123 })).toBeUndefined()
  })

  it('exposes exactly five metadata entries with live admission, confirmation and no deadlines or approval policy override', () => {
    const fake = createFakeNative()
    const host = createComputerUseHost({ native: fake.native, presenter: createPresenter().presenter })
    const pkg = createComputerUseToolPackage({ host })
    expect(pkg.tools).toBe(COMPUTER_USE_TOOLS)
    expect(pkg.tools.map((tool) => tool.definition.name)).toEqual([
      'cua_observe',
      'cua_click',
      'cua_type_text',
      'cua_press_key',
      'cua_scroll',
    ])
    for (const tool of pkg.tools) {
      expect(tool.requiresLiveAdmission).toBe(true)
      expect(Object.hasOwn(tool, 'timeoutMs')).toBe(false)
      expect(Object.hasOwn(tool, 'requiredApprovalPolicy')).toBe(false)
      expect(Object.hasOwn(tool, 'execute')).toBe(false)
      expect(tool.definition.description.length).toBeGreaterThan(40)
      expect(tool.definition.description.toLowerCase()).toContain('experimental')
      expect(tool.definition.inputSchema).toMatchObject({ type: 'object', additionalProperties: false })
      expect(Array.isArray(tool.definition.inputSchema.required)).toBe(true)
    }
    const observe = pkg.tools[0]
    expect(observe.effect).toBe('read')
    expect(Object.hasOwn(observe, 'confirmEachCall')).toBe(false)
    expect(observe.definition.inputSchema.properties.action.enum).toEqual([
      'getCapabilities',
      'listApps',
      'findApps',
      'getApp',
      'listWindows',
      'getAccessibilityTree',
      'getScreenshot',
    ])
    expect(observe.definition.description).toContain('host attachment references')
    expect(observe.definition.description).toContain('never sent inline')
    for (const tool of pkg.tools.slice(1)) {
      expect(tool.effect).toBe('execute')
      expect(tool.confirmEachCall).toBe(true)
    }
    for (const name of ['cua_type_text', 'cua_scroll']) {
      const tool = pkg.tools.find((entry) => entry.definition.name === name)
      expect(Object.keys(tool.definition.inputSchema.properties)).not.toContain('useSystemInput')
      expect(tool.definition.description.toLowerCase()).toContain('system')
    }
    expect(Object.keys(pkg.tools[1].definition.inputSchema.properties).sort()).toEqual([
      'appHandle',
      'button',
      'count',
      'holdMs',
      'modifiers',
      'target',
      'useSystemInput',
      'windowId',
    ])
  })
})

describe('observe and execute tools through a mounted service', () => {
  it('supports all seven observe actions with opaque handles and metadata-only screenshots', async () => {
    const { service, fake, presenterKit, host, gateKit } = await setup()
    const context = contextFor('session-1')
    const capabilities = await parseObserve(service, { action: 'getCapabilities' }, context)
    expect(capabilities.available).toBe(true)
    expect(capabilities.sessionLocked).toBe(false)

    const apps = await parseObserve(service, { action: 'listApps' }, context)
    expect(apps).toEqual([{ id: 'app-demo', name: 'Demo', identity: null, isRunning: true, pid: 4242 }])
    const found = await parseObserve(service, { action: 'findApps', query: 'dem' }, context)
    expect(found).toHaveLength(1)
    expect(fake.calls('findApps').at(-1).args).toEqual(['dem'])
    await parseObserve(service, { action: 'findApps' }, context)
    expect(fake.calls('findApps').at(-1).args).toEqual([null])

    const app = await parseObserve(service, { action: 'getApp', selector: 'Demo' }, context)
    expect(app.appHandle).toMatch(/^app_/)
    expect(app.appHandle).not.toBe(RAW_APP_HANDLE)
    expect(app.appId).toBe('app-demo')
    expect(presenterKit.appRequests).toHaveLength(1)
    expect(host.consentStore.snapshot().sessions[0].conversationId).toBe('session-1')

    const windows = await parseObserve(service, { action: 'listWindows', appHandle: app.appHandle }, context)
    expect(windows).toHaveLength(1)
    expect(windows[0].windowId).toMatch(/^win_/)
    expect(windows[0].windowId).not.toBe(RAW_WINDOW_ID)
    const windowId = windows[0].windowId

    const snapshot = await parseObserve(
      service,
      {
        action: 'getAccessibilityTree',
        appHandle: app.appHandle,
        windowId,
        maxElements: 10,
        maxDepth: 3,
        showDiff: false,
      },
      context,
    )
    expect(snapshot.nodes[0]).toEqual({ id: 'el-1', role: 'button', name: 'Save' })
    expect(fake.calls('readAccessibility').at(-1).args).toEqual([
      RAW_APP_HANDLE,
      RAW_WINDOW_ID,
      { maxElements: 10, maxDepth: 3, showDiff: false },
    ])

    fake.state.screenshot = {
      attachment: 'host-attachment-tool',
      width: 500,
      height: 250,
      pixels: ['RAW-PIXEL-SECRET'],
      inline: true,
    }
    const output = await service.execute(
      'cua_observe',
      { action: 'getScreenshot', appHandle: app.appHandle, windowId },
      context,
    )
    expect(output.errorCode).toBeUndefined()
    expect(output.outcomeUnknown).toBeUndefined()
    expect(Object.hasOwn(output, 'inline')).toBe(false)
    const screenshot = JSON.parse(output.content)
    expect(screenshot).toEqual({ attachment: 'host-attachment-tool', width: 500, height: 250 })
    expect(Object.keys(screenshot).sort()).toEqual(['attachment', 'height', 'width'])
    expect(output.content).not.toContain('RAW-PIXEL-SECRET')
    expect(output.content.toLowerCase()).not.toContain('pixels')
    expect(output.content.toLowerCase()).not.toContain('inline')

    const clicked = await service.execute(
      'cua_click',
      { appHandle: app.appHandle, windowId, target: { elementId: 'el-1' } },
      context,
    )
    expect(clicked.errorCode).toBeUndefined()
    expect(JSON.parse(clicked.content)).toEqual({ dispatched: true })
    expect(fake.calls('dispatch')[0].args.slice(0, 2)).toEqual([RAW_APP_HANDLE, RAW_WINDOW_ID])
    expect(gateKit.requests).toEqual([{ method: 'click', useSystemInput: false }])
  })

  it('executes approved opt-in type, press and scroll tools while default settings refuse them', async () => {
    const blocked = await setup()
    const blockedContext = contextFor('blocked')
    const blockedApp = await parseObserve(blocked.service, { action: 'getApp', selector: 'Demo' }, blockedContext)
    const blockedWindow = await parseObserve(
      blocked.service,
      { action: 'listWindows', appHandle: blockedApp.appHandle },
      blockedContext,
    )
    const base = { appHandle: blockedApp.appHandle, windowId: blockedWindow[0].windowId }
    for (const [name, args] of [
      ['cua_type_text', { ...base, text: 'hello' }],
      ['cua_scroll', { ...base, target: { x: 10, y: 10, relative: true }, delta: { x: 0, y: -5 } }],
      ['cua_press_key', { ...base, key: 'a', useSystemInput: true }],
    ]) {
      const output = await blocked.service.execute(name, args, blockedContext)
      expect(output.errorCode).toBe('SYSTEM_INPUT_DISABLED')
      expect(output.outcomeUnknown).toBeUndefined()
      expect(JSON.parse(output.content)).toMatchObject({
        status: 'error',
        errorCode: 'SYSTEM_INPUT_DISABLED',
        message: HOST_ERROR_MESSAGES.SYSTEM_INPUT_DISABLED,
      })
    }
    expect(blocked.fake.calls('dispatch')).toHaveLength(0)
    expect(blocked.presenterKit.systemRequests).toHaveLength(0)
    expect(blocked.gateKit.requests).toHaveLength(0)

    const allowed = await setup({
      allowSystemInput: true,
      presenterOptions: { systemAnswers: ['granted'] },
    })
    const context = contextFor('allowed')
    const app = await parseObserve(allowed.service, { action: 'getApp', selector: 'Demo' }, context)
    const windows = await parseObserve(
      allowed.service,
      { action: 'listWindows', appHandle: app.appHandle },
      context,
    )
    const refs = { appHandle: app.appHandle, windowId: windows[0].windowId }
    await parseObserve(allowed.service, { action: 'getAccessibilityTree', ...refs }, context)
    const typed = await allowed.service.execute('cua_type_text', { ...refs, text: 'hello' }, context)
    expect(typed.errorCode).toBeUndefined()
    expect(JSON.parse(typed.content)).toEqual({ dispatched: true })
    const scrolled = await allowed.service.execute(
      'cua_scroll',
      { ...refs, target: { elementId: 'el-1' }, delta: { x: 0, y: -5 } },
      context,
    )
    expect(scrolled.errorCode).toBeUndefined()
    expect(JSON.parse(scrolled.content)).toEqual({ dispatched: true })
    const pressed = await allowed.service.execute(
      'cua_press_key',
      { ...refs, key: 'a', modifiers: ['ctrl'], useSystemInput: true },
      context,
    )
    expect(pressed.errorCode).toBeUndefined()
    expect(JSON.parse(pressed.content)).toEqual({ dispatched: true })
    expect(allowed.presenterKit.systemRequests).toHaveLength(1)
    expect(allowed.gateKit.requests).toEqual([
      { method: 'typeText', useSystemInput: true },
      { method: 'scroll', useSystemInput: true },
      { method: 'pressKey', useSystemInput: true },
    ])
    expect(allowed.fake.calls('dispatch').map((call) => call.args[2].method)).toEqual([
      'typeText',
      'scroll',
      'pressKey',
    ])
  })

  it('validates arguments strictly before opening a session or making any native or presenter call', async () => {
    const { service, fake, presenterKit, gateKit } = await setup()
    const context = contextFor('validated')
    const invalidCases = [
      ['cua_observe', undefined],
      ['cua_observe', null],
      ['cua_observe', []],
      ['cua_observe', {}],
      ['cua_observe', { action: 'not-an-action' }],
      ['cua_observe', { action: 'listApps', extra: 1 }],
      ['cua_observe', { action: 'getCapabilities', query: 'x' }],
      ['cua_observe', { action: 'getApp' }],
      ['cua_observe', { action: 'getApp', selector: '' }],
      ['cua_observe', { action: 'findApps', query: 5 }],
      ['cua_observe', { action: 'listWindows' }],
      ['cua_observe', { action: 'getScreenshot', appHandle: 'app' }],
      ['cua_observe', { action: 'getAccessibilityTree', appHandle: 'app', maxElements: 0 }],
      ['cua_observe', { action: 'getAccessibilityTree', appHandle: 'app', maxElements: 1.5 }],
      ['cua_observe', { action: 'getAccessibilityTree', appHandle: 'app', showDiff: 'yes' }],
      ['cua_observe', { action: 'getAccessibilityTree', appHandle: 'app', windowId: '' }],
      ['cua_click', undefined],
      ['cua_click', { appHandle: 'app', windowId: 'win' }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: 1, y: 2 }, extra: true }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { elementId: 'el', x: 1, y: 2 } }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { elementId: 'el', extra: true } }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { elementId: '' } }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: 1 } }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: Number.NaN, y: 1 } }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: Number.POSITIVE_INFINITY, y: 1 } }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: '1', y: 2 } }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: 1.5, y: 2, relative: true } }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: -1, y: 2, relative: true } }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: 1000, y: 2, relative: true } }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: 1, y: 2, relative: 'yes' } }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: -1, y: 2 } }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: 1, y: 2 }, button: 'fourth' }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: 1, y: 2 }, count: 3 }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: 1, y: 2 }, modifiers: ['meta'] }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: 1, y: 2 }, holdMs: -1 }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: 1, y: 2 }, holdMs: 1.5 }],
      ['cua_click', { appHandle: 'app', windowId: 'win', target: { x: 1, y: 2 }, useSystemInput: 'yes' }],
      ['cua_type_text', { appHandle: 'app', windowId: 'win' }],
      ['cua_type_text', { appHandle: 'app', windowId: 'win', text: 1 }],
      ['cua_type_text', { appHandle: 'app', windowId: 'win', text: 'x', useSystemInput: true }],
      ['cua_type_text', { appHandle: 'app', windowId: 'win', text: 'x', extra: 1 }],
      ['cua_press_key', { appHandle: 'app', windowId: 'win', key: '' }],
      ['cua_press_key', { appHandle: 'app', windowId: 'win', key: 'a', modifiers: ['win'] }],
      ['cua_press_key', { appHandle: 'app', windowId: 'win', key: 'a', useSystemInput: 1 }],
      ['cua_press_key', { appHandle: 'app', windowId: 'win', key: 'a', extra: true }],
      ['cua_scroll', { appHandle: 'app', windowId: 'win', target: { x: 1, y: 2 } }],
      ['cua_scroll', { appHandle: 'app', windowId: 'win', target: { x: 1, y: 2 }, delta: { x: 1 } }],
      ['cua_scroll', { appHandle: 'app', windowId: 'win', target: { x: 1, y: 2 }, delta: { x: 1, y: 2, z: 3 } }],
      ['cua_scroll', { appHandle: 'app', windowId: 'win', target: { x: 1, y: 2 }, delta: { x: Number.NaN, y: 2 } }],
      ['cua_scroll', { appHandle: 'app', windowId: 'win', target: { elementId: 'el', x: 1 }, delta: { x: 1, y: 2 } }],
      ['cua_scroll', { appHandle: 'app', windowId: 'win', target: { x: 1, y: 2 }, delta: { x: 1, y: 2 }, useSystemInput: true }],
    ]
    for (const [name, args] of invalidCases) {
      const output = await service.execute(name, args, context)
      expect(output, name + ' ' + JSON.stringify(args)).toEqual({
        errorCode: 'INVALID_ARGUMENT',
        content: JSON.stringify({
          status: 'error',
          errorCode: 'INVALID_ARGUMENT',
          message: HOST_ERROR_MESSAGES.INVALID_ARGUMENT,
        }),
      })
      expect(output.outcomeUnknown).toBeUndefined()
    }
    expect(fake.state.calls).toHaveLength(0)
    expect(presenterKit.appRequests).toHaveLength(0)
    expect(presenterKit.systemRequests).toHaveLength(0)
    expect(gateKit.requests).toHaveLength(0)

    const unknownTool = await service.execute('cua_launch', {}, context)
    expect(unknownTool.errorCode).toBe('CUA_UNKNOWN_TOOL')
    expect(JSON.parse(unknownTool.content).status).toBe('error')
    expect(unknownTool.outcomeUnknown).toBeUndefined()
    for (const badContext of [null, {}, { sessionId: '' }, { sessionId: 5 }]) {
      const output = await service.execute('cua_observe', { action: 'listApps' }, badContext)
      expect(output.errorCode).toBe('CUA_INVALID_CONTEXT')
      expect(output.outcomeUnknown).toBeUndefined()
    }
    expect(fake.state.calls).toHaveLength(0)
  })

  it('never throws from the tool handler and maps failures to sanitized ToolOutput', async () => {
    const secret = 'TOOL-RAW-SECRET-321'
    const { service, fake, presenterKit } = await setup()
    const context = contextFor('failure-session')
    const app = await parseObserve(service, { action: 'getApp', selector: 'Demo' }, context)
    const windows = await parseObserve(service, { action: 'listWindows', appHandle: app.appHandle }, context)
    const windowId = windows[0].windowId
    await parseObserve(service, { action: 'getAccessibilityTree', appHandle: app.appHandle, windowId }, context)

    let attempt = 0
    fake.state.hooks.dispatch = {
      impl: () => {
        attempt += 1
        if (attempt === 1) throw new Error(secret)
        if (attempt === 2) return { dispatched: 'yes', secret }
        return { dispatched: true, secret }
      },
    }
    const clickArgs = { appHandle: app.appHandle, windowId, target: { elementId: 'el-1' } }
    const outputs = await Promise.all([1, 2, 3].map(() => service.execute('cua_click', clickArgs, context)))
    for (const output of outputs.slice(0, 2)) {
      expect(output.errorCode).toBe('TOOL_EXECUTION_OUTCOME_UNKNOWN')
      expect(output.outcomeUnknown).toBe(true)
      expect(JSON.parse(output.content)).toEqual({
        status: 'outcome-unknown',
        errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
        message: HOST_ERROR_MESSAGES.TOOL_EXECUTION_OUTCOME_UNKNOWN,
      })
      expect(output.content).not.toContain(secret)
      expect(Object.hasOwn(output, 'inline')).toBe(false)
    }
    expect(outputs[2]).toEqual({ content: JSON.stringify({ dispatched: true }) })
    expect(outputs[2].content).not.toContain(secret)

    fake.state.hooks.listApps = {
      impl: () => {
        throw new Error(secret)
      },
    }
    const observeFailure = await service.execute('cua_observe', { action: 'listApps' }, context)
    expect(observeFailure.errorCode).toBe('CUA_PROVIDER_ERROR')
    expect(observeFailure.outcomeUnknown).toBeUndefined()
    expect(JSON.parse(observeFailure.content)).toEqual({
      status: 'error',
      errorCode: 'CUA_PROVIDER_ERROR',
      message: HOST_ERROR_MESSAGES.CUA_PROVIDER_ERROR,
    })
    expect(observeFailure.content).not.toContain(secret)
    fake.state.hooks.listApps = undefined

    const failingPresenter = createPresenter({
      onAppRequest: () => {
        throw new Error(secret)
      },
    })
    const denied = await setup({ presenterKit: failingPresenter, presenter: failingPresenter.presenter })
    const deniedOut = await denied.service.execute(
      'cua_observe',
      { action: 'getApp', selector: 'Demo' },
      contextFor('denied-session'),
    )
    expect(deniedOut.errorCode).toBe('APP_ACCESS_DENIED')
    expect(deniedOut.outcomeUnknown).toBeUndefined()
    expect(deniedOut.content).not.toContain(secret)
    expect(denied.fake.calls('selectApp')).toHaveLength(0)

    expect(presenterKit.systemRequests).toHaveLength(0)
    expect(fake.calls('dispatch')).toHaveLength(3)
  })

  it('rejects tokens from another tool session and returns sanitized handle errors', async () => {
    const fake = createFakeNative()
    fake.state.screenshot = { attachment: 'att-a', width: 500, height: 250, pixels: ['secret'] }
    const presenterKit = createPresenter()
    const gateKit = createGate()
    const host = createComputerUseHost({
      native: fake.native,
      presenter: presenterKit.presenter,
      inputGate: gateKit.gate,
    })
    const pkg = createComputerUseToolPackage({ host })
    const mountA = makeScope()
    const mountB = makeScope()
    const serviceA = await pkg.mount(mountA.scope)
    const serviceB = await pkg.mount(mountB.scope)
    const contextA = contextFor('chat-a')
    const contextB = contextFor('chat-b')
    const app = await parseObserve(serviceA, { action: 'getApp', selector: 'Demo' }, contextA)
    const windows = await parseObserve(serviceA, { action: 'listWindows', appHandle: app.appHandle }, contextA)
    const refs = { appHandle: app.appHandle, windowId: windows[0].windowId }
    const ownShot = await serviceA.execute('cua_observe', { action: 'getScreenshot', ...refs }, contextA)
    expect(ownShot.errorCode).toBeUndefined()
    expect(JSON.parse(ownShot.content)).toEqual({ attachment: 'att-a', width: 500, height: 250 })
    const rawBefore = fake.state.calls.length
    const foreignShot = await serviceB.execute('cua_observe', { action: 'getScreenshot', ...refs }, contextB)
    expect(foreignShot.errorCode).toBe('CUA_INVALID_HANDLE')
    expect(foreignShot.outcomeUnknown).toBeUndefined()
    expect(JSON.parse(foreignShot.content).status).toBe('error')
    const foreignWindows = await serviceB.execute(
      'cua_observe',
      { action: 'listWindows', appHandle: app.appHandle },
      contextB,
    )
    expect(foreignWindows.errorCode).toBe('CUA_INVALID_HANDLE')
    const foreignClick = await serviceB.execute('cua_click', { ...refs, target: { elementId: 'el-1' } }, contextB)
    expect(foreignClick.errorCode).toBe('CUA_INVALID_HANDLE')
    expect(foreignClick.outcomeUnknown).toBeUndefined()
    expect(fake.calls('dispatch')).toHaveLength(0)
    expect(fake.state.calls.length).toBeGreaterThanOrEqual(rawBefore)

    // Unmounting mount B only closes B's sessions; mount A and the host stay usable.
    await Promise.all(mountB.disposers.map((release) => release()))
    const afterUnmountB = await serviceA.execute('cua_observe', { action: 'getCapabilities' }, contextA)
    expect(afterUnmountB.errorCode).toBeUndefined()
    expect(fake.state.disposeCalls).toBe(0)
    await Promise.all(mountA.disposers.map((release) => release()))
    expect(fake.state.disposeCalls).toBe(0)
    expect(presenterKit.appRequests).toHaveLength(1)
  })

  it('derives scopes with scopeFor and supports a delegated embedder sharing root grants', async () => {
    const presenterKit = createPresenter({ appAnswers: [{ decision: 'allow', remember: false }] })
    const fake = createFakeNative()
    const gateKit = createGate()
    const host = createComputerUseHost({
      native: fake.native,
      presenter: presenterKit.presenter,
      inputGate: gateKit.gate,
    })
    const root = await host.openSession({ sessionId: 'root-session', conversationId: 'root-chat' })
    await root.getApp('Demo')
    expect(presenterKit.appRequests).toHaveLength(1)
    const seen = []
    const pkg = createComputerUseToolPackage({
      host,
      scopeFor(context) {
        seen.push(context)
        return { conversationId: 'child-chat', rootConversationId: 'root-chat', delegated: true }
      },
    })
    const mount = makeScope()
    const service = await pkg.mount(mount.scope)
    const context = contextFor('child-session')
    const app = await parseObserve(service, { action: 'getApp', selector: 'Demo' }, context)
    expect(app.appHandle).toMatch(/^app_/)
    expect(seen).toEqual([context])
    expect(presenterKit.appRequests).toHaveLength(1)
    const windows = await parseObserve(service, { action: 'listWindows', appHandle: app.appHandle }, context)
    const typed = await service.execute(
      'cua_type_text',
      { appHandle: app.appHandle, windowId: windows[0].windowId, text: 'blocked' },
      context,
    )
    expect(typed.errorCode).toBe('SYSTEM_INPUT_DISABLED')
    await root.close()
  })
})

describe('window-local accessibility changes and focused control lookup', () => {
  async function treeFixture() {
    const env = await setup()
    const context = contextFor('record-one')
    const observe = (args) => parseObserve(env.service, args, context)
    const { appHandle } = await observe({ action: 'getApp', selector: 'Demo' })
    const [one] = await observe({ action: 'listWindows', appHandle })
    const args = { action: 'getAccessibilityTree', appHandle, windowId: one.windowId }
    return {
      ...env, context, args,
      read: (options) => observe({ ...args, ...options }),
      invoke: (options, optionsContext = context) => env.service.execute('cua_observe', { ...args, ...options }, optionsContext),
    }
  }
  const rows = (generation, changed = -1, length = 120) =>
    Array.from({ length }, (_, i) => ({
      id: 'ax.window.' + generation + '.' + i, role: 'button',
      name: 'Entry ' + i + (i === changed ? ' ready' : ''), ignored: 'not for a model',
    }))

  it('identifies a one-control change across new ids and withholds stale ids from removals', async () => {
    const f = await treeFixture()
    f.fake.state.snapshot = { nodes: rows(1) }
    const first = await f.read({ showDiff: true })
    expect(first).toMatchObject({ mode: 'full', total: 120, samples: 1 })
    f.fake.state.snapshot = { nodes: rows(2, 60, 119) }
    const update = await f.read({ showDiff: true })
    expect(update).toMatchObject({
      mode: 'diff', baseRevision: first.revision, removed: ['119'], previousIdsValid: false,
      changes: [{ path: '60', id: 'ax.window.2.60', role: 'button', name: 'Entry 60 ready' }],
    })
    expect(JSON.stringify(update).length).toBeLessThan(JSON.stringify(first).length / 10)
    expect(JSON.stringify(update)).not.toContain('not for a model')
    f.fake.state.snapshot = { nodes: rows(3, 60, 119) }
    const steady = await f.read({ showDiff: true })
    expect(steady).toMatchObject({ mode: 'diff', changes: [], removed: [], total: 119 })
    expect(JSON.stringify(steady)).not.toContain('ax.window.')
    expect((await f.read({ query: 'ＲＥＡＤＹ' })).matches).toEqual([
      { id: 'ax.window.3.60', role: 'button', name: 'Entry 60 ready', path: '60' },
    ])
    const limited = await f.read({ query: 'Button' })
    expect(limited).toMatchObject({ mode: 'matches', count: 119, more: 79 })
    expect(limited.matches).toHaveLength(40)
    expect(f.fake.calls('dispatch')).toHaveLength(0)
    expect(f.fake.calls('screenshot')).toHaveLength(0)
    expect(f.presenterKit.appRequests).toHaveLength(1)
    await f.host.dispose()
  })

  it('restarts from a full snapshot on gaps, failures, unreadable items, a new window or different depth', async () => {
    const f = await treeFixture()
    await f.read()
    expect((await f.read({ showDiff: true })).mode).toBe('diff')
    expect((await f.read({ showDiff: true, maxDepth: 1 })).mode).toBe('full')
    const next = { nodes: rows(1) }
    for (const flag of ['truncated', 'hasUnreadableElements']) {
      f.fake.state.snapshot = { ...next, [flag]: true }
      expect(await f.read({ showDiff: true })).toMatchObject({ mode: 'full', [flag]: true })
      f.fake.state.snapshot = next
      expect((await f.read({ showDiff: true })).mode).toBe('full')
    }
    f.fake.state.snapshot = { nodes: [null] }
    expect((await f.invoke({ showDiff: true })).errorCode).toBe('CUA_PROVIDER_ERROR')
    f.fake.state.snapshot = next
    expect((await f.read({ showDiff: true })).mode).toBe('full')
    f.fake.state.windows.push({ windowId: 'second', title: 'Other' })
    const other = await parseObserve(f.service, { action: 'listWindows', appHandle: f.args.appHandle }, f.context)
    expect((await f.read({ showDiff: true, windowId: other[1].windowId })).mode).toBe('full')
    expect((await f.read({ showDiff: true })).mode).toBe('full')
    await f.host.dispose()
  })

  it('sees a state-only change and never treats an unknown, mixed or unrelated control as unchecked', async () => {
    const f = await treeFixture()
    const frame = (generation, state) => {
      const nodes = rows(generation)
      nodes[9] = { ...nodes[9], role: 'checkbox', name: '背景執行', states: [state] }
      nodes[10] = { ...nodes[10], role: 'checkbox', name: '背景執行' }
      nodes[11] = { ...nodes[11], role: 'checkbox', name: '背景執行', states: ['mixed'] }
      nodes[12] = { ...nodes[12], role: 'checkbox', name: '另存', states: ['unchecked'] }
      nodes[13] = { ...nodes[13], role: 'treeitem', name: '專案', states: ['selected', 'expanded'] }
      return { nodes }
    }
    f.fake.state.snapshot = frame(1, 'unchecked')
    expect(await f.read({ query: '背景執行', state: 'unchecked' })).toMatchObject({ count: 1 })
    f.fake.state.snapshot = frame(2, 'checked')
    const change = await f.read({ showDiff: true })
    expect(change).toMatchObject({ mode: 'diff', removed: [] })
    expect(change.changes).toEqual([
      { path: '9', id: 'ax.window.2.9', name: '背景執行', role: 'checkbox', states: ['checked'] },
    ])
    expect(await f.read({ query: '背景執行', state: 'unchecked' })).toMatchObject({ count: 0 })
    expect(await f.read({ query: '背景執行', state: 'mixed' })).toMatchObject({ count: 1 })
    expect(await f.read({ query: '專案', state: 'expanded' })).toMatchObject({
      matches: [{ states: ['expanded', 'selected'] }],
    })
    for (const states of [['checked', 'unchecked'], ['unknown'], ['hidden text'], [false], ['selected','selected']]) {
      f.fake.state.snapshot = { nodes: [{ ...rows(4)[0], states }] }
      expect((await f.invoke({ query: 'Entry' })).errorCode).toBe('CUA_PROVIDER_ERROR')
    }
    expect(f.fake.calls('dispatch')).toHaveLength(0)
    await f.host.dispose()
  })

  it('waits locally for a label and stops on cancellation, disposal and superseding observations', async () => {
    const f = await treeFixture()
    let count = 0
    f.fake.state.hooks.readAccessibility = { impl() {
      count++
      return { nodes: [{ id: 'fresh-' + count, role: 'text', name: count > 1 ? '已儲存' : '編輯中' }] }
    } }
    expect(await f.read({ query: '儲存', waitForMs: 1000 })).toMatchObject({
      samples: 2, matches: [{ id: 'fresh-2', name: '已儲存' }],
    })
    expect(await f.read({ query: 'absent', waitForMs: 10 })).toMatchObject({ count: 0, timedOut: true })
    const wait = () => ({ query: 'never', waitForMs: 3000 })
    const abort = new AbortController()
    const pending = f.invoke(wait(), contextFor('record-one', abort.signal))
    await new Promise((resolve) => setTimeout(resolve, 20))
    abort.abort()
    expect(await pending).toMatchObject({ errorCode: 'CUA_CANCELLED' })
    const old = f.invoke(wait())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect((await f.read()).nodes).toHaveLength(1)
    expect(await old).toMatchObject({ errorCode: 'CUA_CANCELLED' })
    const final = f.invoke(wait())
    await new Promise((resolve) => setTimeout(resolve, 20))
    await f.mount.disposers[0]()
    expect(await final).toMatchObject({ errorCode: 'CUA_CANCELLED' })
    expect(f.fake.calls('dispatch')).toHaveLength(0)
    await f.host.dispose()
  })

  it('accepts the nullable query placeholder on other observation actions without dropping real options', async () => {
    const f = await treeFixture()
    const observe = (args) => f.service.execute('cua_observe', Object.freeze(args), f.context)
    const decoded = async (args) => {
      const result = await observe(args)
      expect(result.errorCode).toBeUndefined()
      return JSON.parse(result.content)
    }
    const apps = await decoded({ action: 'findApps', query: 'Demo' })
    const select = { action: 'getApp', query: null, selector: apps[0].id }
    const { appHandle } = await decoded(select)
    expect(select.query).toBeNull()
    const [win] = await decoded({ action: 'listWindows', query: null, appHandle })
    expect((await decoded({ action: 'getAccessibilityTree', query: null, appHandle, windowId: win.windowId })).nodes).toBeTruthy()
    await decoded({ action: 'getCapabilities', query: null })
    await decoded({ action: 'listApps', query: null })
    expect(await decoded({ action: 'findApps', query: null })).toEqual(apps)
    for (const invalid of [{ ...select, query: 'Demo' }, { ...select, other: null },
      { action: 'getApp', query: null }, { action: 'listWindows', query: null, appHandle: null }]) {
      expect((await observe(invalid)).errorCode).toBe('INVALID_ARGUMENT')
    }
    expect(f.fake.calls('dispatch')).toHaveLength(0)
    await f.host.dispose()
  })

  it('refuses invalid selectors and timing requests without touching the provider', async () => {
    const f = await treeFixture()
    for (const row of [{ query: '' }, { query: ' ' }, { query: 'a'.repeat(161) }, { query: 'a', showDiff: true },
      { state: 'selected' }, { query: 'x', state: 'on' }, { query: 'x', state: true },
      { waitForMs: 500 }, { query: 'go', waitForMs: 3001 }, { showDiff: true, waitForMs: -1 },
      { query: 'save', waitForMs: 1.2 }, { query: { role: 'button' } }]) {
      expect((await f.invoke(row)).errorCode).toBe('INVALID_ARGUMENT')
    }
    expect(f.fake.calls('readAccessibility')).toHaveLength(0)
    await f.host.dispose()
  })
})
