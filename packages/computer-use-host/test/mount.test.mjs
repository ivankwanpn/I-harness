import { describe, expect, it } from 'vitest'
import {
  HOST_ERROR_MESSAGES,
  createComputerUseHost,
  createComputerUseToolPackage,
} from '../src/index.ts'
import {
  createFakeNative,
  createGate,
  createPresenter,
  deferred,
  waitFor,
} from './helpers.mjs'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

async function setup(overrides = {}) {
  const fake = overrides.fake ?? createFakeNative()
  const presenterKit = overrides.presenterKit ?? createPresenter(overrides.presenterOptions)
  const gateKit = overrides.gateKit ?? createGate(overrides.gateResults)
  const host = createComputerUseHost({
    native: fake.native,
    presenter: presenterKit.presenter,
    inputGate: gateKit.gate,
    ...(overrides.allowSystemInput === undefined ? {} : { allowSystemInput: overrides.allowSystemInput }),
  })
  const pkg = createComputerUseToolPackage({ host })
  return { host, fake, presenterKit, gateKit, pkg }
}

async function mountService(pkg) {
  const kit = makeScope()
  const service = await pkg.mount(kit.scope)
  return { service, kit }
}

async function observe(service, args, context) {
  const output = await service.execute('cua_observe', args, context)
  if (output.errorCode !== undefined) throw new Error('Observe failed: ' + output.errorCode)
  return JSON.parse(output.content)
}

async function prepareToolWindow(service, context) {
  const app = await observe(service, { action: 'getApp', selector: 'Demo' }, context)
  const windows = await observe(service, { action: 'listWindows', appHandle: app.appHandle }, context)
  const refs = { appHandle: app.appHandle, windowId: windows[0].windowId }
  await observe(service, { action: 'getAccessibilityTree', ...refs }, context)
  return refs
}

async function unmount(kit) {
  await Promise.all(kit.disposers.map((release) => release()))
}

describe('tool package mount lifetime', () => {
  it('binds opt-in consent to its host and conversation, honors saved denials and rejects invalidated owners', async () => {
    const { host, pkg, fake, presenterKit } = await setup()
    const owner = new AbortController()
    const app = { action: 'getApp', selector: 'Demo' }
    const run = async (target, id = 'a') => {
      const kit = makeScope()
      const service = await target.mount({ ...kit.scope, consentLifetime: () => owner.signal })
      try {
        return await service.execute('cua_observe', app, contextFor(id))
      } finally {
        await unmount(kit)
      }
    }
    expect((await run(pkg)).errorCode).toBeUndefined()
    expect(host.consentStore.snapshot()).toEqual({ saved: [], sessions: [] })
    expect((await run(pkg)).errorCode).toBeUndefined()
    expect(presenterKit.appRequests).toHaveLength(1)
    expect(await run(pkg, 'b')).toMatchObject({ errorCode: 'CUA_SCOPE_UNAVAILABLE' })
    const other = await setup()
    expect((await run(other.pkg)).errorCode).toBeUndefined()
    expect(other.presenterKit.appRequests).toHaveLength(1)
    await other.host.dispose()
    const { selector, scope } = presenterKit.appRequests[0]
    host.consentStore.decide(selector, scope, 'deny', true)
    expect(await run(pkg)).toMatchObject({ errorCode: 'APP_ACCESS_DENIED' })
    host.consentStore.askAgain(selector.id)
    expect((await run(pkg)).errorCode).toBeUndefined()
    expect(presenterKit.appRequests).toHaveLength(2)
    owner.abort()
    expect(await run(pkg)).toMatchObject({ errorCode: 'CUA_CANCELLED' })
    expect(fake.calls('selectApp')).toHaveLength(3)
    await host.dispose()
  })

  it('mounts lazily, reuses a session per tool session id, and keeps separate sessions independent', async () => {
    const { fake, pkg } = await setup()
    const { service, kit } = await mountService(pkg)
    expect(kit.disposers).toHaveLength(1)
    expect(fake.state.calls).toHaveLength(0)

    const contextA = contextFor('chat-a')
    const contextB = contextFor('chat-b')
    const capabilities = await observe(service, { action: 'getCapabilities' }, contextA)
    expect(capabilities.available).toBe(true)
    expect(fake.calls('selectApp')).toHaveLength(0)
    const app = await observe(service, { action: 'getApp', selector: 'Demo' }, contextA)
    const windows = await observe(service, { action: 'listWindows', appHandle: app.appHandle }, contextA)
    // The token persists across execute calls because the first session is reused.
    expect(windows[0].windowId).toMatch(/^win_/)
    expect(fake.calls('resolveApp')).toHaveLength(1)
    await observe(
      service,
      { action: 'getAccessibilityTree', appHandle: app.appHandle, windowId: windows[0].windowId },
      contextA,
    )

    // A second tool session is independent and cannot use chat-a's tokens.
    const capabilitiesB = await observe(service, { action: 'getCapabilities' }, contextB)
    expect(capabilitiesB.available).toBe(true)
    const foreign = await service.execute(
      'cua_observe',
      { action: 'getScreenshot', appHandle: app.appHandle, windowId: windows[0].windowId },
      contextB,
    )
    expect(foreign.errorCode).toBe('CUA_INVALID_HANDLE')
    expect(foreign.outcomeUnknown).toBeUndefined()

    const dispatchGate = deferred()
    fake.state.hooks.dispatch = { impl: () => dispatchGate.promise }
    const activeA = service.execute(
      'cua_click',
      { appHandle: app.appHandle, windowId: windows[0].windowId, target: { elementId: 'el-1' } },
      contextA,
    )
    await waitFor(() => fake.calls('dispatch').length === 1, 'chat-a dispatch')
    // chat-b is not blocked behind chat-a's active dispatch.
    const apps = await observe(service, { action: 'listApps' }, contextB)
    expect(apps).toHaveLength(1)
    dispatchGate.resolve({ dispatched: true })
    const activeResult = await activeA
    expect(activeResult.errorCode).toBeUndefined()
    expect(JSON.parse(activeResult.content)).toEqual({ dispatched: true })

    await unmount(kit)
    await unmount(kit)
    expect(kit.disposers).toHaveLength(1)
    expect(fake.state.disposeCalls).toBe(0)
  })

  it('does not inherit handles or session grants after remounting the package', async () => {
    const { host, fake, presenterKit, pkg } = await setup()
    const first = await mountService(pkg)
    const context = contextFor('remount-session')
    const oldRefs = await prepareToolWindow(first.service, context)
    expect(presenterKit.appRequests).toHaveLength(1)
    expect(host.consentStore.snapshot().sessions).toHaveLength(1)
    await unmount(first.kit)
    expect(host.consentStore.snapshot()).toEqual({ saved: [], sessions: [] })
    expect(fake.state.disposeCalls).toBe(0)
    const afterUnmount = await first.service.execute(
      'cua_observe',
      { action: 'listWindows', appHandle: oldRefs.appHandle },
      context,
    )
    expect(afterUnmount.errorCode).toBe('CUA_PACKAGE_DISPOSED')
    expect(afterUnmount.outcomeUnknown).toBeUndefined()

    const second = await mountService(pkg)
    const stale = await second.service.execute(
      'cua_observe',
      { action: 'getScreenshot', ...oldRefs },
      context,
    )
    expect(stale.errorCode).toBe('CUA_INVALID_HANDLE')
    expect(stale.outcomeUnknown).toBeUndefined()
    const app = await observe(second.service, { action: 'getApp', selector: 'Demo' }, context)
    expect(app.appHandle).toMatch(/^app_/)
    expect(app.appHandle).not.toBe(oldRefs.appHandle)
    expect(presenterKit.appRequests).toHaveLength(2)
    await unmount(second.kit)
    expect(fake.state.disposeCalls).toBe(0)
  })

  it('unmount drops queued work, waits for active work, and never disposes the shared host or provider', async () => {
    const pendingDispatch = deferred()
    const { host, fake, pkg } = await setup()
    fake.state.hooks.dispatch = { impl: () => pendingDispatch.promise }
    const { service, kit } = await mountService(pkg)
    const context = contextFor('unmount-session')
    const refs = await prepareToolWindow(service, context)
    const clickArgs = { ...refs, target: { elementId: 'el-1' } }
    const active = service.execute('cua_click', clickArgs, context)
    await waitFor(() => fake.calls('dispatch').length === 1, 'active click')
    const queued = service.execute('cua_click', clickArgs, context)

    let unmounted = false
    const releasing = unmount(kit).then(() => {
      unmounted = true
    })
    await expect(queued).resolves.toEqual({
      errorCode: 'CUA_CANCELLED',
      content: JSON.stringify({
        status: 'error',
        errorCode: 'CUA_CANCELLED',
        message: HOST_ERROR_MESSAGES.CUA_CANCELLED,
      }),
    })
    await delay(15)
    expect(unmounted).toBe(false)
    expect(fake.calls('dispatch')).toHaveLength(1)
    const disposedCall = await service.execute('cua_observe', { action: 'listApps' }, context)
    expect(disposedCall.errorCode).toBe('CUA_PACKAGE_DISPOSED')
    expect(fake.state.disposeCalls).toBe(0)

    pendingDispatch.resolve({ dispatched: true })
    const activeResult = await active
    expect(activeResult.errorCode).toBeUndefined()
    expect(JSON.parse(activeResult.content)).toEqual({ dispatched: true })
    await releasing
    expect(unmounted).toBe(true)
    expect(fake.state.disposeCalls).toBe(0)
    expect(fake.calls('dispose')).toHaveLength(0)
    // The host remains alive and can serve a new direct session or a new mount.
    const probe = await host.openSession({ sessionId: 'after-unmount', conversationId: 'after' })
    expect(await probe.listApps()).toHaveLength(1)
    await probe.close()
    const remount = await mountService(pkg)
    const capabilities = await observe(remount.service, { action: 'getCapabilities' }, contextFor('new-chat'))
    expect(capabilities.available).toBe(true)
    await unmount(remount.kit)
    expect(fake.state.disposeCalls).toBe(0)
    await host.dispose()
    expect(fake.state.disposeCalls).toBe(1)
  })

  it('host.dispose drains package-owned sessions, cancels queued tools, and calls native.dispose once', async () => {
    const pendingDispatch = deferred()
    const { host, fake, pkg } = await setup()
    fake.state.hooks.dispatch = { impl: () => pendingDispatch.promise }
    const { service, kit } = await mountService(pkg)
    const context = contextFor('dispose-session')
    const refs = await prepareToolWindow(service, context)
    const clickArgs = { ...refs, target: { elementId: 'el-1' } }
    const active = service.execute('cua_click', clickArgs, context)
    await waitFor(() => fake.calls('dispatch').length === 1, 'active click')
    const queued = service.execute('cua_click', clickArgs, context)
    await delay(0)
    const disposing = host.dispose()
    const secondDispose = host.dispose()
    expect(disposing).toBe(secondDispose)
    await expect(queued).resolves.toMatchObject({ errorCode: 'CUA_CANCELLED' })
    let disposed = false
    disposing.then(() => {
      disposed = true
    })
    await delay(15)
    expect(disposed).toBe(false)
    expect(fake.state.disposeCalls).toBe(0)
    const rejectedNew = await service.execute('cua_observe', { action: 'listApps' }, contextFor('new-work'))
    expect(rejectedNew.errorCode).toBe('CUA_HOST_DISPOSED')
    expect(rejectedNew.outcomeUnknown).toBeUndefined()

    pendingDispatch.resolve({ dispatched: true })
    const activeResult = await active
    expect(activeResult.errorCode).toBeUndefined()
    expect(JSON.parse(activeResult.content)).toEqual({ dispatched: true })
    await disposing
    expect(disposed).toBe(true)
    expect(fake.state.disposeCalls).toBe(1)
    expect(fake.calls('dispose')).toHaveLength(1)
    await host.dispose()
    expect(fake.state.disposeCalls).toBe(1)
    // Package unmount after host disposal is idempotent and does not call dispose again.
    await unmount(kit)
    expect(fake.state.disposeCalls).toBe(1)
    const afterDispose = await service.execute('cua_observe', { action: 'listApps' }, contextFor('late'))
    expect(afterDispose.errorCode).toBe('CUA_PACKAGE_DISPOSED')
  })

  it('rejects a mount scope without onDispose and honors an already aborted mount signal', async () => {
    const { fake, pkg } = await setup()
    await expect(pkg.mount({})).rejects.toBeInstanceOf(TypeError)
    const controller = new AbortController()
    controller.abort()
    const disposers = []
    const service = await pkg.mount({
      signal: controller.signal,
      onDispose(release) {
        disposers.push(release)
      },
    })
    const output = await service.execute(
      'cua_observe',
      { action: 'getCapabilities' },
      contextFor('aborted-mount'),
    )
    expect(output.errorCode).toBe('CUA_PACKAGE_DISPOSED')
    expect(fake.state.calls).toHaveLength(0)
    expect(disposers).toHaveLength(1)
    await unmount({ disposers })
  })
})
