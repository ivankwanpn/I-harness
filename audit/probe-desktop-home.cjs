// Exercise the shipping UI with controlled picker responses and one interrupted catalog read.
const { app, BrowserWindow, dialog, ipcMain } = require('electron')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const { setTimeout: delay } = require('node:timers/promises')
const fixture = JSON.parse(process.env.IH_HOME_PROBE)
const report = { picks: 0, windows: 0 }
const root = process.env.IH_NEO_DESKTOP_HOME
app.setPath('userData', root)
const windows = () => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed())
let choice, owner, release
let interruptList = false
const handle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (channel, listener) =>
  handle(channel, (event, ...args) => {
    if (interruptList && channel === 'neo:request' && args[0] === 'list') {
      interruptList = false
      return { ok: false, error: { code: 'WORKSPACE_CHANGED', message: 'Interrupted session catalog' } }
    }
    return listener(event, ...args)
  })
dialog.showOpenDialog = async (win, options) => {
  report.picks++
  assert.equal(win, owner)
  assert.deepEqual(options.properties, ['openDirectory'])
  assert.equal(options.buttonLabel, fixture.open)
  if (release) await release
  return { canceled: !choice, filePaths: choice ? [choice] : [] }
}
const run = (win, js) => win.webContents.executeJavaScript(js)
async function until(fn, what) {
  const end = Date.now() + 12000
  while (Date.now() < end) {
    const value = await fn()
    if (value) return value
    await delay(40)
  }
  const current = windows()[0]
  const excerpt = current && (await run(current, 'document.body.innerText.slice(0,260)'))
  throw Error('Timed out waiting for ' + what + '\n' + excerpt)
}
const element = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')'
async function click(win, selector) {
  const el = element(selector)
  await until(() => run(win, el + '?.offsetWidth && !' + el + '.disabled'), selector)
  await run(win, el + '.click()')
}
function request(win, name, params = {}) {
  return run(win, 'window.neo.request(' + JSON.stringify(name) + ',' + JSON.stringify(params) + ')')
}
async function capture(win, name) {
  if (!fixture.capture) return
  await run(win, 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const shot = await win.webContents.capturePage()
  fs.writeFileSync(path.join(fixture.capture, name + '.png'), shot.toPNG())
}
async function check(win) {
  if (!fixture.direct) {
    owner = win
    await until(
      () => run(win, "document.querySelector('.neo-sidebar .neo-open-workspace')?.offsetWidth"),
      'workspace action in the sidebar',
    )
    assert.equal(
      await run(win, "!!document.querySelector('.neo-conversation .session-composer textarea:disabled')"),
      true,
    )
    assert.equal(
      await run(
        win,
        "document.querySelector('.neo-conversation .neo-open-workspace, .neo-navigation-page') === null",
      ),
      true,
    )
    assert.equal(windows().length, 1)
    assert.equal(report.picks, 0)
    const info = await request(win, 'bootstrap')
    assert.equal(info.mode, 'home')
    assert.equal(info.workspace, null)
    assert.equal(info.build.source.version, fixture.version)
    report.mode = info.build.mode
    report.installed = info.build.installed
    report.locale = await run(win, 'document.documentElement.lang')
    assert.equal(report.locale, fixture.language)
    assert.equal(
      await run(win, "document.querySelector('.neo-sidebar .neo-open-workspace').textContent.trim()"),
      fixture.open,
    )
    for (const kind of [
      'open',
      'submit',
      'list',
      'models',
      'workspace/copy',
      'browser/open',
      'terminal/start',
      'navigation/edit',
      'approval/enable-full',
    ]) {
      const msg = await run(
        win,
        'window.neo.request(' + JSON.stringify(kind) + ').then(() => "", e => e.message)',
      )
      assert.match(msg, /WORKSPACE_REQUIRED/)
    }
    if (fixture.saved) {
      await until(
        () => run(win, "document.querySelector('.neo-sidebar .neo-nav-target')?.offsetWidth"),
        'saved workspace',
      )
      await capture(win, 'saved')
      await click(win, '.neo-sidebar .neo-nav-target')
      if (fixture.changed) {
        await until(
          () => run(win, "document.querySelector('[role=alert]')?.textContent.includes('WORKSPACE_CHANGED')"),
          'reject replacement',
        )
        assert.equal(windows().length, 1)
        report.changed = true
        return
      }
    } else {
      assert.equal(fs.existsSync(path.join(process.env.IH_NEO_HOME, 'sessions')), false)
      assert.equal(fs.existsSync(path.join(root, 'navigation')), false)
      await capture(win, 'workbench-' + fixture.language)
      await click(win, '.navigation-settings')
      await until(
        () =>
          run(
            win,
            "document.querySelector('[data-settings-page=providers] .neo-pref-primary:enabled')?.offsetWidth",
          ),
        'provider settings',
      )
      assert.equal(await run(win, "document.querySelectorAll('.neo-settings-mobile option').length"), 4)
      await capture(win, 'workbench-settings-' + fixture.language)
      await click(win, '.neo-connections .neo-pref-toolbar .neo-pref-primary')
      await until(
        () => run(win, "document.querySelector('.neo-connections input[type=url]')?.offsetWidth"),
        'editable API connection',
      )
      await run(
        win,
        `{
        const element = document.querySelector('.neo-connections input[type=url]')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, 'https://fixture.invalid/v1')
        element.dispatchEvent(new Event('input', { bubbles: true }))
      }`,
      )
      await click(win, '.navigation-projects')
      await until(
        () =>
          report.picks === 1 &&
          run(win, "!!document.querySelector('.neo-sidebar .neo-open-workspace:enabled')"),
        'cancel from settings',
      )
      assert.equal(
        await run(win, "document.querySelector('.neo-connections input[type=url]')?.value"),
        'https://fixture.invalid/v1',
      )
      await click(win, '.neo-connections form .neo-pref-actions button[type=button]')
      await click(win, '.neo-connections .neo-setting-row.neo-pref-card button')
      await until(
        () => run(win, "document.querySelector('.neo-coding-plan .neo-plan-account button')?.offsetWidth"),
        'subscription settings',
      )
      await click(win, '.navigation-home')
      await click(win, '.navigation-home')
      await until(() => run(win, "document.querySelector('#navigation-sidebar').hidden"), 'collapsed sidebar')
      await click(win, '.navigation-projects')
      await until(
        () =>
          report.picks === 2 &&
          run(win, "!!document.querySelector('.neo-sidebar .neo-open-workspace:enabled')"),
        'cancel from rail',
      )
      assert.equal(await run(win, "document.querySelector('#navigation-sidebar').hidden"), true)
      await click(win, '.navigation-home')
      await click(win, '.neo-sidebar .neo-open-workspace')
      await until(
        () =>
          report.picks === 3 &&
          run(win, "!!document.querySelector('.neo-sidebar .neo-open-workspace:enabled')"),
        'cancel stays in app',
      )
      assert.equal(windows().length, 1)
      assert.equal(fs.existsSync(path.join(root, 'navigation')), false)
      report.cancel = true
      choice = path.join(fixture.workspace, 'missing')
      await click(win, '.neo-sidebar .neo-open-workspace')
      await until(
        () =>
          run(win, "document.querySelector('[role=alert]')?.textContent.includes('WORKSPACE_UNAVAILABLE')"),
        'unavailable folder',
      )
      assert.equal(windows().length, 1)
      choice = fixture.workspace
      interruptList = true
      await click(win, '.neo-sidebar .neo-open-workspace')
      await until(
        () =>
          !interruptList &&
          windows().length === 1 &&
          run(win, "document.querySelector('[role=alert]')?.textContent.includes('WORKSPACE_UNAVAILABLE')"),
        'workbench stays open when the selected workspace cannot load the catalog',
      )
      assert.equal(windows()[0], owner)
      let finish
      release = new Promise((resolve) => {
        finish = resolve
      })
      await click(win, '.neo-sidebar .neo-open-workspace')
      await until(() => report.picks === 6, 'folder picker')
      assert.deepEqual(await request(win, 'navigation/choose'), { opened: false })
      finish()
    }
    win = await until(
      () => windows().find((w) => w !== owner && !w.webContents.isLoading() && owner.isDestroyed()),
      'one workspace window',
    )
  }
  await until(
    () => run(win, "document.querySelector('.session-composer textarea:enabled')?.placeholder"),
    'conversation',
  )
  const info = await request(win, 'bootstrap')
  assert.equal(path.relative(info.workspace, fixture.workspace), '')
  if (fixture.session) {
    assert.equal(info.initialSession, fixture.session)
    assert.equal(info.explicitSession, true)
    assert.equal(info.propose, true)
  }
  assert.equal(windows().length, 1)
  assert.equal(report.picks, fixture.saved || fixture.direct ? 0 : 6)
  assert.equal(report.windows, fixture.direct ? 1 : fixture.saved ? 2 : 3)
  await until(async () => (await request(win, 'navigation/list')).folders.length > 0, 'bookmark')
  report.workspace = true
}
app.on('browser-window-created', (_, win) => {
  report.windows++
  win.show = () => win.showInactive()
  win.webContents.setBackgroundThrottling(false)
  if (report.windows === 1) {
    win.webContents.once('did-finish-load', () => {
      check(win)
        .then(
          () => {
            report.complete = true
          },
          (e) => {
            report.error = e.stack
          },
        )
        .finally(() => app.quit())
    })
  }
})
app.on('will-quit', () => fs.writeFileSync(fixture.result, JSON.stringify(report), { flag: 'wx' }))
require(fixture.main)
