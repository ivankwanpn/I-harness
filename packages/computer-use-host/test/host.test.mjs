import { describe, expect, it } from 'vitest'
import { ConsentStore } from '@ih-neo/computer-use'
import {
  ComputerUseHostError,
  HOST_ERROR_MESSAGES,
  MAX_SESSION_TOKENS,
  createComputerUseHost,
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

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeHost(overrides = {}) {
  const fake = overrides.fake ?? createFakeNative(overrides.nativeOptions)
  const presenterKit = overrides.presenterKit ?? createPresenter(overrides.presenterOptions)
  const gateKit = overrides.gateKit ?? createGate(overrides.gateResults)
  const options = {
    native: fake.native,
    presenter: overrides.presenter === undefined ? presenterKit.presenter : overrides.presenter,
    inputGate: overrides.inputGate === undefined ? gateKit.gate : overrides.inputGate,
    ...(overrides.allowSystemInput === undefined ? {} : { allowSystemInput: overrides.allowSystemInput }),
    ...(overrides.consentStore === undefined ? {} : { consentStore: overrides.consentStore }),
    ...(overrides.maxClickHoldMs === undefined ? {} : { maxClickHoldMs: overrides.maxClickHoldMs }),
  }
  for (const key of Object.keys(options)) if (options[key] === undefined) delete options[key]
  if (options.inputGate === null) delete options.inputGate
  const host = createComputerUseHost(options)
  return { host, fake, presenterKit, gateKit }
}

describe('availability, capabilities and locking', () => {
  it('is unavailable without a native port and makes zero native calls at creation/status', async () => {
    const host = createComputerUseHost()
    expect(host.providerAvailable).toBe(false)
    expect(host.presenterAvailable).toBe(false)
    expect(host.consentStore).toBeInstanceOf(ConsentStore)
    expect(await host.getCapabilities()).toEqual({ available: false, reason: 'PROVIDER_UNAVAILABLE' })
    await expect(host.openSession({ sessionId: 's1', conversationId: 'c1' })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      outcomeUnknown: false,
    })
    await expect(host.closeSession('missing')).resolves.toBeUndefined()
    await expect(host.dispose()).resolves.toBeUndefined()

    const fake = createFakeNative()
    const presenterKit = createPresenter()
    const gateKit = createGate()
    const attached = createComputerUseHost({
      native: fake.native,
      presenter: presenterKit.presenter,
      inputGate: gateKit.gate,
    })
    expect(attached.providerAvailable).toBe(true)
    expect(attached.presenterAvailable).toBe(true)
    expect(fake.state.calls).toHaveLength(0)
    expect(presenterKit.appRequests).toHaveLength(0)
    expect(presenterKit.systemRequests).toHaveLength(0)
    expect(gateKit.requests).toHaveLength(0)

    const report = await attached.getCapabilities()
    expect(report).toMatchObject({
      available: true,
      platform: 'fixture',
      sessionLocked: false,
      coordinateSpace: 'screenshot-pixels',
    })
    expect(fake.state.calls.map((call) => call.method)).toEqual(['getCapabilities'])

    const nativeOnly = createComputerUseHost({ native: fake.native })
    expect(nativeOnly.providerAvailable).toBe(true)
    expect(nativeOnly.presenterAvailable).toBe(false)
  })

  it('treats any sessionLocked value other than explicit false as locked and refuses open', async () => {
    for (const locked of [null, undefined, true, 0, 'false']) {
      const fake = createFakeNative()
      if (locked === undefined) delete fake.state.capabilities.sessionLocked
      else fake.state.capabilities.sessionLocked = locked
      const { host } = makeHost({ fake })
      const report = await host.getCapabilities()
      expect(report.available).toBe(true)
      expect(report.sessionLocked, String(locked)).toBe(true)
      await expect(host.openSession({ sessionId: 's', conversationId: 'c' })).rejects.toMatchObject({
        code: 'SESSION_LOCKED',
        outcomeUnknown: false,
        message: HOST_ERROR_MESSAGES.SESSION_LOCKED,
      })
      expect(fake.calls('selectApp')).toHaveLength(0)
      expect(fake.calls('listApps')).toHaveLength(0)
    }
  })

  it('rechecks the live lock state before each session method while capability reporting stays available', async () => {
    const { host, fake, gateKit } = makeHost()
    const { session } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    fake.state.capabilities.sessionLocked = true
    const before = fake.state.calls.length
    await expect(session.listApps()).rejects.toMatchObject({
      code: 'SESSION_LOCKED',
      outcomeUnknown: false,
      message: HOST_ERROR_MESSAGES.SESSION_LOCKED,
    })
    expect(fake.state.calls.slice(before).map((call) => call.method)).toEqual(['getCapabilities'])
    expect(fake.calls('listApps')).toHaveLength(0)

    const report = await session.getCapabilities()
    expect(report.available).toBe(true)
    expect(report.sessionLocked).toBe(true)

    fake.state.capabilities.sessionLocked = false
    expect(await session.listApps()).toHaveLength(1)
    expect(gateKit.requests).toHaveLength(0)
    await session.close()
  })

  it('sanitizes native capability exceptions without leaking secrets', async () => {
    const fake = createFakeNative()
    fake.state.hooks.getCapabilities = {
      impl: () => {
        throw new Error('CAPABILITY-SECRET-TOKEN')
      },
    }
    const host = createComputerUseHost({ native: fake.native })
    for (const operation of [() => host.getCapabilities(), () => host.openSession({ sessionId: 's', conversationId: 'c' })]) {
      const error = await operation().then(
        () => null,
        (reason) => reason,
      )
      expect(error).toBeInstanceOf(ComputerUseHostError)
      expect(error.code).toBe('CUA_PROVIDER_ERROR')
      expect(error.outcomeUnknown).toBe(false)
      expect(error.message).not.toContain('CAPABILITY-SECRET-TOKEN')
      expect(error.cause).toBeUndefined()
    }
  })
})

describe('system input policy', () => {
  it('blocks all system input by default before any prompt, gate or dispatch', async () => {
    const { host, fake, presenterKit, gateKit } = makeHost({ allowSystemInput: false })
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    const dispatchBefore = fake.calls('dispatch').length
    for (const attempt of [
      () => session.typeText({ appHandle, windowId, text: 'hello' }),
      () => session.scroll({ appHandle, windowId, target: { elementId: 'el-1' }, delta: { x: 0, y: -3 } }),
      () => session.click({ appHandle, windowId, target: { elementId: 'el-1' }, useSystemInput: true }),
      () => session.pressKey({ appHandle, windowId, key: 'a', useSystemInput: true }),
    ]) {
      await expect(attempt()).rejects.toMatchObject({
        code: 'SYSTEM_INPUT_DISABLED',
        outcomeUnknown: false,
        message: HOST_ERROR_MESSAGES.SYSTEM_INPUT_DISABLED,
      })
    }
    expect(presenterKit.systemRequests).toHaveLength(0)
    expect(gateKit.requests).toHaveLength(0)
    expect(fake.calls('dispatch')).toHaveLength(dispatchBefore)

    // Background clicks and keys remain usable: only the system-input route is withdrawn.
    await session.getAccessibilityTree({ appHandle, windowId })
    const clicked = await session.click({ appHandle, windowId, target: { elementId: 'el-1' } })
    expect(clicked).toEqual({ dispatched: true })
    const pressed = await session.pressKey({ appHandle, windowId, key: 'a', modifiers: ['ctrl'] })
    expect(pressed).toEqual({ dispatched: true })
    expect(presenterKit.systemRequests).toHaveLength(0)
    expect(gateKit.requests).toEqual([
      { method: 'click', useSystemInput: false },
      { method: 'pressKey', useSystemInput: false },
    ])
  })

  it('prompts once for explicit system input only when opted in and passes the classification to the gate', async () => {
    const { host, fake, presenterKit, gateKit } = makeHost({
      allowSystemInput: true,
      presenterOptions: { systemAnswers: ['granted'] },
    })
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    await session.getAccessibilityTree({ appHandle, windowId })
    const first = await session.click({ appHandle, windowId, target: { elementId: 'el-1' }, useSystemInput: true })
    expect(first).toEqual({ dispatched: true })
    expect(presenterKit.systemRequests).toHaveLength(1)
    expect(presenterKit.systemRequests[0]).toEqual({ scope: { conversationId: 'c' } })
    expect(gateKit.requests).toEqual([{ method: 'click', useSystemInput: true }])
    expect(fake.calls('dispatch')[0].args[2]).toMatchObject({
      method: 'click',
      target: { elementId: 'el-1' },
      useSystemInput: true,
    })

    await session.click({ appHandle, windowId, target: { elementId: 'el-1' }, useSystemInput: true })
    expect(presenterKit.systemRequests).toHaveLength(1)
    await session.click({ appHandle, windowId, target: { elementId: 'el-1' } })
    expect(presenterKit.systemRequests).toHaveLength(1)
    expect(gateKit.requests.map((request) => request.useSystemInput)).toEqual([true, true, false])
    expect(fake.calls('dispatch')[2].args[2]).toMatchObject({ useSystemInput: false })
  })

  it('classifies typeText and scroll as approved system input, gated and prompted once', async () => {
    const { host, fake, presenterKit, gateKit } = makeHost({
      allowSystemInput: true,
      presenterOptions: { systemAnswers: ['granted'] },
    })
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    await session.getAccessibilityTree({ appHandle, windowId })
    expect(await session.typeText({ appHandle, windowId, text: 'hello' })).toEqual({ dispatched: true })
    expect(presenterKit.systemRequests).toHaveLength(1)
    expect(await session.scroll({ appHandle, windowId, target: { elementId: 'el-1' }, delta: { x: 0, y: -120 } })).toEqual({
      dispatched: true,
    })
    expect(presenterKit.systemRequests).toHaveLength(1)
    expect(gateKit.requests).toEqual([
      { method: 'typeText', useSystemInput: true },
      { method: 'scroll', useSystemInput: true },
    ])
    const dispatches = fake.calls('dispatch')
    expect(dispatches).toHaveLength(2)
    expect(dispatches[0].args).toEqual([RAW_APP_HANDLE, RAW_WINDOW_ID, { method: 'typeText', text: 'hello' }])
    expect(dispatches[1].args[2]).toEqual({
      method: 'scroll',
      target: { elementId: 'el-1' },
      delta: { x: 0, y: -120 },
    })
  })

  it.each([
    ['dismissed', { systemAnswers: ['dismissed'] }],
    ['denied', { systemAnswers: ['denied'] }],
    ['thrown', { systemAnswers: [new Error('SYSTEM-ANSWER-SECRET')] }],
    ['invalid answer', { systemAnswers: [{ decision: 'granted' }] }],
    ['missing callback', { omitSystemCallback: true }],
  ])('fails closed for %s system-input approval and remembers the denial for the session', async (_label, options) => {
    const presenterKit = createPresenter({ systemAnswers: options.systemAnswers ?? [] })
    let presenter = presenterKit.presenter
    if (options.omitSystemCallback) {
      presenter = { requestApplicationAccess: presenter.requestApplicationAccess.bind(presenter) }
    }
    const { host, fake, gateKit } = makeHost({
      allowSystemInput: true,
      presenter,
      presenterKit,
    })
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    await session.getAccessibilityTree({ appHandle, windowId })
    const error = await session.typeText({ appHandle, windowId, text: 'x' }).then(
      () => null,
      (reason) => reason,
    )
    expect(error).toBeInstanceOf(ComputerUseHostError)
    expect(error.code).toBe('SYSTEM_INPUT_DENIED')
    expect(error.outcomeUnknown).toBe(false)
    expect(error.message).not.toContain('SYSTEM-ANSWER-SECRET')
    await expect(
      session.scroll({ appHandle, windowId, target: { elementId: 'el-1' }, delta: { x: 0, y: 1 } }),
    ).rejects.toMatchObject({ code: 'SYSTEM_INPUT_DENIED', outcomeUnknown: false })
    expect(presenterKit.systemRequests).toHaveLength(options.omitSystemCallback ? 0 : 1)
    expect(gateKit.requests).toHaveLength(0)
    expect(fake.calls('dispatch')).toHaveLength(0)
  })

  it('denies delegated subagents system input without prompting', async () => {
    const { host, fake, presenterKit } = makeHost({
      allowSystemInput: true,
      presenterOptions: {
        appAnswers: [{ decision: 'allow', remember: false }],
        systemAnswers: ['granted'],
      },
    })
    const root = await host.openSession({ sessionId: 'root-s', conversationId: 'root' })
    await root.getApp('Demo')
    const session = await host.openSession({ sessionId: 'child-s', conversationId: 'child', rootConversationId: 'root', delegated: true })
    const app = await session.getApp('Demo')
    const windows = await session.listWindows(app.appHandle)
    await session.getAccessibilityTree({ appHandle: app.appHandle, windowId: windows[0].windowId })
    for (const attempt of [
      () => session.typeText({ appHandle: app.appHandle, windowId: windows[0].windowId, text: 'x' }),
      () => session.pressKey({ appHandle: app.appHandle, windowId: windows[0].windowId, key: 'a', useSystemInput: true }),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'SYSTEM_INPUT_DENIED', outcomeUnknown: false })
    }
    expect(presenterKit.systemRequests).toHaveLength(0)
    expect(fake.calls('dispatch')).toHaveLength(0)
  })
})

describe('input gate fail-closed', () => {
  it.each([
    ['missing gate', null, 'INPUT_GAP_TIMEOUT'],
    ['throwing gate', createGate([new Error('GATE-SECRET')]).gate, 'INPUT_GAP_TIMEOUT'],
    ['unknown result', createGate(['not-a-result']).gate, 'INPUT_GAP_TIMEOUT'],
    ['USER_ACTIVE', createGate(['USER_ACTIVE']).gate, 'USER_ACTIVE'],
    ['DESKTOP_QUEUE_TIMEOUT', createGate(['DESKTOP_QUEUE_TIMEOUT']).gate, 'DESKTOP_QUEUE_TIMEOUT'],
  ])('refuses dispatch for %s', async (_label, inputGate, expectedCode) => {
    const { host, fake } = makeHost({ inputGate })
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    await session.getAccessibilityTree({ appHandle, windowId })
    const error = await session.click({ appHandle, windowId, target: { elementId: 'el-1' } }).then(
      () => null,
      (reason) => reason,
    )
    expect(error).toBeInstanceOf(ComputerUseHostError)
    expect(error.code).toBe(expectedCode)
    expect(error.outcomeUnknown).toBe(false)
    expect(error.message).toBe(HOST_ERROR_MESSAGES[expectedCode])
    expect(error.message).not.toContain('GATE-SECRET')
    expect(fake.calls('dispatch')).toHaveLength(0)
  })

  it('passes only the exact proceed result and applies the gate to approved typeText and scroll', async () => {
    const gateKit = createGate(['proceed', 'proceed', 'proceed'])
    const { host, fake } = makeHost({
      allowSystemInput: true,
      presenterOptions: { systemAnswers: ['granted'] },
      gateKit,
    })
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    await session.getAccessibilityTree({ appHandle, windowId })
    expect(await session.typeText({ appHandle, windowId, text: 'x' })).toEqual({ dispatched: true })
    expect(
      await session.scroll({ appHandle, windowId, target: { elementId: 'el-1' }, delta: { x: 1, y: 2 } }),
    ).toEqual({ dispatched: true })
    expect(await session.click({ appHandle, windowId, target: { elementId: 'el-1' } })).toEqual({ dispatched: true })
    expect(gateKit.requests).toEqual([
      { method: 'typeText', useSystemInput: true },
      { method: 'scroll', useSystemInput: true },
      { method: 'click', useSystemInput: false },
    ])
    expect(fake.calls('dispatch')).toHaveLength(3)
  })
})

describe('application consent fail-closed and store lifecycle', () => {
  it('reports application approval unavailable when the store says ask but no app presenter exists', async () => {
    const fake = createFakeNative()
    const host = createComputerUseHost({
      native: fake.native,
      presenter: { requestSystemInput: async () => 'denied' },
    })
    expect(host.presenterAvailable).toBe(false)
    const session = await host.openSession({ sessionId: 's', conversationId: 'c' })
    await expect(session.getApp('Demo')).rejects.toMatchObject({
      code: 'APP_APPROVAL_UNAVAILABLE',
      outcomeUnknown: false,
      message: HOST_ERROR_MESSAGES.APP_APPROVAL_UNAVAILABLE,
    })
    expect(fake.calls('resolveApp')).toHaveLength(1)
    expect(fake.calls('selectApp')).toHaveLength(0)
  })

  it.each([
    ['thrown', () => {
      throw new Error('PRESENTER-SECRET-TOKEN')
    }],
    ['null', () => null],
    ['string', () => 'allow'],
    ['missing remember', () => ({ decision: 'allow' })],
    ['non-boolean remember', () => ({ decision: 'allow', remember: 'yes' })],
    ['extra key', () => ({ decision: 'allow', remember: true, extra: true })],
    ['unknown decision', () => ({ decision: 'maybe', remember: false })],
    ['dismissed with extra key', () => ({ decision: 'dismissed', remember: false })],
  ])('treats a %s presenter answer as deny without recording or selecting the app', async (_label, answer) => {
    const presenterKit = createPresenter({
      onAppRequest: () => answer(),
    })
    const { host, fake } = makeHost({ presenterKit, presenter: presenterKit.presenter })
    const session = await host.openSession({ sessionId: 's', conversationId: 'c' })
    const error = await session.getApp('Demo').then(
      () => null,
      (reason) => reason,
    )
    expect(error).toBeInstanceOf(ComputerUseHostError)
    expect(error.code).toBe('APP_ACCESS_DENIED')
    expect(error.outcomeUnknown).toBe(false)
    expect(error.message).toBe(HOST_ERROR_MESSAGES.APP_ACCESS_DENIED)
    expect(error.message).not.toContain('PRESENTER-SECRET-TOKEN')
    expect(fake.calls('selectApp')).toHaveLength(0)
    expect(host.consentStore.snapshot()).toEqual({ saved: [], sessions: [] })
  })

  it('handles a valid dismissed answer as a dismissal and remembers nothing', async () => {
    const { host, fake } = makeHost({ presenterOptions: { appAnswers: [{ decision: 'dismissed' }] } })
    const session = await host.openSession({ sessionId: 's', conversationId: 'c' })
    await expect(session.getApp('Demo')).rejects.toMatchObject({
      code: 'APP_APPROVAL_DISMISSED',
      outcomeUnknown: false,
    })
    expect(fake.calls('selectApp')).toHaveLength(0)
    expect(host.consentStore.snapshot()).toEqual({ saved: [], sessions: [] })
  })

  it('passes defensive copies of selector and scope to the presenter', async () => {
    const received = []
    const seen = []
    const presenterKit = createPresenter({
      onAppRequest: (input) => {
        received.push(input)
        seen.push({
          selector: {
            id: input.selector.id,
            name: input.selector.name,
            attributes: {
              aumid: [...input.selector.attributes.aumid],
              executable: [...input.selector.attributes.executable],
            },
          },
          scope: { ...input.scope },
        })
        input.selector.name = 'MUTATED'
        input.selector.attributes.aumid.push('MUTATED-AUMID')
        input.scope.conversationId = 'mutated-conversation'
        input.scope.delegated = true
        return { decision: 'allow', remember: false }
      },
    })
    const { host, fake } = makeHost({ presenterKit })
    const session = await host.openSession({ sessionId: 's', conversationId: 'c' })
    const app = await session.getApp('Demo')
    expect(app.name).toBe('Demo')
    expect(received).toHaveLength(1)
    expect(received[0]).not.toBe(fake.state.selector)
    expect(seen).toEqual([
      {
        selector: {
          id: 'app-demo',
          name: 'Demo',
          attributes: {
            aumid: ['DEMO.AUMID'],
            executable: ['C:\\fixture\\demo.exe'],
          },
        },
        scope: { conversationId: 'c' },
      },
    ])
    const snapshot = host.consentStore.snapshot()
    expect(snapshot.sessions).toHaveLength(1)
    expect(snapshot.sessions[0]).toMatchObject({
      conversationId: 'c',
      id: 'app-demo',
      name: 'Demo',
      decision: 'allow',
    })
    expect(snapshot.sessions[0].attributes.aumid).toEqual(['DEMO.AUMID'])
    expect(snapshot.saved).toEqual([])
    expect(fake.state.selector.name).toBe('Demo')
    expect(fake.state.selector.attributes.aumid).toEqual(['DEMO.AUMID'])
  })

  it('persists remembered decisions through injected store onChange and reuses them without a presenter', async () => {
    const persisted = []
    const store = new ConsentStore({
      saved: [],
      onChange: (saved) => persisted.push(saved),
    })
    const { host, fake } = makeHost({
      consentStore: store,
      presenterOptions: { appAnswers: [{ decision: 'allow', remember: true }] },
    })
    const session = await host.openSession({ sessionId: 's', conversationId: 'c' })
    await session.getApp('Demo')
    expect(persisted).toHaveLength(1)
    expect(persisted[0][0]).toMatchObject({ id: 'app-demo', name: 'Demo', decision: 'allow' })
    expect(host.consentStore).toBe(store)
    await session.close()
    expect(host.consentStore.saved()).toHaveLength(1)

    const fake2 = createFakeNative()
    const store2 = new ConsentStore({ saved: persisted.at(-1) })
    const host2 = createComputerUseHost({ native: fake2.native, consentStore: store2 })
    expect(host2.presenterAvailable).toBe(false)
    const session2 = await host2.openSession({ sessionId: 's2', conversationId: 'other' })
    const app = await session2.getApp('Demo')
    expect(app.appId).toBe('app-demo')
    expect(fake2.calls('resolveApp')).toHaveLength(1)
    expect(fake2.calls('selectApp')).toHaveLength(1)

    const fake3 = createFakeNative()
    const denialStore = new ConsentStore({
      saved: [{ id: 'app-demo', name: 'Demo', decision: 'deny', attributes: { aumid: ['DEMO.AUMID'] } }],
    })
    const host3 = createComputerUseHost({ native: fake3.native, consentStore: denialStore })
    const session3 = await host3.openSession({ sessionId: 's3', conversationId: 'c3' })
    await expect(session3.getApp('Demo')).rejects.toMatchObject({ code: 'APP_ACCESS_DENIED', outcomeUnknown: false })
    expect(fake3.calls('selectApp')).toHaveLength(0)
  })

  it('removes session grants on close, while delegated sessions never remove or inherit root grants improperly', async () => {
    const presenterKit = createPresenter({
      appAnswers: [
        { decision: 'allow', remember: false },
        { decision: 'deny', remember: false },
        { decision: 'allow', remember: false },
      ],
    })
    const { host, fake } = makeHost({ presenterKit })
    const session = await host.openSession({ sessionId: 's', conversationId: 'c1' })
    await session.getApp('Demo')
    expect(host.consentStore.snapshot().sessions).toHaveLength(1)
    expect(host.consentStore.snapshot().sessions[0].conversationId).toBe('c1')
    await host.closeSession('s')
    expect(host.consentStore.snapshot()).toEqual({ saved: [], sessions: [] })
    const reopened = await host.openSession({ sessionId: 's', conversationId: 'c1' })
    await expect(reopened.getApp('Demo')).rejects.toMatchObject({ code: 'APP_ACCESS_DENIED', outcomeUnknown: false })
    expect(presenterKit.appRequests).toHaveLength(2)
    await reopened.close()
    expect(host.consentStore.snapshot().sessions).toHaveLength(0)

    // A delegated child cannot prompt without a root grant.
    const orphanHost = makeHost({ presenterKit: createPresenter() })
    const orphan = await orphanHost.host.openSession({
      sessionId: 'orphan',
      conversationId: 'orphan-chat',
      rootConversationId: 'root-chat',
      delegated: true,
    })
    await expect(orphan.getApp('Demo')).rejects.toMatchObject({
      code: 'APP_APPROVAL_UNAVAILABLE',
      outcomeUnknown: false,
    })
    expect(orphanHost.presenterKit.appRequests).toHaveLength(0)
    expect(orphanHost.fake.calls('selectApp')).toHaveLength(0)

    // Delegated child uses the root's session grant. Closing the child keeps it;
    // closing the root removes it.
    const delegateHost = makeHost({
      presenterKit: createPresenter({ appAnswers: [{ decision: 'allow', remember: false }] }),
    })
    const root = await delegateHost.host.openSession({ sessionId: 'root-s', conversationId: 'root' })
    await root.getApp('Demo')
    expect(delegateHost.presenterKit.appRequests).toHaveLength(1)
    const child = await delegateHost.host.openSession({
      sessionId: 'child-s',
      conversationId: 'child',
      rootConversationId: 'root',
      delegated: true,
    })
    await child.getApp('Demo')
    expect(delegateHost.presenterKit.appRequests).toHaveLength(1)
    await child.close()
    expect(delegateHost.host.consentStore.snapshot().sessions.some((entry) => entry.conversationId === 'root')).toBe(true)
    await root.getApp('Demo')
    expect(delegateHost.presenterKit.appRequests).toHaveLength(1)
    await root.close()
    expect(delegateHost.host.consentStore.snapshot().sessions).toHaveLength(0)
    expect(fake.calls('selectApp')).toHaveLength(1)
  })
})

describe('session FIFO, cancellation and outcome classification', () => {
  it('serializes the complete getApp operation including consent before later facade calls', async () => {
    const consent = deferred()
    const entered = deferred()
    let host
    const presenter = {
      async requestApplicationAccess() {
        entered.resolve()
        return consent.promise
      },
    }
    host = createComputerUseHost({ native: createFakeNative().native, presenter, inputGate: createGate().gate })
    const fake = createFakeNative()
    host = createComputerUseHost({ native: fake.native, presenter, inputGate: createGate().gate })
    const session = await host.openSession({ sessionId: 's', conversationId: 'c' })
    const events = []
    const first = session.getApp('Demo').then((app) => {
      events.push('getApp')
      return app
    })
    await entered.promise
    expect(fake.calls('resolveApp')).toHaveLength(1)
    expect(fake.calls('selectApp')).toHaveLength(0)
    const second = session.listApps().then((apps) => {
      events.push('listApps')
      return apps
    })
    await delay(15)
    expect(fake.calls('listApps')).toHaveLength(0)
    consent.resolve({ decision: 'allow', remember: false })
    const app = await first
    const apps = await second
    expect(app.appHandle).toMatch(/^app_/)
    expect(apps).toHaveLength(1)
    expect(events).toEqual(['getApp', 'listApps'])
    expect(fake.calls('resolveApp')).toHaveLength(1)
    expect(fake.calls('selectApp')).toHaveLength(1)
    expect(fake.calls('listApps')).toHaveLength(1)
  })

  it('serializes concurrent observe/click/observe operations with stable geometry', async () => {
    const { host, fake, gateKit } = makeHost()
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    await session.getScreenshot({ appHandle, windowId })
    let reads = 0
    const firstRead = deferred()
    const secondRead = deferred()
    const dispatchDeferred = deferred()
    fake.state.hooks.readAccessibility = {
      impl: () => {
        reads += 1
        return reads === 1 ? firstRead.promise : secondRead.promise
      },
    }
    fake.state.hooks.dispatch = { impl: () => dispatchDeferred.promise }
    const order = []
    const p1 = session.getAccessibilityTree({ appHandle, windowId }).then((snapshot) => {
      order.push('observe1')
      return snapshot
    })
    await waitFor(() => reads === 1, 'first accessibility read')
    const p2 = session.click({ appHandle, windowId, target: { x: 250, y: 100 } }).then((result) => {
      order.push('click')
      return result
    })
    const p3 = session.getAccessibilityTree({ appHandle, windowId }).then((snapshot) => {
      order.push('observe2')
      return snapshot
    })
    await delay(15)
    expect(reads).toBe(1)
    expect(fake.calls('dispatch')).toHaveLength(0)
    firstRead.resolve(fake.state.snapshot)
    await waitFor(() => fake.calls('dispatch').length === 1, 'click dispatch')
    expect(reads).toBe(1)
    expect(order).toEqual(['observe1'])
    expect(fake.calls('dispatch')[0].args).toEqual([
      RAW_APP_HANDLE,
      RAW_WINDOW_ID,
      {
        method: 'click',
        target: { x: 500, y: 200 },
        button: 'left',
        count: 1,
        modifiers: [],
        holdMs: 0,
        useSystemInput: false,
      },
    ])
    dispatchDeferred.resolve({ dispatched: true })
    await waitFor(() => reads === 2, 'second accessibility read')
    expect(order).toEqual(['observe1', 'click'])
    secondRead.resolve(fake.state.snapshot)
    const [snapshot1, result, snapshot2] = await Promise.all([p1, p2, p3])
    expect(snapshot1.nodes).toHaveLength(2)
    expect(result).toEqual({ dispatched: true })
    expect(snapshot2.nodes).toHaveLength(2)
    expect(order).toEqual(['observe1', 'click', 'observe2'])
    expect(gateKit.requests).toEqual([{ method: 'click', useSystemInput: false }])
  })

  it('reports outcome-unknown for raw dispatch throws and malformed results, recovers the queue, and strips result extras', async () => {
    const secret = 'RAW-DISPATCH-SECRET-987'
    const { host, fake } = makeHost()
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    await session.getAccessibilityTree({ appHandle, windowId })
    let attempt = 0
    fake.state.hooks.dispatch = {
      impl: () => {
        attempt += 1
        if (attempt === 1) throw new Error(secret)
        if (attempt === 2) return { dispatched: 'yes', secret }
        return { dispatched: true, windowId: 'safe-window', systemPointerMoved: false, extraSecret: secret }
      },
    }
    const calls = [1, 2, 3].map(() =>
      session.click({ appHandle, windowId, target: { elementId: 'el-1' } }),
    )
    const settled = await Promise.allSettled(calls)
    expect(attempt).toBe(3)
    for (const index of [0, 1]) {
      expect(settled[index].status).toBe('rejected')
      const error = settled[index].reason
      expect(error).toBeInstanceOf(ComputerUseHostError)
      expect(error.code).toBe('TOOL_EXECUTION_OUTCOME_UNKNOWN')
      expect(error.outcomeUnknown).toBe(true)
      expect(error.message).toBe(HOST_ERROR_MESSAGES.TOOL_EXECUTION_OUTCOME_UNKNOWN)
      expect(error.message).not.toContain(secret)
      expect(String(error.stack)).not.toContain(secret)
      expect(error.cause).toBeUndefined()
    }
    expect(settled[2].status).toBe('fulfilled')
    expect(settled[2].value).toEqual({ dispatched: true, windowId: 'safe-window', systemPointerMoved: false })
    expect(JSON.stringify(settled[2].value)).not.toContain(secret)
    expect(fake.calls('dispatch')).toHaveLength(3)
    // The queue still works after caught failures.
    fake.state.hooks.dispatch = undefined
    expect(await session.click({ appHandle, windowId, target: { elementId: 'el-1' } })).toEqual({ dispatched: true })
  })

  it('classifies non-dispatch provider failures as CUA_PROVIDER_ERROR without outcomeUnknown and strips screenshot extras', async () => {
    const secret = 'PROVIDER-OBSERVE-SECRET-456'
    const { host, fake } = makeHost()
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    fake.state.screenshot = {
      attachment: 'host-attachment-2',
      width: 500,
      height: 250,
      pixels: ['SECRET-PIXEL-DATA'],
      inline: true,
      extra: secret,
    }
    const shot = await session.getScreenshot({ appHandle, windowId })
    expect(shot).toEqual({ attachment: 'host-attachment-2', width: 500, height: 250 })
    expect(Object.keys(shot).sort()).toEqual(['attachment', 'height', 'width'])
    expect(JSON.stringify(shot)).not.toContain('SECRET-PIXEL-DATA')

    for (const setup of [
      () => {
        fake.state.hooks.listApps = {
          impl: () => {
            throw new Error(secret)
          },
        }
      },
      () => {
        fake.state.hooks.listApps = { impl: () => ({ not: 'an array', secret }) }
      },
      () => {
        fake.state.hooks.listApps = undefined
        fake.state.hooks.readAccessibility = { impl: () => ({ nodes: 'not-an-array', secret }) }
      },
      () => {
        fake.state.hooks.readAccessibility = undefined
        fake.state.hooks.screenshot = { impl: () => ({ attachment: '', width: 1, height: 1, secret }) }
      },
    ]) {
      setup()
      const operation =
        fake.state.hooks.listApps !== undefined
          ? () => session.listApps()
          : fake.state.hooks.readAccessibility !== undefined
            ? () => session.getAccessibilityTree({ appHandle, windowId })
            : () => session.getScreenshot({ appHandle, windowId })
      const error = await operation().then(
        () => null,
        (reason) => reason,
      )
      expect(error).toBeInstanceOf(ComputerUseHostError)
      expect(error.code).toBe('CUA_PROVIDER_ERROR')
      expect(error.outcomeUnknown).toBe(false)
      expect(error.message).not.toContain(secret)
      expect(error.cause).toBeUndefined()
    }

    fake.state.hooks.listApps = undefined
    fake.state.hooks.readAccessibility = undefined
    fake.state.hooks.screenshot = undefined
    fake.state.hooks.getCapabilities = {
      impl: () => {
        throw new Error(secret)
      },
    }
    await expect(host.getCapabilities()).rejects.toMatchObject({ code: 'CUA_PROVIDER_ERROR', outcomeUnknown: false })
    await expect(session.getCapabilities()).rejects.toMatchObject({ code: 'CUA_PROVIDER_ERROR', outcomeUnknown: false })
    fake.state.hooks.getCapabilities = undefined
    expect(await session.listApps()).toHaveLength(1)
    expect(await session.getScreenshot({ appHandle, windowId })).toEqual({
      attachment: 'host-attachment-2',
      width: 500,
      height: 250,
    })
  })

  it('cancels only queued work before it begins and never abandons entered dispatch', async () => {
    const { host, fake } = makeHost()
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    await session.getAccessibilityTree({ appHandle, windowId })
    const firstDispatch = deferred()
    let dispatches = 0
    fake.state.hooks.dispatch = {
      impl: () => {
        dispatches += 1
        return dispatches === 1 ? firstDispatch.promise : { dispatched: true }
      },
    }
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      session.click({ appHandle, windowId, target: { elementId: 'el-1' } }, preAborted.signal),
    ).rejects.toMatchObject({ code: 'CUA_CANCELLED', outcomeUnknown: false })
    expect(fake.calls('dispatch')).toHaveLength(0)

    const activeController = new AbortController()
    const first = session.click({ appHandle, windowId, target: { elementId: 'el-1' } }, activeController.signal)
    await waitFor(() => fake.calls('dispatch').length === 1, 'active dispatch')
    const queuedController = new AbortController()
    const second = session.click(
      { appHandle, windowId, target: { elementId: 'el-1' } },
      queuedController.signal,
    )
    const third = session.click({ appHandle, windowId, target: { elementId: 'el-1' } })
    queuedController.abort()
    await expect(second).rejects.toMatchObject({ code: 'CUA_CANCELLED', outcomeUnknown: false })
    expect(fake.calls('dispatch')).toHaveLength(1)
    activeController.abort()
    firstDispatch.resolve({ dispatched: true })
    await expect(first).resolves.toEqual({ dispatched: true })
    await expect(third).resolves.toEqual({ dispatched: true })
    expect(fake.calls('dispatch')).toHaveLength(2)
    expect(dispatches).toBe(2)
  })
})

describe('cross-session desktop action serialization', () => {
  it('serializes full input actions across sessions without blocking reads in another session', async () => {
    const { host, fake, gateKit } = makeHost()
    const first = await prepareWindow(host, { sessionId: 's1', conversationId: 'c1' })
    const second = await prepareWindow(host, { sessionId: 's2', conversationId: 'c2' })
    const reader = await host.openSession({ sessionId: 's3', conversationId: 'c3' })
    const blocker = deferred()
    const started = []
    let activeDispatches = 0
    let maxActiveDispatches = 0
    fake.state.hooks.dispatch = {
      impl: async (_appHandle, _windowId, call) => {
        activeDispatches += 1
        maxActiveDispatches = Math.max(maxActiveDispatches, activeDispatches)
        started.push(call.key)
        try {
          if (call.key === 'A') await blocker.promise
          return { dispatched: true }
        } finally {
          activeDispatches -= 1
        }
      },
    }
    const firstAction = first.session.pressKey({
      appHandle: first.appHandle,
      windowId: first.windowId,
      key: 'A',
    })
    await waitFor(() => started.length === 1, 'first session dispatch')
    expect(started).toEqual(['A'])
    expect(gateKit.requests).toHaveLength(1)

    const secondAction = second.session.pressKey({
      appHandle: second.appHandle,
      windowId: second.windowId,
      key: 'B',
    })
    let secondSettled = false
    secondAction.then(
      () => {
        secondSettled = true
      },
      () => {
        secondSettled = true
      },
    )
    await delay(15)
    expect(started).toEqual(['A'])
    expect(secondSettled).toBe(false)
    expect(fake.calls('dispatch')).toHaveLength(1)
    expect(gateKit.requests).toHaveLength(1)

    // Reads in another session do not take the desktop action turn.
    await expect(reader.listApps()).resolves.toHaveLength(1)
    await expect(reader.getCapabilities()).resolves.toMatchObject({ available: true, sessionLocked: false })
    expect(secondSettled).toBe(false)
    expect(fake.calls('dispatch')).toHaveLength(1)

    blocker.resolve()
    await expect(Promise.all([firstAction, secondAction])).resolves.toEqual([
      { dispatched: true },
      { dispatched: true },
    ])
    expect(started).toEqual(['A', 'B'])
    expect(maxActiveDispatches).toBe(1)
    expect(fake.calls('dispatch')).toHaveLength(2)
    expect(gateKit.requests).toEqual([
      { method: 'pressKey', useSystemInput: false },
      { method: 'pressKey', useSystemInput: false },
    ])
    await reader.close()
  })

  it('cancels an action waiting for the desktop turn but never abandons entered dispatch', async () => {
    const { host, fake } = makeHost()
    const first = await prepareWindow(host, { sessionId: 's1', conversationId: 'c1' })
    const second = await prepareWindow(host, { sessionId: 's2', conversationId: 'c2' })
    const blocker = deferred()
    const started = []
    fake.state.hooks.dispatch = {
      impl: async (_appHandle, _windowId, call) => {
        started.push(call.key)
        if (call.key === 'A') await blocker.promise
        return { dispatched: true }
      },
    }
    const firstController = new AbortController()
    const firstAction = first.session.pressKey(
      { appHandle: first.appHandle, windowId: first.windowId, key: 'A' },
      firstController.signal,
    )
    await waitFor(() => started.length === 1, 'first session dispatch')
    const waitingController = new AbortController()
    const waitingAction = second.session.pressKey(
      { appHandle: second.appHandle, windowId: second.windowId, key: 'B' },
      waitingController.signal,
    )
    await delay(15)
    expect(started).toEqual(['A'])
    waitingController.abort()
    await expect(waitingAction).rejects.toMatchObject({ code: 'CUA_CANCELLED', outcomeUnknown: false })
    expect(started).toEqual(['A'])
    expect(fake.calls('dispatch')).toHaveLength(1)

    firstController.abort()
    let firstSettled = false
    firstAction.then(
      () => {
        firstSettled = true
      },
      () => {
        firstSettled = true
      },
    )
    await delay(15)
    expect(firstSettled).toBe(false)
    blocker.resolve({ dispatched: true })
    await expect(firstAction).resolves.toEqual({ dispatched: true })
    expect(started).toEqual(['A'])
    expect(fake.calls('dispatch')).toHaveLength(1)
  })

  it('close waits without deadlock and a waiting action never dispatches after close', async () => {
    const { host, fake } = makeHost()
    const first = await prepareWindow(host, { sessionId: 's1', conversationId: 'c1' })
    const second = await prepareWindow(host, { sessionId: 's2', conversationId: 'c2' })
    const blocker = deferred()
    const started = []
    fake.state.hooks.dispatch = {
      impl: async (_appHandle, _windowId, call) => {
        started.push(call.key)
        if (call.key === 'A') await blocker.promise
        return { dispatched: true }
      },
    }
    const firstAction = first.session.pressKey({
      appHandle: first.appHandle,
      windowId: first.windowId,
      key: 'A',
    })
    await waitFor(() => started.length === 1, 'first session dispatch')
    const waitingAction = second.session.pressKey({
      appHandle: second.appHandle,
      windowId: second.windowId,
      key: 'B',
    })
    await delay(15)
    expect(started).toEqual(['A'])
    let closed = false
    const closing = second.session.close().then(() => {
      closed = true
    })
    await delay(15)
    expect(closed).toBe(false)
    expect(fake.calls('dispatch')).toHaveLength(1)

    blocker.resolve({ dispatched: true })
    await expect(firstAction).resolves.toEqual({ dispatched: true })
    await expect(waitingAction).rejects.toMatchObject({ code: 'CUA_SESSION_CLOSED', outcomeUnknown: false })
    await closing
    expect(closed).toBe(true)
    expect(started).toEqual(['A'])
    expect(fake.calls('dispatch')).toHaveLength(1)
    await expect(host.dispose()).resolves.toBeUndefined()
    expect(fake.state.disposeCalls).toBe(1)
  })
})

describe('opaque handles', () => {
  it('exchanges provider handles for session-scoped tokens, rejects foreign tokens and clears them on close', async () => {
    const { host, fake, presenterKit } = makeHost()
    const session = await host.openSession({ sessionId: 's1', conversationId: 'c1' })
    const app = await session.getApp('Demo')
    expect(app.appHandle).toMatch(/^app_/)
    expect(app.appHandle).not.toBe(RAW_APP_HANDLE)
    expect(JSON.stringify(app)).not.toContain(RAW_APP_HANDLE)
    expect(app).toEqual({ appHandle: app.appHandle, appId: 'app-demo', name: 'Demo' })
    const windows = await session.listWindows(app.appHandle)
    expect(windows).toHaveLength(1)
    expect(windows[0].windowId).toMatch(/^win_/)
    expect(windows[0].windowId).not.toBe(RAW_WINDOW_ID)
    expect(windows[0].title).toBe('Demo Window')
    expect(JSON.stringify(windows)).not.toContain(RAW_WINDOW_ID)
    expect(fake.calls('listWindows')[0].args).toEqual([RAW_APP_HANDLE])

    const windowId = windows[0].windowId
    const snapshot = await session.getAccessibilityTree({ appHandle: app.appHandle, windowId })
    expect(snapshot.nodes[0]).toEqual({ id: 'el-1', role: 'button', name: 'Save' })
    expect(JSON.stringify(snapshot)).not.toContain('drop-me')
    expect(fake.calls('readAccessibility')[0].args).toEqual([RAW_APP_HANDLE, RAW_WINDOW_ID, {}])

    fake.state.screenshot = { attachment: 'att', width: 500, height: 250, pixels: ['secret-pixels'] }
    expect(await session.getScreenshot({ appHandle: app.appHandle, windowId })).toEqual({
      attachment: 'att',
      width: 500,
      height: 250,
    })
    expect(fake.calls('screenshot')[0].args).toEqual([RAW_APP_HANDLE, RAW_WINDOW_ID])

    const clicked = await session.click({ appHandle: app.appHandle, windowId, target: { elementId: 'el-1' } })
    expect(clicked).toEqual({ dispatched: true })
    expect(fake.calls('dispatch')[0].args.slice(0, 2)).toEqual([RAW_APP_HANDLE, RAW_WINDOW_ID])
    expect(presenterKit.appRequests).toHaveLength(1)

    const secondApp = await session.getApp('Demo')
    expect(secondApp.appHandle).not.toBe(app.appHandle)
    expect(presenterKit.appRequests).toHaveLength(1)
    await expect(session.getScreenshot({ appHandle: secondApp.appHandle, windowId })).rejects.toMatchObject({
      code: 'CUA_INVALID_HANDLE',
      outcomeUnknown: false,
    })

    const other = await host.openSession({ sessionId: 's2', conversationId: 'c2' })
    const rawBefore = fake.state.calls.length
    await expect(other.listWindows(app.appHandle)).rejects.toMatchObject({
      code: 'CUA_INVALID_HANDLE',
      outcomeUnknown: false,
    })
    await expect(other.getScreenshot({ appHandle: app.appHandle, windowId })).rejects.toMatchObject({
      code: 'CUA_INVALID_HANDLE',
      outcomeUnknown: false,
    })
    await expect(
      other.click({ appHandle: app.appHandle, windowId, target: { elementId: 'el-1' } }),
    ).rejects.toMatchObject({ code: 'CUA_INVALID_HANDLE', outcomeUnknown: false })
    expect(fake.state.calls.length).toBe(rawBefore)
    await other.close()

    await session.close()
    expect(session.closed).toBe(true)
    const afterClose = fake.state.calls.length
    await expect(session.listWindows(app.appHandle)).rejects.toMatchObject({
      code: 'CUA_SESSION_CLOSED',
      outcomeUnknown: false,
    })
    expect(fake.state.calls.length).toBe(afterClose)
    expect(host.consentStore.snapshot().sessions).toHaveLength(0)
    const reopened = await host.openSession({ sessionId: 's1', conversationId: 'c1' })
    await expect(reopened.listWindows(app.appHandle)).rejects.toMatchObject({
      code: 'CUA_INVALID_HANDLE',
      outcomeUnknown: false,
    })
    await reopened.close()
  })

  it('bounds the number of live host-issued tokens per session', async () => {
    const fake = createFakeNative()
    fake.state.windows = Array.from({ length: MAX_SESSION_TOKENS + 4 }, (_, index) => ({
      windowId: 'raw-window-' + index,
      title: 'Window ' + index,
    }))
    const { host } = makeHost({ fake })
    const session = await host.openSession({ sessionId: 's', conversationId: 'c' })
    const app = await session.getApp('Demo')
    const windows = await session.listWindows(app.appHandle)
    expect(windows).toHaveLength(MAX_SESSION_TOKENS + 4)
    const firstToken = windows[0].windowId
    const lastToken = windows.at(-1).windowId
    await expect(session.getScreenshot({ appHandle: app.appHandle, windowId: firstToken })).rejects.toMatchObject({
      code: 'CUA_INVALID_HANDLE',
      outcomeUnknown: false,
    })
    expect(await session.getScreenshot({ appHandle: app.appHandle, windowId: lastToken })).toEqual({
      attachment: 'host-attachment-1',
      width: 500,
      height: 250,
    })
    await session.close()
  })
})

describe('close and dispose lifecycle', () => {
  it('close rejects new work, drops queued jobs, waits for active work, clears tokens and is idempotent', async () => {
    const { host, fake } = makeHost()
    const { session, appHandle, windowId } = await prepareWindow(host, { sessionId: 's', conversationId: 'c' })
    await session.getAccessibilityTree({ appHandle, windowId })
    const pendingDispatch = deferred()
    fake.state.hooks.dispatch = { impl: () => pendingDispatch.promise }
    const active = session.click({ appHandle, windowId, target: { elementId: 'el-1' } })
    await waitFor(() => fake.calls('dispatch').length === 1, 'active dispatch')
    const queued = session.click({ appHandle, windowId, target: { elementId: 'el-1' } })
    const closing1 = session.close()
    const closing2 = host.closeSession('s')
    expect(session.closed).toBe(true)
    await expect(session.listApps()).rejects.toMatchObject({ code: 'CUA_SESSION_CLOSED', outcomeUnknown: false })
    await expect(queued).rejects.toMatchObject({ code: 'CUA_CANCELLED', outcomeUnknown: false })
    let settled = false
    closing1.then(() => {
      settled = true
    })
    await delay(15)
    expect(settled).toBe(false)
    expect(fake.state.disposeCalls).toBe(0)
    pendingDispatch.resolve({ dispatched: true })
    await expect(active).resolves.toEqual({ dispatched: true })
    await closing1
    await closing2
    expect(settled).toBe(true)
    expect(fake.calls('dispatch')).toHaveLength(1)
    await expect(session.close()).resolves.toBeUndefined()
    await expect(host.closeSession('s')).resolves.toBeUndefined()
    await expect(host.closeSession('never-opened')).resolves.toBeUndefined()
    expect(fake.state.disposeCalls).toBe(0)
    expect(fake.calls('dispose')).toHaveLength(0)
    expect(host.consentStore.snapshot().sessions).toHaveLength(0)
  })

  it('dispose rejects new work, drains active sessions, and calls native.dispose exactly once', async () => {
    const dispatchA = deferred()
    const fake = createFakeNative()
    fake.state.hooks.dispatch = {
      impl: () => dispatchA.promise,
    }
    const host = createComputerUseHost({
      native: fake.native,
      presenter: createPresenter().presenter,
      inputGate: createGate().gate,
    })
    const a = await prepareWindow(host, { sessionId: 'sa', conversationId: 'ca' })
    const b = await prepareWindow(host, { sessionId: 'sb', conversationId: 'cb' })
    await a.session.getAccessibilityTree({ appHandle: a.appHandle, windowId: a.windowId })
    await b.session.getAccessibilityTree({ appHandle: b.appHandle, windowId: b.windowId })
    const activeA = a.session.click({ appHandle: a.appHandle, windowId: a.windowId, target: { elementId: 'el-1' } })
    const activeB = b.session.click({ appHandle: b.appHandle, windowId: b.windowId, target: { elementId: 'el-1' } })
    await waitFor(() => fake.calls('dispatch').length === 1, 'first active dispatch')
    const queuedA = a.session.click({ appHandle: a.appHandle, windowId: a.windowId, target: { elementId: 'el-1' } })
    const first = host.dispose()
    const second = host.dispose()
    expect(first).toBe(second)
    await expect(host.openSession({ sessionId: 'new', conversationId: 'new' })).rejects.toMatchObject({
      code: 'CUA_HOST_DISPOSED',
      outcomeUnknown: false,
    })
    await expect(a.session.listApps()).rejects.toMatchObject({ code: 'CUA_HOST_DISPOSED', outcomeUnknown: false })
    await expect(host.getCapabilities()).rejects.toMatchObject({ code: 'CUA_HOST_DISPOSED', outcomeUnknown: false })
    await expect(queuedA).rejects.toMatchObject({ code: 'CUA_CANCELLED', outcomeUnknown: false })
    let disposed = false
    first.then(() => {
      disposed = true
    })
    await delay(15)
    expect(disposed).toBe(false)
    expect(fake.state.disposeCalls).toBe(0)
    expect(fake.calls('dispatch')).toHaveLength(1)
    dispatchA.resolve({ dispatched: true })
    await expect(activeA).resolves.toEqual({ dispatched: true })
    await expect(activeB).rejects.toMatchObject({ code: 'CUA_HOST_DISPOSED', outcomeUnknown: false })
    await first
    expect(disposed).toBe(true)
    expect(fake.state.disposeCalls).toBe(1)
    expect(fake.calls('dispose')).toHaveLength(1)
    await host.dispose()
    expect(fake.state.disposeCalls).toBe(1)
    await expect(host.openSession({ sessionId: 'later', conversationId: 'later' })).rejects.toMatchObject({
      code: 'CUA_HOST_DISPOSED',
      outcomeUnknown: false,
    })
    await expect(host.closeSession('sa')).resolves.toBeUndefined()
    expect(fake.calls('dispatch')).toHaveLength(1)
  })

  it('calls native.dispose exactly once and reports a sanitized failure on repeated dispose calls', async () => {
    const fake = createFakeNative()
    fake.state.hooks.dispose = {
      impl: () => {
        throw new Error('DISPOSE-SECRET-TOKEN')
      },
    }
    const host = createComputerUseHost({ native: fake.native })
    const first = host.dispose()
    const second = host.dispose()
    expect(first).toBe(second)
    const error = await first.then(
      () => null,
      (reason) => reason,
    )
    expect(error).toBeInstanceOf(ComputerUseHostError)
    expect(error.code).toBe('CUA_DISPOSE_FAILED')
    expect(error.outcomeUnknown).toBe(false)
    expect(error.message).not.toContain('DISPOSE-SECRET-TOKEN')
    expect(error.cause).toBeUndefined()
    const repeated = await host.dispose().then(
      () => null,
      (reason) => reason,
    )
    expect(repeated).toBe(error)
    expect(fake.state.disposeCalls).toBe(1)
    expect(fake.calls('dispose')).toHaveLength(1)

    const withoutDispose = createFakeNative({ withDispose: false })
    const noDisposeHost = createComputerUseHost({ native: withoutDispose.native })
    await expect(noDisposeHost.dispose()).resolves.toBeUndefined()
    expect(withoutDispose.calls('dispose')).toHaveLength(0)
  })
})
