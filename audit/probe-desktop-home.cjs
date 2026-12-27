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
let deliveries = 0
const handle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (channel, listener) =>
  handle(channel, (event, ...args) => {
    if (channel === 'neo:request' && ['submit', 'steer', 'aside'].includes(args[0])) deliveries++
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
async function blankChat(win) {
  const state = await run(
    win,
    `(() => {
      const row = document.querySelector('.neo-sidebar .neo-nav-sessions [aria-current=page]')
      const editor = document.querySelector('.session-composer textarea:enabled')
      const title = document.querySelector('.neo-empty-title')?.textContent
      return {
        dialog: !!document.querySelector('.neo-picker, dialog[open], [aria-modal=true]'),
        error: !!document.querySelector('.neo-conversation [role=alert]') || /GIT_[A-Z_]+/.test(document.body.innerText),
        id: row?.dataset.sessionId,
        folderId: row?.dataset.folderId,
        blank: !!editor?.offsetWidth && editor.value === '' && title?.includes(${JSON.stringify(path.basename(fixture.workspace))}),
        focused: editor === document.activeElement
      }
    })()`,
  )
  assert.equal(state.dialog, false, 'Opening a conversation must not show a dialog')
  assert.equal(state.error, false, 'Opening a conversation must not show a Git or composer error')
  return state
}
async function startSavedConversation(win) {
  const count = deliveries
  const git = path.join(fixture.workspace, '.git')
  assert.equal(fs.existsSync(git), false)
  await click(win, '.neo-sidebar .neo-nav-sessions > button:not([data-session-id])')
  const session = await until(async () => {
    const state = await blankChat(win)
    return state.blank && state.focused && state.id && state
  }, 'focused blank chat for the empty bookmark')
  const info = await request(win, 'bootstrap')
  assert.equal(session.folderId, info.sessionScope)
  assert.notEqual(session.id, info.initialSession)
  assert.deepEqual((await request(win, 'list')).map((s) => s.id), [session.id])
  assert.equal(fs.existsSync(git), false)
  assert.equal(deliveries, count)
}
async function exerciseModelEditor(win) {
  const id = 'demo-responses',
    model = 'demo-v1'
  const providers = await request(win, 'settings/change-provider', {
    action: 'create',
    id,
    name: 'Demo',
    protocol: 'openai-responses',
    url: 'https://example.invalid/v1',
    models: [model],
  })
  const original = providers.rows.find((r) => r.id === id)
  await click(win, '.navigation-settings')
  await click(win, '.neo-provider-summary')
  await click(win, '.neo-model-actions button[aria-expanded]')
  await until(
    () => run(win, "!!document.querySelector('.neo-model-editor input[name=contextWindow]')"),
    'editable model',
  )
  for (const [key, value] of Object.entries({
    name: 'Demo Chat',
    contextWindow: '131072',
    maxTokens: '8192',
  })) {
    await run(
      win,
      `{
      const field=document.querySelector('.neo-model-editor input[name=${key}]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,${JSON.stringify(value)})
      field.dispatchEvent(new Event('input',{bubbles:true}))
    }`,
    )
  }
  await click(win, '.neo-model-editor details summary')
  await run(win, "document.querySelector('.neo-model-editor').scrollIntoView({block:'center'})")
  await capture(win, 'model-editor-' + fixture.language)
  await click(win, '.neo-model-editor button[type=submit]')
  await until(
    () =>
      run(
        win,
        "!document.querySelector('.neo-model-editor') && document.querySelector('.neo-connections-list')?.textContent.includes('Demo Chat')",
      ),
    'model saved',
  )
  const saved = (await request(win, 'settings/providers')).rows.find((r) => r.id === id)
  assert.notEqual(original.revision, saved.revision)
  const { fields } = await request(win, 'settings/model', { id, revision: saved.revision, model })
  assert.equal(fields.contextWindow, 131072)
  assert.equal(fields.maxTokens, 8192)
  assert.equal(fields.name, 'Demo Chat')
  const keyed = await request(win, 'settings/change-provider', {
    action: 'credential',
    id,
    revision: saved.revision,
    value: 'demo-synthetic-only',
  })
  const selected = await request(win, 'settings/change-provider', {
    action: 'default',
    id,
    revision: keyed.rows.find((r) => r.id === id).revision,
    model,
  })
  const remove = '.neo-provider-controls .neo-pref-danger'
  await until(() => run(win, "!!document.querySelector('.neo-model-actions .neo-pref-tag')"), 'default model')
  await run(win, "document.querySelector('.neo-navigation-page').scrollTop=0")
  await capture(win, 'remove-provider-' + fixture.language)
  await click(win, remove)
  await until(
    () => run(win, "document.activeElement===document.querySelector('.neo-remove-provider[open] button')"),
    'cancel focused',
  )
  await capture(win, 'confirm-provider-' + fixture.language)
  await click(win, '.neo-remove-provider button')
  assert.deepEqual(await request(win, 'settings/providers'), selected)
  await click(win, remove)
  await click(win, '.neo-remove-provider .neo-pref-danger')
  await until(
    () =>
      run(
        win,
        "!document.querySelector('.neo-remove-provider, .neo-provider-settings') && !!document.querySelector('.neo-connections .neo-pref-empty')",
      ),
    'removed connection',
  )
  assert(!(await request(win, 'settings/providers')).rows.some((r) => r.id === id))
}
async function capture(win, name) {
  if (!fixture.capture) return
  await run(win, 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const shot = await win.webContents.capturePage()
  fs.writeFileSync(path.join(fixture.capture, name + '.png'), shot.toPNG())
}
async function check(win) {
  const nativeId = win.id,
    pageId = win.webContents.id
  const stamp = await run(win, 'window.__ihInitialPage = crypto.randomUUID()')
  let reloads = 0
  win.webContents.on('did-start-loading', () => {
    reloads++
  })
  if (!fixture.direct) {
    owner = win
    await until(
      () => run(win, "document.querySelector('.neo-sidebar .neo-open-workspace')?.offsetWidth"),
      'workspace action in the sidebar',
    )
    assert.equal(
      await run(win, "!!document.querySelector('.neo-workspace-start button:enabled') && !document.querySelector('.session-composer textarea')?.offsetWidth"),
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
      await startSavedConversation(win)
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
      assert.equal(await run(win, "document.querySelectorAll('.neo-settings-mobile option').length"), 10)
      assert.equal(await run(win, "document.querySelectorAll('.neo-settings-menu button').length"), 10)
      assert.equal(await run(win, "document.querySelectorAll('.neo-settings-mobile option[value=agents]').length"), 1)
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
      const leave = '.neo-settings-leave[open]'
      const draftURL = "document.querySelector('.neo-connections input[type=url]')?.value"
      await click(win, '.navigation-open-folder')
      await until(() => run(win, element(leave + ' button') + ' === document.activeElement'), 'protect settings draft')
      assert.equal(report.picks, 0)
      await click(win, leave + ' button')
      assert.equal(await run(win, draftURL), 'https://fixture.invalid/v1')
      assert.equal(report.picks, 0)
      // Proceed only to the picker. Cancelling the picker must leave
      // the original conversation and the edited form in place.
      await click(win, '.navigation-open-folder')
      await click(win, leave + ' button:last-child')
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
      await until(() => run(win, element(leave + ' button') + ' === document.activeElement'), 'confirm clearing form')
      assert.equal(await run(win, draftURL), 'https://fixture.invalid/v1')
      await click(win, leave + ' button:last-child')
      await until(() => run(win, "!document.querySelector('.neo-connections input[type=url]')"), 'cleared form')
      assert.equal(report.picks, 1)
      await click(win, '.neo-connections .neo-setting-row.neo-pref-card button')
      await until(
        () => run(win, "document.querySelector('.neo-coding-plan .neo-plan-account button')?.offsetWidth"),
        'subscription settings',
      )
      await exerciseModelEditor(win)
      await click(win, '.navigation-home')
      await click(win, '.navigation-home')
      await until(() => run(win, "document.querySelector('#navigation-sidebar').hidden"), 'collapsed sidebar')
      await click(win, '.navigation-open-folder')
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
    await until(async () => !!(await request(win, 'bootstrap')).workspace, 'workspace bound to the open page')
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
  } else if (!fixture.saved) {
    // Choosing an empty folder opens a composer without creating a journal.
    assert.equal((await blankChat(win)).blank, true)
    assert.deepEqual(await request(win, 'list'), [])
  }
  assert.equal(windows().length, 1)
  assert.equal(report.picks, fixture.saved || fixture.direct ? 0 : 6)
  assert.equal(report.windows, 1)
  assert.equal(reloads, 0)
  assert.equal(win.id, nativeId)
  assert.equal(win.webContents.id, pageId)
  assert.equal(await run(win, 'window.__ihInitialPage'), stamp)
  report.samePage = true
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
