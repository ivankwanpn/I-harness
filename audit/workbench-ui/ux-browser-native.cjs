// Run only in check-workbench-ui's disposable profile. Both the model and
// the documents are local fixtures. No desktop-wide input or clipboard use.
const { app, Menu, nativeImage } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const http = require('node:http')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')

const dir = process.env.IH_NEO_QA_FOLDER
const cfg = process.env.IH_CONFIG_DIR
const repo = process.env.IH_NEO_QA_SOURCE
const mode = process.env.IH_NEO_QA_MODE
const phase = process.env.IH_NEO_QA_PHASE || 'verified'
const sessionId = 'ux-browser'
const composer = '.neo-work-area .session-composer textarea.composer-input'
const address = '.neo-browser-bar input'
const find = '.neo-browser-find input'
const tabs = '[data-tool-kind="browser"] [role="tab"]'
const prompt = '請列出四月月結說明和五月交接資料的連結。'
const draft = '五月的交接日要再確認，先保留這段草稿。'
const titles = { '/april': '四月月結', '/may': '五月交接', '/items': '入帳明細' }
const visits = []
const issues = []
let peer, site, origin

function documentFor(route) {
  const may = route === '/may'
  const rows = may
    ? ['接收上月結餘', '檢查跨月款項', '交接核對記錄']
    : ['核對四月收款', '確認月底結餘', '封存對帳記錄']
  return `<!doctype html><html lang="zh-Hant"><meta charset="utf-8">
    <title>${titles[route]}</title><link rel="icon" href="data:,">
    <style>
      body{margin:0;background:#f7f9f8;color:#193a33;font:15px/1.6 system-ui,sans-serif}
      main{padding:clamp(16px,6vw,40px)}header{color:#216b5a;font-size:12px;letter-spacing:.12em}
      h1{margin:18px 0 4px;font-size:28px}p{margin:0 0 20px;color:#54726c}
      article{padding:15px 0;border-top:1px solid #cfdfd9;display:flex;gap:14px;align-items:center}
      span{padding:3px 8px;background:#e1eee8;color:#195d4d;border-radius:5px;font-size:12px}
      a{display:inline-block;padding:8px 14px;margin-top:14px;border-radius:7px;background:#216b5a;color:white;text-decoration:none}
    </style><main><header>財務手冊　/　${may ? '05' : '04'}</header>
    <h1>${titles[route]}</h1><p>${may ? '交接前，依次核實下列三項。' : '四月三十日結帳，完成後再歸檔。'}</p>
    ${rows.map((text, i) => '<article><span>Ledger 0' + (i + 1) + '</span>' + text + '</article>').join('')}
    <a id="details" href="/items">查看入帳明細 →</a></main></html>`
}

async function startSite() {
  site = http.createServer((req, res) => {
    if (req.method !== 'GET' || !Object.hasOwn(titles, req.url)) return res.writeHead(404).end()
    visits.push(req.url)
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'",
    })
    res.end(documentFor(req.url))
  })
  await new Promise((resolve, reject) => site.once('error', reject).listen(0, '127.0.0.1', resolve))
  origin = 'http://127.0.0.1:' + site.address().port
}

async function wait(label, check) {
  const until = Date.now() + 14000
  do {
    if (issues.length) throw Error(issues[0])
    const result = await check()
    if (result) return result
    await delay(60)
  } while (Date.now() < until)
  throw Error('Did not observe ' + label)
}

const evaluate = (web, fn, ...args) => web.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
const guests = win => win.contentView.children.filter(v => v.webContents && v.webContents !== win.webContents)

// BrowserWindow.capturePage on the parent renderer can omit a native child.
// Keep both original captures and compose a separate inspection image using
// the observed native bounds, accounting for display scale independently of zoom.
async function capturePair(win, guest, stem) {
  const web = win.webContents
  const [width, height] = win.getContentSize()
  const zoom = web.getZoomFactor()
  const box = await evaluate(web, () => {
    const b = document.querySelector('.neo-browser-viewport').getBoundingClientRect()
    return { x: b.x, y: b.y, width: b.width, height: b.height }
  })
  const bounds = guest.getBounds()
  assert(guest.getVisible() && bounds.width > 100 && bounds.height > 100)
  assert(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width && bounds.y + bounds.height <= height)
  for (const key of ['x', 'y', 'width', 'height'])
    assert(Math.abs(box[key] * zoom - bounds[key]) <= 2, JSON.stringify({ box, bounds, zoom }))
  const [workbench, page] = await Promise.all([web.capturePage(), guest.webContents.capturePage()])
  const originals = [workbench.toPNG(), page.toPNG()]
  await Promise.all(['workbench', 'guest'].map((label, i) =>
    fs.writeFile(path.join(dir, stem + '-' + label + '.png'), originals[i])))
  const [base, overlay] = originals.map(png => nativeImage.createFromBuffer(png))
  const pixels = base.getSize()
  const x = Math.round(bounds.x * pixels.width / width)
  const y = Math.round(bounds.y * pixels.height / height)
  const w = Math.round((bounds.x + bounds.width) * pixels.width / width) - x
  const h = Math.round((bounds.y + bounds.height) * pixels.height / height) - y
  const src = overlay.resize({ width: w, height: h }).toBitmap()
  const dst = base.toBitmap()
  assert.equal(src.length, w * h * 4)
  assert.equal(dst.length, pixels.width * pixels.height * 4)
  for (let row = 0; row < h; row++)
    src.copy(dst, ((row + y) * pixels.width + x) * 4, row * w * 4, (row + 1) * w * 4)
  await fs.writeFile(path.join(dir, stem + '-composite.png'), nativeImage.createFromBitmap(dst, pixels).toPNG())
  return { stem, box, zoom, bounds, pixels, guestPixels: overlay.getSize() }
}

async function contextAction(win, guest, action) {
  const wc = guest.webContents
  const point = await evaluate(wc, () => {
    const box = document.querySelector('#details').getBoundingClientRect()
    return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }
  })
  let menu
  const popup = Menu.prototype.popup
  try {
    Menu.prototype.popup = function (options) {
      if (options?.window === win) menu = this
    }
    wc.focus()
    wc.sendInputEvent({ type: 'mouseMove', ...point })
    for (const type of ['mouseDown', 'mouseUp'])
      wc.sendInputEvent({ type, button: 'right', clickCount: 1, ...point })
    await wait('native link menu', () => menu)
  } finally {
    Menu.prototype.popup = popup
  }
  const labels = menu.items.filter(row => row.enabled).map(row => row.label).filter(Boolean)
  for (const label of ['在新分頁開啟連結', '在網頁中尋找', '回到對話']) assert(labels.includes(label), label)
  menu.items.find(row => row.label === action).click()
  return labels
}

async function exercise(win) {
  const web = win.webContents
  const ui = (fn, ...args) => evaluate(web, fn, ...args)
  const frame = () => ui(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))
  const ready = (label, fn, ...args) => wait(label, () => ui(fn, ...args))
  const click = async selector => {
    await ready('enabled ' + selector, s => {
      const item = [...document.querySelectorAll(s)].find(el => !el.disabled && el.getClientRects().length)
      if (!item) return false
      item.click()
      return true
    }, selector)
    await frame()
  }
  const edit = async (selector, value) => {
    await ui((s, text) => {
      const field = document.querySelector(s)
      field.focus()
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, text)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }, selector, value)
    await frame()
  }
  const key = async (code, ctrlKey = false, shiftKey = false) => {
    const used = await ui((code, ctrlKey, shiftKey) => {
      const key = code.startsWith('Key') ? code.slice(3).toLowerCase() : code
      return !document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
        key, code, ctrlKey, shiftKey, bubbles: true, cancelable: true,
      }))
    }, code, ctrlKey, shiftKey)
    assert(used, 'Shortcut not handled: ' + code)
    await frame()
  }
  const page = async (route, count) => {
    const url = origin + route
    const active = await wait('visible native ' + route, () => {
      const all = guests(win)
      const shown = all.filter(view => view.getVisible())
      const wc = shown[0]?.webContents
      return all.length === count && shown.length === 1 && wc.getURL() === url && !wc.isLoading() &&
        wc.getTitle() === titles[route] && shown[0]
    })
    await ready('matching toolbar and active tab', (field, tabs, url, title, count) =>
      document.querySelector(field)?.value === url && document.querySelectorAll(tabs).length === count &&
      document.querySelector(tabs + '[aria-selected="true"] span')?.textContent === title,
    address, tabs, url, titles[route], count)
    await frame()
    return active
  }
  const switchTab = async title => {
    await ready('tab ' + title, (s, label) => {
      const item = [...document.querySelectorAll(s)].find(el => el.querySelector('span')?.textContent === label)
      if (!item) return false
      item.click()
      return true
    }, tabs, title)
    await frame()
  }
  const mainFocused = () => ready('unchanged focused draft', (s, text) =>
    document.activeElement === document.querySelector(s) && document.activeElement.value === text, composer, draft)
  win.setContentSize(1280, 820)
  await ready('editable conversation', s => !!document.querySelector(s + ':not(:disabled)'), composer)
  assert.equal(peer.calls.length, 0)
  await edit(composer, prompt)
  await click('.session-composer [data-action=composer-primary][type=submit]')
  await ready('two explicit GFM links', () => document.querySelectorAll('.timeline-assistant a').length === 2 &&
    !!document.querySelector('.session-composer [data-action=composer-primary][type=submit]'))
  await edit(composer, draft)
  assert.equal(peer.calls.length, 1)
  assert.deepEqual(visits, [])
  const link = route => click('.timeline-assistant a[href="' + origin + route + '"]')
  await link('/april')
  const first = await page('/april', 1)
  assert.equal(await evaluate(first.webContents, () => typeof window.neo), 'undefined')
  await link('/may')
  const second = await page('/may', 2)
  assert.notEqual(first.webContents.id, second.webContents.id)
  assert.equal(first.webContents.getURL(), origin + '/april')
  await switchTab(titles['/april'])
  assert.equal(await page('/april', 2), first)
  // Chromium can skip history created by a script without a user gesture.
  // Deliver a complete click inside the fixture guest and observe its real history.
  const point = await evaluate(first.webContents, () => {
    const box = document.querySelector('#details').getBoundingClientRect()
    return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }
  })
  first.webContents.focus()
  for (const type of ['mouseMove', 'mouseDown', 'mouseUp'])
    first.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 })
  assert.equal(await page('/items', 2), first)
  const loads = () => visits.filter(path => path === '/items').length
  assert.equal(loads(), 1)
  await click('.neo-browser-bar [aria-label="重新載入網頁"]')
  await wait('new response for reload', () => loads() === 2)
  assert.equal(await page('/items', 2), first)
  const history = first.webContents.navigationHistory
  assert(history.canGoBack(), JSON.stringify({ entries: history.getAllEntries().map(e => e.url), index: history.getActiveIndex() }))
  await click('.neo-browser-bar [aria-label="上一個網頁"]')
  assert.equal(await page('/april', 2), first)
  assert(first.webContents.navigationHistory.canGoForward())
  const menu = await contextAction(win, first, '在網頁中尋找')
  await ready('find from guest menu', s => document.activeElement === document.querySelector(s), find)
  await edit(find, 'Ledger')
  const matches = []
  async function match(n) {
    const text = n + ' / 3'
    await ready(text, value => document.querySelector('.neo-browser-find [role=status]')?.textContent === value, text)
    matches.push(text)
  }
  await match(1)
  await key('F3')
  await match(2)
  await key('F3')
  await match(3)
  await key('F3', false, true)
  await match(2)
  const capture = await capturePair(win, first, 'browser-find')
  await key('Escape')
  await ready('closed find', s => !document.querySelector(s), find)
  web.focus()
  await ui(s => document.querySelector(s).focus(), address)
  await key('KeyL', true)
  assert(await ui(s => {
    const field = document.querySelector(s)
    return document.activeElement === field && field.selectionStart === 0 && field.selectionEnd === field.value.length
  }, address))
  await edit(address, origin + '/unsent')
  await switchTab(titles['/may'])
  assert.equal(await page('/may', 2), second)
  await switchTab(titles['/april'])
  await ready('unsent address belongs to this tab only',(s, expected) =>
    document.querySelector(s)?.value === expected &&
      !Object.values(localStorage).some(value=>value.includes('/unsent')),address,origin + '/unsent')
  assert.equal(first.webContents.getURL(), origin + '/april')
  await ui(s=>document.querySelector(s).focus(),address)
  await key('Escape')
  await ready('address draft reverted', (s, url) => document.querySelector(s)?.value === url, address, origin + '/april')
  await key('KeyK', true)
  await ready('quick dialog', () => !!document.querySelector('dialog.neo-quick[open]'))
  await wait('guests covered by dialog', () => guests(win).length === 2 && guests(win).every(v => !v.getVisible()))
  await fs.writeFile(path.join(dir, 'browser-covered.png'), (await web.capturePage()).toPNG())
  await key('Escape')
  await ready('dismissed quick dialog', () => !document.querySelector('dialog[open]'))
  assert.equal(await page('/april', 2), first)
  await click('.neo-browser-bar [aria-label="回到對話"]')
  await mainFocused()
  assert(first.getVisible())
  await switchTab(titles['/may'])
  assert.equal(await page('/may', 2), second)
  await switchTab(titles['/april'])
  assert.equal(await page('/april', 2), first)
  assert.equal(await ui(s => document.querySelector(s)?.value, composer), draft)
  const reads = visits.length
  await edit(address,'./README.md#L2')
  await ui(() => document.querySelector('.neo-browser-bar').requestSubmit())
  await ready('workspace path uses text reader',()=>document.querySelector('.neo-file-preview mark.neo-file-focus')?.textContent.includes('April closes'))
  assert(guests(win).every(view=>!view.getVisible()))
  assert.equal(first.webContents.getURL(),origin+'/april')
  await switchTab(titles['/april'])
  assert.equal(await page('/april',2),first)
  assert.equal(visits.length,reads)
  assert.equal(peer.calls.length, 1)
  assert.equal(visits.filter(path => path === '/may').length, 1)
  assert.equal(loads(), 2)
  await contextAction(win, first, '在新分頁開啟連結')
  const third = await page('/items', 3)
  assert.notEqual(third.webContents.id, first.webContents.id)
  assert.equal(first.webContents.getURL(), origin + '/april')
  assert.equal(second.webContents.getURL(), origin + '/may')
  assert.equal(loads(), 3)
  // Keyboard input is scoped to this additional private webContents.
  const guestKey = async (keyCode, modifiers = ['control']) => {
    third.webContents.focus()
    for (const type of ['keyDown','keyUp']) third.webContents.sendInputEvent({type,keyCode,modifiers})
    await frame()
  }
  await guestKey('L')
  await ready('guest Ctrl+L selects its own address', s => {
    const el = document.querySelector(s)
    return document.activeElement === el && el.selectionStart === 0 && el.selectionEnd === el.value.length
  }, address)
  await guestKey('F')
  await ready('guest Ctrl+F',s => document.activeElement === document.querySelector(s), find)
  await edit(find,'Ledger')
  await ready('fresh page search',()=>document.querySelector('.neo-browser-find [role=status]')?.textContent==='1 / 3')
  win.setContentSize(767,560)
  await delay(280)
  const narrow = await capturePair(win, third, 'browser-narrow')
  assert.equal(await ui(()=>document.querySelector('.neo-browser-bar').scrollWidth<=
    document.querySelector('.neo-browser-bar').clientWidth+1),true)
  await key('Escape')
  const closing = third.webContents
  await guestKey('W')
  await wait('only the targeted guest closed', () => guests(win).length===2 && closing.isDestroyed())
  await switchTab(titles['/april'])
  assert.equal(await page('/april', 2), first)
  assert.equal(await ui(s=>document.querySelector(s)?.value, composer),draft)
  assert.equal(peer.calls.length,1)
  assert.deepEqual(issues, [])
  return { mode, phase, sessionId, visits, menu, matches, capture, narrow, tabs: 2, covered: true,
    newLinkTab:true,closedJustOne:true,guestAddress:true,guestFind:true,
    addressRetained:true, localRoute:true, draftPreserved: true, modelRequests: peer.calls.length, passiveRequests: peer.calls.length - 1 }
}

async function run() {
  assert(['dev', 'portable'].includes(mode) && phase === 'verified')
  assert.equal(path.resolve(dir), process.cwd())
  assert.equal(cfg, path.join(dir, 'settings'))
  assert.equal(process.env.IH_NEO_HOME, path.join(dir, 'state'))
  assert.equal(process.env.IH_NEO_DESKTOP_HOME, path.join(dir, 'profile'))
  assert.equal(process.argv[process.argv.indexOf('--session') + 1], sessionId)
  await startSite()
  const { startLocalModels } = await import(pathToFileURL(path.join(repo, 'audit/local-model-server.mjs')))
  peer = await startLocalModels({
    onError: error => issues.push(error.message),
    handleTool({ body }) {
      assert.equal(body.messages.at(-1).content, prompt)
      return { text: '## 月結參考資料\n\n- [四月月結說明](' + origin + '/april)\n- [五月交接資料](' + origin + '/may)' }
    },
  })
  const llm = { defaultModel: { provider: 'control', model: 'book' }, providers: {
    control: { protocol: 'openai-completions', baseURL: peer.baseUrl, apiKeyEnv: 'QA_BROWSER', models: [{ id: 'book' }] },
  } }
  await fs.mkdir(cfg, { recursive: true })
  await fs.writeFile(path.join(cfg, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
  await fs.writeFile(path.join(cfg, 'credentials.json'), JSON.stringify({ refs: { QA_BROWSER: 'local-fixture' } }), { flag: 'wx' })
  const ready = new Promise(resolve => app.once('browser-window-created', (_, win) => {
    win.webContents.on('console-message', (_, { level, message }) => {
      if (level === 'error') issues.push(message.slice(0, 170))
    })
    win.webContents.once('did-finish-load', () => setImmediate(() => resolve(win)))
  }))
  require(mode === 'portable' ? './src/main.cjs' : path.join(repo, 'apps/desktop/src/main.cjs'))
  const win = await ready
  try {
    const proof = await exercise(win)
    await fs.writeFile(path.join(dir, 'verified.json'), JSON.stringify(proof, null, 2), { flag: 'wx' })
  } catch (error) {
    if (!win.isDestroyed()) {
      await fs.writeFile(path.join(dir, 'failed.png'), (await win.webContents.capturePage()).toPNG())
      for (const view of guests(win)) if (view.getVisible())
        await fs.writeFile(path.join(dir, 'failed-guest.png'), (await view.webContents.capturePage()).toPNG())
    }
    throw error
  }
}

run().catch(error => fs.writeFile(path.join(dir, 'error.txt'), String(error.stack) + '\n' +
  JSON.stringify({ visits, issues, modelRequests: peer?.calls.length }))).finally(async () => {
  site?.close()
  site?.closeAllConnections()
  await peer?.close()
  app.quit()
})
