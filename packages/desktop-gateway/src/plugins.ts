import { AsyncLocalStorage } from "node:async_hooks"
import { resolve } from "node:path"
import { FsWatchError, type FsWatchService } from "@i-harness/fs-watch"
import { createManagedPluginRegistry } from "@i-harness/plugin-registry/managed"

export type PluginCommand =
  | { action: "source/add"; source: string }
  | { action: "source/refresh" | "source/remove"; name: string }
  | { action: "install" | "uninstall" | "enable" | "disable"; id: string }
function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 4096 || value.includes("\0")) throw new Error("Invalid plugin parameter")
  return value
}
export function createDesktopPlugins(root: string, options?: { watch: FsWatchService; workspace?: string }) {
  let watchError: string | undefined
  const managed = createManagedPluginRegistry({ root, workspace: options?.workspace }, options ? { acquireStateWatch(path) {
    const lease = options.watch.acquire({ roots: [path], persistent: false })
    const normalize = (value: string) => { const absolute = resolve(value); return process.platform === "win32" ? absolute.toLowerCase() : absolute }
    const selected = normalize(path)
    return { ready: lease.ready, close: () => lease.close(), subscribe: listener => lease.subscribe(event => {
      if (event.kind === "unavailable") { const error = new FsWatchError(event.code, `Plugin state watch unavailable: ${event.code}`); watchError = String(error); listener({ kind: "unavailable", error }) }
      else if (event.kind === "reset") { watchError = undefined; listener({ kind: "reset" }) }
      else if (event.changes.some(change => normalize(change.path) === selected)) listener({ kind: "changed" })
    }) }
  } } : {})
  const diagnostics = new Map<string, string[]>()
  let refresh: (() => Promise<void>) | undefined
  let refreshError: string | undefined
  const refreshScope = new AsyncLocalStorage<{ token?: object; active: boolean }>()
  let activeMutation: object | undefined
  let operations: Promise<void> = Promise.resolve()
  let closed = false

  // A mutation owns both its persisted state and the live application of that
  // state. Watch notifications and explicit refreshes wait at the same boundary.
  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(new Error("Plugin registry is closed"))
    if (refreshScope.getStore()?.active) return Promise.reject(new Error("Cannot queue a plugin operation from its refresh callback"))
    const job = operations.then(operation)
    operations = job.then(() => {}, () => {})
    return job
  }
  async function apply(token?: object) {
    const scope = { token, active: true }
    try {
      await refreshScope.run(scope, async () => { await refresh?.() })
      refreshError = undefined
    } catch (error) {
      refreshError = String(error)
      throw error
    } finally { scope.active = false }
  }
  function assertSelectionAllowed(message: string) {
    const scope = refreshScope.getStore()
    if ((!scope?.active && closed) || (activeMutation && (!scope?.active || scope.token !== activeMutation))) {
      throw new Error(message)
    }
  }
  async function write(value: unknown) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid plugin command")
    const command = value as Record<string, unknown>
    await managed.run(async (registry) => {
      switch (command.action) {
        case "source/add": await registry.addSource(text(command.source)); break
        case "source/refresh": await registry.refreshSource(text(command.name)); break
        case "source/remove": await registry.removeSource(text(command.name)); break
        case "install": await registry.install(text(command.id)); break
        case "uninstall": await registry.uninstall(text(command.id)); break
        case "enable": await registry.enable(text(command.id)); break
        case "disable": await registry.disable(text(command.id)); break
        default: throw new Error("Unknown plugin command")
      }
    })
  }
  return {
    refresh: () => enqueue(() => apply()),
    async state() {
      // Self-heal a stale refresh error: a watcher can miss the last event when
      // the registry path is replaced (for example a file briefly becoming a
      // directory), leaving a permanent error in the UI until restart.
      if (refreshError !== undefined && !refreshScope.getStore()?.active) await enqueue(() => apply()).catch(() => {})
      return managed.run(async (registry) => ({ sources: await registry.listSources({ fetchMissing: false }), ...(await registry.catalog({ fetchMissing: false })), diagnostics: Object.fromEntries(diagnostics), ...((watchError ?? refreshError) !== undefined ? { refreshError: watchError ?? refreshError } : {}) }))
    },
    bindRefresh(callback: () => Promise<void>) {
      if (closed) throw new Error("Plugin registry is closed")
      refresh = callback
      return managed.observe(() => closed ? Promise.resolve() : enqueue(() => apply()), error => { refreshError = String(error) })
    },
    commands: () => managed.run((registry) => registry.runtimeInputs().commandDescriptors.map(({ name, description, argumentHints }) => ({ name, description, argumentHints }))),
    report(sessionId: string, messages: string[]) {
      diagnostics.delete(sessionId); diagnostics.set(sessionId, messages.slice(-100))
      while (diagnostics.size > 100) diagnostics.delete(diagnostics.keys().next().value!)
    },
    inputs: () => managed.run((registry) => registry.runtimeInputs()),
    /** A synchronous original-registry witness for pre-acquisition selection.
     * It carries no mount or execution authority. */
    inputsWitness: () => managed.run((registry) => {
      assertSelectionAllowed("Plugin mutation pending during selection")
      const method = registry.runtimeInputs
      const inputs = structuredClone(method.call(registry))
      const snapshot = JSON.stringify(inputs)
      return Object.freeze({
        inputs,
        assertCurrent() {
          assertSelectionAllowed("Plugin inputs changed after selection")
          if (registry.runtimeInputs !== method || JSON.stringify(inputs) !== snapshot || JSON.stringify(method.call(registry)) !== snapshot) {
            throw new Error("Plugin inputs changed after selection")
          }
        },
      })
    }),
    mutate(value: unknown) {
      return enqueue(async () => {
        const token = {}
        activeMutation = token
        try {
          await write(value)
          try { await apply(token) }
          catch (cause) { throw new Error("Plugin settings were saved, but live update failed; retry the operation", { cause }) }
          return { ok: true }
        } finally { activeMutation = undefined }
      })
    },
    close: async () => {
      managed.assertCanClose()
      if (refreshScope.getStore()?.active) throw new Error("Cannot close plugin registry from its refresh callback")
      closed = true
      await operations
      await managed.close()
    },
  }
}
