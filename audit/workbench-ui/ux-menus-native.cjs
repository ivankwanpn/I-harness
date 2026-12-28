// Scope input to the disposable test window. Never read the clipboard. A copy
// or OS action is exercised only with its verified local recorder installed.
const { app, Menu, clipboard, shell } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')
const dir = process.env.IH_NEO_QA_FOLDER
const cfg = process.env.IH_CONFIG_DIR
const repo = process.env.IH_NEO_QA_SOURCE
const mode = process.env.IH_NEO_QA_MODE
const phase = process.env.IH_NEO_QA_PHASE || 'verified'
const workspace = path.join(dir, 'books')
const sessionId = 'ux-menus'
const composer = '.neo-work-area .session-composer textarea.composer-input'
const session = '.neo-nav-sessions [data-session-id="' + sessionId + '"]'
const menu = '.neo-row-menu[role=menu]'
const message = '四月月結與交接安排'
const passage = '四月三十日完成對帳'
const answer = '## 四月月結安排\n\n依照月結說明，請在**' + passage + '**，再準備五月交接。\n\n- 核實收款和結餘。\n- 整理待跟進的單據和負責人。'
const draft = '請保留本月的例外項目，明天再一起檢查。'
const files = {
  'handoff.txt': '五月交接備忘\n\n請在五月二日前確認未結項目，並把負責人列在交接記錄。\n',
  'review.txt': '月結覆核清單\n\n01　確認入帳日期\n02　覆核收款紀錄\n03　匯出月結報告\n',
}
const issues = []
let peer

function replace(object, key, value) {
  const original = Object.getOwnPropertyDescriptor(object, key)
  try {
    Object.defineProperty(object, key, original?.configurable === false
      ? { value } : { configurable: true, writable: true, value })
  } catch { return null }
  return {
    active: () => object[key] === value,
    restore() {
      if (original) Object.defineProperty(object, key, original)
      else delete object[key]
    },
  }
}

async function wait(label, check) {
  const deadline = Date.now() + 14000
  do {
    if (issues.length) throw Error(issues[0])
    const result = await check()
    if (result) return result
    await delay(65)
  } while (Date.now() < deadline)
  throw Error('Did not observe ' + label)
}

async function exercise(win) {
  const web = win.webContents
  const ui = (fn, ...args) => web.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const frame = () => ui(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))
  const ready = (label, fn, ...args) => wait(label, () => ui(fn, ...args))
  const captures = [], skipped = [], verifiedCopies = [], clipboardWrites = [], revealed = [], opened = []
  const copy = replace(clipboard, 'writeText', text => { clipboardWrites.push(text) })
  const reveal = replace(shell, 'showItemInFolder', file => { revealed.push(file) })
  const open = replace(shell, 'openPath', async file => { opened.push(file); return '' })
  const capture = async name => {
    await ready('earlier copy feedback cleared', () =>
      !document.querySelector('.neo-sidebar-notice[role=status], .neo-action-notice, .neo-message-copy'))
    await frame()
    const details = await ui(selector => {
      const node = document.querySelector(selector)
      const box = node.getBoundingClientRect()
      return { label: node.ariaLabel, width: innerWidth, height: innerHeight,
        inside: box.width > 100 && box.height > 40 && box.left >= -1 && box.top >= -1 &&
          box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1,
        clipped: node.scrollWidth > node.clientWidth + 1,
        items: [...node.querySelectorAll('button')].map(b => b.textContent.trim()) }
    }, menu)
    assert(details.inside && !details.clipped, JSON.stringify(details))
    await fs.writeFile(path.join(dir, name + '.png'), (await web.capturePage()).toPNG())
    captures.push({ name, ...details })
  }
  const click = async selector => {
    await ready('enabled ' + selector, s => {
      const item = document.querySelector(s)
      if (!item || item.disabled || !item.getClientRects().length) return false
      item.click()
      return true
    }, selector)
    await frame()
  }
  async function input(text) {
    await ui((s, value) => {
      const node = document.querySelector(s)
      node.focus()
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(node, value)
      node.dispatchEvent(new Event('input', { bubbles: true }))
    }, composer, text)
    await frame()
  }
  async function key(code, modifiers = {}) {
    const handled = await ui((code, modifiers) => {
      const key = code.startsWith('Key') ? code.slice(3).toLowerCase() : code
      return !document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
        key, code, ...modifiers, bubbles: true, cancelable: true,
      }))
    }, code, modifiers)
    assert(handled, 'Unhandled shortcut ' + code)
    await frame()
  }
  const focus = async selector => {
    await ready('visible ' + selector, s => !!document.querySelector(s)?.getClientRects().length, selector)
    await ui(s => {
      const node = document.querySelector(s)
      node.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      node.focus({ preventScroll: true })
    }, selector)
    await frame()
  }
  async function context(selector, keyboard = false) {
    await focus(selector)
    if (keyboard) return key('F10', { shiftKey: true })
    assert(await ui(s => {
      const node = document.querySelector(s)
      const box = node.getBoundingClientRect()
      return !node.dispatchEvent(new MouseEvent('contextmenu', {
        clientX: box.x + box.width / 2, clientY: box.y + box.height / 2,
        button: 2, bubbles: true, cancelable: true,
      }))
    }, selector), 'Unclaimed right click on ' + selector)
    await frame()
  }
  async function expectMenu(label, names) {
    const items = await ready(label, (s, label) => {
      const node = document.querySelector(s)
      if (node?.ariaLabel !== label || !node.contains(document.activeElement)) return
      return [...node.querySelectorAll('button:enabled')].map(b => b.textContent.trim())
    }, menu, label)
    for (const name of names) assert(items.includes(name), name + ' missing from ' + JSON.stringify(items))
  }
  async function choose(label) {
    assert(await ui((selector, name) => {
      const row = [...document.querySelectorAll(selector + ' button:enabled')].find(b => b.textContent.trim() === name)
      row?.click()
      return !!row
    }, menu, label), 'Missing action ' + label)
    await frame()
    await ready('menu dismissal', s => !document.querySelector(s), menu)
  }
  async function escapeTo(selector) {
    await key('Escape')
    await ready('focus returned to ' + selector, (menu, s) =>
      !document.querySelector(menu) && document.activeElement === document.querySelector(s), menu, selector)
  }
  const selected = () => ui(() => document.activeElement.textContent.trim())
  async function copyItem(label, expected) {
    const result = await ui(() => window.__ihMenuProbe?.active())
    if (!result || !copy?.active() || require('electron').clipboard !== clipboard) {
      skipped.push(label)
      await key('Escape')
      return
    }
    const nativeCount = clipboardWrites.length
    const rendererCount = await ui(() => window.__ihMenuProbe.writes.length)
    await choose(label)
    const observed = await wait(label, async () => {
      const writes = clipboardWrites.slice(nativeCount)
      writes.push(...await ui(n => window.__ihMenuProbe.writes.slice(n), rendererCount))
      return writes.length && writes
    })
    assert.deepEqual(observed, [expected])
    verifiedCopies.push(label)
  }
  async function selectReply(keyboard) {
    const hit = await ui(text => {
      const node = [...document.querySelectorAll('.timeline-assistant strong')].find(el => el.textContent === text)
      const timeline = node.closest('.timeline')
      timeline.focus({ preventScroll: true })
      const selection = window.getSelection()
      selection.setBaseAndExtent(node.firstChild, 0, node.firstChild, text.length)
      const box = selection.getRangeAt(0).getBoundingClientRect()
      return { x: box.left + box.width / 2, y: box.top + box.height / 2, selected: selection.toString() }
    }, passage)
    assert.equal(hit.selected, passage)
    if (keyboard) await key('F10', { shiftKey: true })
    else assert(await ui(({ x, y }) => !document.elementFromPoint(x, y).dispatchEvent(new MouseEvent('contextmenu', {
      clientX: x, clientY: y, button: 2, bubbles: true, cancelable: true,
    })), hit))
    await expectMenu('選取文字操作', ['複製選取文字', '引用至草稿'])
  }
  async function editorMenu() {
    let popup
    const hook = replace(Menu.prototype, 'popup', function(options) {
      if (options?.window === win) popup = this
    })
    try {
      assert(hook?.active(), 'Could not isolate native input menu')
      web.focus()
      const point = await ui(s => {
        const field = document.querySelector(s)
        field.focus()
        field.select()
        const box = field.getBoundingClientRect()
        const style = getComputedStyle(field)
        return { x: Math.round(box.left + parseFloat(style.paddingLeft) + 18),
          y: Math.round(box.top + parseFloat(style.paddingTop) + 11) }
      }, composer)
      web.sendInputEvent({ type: 'mouseMove', ...point })
      for (const type of ['mouseDown', 'mouseUp'])
        web.sendInputEvent({ type, button: 'right', clickCount: 1, ...point })
      await wait('native editor menu', () => popup)
      const labels = popup.items.filter(item => item.type !== 'separator').map(item => item.label)
      assert.deepEqual(labels, ['復原', '重做', '剪下', '複製', '貼上', '刪除', '全選'])
      assert(popup.items.find(item => item.label === '複製').enabled)
      return labels
    } finally {
      hook?.restore()
    }
  }
  const file = name => '.neo-file-row[data-path="' + name + '"]'
  const tab = name => '[data-tool-kind=file] [role=tab][title="' + name + '"]'
  const fileMenu = async (name, keyboard) => {
    await context(file(name), keyboard)
    await expectMenu('檔案操作', ['開啟檔案', '固定開啟', '加入目前草稿', '複製相對路徑', '複製完整路徑', '在檔案總管中顯示', '用預設程式開啟'])
  }

  try {
    win.setContentSize(1320, 820)
    await ready('conversation', s => !!document.querySelector(s + ':not(:disabled)'), composer)
    const boot = await ui(() => window.neo.request('bootstrap'))
    assert.equal(path.relative(await fs.realpath(workspace), boot.workspace), '')
    const currentFile = name => ready('loaded file ' + name, (selector, relative, full, expected) => {
      const selected = document.querySelector(selector)
      if (selected?.getAttribute('aria-selected') !== 'true' || selected.title !== relative) return false
      const panel = document.getElementById(selected.getAttribute('aria-controls'))
      const preview = panel?.querySelector('.neo-file-preview')
      const header = preview?.querySelector('.neo-file-navigation .neo-file-path')
      const markdown = relative === 'README.md'
      if (header?.title !== full || header.textContent !== (markdown ? full : relative)) return false
      const content = preview.querySelector(markdown ? '.neo-reading-markdown' : 'pre code')
      if (!content?.getClientRects().length) return false
      return markdown ? content.textContent.includes(expected) : content.textContent === expected
    }, tab(name), name, path.join(boot.workspace, name),
    name === 'README.md' ? 'April closes on day 30.' : files[name])
    await ui(() => {
      const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
      const writes = []
      const recorder = Object.freeze({ writeText: async value => { writes.push(value) } })
      try {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: recorder })
        window.__ihMenuProbe = {
          writes,
          active: () => navigator.clipboard === recorder,
          restore() {
            if (previous) Object.defineProperty(navigator, 'clipboard', previous)
            else delete navigator.clipboard
            delete window.__ihMenuProbe
          },
        }
      } catch { /* Copy actions remain disabled in the probe. */ }
    })
    assert.equal(peer.calls.length, 0)
    await input(message)
    await click('.session-composer [data-action=composer-primary][type=submit]')
    await ready('committed answer', text => document.querySelector('.timeline-assistant')?.innerText.includes(text) &&
      !!document.querySelector('.session-composer [data-action=composer-primary][type=submit]'), passage)
    await input(draft)
    const nativeInput = await editorMenu()
    await context(session)
    await expectMenu('對話操作', ['重新命名', '複製對話名稱', '複製對話 ID'])
    const title = await ui(s => document.querySelector(s + ' span').textContent, session)
    assert.equal(title, message)
    await capture('conversation-menu')
    await copyItem('複製對話名稱', title)
    await context(session)
    await copyItem('複製對話 ID', sessionId)
    await selectReply(false)
    await capture('reply-menu')
    await copyItem('複製選取文字', passage)
    await selectReply(true)
    await key('ArrowDown')
    assert.equal(await selected(), '引用至草稿')
    await key('Enter')
    await ready('reply attachment', () => document.querySelector('.neo-reference-open')?.title.includes('回覆節錄'))
    await focus(composer)
    await key('KeyP', { ctrlKey: true, altKey: true })
    const first = 'README.md', next = 'handoff.txt', last = 'review.txt'
    await fileMenu(first, false)
    await capture('file-menu')
    await key('ArrowDown')
    assert.equal(await selected(), '固定開啟')
    await key('ArrowUp')
    assert.equal(await selected(), '開啟檔案')
    await escapeTo(file(first))
    await fileMenu(next, true)
    await copyItem('複製相對路徑', next)
    await fileMenu(next, false)
    const absolute = await fs.realpath(path.join(workspace, next))
    await copyItem('複製完整路徑', absolute)
    for (const [label, hook, requests] of [['在檔案總管中顯示', reveal, revealed], ['用預設程式開啟', open, opened]]) {
      await fileMenu(next, false)
      if (!hook?.active() || require('electron').shell !== shell) {
        skipped.push(label)
        await key('Escape')
        continue
      }
      await choose(label)
      await wait(label, () => requests.length)
      assert.deepEqual(requests, [absolute])
    }
    await fileMenu(next, false)
    await choose('加入目前草稿')
    await ready('file beside reply', name => {
      const titles = [...document.querySelectorAll('.neo-reference-open')].map(node => node.title)
      return titles.length === 2 && titles.some(t => t.includes(name)) && titles.some(t => t.includes('回覆節錄'))
    }, next)
    await fileMenu(first, false)
    await choose('開啟檔案')
    await currentFile(first)
    await context(tab(first))
    await expectMenu('分頁操作', ['固定預覽分頁', '關閉此分頁'])
    await choose('固定預覽分頁')
    for (const name of [next, last]) {
      await fileMenu(name, name === last)
      await choose('固定開啟')
      await currentFile(name)
    }
    await context(tab(next), true)
    await expectMenu('分頁操作', ['關閉此分頁', '關閉右側檔案分頁', '關閉其他檔案分頁'])
    await capture('tab-menu')
    await key('End')
    assert.equal(await selected(), '關閉右側檔案分頁')
    await escapeTo(tab(next))
    await currentFile(last)
    await context(tab(next))
    await choose('關閉右側檔案分頁')
    await currentFile(next)
    assert(await ui((a, b) => !!document.querySelector(a) && !document.querySelector(b), tab(first), tab(last)))
    await context(tab(next), true)
    await choose('重新開啟最近關閉的分頁')
    await currentFile(last)
    await ready('preserved draft and tabs', (field, text) =>
      document.querySelector(field)?.value === text && document.querySelectorAll('.neo-reference-open').length === 2 &&
      document.querySelectorAll('[data-tool-kind=file] [role=tab]').length === 3, composer, draft)
    await frame()
    assert.equal(peer.calls.length, 1)
    assert.deepEqual(issues, [])
    return { mode, phase, sessionId, captures, nativeInput, verifiedCopies, skipped,
      revealRequests: revealed.length, openRequests: opened.length, preservedDraft: true,
      attachments: 2, fileTabs: 3, modelRequests: peer.calls.length, passiveRequests: 0 }
  } finally {
    await ui(() => window.__ihMenuProbe?.restore()).catch(() => {})
    open?.restore()
    reveal?.restore()
    copy?.restore()
  }
}

async function run() {
  assert(['dev', 'portable'].includes(mode) && phase === 'verified')
  assert.equal(path.resolve(dir), process.cwd())
  assert.equal(cfg, path.join(dir, 'settings'))
  assert.equal(process.env.IH_NEO_HOME, path.join(dir, 'state'))
  assert.equal(process.env.IH_NEO_DESKTOP_HOME, path.join(dir, 'profile'))
  assert.equal(process.argv[process.argv.indexOf('--session') + 1], sessionId)
  assert.equal(path.relative(await fs.realpath(dir), await fs.realpath(workspace)), 'books')
  assert.equal(path.relative(await fs.realpath(workspace), await fs.realpath(process.argv[process.argv.indexOf('--workspace') + 1])), '')
  for (const [file, text] of Object.entries(files)) await fs.writeFile(path.join(workspace, file), text, { flag: 'wx' })
  const { startLocalModels } = await import(pathToFileURL(path.join(repo, 'audit/local-model-server.mjs')))
  peer = await startLocalModels({
    onError: e => issues.push(e.message),
    handleTool({ body }) {
      assert.equal(body.messages.at(-1).content, message)
      return { text: answer }
    },
  })
  const llm = { defaultModel: { provider: 'control', model: 'book' }, providers: {
    control: { protocol: 'openai-completions', baseURL: peer.baseUrl, apiKeyEnv: 'QA_MENUS', models: [{ id: 'book' }] },
  } }
  await fs.mkdir(cfg, { recursive: true })
  await fs.writeFile(path.join(cfg, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
  await fs.writeFile(path.join(cfg, 'credentials.json'), JSON.stringify({ refs: { QA_MENUS: 'local-fixture' } }), { flag: 'wx' })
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
    if (!win.isDestroyed()) await fs.writeFile(path.join(dir, 'failed.png'), (await win.webContents.capturePage()).toPNG())
    throw error
  }
}

run().catch(error => fs.writeFile(path.join(dir, 'error.txt'), String(error.stack) + '\n' +
  JSON.stringify({ issues, modelRequests: peer?.calls.length }))).finally(async () => {
  await peer?.close()
  app.quit()
})
