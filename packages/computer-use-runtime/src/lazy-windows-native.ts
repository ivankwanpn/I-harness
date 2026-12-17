import type {
  ActionResult,
  ApplicationSelector,
  AxReadOptions,
  AxSnapshot,
  CuaAppInfo,
  CuaCapabilities,
  CuaMethod,
  CuaScreenshot,
  CuaWindowInfo,
  NativeCall,
  NativeCuaPort,
  WindowSize,
} from '@ih-neo/computer-use'
import type { ComputerUseNativePort } from '@ih-neo/computer-use-host'
import { createWindowsNativeCuaPort } from '@ih-neo/computer-use-windows'

export type WindowsNativePortFactory = () => ComputerUseNativePort

const DISPOSED_MESSAGE = 'The Windows read-only computer-use provider has been disposed.'

/**
 * Defer even construction of the Windows provider until the first native
 * operation. The host checks the port surface synchronously at runtime
 * construction, so this adapter presents the full read-only NativeCuaPort
 * without spawning PowerShell or touching the OS. `dispose()` before first use
 * never constructs the provider; a provider that was constructed is disposed
 * exactly once and failures are propagated without retry.
 */
export function createLazyWindowsNativePort(
  factory: WindowsNativePortFactory = () => createWindowsNativeCuaPort(),
): ComputerUseNativePort {
  if (typeof factory !== 'function') throw new TypeError('A native provider factory is required.')
  let port: ComputerUseNativePort | undefined
  let disposed = false
  let disposePromise: Promise<void> | undefined

  function get(): ComputerUseNativePort {
    if (disposed) throw new Error(DISPOSED_MESSAGE)
    if (port === undefined) port = factory()
    return port
  }

  return {
    async getCapabilities(): Promise<CuaCapabilities> {
      return get().getCapabilities()
    },
    async listApps(): Promise<readonly CuaAppInfo[]> {
      return get().listApps()
    },
    async findApps(query: string | null): Promise<readonly CuaAppInfo[]> {
      return get().findApps(query)
    },
    async resolveApp(selector: string): Promise<ApplicationSelector> {
      return get().resolveApp(selector)
    },
    async selectApp(appId: string): Promise<string> {
      return get().selectApp(appId)
    },
    async launchApp(appId: string): Promise<ActionResult> {
      return get().launchApp(appId)
    },
    async listWindows(appHandle: string): Promise<readonly CuaWindowInfo[]> {
      return get().listWindows(appHandle)
    },
    async windowSize(appHandle: string, windowId: string): Promise<WindowSize> {
      return get().windowSize(appHandle, windowId)
    },
    async activate(appHandle: string, windowId?: string): Promise<ActionResult> {
      return get().activate(appHandle, windowId)
    },
    async show(appHandle: string, windowId?: string): Promise<ActionResult> {
      return get().show(appHandle, windowId)
    },
    async readAccessibility(
      appHandle: string,
      windowId: string | undefined,
      options: AxReadOptions,
    ): Promise<AxSnapshot> {
      return get().readAccessibility(appHandle, windowId, options)
    },
    async screenshot(appHandle: string, windowId: string): Promise<CuaScreenshot> {
      return get().screenshot(appHandle, windowId)
    },
    async dispatch(appHandle: string, windowId: string, call: NativeCall): Promise<ActionResult> {
      return get().dispatch(appHandle, windowId, call)
    },
    async getInputActivity() {
      const current = get()
      if (typeof current.getInputActivity !== 'function') {
        throw new Error('The computer-use provider does not support input-activity sampling.')
      }
      return current.getInputActivity()
    },
    dispose(): Promise<void> {
      if (disposePromise !== undefined) return disposePromise
      disposed = true
      const current = port
      port = undefined
      const dispose = current?.dispose
      disposePromise =
        current === undefined || dispose === undefined
          ? Promise.resolve()
          : Promise.resolve().then(() => dispose.call(current))
      return disposePromise
    },
  }
}

/**
 * The Windows provider is read-only. Only these methods exist on the default
 * provider; tests can use this list to assert the runtime never reaches for an
 * input or activation method.
 */
export const READ_ONLY_NATIVE_METHODS: readonly CuaMethod[] = Object.freeze([
  'listApps',
  'findApps',
  'getApp',
  'listWindows',
  'getState',
  'screenshot',
])
