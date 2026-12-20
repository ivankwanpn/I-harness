import { createHash } from 'node:crypto'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  CUA_SCREENSHOT_PUBLISH_FAILED,
  CUA_SCREENSHOT_PUBLISH_FAILED_MESSAGE,
  CUA_SCREENSHOT_PUBLISH_UNAVAILABLE,
  CUA_SCREENSHOT_PUBLISH_UNAVAILABLE_MESSAGE,
  READ_ONLY_OBSERVE_ACTIONS,
  createDesktopComputerUseRuntime,
  createReadOnlyComputerUseRuntime,
} from '../src/index.ts'
import {
  PNG_BASE64,
  PNG_HEIGHT,
  PNG_WIDTH,
  createReadOnlyFakeNative,
  makeScope,
  toolContext,
} from './helpers.mjs'

const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64')
const PNG_BASE64_RAW = PNG_BYTES.toString('base64')
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const CAPTURE = Object.freeze({ png: PNG_BYTES, width: PNG_WIDTH, height: PNG_HEIGHT })

function createScreenshotKit({ screenshot } = {}) {
  const fake = createReadOnlyFakeNative()
  const state = { factoryCalls: 0, saved: [], sink: undefined }
  fake.state.hooks.screenshot = {
    impl: async () => {
      if (screenshot !== undefined) return screenshot({ fake, state, sink: state.sink })
      const id = await state.sink(CAPTURE)
      state.saved.push({ id, ...CAPTURE })
      return { attachment: id, width: PNG_WIDTH, height: PNG_HEIGHT }
    },
  }
  const nativeFactory = (saveAttachment) => {
    state.factoryCalls += 1
    state.sink = saveAttachment
    return fake.native
  }
  return { fake, state, nativeFactory }
}

function validRef(bytes = PNG_BYTES, overrides = {}) {
  return {
    sha256: sha256(bytes),
    mediaType: 'image/png',
    bytes: bytes.byteLength,
    width: PNG_WIDTH,
    height: PNG_HEIGHT,
    ...overrides,
  }
}

function createPublisher({ name = 'screen.png', impl } = {}) {
  const calls = []
  const publisher = async (sessionId, payloads, signal) => {
    calls.push({ sessionId, payloads, signal })
    if (impl !== undefined) return impl(sessionId, payloads, signal)
    const bytes = Buffer.from(payloads[0].bytes)
    return [validRef(bytes, name === null ? {} : { name })]
  }
  return { calls, publisher }
}

async function mount(runtime) {
  const kit = makeScope()
  return runtime.toolPackage.mount(kit.scope).then((service) => ({ service, kit }))
}

async function unmount(kit) {
  await Promise.all(kit.disposers.map((release) => release()))
}

async function prepareWindow(service, context, selector = 'Demo') {
  const app = await service.execute('cua_observe', { action: 'getApp', selector }, context)
  expect(app.errorCode).toBeUndefined()
  const appHandle = JSON.parse(app.content).appHandle
  const windows = await service.execute('cua_observe', { action: 'listWindows', appHandle }, context)
  expect(windows.errorCode).toBeUndefined()
  const windowId = JSON.parse(windows.content)[0].windowId
  return { appHandle, windowId }
}

const forbidden = ['dispatch', 'launchApp', 'activate', 'show']

describe('read-only runtime screenshots', () => {
  it('suppresses only verified byte-identical frames on request and never skips an authorized capture', async () => {
    const kit = createScreenshotKit()
    const runtime = createReadOnlyComputerUseRuntime({
      nativeFactory: kit.nativeFactory, presentApplicationAccess: async () => true,
    })
    const pub = createPublisher()
    runtime.bindImagePublisher(pub.publisher)
    const mounted = await mount(runtime)
    const context = toolContext('screen-diff')
    const first = await prepareWindow(mounted.service, context)
    const read = (options) => mounted.service.execute('cua_observe', {
      action: 'getScreenshot', ...first, ...options,
    }, context)
    try {
      expect((await read({ showDiff: true })).images).toHaveLength(1)
      const duplicate = await read({ showDiff: true })
      expect(duplicate.images).toBeUndefined()
      expect(JSON.parse(duplicate.content)).toEqual({ unchanged: true, width: PNG_WIDTH, height: PNG_HEIGHT })
      expect(kit.fake.calls('screenshot')).toHaveLength(2)
      expect(pub.calls).toHaveLength(1)
      expect((await read({})).images).toHaveLength(1)
      expect((await read({ showDiff: false })).images).toHaveLength(1)
      expect((await read({ showDiff: true, windowId: 'unregistered' })).errorCode).toBe('CUA_INVALID_HANDLE')
      expect((await read({ showDiff: true })).images).toHaveLength(1)
      expect((await read({ showDiff: 'true' })).errorCode).toBe('INVALID_ARGUMENT')
      expect(pub.calls).toHaveLength(4)
      expect(kit.fake.calls('dispatch')).toHaveLength(0)
    } finally {
      await unmount(mounted.kit)
      await runtime.close()
    }
  })
  it('advertises getScreenshot as an explicit read action and lists no input tools', () => {
    expect([...READ_ONLY_OBSERVE_ACTIONS]).toEqual([
      'getCapabilities',
      'listApps',
      'findApps',
      'getApp',
      'listWindows',
      'getAccessibilityTree',
      'getScreenshot',
    ])
    const runtime = createReadOnlyComputerUseRuntime({ presentApplicationAccess: async () => false })
    const tools = runtime.toolPackage.tools
    expect(tools.map((tool) => tool.definition.name)).toEqual(['cua_observe'])
    expect(tools[0].effect).toBe('read')
    expect(tools[0].definition.inputSchema.properties.action.enum).toContain('getScreenshot')
    expect(tools[0].definition.description).toContain('getScreenshot')
    expect(tools[0].definition.description).toContain('sends the authorized window PNG to the model')
    expect(tools[0].definition.description).toContain('screen contents may be sensitive')
    expect(tools[0].definition.description).toContain('Input actions and application launch or activation are not offered')
    return runtime.close()
  })

  it('captures PNG bytes through the native factory sink, publishes once with the trusted session and signal, and attaches validated refs', async () => {
    const kit = createScreenshotKit()
    const prompts = []
    const runtime = createReadOnlyComputerUseRuntime({
      nativeFactory: kit.nativeFactory,
      presentApplicationAccess: async (info) => {
        prompts.push(info)
        return true
      },
    })
    expect(kit.state.factoryCalls).toBe(0)
    expect(kit.fake.state.calls).toHaveLength(0)
    const pub = createPublisher({ name: 'screen.png' })
    runtime.bindImagePublisher(pub.publisher)
    expect(kit.state.factoryCalls).toBe(0)
    const { service, kit: scope } = await mount(runtime)
    expect(kit.state.factoryCalls).toBe(0)

    const controller = new AbortController()
    const context = { sessionId: 'cli-shot', signal: controller.signal }
    const { appHandle, windowId } = await prepareWindow(service, context)
    const output = await service.execute(
      'cua_observe',
      { action: 'getScreenshot', appHandle, windowId },
      context,
    )
    expect(output.errorCode).toBeUndefined()
    expect(output.outcomeUnknown).toBeUndefined()
    expect(kit.state.saved).toHaveLength(1)
    const saved = kit.state.saved[0]
    expect(kit.fake.calls('screenshot')).toHaveLength(1)
    expect(kit.fake.calls('screenshot')[0].args).toEqual(['raw-provider-app-handle-DO-NOT-EXPOSE', 'raw-provider-window-1'])
    expect(pub.calls).toHaveLength(1)
    expect(pub.calls[0].sessionId).toBe('cli-shot')
    expect(pub.calls[0].signal).toBe(controller.signal)
    expect(pub.calls[0].payloads).toHaveLength(1)
    expect(pub.calls[0].payloads[0].mediaType).toBe('image/png')
    expect(pub.calls[0].payloads[0].bytes).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(pub.calls[0].payloads[0].bytes).equals(PNG_BYTES)).toBe(true)
    expect(pub.calls[0].payloads[0].name).toBeUndefined()

    // Original JSON content is preserved; raw pixels live only in the validated refs.
    expect(output.content).toBe(
      JSON.stringify({ attachment: saved.id, width: PNG_WIDTH, height: PNG_HEIGHT }),
    )
    expect(JSON.parse(output.content).attachment).toMatch(/^cua-shot-[0-9a-f]{36}$/)
    const expectedRef = validRef(PNG_BYTES, { name: 'screen.png' })
    expect(output.images).toEqual([expectedRef])
    expect(Object.isFrozen(output.images)).toBe(true)
    expect(Object.isFrozen(output.images[0])).toBe(true)
    expect(output.content).not.toContain(PNG_BASE64_RAW)
    expect(JSON.stringify(output)).not.toContain(PNG_BASE64_RAW)
    expect(prompts).toEqual([{ name: 'Demo', executablePaths: ['C:\\fixture\\demo.exe'] }])
    expect(prompts[0]).not.toHaveProperty('actions')

    // Captures are released after each publish; repeated calls do not accumulate pending entries.
    for (let index = 0; index < 4; index += 1) {
      const next = await service.execute(
        'cua_observe',
        { action: 'getScreenshot', appHandle, windowId },
        context,
      )
      expect(next.errorCode, String(index)).toBeUndefined()
      expect(next.images).toHaveLength(1)
      expect(JSON.stringify(next)).not.toContain(PNG_BASE64_RAW)
    }
    expect(pub.calls).toHaveLength(5)
    expect(new Set(kit.state.saved.map((entry) => entry.id)).size).toBe(5)
    for (const method of forbidden) expect(kit.fake.calls(method), method).toHaveLength(0)
    await unmount(scope)
    await runtime.close()
    expect(kit.fake.state.disposeCalls).toBe(1)
  })

  it('rejects unbound, closed, invalid-context and invalid-option screenshots before any native contact', async () => {
    const kit = createScreenshotKit()
    const runtime = createReadOnlyComputerUseRuntime({
      nativeFactory: kit.nativeFactory,
      presentApplicationAccess: async () => true,
    })
    const { service, kit: scope } = await mount(runtime)
    for (const args of [
      { action: 'getScreenshot' },
      { action: 'getScreenshot', appHandle: 'app_x', windowId: 'win_x' },
    ]) {
      const output = await service.execute('cua_observe', args, toolContext('s-unbound'))
      expect(output.errorCode).toBe(CUA_SCREENSHOT_PUBLISH_UNAVAILABLE)
      expect(output.images).toBeUndefined()
      expect(output.outcomeUnknown).toBeUndefined()
      expect(JSON.parse(output.content)).toEqual({
        status: 'error',
        errorCode: CUA_SCREENSHOT_PUBLISH_UNAVAILABLE,
        message: CUA_SCREENSHOT_PUBLISH_UNAVAILABLE_MESSAGE,
      })
    }
    expect(kit.state.factoryCalls).toBe(0)
    expect(kit.fake.state.calls).toHaveLength(0)

    expect(() => runtime.bindImagePublisher(null)).toThrow(TypeError)
    expect(() => runtime.bindImagePublisher({})).toThrow(TypeError)
    expect(() => runtime.bindImagePublisher(async () => [])).not.toThrow()
    const invalidContext = await service.execute(
      'cua_observe',
      { action: 'getScreenshot' },
      { sessionId: '', signal: new AbortController().signal },
    )
    expect(invalidContext.errorCode).toBe('CUA_INVALID_CONTEXT')
    expect(invalidContext.images).toBeUndefined()
    expect(kit.state.factoryCalls).toBe(0)

    const fake = createReadOnlyFakeNative()
    expect(() =>
      createReadOnlyComputerUseRuntime({
        native: fake.native,
        nativeFactory: kit.nativeFactory,
        presentApplicationAccess: async () => true,
      }),
    ).toThrow(/either native or nativeFactory/)
    expect(() =>
      createReadOnlyComputerUseRuntime({
        nativeFactory: 'not-a-function',
        presentApplicationAccess: async () => true,
      }),
    ).toThrow(/nativeFactory/)
    await expect(
      createDesktopComputerUseRuntime({
        nativeFactory: 'not-a-function',
        grants: { load: async () => ({ status: 'missing', decisions: [] }), save: async () => {} },
        presentApplicationDecision: async () => 'deny',
      }),
    ).rejects.toThrow(/nativeFactory/)

    await unmount(scope)
    await runtime.close()
    expect(kit.state.factoryCalls).toBe(0)
    expect(kit.fake.state.disposeCalls).toBe(0)
    expect(() => runtime.bindImagePublisher(async () => [])).toThrow(/closed/i)
    const afterClose = await service.execute(
      'cua_observe',
      { action: 'getScreenshot' },
      toolContext('s-after'),
    )
    expect(afterClose.errorCode).toBe(CUA_SCREENSHOT_PUBLISH_UNAVAILABLE)
    expect(kit.state.factoryCalls).toBe(0)
  })

  it('sanitizes publisher failures and rejects malformed or mismatched InputImage references without images', async () => {
    const kit = createScreenshotKit()
    const runtime = createReadOnlyComputerUseRuntime({
      nativeFactory: kit.nativeFactory,
      presentApplicationAccess: async () => true,
    })
    let mode = 'good'
    let calls = 0
    const secret = 'publisher-secret-' + PNG_BASE64_RAW
    const publisher = async (_sessionId, payloads) => {
      calls += 1
      if (mode === 'reject') throw new Error(secret)
      if (mode === 'sync-throw') throw Object.assign(new Error(secret), { code: 'RAW_SECRET' })
      const bytes = Buffer.from(payloads[0].bytes)
      const good = validRef(bytes)
      switch (mode) {
        case 'empty':
          return []
        case 'two':
          return [good, good]
        case 'not-array':
          return null
        case 'extra-key':
          return [{ ...good, extra: true }]
        case 'bad-sha':
          return [{ ...good, sha256: '0'.repeat(64) }]
        case 'uppercase-sha':
          return [{ ...good, sha256: good.sha256.toUpperCase() }]
        case 'jpeg':
          return [{ ...good, mediaType: 'image/jpeg' }]
        case 'bad-bytes':
          return [{ ...good, bytes: good.bytes + 1 }]
        case 'bad-width':
          return [{ ...good, width: good.width + 1 }]
        case 'bad-name':
          return [{ ...good, name: '../escape.png' }]
        case 'control-name':
          return [{ ...good, name: 'bad\nname.png' }]
        case 'empty-name':
          return [{ ...good, name: '' }]
        default:
          return [{ ...good, name: 'screen.png' }]
      }
    }
    runtime.bindImagePublisher(publisher)
    const { service, kit: scope } = await mount(runtime)
    const context = toolContext('cli-publish')
    const { appHandle, windowId } = await prepareWindow(service, context)
    const baseCalls = calls
    const badModes = [
      'reject',
      'sync-throw',
      'empty',
      'two',
      'not-array',
      'extra-key',
      'bad-sha',
      'uppercase-sha',
      'jpeg',
      'bad-bytes',
      'bad-width',
      'bad-name',
      'control-name',
      'empty-name',
    ]
    for (const bad of badModes) {
      mode = bad
      const before = calls
      const output = await service.execute(
        'cua_observe',
        { action: 'getScreenshot', appHandle, windowId },
        context,
      )
      expect(output.errorCode, bad).toBe(CUA_SCREENSHOT_PUBLISH_FAILED)
      expect(output.images, bad).toBeUndefined()
      expect(JSON.parse(output.content), bad).toEqual({
        status: 'error',
        errorCode: CUA_SCREENSHOT_PUBLISH_FAILED,
        message: CUA_SCREENSHOT_PUBLISH_FAILED_MESSAGE,
      })
      expect(output.content, bad).not.toContain('publisher-secret')
      expect(output.content, bad).not.toContain(PNG_BASE64_RAW)
      expect(output.content, bad).not.toContain('cua-shot-')
      expect(calls, bad).toBe(before + 1)
    }
    expect(calls).toBe(baseCalls + badModes.length)
    // Every failed attempt released its capture; a valid publisher still succeeds afterwards.
    mode = 'good'
    const ok = await service.execute(
      'cua_observe',
      { action: 'getScreenshot', appHandle, windowId },
      context,
    )
    expect(ok.errorCode).toBeUndefined()
    expect(ok.images).toEqual([validRef(PNG_BYTES, { name: 'screen.png' })])
    expect(kit.state.saved).toHaveLength(badModes.length + 1)
    await unmount(scope)
    await runtime.close()
  })

  it('never publishes images for failed observations and cleans captures after native or host errors', async () => {
    let mode = 'ok'
    let previousId
    const kit = createScreenshotKit({
      screenshot: async ({ state }) => {
        if (mode === 'throws') {
          await state.sink(CAPTURE)
          throw new Error('native-secret-' + PNG_BASE64_RAW)
        }
        if (mode === 'forged') {
          return { attachment: 'forged-attachment', width: PNG_WIDTH, height: PNG_HEIGHT }
        }
        if (mode === 'replay') {
          return { attachment: previousId, width: PNG_WIDTH, height: PNG_HEIGHT }
        }
        if (mode === 'mismatched') {
          const id = await state.sink(CAPTURE)
          return { attachment: id, width: PNG_WIDTH + 1, height: PNG_HEIGHT }
        }
        const id = await state.sink(CAPTURE)
        state.saved.push({ id, ...CAPTURE })
        return { attachment: id, width: PNG_WIDTH, height: PNG_HEIGHT }
      },
    })
    const runtime = createReadOnlyComputerUseRuntime({
      nativeFactory: kit.nativeFactory,
      presentApplicationAccess: async () => true,
    })
    const pub = createPublisher()
    runtime.bindImagePublisher(pub.publisher)
    const { service, kit: scope } = await mount(runtime)
    const context = toolContext('cli-errors')
    const { appHandle, windowId } = await prepareWindow(service, context)

    mode = 'throws'
    const providerError = await service.execute(
      'cua_observe',
      { action: 'getScreenshot', appHandle, windowId },
      context,
    )
    expect(providerError.errorCode).toBe('CUA_PROVIDER_ERROR')
    expect(providerError.images).toBeUndefined()
    expect(providerError.content).not.toContain('native-secret')
    expect(providerError.content).not.toContain(PNG_BASE64_RAW)
    expect(pub.calls).toHaveLength(0)

    // The capture staged before the provider error was released; the next screenshot succeeds.
    mode = 'ok'
    const first = await service.execute(
      'cua_observe',
      { action: 'getScreenshot', appHandle, windowId },
      context,
    )
    expect(first.errorCode).toBeUndefined()
    expect(first.images).toHaveLength(1)
    previousId = kit.state.saved[0].id
    expect(pub.calls).toHaveLength(1)

    for (const bad of ['forged', 'replay', 'mismatched']) {
      mode = bad
      const output = await service.execute(
        'cua_observe',
        { action: 'getScreenshot', appHandle, windowId },
        context,
      )
      expect(output.errorCode, bad).toBe(CUA_SCREENSHOT_PUBLISH_FAILED)
      expect(output.images, bad).toBeUndefined()
      expect(output.content, bad).not.toContain('forged-attachment')
      expect(output.content, bad).not.toContain(previousId)
      expect(JSON.parse(output.content), bad).toEqual({
        status: 'error',
        errorCode: CUA_SCREENSHOT_PUBLISH_FAILED,
        message: CUA_SCREENSHOT_PUBLISH_FAILED_MESSAGE,
      })
      expect(pub.calls, bad).toHaveLength(1)
    }

    // Invalid opaque tokens never reach native.screenshot or the publisher.
    const screenshotCalls = kit.fake.calls('screenshot').length
    const invalidHandle = await service.execute(
      'cua_observe',
      { action: 'getScreenshot', appHandle: 'app_forged', windowId: 'win_forged' },
      context,
    )
    expect(invalidHandle.errorCode).toBeDefined()
    expect(invalidHandle.errorCode).not.toBe(CUA_SCREENSHOT_PUBLISH_FAILED)
    expect(invalidHandle.images).toBeUndefined()
    expect(kit.fake.calls('screenshot')).toHaveLength(screenshotCalls)
    expect(pub.calls).toHaveLength(1)

    // Earlier failures released their captures; a final good call still succeeds.
    mode = 'ok'
    const last = await service.execute(
      'cua_observe',
      { action: 'getScreenshot', appHandle, windowId },
      context,
    )
    expect(last.errorCode).toBeUndefined()
    expect(last.images).toHaveLength(1)
    expect(pub.calls).toHaveLength(2)
    for (const method of forbidden) expect(kit.fake.calls(method), method).toHaveLength(0)
    await unmount(scope)
    await runtime.close()
  })

  it('wires the same screenshot pipeline into the Desktop runtime factory with defaultEnabled off', async () => {
    const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-cua-shot-desktop-'))
    onTestFinished(() => scratch.remove())
    const kit = createScreenshotKit()
    let prompts = 0
    const runtime = await createDesktopComputerUseRuntime({
      nativeFactory: kit.nativeFactory,
      grants: path.join(scratch.path, 'grants.json'),
      presentApplicationDecision: async () => {
        prompts += 1
        return 'allow'
      },
    })
    onTestFinished(() => runtime.close().catch(() => {}))
    expect(runtime.toolPackage.defaultEnabled).toBe(false)
    expect(runtime.toolPackage.tools[0].definition.inputSchema.properties.action.enum).toContain(
      'getScreenshot',
    )
    const pub = createPublisher({ name: null })
    runtime.bindImagePublisher(pub.publisher)
    const { service, kit: scope } = await mount(runtime)
    const context = toolContext('desktop-shot')
    const { appHandle, windowId } = await prepareWindow(service, context)
    const output = await service.execute(
      'cua_observe',
      { action: 'getScreenshot', appHandle, windowId },
      context,
    )
    expect(output.errorCode).toBeUndefined()
    expect(output.images).toEqual([validRef(PNG_BYTES)])
    expect(pub.calls).toHaveLength(1)
    expect(pub.calls[0].sessionId).toBe('desktop-shot')
    expect(prompts).toBe(1)
    expect(JSON.stringify(output)).not.toContain(PNG_BASE64_RAW)
    expect(runtime.getGrantStatus()).toBe('missing')
    await unmount(scope)
    await runtime.close()
  })
})
