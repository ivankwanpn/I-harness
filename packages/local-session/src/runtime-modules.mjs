import { realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { localFailure } from './resource.mjs'
import { createPackageHost } from '@ih-neo/package-host'
import legacyRuntimeDebt from './legacy-runtime-debt.json' with { type: 'json' }
import { closeModelRuntimeHosts } from './model-runtime-lifecycle.mjs'

export const protocolAdapters = Object.freeze(
  Object.fromEntries(
    legacyRuntimeDebt.entries
      .filter((entry) => entry.adapter)
      .map(({ id, adapter: { key, factory, protocol } }) => [key, { entry: id, factory, protocol }]),
  ),
)
/** Named public entry points that must resolve inside a portable worker's own runtime. */
export const runtimeEntries = Object.freeze(
  /** @type {const} */ (legacyRuntimeDebt.entries.map(({ id }) => id)),
)

/** @typedef {(typeof runtimeEntries)[number]} RuntimeEntry */
/** @typedef {{load(entry: RuntimeEntry, scope: import('@ih-neo/package-host').PackageScope): object | undefined | Promise<object | undefined>}} RuntimeServices */

/** A development host and a portable resolve the same public entries.
 * @param {string | RuntimeServices} directory
 */
export async function openRuntime(directory) {
  const unavailable = () =>
    localFailure('RUNTIME_UNAVAILABLE', 'Select an IH gateway runtime containing the required public entry.')
  const injected = typeof directory === 'object' && directory !== null && typeof directory.load === 'function'
  if (!injected && typeof directory !== 'string') throw unavailable()
  const root = injected
    ? undefined
    : await realpath(path.resolve(directory)).catch(() => {
        throw unavailable()
      })
  const from = root && createRequire(path.join(root, 'cli', 'package.json'))
  async function legacyModule(id) {
    let entry
    try {
      entry = await realpath(from.resolve('@i-harness/' + id))
    } catch {
      throw unavailable()
    }
    const relative = path.relative(root, entry)
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      throw unavailable()
    return import(pathToFileURL(entry).href)
  }
  const host = createPackageHost(
    runtimeEntries.map((id) => ({
      id,
      async mount(scope) {
        if (injected) {
          const entry = await directory.load(id, scope)
          if (!entry) throw unavailable()
          return entry
        }
        return legacyModule(id)
      },
    })),
  )
  /** @param {RuntimeEntry} name */
  async function load(name) {
    if (!runtimeEntries.includes(name))
      throw localFailure(
        'RUNTIME_ENTRY_UNQUALIFIED',
        'This package entry has not been selected for the Neo runtime.',
      )
    try {
      return await host.mount(name)
    } catch (cause) {
      if (cause.code === 'PACKAGE_MOUNT_FAILED' && cause.cause) throw cause.cause
      throw cause
    }
  }
  // Transitional cleanup only. Protocol adapters still loaded from the gateway
  // import their own process-wide legacy @i-harness/http-transport singleton.
  // Hosts close that singleton through this hook until P5 removes the adapters.
  // It is not part of runtimeEntries and new consumers must not fetch through it.
  async function closeLegacyTransport() {
    let entry
    try {
      if (injected) {
        entry = await directory.load.call(directory, 'http-transport')
      } else {
        entry = await legacyModule('http-transport')
      }
    } catch {
      return
    }
    await entry?.closeSystemFetch?.()
  }
  const lifetime = new AbortController()
  return Object.assign(load, {
    signal: lifetime.signal,
    close() {
      lifetime.abort()
      return host.close().finally(() => closeModelRuntimeHosts(load))
    },
    closeLegacyHttpTransport: closeLegacyTransport,
  })
}

/** Transitional host cleanup hook for the legacy gateway transport singleton.
 * Only closes infrastructure still used by gateway-loaded protocol adapters; it
 * does not expose that transport to Neo callers. */
export async function closeLegacyHttpTransport(load) {
  await load?.closeLegacyHttpTransport?.()
}
