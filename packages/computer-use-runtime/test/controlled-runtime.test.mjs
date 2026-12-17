import { createHash } from 'node:crypto'
import { mkdtempDisposable, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { NativeError } from '@ih-neo/computer-use'
import { CONTROL_ACTIONS, HOST_ERROR_MESSAGES } from '@ih-neo/computer-use-host'
import {
  COMPUTER_USE_CONTROL_EXTENSION_DESCRIPTION,
  COMPUTER_USE_CONTROL_EXTENSION_ID,
  COMPUTER_USE_CONTROL_EXTENSION_LABEL,
  COMPUTER_USE_CONTROL_EXTENSION_METADATA,
  CUA_SCREENSHOT_PUBLISH_FAILED,
  CUA_SCREENSHOT_PUBLISH_UNAVAILABLE,
  READ_ONLY_OBSERVE_ACTIONS,
  createControlledComputerUseRuntime,
  createDesktopControlledComputerUseRuntime,
  createReadOnlyComputerUseRuntime,
} from '../src/index.ts'
import {
  PNG_BASE64,
  PNG_HEIGHT,
  PNG_WIDTH,
  createControlledFakeNative,
  createTestClock,
  makeScope,
  toolContext,
} from './helpers.mjs'

const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64')
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
const RAW_HANDLE = 'raw-provider-app-handle-DO-NOT-EXPOSE'
const RAW_WINDOW = 'raw-provider-window-1'
// cua_control pointer actions accept window-local coordinates only. After an
// accessibility observation, relative 0..999 targets resolve against the
// fake window's 1000x500 size.
const COORD_TARGET = Object.freeze({ x: 500, y: 500, relative: true })
const COORD_POINT = Object.freeze({ x: 500, y: 250 })
const DRAG_FROM_TARGET = Object.freeze({ x: 100, y: 100, relative: true })
const DRAG_TO_TARGET = Object.freeze({ x: 900, y: 800, relative: true })
const DRAG_FROM_POINT = Object.freeze({ x: 100, y: 50 })
const DRAG_TO_POINT = Object.freeze({ x: 900, y: 400 })

async function scratch() {
  const directory = await mkdtempDisposable(path.join(tmpdir(), 'neo-cua-control-'))
  onTestFinished(() => directory.remove())
  return directory.path
}

function makeRuntime(overrides = {}) {
  const fake = overrides.fake ?? createControlledFakeNative(overrides.fakeOptions)
  const clock = overrides.clock ?? createTestClock()
  const appPrompts = []
  const systemPrompts = []
  const appReply = overrides.appReply ?? true
  let systemAnswers = [...(overrides.systemAnswers ?? ['granted'])]
  const presentApplicationAccess =
    overrides.presentApplicationAccess ??
    (async (info) => {
      appPrompts.push(info)
      if (appReply instanceof Error) throw appReply
      return typeof appReply === 'function' ? appReply(info) : appReply
    })
  const presentSystemInputAccess =
    overrides.presentSystemInputAccess ??
    (async (info) => {
      systemPrompts.push(info)
      const next = systemAnswers.length > 0 ? systemAnswers.shift() : 'granted'
      if (next instanceof Error) throw next
      return next
    })
  const runtime = createControlledComputerUseRuntime({
    native: fake.native,
    presentApplicationAccess,
    presentSystemInputAccess,
    now: clock.now,
    sleep: clock.sleep,
    ...(overrides.runtimeOptions ?? {}),
  })
  return {
    fake,
    clock,
    runtime,
    appPrompts,
    systemPrompts,
    setSystemAnswers(answers) {
      systemAnswers = [...answers]
    },
  }
}

async function mount(runtime) {
  const kit = makeScope()
  return runtime.toolPackage.mount(kit.scope).then((service) => ({ service, kit }))
}

async function unmount(kit) {
  await Promise.all(kit.disposers.map((release) => release()))
}

function parse(output) {
  return JSON.parse(output.content)
}

const observe = (service, args, context) => service.execute('cua_observe', args, context)
const control = (service, args, context) => service.execute('cua_control', args, context)

async function prepare(service, context) {
  const appOutput = await observe(service, { action: 'getApp', selector: 'Demo' }, context)
  expect(appOutput.errorCode).toBeUndefined()
  const app = parse(appOutput)
  const windowsOutput = await observe(service, { action: 'listWindows', appHandle: app.appHandle }, context)
  expect(windowsOutput.errorCode).toBeUndefined()
  const windowId = parse(windowsOutput)[0].windowId
  const treeOutput = await observe(
    service,
    { action: 'getAccessibilityTree', appHandle: app.appHandle, windowId },
    context,
  )
  expect(treeOutput.errorCode).toBeUndefined()
  return { appHandle: app.appHandle, windowId }
}

function expectDispatched(output, action, result = { dispatched: true }) {
  expect(output.errorCode).toBeUndefined()
  expect(output.outcomeUnknown).toBeUndefined()
  expect(parse(output)).toEqual({ status: 'dispatched', action, result })
}

describe('controlled runtime construction and tool surface', () => {
  it('creates lazily with exactly observe and single-action control metadata', async () => {
    const { fake, runtime, appPrompts, systemPrompts } = makeRuntime()
    expect(runtime.enabled).toBe(true)
    expect(runtime.mode).toBe('control')
    expect(fake.state.calls).toHaveLength(0)
    expect(appPrompts).toHaveLength(0)
    expect(systemPrompts).toHaveLength(0)

    expect(runtime.toolPackage.id).toBe('computer-use-control')
    expect(runtime.toolPackage.workspaceExtension).toBe(false)
    expect(runtime.toolPackage.defaultEnabled).toBeUndefined()
    expect(runtime.toolPackage.label).toBe(COMPUTER_USE_CONTROL_EXTENSION_LABEL)
    expect(runtime.toolPackage.description).toBe(COMPUTER_USE_CONTROL_EXTENSION_DESCRIPTION)
    expect(runtime.toolPackage.tools).toHaveLength(2)
    const [observeTool, controlTool] = runtime.toolPackage.tools
    expect(observeTool.definition.name).toBe('cua_observe')
    expect(observeTool.effect).toBe('read')
    expect(observeTool.confirmEachCall).toBeUndefined()
    expect(observeTool.requiresLiveAdmission).toBe(true)
    expect(observeTool.definition.inputSchema.properties.action.enum).toEqual([...READ_ONLY_OBSERVE_ACTIONS])
    expect(observeTool.definition.description).toContain('getScreenshot')
    expect(observeTool.definition.description).toContain('screen contents may be sensitive')

    expect(controlTool.definition.name).toBe('cua_control')
    expect(controlTool.effect).toBe('execute')
    expect(controlTool.confirmEachCall).toBe(true)
    expect(controlTool.requiresLiveAdmission).toBe(true)
    expect(controlTool.timeoutMs).toBeUndefined()
    expect(controlTool.requiredApprovalPolicy).toBeUndefined()
    expect(controlTool.definition.inputSchema.properties.action.enum).toEqual([...CONTROL_ACTIONS])
    expect(controlTool.definition.inputSchema.additionalProperties).toBe(false)
    expect(controlTool.definition.inputSchema.required).toEqual(['action'])
    expect(controlTool.definition.inputSchema.properties).not.toHaveProperty('useSystemInput')
    for (const pointerField of ['target', 'from', 'to']) {
      const pointerSchema = controlTool.definition.inputSchema.properties[pointerField]
      expect(pointerSchema).toMatchObject({
        type: 'object',
        required: ['x', 'y'],
        additionalProperties: false,
      })
      expect(pointerSchema.oneOf, pointerField).toBeUndefined()
      expect(pointerSchema.properties, pointerField).not.toHaveProperty('elementId')
    }
    expect(controlTool.definition.description).toContain('actionName')
    expect(controlTool.definition.description).toContain('ONE action')
    expect(controlTool.definition.description).toContain('window-local coordinate objects')
    expect(controlTool.definition.description).toContain('elementId is not accepted for pointer actions')
    for (const excluded of ['launch', 'toggleMouse', 'sendKeyEvent', 'paste']) {
      expect(controlTool.definition.inputSchema.properties.action.enum).not.toContain(excluded)
    }

    const { service, kit } = await mount(runtime)
    expect(fake.state.calls).toHaveLength(0)
    expect(appPrompts).toHaveLength(0)
    expect(systemPrompts).toHaveLength(0)
    await unmount(kit)
    await runtime.close()
    await runtime.close()
    expect(fake.state.disposeCalls).toBe(1)
  })

  it('validates controlled options and builds the default Windows provider without starting it', async () => {
    const fake = createControlledFakeNative()
    expect(() => createControlledComputerUseRuntime()).toThrow(TypeError)
    expect(() => createControlledComputerUseRuntime(null)).toThrow(TypeError)
    expect(() =>
      createControlledComputerUseRuntime({
        native: fake.native,
        presentSystemInputAccess: async () => 'granted',
      }),
    ).toThrow(/presentApplicationAccess/)
    expect(() =>
      createControlledComputerUseRuntime({
        native: fake.native,
        presentApplicationAccess: async () => true,
      }),
    ).toThrow(/presentSystemInputAccess/)
    expect(() =>
      createControlledComputerUseRuntime({
        native: {},
        presentApplicationAccess: async () => true,
        presentSystemInputAccess: async () => 'granted',
      }),
    ).toThrow(/NativeCuaPort/)
    expect(() =>
      createControlledComputerUseRuntime({
        native: fake.native,
        nativeFactory: () => fake.native,
        presentApplicationAccess: async () => true,
        presentSystemInputAccess: async () => 'granted',
      }),
    ).toThrow(/either native or nativeFactory/)
    for (const bad of [{ now: 1 }, { sleep: 'later' }, { inputGate: {} }]) {
      expect(() =>
        createControlledComputerUseRuntime({
          native: fake.native,
          presentApplicationAccess: async () => true,
          presentSystemInputAccess: async () => 'granted',
          ...bad,
        }),
      ).toThrow(TypeError)
    }
    const lazy = createControlledComputerUseRuntime({
      presentApplicationAccess: async () => true,
      presentSystemInputAccess: async () => 'denied',
    })
    expect(lazy.mode).toBe('control')
    expect(lazy.toolPackage.tools.map((tool) => tool.definition.name)).toEqual(['cua_observe', 'cua_control'])
    await expect(lazy.close()).resolves.toBeUndefined()
    await expect(lazy.close()).resolves.toBeUndefined()
  })
})

describe('controlled observe capability and screenshot publication', () => {
  it('reports controlled capabilities and keeps observe read-only: no system prompt or input native calls', async () => {
    const { fake, runtime, systemPrompts } = makeRuntime()
    const { service, kit } = await mount(runtime)
    const context = toolContext('observe-session')
    const capabilities = parse(await observe(service, { action: 'getCapabilities' }, context))
    expect(capabilities).toMatchObject({ available: true, systemInput: true, sessionLocked: false })
    expect(capabilities.methods).toEqual(expect.arrayContaining(['click', 'mouseMove', 'invoke', 'activate', 'show']))

    const apps = parse(await observe(service, { action: 'listApps' }, context))
    expect(apps.map((app) => app.name)).toEqual(['Demo', 'Notes'])
    const found = parse(await observe(service, { action: 'findApps', query: 'dem' }, context))
    expect(found.map((app) => app.name)).toEqual(['Demo'])
    const { appHandle, windowId } = await prepare(service, context)
    expect(appHandle).toMatch(/^app_/)
    expect(windowId).toMatch(/^win_/)
    const tree = parse(
      await observe(service, { action: 'getAccessibilityTree', appHandle, windowId }, context),
    )
    expect(tree.nodes[0]).toEqual({ id: 'el-1', role: 'button', name: 'Save' })
    expect(systemPrompts).toHaveLength(0)
    for (const method of ['dispatch', 'activate', 'show', 'launchApp', 'screenshot']) {
      expect(fake.calls(method), method).toHaveLength(0)
    }
    // Reads still sample nothing through the quiet gate.
    expect(fake.calls('getInputActivity')).toHaveLength(0)
    await unmount(kit)
    await runtime.close()
  })

  it('publishes screenshots through the same bounded pipeline in controlled mode', async () => {
    const fake = createControlledFakeNative()
    const factoryCalls = []
    const runtime = createControlledComputerUseRuntime({
      nativeFactory: (saveAttachment) => {
        factoryCalls.push(typeof saveAttachment)
        fake.state.screenshotSink = saveAttachment
        return fake.native
      },
      presentApplicationAccess: async () => true,
      presentSystemInputAccess: async () => 'granted',
    })
    const published = []
    runtime.bindImagePublisher(async (sessionId, payloads, signal) => {
      published.push({ sessionId, payloads, signal })
      const bytes = Buffer.from(payloads[0].bytes)
      return [
        {
          sha256: sha256(bytes),
          mediaType: 'image/png',
          bytes: bytes.byteLength,
          width: PNG_WIDTH,
          height: PNG_HEIGHT,
          name: 'controlled.png',
        },
      ]
    })
    expect(factoryCalls).toHaveLength(0)
    const { service, kit } = await mount(runtime)
    const context = toolContext('shot-session')
    const { appHandle, windowId } = await prepare(service, context)
    const shot = await observe(service, { action: 'getScreenshot', appHandle, windowId }, context)
    expect(shot.errorCode).toBeUndefined()
    expect(shot.images).toHaveLength(1)
    expect(shot.images[0]).toMatchObject({ mediaType: 'image/png', width: PNG_WIDTH, height: PNG_HEIGHT, name: 'controlled.png' })
    expect(parse(shot).attachment).not.toBe('must-not-be-returned')
    expect(published).toHaveLength(1)
    expect(published[0].sessionId).toBe('shot-session')
    expect(Buffer.from(published[0].payloads[0].bytes).equals(PNG_BYTES)).toBe(true)
    expect(fake.state.calls.some((call) => ['dispatch', 'activate', 'show'].includes(call.method))).toBe(false)
    await unmount(kit)
    await runtime.close()
  })

  it('fails closed without a bound publisher or when publishing fails in controlled mode', async () => {
    const { fake, runtime } = makeRuntime()
    const { service, kit } = await mount(runtime)
    const context = toolContext('shot-fail')
    const { appHandle, windowId } = await prepare(service, context)
    const before = fake.state.calls.length
    const unbound = await observe(service, { action: 'getScreenshot', appHandle, windowId }, context)
    expect(unbound.errorCode).toBe(CUA_SCREENSHOT_PUBLISH_UNAVAILABLE)
    expect(fake.state.calls.length).toBe(before)
    runtime.bindImagePublisher(async () => [])
    fake.state.screenshotSink = async () => 'host-minted-id'
    const failed = await observe(service, { action: 'getScreenshot', appHandle, windowId }, context)
    expect(failed.errorCode).toBe(CUA_SCREENSHOT_PUBLISH_FAILED)
    expect(failed.images).toBeUndefined()
    await unmount(kit)
    await runtime.close()
  })

  it('rejects element-targeted pointer actions before opening a session or contacting native', async () => {
    const { fake, runtime, appPrompts, systemPrompts } = makeRuntime()
    const { service, kit } = await mount(runtime)
    const context = toolContext('pointer-element-reject')
    const base = { appHandle: 'app_x', windowId: 'win_x' }
    for (const args of [
      { action: 'click', ...base, target: { elementId: 'el-1' } },
      { action: 'mouseMove', ...base, target: { elementId: 'el-1' } },
      { action: 'scroll', ...base, target: { elementId: 'el-1' }, delta: { x: 0, y: -120 } },
      { action: 'drag', ...base, from: { elementId: 'el-1' }, to: { x: 2, y: 2 } },
      { action: 'drag', ...base, from: { x: 1, y: 1 }, to: { elementId: 'el-2' } },
    ]) {
      const output = await control(service, args, context)
      expect(output.errorCode, JSON.stringify(args)).toBe('INVALID_ARGUMENT')
      expect(output.outcomeUnknown, JSON.stringify(args)).toBeUndefined()
      expect(parse(output)).toMatchObject({ status: 'error', errorCode: 'INVALID_ARGUMENT' })
    }
    expect(fake.state.calls).toHaveLength(0)
    expect(appPrompts).toHaveLength(0)
    expect(systemPrompts).toHaveLength(0)

    // Coordinate pointer actions and element-targeted UIA actions remain available.
    const validContext = toolContext('pointer-element-reject-valid')
    const { appHandle, windowId } = await prepare(service, validContext)
    const clicked = await control(service, { action: 'click', appHandle, windowId, target: COORD_TARGET }, validContext)
    expectDispatched(clicked, 'click')
    expect(fake.calls('dispatch')[0].args[2]).toEqual({
      method: 'click',
      target: { ...COORD_POINT },
      button: 'left',
      count: 1,
      modifiers: [],
      holdMs: 0,
      useSystemInput: true,
    })
    expectDispatched(await control(service, { action: 'invoke', elementId: 'el-1' }, validContext), 'invoke')
    await unmount(kit)
    await runtime.close()
  })
})

describe('controlled action routing', () => {
  it('routes every closed action through the guarded session API with forced system input', async () => {
    const { fake, runtime, systemPrompts, clock } = makeRuntime()
    const { service, kit } = await mount(runtime)
    const context = toolContext('route-session')
    const { appHandle, windowId } = await prepare(service, context)
    const base = { appHandle, windowId }

    expectDispatched(await control(service, { action: 'mouseMove', ...base, target: COORD_TARGET }, context), 'mouseMove')
    expectDispatched(
      await control(
        service,
        { action: 'click', ...base, target: COORD_TARGET, button: 'right', count: 2, modifiers: ['ctrl'], holdMs: 10 },
        context,
      ),
      'click',
    )
    expectDispatched(
      await control(service, { action: 'drag', ...base, from: DRAG_FROM_TARGET, to: DRAG_TO_TARGET, modifiers: ['win'] }, context),
      'drag',
    )
    expectDispatched(await control(service, { action: 'pressKey', ...base, key: 'a', modifiers: ['ctrl'] }, context), 'pressKey')
    expectDispatched(await control(service, { action: 'typeText', ...base, text: 'hello' }, context), 'typeText')
    expectDispatched(
      await control(service, { action: 'scroll', ...base, target: COORD_TARGET, delta: { x: 0, y: -120 } }, context),
      'scroll',
    )
    expectDispatched(await control(service, { action: 'invoke', elementId: 'el-2' }, context), 'invoke')
    expectDispatched(
      await control(service, { action: 'performAction', elementId: 'el-1', actionName: 'toggle', actionArguments: { on: true } }, context),
      'performAction',
    )
    expectDispatched(await control(service, { action: 'setValue', elementId: 'el-1', value: 'hello world' }, context), 'setValue')
    expectDispatched(
      await control(service, { action: 'selectText', elementId: 'el-1', text: 'hello', mode: 'after' }, context),
      'selectText',
    )
    expectDispatched(await control(service, { action: 'activate', ...base }, context), 'activate')
    expectDispatched(await control(service, { action: 'show', appHandle }, context), 'show')

    // One session-level system-input prompt for every sensitive action above.
    expect(systemPrompts).toHaveLength(1)
    expect(systemPrompts[0]).toMatchObject({ sessionId: 'route-session' })
    expect(Object.keys(systemPrompts[0]).sort()).toEqual(['requestId', 'sessionId'])
    expect(systemPrompts[0].requestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(Object.isFrozen(systemPrompts[0])).toBe(true)
    expect(JSON.stringify(systemPrompts)).not.toContain(RAW_HANDLE)

    const dispatches = fake.calls('dispatch')
    expect(dispatches).toHaveLength(10)
    for (const call of dispatches) expect(call.args.slice(0, 2)).toEqual([RAW_HANDLE, RAW_WINDOW])
    expect(dispatches[0].args[2]).toEqual({ method: 'mouseMove', target: { ...COORD_POINT }, useSystemInput: true })
    expect(dispatches[1].args[2]).toEqual({
      method: 'click',
      target: { ...COORD_POINT },
      button: 'right',
      count: 2,
      modifiers: ['ctrl'],
      holdMs: 10,
      useSystemInput: true,
    })
    expect(dispatches[2].args[2]).toEqual({
      method: 'drag',
      from: { ...DRAG_FROM_POINT },
      to: { ...DRAG_TO_POINT },
      button: 'left',
      modifiers: ['win'],
      useSystemInput: true,
    })
    expect(dispatches[3].args[2]).toEqual({ method: 'pressKey', key: 'a', modifiers: ['ctrl'], useSystemInput: true })
    expect(dispatches[4].args[2]).toEqual({ method: 'typeText', text: 'hello' })
    expect(dispatches[5].args[2]).toEqual({
      method: 'scroll',
      target: { ...COORD_POINT },
      delta: { x: 0, y: -120 },
    })
    expect(dispatches[6].args[2]).toEqual({ method: 'invoke', elementId: 'el-2' })
    expect(dispatches[7].args[2]).toEqual({
      method: 'performAction',
      elementId: 'el-1',
      action: 'toggle',
      actionArguments: { on: true },
    })
    expect(dispatches[8].args[2]).toEqual({ method: 'setValue', elementId: 'el-1', value: 'hello world' })
    expect(dispatches[9].args[2]).toEqual({
      method: 'selectText',
      elementId: 'el-1',
      text: 'hello',
      mode: 'after',
    })
    expect(fake.calls('activate')).toEqual([{ method: 'activate', args: [RAW_HANDLE, RAW_WINDOW] }])
    expect(fake.calls('show')).toEqual([{ method: 'show', args: [RAW_HANDLE, undefined] }])
    // Every sensitive action sampled the read-only activity feed through the gate; idle proceeded without sleeping.
    expect(fake.calls('getInputActivity').length).toBeGreaterThanOrEqual(12)
    expect(clock.sleeps).toEqual([])
    // No excluded raw operations exist on the controlled surface.
    expect(fake.calls('launchApp')).toHaveLength(0)
    await unmount(kit)
    await runtime.close()
  })

  it('rejects useSystemInput true/false, malformed arguments and unknown tools/actions before any session or native work', async () => {
    const { fake, runtime, appPrompts, systemPrompts } = makeRuntime()
    const { service, kit } = await mount(runtime)
    const context = toolContext('invalid-session')
    const base = { appHandle: 'app_x', windowId: 'win_x', target: { x: 1, y: 1 } }

    for (const name of ['cua_click', 'cua_type_text', 'cua_press_key', 'cua_scroll', 'cua_launch', 'read_file', '']) {
      const output = await service.execute(name, { action: 'click', ...base }, context)
      expect(output.errorCode, name).toBe('CUA_UNKNOWN_TOOL')
      expect(output.outcomeUnknown, name).toBeUndefined()
      expect(parse(output)).toMatchObject({ status: 'error', errorCode: 'CUA_UNKNOWN_TOOL' })
    }
    for (const value of [false, true]) {
      for (const action of ['click', 'mouseMove', 'drag', 'pressKey', 'typeText', 'scroll']) {
        const args = {
          action,
          ...base,
          ...(action === 'drag' ? { from: { x: 1, y: 1 }, to: { x: 2, y: 2 } } : {}),
          ...(action === 'pressKey' ? { key: 'a' } : {}),
          ...(action === 'typeText' ? { text: 'hi' } : {}),
          ...(action === 'scroll' ? { delta: { x: 0, y: -120 } } : {}),
          useSystemInput: value,
        }
        const output = await control(service, args, context)
        expect(output.errorCode, action + ':' + value).toBe('INVALID_ARGUMENT')
        expect(output.outcomeUnknown, action + ':' + value).toBeUndefined()
        expect(parse(output)).toMatchObject({ status: 'error', errorCode: 'INVALID_ARGUMENT' })
      }
    }
    const invalidCalls = [
      {},
      null,
      [],
      { action: 'launch', appHandle: 'app_x' },
      { action: 'toggleMouse', button: 'left', direction: 'down' },
      { action: 'sendKeyEvent', key: 'a', direction: 'down' },
      { action: 'paste', text: 'x' },
      { action: 'observe' },
      { action: 'click', ...base, target: { x: NaN, y: 1 } },
      { action: 'click', ...base, target: { x: Infinity, y: 1 } },
      { action: 'click', ...base, target: { x: -1, y: 1 } },
      { action: 'click', ...base, target: { x: 1.5, y: 1, relative: true } },
      { action: 'click', ...base, target: { x: 70000, y: 1 } },
      { action: 'click', ...base, target: { elementId: 'el-1', x: 1, y: 1 } },
      { action: 'click', ...base, target: { elementId: 'el-1' } },
      { action: 'mouseMove', ...base, target: { elementId: 'el-1' } },
      { action: 'scroll', ...base, target: { elementId: 'el-1' }, delta: { x: 0, y: -120 } },
      { action: 'drag', ...base, from: { elementId: 'el-1' }, to: { x: 2, y: 2 } },
      { action: 'drag', ...base, from: { x: 1, y: 1 }, to: { elementId: 'el-2' } },
      { action: 'click', ...base, button: 'back' },
      { action: 'click', ...base, count: 3 },
      { action: 'click', ...base, modifiers: ['meta'] },
      { action: 'click', ...base, holdMs: -1 },
      { action: 'click', ...base, holdMs: 5001 },
      { action: 'click', ...base, holdMs: 1.5 },
      { action: 'click', appHandle: 'app_x', windowId: 'win_x' },
      { action: 'click', ...base, extra: true },
      { action: 'mouseMove', ...base, useSystemInput: true },
      { action: 'drag', ...base, from: { x: 1, y: 1 } },
      { action: 'drag', ...base, from: { x: 1, y: 1 }, to: { x: 2, y: 2 }, button: 'none' },
      { action: 'pressKey', ...base, key: 'a', modifiers: ['win'] },
      { action: 'pressKey', ...base, key: '' },
      { action: 'pressKey', ...base, key: 'a'.repeat(65) },
      { action: 'typeText', ...base, text: '' },
      { action: 'typeText', ...base, text: 'x'.repeat(4097) },
      { action: 'typeText', ...base, text: 5 },
      { action: 'scroll', ...base, delta: { x: 0, y: 0 } },
      { action: 'scroll', ...base, delta: { x: NaN, y: 1 } },
      { action: 'scroll', ...base, delta: { x: 0, y: 12001 } },
      { action: 'scroll', ...base, delta: { x: 0, y: -120, z: 1 } },
      { action: 'invoke', elementId: '' },
      { action: 'invoke', elementId: 'x'.repeat(257) },
      { action: 'invoke', elementId: 'el-1', extra: true },
      { action: 'invoke' },
      { action: 'performAction', elementId: 'el-1' },
      { action: 'performAction', elementId: 'el-1', actionName: '' },
      { action: 'performAction', elementId: 'el-1', actionName: 'x'.repeat(129) },
      { action: 'performAction', elementId: 'el-1', actionName: 'toggle', actionArguments: [] },
      { action: 'performAction', elementId: 'el-1', actionName: 'toggle', actionArguments: { bad: () => {} } },
      { action: 'setValue', elementId: 'el-1' },
      { action: 'setValue', elementId: 'el-1', value: 'x'.repeat(4097) },
      { action: 'setValue', elementId: 'el-1', value: 5 },
      { action: 'selectText', elementId: 'el-1', text: '' },
      { action: 'selectText', elementId: 'el-1', text: 'x', mode: 'around' },
      { action: 'activate' },
      { action: 'activate', appHandle: 'app_x', windowId: 5 },
      { action: 'show', appHandle: '' },
      { action: 'show', appHandle: 'app_x', extra: true },
    ]
    for (const args of invalidCalls) {
      const output = await control(service, args, context)
      expect(output.errorCode, JSON.stringify(args)).toBe('INVALID_ARGUMENT')
      expect(output.outcomeUnknown, JSON.stringify(args)).toBeUndefined()
      expect(parse(output).status, JSON.stringify(args)).toBe('error')
    }
    // Observe action remains strictly read-only even on the controlled package.
    for (const args of [{ action: 'click' }, { action: 'getApp' }]) {
      const output = await observe(service, args, context)
      expect(output.errorCode, JSON.stringify(args)).toBe('INVALID_ARGUMENT')
    }
    const badContext = await control(service, { action: 'listApps' }, { sessionId: '' })
    expect(badContext.errorCode).toBe('INVALID_ARGUMENT')
    const noContext = await control(service, { action: 'invoke', elementId: 'el-1' }, null)
    expect(noContext.errorCode).toBe('CUA_INVALID_CONTEXT')

    expect(fake.state.calls).toHaveLength(0)
    expect(appPrompts).toHaveLength(0)
    expect(systemPrompts).toHaveLength(0)

    // Valid calls after all rejections still work and return the documented dispatched envelope.
    const validContext = toolContext('valid-after-invalid')
    const validHandles = await prepare(service, validContext)
    const valid = await control(
      service,
      { action: 'click', ...validHandles, target: COORD_TARGET },
      validContext,
    )
    expect(valid.errorCode).toBeUndefined()
    expect(parse(valid)).toEqual({
      status: 'dispatched',
      action: 'click',
      result: { dispatched: true },
    })
    await unmount(kit)
    await runtime.close()
  })
})

describe('system-input consent and token validation through tools', () => {
  it.each([
    ['denied', 'denied', 'SYSTEM_INPUT_DENIED'],
    ['dismissed', 'dismissed', 'SYSTEM_INPUT_DENIED'],
    ['thrown', new Error('SYSTEM-PRESENTER-SECRET'), 'SYSTEM_INPUT_DENIED'],
    ['allow literal', 'allow', 'SYSTEM_INPUT_DENIED'],
    ['boolean true', true, 'SYSTEM_INPUT_DENIED'],
    ['undefined', undefined, 'SYSTEM_INPUT_DENIED'],
  ])('treats %s system approval as a sticky denial with zero native input', async (_label, answer, code) => {
    let calls = 0
    const { fake, runtime, systemPrompts } = makeRuntime({
      presentSystemInputAccess: async (info) => {
        systemPrompts.push(info)
        calls += 1
        return answer
      },
    })
    const { service, kit } = await mount(runtime)
    const context = toolContext('deny-session')
    const { appHandle, windowId } = await prepare(service, context)
    const before = fake.state.calls.length
    for (const args of [
      { action: 'click', appHandle, windowId, target: COORD_TARGET },
      { action: 'invoke', elementId: 'el-1' },
      { action: 'activate', appHandle, windowId },
      { action: 'show', appHandle },
    ]) {
      const output = await control(service, args, context)
      expect(output.errorCode).toBe(code)
      expect(output.outcomeUnknown).toBeUndefined()
      expect(parse(output)).toMatchObject({ status: 'error', errorCode: code })
      expect(output.content).not.toContain('SYSTEM-PRESENTER-SECRET')
    }
    expect(systemPrompts).toHaveLength(1)
    expect(calls).toBe(1)
    expect(fake.state.calls.slice(before).some((call) => ['dispatch', 'activate', 'show'].includes(call.method))).toBe(false)
    await unmount(kit)
    await runtime.close()
  })

  it('asks once per session for granted system input and returns sanitized errors for unknown/stale tokens', async () => {
    const { fake, runtime, systemPrompts } = makeRuntime({ systemAnswers: ['granted'] })
    const { service, kit } = await mount(runtime)
    const context = toolContext('granted-session')
    // Stale element before any observation is rejected before the system prompt.
    const staleBefore = await control(service, { action: 'invoke', elementId: 'el-1' }, context)
    expect(staleBefore.errorCode).toBe('STALE_SNAPSHOT')
    expect(systemPrompts).toHaveLength(0)
    const { appHandle, windowId } = await prepare(service, context)
    const unknownHandle = await control(service, { action: 'click', appHandle: 'app_unknown', windowId, target: COORD_TARGET }, context)
    expect(unknownHandle.errorCode).toBe('CUA_INVALID_HANDLE')
    const unknownWindow = await control(service, { action: 'activate', appHandle, windowId: 'win_unknown' }, context)
    expect(unknownWindow.errorCode).toBe('CUA_INVALID_HANDLE')
    expect(systemPrompts).toHaveLength(0)
    expect(fake.calls('dispatch')).toHaveLength(0)
    expect(fake.calls('activate')).toHaveLength(0)

    expectDispatched(await control(service, { action: 'invoke', elementId: 'el-1' }, context), 'invoke')
    expect(systemPrompts).toHaveLength(1)
    expectDispatched(await control(service, { action: 'click', appHandle, windowId, target: COORD_TARGET }, context), 'click')
    expect(systemPrompts).toHaveLength(1)

    // Tokens are session-scoped; a second session cannot reuse them.
    const otherContext = toolContext('other-session')
    const foreign = await control(service, { action: 'click', appHandle, windowId, target: COORD_TARGET }, otherContext)
    expect(foreign.errorCode).toBe('CUA_INVALID_HANDLE')
    expect(foreign.outcomeUnknown).toBeUndefined()
    expect(systemPrompts).toHaveLength(1)
    expect(JSON.stringify(foreign)).not.toContain(RAW_HANDLE)
    expect(JSON.stringify(foreign)).not.toContain(RAW_WINDOW)

    // A new observation without el-1 makes it stale with zero further native dispatch.
    fake.state.snapshot = { nodes: [{ id: 'el-9', role: 'button', name: 'New' }] }
    await observe(service, { action: 'getAccessibilityTree', appHandle, windowId }, context)
    const dispatchBefore = fake.calls('dispatch').length
    const stale = await control(service, { action: 'setValue', elementId: 'el-1', value: 'old' }, context)
    expect(stale.errorCode).toBe('STALE_SNAPSHOT')
    expect(stale.outcomeUnknown).toBeUndefined()
    expect(fake.calls('dispatch')).toHaveLength(dispatchBefore)
    expectDispatched(await control(service, { action: 'invoke', elementId: 'el-9' }, context), 'invoke')
    await unmount(kit)
    await runtime.close()
  })
})

describe('quiet-input gate policy for controlled actions', () => {
  it('waits for recent pointer activity (events all), then dispatches after the quiet interval', async () => {
    const clock = createTestClock(100_000)
    const { fake, runtime, systemPrompts } = makeRuntime({ clock })
    const start = clock.now()
    fake.state.activity = () => ({ pointerAt: start - 100 })
    const { service, kit } = await mount(runtime)
    const context = toolContext('quiet-wait')
    const { appHandle, windowId } = await prepare(service, context)
    const output = await control(
      service,
      { action: 'click', appHandle, windowId, target: COORD_TARGET },
      context,
    )
    expectDispatched(output, 'click')
    expect(clock.sleeps).toEqual([400])
    expect(fake.calls('getInputActivity')).toHaveLength(2)
    expect(fake.calls('dispatch')).toHaveLength(1)
    expect(systemPrompts).toHaveLength(1)
    await unmount(kit)
    await runtime.close()
  })

  it('proceeds immediately on an idle desktop without sleeping', async () => {
    const clock = createTestClock()
    const { fake, runtime } = makeRuntime({ clock })
    const { service, kit } = await mount(runtime)
    const context = toolContext('idle-session')
    const { appHandle, windowId } = await prepare(service, context)
    const output = await control(
      service,
      { action: 'typeText', appHandle, windowId, text: 'hello' },
      context,
    )
    expectDispatched(output, 'typeText')
    expect(clock.sleeps).toEqual([])
    expect(fake.calls('getInputActivity')).toHaveLength(1)
    expect(fake.calls('dispatch')).toHaveLength(1)
    await unmount(kit)
    await runtime.close()
  })

  it('refuses continuous user activity as retryable USER_ACTIVE with zero native input, then proceeds when idle', async () => {
    const clock = createTestClock(50_000)
    const { fake, runtime, systemPrompts } = makeRuntime({ clock })
    fake.state.activity = () => ({ keyboardAt: clock.now() - 10 })
    const { service, kit } = await mount(runtime)
    const context = toolContext('busy-session')
    const { appHandle, windowId } = await prepare(service, context)
    const refused = await control(
      service,
      { action: 'click', appHandle, windowId, target: COORD_TARGET },
      context,
    )
    expect(refused.errorCode).toBe('USER_ACTIVE')
    expect(refused.outcomeUnknown).toBeUndefined()
    expect(parse(refused)).toMatchObject({ status: 'error', errorCode: 'USER_ACTIVE' })
    expect(clock.sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(2000)
    expect(fake.calls('dispatch')).toHaveLength(0)
    expect(fake.calls('activate')).toHaveLength(0)
    expect(systemPrompts).toHaveLength(1)

    // Retry after the operator becomes idle: no second session prompt, action dispatches.
    fake.state.activity = {}
    const retried = await control(
      service,
      { action: 'click', appHandle, windowId, target: COORD_TARGET },
      context,
    )
    expectDispatched(retried, 'click')
    expect(fake.calls('dispatch')).toHaveLength(1)
    expect(systemPrompts).toHaveLength(1)
    await unmount(kit)
    await runtime.close()
  })

  it('fails closed with INPUT_GAP_TIMEOUT when the native activity sampler is missing or throws', async () => {
    for (const mode of ['missing', 'throws']) {
      const clock = createTestClock(70_000)
      const fake = createControlledFakeNative({ withActivity: mode !== 'missing' })
      if (mode === 'throws') fake.state.activityUnavailable = true
      const { runtime } = makeRuntime({ fake, clock })
      const { service, kit } = await mount(runtime)
      const context = toolContext('no-sampler-' + mode)
      const { appHandle, windowId } = await prepare(service, context)
      const output = await control(
        service,
        { action: 'invoke', elementId: 'el-1' },
        context,
      )
      expect(output.errorCode, mode).toBe('INPUT_GAP_TIMEOUT')
      expect(output.outcomeUnknown, mode).toBeUndefined()
      expect(parse(output)).toMatchObject({ status: 'error', errorCode: 'INPUT_GAP_TIMEOUT' })
      expect(clock.sleeps).toEqual([2000])
      expect(fake.calls('dispatch')).toHaveLength(0)
      expect(fake.calls('activate')).toHaveLength(0)
      if (mode === 'throws') expect(JSON.stringify(output)).not.toContain('activity-secret')
      await unmount(kit)
      await runtime.close()
    }
  })

  it('honors an injected deterministic inputGate seam before dispatch', async () => {
    const fake = createControlledFakeNative()
    const requests = []
    const runtime = createControlledComputerUseRuntime({
      native: fake.native,
      presentApplicationAccess: async () => true,
      presentSystemInputAccess: async () => 'granted',
      inputGate: {
        beforeInput: async (request) => {
          requests.push(request)
          return 'USER_ACTIVE'
        },
      },
    })
    const { service, kit } = await mount(runtime)
    const context = toolContext('custom-gate')
    const { appHandle, windowId } = await prepare(service, context)
    const output = await control(service, { action: 'show', appHandle }, context)
    expect(output.errorCode).toBe('USER_ACTIVE')
    expect(requests).toEqual([{ method: 'show', useSystemInput: false }])
    expect(fake.calls('show')).toHaveLength(0)
    await unmount(kit)
    await runtime.close()
  })
})

describe('controlled serialization, lifecycle and revocation', () => {
  it('serializes actions within one session and across sessions on the host desktop turn', async () => {
    const { fake, runtime, systemPrompts } = makeRuntime()
    const { service, kit } = await mount(runtime)
    const firstContext = toolContext('serial-a')
    const secondContext = toolContext('serial-b')
    const first = await prepare(service, firstContext)
    const second = await prepare(service, secondContext)

    let releaseFirst
    let enteredFirst
    const firstEntered = new Promise((resolve) => {
      enteredFirst = resolve
    })
    fake.state.hooks.activate = {
      impl: async () => {
        enteredFirst()
        await new Promise((resolve) => { releaseFirst = resolve })
        return { dispatched: true }
      },
    }
    const firstAction = control(service, { action: 'activate', ...first }, firstContext)
    await firstEntered
    let enteredDispatch
    let releaseDispatch
    const dispatchEntered = new Promise((resolve) => {
      enteredDispatch = resolve
    })
    let dispatchCount = 0
    fake.state.hooks.dispatch = {
      impl: async () => {
        dispatchCount += 1
        if (dispatchCount === 1) {
          enteredDispatch()
          await new Promise((resolve) => { releaseDispatch = resolve })
        }
        return { dispatched: true }
      },
    }
    let sameSessionDone = false
    const sameSessionNext = control(
      service,
      { action: 'mouseMove', ...first, target: COORD_TARGET },
      firstContext,
    ).then((result) => { sameSessionDone = true; return result })
    let otherSessionDone = false
    const otherSessionNext = control(
      service,
      { action: 'mouseMove', ...second, target: COORD_TARGET },
      secondContext,
    ).then((result) => { otherSessionDone = true; return result })
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(sameSessionDone).toBe(false)
    expect(otherSessionDone).toBe(false)
    expect(fake.calls('dispatch')).toHaveLength(0)
    expect(fake.calls('activate')).toHaveLength(1)

    releaseFirst()
    expectDispatched(await firstAction, 'activate')
    // One of the two sessions acquired the host-wide desktop turn; the other must wait even though its own session queue is free.
    await dispatchEntered
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(fake.calls('dispatch')).toHaveLength(1)
    expect(sameSessionDone).toBe(false)
    expect(otherSessionDone).toBe(false)
    releaseDispatch()
    const [sameOutput, otherOutput] = await Promise.all([sameSessionNext, otherSessionNext])
    expect(sameOutput.errorCode).toBeUndefined()
    expect(otherOutput.errorCode).toBeUndefined()
    expect(fake.calls('dispatch')).toHaveLength(2)
    // System approval is per session, never shared across sessions.
    expect(systemPrompts).toHaveLength(2)
    expect(systemPrompts.map((entry) => entry.sessionId).sort()).toEqual(['serial-a', 'serial-b'])
    await unmount(kit)
    await runtime.close()
  }, 10_000)

  it('closes idempotently, disposes the native once, and refuses work after close', async () => {
    const { fake, runtime } = makeRuntime()
    const { service, kit } = await mount(runtime)
    const context = toolContext('close-session')
    const { appHandle, windowId } = await prepare(service, context)
    expectDispatched(await control(service, { action: 'show', appHandle }, context), 'show')
    await Promise.all([runtime.close(), runtime.close()])
    await runtime.close()
    expect(fake.state.disposeCalls).toBe(1)
    const afterControl = await control(service, { action: 'show', appHandle }, context)
    expect(afterControl.errorCode).toBe('CUA_HOST_DISPOSED')
    expect(afterControl.outcomeUnknown).toBeUndefined()
    const afterObserve = await observe(service, { action: 'listApps' }, context)
    expect(afterObserve.errorCode).toBe('CUA_HOST_DISPOSED')
    const afterShot = await observe(service, { action: 'getScreenshot', appHandle, windowId }, context)
    expect(afterShot.errorCode).toBe(CUA_SCREENSHOT_PUBLISH_UNAVAILABLE)
    await unmount(kit)
    expect(fake.state.disposeCalls).toBe(1)
    const disposed = await control(service, { action: 'show', appHandle }, context)
    expect(disposed.errorCode).toBe('CUA_PACKAGE_DISPOSED')
  })

  it('revoke drops session app grants and cached system-input approval; the next action asks again', async () => {
    const { fake, runtime, appPrompts, systemPrompts, setSystemAnswers } = makeRuntime({
      systemAnswers: ['granted', 'denied'],
    })
    const { service, kit } = await mount(runtime)
    const context = toolContext('revoke-session')
    const { appHandle, windowId } = await prepare(service, context)
    expect(appPrompts).toHaveLength(1)
    expectDispatched(await control(service, { action: 'click', appHandle, windowId, target: COORD_TARGET }, context), 'click')
    expect(systemPrompts).toHaveLength(1)
    runtime.revoke()
    const denied = await control(service, { action: 'click', appHandle, windowId, target: COORD_TARGET }, context)
    expect(denied.errorCode).toBe('SYSTEM_INPUT_DENIED')
    expect(systemPrompts).toHaveLength(2)
    expect(fake.calls('dispatch')).toHaveLength(1)
    // Session-only app grant was revoked too: obtaining the same app asks again.
    setSystemAnswers(['granted'])
    await prepare(service, context)
    expect(appPrompts).toHaveLength(2)
    await unmount(kit)
    await runtime.close()
  })
})

describe('Desktop controlled runtime', () => {
  async function makeDesktop(overrides = {}) {
    const root = overrides.root ?? (await scratch())
    const file = overrides.file ?? path.join(root, 'computer-use', 'grants-control.json')
    const fake = overrides.fake ?? createControlledFakeNative()
    const clock = overrides.clock ?? createTestClock()
    const appPrompts = []
    const systemPrompts = []
    let appReply = overrides.appReply ?? 'allow'
    let systemReply = overrides.systemReply ?? 'granted'
    const runtime = await createDesktopControlledComputerUseRuntime({
      native: fake.native,
      grants: file,
      presentApplicationDecision: async (request) => {
        appPrompts.push(request)
        if (appReply instanceof Error) throw appReply
        return typeof appReply === 'function' ? appReply(request) : appReply
      },
      presentSystemInputDecision: async (info) => {
        systemPrompts.push(info)
        if (systemReply instanceof Error) throw systemReply
        return typeof systemReply === 'function' ? systemReply(info) : systemReply
      },
      ...(overrides.useClock === false ? {} : { now: clock.now, sleep: clock.sleep }),
      ...(overrides.inputGate === undefined ? {} : { inputGate: overrides.inputGate }),
    })
    return {
      root,
      file,
      fake,
      runtime,
      appPrompts,
      systemPrompts,
      setAppReply(value) { appReply = value },
      setSystemReply(value) { systemReply = value },
    }
  }

  it('exposes controlled Desktop metadata, the two-tool package and lazy construction', async () => {
    const { fake, runtime, appPrompts, systemPrompts } = await makeDesktop()
    expect(runtime.enabled).toBe(true)
    expect(runtime.mode).toBe('control')
    expect(runtime.getGrantStatus()).toBe('missing')
    expect(fake.state.calls).toHaveLength(0)
    expect(appPrompts).toHaveLength(0)
    expect(systemPrompts).toHaveLength(0)

    expect(COMPUTER_USE_CONTROL_EXTENSION_METADATA.id).toBe('computer-use-control')
    expect(COMPUTER_USE_CONTROL_EXTENSION_METADATA.label).toBe('電腦使用 · 受控操作')
    expect(COMPUTER_USE_CONTROL_EXTENSION_METADATA.defaultEnabled).toBe(false)
    expect(COMPUTER_USE_CONTROL_EXTENSION_METADATA.requires).toEqual(['computer-use'])
    expect(COMPUTER_USE_CONTROL_EXTENSION_METADATA.supersedes).toEqual(['computer-use'])
    expect(COMPUTER_USE_CONTROL_EXTENSION_METADATA.internal).toEqual({ supersedes: 'computer-use' })
    expect(Object.isFrozen(COMPUTER_USE_CONTROL_EXTENSION_METADATA)).toBe(true)
    expect(COMPUTER_USE_CONTROL_EXTENSION_METADATA.description).toBe(COMPUTER_USE_CONTROL_EXTENSION_DESCRIPTION)
    expect(COMPUTER_USE_CONTROL_EXTENSION_DESCRIPTION).toContain('核准模式')
    expect(COMPUTER_USE_CONTROL_EXTENSION_DESCRIPTION).toContain('逐次')
    expect(COMPUTER_USE_CONTROL_EXTENSION_DESCRIPTION).toContain('唯讀觀察')
    expect(COMPUTER_USE_CONTROL_EXTENSION_DESCRIPTION).toContain('修改應用內容或傳送資料')

    expect(runtime.toolPackage.id).toBe(COMPUTER_USE_CONTROL_EXTENSION_ID)
    expect(runtime.toolPackage.id).toBe('computer-use-control')
    expect(runtime.toolPackage.label).toBe(COMPUTER_USE_CONTROL_EXTENSION_LABEL)
    expect(runtime.toolPackage.description).toBe(COMPUTER_USE_CONTROL_EXTENSION_DESCRIPTION)
    expect(runtime.toolPackage.defaultEnabled).toBe(false)
    expect(runtime.toolPackage.requires).toEqual(['computer-use'])
    expect(runtime.toolPackage.supersedes).toEqual(['computer-use'])
    expect(runtime.toolPackage.internal).toEqual({ supersedes: 'computer-use' })
    expect(runtime.toolPackage.workspaceExtension).toBeUndefined()
    expect(runtime.toolPackage.tools.map((tool) => tool.definition.name)).toEqual(['cua_observe', 'cua_control'])
    expect(runtime.toolPackage.tools[1].effect).toBe('execute')
    expect(runtime.toolPackage.tools[1].confirmEachCall).toBe(true)

    const { service, kit } = await mount(runtime)
    expect(fake.state.calls).toHaveLength(0)
    await unmount(kit)
    await runtime.close()
  })

  it('validates Desktop options and presenter requirements', async () => {
    const fake = createControlledFakeNative()
    const grants = path.join(await scratch(), 'grants.json')
    await expect(createDesktopControlledComputerUseRuntime(null)).rejects.toThrow(TypeError)
    await expect(
      createDesktopControlledComputerUseRuntime({
        native: fake.native,
        grants,
        presentSystemInputDecision: async () => 'granted',
      }),
    ).rejects.toThrow(/presentApplicationDecision/)
    await expect(
      createDesktopControlledComputerUseRuntime({
        native: fake.native,
        grants,
        presentApplicationDecision: async () => 'allow',
      }),
    ).rejects.toThrow(/presentSystemInputDecision/)
    await expect(
      createDesktopControlledComputerUseRuntime({
        native: fake.native,
        presentApplicationDecision: async () => 'allow',
        presentSystemInputDecision: async () => 'granted',
      }),
    ).rejects.toThrow(/grants/)
    await expect(
      createDesktopControlledComputerUseRuntime({
        native: fake.native,
        grants: '   ',
        presentApplicationDecision: async () => 'allow',
        presentSystemInputDecision: async () => 'granted',
      }),
    ).rejects.toThrow(/grants/)
  })

  it('persists allow-always/deny-always app decisions in the controlled grant store and reuses them across runtimes', async () => {
    const root = await scratch()
    const file = path.join(root, 'grants-control.json')
    const first = await makeDesktop({ root, file })
    first.setAppReply('allow-always')
    const { service, kit } = await mount(first.runtime)
    const context = toolContext('desktop-grants')
    const app = parse(await observe(service, { action: 'getApp', selector: 'Demo' }, context))
    expect(app.name).toBe('Demo')
    expect(first.appPrompts).toHaveLength(1)
    expect(Object.keys(first.appPrompts[0]).sort()).toEqual(['executablePaths', 'name', 'requestId', 'sessionId'])
    expect(first.appPrompts[0].sessionId).toBe('desktop-grants')
    expect(first.runtime.getGrantStatus()).toBe('ok')
    const saved = JSON.parse(await readFile(file, 'utf8'))
    expect(saved.version).toBe(1)
    expect(saved.decisions).toEqual([
      {
        id: 'app-demo',
        name: 'Demo',
        decision: 'allow',
        attributes: { aumid: ['DEMO.AUMID'], executable: ['C:\\fixture\\demo.exe'] },
      },
    ])
    await unmount(kit)
    await first.runtime.close()

    // A fresh runtime loads the persisted decision and does not prompt again.
    const second = await makeDesktop({ root, file })
    expect(second.runtime.getGrantStatus()).toBe('ok')
    const mounted = await mount(second.runtime)
    const again = parse(await observe(mounted.service, { action: 'getApp', selector: 'Demo' }, toolContext('desktop-grants-2')))
    expect(again.name).toBe('Demo')
    expect(second.appPrompts).toHaveLength(0)
    await unmount(mounted.kit)
    await second.runtime.close()

    // deny-always persists for another app; invalid/throw answers deny once without saving.
    const third = await makeDesktop({ root, file })
    third.fake.state.selector = { id: 'app-notes', name: 'Notes', attributes: { executable: ['C:\\fixture\\notes.exe'] } }
    third.setAppReply('deny-always')
    const thirdMounted = await mount(third.runtime)
    const denied = await observe(thirdMounted.service, { action: 'getApp', selector: 'Notes' }, toolContext('desktop-grants-3'))
    expect(denied.errorCode).toBe('APP_ACCESS_DENIED')
    expect(third.runtime.getGrantStatus()).toBe('ok')
    await unmount(thirdMounted.kit)
    await third.runtime.close()

    const fourth = await makeDesktop({ root, file })
    fourth.fake.state.selector = { id: 'app-notes', name: 'Notes', attributes: { executable: ['C:\\fixture\\notes.exe'] } }
    const fourthMounted = await mount(fourth.runtime)
    const stillDenied = await observe(fourthMounted.service, { action: 'getApp', selector: 'Notes' }, toolContext('desktop-grants-4'))
    expect(stillDenied.errorCode).toBe('APP_ACCESS_DENIED')
    expect(fourth.appPrompts).toHaveLength(0)
    // A transient dismiss/invalid/throw denies without persisting; the next request may ask again.
    fourth.fake.state.selector = { id: 'app-other', name: 'Other' }
    fourth.setAppReply('dismissed')
    const dismissed = await observe(fourthMounted.service, { action: 'getApp', selector: 'Other' }, toolContext('desktop-grants-4'))
    expect(dismissed.errorCode).toBe('APP_APPROVAL_DISMISSED')
    fourth.setAppReply('not-a-decision')
    const invalid = await observe(fourthMounted.service, { action: 'getApp', selector: 'Other' }, toolContext('desktop-grants-4'))
    expect(invalid.errorCode).toBe('APP_ACCESS_DENIED')
    fourth.setAppReply(new Error('APP-PRESENTER-SECRET'))
    const thrown = await observe(fourthMounted.service, { action: 'getApp', selector: 'Other' }, toolContext('desktop-grants-4'))
    expect(thrown.errorCode).toBe('APP_ACCESS_DENIED')
    expect(thrown.content).not.toContain('APP-PRESENTER-SECRET')
    expect(fourth.appPrompts).toHaveLength(3)
    await unmount(fourthMounted.kit)
    await fourth.runtime.close()
  })

  it('uses the separate system presenter with exact literals, sticky denials and no persistence', async () => {
    const root = await scratch()
    const file = path.join(root, 'grants-control.json')
    const denied = await makeDesktop({ root, file, systemReply: 'dismissed' })
    denied.setAppReply('allow-always')
    const mounted = await mount(denied.runtime)
    const context = toolContext('desktop-system')
    const { appHandle, windowId } = await prepare(mounted.service, context)
    for (const args of [
      { action: 'invoke', elementId: 'el-1' },
      { action: 'mouseMove', appHandle, windowId, target: COORD_TARGET },
      { action: 'show', appHandle },
    ]) {
      const output = await control(mounted.service, args, context)
      expect(output.errorCode).toBe('SYSTEM_INPUT_DENIED')
      expect(output.outcomeUnknown).toBeUndefined()
    }
    expect(denied.systemPrompts).toHaveLength(1)
    expect(Object.keys(denied.systemPrompts[0]).sort()).toEqual(['requestId', 'sessionId'])
    expect(denied.systemPrompts[0].sessionId).toBe('desktop-system')
    expect(Object.isFrozen(denied.systemPrompts[0])).toBe(true)
    expect(denied.fake.calls('dispatch')).toHaveLength(0)
    expect(denied.fake.calls('show')).toHaveLength(0)
    await unmount(mounted.kit)
    await denied.runtime.close()
    // System approval is never persisted: only app decisions reach the grant file.
    const raw = JSON.parse(await readFile(file, 'utf8'))
    expect(raw.decisions.map((entry) => entry.id)).toEqual(['app-demo'])
    expect(raw.decisions.every((entry) => entry.id !== 'system-input')).toBe(true)

    const granted = await makeDesktop({ root, file: path.join(root, 'other-grants.json'), systemReply: 'granted' })
    const grantedMounted = await mount(granted.runtime)
    const grantedContext = toolContext('desktop-granted')
    const handles = await prepare(grantedMounted.service, grantedContext)
    expectDispatched(
      await control(grantedMounted.service, { action: 'click', ...handles, target: COORD_TARGET }, grantedContext),
      'click',
    )
    expectDispatched(
      await control(grantedMounted.service, { action: 'invoke', elementId: 'el-1' }, grantedContext),
      'invoke',
    )
    expect(granted.systemPrompts).toHaveLength(1)
    expect(granted.fake.calls('dispatch')).toHaveLength(2)
    await unmount(grantedMounted.kit)
    await granted.runtime.close()

    // Any other answer or throw is denied; a second session asks its own presenter call.
    const odd = await makeDesktop({ root, file: path.join(root, 'third-grants.json'), systemReply: 'allow' })
    const oddMounted = await mount(odd.runtime)
    const oddContext = toolContext('desktop-odd')
    const oddHandles = await prepare(oddMounted.service, oddContext)
    const bad = await control(oddMounted.service, { action: 'activate', ...oddHandles }, oddContext)
    expect(bad.errorCode).toBe('SYSTEM_INPUT_DENIED')
    expect(odd.systemPrompts).toHaveLength(1)
    odd.setSystemReply(new Error('SYS-PRESENTER-SECRET'))
    const thrown = await control(oddMounted.service, { action: 'show', appHandle: oddHandles.appHandle }, oddContext)
    expect(thrown.errorCode).toBe('SYSTEM_INPUT_DENIED')
    expect(thrown.content).not.toContain('SYS-PRESENTER-SECRET')
    expect(odd.systemPrompts).toHaveLength(1)
    expect(odd.fake.calls('activate')).toHaveLength(0)
    await unmount(oddMounted.kit)
    await odd.runtime.close()
  })

  it('supports revoke and close lifecycle for the Desktop controlled runtime', async () => {
    const { fake, runtime, systemPrompts } = await makeDesktop({ systemReply: 'granted' })
    const { service, kit } = await mount(runtime)
    const context = toolContext('desktop-lifecycle')
    const { appHandle, windowId } = await prepare(service, context)
    expectDispatched(await control(service, { action: 'click', appHandle, windowId, target: COORD_TARGET }, context), 'click')
    expect(systemPrompts).toHaveLength(1)
    runtime.revoke()
    // Host approval cache cleared; the Desktop presenter will be asked again.
    const next = await control(service, { action: 'click', appHandle, windowId, target: COORD_TARGET }, context)
    expect(next.errorCode).toBeUndefined()
    expect(systemPrompts).toHaveLength(2)
    await runtime.close()
    await runtime.close()
    expect(fake.state.disposeCalls).toBe(1)
    const after = await control(service, { action: 'show', appHandle }, context)
    expect(after.errorCode).toBe('CUA_HOST_DISPOSED')
    await unmount(kit)
  })

  it('rejects a pending Desktop system prompt dismissed at close with zero dispatch', async () => {
    const pendingAnswer = deferred()
    let enteredResolve
    const entered = new Promise((resolve) => {
      enteredResolve = resolve
    })
    let promptCalls = 0
    const { fake, runtime } = await makeDesktop({
      systemReply: () => {
        promptCalls += 1
        enteredResolve()
        return pendingAnswer.promise
      },
    })
    const { service, kit } = await mount(runtime)
    const context = toolContext('desktop-close-pending')
    const { appHandle, windowId } = await prepare(service, context)
    const action = control(
      service,
      { action: 'click', appHandle, windowId, target: COORD_TARGET },
      context,
    )
    await entered
    const closing = runtime.close()
    // Simulates the Desktop broker dismissing its pending prompt when close begins.
    pendingAnswer.resolve('dismissed')
    const output = await action
    expect(output.errorCode).toBe('CUA_HOST_DISPOSED')
    expect(output.outcomeUnknown).toBeUndefined()
    await expect(closing).resolves.toBeUndefined()
    await expect(runtime.close()).resolves.toBeUndefined()
    expect(promptCalls).toBe(1)
    expect(fake.calls('dispatch')).toHaveLength(0)
    expect(fake.state.disposeCalls).toBe(1)
    await unmount(kit)
  })
})

describe('controlled hard stop and dispose safety', () => {
  it('stops a pending system approval and a pending gate at close with zero native dispatch', async () => {
    // Pending system-input presenter: close begins before the operator's grant resolves.
    const pendingAnswer = deferred()
    let approvalEntered
    const enteredApproval = new Promise((resolve) => {
      approvalEntered = resolve
    })
    let approvalCalls = 0
    const approvalSetup = makeRuntime({
      presentSystemInputAccess: () => {
        approvalCalls += 1
        approvalEntered()
        return pendingAnswer.promise
      },
    })
    const mountedApproval = await mount(approvalSetup.runtime)
    const approvalContext = toolContext('close-during-approval')
    const approvalHandles = await prepare(mountedApproval.service, approvalContext)
    const approvalAction = control(
      mountedApproval.service,
      { action: 'click', ...approvalHandles, target: COORD_TARGET },
      approvalContext,
    )
    await enteredApproval
    const closingApproval = approvalSetup.runtime.close()
    pendingAnswer.resolve('granted')
    const approvalOutput = await approvalAction
    expect(approvalOutput.errorCode).toBe('CUA_HOST_DISPOSED')
    expect(approvalOutput.outcomeUnknown).toBeUndefined()
    await expect(closingApproval).resolves.toBeUndefined()
    expect(approvalCalls).toBe(1)
    expect(approvalSetup.fake.calls('dispatch')).toHaveLength(0)
    expect(approvalSetup.fake.calls('getInputActivity')).toHaveLength(0)
    expect(approvalSetup.fake.state.disposeCalls).toBe(1)
    await unmount(mountedApproval.kit)

    // Pending quiet gate: close begins while the gate's beforeInput is unresolved.
    const gateResult = deferred()
    let gateEntered
    const enteredGate = new Promise((resolve) => {
      gateEntered = resolve
    })
    const fake = createControlledFakeNative()
    const runtime = createControlledComputerUseRuntime({
      native: fake.native,
      presentApplicationAccess: async () => true,
      presentSystemInputAccess: async () => 'granted',
      inputGate: {
        beforeInput: () => {
          gateEntered()
          return gateResult.promise
        },
      },
    })
    const mountedGate = await mount(runtime)
    const gateContext = toolContext('close-during-gate')
    const gateHandles = await prepare(mountedGate.service, gateContext)
    const gateAction = control(
      mountedGate.service,
      { action: 'activate', ...gateHandles },
      gateContext,
    )
    await enteredGate
    const closingGate = runtime.close()
    gateResult.resolve('proceed')
    const gateOutput = await gateAction
    expect(gateOutput.errorCode).toBe('CUA_HOST_DISPOSED')
    expect(gateOutput.outcomeUnknown).toBeUndefined()
    await expect(closingGate).resolves.toBeUndefined()
    expect(fake.calls('dispatch')).toHaveLength(0)
    expect(fake.calls('activate')).toHaveLength(0)
    expect(fake.state.disposeCalls).toBe(1)
    await unmount(mountedGate.kit)
  })

  it('propagates only exact INPUT_RELEASE_FAILED from controlled, Desktop and read runtime close', async () => {
    const secret = 'RAW-RUNTIME-RELEASE-SECRET'
    // Controlled CLI runtime.
    {
      const { fake, runtime } = makeRuntime()
      fake.state.hooks.dispose = {
        impl: () => {
          throw new NativeError('INPUT_RELEASE_FAILED', secret)
        },
      }
      const first = runtime.close()
      const second = runtime.close()
      for (const promise of [first, second]) {
        const error = await promise.then(
          () => null,
          (reason) => reason,
        )
        expect(error.code).toBe('INPUT_RELEASE_FAILED')
        expect(error.message).toBe(HOST_ERROR_MESSAGES.INPUT_RELEASE_FAILED)
        expect(error.message).not.toContain(secret)
        expect(error.cause).toBeUndefined()
        expect(error.outcomeUnknown).toBe(false)
      }
      expect(fake.state.disposeCalls).toBe(1)
    }
    // Desktop controlled runtime.
    {
      const root = await scratch()
      const fake = createControlledFakeNative()
      const runtime = await createDesktopControlledComputerUseRuntime({
        native: fake.native,
        grants: path.join(root, 'grants-control.json'),
        presentApplicationDecision: async () => 'allow',
        presentSystemInputDecision: async () => 'granted',
      })
      fake.state.hooks.dispose = {
        impl: () => {
          throw Object.assign(new Error(secret), { code: 'INPUT_RELEASE_FAILED' })
        },
      }
      const error = await runtime.close().then(
        () => null,
        (reason) => reason,
      )
      expect(error.code).toBe('INPUT_RELEASE_FAILED')
      expect(error.message).toBe(HOST_ERROR_MESSAGES.INPUT_RELEASE_FAILED)
      expect(error.message).not.toContain(secret)
      expect(error.cause).toBeUndefined()
      expect(error.outcomeUnknown).toBe(false)
      expect(fake.state.disposeCalls).toBe(1)
    }
    // Read-only runtime shares the host dispose behavior; arbitrary errors stay generic.
    {
      const root = await scratch()
      const fake = createControlledFakeNative()
      fake.state.hooks.dispose = {
        impl: () => {
          throw new NativeError('INPUT_RELEASE_FAILED', secret)
        },
      }
      const runtime = createReadOnlyComputerUseRuntime({
        native: fake.native,
        presentApplicationAccess: async () => true,
      })
      const error = await runtime.close().then(
        () => null,
        (reason) => reason,
      )
      expect(error.code).toBe('INPUT_RELEASE_FAILED')
      expect(error.message).toBe(HOST_ERROR_MESSAGES.INPUT_RELEASE_FAILED)
      expect(error.message).not.toContain(secret)
      expect(error.cause).toBeUndefined()
      expect(fake.state.disposeCalls).toBe(1)

      const arbitrary = createControlledFakeNative()
      arbitrary.state.hooks.dispose = {
        impl: () => {
          throw new Error('RAW-RUNTIME-DISPOSE-SECRET')
        },
      }
      const failing = createControlledComputerUseRuntime({
        native: arbitrary.native,
        presentApplicationAccess: async () => true,
        presentSystemInputAccess: async () => 'granted',
      })
      const generic = await failing.close().then(
        () => null,
        (reason) => reason,
      )
      expect(generic.code).toBe('CUA_DISPOSE_FAILED')
      expect(generic.message).toBe(HOST_ERROR_MESSAGES.CUA_DISPOSE_FAILED)
      expect(generic.message).not.toContain('RAW-RUNTIME-DISPOSE-SECRET')
      expect(generic.cause).toBeUndefined()
      expect(arbitrary.state.disposeCalls).toBe(1)
    }
  })
})
