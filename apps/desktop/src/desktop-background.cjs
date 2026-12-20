'use strict'

const { readFileSync, writeFileSync, renameSync, unlinkSync } = require('node:fs')
const { randomUUID } = require('node:crypto')
const path = require('node:path')

// A high-contrast terminal mark, kept in the main process so it still works
// if there is no renderer, workspace or network connection. BGRA is premultiplied.
function terminalIcon(nativeImage, size = 48) {
  const pixels = Buffer.alloc(size * size * 4)
  const distance = (x, y, x1, y1, x2, y2) => {
    const u = x2 - x1, v = y2 - y1
    const t = Math.max(0, Math.min(1, ((x - x1) * u + (y - y1) * v) / (u * u + v * v)))
    return Math.hypot(x - x1 - u * t, y - y1 - v * t)
  }
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const rgba = [0, 0, 0, 0]
    for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
      const a = (x + (sx + 0.5) / 4) * 16 / size
      const b = (y + (sy + 0.5) / 4) * 16 / size
      const radius = Math.hypot(Math.max(0, Math.abs(a - 8) - 4), Math.max(0, Math.abs(b - 8) - 4))
      if (radius > 3.7) continue
      const arrow = Math.min(distance(a, b, 3.7, 5, 6.8, 8), distance(a, b, 6.8, 8, 3.7, 11))
      const cursor = distance(a, b, 8.6, 11, 12.3, 11)
      const color = arrow <= 1.02 ? [255, 255, 255] : cursor <= 0.9 ? [246, 226, 104]
        : radius > 3 ? [235, 182, 119] : [92, 54, 32]
      rgba[0] += color[0]
      rgba[1] += color[1]
      rgba[2] += color[2]
      rgba[3] += 255
    }
    const start = (y * size + x) * 4
    for (let i = 0; i < 4; i++) pixels[start + i] = Math.round(rgba[i] / 16)
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size })
}

function preferences(userData) {
  const filename = path.join(userData, 'window-behavior.json')
  let enabled = true, notified = false
  try {
    const saved = JSON.parse(readFileSync(filename, 'utf8'))
    enabled = saved.background !== false
    notified = saved.notified === true
  } catch {}
  function persist(background, seen) {
    const temporary = filename + '.' + randomUUID() + '.tmp'
    let created = false
    try {
      writeFileSync(temporary, JSON.stringify({ background, notified: seen }) + '\n', {
        mode: 0o600, flag: 'wx', flush: true,
      })
      created = true
      renameSync(temporary, filename)
      created = false
      enabled = background
      notified = seen
    } finally {
      if (created) try { unlinkSync(temporary) } catch {}
    }
  }
  return {
    get enabled() { return enabled },
    get notified() { return notified },
    save(value) { persist(value, notified) },
    markNotified() {
      notified = true
      try { persist(enabled, true) } catch {}
    },
  }
}

function restoreWindow(win) {
  if (!win || win.isDestroyed()) return false
  if (win.isMinimized()) win.restore()
  if (!win.isVisible()) win.show()
  win.focus()
  return true
}

// The window, its IPC visit and its Node worker stay alive together. Only
// an explicit application quit enters the normal shutdown sequence.
function desktopBackground({ app, win, Tray, Menu, nativeImage, platform, title, text, quitting, log }) {
  const supported = platform === 'win32'
  const preference = supported && preferences(app.getPath('userData'))
  let tray, ending = false
  const running = new Set()
  const jobs = new Set()
  const waiting = new Set()
  const available = () => Boolean(tray && !tray.isDestroyed())
  const enabled = () => available() && preference.enabled
  const open = () => !quitting() && !ending && restoreWindow(win)
  const busy = () => Boolean(waiting.size || running.size || jobs.size)
  const description = () => waiting.size ? text('等待你回覆') : busy() ? text('工作進行中') : ''
  const tooltip = () => {
    if (available()) tray.setToolTip([title, description()].filter(Boolean).join(' · '))
  }
  function relabel() {
    if (!available()) return
    tooltip()
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: text('開啟主視窗'), click: open },
      { type: 'separator' },
      { label: text('結束程式'), click: () => { if (!quitting()) app.quit() } },
    ]))
  }
  function inform(message) {
    if (!available()) return
    try {
      tray.displayBalloon({ title, content: message, noSound: true, respectQuietTime: true })
    } catch {}
  }
  function onClose(event) {
    if (ending || quitting() || !enabled() || win.isDestroyed() || win.webContents.isCrashed()) return
    event.preventDefault()
    if (!win.isEnabled()) return
    win.hide()
    if (!preference.notified) {
      inform(text('已在背景執行。點一下系統匣圖示可返回，右鍵選擇「結束程式」可退出。'))
      preference.markNotified()
    }
  }
  function endSession() { ending = true }
  function dispose() {
    win.removeListener('close', onClose)
    win.removeListener('session-end', endSession)
    app.removeListener('will-quit', dispose)
    const icon = tray
    tray = undefined
    if (icon && !icon.isDestroyed()) icon.destroy()
    waiting.clear()
    running.clear()
    jobs.clear()
  }
  if (supported) {
    try {
      const icon = terminalIcon(nativeImage)
      if (icon.isEmpty()) throw Error('Empty window icon')
      win.setIcon(icon)
      tray = new Tray(icon)
      tray.on('click', open)
      tray.on('double-click', open)
      tray.on('balloon-click', open)
      relabel()
      win.on('close', onClose)
      win.on('session-end', endSession)
      win.once('closed', dispose)
      app.once('will-quit', dispose)
    } catch {
      // A close must never strand a hidden process without a way back.
      dispose()
      log?.('TRAY_UNAVAILABLE')
    }
  }
  function read() {
    return { supported, available: available(), enabled: enabled() }
  }
  function change(params) {
    if (!available() || !params || Object.keys(params).length !== 1 ||
        typeof params.enabled !== 'boolean') throw Error('Invalid background preference')
    preference.save(params.enabled)
    return read()
  }
  function observe(channel, event) {
    if (!available() || !event?.sessionId) return
    const kind = event.type
    const fact = kind === 'committed' ? event.record?.fact : null
    const key = JSON.stringify([channel, event.sessionId])
    const before = description()
    if (kind === 'job' && event.job?.id) {
      const job = key + event.job.id
      if (['accepted', 'preparing', 'running', 'output', 'draining'].includes(event.job.status)) jobs.add(job)
      else jobs.delete(job)
    } else if (fact?.type === 'turn/start') running.add(key)
    else if (['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(fact?.type)) {
      running.delete(key)
      for (const type of ['approval/pending', 'question/pending', 'computer-use/pending'])
        waiting.delete(key + type)
    } else if (kind === 'approval/pending' || kind === 'question/pending' || kind === 'computer-use/pending') {
      const notify = event.item && !waiting.has(key + kind)
      if (event.item) waiting.add(key + kind)
      else waiting.delete(key + kind)
      if (notify && !win.isDestroyed() && !win.isVisible())
        inform(text('有工作在等你回覆。點一下系統匣圖示可返回。'))
    } else return
    if (description() !== before) tooltip()
  }
  return { read, change, open, observe, relabel, dispose, busy }
}

module.exports = { desktopBackground, restoreWindow, terminalIcon }
