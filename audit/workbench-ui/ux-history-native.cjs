// Check deep results in the actual workbench. The launcher writes a private
// journal, then checks its original digest after this process exits.
const { app } = require('electron')
const { setTimeout: delay } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')
const fs = require('node:fs/promises')
const path = require('node:path')
const assert = require('node:assert/strict')
const {
  IH_NEO_QA_SOURCE: repo, IH_NEO_QA_MODE: mode, IH_CONFIG_DIR: cfg, IH_NEO_QA_FOLDER: folder,
} = process.env
const total = 410, needle = '佐證記錄', sample = '回來再查。這則草稿不要送出。'
const proof = { mode, turns: total, events: 3 * total, receipts: [], pages: [], steps: [], elapsedMs: {}, errors: [] }
let win, peer

async function exercise(web) {
  const ui = (fn, ...args) => web.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const frames = () => ui(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => ok(true)))))
  async function wait(name, fn, ...args) {
    const until = Date.now() + 20000
    do {
      const found = await ui(fn, ...args)
      if (found) return found
      await delay(45)
    } while (Date.now() < until)
    const detail = await ui(() => ({
      active: document.activeElement?.className, count: document.querySelectorAll('.neo-search-hit').length,
      messages: document.querySelector('.neo-search-message')?.textContent,
      alert: document.querySelector('[role=alert]')?.textContent?.slice(-96),
      revision: document.querySelector('.neo-search-history header strong')?.textContent,
      position: document.querySelector('.neo-conversation-find [role=status]')?.textContent,
      footer: document.querySelector('.neo-search-footer')?.textContent,
    }))
    throw Error('Timed out waiting for ' + name + ' ' + JSON.stringify(detail))
  }
  const field = '.neo-work-area .session-composer textarea.composer-input'
  const search = '.neo-search-controls input'
  const change = async (s, text) => {
    await ui((selector, value) => {
      const node = document.querySelector(selector)
      node.focus()
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
      node.dispatchEvent(new Event('input', { bubbles: true }))
    }, s, text)
    await frames()
  }
  const key = async (keyCode, modifiers = []) => {
    web.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    web.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    await frames()
  }
  const screenshot = async name => {
    await frames()
    const shot = await web.capturePage()
    assert(!shot.isEmpty())
    await fs.writeFile(path.join(folder, name + '.png'), shot.toPNG(), { flag: 'wx' })
  }
  const latest = () => wait('latest answer', () =>
    !!document.querySelector('.timeline [data-row-id="message:1230"]')?.innerText.includes('期末備註 0410'))
  const loaded = count => wait('loaded ' + count, expected => {
    const list = document.querySelector('.neo-search-results')
    if (!list || list.ariaBusy === 'true') return
    const hits = [...list.querySelectorAll('.neo-search-hit')]
    if (hits.length !== expected) return
    const data = hits.map(el => ({
      revision: Number(el.querySelector('.neo-hit-location > span:last-child').textContent.split(' ').at(-1)),
      heading: el.querySelector('.neo-hit-heading')?.textContent,
    }))
    if (data.some(d => d.heading !== '期末備註 ' + String(d.revision / 3).padStart(4, '0'))) return
    return data.map(d => d.revision)
  }, count)
  async function choose(index) {
    await ui(n => {
      const item = document.querySelectorAll('.neo-search-hit')[n]
      item.scrollIntoView({ block: 'center' })
      item.click()
    }, index)
  }
  async function locate(index, count, more = false) {
    const revision = (total - index) * 3
    const status = (index + 1) + ' / ' + count + (more ? '+' : '')
    proof.steps.push(await wait('occurrence ' + status, (expected, revision, text) => {
      const range = CSS.highlights?.get('neo-conversation-match')?.values().next().value
      const status = document.querySelector('.neo-conversation-find [role=status]')?.textContent
      if (!range || range.toString() !== text || status !== expected) return
      const item = document.querySelector('.neo-search-history [data-row-id="message:' + revision + '"]')
      if (!item?.textContent.includes('期末備註 ' + String(revision / 3).padStart(4, '0'))) return
      const a = range.getBoundingClientRect(), b = item.closest('.timeline').getBoundingClientRect()
      if (a.top < b.top - 1 || a.bottom > b.bottom + 1 || !a.height) return
      return { revision, status, visible: true }
    }, status, revision, needle))
  }
  async function back(index, loadedCount, shortcut) {
    if (shortcut) await key('F', ['control'])
    else await key('Escape')
    const row = await wait('restored list', () => {
      const current = document.querySelector('.neo-search-hit[aria-current=true]')
      if (!current || current !== document.activeElement) return
      const box = current.getBoundingClientRect(), area = current.closest('.neo-search-results').getBoundingClientRect()
      const filter = document.querySelector('.neo-search-controls').getBoundingClientRect()
      const footer = document.querySelector('.neo-search-footer').getBoundingClientRect()
      if (box.top < area.top - 2 || box.bottom > area.bottom + 2) return
      return {
        index: Number(current.querySelector('.neo-hit-number').textContent),
        loaded: document.querySelectorAll('.neo-search-hit').length,
        filterVisible: filter.top >= 0 && filter.bottom <= area.top + 1,
        countVisible: footer.bottom <= innerHeight && footer.top >= area.bottom - 1,
        outerScroll: document.querySelector('.neo-navigation-page').scrollTop,
        overflow: document.documentElement.scrollWidth - innerWidth,
      }
    })
    assert.equal(row.index, index)
    assert.equal(row.loaded, loadedCount)
    assert(row.filterVisible && row.countVisible && !row.outerScroll && row.overflow <= 1, JSON.stringify(row))
    proof.receipts.push(row)
  }

  win.setContentSize(980, 760)
  win.focus()
  web.focus()
  await latest()
  proof.build = await ui(async () => (await window.neo.request('bootstrap')).build)
  await ui(() => {
    window.qaChanges = 0
    window.neo.onEvent(e => { if (e.type === 'committed') window.qaChanges++ })
  })
  proof.titles = await wait('same-title identifiers', () => {
    const items = [...document.querySelectorAll('.neo-nav-sessions .neo-session-hint')]
    return items.length === 2 && items.map(el => el.textContent).sort()
  })
  assert.equal(new Set(proof.titles).size, 2)
  await change(field, sample)
  await key('F', ['control'])
  await wait('session find', s => document.querySelector('.neo-search-controls select')?.value === 'session' &&
    !!document.querySelector(s), search)
  const pre = Date.now()
  await change(search, needle)
  const revisions = await loaded(100)
  proof.elapsedMs.first100 = Date.now() - pre
  assert.equal(revisions[99], 933)
  proof.pages.push(100)

  // Start with one page only. The next result is in a different history
  // window and was never sent to the renderer before the F3 action.
  await choose(99)
  await locate(99, 100, true)
  const to = Date.now()
  await key('F3')
  await locate(100, 200, true)
  proof.elapsedMs.crossPage = Date.now() - to
  await key('F3', ['shift'])
  await locate(99, 200, true)
  await key('F3')
  await locate(100, 200, true)
  await back(101, 200, true)
  proof.pages.push(200)
  await key('F', ['control'])
  assert(await ui(s => {
    const field = document.querySelector(s)
    return field === document.activeElement && field.selectionStart === 0 && field.selectionEnd === field.value.length
  }, search))
  await key('Down')
  await key('End')
  await wait('keyboard End', () => document.activeElement.querySelector('.neo-hit-number')?.textContent === '200')
  for (const count of [300, 400, 410]) {
    await ui(() => document.querySelector('.neo-search-footer button:enabled').click())
    const records = await loaded(count)
    assert.deepEqual(records, Array.from({ length: count }, (_, i) => 3 * (total - i)))
    proof.pages.push(count)
  }
  proof.scopedOnly = await ui(() => document.querySelector('.neo-search-footer button') === null &&
    !document.querySelector('.neo-search-results').innerText.includes('隔壁對話的記錄'))
  assert(proof.scopedOnly)
  await choose(318)
  await locate(318, total)
  win.setContentSize(660, 470)
  await frames()
  await back(319, total)
  await screenshot('history-narrow')
  win.setContentSize(980, 760)
  await frames()
  await screenshot('history-results')
  await choose(409)
  await locate(409, total)
  await screenshot('history-first')
  await ui(() => [...document.querySelectorAll('.neo-search-history header button')]
    .find(b => b.innerText.includes('回到最新內容')).click())
  await latest()
  proof.draftBeforeReload = await ui((s, text) => document.querySelector(s).value === text, field, sample)
  assert(proof.draftBeforeReload)
  proof.changes = await ui(() => window.qaChanges)
  assert.equal(proof.changes, 0)
  await new Promise(resolve => { web.once('did-finish-load', resolve); web.reload() })
  await latest()
  await wait('same draft after reload', (s, text) => document.querySelector(s)?.value === text, field, sample)
  proof.draftAfterReload = true
  proof.requests = peer.calls.length
  assert.equal(proof.requests, 0)
  proof.queryInStorage = await ui(text => JSON.stringify(localStorage).includes(text), needle)
  assert.equal(proof.queryInStorage, false)
  assert.deepEqual(proof.errors, [])
  await screenshot('history-reloaded')
  proof.ok = true
}

async function run() {
  assert.equal(folder, process.cwd())
  assert.equal(path.join(folder, 'settings'), cfg)
  assert.equal(path.join(folder, 'profile'), process.env.IH_NEO_DESKTOP_HOME)
  assert.equal(path.join(folder, 'state'), process.env.IH_NEO_HOME)
  const { startLocalModels } = await import(pathToFileURL(path.join(repo, 'audit/local-model-server.mjs')))
  peer = await startLocalModels({ handleTool() { throw Error('Unexpected request') } })
  assert.equal(new URL(peer.baseUrl).hostname, '127.0.0.1')
  await fs.mkdir(cfg)
  const llm = { defaultModel: { provider: 'control', model: 'book' }, providers: { control: {
    protocol: 'openai-completions', baseURL: peer.baseUrl, apiKeyEnv: 'ONLY_THIS_FIXTURE', models: [{ id: 'book' }],
  } } }
  await fs.writeFile(path.join(cfg, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
  await fs.writeFile(path.join(cfg, 'credentials.json'), JSON.stringify({ refs: { ONLY_THIS_FIXTURE: 'synthetic' } }), { flag: 'wx' })
  const ready = new Promise(resolve => app.once('browser-window-created', (_, current) => {
    current.webContents.on('console-message', (_, { level, message }) => {
      if (level === 'error') proof.errors.push(message.slice(0, 90))
    })
    current.webContents.once('did-finish-load', () => setImmediate(() => resolve(current)))
  }))
  require(mode === 'portable' ? './src/main.cjs' : path.join(repo, 'apps/desktop/src/main.cjs'))
  win = await ready
  await exercise(win.webContents)
  await fs.writeFile(path.join(folder, 'verified.json'), JSON.stringify(proof, null, 2), { flag: 'wx' })
}
run().catch(async error => {
  await fs.writeFile(path.join(folder, 'error.txt'), String(error.stack) + '\n' + JSON.stringify(proof))
  if (win && !win.isDestroyed()) await fs.writeFile(path.join(folder, 'failed.png'), (await win.webContents.capturePage()).toPNG())
}).finally(async () => {
  await peer?.close()
  app.quit()
})
