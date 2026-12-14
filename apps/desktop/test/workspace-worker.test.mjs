import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtempDisposable, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startDesktopWorker } from '../src/worker.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const integration = it.skipIf(!runtime)

async function worker() {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-workspace-worker-'))
  const root = scratch.path
  const home = path.join(root, 'state')
  const child = fork(new URL('../src/worker.mjs', import.meta.url), [], {
    cwd: root,
    execArgv: ['--no-experimental-sqlite'],
    env: {
      IH_CONFIG_DIR: path.join(root, 'config'),
      IH_NEO_HOME: home,
      HOME: root,
      USERPROFILE: root,
      TEMP: root,
      TMP: root,
      TMPDIR: root,
      SystemRoot: process.env.SystemRoot,
    },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
  })
  const exited = once(child, 'close')
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
    await scratch.remove()
  })
  const events = []
  const pending = new Map()
  child.on('message', (msg) => {
    if (msg.event) return events.push(msg)
    const key = JSON.stringify([msg.channel, msg.id])
    const task = pending.get(key)
    pending.delete(key)
    if (msg.ok) task?.resolve(msg.value)
    else task?.reject(msg.error)
  })
  child.on('close', () => {
    for (const task of pending.values()) task.reject(Error('Worker closed before replying'))
  })
  function client(channel) {
    let serial = 0
    return (kind, data = {}) => {
      const id = ++serial
      const task = Promise.withResolvers()
      pending.set(JSON.stringify([channel, id]), task)
      const payload = kind === 'init' ? { config: { home, runtime, ...data } } : { params: data }
      child.send({ channel, kind, id, ...payload }, (err) => {
        if (err) task.reject(err)
      })
      return task.promise
    }
  }
  return { root, child, exited, events, client }
}

integration(
  'keeps identical session and RPC ids separate in one child until shutdown-all',
  async () => {
    const { root, child, exited, events, client } = await worker()
    const first = path.join(root, 'first')
    const second = path.join(root, 'second')
    await Promise.all([mkdir(first), mkdir(second)])
    const a = randomUUID()
    const b = randomUUID()
    const left = client(a)
    const right = client(b)
    const home = client(randomUUID())
    const session = { sessionId: 'same' }
    await Promise.all([
      left('init', { workspace: first, session: 'same', propose: true }),
      right('init', { workspace: second, session: 'same' }),
      home('init', { mode: 'home' }),
    ])
    const [one, two, start] = await Promise.all([left('bootstrap'), right('bootstrap'), home('bootstrap')])
    expect(one).toMatchObject({ workspace: await realpath(first), initialSession: 'same', propose: true })
    expect(two).toMatchObject({ workspace: await realpath(second), initialSession: 'same', propose: false })
    expect(start).toMatchObject({ mode: 'home', workspace: null })
    expect(new Set([one.windowId, two.windowId, start.windowId]).size).toBe(3)
    expect(one.sessionScope).not.toBe(two.sessionScope)
    const [leftView, rightView] = await Promise.all([left('open', session), right('open', session)])
    expect(leftView).toMatchObject({ ...session, writable: true })
    expect(rightView).toMatchObject({ ...session, writable: false })
    await expect(home('open', session)).rejects.toMatchObject({ code: 'WORKSPACE_REQUIRED' })

    const note = { ...session, id: 'local', title: 'Local', body: 'First', expectedRevision: null }
    await left('notes/save', note)
    expect(await right('notes/read', { ...session, id: note.id })).toBeNull()
    await expect(right('init', { workspace: first })).rejects.toMatchObject({
      code: 'DESKTOP_OPERATION_FAILED',
    })
    await left('shutdown')
    await expect(left('bootstrap')).rejects.toMatchObject({ code: 'DESKTOP_OPERATION_FAILED' })
    expect(await right('bootstrap')).toEqual(two)
    await right('notes/save', { ...note, id: 'other', body: 'Second' })
    expect(events.filter((m) => m.event.type === 'notes/changed')).toMatchObject([
      { channel: a, event: { ...session, noteId: 'local' } },
      { channel: b, event: { ...session, noteId: 'other' } },
    ])
    expect(await home('bootstrap')).toEqual(start)
    child.send({ kind: 'shutdown-all' })
    expect(await exited).toEqual([0, null])
    expect(child.connected).toBe(false)
  },
  15000,
)

integration(
  'replies to the untagged audit client and exits on its shutdown',
  async () => {
    const { root, client, exited } = await worker()
    const workspace = path.join(root, 'audit')
    await mkdir(workspace)
    const rpc = client()
    await rpc('init', { workspace })
    expect(await rpc('open', { sessionId: 'book' })).toMatchObject({ sessionId: 'book', writable: false })
    await rpc('shutdown')
    expect(await exited).toEqual([0, null])
  },
  10000,
)

function simulatedWorker(createHost) {
  const messages = []
  const ipc = Object.assign(new EventEmitter(), {
    connected: true,
    send: (msg) => messages.push(msg),
    disconnect() {
      this.connected = false
      this.emit('disconnect')
    },
  })
  startDesktopWorker(ipc, createHost)
  const [receive] = ipc.listeners('message')
  return { ipc, messages, receive }
}

it('routes simultaneous browser results and diagnostic cancellation by channel and request', async () => {
  const a = randomUUID()
  const b = randomUUID()
  const finish = Promise.withResolvers()
  const signals = new Map()
  const { receive, messages } = simulatedWorker(async ({ name }) => ({
    async request(kind, params, signal) {
      if (kind === 'services/login')
        await params.openExternal('https://example.invalid/' + name, new AbortController().signal)
      if (kind === 'diagnostics/read') {
        signals.set(name, signal)
        await finish.promise
        signal.throwIfAborted()
      }
      return name
    },
    close() {},
  }))
  await receive({ channel: a, kind: 'init', id: 1, config: { name: 'first' } })
  await receive({ channel: b, kind: 'init', id: 1, config: { name: 'second' } })
  const pending = [a, b].flatMap((channel) => [
    receive({ channel, id: 2, kind: 'services/login' }),
    receive({ channel, id: 3, kind: 'diagnostics/read' }),
  ])
  await vi.waitFor(() => expect(signals.size).toBe(2))
  expect(messages.filter((m) => m.openMcp)).toEqual([
    { channel: a, openMcp: 2, url: 'https://example.invalid/first' },
    { channel: b, openMcp: 2, url: 'https://example.invalid/second' },
  ])
  await receive({ channel: b, kind: 'mcp/browser-result', request: 2, opened: false })
  await receive({ channel: a, kind: 'mcp/browser-result', request: 2, opened: true })
  await receive({ channel: b, kind: 'discard-diagnostic', request: 4 })
  await receive({ channel: a, kind: 'discard-diagnostic', request: 3 })
  expect(signals.get('first').aborted).toBe(true)
  expect(signals.get('second').aborted).toBe(false)
  finish.resolve()
  await Promise.all(pending)
  const failed = { code: 'DESKTOP_OPERATION_FAILED', message: 'DESKTOP_OPERATION_FAILED' }
  expect(messages).toEqual(
    expect.arrayContaining([
      { channel: a, id: 2, ok: true, value: 'first' },
      { channel: b, id: 2, ok: false, error: failed },
      { channel: a, id: 3, ok: false, error: failed },
      { channel: b, id: 3, ok: true, value: 'second' },
    ]),
  )
  await receive({ kind: 'shutdown-all' })
})

it('keeps shared transports alive on a failed channel close and drains each only once', async () => {
  const a = randomUUID()
  const b = randomUUID()
  const shared = { closeSystemFetch: vi.fn() }
  const other = { closeSystemFetch: vi.fn() }
  const first = vi.fn(() => {
    throw Object.assign(Error('private detail'), { code: 'CLOSE_FAILED' })
  })
  const second = vi.fn()
  const { ipc, receive, messages } = simulatedWorker(async ({ name }, emit, register) => {
    register(shared)
    if (name === 'first') register(other)
    return {
      close: name === 'first' ? first : second,
      request: () => shared.closeSystemFetch.mock.calls.length,
    }
  })
  await receive({ channel: a, kind: 'init', id: 1, config: { name: 'first' } })
  await receive({ channel: b, kind: 'init', id: 1, config: { name: 'second' } })
  await receive({ channel: a, kind: 'shutdown', id: 2 })
  expect(messages.at(-1)).toEqual({
    channel: a,
    id: 2,
    ok: false,
    error: { code: 'CLOSE_FAILED', message: 'CLOSE_FAILED' },
  })
  await receive({ kind: 'shutdown', id: 3 })
  await receive({ channel: b, kind: 'shutdown-all', id: 4 })
  expect(ipc.connected).toBe(true)
  expect(second).not.toHaveBeenCalled()
  expect(other.closeSystemFetch).not.toHaveBeenCalled()
  await receive({ channel: b, kind: 'bootstrap', id: 2 })
  expect(messages.at(-1)).toEqual({ channel: b, id: 2, ok: true, value: 0 })
  await receive({ kind: 'shutdown-all' })
  expect(ipc.connected).toBe(false)
  for (const close of [first, second, shared.closeSystemFetch, other.closeSystemFetch])
    expect(close).toHaveBeenCalledTimes(1)
})

it('drains an initializing host and an ongoing channel shutdown on parent disconnect', async () => {
  const a = randomUUID()
  const b = randomUUID()
  const gate = Promise.withResolvers()
  const first = vi.fn(() => gate.promise)
  const second = vi.fn()
  const transport = { closeSystemFetch: vi.fn() }
  const late = { closeSystemFetch: vi.fn() }
  const { ipc, receive } = simulatedWorker(async ({ wait }, emit, register) => {
    if (wait) await gate.promise
    register(wait ? late : transport)
    return { close: wait ? second : first }
  })
  await receive({ channel: a, kind: 'init', id: 1, config: {} })
  const init = receive({ channel: b, kind: 'init', id: 1, config: { wait: true } })
  const close = receive({ channel: a, kind: 'shutdown', id: 2 })
  ipc.disconnect()
  await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(1))
  expect(transport.closeSystemFetch).not.toHaveBeenCalled()
  gate.resolve()
  await Promise.all([init, close])
  await vi.waitFor(() => expect(transport.closeSystemFetch).toHaveBeenCalledTimes(1))
  expect(late.closeSystemFetch).toHaveBeenCalledTimes(1)
  expect(first).toHaveBeenCalledTimes(1)
  expect(second).toHaveBeenCalledTimes(1)
  expect(second).toHaveBeenCalledBefore(transport.closeSystemFetch)
})

it('waits for all hosts before closing transports even when both stages fail', async () => {
  const gate = Promise.withResolvers()
  const fail = vi.fn(() => {
    throw Error('private detail')
  })
  const finish = vi.fn(() => gate.promise)
  const broken = {
    closeSystemFetch: vi.fn(() => {
      throw Error('transport detail')
    }),
  }
  const other = { closeSystemFetch: vi.fn() }
  const { ipc, receive, messages } = simulatedWorker(async ({ fails }, emit, register) => {
    register(fails ? broken : other)
    return { close: fails ? fail : finish }
  })
  for (const fails of [true, false])
    await receive({ channel: randomUUID(), kind: 'init', id: 1, config: { fails } })
  const stop = receive({ kind: 'shutdown-all' })
  await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(1))
  expect(ipc.connected).toBe(true)
  expect(broken.closeSystemFetch).not.toHaveBeenCalled()
  gate.resolve()
  await stop
  expect(ipc.connected).toBe(false)
  expect(ipc.exitCode).toBe(1)
  expect(messages).toHaveLength(2)
  for (const close of [fail, finish, broken.closeSystemFetch, other.closeSystemFetch])
    expect(close).toHaveBeenCalledTimes(1)
})
