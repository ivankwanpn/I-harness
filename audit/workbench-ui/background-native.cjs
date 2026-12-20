// Run the production window, worker, local model adapter, tray and menu in a
// new test profile. Invoke the registered Electron events, not Explorer input.
const { app, Tray, BrowserWindow } = require('electron')
const { once } = require('node:events')
const { pathToFileURL } = require('node:url')
const path = require('node:path')
const fs = require('node:fs/promises')
const { setTimeout: delay } = require('node:timers/promises')
const assert = require('node:assert/strict')
const exec = require('node:util').promisify(require('node:child_process').execFile)

const dir = process.env.IH_NEO_QA_FOLDER
const profile = process.env.IH_NEO_DESKTOP_HOME
const source = process.env.IH_NEO_QA_SOURCE
const config = process.env.IH_CONFIG_DIR
const mode = process.env.IH_NEO_QA_MODE
const sessionId = 'tray-work'
let peer, gate, tray, menu
async function wait(check, label) {
  const until = Date.now() + 25000
  do {
    const result = await check()
    if (result) return result
    await delay(80)
  } while (Date.now() < until)
  throw Error('Missing ' + label)
}
async function run() {
  assert.equal(process.platform, 'win32')
  assert.equal(path.resolve(dir), process.cwd())
  assert.equal(config, path.join(dir, 'settings'))
  assert.equal(profile, path.join(dir, 'profile'))
  assert.equal(process.env.IH_NEO_HOME, path.join(dir, 'state'))
  app.setPath('userData', profile)
  await fs.mkdir(config, { recursive: true })
  await fs.mkdir(profile, { recursive: true })
  await fs.writeFile(path.join(profile, 'window-behavior.json'), '{"background":true,"notified":true}')
  const { startLocalModels } = await import(pathToFileURL(path.join(source, 'audit/local-model-server.mjs')))
  peer = await startLocalModels()
  gate = peer.holdNextEnd(90000)
  const llm = {
    providers: { control: {
      displayName: 'Tray fixture', protocol: 'openai-completions', baseURL: peer.baseUrl,
      apiKeyEnv: 'QA_LOCAL_TRAY', models: [{ id: 'book', name: 'Window test', contextWindow: 8192 }],
    } },
    defaultModel: { provider: 'control', model: 'book' },
  }
  await fs.writeFile(path.join(config, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
  await fs.writeFile(path.join(config, 'credentials.json'), '{"refs":{"QA_LOCAL_TRAY":"fixture"}}', { flag: 'wx' })
  const ready = new Promise((resolve) => app.once('browser-window-created', (_, win) =>
    win.webContents.once('did-finish-load', () => setImmediate(() => resolve(win)))))
  const code = mode === 'portable' ? path.join(__dirname, 'src') : path.join(source, 'apps/desktop/src')
  const background = require(path.join(code, 'desktop-background.cjs'))
  const connect = background.desktopBackground
  background.desktopBackground = (deps) => connect({
    ...deps,
    Tray: class {
      constructor(icon) { return (tray = new Tray(icon)) }
    },
    Menu: {
      buildFromTemplate(template) { return (menu = deps.Menu.buildFromTemplate(template)) },
    },
  })
  require(path.join(code, 'main.cjs'))
  const win = await ready
  const contents = win.webContents
  const owner = contents.id
  const ui = (fn) => contents.executeJavaScript('(' + fn.toString() + ')()')
  const visible = () => !win.isDestroyed() && win.isVisible() && !win.isMinimized()
  // The outer QA process launches its fixture with windowsHide. The first
  // ShowWindow can be suppressed on Windows, as it is for a hidden shortcut.
  if (!visible() && tray) tray.emit('click', {}, tray.getBounds())
  await wait(() => visible() && tray && menu, 'real tray icon').catch(() => {
    throw Error('Window visible ' + visible() + ', tray ' + !!tray + ', menu ' + !!menu)
  })
  await wait(() => ui(() => document.querySelector('.composer-input:enabled') !== null), 'composer')
  const original = await ui(() => window.neo.request('window/background'))
  assert.deepEqual(original, { supported: true, available: true, enabled: true })
  assert.equal(app.hasSingleInstanceLock(), true)
  const menuLabels = () => menu.items.filter((item) => item.type !== 'separator').map((item) => item.label)
  await ui(() => window.neo.request('window/language', { language: 'en' }))
  assert.deepEqual(menuLabels(), ['Open main window', 'Quit'])
  await ui(() => window.neo.request('window/language', { language: 'zh-Hant' }))
  assert.deepEqual(menuLabels(), ['開啟主視窗', '結束程式'])
  const disabled = await ui(() => window.neo.request('window/background', { enabled: false }))
  assert.equal(disabled.enabled, false)
  const enabled = await ui(() => window.neo.request('window/background', { enabled: true }))
  assert.equal(enabled.enabled, true)
  await ui(() => {
    window.trayProof = { started: 0, ended: 0, stopped: 0 }
    window.neo.onEvent((event) => {
      if (event.sessionId !== 'tray-work' || event.type !== 'committed') return
      const type = event.record.fact.type
      if (type === 'turn/start') window.trayProof.started++
      if (type === 'turn/end') window.trayProof.ended++
      if (type === 'turn/stopped' || type === 'turn/failed') window.trayProof.stopped++
    })
    const editor = document.querySelector('.composer-input')
    editor.focus()
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    set.call(editor, 'Please check this synthetic report.')
    editor.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await wait(() => ui(() => !!document.querySelector('.session-composer [aria-label="送出訊息"]:enabled')), 'ready send')
  await ui(() => document.querySelector('.session-composer [aria-label="送出訊息"]:enabled').click())
  await wait(() => peer.calls.length === 1, 'one in-flight request')
  assert.equal((await ui(() => window.trayProof)).started, 1)
  await ui(() => document.querySelector('[aria-label="關閉視窗"]').click())
  await wait(() => !win.isVisible(), 'hidden while waiting for a provider')
  assert.equal(win.isDestroyed(), false)
  assert.equal(contents.isDestroyed(), false)
  assert.equal(gate.expired(), false)
  gate.release()
  await wait(() => ui(() => window.trayProof.ended === 1), 'completion in the background')
  assert.equal(win.isVisible(), false)
  tray.emit('click', {}, tray.getBounds())
  await wait(visible, 'left click')
  await wait(() => ui(() => document.querySelector('.timeline')?.textContent.includes('adapter-ok')), 'same answer')
  win.minimize()
  await wait(() => win.isMinimized(), 'taskbar minimize')
  tray.emit('double-click', {}, tray.getBounds())
  await wait(visible, 'double click while minimized')
  win.close()
  await wait(() => !win.isVisible(), 'hide again')
  menu.items[0].click()
  await wait(visible, 'open from the native context menu')
  win.close()
  await wait(() => !win.isVisible(), 'hidden before second-instance')
  app.emit('second-instance', {}, [], process.cwd(), {})
  await wait(visible, 'second launch')
  assert.equal(BrowserWindow.getAllWindows().length, 1)
  assert.equal(contents.id, owner)
  const counts = await ui(() => window.trayProof)
  assert.deepEqual(counts, { started: 1, ended: 1, stopped: 0 })
  assert.equal(peer.calls.length, 1)
  const originalFolder = (await ui(() => window.neo.request('bootstrap'))).workspace
  const secondFolder = path.join(dir, '第二個 專案')
  await fs.mkdir(secondFolder)
  const launch = async (workspace, sessionId) => {
    if (mode === 'dev') {
      // Start the real desktop entry with the same profile, not the fixture entry.
      await exec(process.execPath, [
        path.join(code, 'main.cjs'), '--workspace', workspace, ...(sessionId ? ['--session', sessionId] : []),
      ], { cwd: dir, windowsHide: true, timeout: 20000 })
    } else {
      // The portable QA executable boots this probe itself. Exercise its
      // main-process event path without recursively running another probe.
      app.emit('second-instance', {}, [], dir, { workspace, sessionId })
    }
  }
  win.close()
  await wait(() => !win.isVisible(), 'hidden before explicit workspace launch')
  await launch(secondFolder)
  await wait(() => ui(() => !!document.querySelector('.neo-empty-title')?.textContent.includes('第二個 專案') &&
    !!document.querySelector('.composer-input:enabled')), 'second launch opened its requested folder')
  assert.equal((await ui(() => window.neo.request('bootstrap'))).workspace, secondFolder)
  await launch(originalFolder, sessionId)
  await wait(() => ui(() => document.querySelector('.timeline')?.textContent.includes('adapter-ok')), 'back to original chat')
  assert.equal((await ui(() => window.neo.request('bootstrap'))).workspace, originalFolder)
  // Revealing the latest chat in the current workspace carries a sequence
  // for acknowledgement, but no historical anchor. Test both entry points
  // after a second launch without manually reselecting the sidebar row.
  await ui(() => {
    window.priorThread = document.querySelector('.neo-thread-heading')
    window.neo.onEvent((event) => {
      if (event.type === 'navigation/reveal' && event.target.sessionId === 'tray-work' && !event.target.anchor)
        window.returnedToLatest = true
    })
    const input = document.querySelector('.composer-input')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'unsent on relaunch')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await launch(originalFolder, sessionId)
  await wait(() => ui(() => window.returnedToLatest && !window.priorThread.isConnected &&
    document.querySelector('.timeline')?.textContent.includes('adapter-ok')), 'same-workspace launch reopened the latest chat')
  assert.equal(await ui(() => document.querySelector('.composer-input')?.value), 'unsent on relaunch')
  assert.equal(await ui(() => !!document.querySelector('.neo-team-toggle:enabled')), true, 'Team after a same-workspace launch')
  await ui(() => document.querySelector('.neo-team-toggle').click())
  await wait(() => ui(() => !!document.querySelector('#neo-session-team')), 'Team panel after relaunch')
  await ui(() => document.querySelector('.neo-progress-toggle').click())
  await wait(() => ui(() => !!document.querySelector('#neo-session-progress:not([hidden])') &&
    !document.querySelector('#neo-session-team')), 'progress panel after relaunch')
  assert.equal(peer.calls.length, 1)
  await launch(secondFolder, 'unavailable-chat')
  await wait(() => ui(() => document.body.innerText.includes('已保留目前的工作位置')), 'a missing chat keeps the first folder')
  assert.equal((await ui(() => window.neo.request('bootstrap'))).workspace, originalFolder)
  const loaded = once(contents, 'did-finish-load')
  contents.once('did-start-navigation', () =>
    app.emit('second-instance', {}, [], dir, { workspace: secondFolder }))
  win.reload()
  await loaded
  await wait(() => ui(() => !!document.querySelector('.neo-empty-title')?.textContent.includes('第二個 專案') &&
    !!document.querySelector('.composer-input:enabled')), 'launch received while renderer was mounting')
  assert.equal((await ui(() => window.neo.request('bootstrap'))).workspace, secondFolder)
  assert.equal(contents.id, owner)
  assert.equal(peer.calls.length, 1)
  const proof = { mode, sessionId, tray: true, menu: menuLabels(), toggled: true, hiddenDuringRequest: true,
    completedWhileHidden: true, click: true, doubleClick: true, secondLaunch: true, originalWindow: true,
    latestRelaunchPanels: true, draftPreserved: true, explicitLaunch: true, missingChatKeptWorkspace: true, launchDuringReload: true,
    counts, calls: peer.calls.length, openWindows: BrowserWindow.getAllWindows().length }
  await fs.writeFile(path.join(dir, 'verified.json'), JSON.stringify(proof, null, 2), { flag: 'wx' })
  await peer.close()
  peer = null
  win.close()
  await wait(() => !win.isVisible(), 'hidden before exit')
  // A broken explicit exit would leave the process alive until the outer
  // harness times out. Observe final disposal after the real before-quit path.
  app.once('quit', () => {
    if (!tray.isDestroyed() || !win.isDestroyed()) process.exitCode = 1
    else require('node:fs').writeFileSync(path.join(dir, 'exited.json'), '{"trayDisposed":true,"windowClosed":true}\n')
  })
  menu.items.at(-1).click()
}
run().catch(async (error) => {
  gate?.release()
  await fs.writeFile(path.join(dir, 'error.txt'), String(error.stack))
  await peer?.close()
  app.quit()
})
