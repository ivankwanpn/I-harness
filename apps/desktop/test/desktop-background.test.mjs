import { EventEmitter } from 'node:events'
import { mkdtempDisposable, readFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { beforeEach, expect, it, vi, onTestFinished } from 'vitest'
import { desktopBackground, terminalIcon } from '../src/desktop-background.cjs'

let home
beforeEach(async () => {
  const dir = await mkdtempDisposable(path.join(tmpdir(), 'ih-desktop-behavior-'))
  onTestFinished(() => dir.remove())
  home = dir.path
})

function scenario({ platform = 'win32', missing = false } = {}) {
  const app = Object.assign(new EventEmitter(), { getPath: () => home, quit: vi.fn() })
  let visible = true, minimized = false, quitting = false, tray, locale = 'zh-Hant'
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isEnabled: () => true, isVisible: () => visible, isMinimized: () => minimized,
    setIcon: vi.fn(), focus: vi.fn(), hide: vi.fn(() => { visible = false }),
    show: vi.fn(() => { visible = true }), restore: vi.fn(() => { minimized = false }),
    webContents: { isCrashed: () => false },
  })
  class Tray extends EventEmitter {
    constructor(image) {
      super()
      if (missing) throw Error('Unavailable')
      this.image = image
      this.closed = false
      this.displayBalloon = vi.fn()
      tray = this
    }
    setToolTip(label) { this.tip = label }
    setContextMenu(menu) { this.menu = menu }
    isDestroyed() { return this.closed }
    destroy() { this.closed = true }
  }
  const nativeImage = { createFromBitmap: (bytes, options) => ({ bytes, ...options, isEmpty: () => false }) }
  const service = desktopBackground({ app, win, nativeImage, Tray, Menu: { buildFromTemplate: (items) => items },
    platform, title: 'Neo', quitting: () => quitting, text: (name) => locale + '/' + name })
  const close = () => {
    const preventDefault = vi.fn()
    win.emit('close', { preventDefault })
    return preventDefault.mock.calls.length > 0
  }
  return { app, win, service, tray, close, nativeImage, finish() { quitting = true },
    minimize() { minimized = true }, english() { locale = 'en'; service.relabel() } }
}

it('hides without quitting and can always show the original window from the icon and menu', () => {
  const s = scenario()
  expect(s.service.read()).toEqual({ enabled: true, supported: true, available: true })
  expect(s.close()).toBe(true)
  expect(s.app.quit).not.toHaveBeenCalled()
  expect(s.win.isVisible()).toBe(false)
  s.tray.emit('click')
  expect(s.win.isVisible()).toBe(true)
  s.minimize()
  s.tray.emit('double-click')
  expect(s.win.isMinimized()).toBe(false)
  s.english()
  expect(s.tray.menu[0].label).toBe('en/開啟主視窗')
  s.close()
  s.tray.menu[0].click()
  expect(s.win.isVisible()).toBe(true)
  expect(s.tray.displayBalloon).toHaveBeenCalledOnce()
  s.tray.menu.at(-1).click()
  expect(s.app.quit).toHaveBeenCalledOnce()
  s.finish()
  expect(s.close()).toBe(false)
  s.app.emit('will-quit')
  expect(s.tray.isDestroyed()).toBe(true)
  expect(s.win.listenerCount('close')).toBe(0)
  expect(s.service.open()).toBe(false)
})

it('saves a device choice across launches and refuses incidental properties', async () => {
  const first = scenario()
  expect(() => first.service.change({ enabled: true, workspace: 'not here' })).toThrow()
  expect(() => first.service.change({ enabled: 'yes' })).toThrow()
  expect(first.service.change({ enabled: false }).enabled).toBe(false)
  expect(first.close()).toBe(false)
  first.service.dispose()
  const second = scenario()
  expect(second.service.read().enabled).toBe(false)
  expect(second.close()).toBe(false)
  second.service.change({ enabled: true })
  expect(second.close()).toBe(true)
  second.service.dispose()
  expect(JSON.parse(await readFile(path.join(home, 'window-behavior.json'), 'utf8')))
    .toEqual({ background: true, notified: true })
})

it('does not strand an invisible app without a working tray, during Windows exit or when a renderer crashes', () => {
  for (const options of [{ platform: 'linux' }, { missing: true }]) {
    const s = scenario(options)
    expect(s.service.read().enabled).toBe(false)
    expect(s.close()).toBe(false)
    expect(s.win.hide).not.toHaveBeenCalled()
  }
  const ending = scenario()
  ending.win.emit('session-end')
  expect(ending.close()).toBe(false)
  const crashed = scenario()
  crashed.win.webContents.isCrashed = () => true
  expect(crashed.close()).toBe(false)
})

it('reports pending work without exposing prompts or granting a decision', () => {
  const s = scenario()
  s.close()
  const observe = (type, item) => s.service.observe('channel-1', { sessionId: 'private', type, item })
  const fact = (type) => s.service.observe('channel-1', { sessionId: 'private', type: 'committed', record: { fact: { type } } })
  fact('turn/start')
  expect(s.tray.tip).toContain('工作進行中')
  observe('computer-use/pending', { prompt: 'never display this' })
  observe('computer-use/pending', { prompt: 'never display this' })
  expect(s.tray.tip).toContain('等待你回覆')
  expect(s.tray.displayBalloon).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(s.tray.displayBalloon.mock.calls)).not.toMatch(/private|never display/)
  observe('computer-use/pending', null)
  expect(s.tray.tip).toContain('工作進行中')
  fact('turn/end')
  expect(s.tray.tip).toBe('Neo')
  expect(s.win.isVisible()).toBe(false)
  s.tray.emit('balloon-click')
  expect(s.win.isVisible()).toBe(true)
})

it('does not report idle until every foreground request, background job and decision is settled', () => {
  const { service } = scenario()
  const emit = (type, rest) => service.observe('workspace-1', { type, sessionId: 'active', ...rest })
  const job = (status) => emit('job', { job: { id: 'test', status } })
  expect(service.busy()).toBe(false)
  job('accepted')
  expect(service.busy()).toBe(true)
  job('running')
  emit('approval/pending', { item: {} })
  emit('computer-use/pending', { item: {} })
  emit('approval/pending', { item: null })
  job('completed')
  expect(service.busy()).toBe(true)
  emit('computer-use/pending', { item: null })
  expect(service.busy()).toBe(false)
  emit('committed', { record: { fact: { type: 'turn/start' } } })
  expect(service.busy()).toBe(true)
  emit('committed', { record: { fact: { type: 'turn/stopped' } } })
  expect(service.busy()).toBe(false)
})

it('produces an alpha-safe, high-contrast terminal icon at native notification area sizes', () => {
  const s = scenario()
  for (const size of [16, 20, 24, 32, 48]) {
    const { bytes } = terminalIcon(s.nativeImage, size)
    expect(bytes.byteLength).toBe(size * size * 4)
    expect(bytes[3]).toBe(0)
    expect(bytes.includes(255)).toBe(true)
    expect(bytes.includes(92)).toBe(true)
  }
})
