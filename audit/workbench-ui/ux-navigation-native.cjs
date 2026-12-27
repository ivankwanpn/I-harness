// End-to-end navigation against an isolated launch, with a single fixed reply.
// All interaction and captures are scoped to the test BrowserWindow.
const { app } = require('electron')
const { pathToFileURL } = require('node:url')
const { setTimeout: delay } = require('node:timers/promises')
const fs = require('node:fs/promises')
const path = require('node:path')
const assert = require('node:assert/strict')
const dir = process.env.IH_NEO_QA_FOLDER
const repo = process.env.IH_NEO_QA_SOURCE
const mode = process.env.IH_NEO_QA_MODE
const cfg = process.env.IH_CONFIG_DIR
const phase = process.env.IH_NEO_QA_PHASE
const main = '.neo-work-area .session-composer textarea.composer-input'
const message = '月結清單中，月底日期和歸檔期限如何區分？'
const reply = '## 四月結帳\n\n第一步先核對 **月結日期**，第二步才產生月結報表。\n\n- 截止日期依工作區說明。\n- 歸檔期限另看交付要求。'
const draft = '請幫我對照工作區說明，草稿不要送出。'
const packets = []
let server
const issues = []

async function exercise(win) {
  const ui = (fn, ...args) => win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const frame = () => ui(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))
  const wait = async (label, fn, ...args) => {
    const until = Date.now() + 13000
    do {
      if (issues.length) throw Error(issues[0])
      const result = await ui(fn, ...args)
      if (result) return result
      await delay(65)
    } while (Date.now() < until)
    throw Error('Did not observe ' + label)
  }
  const click = async (selector) => {
    await wait('enabled ' + selector, s => {
      const item = [...document.querySelectorAll(s)].find(e => !e.disabled && e.getClientRects().length)
      if (!item) return false
      item.click()
      return true
    }, selector)
    await frame()
  }
  const change = async (selector, value) => {
    await ui((s, text) => {
      const node = document.querySelector(s)
      if (!node || node.disabled) throw Error('No input for ' + s)
      node.focus()
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, text)
      node.dispatchEvent(new Event('input', { bubbles: true }))
    }, selector, value)
    await frame()
  }
  async function key(code, ctrlKey = false, shiftKey = false) {
    const used = await ui((code, ctrlKey, shiftKey) => {
      const key = /^Key/.test(code) ? code.slice(3).toLowerCase() : code
      return !document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
        key, code, ctrlKey, shiftKey, bubbles: true, cancelable: true,
      }))
    }, code, ctrlKey, shiftKey)
    assert(used, 'Key was not handled: ' + code)
    await frame()
  }
  const captures = []
  const capture = async (name, selector) => {
    await frame()
    const dimensions = await ui(s => {
      const panel = document.querySelector(s)
      const rect = panel.getBoundingClientRect()
      const inside = rect.x >= -1 && rect.y >= -1 && rect.bottom <= innerHeight + 1 && rect.right <= innerWidth + 1
      return { width: innerWidth, height: innerHeight, inside, theme: document.documentElement.dataset.theme,
        language: document.documentElement.lang, overflow: document.documentElement.scrollWidth - innerWidth,
        clipped: panel.scrollWidth - panel.clientWidth, itemWidth: Math.round(rect.width) }
    }, selector)
    await fs.writeFile(path.join(dir, name + '.png'), (await win.webContents.capturePage()).toPNG())
    assert(dimensions.inside && dimensions.itemWidth > 0 && dimensions.overflow <= 1 && dimensions.clipped <= 1,
      name + ' ' + JSON.stringify(dimensions))
    captures.push({ name, ...dimensions })
  }
  const find = '.neo-search-controls input'
  const quick = '.neo-quick-search input'
  const openQuick = async (code = 'KeyK') => {
    await key(code, true)
    await wait('focused quick search', s => document.querySelector(s) === document.activeElement, quick)
  }
  const contents = () => ui(s => document.querySelector(s)?.value, main)
  const hasReply = () => wait('settled answer', () => document.querySelector('.timeline')?.innerText.includes('歸檔期限另看') &&
    !!document.querySelector('.session-composer [data-action=composer-primary][type=submit]'))
  win.setContentSize(1210, 795)
  await wait('editable conversation', s => !!document.querySelector(s + ':not(:disabled)'), main)
  if (phase === 'verified') {
    await change(main, message)
    await click('.session-composer [data-action=composer-primary][type=submit]')
  }
  await hasReply()
  if (phase === 'reopened') {
    assert.equal(await contents(), draft)
    await click('.neo-model')
    await wait('favorite after restart', () => !!document.querySelector('.neo-model-star[aria-pressed=true]'))
    assert.equal(await ui(() => document.querySelector('.neo-model').innerText.trim()), 'book')
    assert.equal(packets.length, 0)
    return { mode, phase, draft: true, favorite: true, passiveRequests: packets.length }
  }
  assert.equal(packets.length, 1)
  await change(main, draft)
  await openQuick()
  await capture('quick', '.neo-quick')
  await key('ArrowDown')
  await key('Escape')
  assert.equal(await contents(), draft)
  assert(await ui(s => document.activeElement === document.querySelector(s), main))
  await openQuick()
  await change(quick, '>preferences')
  await wait('settings action', () => document.querySelector('.neo-quick-item')?.textContent.includes('Ctrl+,'))
  await key('Enter')
  await wait('settings page', () => !!document.querySelector('.neo-navigation-page'))
  await click('.desktop-titlebar button[aria-label="返回會話"]')
  assert.equal(await contents(), draft)
  await ui(s => document.querySelector(s).focus(), main)
  await key('KeyF', true)
  await wait('scoped find', () => document.querySelector('.neo-search-controls select')?.value === 'session')
  await change(find, '月結')
  // The heading 四月結帳 also contains 月結, in addition to two body matches and the prompt.
  await wait('four independent matches', () => document.querySelectorAll('.neo-search-hit').length === 4)
  await capture('search', '.neo-transcript-search')
  await ui(() => document.querySelectorAll('.neo-search-hit')[1].click())
  const hit = (i) => wait('match ' + i, index => {
    const range = CSS.highlights?.get('neo-conversation-match')?.values().next().value
    if (!range || range.toString() !== '月結') return false
    if (document.querySelector('.neo-conversation-find [role=status]')?.textContent !== index + ' / 4') return false
    return [range.getBoundingClientRect().x, range.getBoundingClientRect().y]
  }, i)
  const first = await hit(2)
  await capture('found', '.neo-search-history')
  await key('F3')
  const next = await hit(3)
  assert.notDeepEqual(first, next)
  await key('F3', false, true)
  await hit(2)
  await key('Escape')
  await wait('search position', () => document.activeElement.matches('.neo-search-hit[aria-current=true]'))
  assert.equal(await ui(s => document.querySelector(s).value, find), '月結')
  await click('.desktop-titlebar button[aria-label="返回會話"]')
  await wait('return to history', () => !!document.querySelector('.neo-search-history'))
  await ui(() => [...document.querySelectorAll('.neo-search-history header button')]
    .find(b => b.innerText.includes('回到最新內容')).click())
  await hasReply()
  assert.equal(await contents(), draft)
  async function markText(selector, text) {
    await wait('selectable ' + text, (selector, text) => {
      const root = document.querySelector(selector)
      if (!root) return false
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        const i = node.data.indexOf(text)
        if (i < 0) continue
        const selection = window.getSelection()
        selection.setBaseAndExtent(node, i + text.length, node, i)
        node.parentElement.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
        return true
      }
      return false
    }, selector, text)
    await wait('quote action', () => !!document.querySelector('.neo-quote-actions button:not(:disabled)'))
  }
  await markText('.timeline-user', '月底日期')
  await click('.neo-quote-actions button:last-child')
  await wait('fork the full prompt', text => document.querySelector('.neo-branch-prompt')?.textContent === text, message)
  await capture('fork', '.neo-branch-dialog')
  await key('Escape')
  await wait('branch dialog closed', () => !document.querySelector('.neo-branch-dialog'))
  await markText('.timeline-assistant', '月結日期')
  await capture('quote', '.neo-quote-actions')
  await click('.neo-quote-actions button:first-child')
  await wait('selected reply in composer', () => document.querySelector('.neo-reference-open')?.title.includes('回覆節錄'))
  await click('.neo-reference-remove')
  await markText('.timeline-assistant', '月結日期')
  await click('.neo-quote-actions button:last-child')
  const child = '.neo-linked-chat textarea.composer-input'
  const sideDraft = '只保留在側邊的草稿'
  await wait('side quote', () => document.querySelectorAll('.neo-linked-chat .neo-reference-open').length === 2)
  await change(child, sideDraft)
  await capture('side', '.neo-linked-chat')
  await click('.neo-create-thread')
  await wait('second chat', () => {
    const id = document.querySelector('.neo-nav-sessions [aria-current=page]')?.dataset.sessionId
    return id && id !== 'navigation' && !document.querySelector('.neo-linked-chat') &&
      !!document.querySelector('.neo-empty-chat textarea.composer-input:not(:disabled)')
  })
  await click('.neo-nav-sessions button[data-session-id=navigation]')
  await wait('original conversation selected', () =>
    document.querySelector('.neo-nav-sessions [aria-current=page]')?.dataset.sessionId === 'navigation')
  await hasReply()
  await wait('restored unsent side chat', (s, text) => document.querySelector(s)?.value === text &&
    document.querySelectorAll('.neo-linked-chat .neo-reference-open').length === 2, child, sideDraft)
  assert.equal(await contents(), draft)
  await click('.neo-tool-sidebar [aria-label="收合右側欄"]')
  await ui(s => document.querySelector(s).focus(), main)
  await key('KeyM', true)
  await wait('model choices', () => document.querySelectorAll('.neo-model-star').length >= 2)
  await click('.neo-model-star')
  await wait('starred user choice', () => !!document.querySelector('.neo-model-star[aria-pressed=true]'))
  await capture('models', '#neo-model-menu')
  await key('Escape')
  assert.equal(await ui(() => document.querySelector('.neo-model').innerText.trim()), 'book')
  await click('.navigation-theme')
  win.setContentSize(790, 700)
  await frame()
  await ui(s => document.querySelector(s).focus(), main)
  await openQuick('KeyP')
  await change(quick, 'README')
  await wait('exact README result', () => document.querySelector('.neo-quick-item[aria-selected=true]')?.innerText.includes('README.md'))
  await capture('quick-file', '.neo-quick')
  await key('Enter')
  await wait('file preview', () => document.querySelector('.neo-file-preview pre code')?.textContent.includes('April closes'))
  win.setContentSize(1240, 804)
  await frame()
  await ui(() => {
    const code = document.querySelector('.neo-file-preview pre code')
    const node = code.firstChild
    const from = node.data.indexOf('April'), to = node.data.indexOf('\n', from)
    const range = document.createRange()
    range.setStart(node, from)
    range.setEnd(node, to)
    const selected = window.getSelection()
    selected.removeAllRanges()
    selected.addRange(range)
    code.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  })
  await wait('quote command', () => !!document.querySelector('.neo-selection-add:not(:disabled)'))
  await capture('select', '.neo-selection-add')
  await click('.neo-selection-add')
  await wait('file line attachment', () => document.querySelector('.neo-reference-open')?.title?.includes('README.md:2'))
  assert.equal(await contents(), draft)
  await capture('attachment', '.neo-reference-strip')
  await click('.neo-reference-remove')
  await ui(s => document.querySelector(s).focus(), main)
  await openQuick()
  await click('.neo-quick-keys')
  await capture('keys', '.neo-quick')
  await key('Escape')
  for (const [lang, label] of [['en', 'Quick open'], ['zh-Hans', '快速打开'], ['zh-Hant', '快速開啟']]) {
    await ui(language => {
      localStorage.setItem('neo-ui-language-v1', language)
      window.dispatchEvent(new StorageEvent('storage', { key: 'neo-ui-language-v1' }))
    }, lang)
    await wait('translated command button', name => document.querySelector('button.neo-quick-trigger')?.ariaLabel === name, label)
    win.setContentSize(690, 605)
    await click('.neo-quick-trigger')
    await capture('quick-' + lang, '.neo-quick')
    await key('Escape')
  }
  assert.equal(await contents(), draft)
  assert.equal(packets.length, 1, 'Reading results must not cause additional model requests')
  return { mode, phase, captures, matchCount: 4, anchoredNavigation: true, composerRestored: true,
    reference: 'README.md:2', sideDraftRestored: true, sourceDraftKept: true, quoteWithoutSend: true,
    modelRequests: packets.length, passiveRequests: packets.length - 1 }
}

async function run() {
  assert(['dev','portable'].includes(mode) && ['verified','reopened'].includes(phase))
  assert.equal(path.resolve(dir), process.cwd())
  assert.equal(cfg, path.join(dir, 'settings'))
  assert.equal(process.env.IH_NEO_HOME, path.join(dir, 'state'))
  assert.equal(process.env.IH_NEO_DESKTOP_HOME, path.join(dir, 'profile'))
  const { startLocalModels } = await import(pathToFileURL(path.join(repo, 'audit/local-model-server.mjs')))
  server = await startLocalModels({
    onError: (e) => issues.push(e.message),
    handleTool({ body }) {
      const last = body.messages.at(-1)
      assert.equal(last.content, message)
      packets.push(last.content)
      return { text: reply }
    },
  })
  await fs.mkdir(cfg, { recursive: true })
  const llm = { defaultModel: { provider: 'control', model: 'book' }, providers: {
    control: { protocol: 'openai-completions', baseURL: server.baseUrl, apiKeyEnv: 'QA_NAV',
      models: [{ id: 'book' }, { id: 'notebook' }, { id: 'editor' }] },
  } }
  await fs.writeFile(path.join(cfg, 'settings.json'), JSON.stringify({ llm }))
  if (phase === 'verified')
    await fs.writeFile(path.join(cfg, 'credentials.json'), JSON.stringify({ refs: { QA_NAV: 'local-fixture' } }), { flag: 'wx' })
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
    await fs.writeFile(path.join(dir, phase + '.json'), JSON.stringify(proof, null, 2), { flag: 'wx' })
  } catch (error) {
    await fs.writeFile(path.join(dir, 'failed.png'), (await win.webContents.capturePage()).toPNG())
    throw error
  }
}
run().catch(async error => {
  await fs.writeFile(path.join(dir, 'error.txt'), String(error.stack) + '\n' + JSON.stringify({ requests: packets.length, issues }))
}).finally(async () => {
  await server?.close()
  app.quit()
})
