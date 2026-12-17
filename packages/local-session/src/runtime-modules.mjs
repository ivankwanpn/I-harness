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
/** Named public entry points accepted by the compatibility surface. Neo uses none. */
export const runtimeEntries = Object.freeze(
  /** @type {const} */ (legacyRuntimeDebt.entries.map(({ id }) => id)),
)

/** @typedef {(typeof runtimeEntries)[number]} RuntimeEntry */
/** @typedef {{load(entry: RuntimeEntry, scope: import('@ih-neo/package-host').PackageScope): object | undefined | Promise<object | undefined>}} RuntimeServices */

/**
 * Neo sessions, provider settings and model adapters are statically imported
 * from public `@ih-neo/*` packages. The legacy gateway/node_modules directory
 * is neither read nor required: the optional argument is accepted only for
 * host compatibility and is ignored. An injected `runtime` object likewise
 * never receives a load call, and the returned host serves no legacy entries.
 * @param {string | RuntimeServices} [_legacyRuntime]
 */
export async function openRuntime(_legacyRuntime) {
  const host = createPackageHost([])
  /** @param {string} _name */
  async function load(_name) {
    throw localFailure(
      'RUNTIME_ENTRY_UNQUALIFIED',
      'This package entry has not been selected for the Neo runtime.',
    )
  }
  const lifetime = new AbortController()
  return Object.assign(load, {
    signal: lifetime.signal,
    close() {
      lifetime.abort()
      return host.close().finally(() => closeModelRuntimeHosts(load))
    },
  })
}
