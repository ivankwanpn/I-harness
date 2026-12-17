import { describe, expect, it } from 'vitest'
import { COMPUTER_USE_TOOLS } from '@ih-neo/computer-use-host'
import {
  CUA_SCREENSHOT_PUBLISH_UNAVAILABLE,
  READ_ONLY_OBSERVE_ACTIONS,
  createReadOnlyComputerUseRuntime,
} from '../src/index.ts'
import { createReadOnlyFakeNative, makeScope, toolContext } from './helpers.mjs'

function mount(runtime) {
  const kit = makeScope()
  return runtime.toolPackage.mount(kit.scope).then((service) => ({ service, kit }))
}

async function unmount(kit) {
  await Promise.all(kit.disposers.map((release) => release()))
}

async function observe(service, args, context) {
  return service.execute('cua_observe', args, context)
}

function parse(output) {
  return JSON.parse(output.content)
}

describe('read-only runtime construction', () => {
  it('exposes only cua_observe metadata and calls no native method or presenter at construction', async () => {
    const fake = createReadOnlyFakeNative()
    const prompts = []
    const runtime = createReadOnlyComputerUseRuntime({
      native: fake.native,
      presentApplicationAccess: async (info) => {
        prompts.push(info)
        return true
      },
    })
    expect(runtime.enabled).toBe(true)
    expect(runtime.mode).toBe('read')
    expect(fake.state.calls).toHaveLength(0)
    expect(prompts).toHaveLength(0)

    // The host package still has all five tools; the runtime filtered its own copy.
    expect(COMPUTER_USE_TOOLS.map((tool) => tool.definition.name)).toContain('cua_click')
    expect(COMPUTER_USE_TOOLS[0].definition.inputSchema.properties.action.enum).toContain('getScreenshot')

    expect(runtime.toolPackage.id).toBe('computer-use')
    expect(runtime.toolPackage.tools).toHaveLength(1)
    const tool = runtime.toolPackage.tools[0]
    expect(tool.definition.name).toBe('cua_observe')
    expect(tool.effect).toBe('read')
    expect(tool.requiresLiveAdmission).toBe(true)
    expect(tool.confirmEachCall).toBeUndefined()
    expect(tool.timeoutMs).toBeUndefined()
    expect(tool.requiredApprovalPolicy).toBeUndefined()
    expect(tool.definition.inputSchema.properties.action.enum).toEqual([...READ_ONLY_OBSERVE_ACTIONS])
    expect(tool.definition.inputSchema.properties.action.enum).toContain('getScreenshot')
    expect(tool.definition.description).toContain('getScreenshot')
    expect(tool.definition.description).toContain('sends the authorized window PNG to the model')
    expect(tool.definition.description).toContain('screen contents may be sensitive')
    expect(tool.definition.description).toContain('Input actions and application launch or activation are not offered')
    expect(tool.definition.description).toContain('getAccessibilityTree')

    // Mounting alone is also lazy.
    const { service, kit } = await mount(runtime)
    expect(fake.state.calls).toHaveLength(0)
    expect(prompts).toHaveLength(0)
    await unmount(kit)
    await runtime.close()
    expect(fake.state.disposeCalls).toBe(1)
  })

  it('validates options and fails closed without a presenter or native port surface', () => {
    expect(() => createReadOnlyComputerUseRuntime()).toThrow(TypeError)
    expect(() => createReadOnlyComputerUseRuntime(null)).toThrow(TypeError)
    expect(() =>
      createReadOnlyComputerUseRuntime({ presentApplicationAccess: async () => true }),
    ).not.toThrow()
    expect(() => createReadOnlyComputerUseRuntime({ native: createReadOnlyFakeNative().native })).toThrow(
      /presentApplicationAccess/,
    )
    expect(() =>
      createReadOnlyComputerUseRuntime({ native: {}, presentApplicationAccess: async () => true }),
    ).toThrow(/NativeCuaPort/)
    expect(() =>
      createReadOnlyComputerUseRuntime({ native: 'windows', presentApplicationAccess: async () => true }),
    ).toThrow(/NativeCuaPort/)
    expect(() =>
      createReadOnlyComputerUseRuntime({ presentApplicationAccess: 'allow' }),
    ).toThrow(/presentApplicationAccess/)
  })

  it('constructs the default Windows runtime lazily and closes without starting a worker', async () => {
    const runtime = createReadOnlyComputerUseRuntime({
      presentApplicationAccess: async () => false,
    })
    expect(runtime.enabled).toBe(true)
    expect(runtime.toolPackage.tools.map((tool) => tool.definition.name)).toEqual(['cua_observe'])
    // No native option was injected; the lazy Windows adapter was not invoked.
    await expect(runtime.close()).resolves.toBeUndefined()
    await expect(runtime.close()).resolves.toBeUndefined()
  })
})

describe('application consent presentation', () => {
  it('asks for each new application for this session only, maps true and false, and forgets after revoke', async () => {
    const fake = createReadOnlyFakeNative()
    const prompts = []
    let reply = true
    const runtime = createReadOnlyComputerUseRuntime({
      native: fake.native,
      presentApplicationAccess: async (info) => {
        prompts.push(info)
        if (reply instanceof Error) throw reply
        return reply
      },
    })
    const { service, kit } = await mount(runtime)
    const context = toolContext()

    const first = await observe(service, { action: 'getApp', selector: 'Demo' }, context)
    expect(first.errorCode).toBeUndefined()
    const app = parse(first)
    expect(app.name).toBe('Demo')
    expect(app.appId).toBe('app-demo')
    expect(app.appHandle).toMatch(/^app_/)
    expect(app.appHandle).not.toBe('raw-provider-app-handle-DO-NOT-EXPOSE')
    expect(prompts).toEqual([
      { name: 'Demo', executablePaths: ['C:\\fixture\\demo.exe'] },
    ])
    expect(Object.keys(prompts[0]).sort()).toEqual(['executablePaths', 'name'])
    expect(JSON.stringify(prompts[0])).not.toContain('DEMO.AUMID')
    expect(JSON.stringify(prompts[0])).not.toContain('app-demo')

    // A second access to the same application in the same session reuses the in-memory grant.
    expect((await observe(service, { action: 'getApp', selector: 'Demo' }, context)).errorCode).toBeUndefined()
    expect(prompts).toHaveLength(1)

    // revoke() removes only in-memory session grants; the next access asks again.
    runtime.revoke()
    expect((await observe(service, { action: 'getApp', selector: 'Demo' }, context)).errorCode).toBeUndefined()
    expect(prompts).toHaveLength(2)

    // Explicit deny denies without selecting the app and is not remembered.
    fake.state.selector = {
      id: 'app-notes',
      name: 'Notes',
      attributes: { executable: ['C:\\Apps\\notes.exe'] },
    }
    const selectsBeforeDeny = fake.calls('selectApp').length
    reply = false
    const denied = await observe(service, { action: 'getApp', selector: 'Notes' }, context)
    expect(denied.errorCode).toBe('APP_ACCESS_DENIED')
    expect(denied.outcomeUnknown).toBeUndefined()
    expect(parse(denied)).toMatchObject({ status: 'error', errorCode: 'APP_ACCESS_DENIED' })
    expect(fake.calls('selectApp')).toHaveLength(selectsBeforeDeny)
    expect(prompts).toHaveLength(3)

    // Truthy non-boolean values never allow; only true does.
    reply = 'remember'
    const truthy = await observe(service, { action: 'getApp', selector: 'Notes' }, context)
    expect(truthy.errorCode).toBe('APP_ACCESS_DENIED')
    expect(prompts).toHaveLength(4)
    expect(fake.calls('selectApp')).toHaveLength(selectsBeforeDeny)

    // A thrown presenter error denies, prompts again next time and leaks nothing.
    reply = new Error('raw-secret-token-must-not-leak')
    const thrown = await observe(service, { action: 'getApp', selector: 'Notes' }, context)
    expect(thrown.errorCode).toBe('APP_ACCESS_DENIED')
    expect(thrown.content).not.toContain('raw-secret-token')
    expect(prompts).toHaveLength(5)
    expect(fake.calls('selectApp')).toHaveLength(selectsBeforeDeny)

    reply = true
    const allowedLater = await observe(service, { action: 'getApp', selector: 'Notes' }, context)
    expect(allowedLater.errorCode).toBeUndefined()
    expect(prompts).toHaveLength(6)
    expect(fake.calls('selectApp')).toHaveLength(selectsBeforeDeny + 1)

    await unmount(kit)
    expect(fake.state.disposeCalls).toBe(0)
    await runtime.close()
    expect(fake.state.disposeCalls).toBe(1)
  })

  it('rejects a rejected presenter promise as a denial without recording a grant', async () => {
    const fake = createReadOnlyFakeNative()
    let calls = 0
    const runtime = createReadOnlyComputerUseRuntime({
      native: fake.native,
      presentApplicationAccess: async () => {
        calls += 1
        if (calls === 1) throw new Error('rejected-secret')
        return true
      },
    })
    const { service, kit } = await mount(runtime)
    const context = toolContext()
    const first = await observe(service, { action: 'getApp', selector: 'Demo' }, context)
    expect(first.errorCode).toBe('APP_ACCESS_DENIED')
    expect(fake.calls('selectApp')).toHaveLength(0)
    const second = await observe(service, { action: 'getApp', selector: 'Demo' }, context)
    expect(second.errorCode).toBeUndefined()
    expect(calls).toBe(2)
    await unmount(kit)
    await runtime.close()
  })

  it('presents only sanitized name and executable paths, never control sequences, ids or AUMIDs', async () => {
    const fake = createReadOnlyFakeNative()
    fake.state.selector = {
      id: 'secret-selector-id',
      name: '\u001b[31mEvil\nName\u001b[0m\u202ePassword\u0007',
      attributes: {
        aumid: ['SECRET.AUMID.VALUE'],
        executable: [
          'C:\\Apps\\good.exe\nForged prompt line',
          'C:\\Apps\\good.exe\nForged prompt line',
          'C:\\Apps\\' + 'x'.repeat(700),
        ],
      },
    }
    const prompts = []
    const runtime = createReadOnlyComputerUseRuntime({
      native: fake.native,
      presentApplicationAccess: async (info) => {
        prompts.push(info)
        return true
      },
    })
    const { service, kit } = await mount(runtime)
    const result = await observe(service, { action: 'getApp', selector: 'Evil' }, toolContext())
    expect(result.errorCode).toBeUndefined()
    expect(prompts).toHaveLength(1)
    const info = prompts[0]
    expect(info.name).toBe('Evil Name Password')
    expect(info.executablePaths).toHaveLength(2)
    expect(info.executablePaths[0]).toBe('C:\\Apps\\good.exe Forged prompt line')
    expect(Array.from(info.executablePaths[1]).length).toBe(512)
    expect(info.executablePaths[1].endsWith('\u2026')).toBe(true)
    const shown = JSON.stringify(info)
    expect(shown).not.toContain('secret-selector-id')
    expect(shown).not.toContain('SECRET.AUMID.VALUE')
    expect(shown).not.toContain('\\u001b')
    expect(shown).not.toMatch(/[\n\r\u0000-\u001f\u202e]/)
    expect(Object.isFrozen(info)).toBe(true)
    expect(Object.isFrozen(info.executablePaths)).toBe(true)
    await unmount(kit)
    await runtime.close()
  })

  it('handles a missing or malformed executable list without hiding the application name', async () => {
    const fake = createReadOnlyFakeNative()
    fake.state.selector = { id: 'app-bare', name: '  Bare\tApp\u0000  ' }
    const prompts = []
    const runtime = createReadOnlyComputerUseRuntime({
      native: fake.native,
      presentApplicationAccess: async (info) => {
        prompts.push(info)
        return false
      },
    })
    const { service, kit } = await mount(runtime)
    const result = await observe(service, { action: 'getApp', selector: 'Bare' }, toolContext())
    expect(result.errorCode).toBe('APP_ACCESS_DENIED')
    expect(prompts).toEqual([{ name: 'Bare App', executablePaths: [] }])
    await unmount(kit)
    await runtime.close()
  })
})

describe('read-only tool enforcement', () => {
  it('offers only allowed observe actions, refuses input tools, and fails unbound screenshots closed before native work', async () => {
    const fake = createReadOnlyFakeNative()
    const prompts = []
    const runtime = createReadOnlyComputerUseRuntime({
      native: fake.native,
      presentApplicationAccess: async (info) => {
        prompts.push(info)
        return true
      },
    })
    const { service, kit } = await mount(runtime)
    const context = toolContext()

    for (const name of [
      'cua_click',
      'cua_type_text',
      'cua_press_key',
      'cua_scroll',
      'cua_launch',
      'read_file',
      '',
    ]) {
      const output = await service.execute(name, { appHandle: 'app_x', windowId: 'win_x' }, context)
      expect(output.errorCode, name).toBe('CUA_UNKNOWN_TOOL')
      expect(output.outcomeUnknown, name).toBeUndefined()
      expect(parse(output)).toMatchObject({ status: 'error', errorCode: 'CUA_UNKNOWN_TOOL' })
    }

    for (const args of [
      { action: 'getScreenshot' },
      { action: 'getScreenshot', appHandle: 'app_x', windowId: 'win_x' },
    ]) {
      const output = await observe(service, args, context)
      expect(output.errorCode).toBe(CUA_SCREENSHOT_PUBLISH_UNAVAILABLE)
      expect(output.outcomeUnknown).toBeUndefined()
      expect(output.images).toBeUndefined()
      expect(parse(output)).toMatchObject({ status: 'error', errorCode: CUA_SCREENSHOT_PUBLISH_UNAVAILABLE })
    }

    // The wrapper rejects before any session opens or native capability probe.
    expect(fake.state.calls).toHaveLength(0)
    expect(prompts).toHaveLength(0)

    // Unknown observe actions are still validated by the host and never escape the read set.
    const invalidAction = await observe(service, { action: 'click' }, context)
    expect(invalidAction.errorCode).toBe('INVALID_ARGUMENT')
    expect(fake.calls('dispatch')).toHaveLength(0)

    await unmount(kit)
    await runtime.close()
  })

  it('completes the six text-only read-only observe actions through the host without any input or screenshot native call', async () => {
    const fake = createReadOnlyFakeNative()
    const prompts = []
    const runtime = createReadOnlyComputerUseRuntime({
      native: fake.native,
      presentApplicationAccess: async (info) => {
        prompts.push(info)
        return true
      },
    })
    const { service, kit } = await mount(runtime)
    const context = toolContext()

    const capabilities = parse(await observe(service, { action: 'getCapabilities' }, context))
    expect(capabilities).toMatchObject({
      available: true,
      platform: 'win32',
      systemInput: false,
      keyboard: [],
      sessionLocked: false,
      appLevelAccessibility: false,
    })
    expect(capabilities.methods).not.toContain('click')
    expect(capabilities.methods).not.toContain('typeText')

    const apps = parse(await observe(service, { action: 'listApps' }, context))
    expect(apps.map((entry) => entry.name)).toEqual(['Demo', 'Notes'])

    const found = parse(await observe(service, { action: 'findApps', query: 'dem' }, context))
    expect(found.map((entry) => entry.name)).toEqual(['Demo'])

    const app = parse(await observe(service, { action: 'getApp', selector: 'Demo' }, context))
    expect(app.appHandle).toMatch(/^app_/)

    const windows = parse(
      await observe(service, { action: 'listWindows', appHandle: app.appHandle }, context),
    )
    expect(windows).toHaveLength(1)
    expect(windows[0].title).toBe('Demo Window')
    expect(windows[0].windowId).toMatch(/^win_/)
    expect(JSON.stringify(windows)).not.toContain('raw-provider-window-1')

    const tree = parse(
      await observe(
        service,
        {
          action: 'getAccessibilityTree',
          appHandle: app.appHandle,
          windowId: windows[0].windowId,
          maxElements: 10,
          maxDepth: 3,
        },
        context,
      ),
    )
    expect(tree.nodes).toEqual([
      { id: 'el-1', role: 'button', name: 'Save' },
      { id: 'el-2', role: 'text', name: 'Hello' },
    ])
    expect(tree.truncated).toBe(false)
    expect(JSON.stringify(tree)).not.toContain('drop-me')

    expect(prompts).toHaveLength(1)
    for (const method of ['dispatch', 'launchApp', 'activate', 'show', 'screenshot']) {
      expect(fake.calls(method), method).toHaveLength(0)
    }
    expect(fake.calls('resolveApp')).toHaveLength(1)
    expect(fake.calls('selectApp')).toHaveLength(1)
    expect(fake.calls('readAccessibility')).toHaveLength(1)

    await unmount(kit)
    await runtime.close()
  })

  it('keeps the host error output path sanitized when the provider fails', async () => {
    const fake = createReadOnlyFakeNative()
    fake.state.hooks.getCapabilities = {
      impl: () => {
        throw new Error('provider-secret-detail')
      },
    }
    const runtime = createReadOnlyComputerUseRuntime({
      native: fake.native,
      presentApplicationAccess: async () => true,
    })
    const { service, kit } = await mount(runtime)
    const output = await observe(service, { action: 'listApps' }, toolContext('cli-failure'))
    expect(output.errorCode).toBe('CUA_PROVIDER_ERROR')
    expect(output.content).not.toContain('provider-secret-detail')
    await unmount(kit)
    await runtime.close()
  })
})

describe('runtime lifecycle', () => {
  it('disposes the native port exactly once and refuses further work after close', async () => {
    const fake = createReadOnlyFakeNative()
    const runtime = createReadOnlyComputerUseRuntime({
      native: fake.native,
      presentApplicationAccess: async () => true,
    })
    const capabilities = await runtime.getCapabilities()
    expect(capabilities.available).toBe(true)
    expect(fake.calls('getCapabilities').length).toBeGreaterThan(0)
    const { service, kit } = await mount(runtime)
    const context = toolContext('cli-close')
    expect((await observe(service, { action: 'listApps' }, context)).errorCode).toBeUndefined()

    await Promise.all([runtime.close(), runtime.close()])
    await runtime.close()
    expect(fake.state.disposeCalls).toBe(1)

    const afterClose = await observe(service, { action: 'getCapabilities' }, context)
    expect(afterClose.errorCode).toBe('CUA_HOST_DISPOSED')
    await unmount(kit)
    expect(fake.state.disposeCalls).toBe(1)
  })

  it('closes even if a session was never opened and reports dispose failure without leaking its cause', async () => {
    const fake = createReadOnlyFakeNative()
    const unused = createReadOnlyComputerUseRuntime({
      native: fake.native,
      presentApplicationAccess: async () => true,
    })
    await unused.close()
    expect(fake.state.disposeCalls).toBe(1)

    const failing = createReadOnlyFakeNative()
    failing.state.hooks.dispose = {
      impl: () => {
        throw new Error('raw-dispose-secret')
      },
    }
    const runtime = createReadOnlyComputerUseRuntime({
      native: failing.native,
      presentApplicationAccess: async () => true,
    })
    const first = runtime.close()
    const second = runtime.close()
    await expect(first).rejects.toMatchObject({ code: 'CUA_DISPOSE_FAILED' })
    await expect(second).rejects.toMatchObject({ code: 'CUA_DISPOSE_FAILED' })
    await first.catch((error) => {
      expect(error.message).not.toContain('raw-dispose-secret')
      expect(String(error.cause ?? '')).not.toContain('raw-dispose-secret')
    })
    expect(failing.state.disposeCalls).toBe(1)
  })
})
