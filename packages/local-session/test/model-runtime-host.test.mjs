import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { openRuntime } from '../src/runtime-modules.mjs'
import { createProfileModelRuntime, disposeModelRuntimeHost } from '../src/model-runtime-host.mjs'

const hook = vi.hoisted(() => ({ created: [], closed: 0, onClose: null }))
vi.mock('@ih-neo/codex-subscription', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    createCodexSubscription(options) {
      const inner = actual.createCodexSubscription(options)
      const entry = { options, closes: 0, wrapper: undefined }
      const wrapper = {
        ...inner,
        async close() {
          entry.closes += 1
          hook.closed += 1
          await hook.onClose?.(entry)
          await inner.close()
        },
      }
      entry.wrapper = wrapper
      hook.created.push(entry)
      return wrapper
    },
  }
})

beforeEach(() => {
  hook.created.length = 0
  hook.closed = 0
  hook.onClose = null
})

test('shares one Neo codex adapter per host directory and closes it with the host runtime loader', async () => {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-model-host-'))
  onTestFinished(() => scratch.remove())
  const config = path.join(scratch.path, 'config')
  await mkdir(config)
  const settingsPath = path.join(config, 'settings.json')
  const load = await openRuntime({
    load() {
      throw new Error('The directory operation must not load a legacy adapter')
    },
  })
  const first = await createProfileModelRuntime(load, settingsPath)
  const second = await createProfileModelRuntime(load, settingsPath)
  expect(hook.created).toHaveLength(1)
  expect(hook.created[0].options.directory).toBe(
    path.join(config, 'coding-plans', 'openai-codex'),
  )
  // The shared adapter is host-owned: closing a per-operation runtime must not close it.
  await first.close?.()
  await second.close?.()
  expect(hook.closed).toBe(0)
  await expect(first.directory()).resolves.toEqual([])
  await load.close()
  expect(hook.closed).toBe(1)
  await expect(createProfileModelRuntime(load, settingsPath)).rejects.toMatchObject({
    code: 'PACKAGE_HOST_CLOSED',
  })
  await disposeModelRuntimeHost(load)
  expect(hook.closed).toBe(1)
})

test('closes multiple directories fail-closed, rejects new runtimes while closing or failed, and retries only failed handles', async () => {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-model-host-multi-'))
  onTestFinished(() => scratch.remove())
  const configA = path.join(scratch.path, 'config-a')
  const configB = path.join(scratch.path, 'config-b')
  await mkdir(configA)
  await mkdir(configB)
  const firstPath = path.join(configA, 'settings.json')
  const secondPath = path.join(configB, 'settings.json')
  const load = await openRuntime({
    load() {
      throw new Error('The directory operation must not load a legacy adapter')
    },
  })
  await createProfileModelRuntime(load, firstPath)
  await createProfileModelRuntime(load, secondPath)
  expect(hook.created).toHaveLength(2)
  const [first, second] = hook.created
  hook.onClose = async (entry) => {
    if (entry === first && entry.closes === 1) throw new Error('close-fail')
  }
  const closing = disposeModelRuntimeHost(load)
  const duplicate = disposeModelRuntimeHost(load)
  await expect(closing).rejects.toThrow('close-fail')
  await expect(duplicate).rejects.toThrow('close-fail')
  expect(first.closes).toBe(1)
  expect(second.closes).toBe(1)
  await expect(createProfileModelRuntime(load, firstPath)).rejects.toMatchObject({
    code: 'PACKAGE_HOST_CLOSED',
  })
  expect(hook.created).toHaveLength(2)
  await expect(disposeModelRuntimeHost(load)).resolves.toBeUndefined()
  expect(first.closes).toBe(2)
  expect(second.closes).toBe(1)
  expect(hook.created).toHaveLength(2)
  // After a successful retry the host is gone; a fresh runtime is tracked normally.
  await createProfileModelRuntime(load, firstPath)
  expect(hook.created).toHaveLength(3)
  await expect(disposeModelRuntimeHost(load)).resolves.toBeUndefined()
  expect(hook.created).toHaveLength(3)
  await expect(createProfileModelRuntime(load, firstPath)).resolves.toBeDefined()
  await expect(disposeModelRuntimeHost(load)).resolves.toBeUndefined()
})

test('loader close finally cleanup surfaces adapter close rejection and retains a retry handle', async () => {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-model-host-loader-'))
  onTestFinished(() => scratch.remove())
  const config = path.join(scratch.path, 'config')
  await mkdir(config)
  const settingsPath = path.join(config, 'settings.json')
  const load = await openRuntime({
    load() {
      throw new Error('The directory operation must not load a legacy adapter')
    },
  })
  await createProfileModelRuntime(load, settingsPath)
  expect(hook.created).toHaveLength(1)
  const entry = hook.created[0]
  hook.onClose = async () => {
    if (entry.closes === 1) throw new Error('loader-close-fail')
  }
  await expect(load.close()).rejects.toThrow('loader-close-fail')
  expect(entry.closes).toBe(1)
  await expect(disposeModelRuntimeHost(load)).resolves.toBeUndefined()
  expect(entry.closes).toBe(2)
})
