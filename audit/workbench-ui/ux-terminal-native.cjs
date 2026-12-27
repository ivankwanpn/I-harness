// Real xterm and desktop PTY. Use only synthetic DOM events in this window.
// The worker transport is observed, never redirected, delayed or replayed.
const { app } = require('electron')
const assert = require('node:assert/strict')
const children = require('node:child_process')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')

const dir = process.env.IH_NEO_QA_FOLDER
const source = process.env.IH_NEO_QA_SOURCE
const mode = process.env.IH_NEO_QA_MODE
const config = process.env.IH_CONFIG_DIR
const workspace = path.join(dir, 'books')
const sessionId = 'ux-terminal'
const composer = '.session-composer textarea.composer-input'
const draft = '只引用選取的輸出，這個草稿不要送出。'
const pane = '.neo-manual-terminal'
const shell = pane + ' .xterm-helper-textarea'
const field = pane + ' .neo-terminal-find input[type=search]'
const bottom = pane + ' button[aria-label="回到底部"]'
const quote = pane + ' .neo-selection-add'
const tab = '.neo-side-tab.active[data-tool-kind=terminal]'
const windows = process.platform === 'win32'
// Assemble the search term at execution time so the echoed command cannot
// supply either match. The command only writes strings to the terminal.
const command = (windows
  ? "1..180 | ForEach-Object { if ($_ -in 9,178) { ('APR'+'HIT{0:D3}') -f $_ } else { 'LEDGER{0:D3}' -f $_ } }"
  : "i=1; while [ $i -le 180 ]; do case $i in 9|178) printf 'APR%s%03d\\n' HIT \"$i\";; *) printf 'LEDGER%03d\\n' \"$i\";; esac; i=$((i+1)); done") + '\r'
const first = 'APRHIT009', last = 'APRHIT178', tail = 'LEDGER180'
const wire = { starts: [], attaches: [], inputs: [], closes: [], frames: 0, resizes: 0 }
let server

// Keep the worker's shell home, command history and temporary files inside
// the disposable fixture. Leave Electron and the parent environment alone.
function observeWorker(home) {
  const fork = children.fork
  children.fork = function (file, argv, options) {
    if (path.basename(file) !== 'worker.mjs') return fork.apply(this, arguments)
    const env = { ...(options.env ?? process.env) }
    const privateEnv = {
      HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      TMP: home, TEMP: home, TMPDIR: home,
      ...(windows ? { HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2) } : { SHELL: '/bin/sh' }),
    }
    for (const key of Object.keys(env)) if (Object.hasOwn(privateEnv, key.toUpperCase())) delete env[key]
    const child = fork.call(this, file, argv, { ...options, env: { ...env, ...privateEnv } })
    const send = child.send.bind(child)
    child.send = function (message, ...args) {
      const { kind, params } = message
      if (params?.sessionId === sessionId) {
        if (kind === 'terminal/start') wire.starts.push(params.id)
        if (kind === 'terminal/attach') wire.attaches.push(params.id)
        if (kind === 'terminal/input') wire.inputs.push({ id: params.id, data: params.data })
        if (kind === 'terminal/close') wire.closes.push(params.id)
        if (kind === 'terminal/resize') wire.resizes++
      }
      return send(message, ...args)
    }
    child.on('message', message => {
      const notice = message.event
      if (notice?.type === 'terminal/data' && notice.sessionId === sessionId) wire.frames++
    })
    return child
  }
}

async function wait(label, check) {
  const end = Date.now() + 16000
  do {
    const value = await check()
    if (value) return value
    await delay(55)
  } while (Date.now() < end)
  throw Error('Missing ' + label)
}

async function exercise(win) {
  const web = win.webContents
  const ui = (fn, ...args) => web.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const frame = () => ui(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))
  const visible = selector => ui(s => !!document.querySelector(s)?.getClientRects().length, selector)
  const focus = selector => wait('focus ' + selector, () => ui(s =>
    document.activeElement === document.querySelector(s), selector))
  const click = async selector => {
    await wait('click ' + selector, () => ui(s => {
      const el = document.querySelector(s)
      if (!el || el.disabled || !el.getClientRects().length) return false
      el.click()
      return true
    }, selector))
    await frame()
  }
  const write = async (selector, value) => {
    await ui((s, value) => {
      const el = document.querySelector(s)
      if (!el || el.disabled) throw Error('Field unavailable ' + s)
      el.focus({ preventScroll: true })
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }, selector, value)
    await frame()
  }
  async function key(selector, key, mods = {}) {
    const handled = await ui((s, key, mods) => {
      const el = document.querySelector(s)
      if (!el || el.disabled) throw Error('Key target unavailable ' + s)
      el.focus({ preventScroll: true })
      const code = key.length === 1 ? 'Key' + key.toUpperCase() : key
      const keyCode = key === 'Enter' ? 13 : key === 'Escape' ? 27 : key.toUpperCase().charCodeAt(0)
      return !el.dispatchEvent(new KeyboardEvent('keydown', {
        key, code, keyCode, bubbles: true, cancelable: true, ...mods,
      }))
    }, selector, key, mods)
    await frame()
    return handled
  }
  const captures = []
  async function capture(name) {
    await frame()
    const image = await web.capturePage()
    assert(!image.isEmpty())
    await fs.writeFile(path.join(dir, name + '.png'), image.toPNG())
    captures.push(name + '.png')
  }

  // xterm renders only the visible rows. Check that the search selection
  // actually overlaps the intended row, not merely a non-empty search box.
  const row = (text, selected = false) => wait('terminal line ' + text, () => ui((text, selected) => {
    const screen = document.querySelector('.neo-terminal-emulator .xterm-screen')
    if (!screen) return
    const rows = [...screen.querySelectorAll('.xterm-rows > div')]
    const target = rows.find(el => el.textContent.trim() === text)
    if (!target) return
    const box = target.getBoundingClientRect(), frame = screen.getBoundingClientRect()
    const mid = (box.top + box.bottom) / 2
    if (box.height <= 0 || mid < frame.top || mid >= frame.bottom || mid < 0 || mid >= innerHeight) return
    const highlighted = [...screen.querySelectorAll('.xterm-selection > div')].some(el => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.top <= mid && rect.bottom > mid
    })
    if (selected && !highlighted) return
    return { text, highlighted, row: rows.indexOf(target), viewportRows: rows.length, width: innerWidth }
  }, text, selected))
  const atBottom = async () => {
    await row(tail)
    await wait('no jump button at bottom', async () => !await visible(bottom))
  }

  win.setContentSize(1220, 800)
  await wait('composer', () => visible(composer + ':enabled'))
  const boot = await ui(() => window.neo.request('bootstrap'))
  assert.equal(boot.initialSession, sessionId)
  assert.equal(path.relative(await fs.realpath(workspace), boot.workspace), '')
  await write(composer, draft)
  assert(await key(composer, 't', { ctrlKey: true, altKey: true }))
  await wait('attached PTY', () => visible(pane + ' .neo-terminal-location'))
  const cwd = await ui(() => document.querySelector('.neo-terminal-location').title)
  assert.equal(path.relative(boot.workspace, cwd), '')
  assert.equal(wire.starts.length, 1)
  const [id] = wire.starts
  assert.deepEqual(wire.attaches, [id])
  if (windows) await wait('private Windows PowerShell prompt', () => ui(() =>
    [...document.querySelectorAll('.xterm-rows > div')].some(el => /^PS\s/.test(el.textContent))))
  await frame()
  // A single insert passes through xterm.onData, the usual preload IPC
  // and the host's currently attached PTY. No clipboard or OS keystrokes.
  await ui((s, data) => {
    const el = document.querySelector(s)
    el.focus({ preventScroll: true })
    el.dispatchEvent(new InputEvent('input', { data, inputType: 'insertText', bubbles: true }))
  }, shell, command)
  await atBottom()
  assert(wire.frames > 0)
  assert.equal(wire.inputs.filter(input => input.data === command && input.id === id).length, 1)
  const beforeSearch = wire.inputs.length
  const tabs = () => ui(() => [...document.querySelectorAll('.neo-side-tab')].map(el => el.dataset.toolKind))
  const originalTabs = await tabs()
  const noExtraInput = () => {
    assert.equal(wire.inputs.length, beforeSearch, 'Search or navigation wrote to the PTY')
    assert.deepEqual(wire.starts, [id])
    assert.deepEqual(wire.attaches, [id])
    assert.equal(server.calls.length, 0)
  }
  assert(await visible(tab))
  await capture('terminal-bottom')

  assert(await key(shell, 'F', { ctrlKey: true, shiftKey: true }))
  await focus(field)
  await write(field, 'APRHIT')
  const recent = await row(last, true)
  assert(await key(field, 'Enter'))
  const older = await row(first, true)
  await wait('return from scrollback', () => visible(bottom))
  assert(!await visible(quote), 'A search result is not a user-selected quotation')
  for (const keyName of ['w', 't']) {
    await key(field, keyName, { ctrlKey: true })
    assert.deepEqual(await tabs(), originalTabs)
    assert(await visible(tab))
    assert.equal(await ui(s => document.querySelector(s)?.value, field), 'APRHIT')
    await focus(field)
  }
  noExtraInput()
  await capture('terminal-older-hit')
  assert(await key(field, 'Enter', { shiftKey: true }))
  await row(last, true)
  await click(pane + ' button[aria-label="往上搜尋"]')
  await row(first, true)
  await click(bottom)
  await atBottom()
  await focus(field)
  assert(await key(field, 'Escape'))
  await focus(shell)
  assert(!await visible(field) && !await visible(quote))
  noExtraInput()

  // Search again through the toolbar in a narrow real window. Focus must
  // return to the same xterm and the search highlight must be gone.
  win.setContentSize(760, 800)
  await wait('narrow window', () => ui(() => innerWidth < 900))
  await frame()
  await click(pane + ' button[aria-label="搜尋終端機"]')
  await focus(field)
  await write(field, first)
  const narrow = await row(first, true)
  await wait('narrow jump control', () => visible(bottom))
  const geometry = await ui(() => {
    const bar = document.querySelector('.neo-terminal-bar')
    const input = bar.querySelector('input')
    const rect = bar.getBoundingClientRect()
    return {
      controlsFit: [...bar.querySelectorAll('button, input')].every(node => {
        const b = node.getBoundingClientRect()
        return b.width > 0 && b.left >= rect.left - 1 && b.right <= rect.right + 1
      }),
      width: Math.round(rect.width), inputWidth: Math.round(input.getBoundingClientRect().width),
    }
  })
  assert(geometry.controlsFit && geometry.inputWidth > 0, JSON.stringify(geometry))
  await capture('terminal-narrow-hit')
  assert(await key(field, 'Escape'))
  await focus(shell)
  assert(!await visible(quote))
  await click(bottom)
  await atBottom()
  await focus(shell)
  noExtraInput()

  // A local double-click selects the single ASCII word in the final output
  // row. Only the explicit selection button may transfer it to the draft.
  await ui(text => {
    const target = [...document.querySelectorAll('.xterm-rows > div')].find(el => el.textContent.trim() === text)
    const rect = target.getBoundingClientRect()
    const point = { view: window, clientX: rect.left + 14, clientY: rect.top + rect.height / 2,
      button: 0, detail: 2, bubbles: true, cancelable: true }
    target.dispatchEvent(new MouseEvent('mousedown', { ...point, buttons: 1 }))
    target.dispatchEvent(new MouseEvent('mouseup', { ...point, buttons: 0 }))
  }, tail)
  await row(tail, true)
  await wait('add manual selection', () => visible(quote + ':enabled'))
  assert(!await visible('.neo-reference-open'))
  await capture('terminal-narrow-selection')
  await click(quote)
  await wait('terminal reference', () => ui(id => {
    const refs = document.querySelectorAll('.session-composer .neo-reference-open')
    return refs.length === 1 && refs[0].title === '手動終端機 · ' + id
  }, id))
  assert.equal(await ui(s => document.querySelector(s).value, composer), draft)
  await click('.session-composer .neo-reference-open')
  await wait('exact quoted word', () => ui(text =>
    document.querySelector('.neo-reference-preview pre')?.textContent === text, tail))
  await capture('terminal-draft')
  await click('.neo-reference-preview .settings-dialog-close')
  assert.deepEqual(await tabs(), originalTabs)
  noExtraInput()
  await click(tab + ' .neo-close-tab')
  await wait('closed test terminal', async () => wire.closes.length === 1 && !await visible(pane))
  assert.deepEqual(wire.closes, [id])
  assert.equal(await ui(s => document.querySelector(s).value, composer), draft)
  noExtraInput()
  return {
    mode, captures, recent, older, narrow, geometry, selectedText: tail, originalDraftPreserved: true,
    starts: wire.starts.length, attaches: wire.attaches.length, closes: wire.closes.length,
    ptyInputsBeforeSearch: beforeSearch, ptyInputsDuringSearchAndSelection: wire.inputs.length - beforeSearch,
    dataFrames: wire.frames, resizes: wire.resizes, modelRequests: server.calls.length,
  }
}

async function run() {
  assert(['dev', 'portable'].includes(mode))
  assert.equal(path.resolve(dir), process.cwd())
  assert.equal(config, path.join(dir, 'settings'))
  assert.equal(process.env.IH_NEO_HOME, path.join(dir, 'state'))
  assert.equal(process.env.IH_NEO_DESKTOP_HOME, path.join(dir, 'profile'))
  assert.equal(path.relative(await fs.realpath(dir), await fs.realpath(workspace)), 'books')
  const { startLocalModels } = await import(pathToFileURL(path.join(source, 'audit/local-model-server.mjs')))
  server = await startLocalModels()
  await fs.mkdir(config)
  const llm = {
    defaultModel: { provider: 'control', model: 'book' },
    providers: { control: {
      protocol: 'openai-completions', baseURL: server.baseUrl, apiKeyEnv: 'QA_TERMINAL', models: [{ id: 'book' }],
    } },
  }
  await fs.writeFile(path.join(config, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
  await fs.writeFile(path.join(config, 'credentials.json'), JSON.stringify({ refs: { QA_TERMINAL: 'fixture' } }), { flag: 'wx' })
  const home = path.join(dir, 'profile', 'shell')
  await fs.mkdir(home, { recursive: true })
  observeWorker(home)
  const ready = new Promise(resolve => app.once('browser-window-created', (_, win) =>
    win.webContents.once('did-finish-load', () => setImmediate(() => resolve(win)))))
  require(mode === 'portable' ? './src/main.cjs' : path.join(source, 'apps/desktop/src/main.cjs'))
  const win = await ready
  try {
    const proof = await exercise(win)
    await fs.writeFile(path.join(dir, 'verified.json'), JSON.stringify(proof, null, 2), { flag: 'wx' })
  } catch (error) {
    await fs.writeFile(path.join(dir, 'failed.png'), (await win.webContents.capturePage()).toPNG())
    const state = await win.webContents.executeJavaScript('(' + (() => ({
      focus: document.activeElement?.className,
      markers: [...document.querySelectorAll('.xterm-rows > div')].map(el => el.textContent.trim())
        .filter(text => /^(?:LEDGER|APRHIT)\d{3}$/.test(text)).slice(-5),
      search: document.querySelector('.neo-terminal-find input')?.value,
      tabs: [...document.querySelectorAll('.neo-side-tab')].map(el => el.dataset.toolKind),
      errors: [...document.querySelectorAll('[role=alert]')].map(el => el.textContent.slice(0, 100)),
    })) + ')()').catch(() => null)
    throw Error(String(error.stack) + '\n' + JSON.stringify({ state, starts: wire.starts.length,
      attaches: wire.attaches.length, inputLengths: wire.inputs.map(input => input.data.length),
      closes: wire.closes.length, frames: wire.frames }))
  }
}

run().catch(error => fs.writeFile(path.join(dir, 'error.txt'), String(error.stack))).finally(async () => {
  await server?.close()
  app.quit()
})
