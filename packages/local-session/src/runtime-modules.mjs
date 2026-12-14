import { realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { localFailure } from './resource.mjs'
import { createPackageHost } from '@ih-neo/package-host'

export const protocolAdapters = Object.freeze(
  /** @type {const} */ ({
    chat: {
      entry: 'llm-openai-compatible',
      factory: 'createOpenAICompatibleClient',
      protocol: 'openai-compatible',
    },
    responses: { entry: 'llm-openai', factory: 'createOpenAIClient', protocol: 'openai-responses' },
    messages: { entry: 'llm-anthropic', factory: 'createAnthropicClient', protocol: 'anthropic-messages' },
    gemini: { entry: 'llm-gemini', factory: 'createGeminiClient', protocol: 'gemini' },
    bedrock: { entry: 'llm-bedrock', factory: 'createBedrockClient', protocol: 'bedrock' },
  }),
)
/** Named public entry points that must resolve inside a portable worker's own runtime. */
export const runtimeEntries = Object.freeze(
  /** @type {const} */ ([
    'session-commit-log',
    'fs-lock',
    'image-validation',
    'settings',
    'credentials',
    'coding-plans',
    'provider-runtime/file',
    'http-transport',
    ...Object.values(protocolAdapters).map((adapter) => adapter.entry),
  ]),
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
  const host = createPackageHost(
    runtimeEntries.map((id) => ({
      id,
      async mount(scope) {
        if (injected) {
          const entry = await directory.load(id, scope)
          if (!entry) throw unavailable()
          return entry
        }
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
  const lifetime = new AbortController()
  return Object.assign(load, {
    signal: lifetime.signal,
    close() {
      lifetime.abort()
      return host.close()
    },
  })
}
