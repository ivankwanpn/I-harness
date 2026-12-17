import path from 'node:path'
import { createFileModelRuntime } from '@ih-neo/model-runtime'
import { createCodexSubscription } from '@ih-neo/codex-subscription'
import { systemFetch } from '@ih-neo/http-transport'
import { resolveSettingsPath } from '@ih-neo/provider-config'
import { createLegacyModelClientBuilder, createLegacyProtocolRegistry } from './legacy-model-bridge.mjs'
import { localFailure } from './resource.mjs'
import {
  closeModelRuntimeHosts,
  getModelRuntimeHost,
  registerModelRuntimeHost,
} from './model-runtime-lifecycle.mjs'

let testFactory

/**
 * Narrow test seam: production always uses createFileModelRuntime with the
 * host-owned Neo transport injected into the protocol builder (Neo Chat,
 * Responses, Messages, Gemini and Bedrock; no legacy protocol adapter is
 * loaded). Tests may replace the factory only through this internal module
 * (never through runtime.load).
 */
export function setModelRuntimeFactoryForTest(factory) {
  const prior = testFactory
  let active = true
  const wrapped = async (...args) => {
    if (active) {
      const value = await factory(...args)
      if (value !== undefined) return value
    }
    return prior?.(...args)
  }
  testFactory = wrapped
  return () => {
    active = false
    if (testFactory === wrapped) testFactory = prior
  }
}

function sharedCodex(load, settingsPath) {
  if (!load || (typeof load !== 'object' && typeof load !== 'function')) return undefined
  let host = getModelRuntimeHost(load)
  if (!host) {
    host = { codex: new Map(), closing: undefined }
    registerModelRuntimeHost(load, host)
  }
  if (host.closing || host.failed)
    throw localFailure('PACKAGE_HOST_CLOSED', 'The settings host is closed.')
  const directory = path.join(path.dirname(settingsPath), 'coding-plans', 'openai-codex')
  let adapter = host.codex.get(directory)
  if (!adapter) {
    // Share the host-owned Neo system transport so per-operation runtimes do
    // not own unclosed proxy dispatchers or independent login timers.
    adapter = createCodexSubscription({ directory, fetch: systemFetch })
    host.codex.set(directory, adapter)
  }
  return adapter
}

export async function disposeModelRuntimeHost(load) {
  await closeModelRuntimeHosts(load)
}

export async function createProfileModelRuntime(load, selectedSettingsPath) {
  if (load?.signal?.aborted)
    throw localFailure('PACKAGE_HOST_CLOSED', 'The settings host is closed.')
  const createDefault = async () => {
    const settingsPath = selectedSettingsPath ?? resolveSettingsPath()
    const codex = sharedCodex(load, settingsPath)
    return createFileModelRuntime({
      settingsPath,
      credentialsPath: path.join(path.dirname(settingsPath), 'credentials.json'),
      registry: createLegacyProtocolRegistry(),
      buildClient: createLegacyModelClientBuilder(load, { fetch: systemFetch }),
      ...(codex ? { codex } : {}),
    })
  }
  if (typeof testFactory === 'function') {
    const value = await testFactory(load, selectedSettingsPath, createDefault)
    if (value !== undefined) return value
  }
  return createDefault()
}
