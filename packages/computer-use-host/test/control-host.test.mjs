import { describe, expect, it } from 'vitest'
import {
  COMPUTER_USE_CONTROL_TOOLS,
  ComputerUseHostError,
  HOST_ERROR_MESSAGES,
  createComputerUseHost,
  createControlledComputerUseToolPackage,
} from '../src/index.ts'
import {
  RAW_APP_HANDLE,
  RAW_WINDOW_ID,
  createFakeNative,
  createGate,
  createPresenter,
  prepareWindow,
} from './helpers.mjs'

function makeHost(overrides = {}) {
  const fake = overrides.fake ?? createFakeNative(overrides.nativeOptions)
  const presenterKit = overrides.presenterKit ?? createPresenter(overrides.presenterOptions)
  const gateKit = overrides.gateKit ?? createGate(overrides.gateResults)
  const options = {
    native: fake.native,
    presenter: overrides.presenter === undefined ? presenterKit.presenter : overrides.presenter,
    inputGate: overrides.inputGate === undefined ? gateKit.gate : overrides.inputGate,
    allowSystemInput: overrides.allowSystemInput === true,
  }
  if (options.inputGate === null) delete options.inputGate
  const host = createComputerUseHost(options)
  return { host, fake, presenterKit, gateKit }
}

async function controlledWindow(overrides = {}) {
  const context = makeHost({
    allowSystemInput: true,
    presenterOptions: { systemAnswers: ['granted'], ...(overrides.presenterOptions ?? {}) },
    ...overrides,
  })
  const prepared = await prepareWindow(context.host, { sessionId: 's', conversationId: 'c' })
  return { ...context, ...prepared }
}

describe('controlled host session API', () => {
  it('refuses every new mutation before prompt, gate or native work when allowSystemInput is not true', async () => {
    const { host, fake, presenterKit, gateKit } = makeHost({ allowSystemInput: false })
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    await session.getAccessibilityTree({ appHandle, windowId })
    const before = fake.state.calls.length
    const attempts = [
      () => session.mouseMove({ appHandle, windowId, target: { elementId: 'el-1' }, useSystemInput: true }),
      () => session.drag({ appHandle, windowId, from: { elementId: 'el-1' }, to: { elementId: 'el-2' }, useSystemInput: true }),
      () => session.invoke('el-1'),
      () => session.performAction('el-1', 'toggle'),
      () => session.setValue('el-1', 'value'),
      () => session.selectText('el-1', 'Hello', 'select'),
      () => session.activate(appHandle, windowId),
      () => session.show(appHandle),
    ]
    for (const attempt of attempts) {
      await expect(attempt()).rejects.toMatchObject({
        code: 'SYSTEM_INPUT_DISABLED',
        outcomeUnknown: false,
        message: HOST_ERROR_MESSAGES.SYSTEM_INPUT_DISABLED,
      })
    }
    expect(presenterKit.systemRequests).toHaveLength(0)
    expect(gateKit.requests).toHaveLength(0)
    expect(fake.state.calls.slice(before).map((call) => call.method)).not.toEqual(
      expect.arrayContaining(['dispatch', 'activate', 'show']),
    )
    await session.close()
  })

  it('routes each controlled action with forced system input, one session prompt and gated native arguments', async () => {
    const { host, fake, presenterKit, gateKit, session, appHandle, windowId } = await controlledWindow()
    await session.getAccessibilityTree({ appHandle, windowId })

    expect(
      await session.mouseMove({ appHandle, windowId, target: { elementId: 'el-1' }, useSystemInput: true }),
    ).toEqual({ dispatched: true })
    expect(
      await session.click({
        appHandle,
        windowId,
        target: { elementId: 'el-1' },
        button: 'right',
        count: 2,
        modifiers: ['ctrl', 'win'],
        holdMs: 25,
        useSystemInput: true,
      }),
    ).toEqual({ dispatched: true })
    expect(
      await session.drag({
        appHandle,
        windowId,
        from: { elementId: 'el-1' },
        to: { elementId: 'el-2' },
        button: 'left',
        modifiers: ['shift'],
        useSystemInput: true,
      }),
    ).toEqual({ dispatched: true })
    expect(await session.pressKey({ appHandle, windowId, key: 'a', modifiers: ['ctrl'], useSystemInput: true })).toEqual({
      dispatched: true,
    })
    expect(await session.typeText({ appHandle, windowId, text: 'hello' })).toEqual({ dispatched: true })
    expect(
      await session.scroll({ appHandle, windowId, target: { elementId: 'el-1' }, delta: { x: 0, y: -120 } }),
    ).toEqual({ dispatched: true })
    expect(await session.invoke('el-2')).toEqual({ dispatched: true })
    expect(await session.performAction('el-1', 'toggle', { expand: true, depth: [1, null] })).toEqual({
      dispatched: true,
    })
    expect(await session.setValue('el-1', 'hello world')).toEqual({ dispatched: true })
    expect(await session.selectText('el-1', 'hello', 'before')).toEqual({ dispatched: true })
    expect(await session.activate(appHandle, windowId)).toEqual({ dispatched: true })
    expect(await session.show(appHandle)).toEqual({ dispatched: true })

    expect(presenterKit.systemRequests).toHaveLength(1)
    expect(presenterKit.systemRequests[0]).toEqual({ scope: { conversationId: 'c' } })

    const dispatches = fake.calls('dispatch')
    expect(dispatches).toHaveLength(10)
    for (const call of dispatches) expect(call.args.slice(0, 2)).toEqual([RAW_APP_HANDLE, RAW_WINDOW_ID])
    expect(dispatches[0].args[2]).toEqual({
      method: 'mouseMove',
      target: { elementId: 'el-1' },
      useSystemInput: true,
    })
    expect(dispatches[1].args[2]).toEqual({
      method: 'click',
      target: { elementId: 'el-1' },
      button: 'right',
      count: 2,
      modifiers: ['ctrl', 'win'],
      holdMs: 25,
      useSystemInput: true,
    })
    expect(dispatches[2].args[2]).toEqual({
      method: 'drag',
      from: { elementId: 'el-1' },
      to: { elementId: 'el-2' },
      button: 'left',
      modifiers: ['shift'],
      useSystemInput: true,
    })
    expect(dispatches[3].args[2]).toEqual({
      method: 'pressKey',
      key: 'a',
      modifiers: ['ctrl'],
      useSystemInput: true,
    })
    expect(dispatches[4].args[2]).toEqual({ method: 'typeText', text: 'hello' })
    expect(dispatches[5].args[2]).toEqual({
      method: 'scroll',
      target: { elementId: 'el-1' },
      delta: { x: 0, y: -120 },
    })
    expect(dispatches[6].args[2]).toEqual({ method: 'invoke', elementId: 'el-2' })
    expect(dispatches[7].args[2]).toEqual({
      method: 'performAction',
      elementId: 'el-1',
      action: 'toggle',
      actionArguments: { expand: true, depth: [1, null] },
    })
    expect(dispatches[8].args[2]).toEqual({ method: 'setValue', elementId: 'el-1', value: 'hello world' })
    expect(dispatches[9].args[2]).toEqual({
      method: 'selectText',
      elementId: 'el-1',
      text: 'hello',
      mode: 'before',
    })
    expect(fake.calls('activate')).toEqual([{ method: 'activate', args: [RAW_APP_HANDLE, RAW_WINDOW_ID] }])
    expect(fake.calls('show')).toEqual([{ method: 'show', args: [RAW_APP_HANDLE, undefined] }])

    expect(gateKit.requests).toEqual([
      { method: 'mouseMove', useSystemInput: true },
      { method: 'click', useSystemInput: true },
      { method: 'drag', useSystemInput: true },
      { method: 'pressKey', useSystemInput: true },
      { method: 'typeText', useSystemInput: true },
      { method: 'scroll', useSystemInput: true },
      { method: 'invoke', useSystemInput: false },
      { method: 'performAction', useSystemInput: false },
      { method: 'setValue', useSystemInput: false },
      { method: 'selectText', useSystemInput: false },
      { method: 'activate', useSystemInput: false },
      { method: 'show', useSystemInput: false },
    ])
    await session.close()
  })

  it.each([
    ['dismissed', { systemAnswers: ['dismissed'] }],
    ['denied', { systemAnswers: ['denied'] }],
    ['thrown', { systemAnswers: [new Error('SYSTEM-ANSWER-SECRET')] }],
    ['invalid answer', { systemAnswers: [{ decision: 'granted' }] }],
    ['missing callback', { omitSystemCallback: true }],
  ])('fails closed for %s system approval and keeps it sticky for element and lifecycle actions', async (_label, options) => {
    const presenterKit = createPresenter({ systemAnswers: options.systemAnswers ?? [] })
    let presenter = presenterKit.presenter
    if (options.omitSystemCallback) {
      presenter = { requestApplicationAccess: presenter.requestApplicationAccess.bind(presenter) }
    }
    const { host, fake, gateKit } = makeHost({ allowSystemInput: true, presenter, presenterKit })
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    await session.getAccessibilityTree({ appHandle, windowId })
    for (const attempt of [
      () => session.invoke('el-1'),
      () => session.mouseMove({ appHandle, windowId, target: { elementId: 'el-1' }, useSystemInput: true }),
      () => session.activate(appHandle, windowId),
    ]) {
      const error = await attempt().then(
        () => null,
        (reason) => reason,
      )
      expect(error).toBeInstanceOf(ComputerUseHostError)
      expect(error.code).toBe('SYSTEM_INPUT_DENIED')
      expect(error.outcomeUnknown).toBe(false)
      expect(error.message).not.toContain('SYSTEM-ANSWER-SECRET')
    }
    expect(presenterKit.systemRequests).toHaveLength(options.omitSystemCallback ? 0 : 1)
    expect(gateKit.requests).toHaveLength(0)
    expect(fake.calls('dispatch')).toHaveLength(0)
    expect(fake.calls('activate')).toHaveLength(0)
    await session.close()
  })

  it('requires opt-in, provider capability and non-delegated scope for UIA and lifecycle mutations', async () => {
    const fake = createFakeNative({ capabilities: { methods: ['listApps', 'getApp', 'listWindows', 'readAccessibility'] } })
    const presenterKit = createPresenter({ systemAnswers: ['granted'] })
    const gateKit = createGate()
    const host = createComputerUseHost({
      native: fake.native,
      presenter: presenterKit.presenter,
      inputGate: gateKit.gate,
      allowSystemInput: true,
    })
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    await session.getAccessibilityTree({ appHandle, windowId })
    for (const attempt of [
      () => session.invoke('el-1'),
      () => session.performAction('el-1', 'toggle'),
      () => session.setValue('el-1', 'x'),
      () => session.selectText('el-1', 'x'),
      () => session.activate(appHandle),
      () => session.show(appHandle),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'UNSUPPORTED_METHOD', outcomeUnknown: false })
    }
    expect(presenterKit.systemRequests).toHaveLength(0)
    expect(gateKit.requests).toHaveLength(0)
    expect(fake.calls('dispatch')).toHaveLength(0)
    await session.close()

    const unsupported = createFakeNative({ capabilities: { systemInput: false } })
    const kit = createPresenter({ systemAnswers: ['granted'] })
    const hostNoSystem = createComputerUseHost({
      native: unsupported.native,
      presenter: kit.presenter,
      inputGate: createGate().gate,
      allowSystemInput: true,
    })
    const prepared = await prepareWindow(hostNoSystem, { sessionId: 's2', conversationId: 'c2' })
    await prepared.session.getAccessibilityTree({ appHandle: prepared.appHandle, windowId: prepared.windowId })
    for (const attempt of [
      () => prepared.session.invoke('el-1'),
      () => prepared.session.mouseMove({ appHandle: prepared.appHandle, windowId: prepared.windowId, target: { elementId: 'el-1' }, useSystemInput: true }),
      () => prepared.session.activate(prepared.appHandle),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'SYSTEM_INPUT_UNAVAILABLE', outcomeUnknown: false })
    }
    expect(kit.systemRequests).toHaveLength(0)
    expect(unsupported.calls('dispatch')).toHaveLength(0)
    await prepared.session.close()

    const delegatedFake = createFakeNative()
    const delegatedKit = createPresenter({
      appAnswers: [{ decision: 'allow', remember: false }],
      systemAnswers: ['granted'],
    })
    const delegatedHost = createComputerUseHost({
      native: delegatedFake.native,
      presenter: delegatedKit.presenter,
      inputGate: createGate().gate,
      allowSystemInput: true,
    })
    const root = await delegatedHost.openSession({ sessionId: 'root-s', conversationId: 'root' })
    await root.getApp('Demo')
    const child = await delegatedHost.openSession({
      sessionId: 'child-s',
      conversationId: 'child',
      rootConversationId: 'root',
      delegated: true,
    })
    const app = await child.getApp('Demo')
    const windows = await child.listWindows(app.appHandle)
    await child.getAccessibilityTree({ appHandle: app.appHandle, windowId: windows[0].windowId })
    for (const attempt of [
      () => child.invoke('el-1'),
      () => child.mouseMove({ appHandle: app.appHandle, windowId: windows[0].windowId, target: { elementId: 'el-1' }, useSystemInput: true }),
      () => child.activate(app.appHandle, windows[0].windowId),
      () => child.show(app.appHandle),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'SYSTEM_INPUT_DENIED', outcomeUnknown: false })
    }
    expect(delegatedKit.systemRequests).toHaveLength(0)
    expect(delegatedFake.calls('dispatch')).toHaveLength(0)
    await root.close()
    await child.close()
  })

  it('rejects unknown or stale elements before prompt and native dispatch, including nested and failed-snapshot cases', async () => {
    const { host, fake, presenterKit, gateKit, session, appHandle, windowId } = await controlledWindow()
    await expect(session.invoke('el-1')).rejects.toMatchObject({ code: 'STALE_SNAPSHOT', outcomeUnknown: false })
    expect(presenterKit.systemRequests).toHaveLength(0)
    expect(fake.calls('dispatch')).toHaveLength(0)

    await session.getAccessibilityTree({ appHandle, windowId })
    expect(await session.invoke('el-2')).toEqual({ dispatched: true })
    expect(presenterKit.systemRequests).toHaveLength(1)

    // A newer observation that no longer contains el-1 invalidates it.
    fake.state.snapshot = { nodes: [{ id: 'el-9', role: 'button', name: 'New' }] }
    await session.getAccessibilityTree({ appHandle, windowId })
    const before = fake.calls('dispatch').length
    await expect(session.setValue('el-1', 'old')).rejects.toMatchObject({ code: 'STALE_SNAPSHOT', outcomeUnknown: false })
    expect(fake.calls('dispatch')).toHaveLength(before)
    expect(await session.invoke('el-9')).toEqual({ dispatched: true })

    // A failed re-read clears the core snapshot even though host ownership remains.
    fake.state.hooks.readAccessibility = { impl: () => { throw new Error('read-secret') } }
    await expect(session.getAccessibilityTree({ appHandle, windowId })).rejects.toMatchObject({ code: 'CUA_PROVIDER_ERROR' })
    await expect(session.invoke('el-9')).rejects.toMatchObject({ code: 'STALE_SNAPSHOT', outcomeUnknown: false })
    expect(fake.calls('dispatch')).toHaveLength(before + 1)

    // Unknown handles/tokens and invalid shapes fail before any prompt or native mutation.
    for (const attempt of [
      () => session.invoke('missing-element'),
      () => session.invoke(''),
      () => session.performAction('el-9', ''),
      () => session.performAction('el-9', 'toggle', 'not-object'),
      () => session.setValue('el-9', 5),
      () => session.selectText('el-9', 'x', 'around'),
      () => session.activate('app_missing'),
      () => session.show(appHandle, 'win_missing'),
      () => session.mouseMove({ appHandle, windowId, target: { elementId: 'el-1', extra: true } }),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ outcomeUnknown: false })
    }
    await session.close()
  })

  it('fails closed on the gate for mutations with zero native dispatch', async () => {
    for (const [result, code] of [
      ['USER_ACTIVE', 'USER_ACTIVE'],
      ['INPUT_GAP_TIMEOUT', 'INPUT_GAP_TIMEOUT'],
      ['DESKTOP_QUEUE_TIMEOUT', 'DESKTOP_QUEUE_TIMEOUT'],
    ]) {
      const gateKit = createGate([result, result])
      const { host, fake, session, appHandle, windowId } = await controlledWindow({ gateKit })
      await session.getAccessibilityTree({ appHandle, windowId })
      await expect(session.invoke('el-1')).rejects.toMatchObject({ code, outcomeUnknown: false })
      await expect(session.activate(appHandle, windowId)).rejects.toMatchObject({ code, outcomeUnknown: false })
      expect(fake.calls('dispatch')).toHaveLength(0)
      expect(fake.calls('activate')).toHaveLength(0)
      await session.close()
    }
  })

  it('reports mutations after native entry as outcome unknown and strips raw provider text', async () => {
    const { host, fake, session, appHandle, windowId } = await controlledWindow()
    await session.getAccessibilityTree({ appHandle, windowId })
    fake.state.hooks.dispatch = {
      impl: () => {
        throw new Error('RAW-DISPATCH-SECRET')
      },
    }
    const failed = await session.invoke('el-1').then(
      () => null,
      (reason) => reason,
    )
    expect(failed).toBeInstanceOf(ComputerUseHostError)
    expect(failed.code).toBe('TOOL_EXECUTION_OUTCOME_UNKNOWN')
    expect(failed.outcomeUnknown).toBe(true)
    expect(failed.message).toBe(HOST_ERROR_MESSAGES.TOOL_EXECUTION_OUTCOME_UNKNOWN)
    expect(failed.message).not.toContain('RAW-DISPATCH-SECRET')
    expect(failed.cause).toBeUndefined()

    fake.state.hooks.dispatch = { impl: () => ({ dispatched: 'yes' }) }
    await expect(session.performAction('el-1', 'toggle')).rejects.toMatchObject({
      code: 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
      outcomeUnknown: true,
    })

    fake.native.activate = async () => {
      throw new Error('RAW-ACTIVATE-SECRET')
    }
    const activateError = await session.activate(appHandle, windowId).then(
      () => null,
      (reason) => reason,
    )
    expect(activateError).toMatchObject({ code: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true })
    expect(activateError.message).not.toContain('RAW-ACTIVATE-SECRET')

    fake.native.show = async () => ({ dispatched: 'maybe' })
    await expect(session.show(appHandle, windowId)).rejects.toMatchObject({
      code: 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
      outcomeUnknown: true,
    })
    await session.close()
  })

  it('asks again after revokeSystemInput and denies the next action without native work', async () => {
    const presenterKit = createPresenter({ systemAnswers: ['granted', 'denied'] })
    const { host, fake, session, appHandle, windowId } = await controlledWindow({ presenterKit })
    await session.getAccessibilityTree({ appHandle, windowId })
    expect(await session.mouseMove({ appHandle, windowId, target: { elementId: 'el-1' }, useSystemInput: true })).toEqual({
      dispatched: true,
    })
    expect(presenterKit.systemRequests).toHaveLength(1)
    host.revokeSystemInput()
    await expect(
      session.mouseMove({ appHandle, windowId, target: { elementId: 'el-1' }, useSystemInput: true }),
    ).rejects.toMatchObject({ code: 'SYSTEM_INPUT_DENIED', outcomeUnknown: false })
    expect(presenterKit.systemRequests).toHaveLength(2)
    expect(fake.calls('dispatch')).toHaveLength(1)
    await session.close()
  })

  it('keeps session and host-wide desktop serialization for the new mutation methods', async () => {
    const { host, fake, session, appHandle, windowId } = await controlledWindow()
    await session.getAccessibilityTree({ appHandle, windowId })
    let releaseFirst
    let firstEntered
    const entered = new Promise((resolve) => {
      firstEntered = resolve
    })
    fake.native.activate = async () => {
      firstEntered()
      await new Promise((resolve) => {
        releaseFirst = resolve
      })
      return { dispatched: true }
    }
    const first = session.activate(appHandle, windowId)
    await entered
    let secondDone = false
    const second = session.show(appHandle).then((result) => {
      secondDone = true
      return result
    })
    let thirdDone = false
    const third = session.invoke('el-1').then((result) => {
      thirdDone = true
      return result
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(secondDone).toBe(false)
    expect(thirdDone).toBe(false)
    expect(fake.calls('dispatch')).toHaveLength(0)
    releaseFirst()
    await Promise.all([first, second, third])
    expect(fake.calls('show')).toHaveLength(1)
    expect(fake.calls('dispatch')).toHaveLength(1)
    await session.close()
  })
})

describe('controlled host tool package', () => {
  it('exposes exactly cua_observe and cua_control and delegates only to the guarded session', async () => {
    const fake = createFakeNative()
    const presenterKit = createPresenter({ systemAnswers: ['granted'] })
    const gateKit = createGate()
    const host = createComputerUseHost({
      native: fake.native,
      presenter: presenterKit.presenter,
      inputGate: gateKit.gate,
      allowSystemInput: true,
    })
    expect(createControlledComputerUseToolPackage(null)).toBeUndefined()
    expect(createControlledComputerUseToolPackage({ host: {} })).toBeUndefined()
    expect(createComputerUseHost()).toBeDefined()
    expect(createControlledComputerUseToolPackage({ host: createComputerUseHost() })).toBeUndefined()
    const pkg = createControlledComputerUseToolPackage({ host })
    expect(pkg.id).toBe('computer-use-control')
    expect(pkg.tools).toBe(COMPUTER_USE_CONTROL_TOOLS)
    expect(pkg.tools.map((tool) => tool.definition.name)).toEqual(['cua_observe', 'cua_control'])
    expect(pkg.tools[0]).toMatchObject({ effect: 'read', requiresLiveAdmission: true })
    expect(pkg.tools[1]).toMatchObject({
      effect: 'execute',
      confirmEachCall: true,
      requiresLiveAdmission: true,
    })
    expect(fake.state.calls).toHaveLength(0)
    expect(presenterKit.systemRequests).toHaveLength(0)

    const disposers = []
    const service = await pkg.mount({
      signal: new AbortController().signal,
      onDispose: (release) => disposers.push(release),
    })
    const context = { sessionId: 'tool-session', signal: new AbortController().signal }
    const parse = (output) => JSON.parse(output.content)

    for (const name of ['cua_click', 'cua_type_text', 'cua_observe_more', '']) {
      const output = await service.execute(name, { action: 'click' }, context)
      expect(output.errorCode, name).toBe('CUA_UNKNOWN_TOOL')
    }
    const refusedRoute = await service.execute(
      'cua_control',
      { action: 'click', appHandle: 'app_x', windowId: 'win_x', target: { x: 1, y: 1 }, useSystemInput: false },
      context,
    )
    expect(refusedRoute.errorCode).toBe('INVALID_ARGUMENT')
    expect(fake.state.calls).toHaveLength(0)

    const app = parse(await service.execute('cua_observe', { action: 'getApp', selector: 'Demo' }, context))
    const windows = parse(await service.execute('cua_observe', { action: 'listWindows', appHandle: app.appHandle }, context))
    const windowId = windows[0].windowId
    await service.execute('cua_observe', { action: 'getAccessibilityTree', appHandle: app.appHandle, windowId }, context)
    const clicked = await service.execute(
      'cua_control',
      { action: 'click', appHandle: app.appHandle, windowId, target: { elementId: 'el-1' } },
      context,
    )
    expect(clicked.errorCode).toBeUndefined()
    expect(parse(clicked)).toEqual({ status: 'dispatched', action: 'click', result: { dispatched: true } })
    expect(fake.calls('dispatch')[0].args[2]).toMatchObject({ method: 'click', useSystemInput: true })
    expect(presenterKit.systemRequests).toHaveLength(1)

    fake.state.hooks.dispatch = {
      impl: () => {
        throw new Error('RAW-TOOL-SECRET')
      },
    }
    const unknown = await service.execute(
      'cua_control',
      { action: 'setValue', elementId: 'el-1', value: 'x' },
      context,
    )
    expect(unknown.errorCode).toBe('TOOL_EXECUTION_OUTCOME_UNKNOWN')
    expect(unknown.outcomeUnknown).toBe(true)
    expect(unknown.content).not.toContain('RAW-TOOL-SECRET')

    await Promise.all(disposers.map((release) => release()))
    const disposed = await service.execute('cua_observe', { action: 'listApps' }, context)
    expect(disposed.errorCode).toBe('CUA_PACKAGE_DISPOSED')
    await host.dispose()
  })
})
