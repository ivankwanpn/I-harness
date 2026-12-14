import { EventEmitter, getEventListeners } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { probeWindowsSandbox } from '@ih-neo/windows-sandbox'

const native = vi.hoisted(() => ({
  spawn: vi.fn(), lstat: vi.fn(), release: vi.fn(), platform: vi.fn(), machine: vi.fn(),
}))
vi.mock('node:child_process', () => ({ spawn: native.spawn }))
vi.mock('node:fs/promises', () => ({ lstat: native.lstat }))
vi.mock('node:os', () => ({ release: native.release, platform: native.platform, machine: native.machine }))

const root = 'C:\\Windows'
const local = 'C:\\Fixtures\\Local'
const system = root + '\\System32'
const alias = local + '\\Microsoft\\WindowsApps\\wsb.exe'
const absent = Object.assign(new Error('fixture'), { code: 'ENOENT' })

function pendingQuery() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.kill = vi.fn()
  return child
}

function answer(state, code = 0) {
  const child = pendingQuery()
  queueMicrotask(() => {
    child.stdout.emit('data', Buffer.from(state))
    child.emit('close', code)
  })
  return child
}

beforeEach(() => {
  vi.stubEnv('SystemRoot', root)
  vi.stubEnv('LOCALAPPDATA', local)
  native.platform.mockReturnValue('win32')
  native.machine.mockReturnValue('x86_64')
  native.release.mockReturnValue('10.0.26100')
  native.lstat.mockResolvedValue({ isFile: () => true })
  native.spawn.mockImplementation(() => answer('1'))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.resetAllMocks()
})

describe('Windows Sandbox prerequisites', () => {
  it('skips both filesystem and feature queries on other systems', async () => {
    native.platform.mockReturnValue('linux')
    expect(await probeWindowsSandbox()).toEqual({ platform: 'other', status: 'unavailable' })
    expect(native.spawn).not.toHaveBeenCalled()
    expect(native.lstat).not.toHaveBeenCalled()
  })

  it('identifies the prerequisites without running the client or trusting a command search', async () => {
    const result = await probeWindowsSandbox()
    expect(result).toEqual({
      platform: 'win32', architecture: 'supported', cliBuild: 'supported', feature: 'enabled',
      client: 'present', cli: 'present', status: 'prerequisites-present',
    })
    expect(Object.isFrozen(result)).toBe(true)
    expect(native.spawn).toHaveBeenCalledTimes(1)
    const [program, args, options] = native.spawn.mock.calls[0]
    expect(program).toBe(system + '\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(args.slice(0, -1)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'])
    expect(args.at(-1)).toContain('Get-CimInstance -ClassName Win32_OptionalFeature')
    expect(args.at(-1)).toContain("Name='Containers-DisposableClientVM'")
    expect(options).toMatchObject({ shell: false, cwd: system, windowsHide: true, env: { PATH: system } })
    expect(options.env).not.toHaveProperty('LOCALAPPDATA')
    expect(native.lstat.mock.calls.flat().sort()).toEqual([system + '\\WindowsSandbox.exe', system + '\\wsb.exe'])
  })

  it('does a fresh check after a host change and understands the Store alias', async () => {
    native.spawn.mockImplementationOnce(() => answer('2'))
    native.lstat.mockRejectedValue(absent)
    expect(await probeWindowsSandbox()).toMatchObject({
      status: 'unavailable', feature: 'disabled', client: 'missing', cli: 'missing',
    })
    native.lstat.mockImplementation(async (path) => {
      if (path === system + '\\wsb.exe') throw absent
      return { isFile: () => true }
    })
    expect(await probeWindowsSandbox()).toMatchObject({
      status: 'prerequisites-present', feature: 'enabled', client: 'present', cli: 'present',
    })
    expect(native.lstat).toHaveBeenCalledWith(alias)
    expect(native.spawn).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['0', 0, 'not-reported', 'unknown'], ['2', 0, 'disabled', 'unavailable'],
    ['3', 0, 'absent', 'unavailable'], ['4', 0, 'unknown', 'unknown'],
    ['bad output', 0, 'query-failed', 'unknown'], ['1', 1, 'query-failed', 'unknown'],
  ])('interprets state %s and process exit %d independently', async (text, exit, feature, status) => {
    native.spawn.mockImplementationOnce(() => answer(text, exit))
    expect(await probeWindowsSandbox()).toMatchObject({ feature, status })
  })

  it('does not conflate denied metadata or a failed native query with an absent feature', async () => {
    const child = pendingQuery()
    const denied = Object.assign(new Error('private fixture detail'), { code: 'EACCES' })
    native.lstat.mockRejectedValue(denied)
    native.spawn.mockReturnValueOnce(child)
    const result = probeWindowsSandbox()
    child.emit('error', denied)
    child.emit('close', -1)
    const diagnostic = await result
    expect(diagnostic).toMatchObject({ status: 'unknown', client: 'unknown', cli: 'unknown', feature: 'query-denied' })
    expect(JSON.stringify(diagnostic)).not.toContain('private')
  })

  it('distinguishes a missing query tool from a disabled Windows feature', async () => {
    const child = pendingQuery()
    child.stdout = null
    native.spawn.mockReturnValueOnce(child)
    const controller = new AbortController()
    const operation = probeWindowsSandbox(controller.signal)
    child.emit('error', absent)
    child.emit('close', -1)
    expect(await operation).toMatchObject({ status: 'unknown', feature: 'query-unavailable' })
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  it('requires the CLI build and architecture even when every entry exists', async () => {
    native.release.mockReturnValueOnce('10.0.22631')
    expect(await probeWindowsSandbox()).toMatchObject({ cliBuild: 'unsupported', status: 'unavailable' })
    native.machine.mockReturnValueOnce('i386')
    expect(await probeWindowsSandbox()).toMatchObject({ architecture: 'unsupported', status: 'unavailable' })
    native.release.mockReturnValueOnce('unknown')
    expect(await probeWindowsSandbox()).toMatchObject({ cliBuild: 'unknown', status: 'unknown' })
  })

  it('does not search relative locations when host roots are missing', async () => {
    vi.stubEnv('SystemRoot', '..\\other')
    vi.stubEnv('LOCALAPPDATA', undefined)
    expect(await probeWindowsSandbox()).toMatchObject({
      status: 'unknown', feature: 'query-unavailable', client: 'unknown', cli: 'unknown',
    })
    expect(native.spawn).not.toHaveBeenCalled()
    expect(native.lstat).not.toHaveBeenCalled()
  })
})

describe('native query lifetime', () => {
  it('validates cancellation before starting the native query', async () => {
    await expect(probeWindowsSandbox({ aborted: false })).rejects.toThrow(TypeError)
    expect(native.spawn).not.toHaveBeenCalled()
  })

  it('does no work after pre-cancellation and never echoes the reason', async () => {
    const signal = AbortSignal.abort(new Error('private fixture'))
    await expect(probeWindowsSandbox(signal)).rejects.toMatchObject({
      name: 'AbortError', message: 'Windows Sandbox probe cancelled',
    })
    expect(native.spawn).not.toHaveBeenCalled()
    expect(native.lstat).not.toHaveBeenCalled()
  })

  it('kills only the in-flight query, waits for close and removes the listener', async () => {
    const child = pendingQuery()
    const cancel = new AbortController()
    const done = vi.fn()
    native.spawn.mockReturnValueOnce(child)
    const operation = probeWindowsSandbox(cancel.signal).finally(done)
    cancel.abort()
    expect(child.kill).toHaveBeenCalledTimes(1)
    child.stdout.emit('data', Buffer.from('1'))
    await new Promise((resolve) => setImmediate(resolve))
    expect(done).not.toHaveBeenCalled()
    child.emit('close', 0)
    await expect(operation).rejects.toMatchObject({ name: 'AbortError' })
    expect(getEventListeners(cancel.signal, 'abort')).toHaveLength(0)
    expect((await probeWindowsSandbox()).status).toBe('prerequisites-present')
  })

  it('clears the deadline and signal listener on both timeout and ordinary completion', async () => {
    vi.useFakeTimers()
    const child = pendingQuery()
    const cancel = new AbortController()
    native.spawn.mockReturnValueOnce(child)
    const operation = probeWindowsSandbox(cancel.signal)
    vi.advanceTimersByTime(12_000)
    expect(child.kill).toHaveBeenCalledTimes(1)
    child.emit('close', null)
    expect(await operation).toMatchObject({ feature: 'query-timeout', status: 'unknown' })
    expect(getEventListeners(cancel.signal, 'abort')).toHaveLength(0)
    expect((await probeWindowsSandbox(cancel.signal)).status).toBe('prerequisites-present')
    expect(getEventListeners(cancel.signal, 'abort')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
