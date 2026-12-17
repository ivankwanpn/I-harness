import { EventEmitter } from 'node:events'
import { readFileSync, renameSync, watch, writeFileSync } from 'node:fs'
import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { codingSubscriptions } from '@ih-neo/local-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { setModelRuntimeFactoryForTest } from '../src/model-runtime-host.mjs'

const codexFactories = vi.hoisted(() => ({ pending: [] }))
vi.mock('@ih-neo/codex-subscription', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    createCodexManagement(options) {
      const factory = codexFactories.pending.shift()
      if (!factory) throw new Error('Unexpected codex management creation')
      return factory(options)
    },
  }
})

vi.mock('node:fs', async (original) => ({ ...(await original()), watch: vi.fn() }))
const { watch: nativeWatch } = await vi.importActual('node:fs')
const delivery = { timeout: 1500, interval: 20 }
const quietMs = 350

function controlledWatcher(listener) {
  const handle = new EventEmitter()
  if (listener) handle.on('change', listener)
  handle.close = () => handle.removeAllListeners()
  return handle
}

async function fixture({ native = false } = {}) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-subscription-watch-'))
  const env = process.env
  process.env = { ...env, IH_CONFIG_DIR: root.path }
  onTestFinished(() => {
    process.env = env
    return root.remove()
  })
  const directory = join(root.path, 'coding-plans', 'openai-codex')
  const file = join(directory, 'management.json')
  await mkdir(directory, { recursive: true })
  // Windows rejects replacement while the fixture still holds a read handle.
  function replace(status, plan = null) {
    const tmp = join(directory, 'management.tmp')
    writeFileSync(tmp, JSON.stringify({ accounts: [], status, plan }))
    renameSync(tmp, file)
  }
  replace('pending')

  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
  onTestFinished(() => {
    try {
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      fetch.mockRestore()
      watch.mockReset()
    }
  })

  const watchers = []
  watch.mockImplementation((target, ...args) => {
    if (target !== directory) throw new Error('Expected the synthetic management directory')
    const handle = native
      ? nativeWatch(target, ...args)
      : controlledWatcher(args.find((a) => typeof a === 'function'))
    vi.spyOn(handle, 'close')
    watchers.push(handle)
    return handle
  })

  function open(afterState = () => {}) {
    const manager = {
      state: vi.fn(async () => {
        const state = JSON.parse(readFileSync(file, 'utf8'))
        afterState()
        return state.status === 'connected' ? { ...state, accountId: 'fixture' } : state
      }),
      close: vi.fn(),
    }
    codexFactories.pending.push((options) => {
      expect(options?.directory).toBe(directory)
      return manager
    })
    // Reach manager.state() in syncLinked without ever selecting a model route.
    const runtime = {
      directory: async () => [{ id: 'other', oauthProvider: 'openai-codex', oauthAccountId: 'other' }],
    }
    async function load(name) {
      throw new Error('Unexpected dependency: ' + name)
    }
    const restore = setModelRuntimeFactoryForTest(async (usedLoad) =>
      usedLoad === load ? runtime : undefined,
    )
    const views = []
    const changed = vi.fn(async () => {
      try {
        const { status, plan } = await api.read()
        views.push([status, plan])
      } catch (error) {
        views.push(error)
      }
    })
    const api = codingSubscriptions(load, changed)
    let closing
    const close = () =>
      (closing ??= (async () => {
        try {
          await api.close()
        } finally {
          restore()
        }
      })())
    onTestFinished(close)
    return { api, manager, changed, views, close }
  }
  return { open, replace, watchers }
}

it('shares one directory watcher across concurrent and repeated reads and releases it on close', async () => {
  const { open, watchers } = await fixture()
  const { api, manager, changed, close } = open()
  expect(watch).not.toHaveBeenCalled()
  const views = await Promise.all([api.read(), api.read(), api.read()])
  expect(views.map((v) => v.status)).toEqual(['pending', 'pending', 'pending'])
  await api.read()
  expect(watch).toHaveBeenCalledTimes(1)
  expect(watchers).toHaveLength(1)
  expect(changed).not.toHaveBeenCalled()
  await close()
  expect(watchers[0].close).toHaveBeenCalledTimes(1)
  expect(manager.close).toHaveBeenCalledTimes(1)
  await expect(api.read()).rejects.toMatchObject({ code: 'SUBSCRIPTION_UNAVAILABLE' })
  expect(watch).toHaveBeenCalledTimes(1)
})

it.each([
  ['read', 'management.json'],
  ['syncLinked', null],
])('ignores unchanged Windows protection events during changed → %s (%s)', async (method, name) => {
  const { open, watchers } = await fixture()
  // Bound the feedback loop even when every state() triggers another refresh.
  const limit = 6
  let events = 0
  const { api, changed } = open(() => {
    if (watchers.length && ++events <= limit) watchers[0].emit('change', 'change', name)
  })
  const refreshes = []
  changed.mockImplementation(() => refreshes.push(api[method]()))
  await api.read()
  await api[method]()
  expect(events).toBeGreaterThan(0)
  await delay(quietMs)
  await Promise.all(refreshes)
  expect(changed).not.toHaveBeenCalled()
  expect(events).toBeLessThan(limit)
  expect(watch).toHaveBeenCalledTimes(1)
})

it.each([
  ['rename', null],
  ['change', 'management.json'],
])('recognizes a replacement from one %s event (%s) and ignores duplicate hints', async (event, name) => {
  const { open, replace, watchers } = await fixture()
  const { api, views, changed } = open()
  await api.read()
  const [watcher] = watchers
  replace('connected', 'A')
  watcher.emit('change', event, name)
  await vi.waitFor(() => expect(views).toEqual([['connected', 'A']]), delivery)

  watcher.emit('change', 'rename', 'management.tmp')
  watcher.emit('change', 'rename', 'management.json')
  watcher.emit('change', 'change', null)
  watcher.emit('change', 'change', 'management.json')
  await delay(quietMs)
  expect(changed).toHaveBeenCalledTimes(1)
  expect(views).toEqual([['connected', 'A']])
})

it('cancels any pending notification on close', async () => {
  const { open, replace, watchers } = await fixture()
  const { api, changed, close } = open()
  changed.mockImplementation(() => {})
  await api.read()
  replace('connected')
  watchers[0].emit('change', 'rename', 'management.json')
  const beforeClose = changed.mock.calls.length
  await close()
  await delay(quietMs)
  expect(changed).toHaveBeenCalledTimes(beforeClose)
  expect(watchers[0].close).toHaveBeenCalledTimes(1)
})

it('delivers atomic changes to both windows and keeps the other watcher alive after one closes', async () => {
  const { open, replace, watchers } = await fixture({ native: true })
  const first = open()
  const second = open()
  for (const window of [first, second]) {
    expect(await window.api.read()).toMatchObject({ status: 'pending', account: null })
  }
  expect(watchers).toHaveLength(2)
  const expected = []
  for (const plan of ['A', 'B']) {
    replace('connected', plan)
    const next = ['connected', plan]
    expected.push(next)
    // Only the changed callback can populate these views.
    await vi.waitFor(() => {
      expect(first.views.at(-1)).toEqual(next)
      expect(second.views.at(-1)).toEqual(next)
    }, delivery)
  }
  await first.close()
  expect(watchers[0].close).toHaveBeenCalledTimes(1)
  expect(watchers[1].close).not.toHaveBeenCalled()
  const beforeWrite = first.changed.mock.calls.length
  replace('disconnected')
  const final = [...expected, ['disconnected', null]]
  await vi.waitFor(() => expect(second.views.at(-1)).toEqual(final.at(-1)), delivery)
  await delay(quietMs)
  expect(first.changed).toHaveBeenCalledTimes(beforeWrite)
  await second.close()
  expect(watchers[1].close).toHaveBeenCalledTimes(1)
  expect(watch).toHaveBeenCalledTimes(2)
  expect([first.views, second.views]).toEqual([expected, final])
  expect(first.changed).toHaveBeenCalledTimes(2)
  expect(second.changed).toHaveBeenCalledTimes(3)
})

it('observes the last of back-to-back same-size replacements and the next independent update', async () => {
  const { open, replace } = await fixture({ native: true })
  const { api, views } = open()
  await api.read()
  for (const plan of ['A', 'B', 'C', 'D']) replace('connected', plan)
  await vi.waitFor(() => expect(views.at(-1)).toEqual(['connected', 'D']), delivery)
  await delay(quietMs)
  expect(views.at(-1)).toEqual(['connected', 'D'])
  replace('connected', 'E')
  await vi.waitFor(() => expect(views.at(-1)).toEqual(['connected', 'E']), delivery)
  for (const view of views) expect(view).toEqual(['connected', expect.stringMatching(/^[A-E]$/)])
  expect(watch).toHaveBeenCalledTimes(1)
})
