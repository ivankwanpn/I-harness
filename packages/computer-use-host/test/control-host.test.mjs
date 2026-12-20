import { describe, expect, it } from 'vitest'
import { NativeError } from '@ih-neo/computer-use'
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
  deferred,
  prepareWindow,
  waitFor,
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
    for (const pointerArgs of [
      { action: 'click', appHandle: 'app_x', windowId: 'win_x', target: { elementId: 'el-1' } },
      { action: 'mouseMove', appHandle: 'app_x', windowId: 'win_x', target: { elementId: 'el-1' } },
      { action: 'scroll', appHandle: 'app_x', windowId: 'win_x', target: { elementId: 'el-1' }, delta: { x: 0, y: -120 } },
      { action: 'drag', appHandle: 'app_x', windowId: 'win_x', from: { elementId: 'el-1' }, to: { x: 2, y: 2 } },
      { action: 'drag', appHandle: 'app_x', windowId: 'win_x', from: { x: 1, y: 1 }, to: { elementId: 'el-1' } },
    ]) {
      const pointerOutput = await service.execute('cua_control', pointerArgs, context)
      expect(pointerOutput.errorCode, pointerArgs.action).toBe('INVALID_ARGUMENT')
      expect(pointerOutput.outcomeUnknown, pointerArgs.action).toBeUndefined()
    }
    expect(fake.state.calls).toHaveLength(0)

    const app = parse(await service.execute('cua_observe', { action: 'getApp', selector: 'Demo' }, context))
    const windows = parse(await service.execute('cua_observe', { action: 'listWindows', appHandle: app.appHandle }, context))
    const windowId = windows[0].windowId
    await service.execute('cua_observe', { action: 'getAccessibilityTree', appHandle: app.appHandle, windowId }, context)
    const clicked = await service.execute(
      'cua_control',
      { action: 'click', appHandle: app.appHandle, windowId, target: { x: 500, y: 500, relative: true } },
      context,
    )
    expect(clicked.errorCode).toBeUndefined()
    expect(parse(clicked)).toEqual({ status: 'dispatched', action: 'click', result: { dispatched: true } })
    expect(fake.calls('dispatch')[0].args[2]).toMatchObject({
      method: 'click',
      target: { x: 500, y: 250 },
      useSystemInput: true,
    })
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

describe('host dispose safety errors', () => {
  it('preserves only exact INPUT_RELEASE_FAILED as a fixed host-owned warning without raw cause', async () => {
    for (const makeError of [
      () => new NativeError('INPUT_RELEASE_FAILED', 'RAW-RELEASE-SECRET'),
      () => Object.assign(new Error('RAW-RELEASE-SECRET'), { code: 'INPUT_RELEASE_FAILED' }),
    ]) {
      const fake = createFakeNative()
      fake.state.hooks.dispose = {
        impl: () => {
          throw makeError()
        },
      }
      const host = createComputerUseHost({ native: fake.native })
      const first = host.dispose()
      const second = host.dispose()
      for (const promise of [first, second]) {
        const error = await promise.then(
          () => null,
          (reason) => reason,
        )
        expect(error).toBeInstanceOf(ComputerUseHostError)
        expect(error.code).toBe('INPUT_RELEASE_FAILED')
        expect(error.message).toBe(HOST_ERROR_MESSAGES.INPUT_RELEASE_FAILED)
        expect(error.message).toContain('keys or mouse buttons may remain pressed')
        expect(error.message).not.toContain('RAW-RELEASE-SECRET')
        expect(error.cause).toBeUndefined()
        expect(error.outcomeUnknown).toBe(false)
      }
      expect(fake.state.disposeCalls).toBe(1)
    }
  })

  it('keeps arbitrary, near-match and hostile dispose errors generic without leaking secrets', async () => {
    for (const thrown of [
      new Error('RAW-DISPOSE-SECRET'),
      'raw-string-secret',
      Object.assign(new Error('RAW-NEAR-MATCH'), { code: 'input_release_failed' }),
      Object.assign(new Error('RAW-NEAR-MATCH'), { code: 'INPUT_RELEASE_FAILED_EXTRA' }),
      {
        get code() {
          throw new Error('RAW-GETTER-SECRET')
        },
      },
    ]) {
      const fake = createFakeNative()
      fake.state.hooks.dispose = {
        impl: () => {
          throw thrown
        },
      }
      const host = createComputerUseHost({ native: fake.native })
      const error = await host.dispose().then(
        () => null,
        (reason) => reason,
      )
      expect(error).toBeInstanceOf(ComputerUseHostError)
      expect(error.code).toBe('CUA_DISPOSE_FAILED')
      expect(error.message).toBe(HOST_ERROR_MESSAGES.CUA_DISPOSE_FAILED)
      expect(error.message).not.toContain('SECRET')
      expect(error.cause).toBeUndefined()
      expect(error.outcomeUnknown).toBe(false)
      expect(fake.state.disposeCalls).toBe(1)
    }
  })
})

describe('hard stop while an action awaits system approval or the quiet gate', () => {
  async function pendingApproval(mode) {
    const answer = deferred()
    let requested
    const requestedPromise = new Promise((resolve) => {
      requested = resolve
    })
    const fake = createFakeNative()
    const gateKit = createGate()
    const host = createComputerUseHost({
      native: fake.native,
      presenter: {
        requestApplicationAccess: async () => ({ decision: 'allow', remember: false }),
        requestSystemInput: () => {
          requested()
          return answer.promise
        },
      },
      inputGate: gateKit.gate,
      allowSystemInput: true,
    })
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    await session.getAccessibilityTree({ appHandle, windowId })
    const action = session.invoke('el-1')
    await requestedPromise
    let stopping
    let expected
    if (mode === 'close') {
      stopping = session.close()
      expected = 'CUA_SESSION_CLOSED'
    } else if (mode === 'dispose') {
      stopping = host.dispose()
      expected = 'CUA_HOST_DISPOSED'
    } else {
      host.revokeSystemInput()
      stopping = Promise.resolve()
      expected = 'SYSTEM_INPUT_DENIED'
    }
    answer.resolve('granted')
    const error = await action.then(
      () => null,
      (reason) => reason,
    )
    expect(error).toBeInstanceOf(ComputerUseHostError)
    expect(error.code, mode).toBe(expected)
    expect(error.outcomeUnknown, mode).toBe(false)
    await expect(stopping, mode).resolves.toBeUndefined()
    expect(gateKit.requests, mode).toHaveLength(0)
    expect(fake.calls('dispatch'), mode).toHaveLength(0)
    if (mode === 'dispose') expect(fake.state.disposeCalls).toBe(1)
    else await host.dispose()
  }

  it.each(['close', 'dispose', 'revoke'])('stops a pending system approval on %s before gate or native dispatch', async (mode) => {
    await pendingApproval(mode)
  })

  async function pendingGate(mode, actionKind) {
    const gateResult = deferred()
    let entered
    const enteredPromise = new Promise((resolve) => {
      entered = resolve
    })
    const inputGate = {
      beforeInput: () => {
        entered()
        return gateResult.promise
      },
    }
    const fake = createFakeNative()
    const host = createComputerUseHost({
      native: fake.native,
      presenter: {
        requestApplicationAccess: async () => ({ decision: 'allow', remember: false }),
        requestSystemInput: async () => 'granted',
      },
      inputGate,
      allowSystemInput: true,
    })
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    await session.getAccessibilityTree({ appHandle, windowId })
    let action
    if (actionKind === 'click') {
      action = session.click({ appHandle, windowId, target: { elementId: 'el-1' }, useSystemInput: true })
    } else if (actionKind === 'invoke') {
      action = session.invoke('el-1')
    } else {
      action = session.show(appHandle, windowId)
    }
    await enteredPromise
    let stopping
    let expected
    if (mode === 'close') {
      stopping = session.close()
      expected = 'CUA_SESSION_CLOSED'
    } else if (mode === 'dispose') {
      stopping = host.dispose()
      expected = 'CUA_HOST_DISPOSED'
    } else {
      host.revokeSystemInput()
      stopping = Promise.resolve()
      expected = 'SYSTEM_INPUT_DENIED'
    }
    gateResult.resolve('proceed')
    const error = await action.then(
      () => null,
      (reason) => reason,
    )
    expect(error).toBeInstanceOf(ComputerUseHostError)
    expect(error.code, mode + ':' + actionKind).toBe(expected)
    expect(error.outcomeUnknown, mode + ':' + actionKind).toBe(false)
    await expect(stopping, mode + ':' + actionKind).resolves.toBeUndefined()
    expect(fake.calls('dispatch'), mode + ':' + actionKind).toHaveLength(0)
    expect(fake.calls('show'), mode + ':' + actionKind).toHaveLength(0)
    if (mode === 'dispose') expect(fake.state.disposeCalls).toBe(1)
    else await host.dispose()
  }

  it('stops click, invoke and lifecycle actions that were waiting in the gate on close, dispose or revoke', async () => {
    for (const mode of ['close', 'dispose', 'revoke']) {
      for (const actionKind of ['click', 'invoke', 'show']) {
        await pendingGate(mode, actionKind)
      }
    }
  })
})

it('can check an authorized window after one action without repeating input on a failed read', async () => {
  const fake = createFakeNative()
  const presenter = createPresenter({ systemAnswers: ['granted'] })
  const gate = createGate()
  const host = createComputerUseHost({
    native: fake.native, presenter: presenter.presenter, inputGate: gate.gate, allowSystemInput: true,
  })
  const disposers = []
  const service = await createControlledComputerUseToolPackage({ host }).mount({
    signal: new AbortController().signal, onDispose: (release) => disposers.push(release),
  })
  const context = { sessionId: 'check-one', signal: new AbortController().signal }
  const see = async (args) => JSON.parse((await service.execute('cua_observe', args, context)).content)
  const { appHandle } = await see({ action: 'getApp', selector: 'Demo' })
  const [{ windowId }] = await see({ action: 'listWindows', appHandle })
  await see({ action: 'getAccessibilityTree', appHandle, windowId })
  const click = { action: 'click', appHandle, windowId, target: { x: 500, y: 500, relative: true } }
  const send = (extra) => service.execute('cua_control', { ...click, ...extra }, context)
  for (const observeAfter of [{}, { query: 'x', state: 'unknown' }, { query: 'x', waitForMs: 3001 }, { query: 'x', action: 'click' },
    { query: 'x', windowId: 'other' }, { query: 'x', appHandle: 'other' }, { query: ' ' }]) {
    expect((await send({ observeAfter })).errorCode).toBe('INVALID_ARGUMENT')
  }
  const invalid = await service.execute('cua_control',
    { action: 'invoke', elementId: 'el-1', observeAfter: { query: 'save' } }, context)
  expect(invalid.errorCode).toBe('INVALID_ARGUMENT')
  expect(fake.calls('dispatch')).toHaveLength(0)
  const first = await send({ observeAfter: { query: 'save', waitForMs: 250 } })
  expect(JSON.parse(first.content)).toMatchObject({
    status: 'dispatched', action: 'click', result: { dispatched: true },
    observation: { mode: 'matches', count: 1, matches: [{ name: 'Save' }] },
  })
  expect(fake.calls('dispatch')).toHaveLength(1)
  expect(fake.calls('screenshot')).toHaveLength(0)
  fake.state.hooks.readAccessibility = { impl() { throw Error('sensitive provider diagnostics') } }
  const failed = await send({ observeAfter: { query: 'Done' } })
  expect(failed.errorCode).toBeUndefined()
  expect(JSON.parse(failed.content)).toMatchObject({
    status: 'dispatched', action: 'click', result: { dispatched: true },
    observation: { mode: 'unavailable', errorCode: 'CUA_PROVIDER_ERROR' },
  })
  expect(failed.content).not.toContain('sensitive provider')
  expect(fake.calls('dispatch')).toHaveLength(2)
  expect(gate.requests).toHaveLength(2)
  let samples = 0
  fake.state.hooks.readAccessibility = { impl() {
    samples++
    return { nodes: [{ name: 'Background', role: 'checkbox', id: 'visible-' + samples,
      states: [samples === 1 ? 'unchecked' : 'checked'] }] }
  } }
  const confirmed = await send({ observeAfter: { query: 'Background', state: 'checked', waitForMs: 1500 } })
  expect(JSON.parse(confirmed.content)).toMatchObject({
    status: 'dispatched', observation: { samples: 2, count: 1, matches: [{ states: ['checked'] }] },
  })
  expect(samples).toBe(2)
  expect(fake.calls('dispatch')).toHaveLength(3)
  expect(gate.requests).toHaveLength(3)
  expect(presenter.systemRequests).toHaveLength(1)
  await Promise.all(disposers.map((close) => close()))
  await host.dispose()
})
