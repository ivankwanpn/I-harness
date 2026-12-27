// Production renderer and worker in the runner's disposable profile. The
// viewport and native focus are observed separately. Default runs stay
// inactive. No system keyboard, pointer or clipboard input is used.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { setTimeout: delay } = require('node:timers/promises')

const dir = process.env.IH_NEO_QA_FOLDER
const source = process.env.IH_NEO_QA_SOURCE
const mode = process.env.IH_NEO_QA_MODE
const windowCase = process.env.IH_NEO_QA_READING_WINDOW || 'inactive'
assert(['inactive', 'active', 'cover', 'restore', 'single-frame'].includes(windowCase))
const foreground = windowCase !== 'inactive'
const config = process.env.IH_CONFIG_DIR
const sessionId = 'ux-reading'
const selected = '.neo-sidebar button[data-session-id][aria-current="page"]'
const original = '.neo-sidebar button[data-session-id="ux-reading"]'
const attention = original + ' .neo-session-attention[data-state="turn/end"]'
const unread = '.neo-chat-activity button[data-kind="2"]'
const latest = '.neo-timeline-area .timeline-latest'
const editor = '.session-composer textarea.composer-input'
const send = '.session-composer [data-action="composer-primary"]'
const packets = []
const issues = []
const hold = Promise.withResolvers()
let server

const notes = [
  '收據日期與交收日期相同，款項已記入當日流水帳。',
  '發票列明兩批貨品，請按各批數量核對入庫紀錄。',
  '本日的退款已在原始交易旁標記，保留兩筆資料以便覆核。',
  '匯款附言包含訂單編號，可直接與客戶對帳單比對。',
  '月結單列出的運費另行入帳，請勿把它計入商品單價。',
  '供應商已確認折讓金額，月底彙總時請核對折讓單。',
]
const count = 24
const prompt = n => '請逐項列出第 ' + n + ' 份月結單的核對紀錄。'
const paragraph = (n, p) => '月結單 ' + n + ' · 第 ' + p + ' 筆　' + notes[(n + p) % notes.length]
const reply = n => Array.from({ length: count }, (_, i) => paragraph(n, i + 1)).join('\n\n')

async function wait(label, check) {
  const end = Date.now() + 16000
  do {
    if (issues.length) throw Error(issues.join(' | '))
    const found = await check()
    if (found) return found
    await delay(55)
  } while (Date.now() < end)
  throw Error('Missing ' + label)
}

async function exercise(win) {
  const web = win.webContents
  const ui = (fn, ...args) => web.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const frame = () => ui(() => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('No compositor frame for the capture')), 4000)
    requestAnimationFrame(() => requestAnimationFrame(() => {
      clearTimeout(timeout)
      resolve(true)
    }))
  }))
  const click = selector => wait(selector, () => ui(s => {
    const el = document.querySelector(s)
    if (!el || el.disabled || !el.getClientRects().length) return false
    el.click()
    return true
  }, selector))
  const captures = []
  async function capture(name) {
    await frame()
    // After reloading an inactive window Chromium can replace its compositor
    // surface after the DOM is ready. Wait for the newly presented frame.
    const captureFrame = () => web.capturePage(undefined, { stayHidden: true, stayAwake: true })
    const page = await captureFrame().catch(async error => {
      if (!String(error).includes('UnknownVizError')) throw error
      web.invalidate()
      await frame()
      return captureFrame()
    })
    assert(!page.isEmpty())
    const file = name + '.png'
    await fs.writeFile(path.join(dir, file), page.toPNG())
    captures.push(file)
  }
  const current = () => ui(s => document.querySelector(s)?.dataset.sessionId, selected)
  const ready = () => wait('enabled composer', () => ui((s, p) => {
    const field = document.querySelector(s)
    return field && !field.disabled && !field.value && document.querySelector(p)?.ariaLabel === '送出訊息'
  }, editor, send))
  const events = () => ui(() => window.readingQA.rows)
  const receipts = (type, n) => wait(type + ' ' + n, async () => {
    const rows = (await events()).filter(row => row.type === type)
    return rows[n - 1]
  })
  const submit = async n => {
    await ready()
    await ui((s, value) => {
      const field = document.querySelector(s)
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, value)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }, editor, prompt(n))
    await click(send + '[aria-label="送出訊息"]')
    const admitted = await receipts('input/admitted', n)
    assert.equal(admitted.text, prompt(n))
    assert.equal((await receipts('turn/start', n)).inputId, admitted.inputId)
    await wait('model request ' + n, () => packets.length === n)
  }

  // A virtualized row can be mounted entirely outside the scrollport. Check
  // the particular rendered paragraph or user prompt, including its offset.
  const measure = (revision, text, user = false) => ui((rev, expected, user) => {
    const area = document.querySelector('.neo-timeline-area .timeline')
    const row = area?.querySelector('[data-row-id="message:' + rev + '"]')
    const item = row && [...row.querySelectorAll(user ? '.timeline-user' : '.timeline-assistant p')]
      .find(el => el.textContent === expected)
    if (window.readingReload) {
      window.readingReload.expectedRevision = rev
      window.readingReload.observations = (window.readingReload.observations ?? 0) + 1
      window.readingReload.hasRow = !!row
      window.readingReload.hasText = !!item
      window.readingReload.top = area?.scrollTop
      window.readingReload.last = area?.querySelector('.timeline-inner')?.lastElementChild?.dataset.rowId
    }
    if (!item) return null
    const port = area.getBoundingClientRect()
    const rect = item.getBoundingClientRect()
    const y = rect.top - port.top
    const bottom = area.scrollHeight - area.clientHeight - area.scrollTop
    if (window.readingReload) {
      window.readingReload.lastPosition = { bottom, y, height: rect.height, width: rect.width,
        viewportBottom: port.bottom, textBottom: rect.bottom, screen: innerHeight }
    }
    return {
      revision: rev, offset: Math.round(y), rowTop: Math.round(row.getBoundingClientRect().top - port.top),
      visible: rect.height > 0 && rect.width > 0 && y >= -1 && rect.bottom <= port.bottom + 1 &&
        rect.top >= 0 && rect.bottom <= innerHeight,
      distanceToEnd: Math.round(bottom), viewport: area.clientHeight, total: area.scrollHeight,
    }
  }, revision, text, user)
  const atEnd = (n, revision) => wait('visible last line ' + n, async () => {
    const where = await measure(revision, paragraph(n, count))
    return where?.visible && Math.abs(where.distanceToEnd) <= 2 && where
  })
  const completed = async n => {
    const end = await receipts('turn/end', n)
    assert.equal(end.inputId, (await receipts('input/admitted', n)).inputId)
    assert.equal(end.answer, reply(n))
    return end.revision
  }

  win.setContentSize(1160, 800)
  await ready()
  await ui(id => {
    const qa = window.readingQA = { rows: [], everFocused: document.hasFocus() }
    window.addEventListener('focus', () => { if (document.hasFocus()) qa.everFocused = true })
    window.neo.onEvent(event => {
      if (event.type !== 'committed' || event.sessionId !== id || !event.record?.fact) return
      const { type, inputId, text, answer } = event.record.fact
      qa.rows.push({ type, inputId, text, answer, revision: event.record.revision })
    })
  }, sessionId)

  const ends = {}
  for (let n = 1; n <= 5; n++) {
    await submit(n)
    ends[n] = await completed(n)
    await atEnd(n, ends[n])
  }
  const initial = await atEnd(5, ends[5])
  assert(initial.total > 4 * initial.viewport, 'Fixture must span multiple screens')

  // Hold the sixth reply while the user scrolls to a paragraph in the fourth.
  // The wheel event pauses follow mode. The local scroll models its movement.
  await submit(6)
  const marker = paragraph(4, 10)
  await wait('mounted earlier answer', () => measure(ends[4], marker))
  const moved = await ui((rev, expected) => {
    const area = document.querySelector('.neo-timeline-area .timeline')
    const row = area.querySelector('[data-row-id="message:' + rev + '"]')
    const line = [...row.querySelectorAll('.timeline-assistant p')].find(el => el.textContent === expected)
    const deltaY = line.getBoundingClientRect().top - area.getBoundingClientRect().top - 72
    area.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true }))
    area.scrollTop += deltaY
    return deltaY
  }, ends[4], marker)
  assert(moved < -initial.viewport)
  await wait('return-to-latest control', () => ui(s => !!document.querySelector(s), latest))
  await frame()
  const before = await measure(ends[4], marker)
  assert(before?.visible && before.rowTop < 0 && before.distanceToEnd > before.viewport, JSON.stringify(before))
  await capture('reading-before')

  await click('.neo-create-thread')
  const second = await wait('new empty chat', async () => {
    const id = await current()
    return id && id !== sessionId && await ui(() => !!document.querySelector('.neo-empty-chat textarea:enabled')) && id
  })
  await wait('original is running in background', () => ui(s => !!document.querySelector(s + ' .neo-session-running'), original))
  assert.equal((await events()).filter(e => e.type === 'turn/end').length, 5)
  hold.resolve()
  ends[6] = await completed(6)
  await wait('unread background completion', () => ui((s, badge, jump) =>
    !!document.querySelector(badge) && !document.querySelector(s + ' .neo-session-running') &&
    document.querySelector(jump + ' b')?.textContent === '1', original, attention, unread))
  assert.equal(await current(), second)
  await capture('reading-background')

  // Opening the chat restores the actual bookmark. Merely selecting it must
  // not acknowledge the newer reply below the viewport.
  await click(original)
  await wait('original chat selected', async () => await current() === sessionId)
  await wait('saved visible paragraph', async () => {
    const row = await measure(ends[4], marker)
    return row?.visible && Math.abs(row.offset - before.offset) <= 3
  })
  await capture('reading-restored')
  const restored = await measure(ends[4], marker)
  assert(restored?.visible && Math.abs(restored.offset - before.offset) <= 3, JSON.stringify({ before, restored }))
  assert(!(await measure(ends[6], paragraph(6, 1)))?.visible)
  assert(await ui(s => !!document.querySelector(s), attention))

  // Opt in only for an isolated, foreground desktop acceptance run. First
  // prove that focus alone cannot acknowledge an off-screen answer.
  if (foreground) {
    win.focus()
    win.webContents.focus()
    await wait('foreground visibility', () => ui(() =>
      document.visibilityState === 'visible' && document.hasFocus()))
    await delay(120)
    assert(await ui(s => !!document.querySelector(s), attention), 'Focus cleared an off-screen answer')
  }

  // The active conversation is the only one with unread work. Its shortcut
  // must reveal the exact reply, even though the selection does not change.
  await click(unread)
  const revealed = await wait('visible sixth reply', async () => {
    const row = await measure(ends[6], paragraph(6, 1))
    return row?.visible && row
  })
  await capture('reading-unread')
  const visibility = await ui(s => ({
    visible: document.visibilityState === 'visible', focused: document.hasFocus(),
    everFocused: window.readingQA.everFocused, badge: !!document.querySelector(s),
  }), attention)
  if (visibility.visible && visibility.focused) {
    await wait('acknowledged visible reply', () => ui(s => !document.querySelector(s), attention))
    visibility.acknowledged = true
  } else {
    if (!visibility.everFocused) assert(visibility.badge, 'An inactive window acknowledged the reply')
    visibility.acknowledged = null
  }
  if (foreground) {
    assert.equal(visibility.acknowledged, true)
  }

  await click(latest)
  await atEnd(6, ends[6])
  const jumps = []
  async function step(back, n) {
    const revision = (await receipts('input/admitted', n)).revision
    const used = await ui(back => {
      const timeline = document.querySelector('.neo-timeline-area .timeline')
      return !timeline.dispatchEvent(new KeyboardEvent('keydown', {
        key: back ? '[' : ']', code: back ? 'BracketLeft' : 'BracketRight',
        ctrlKey: true, altKey: true, bubbles: true, cancelable: true,
      }))
    }, back)
    assert(used, 'Prompt shortcut was not consumed')
    const target = await wait('prompt ' + n + ' in view', async () => {
      const row = await measure(revision, prompt(n), true)
      return row?.visible && Math.abs(row.rowTop - 8) <= 3 && row
    })
    jumps.push({ direction: back ? 'previous' : 'next', prompt: n, ...target })
  }
  await step(true, 6)
  await step(true, 5)
  await capture('reading-previous')
  await step(false, 6)
  assert.equal(packets.length, 6)
  await click(latest)
  await atEnd(6, ends[6])
  await submit(7)
  ends[7] = await completed(7)
  const followed = await atEnd(7, ends[7])
  await capture('reading-following')

  const journal = await events()
  const ids = type => journal.filter(row => row.type === type).map(row => row.inputId)
  const admitted = ids('input/admitted')
  assert.equal(admitted.length, 7)
  assert.equal(new Set(admitted).size, 7)
  for (const type of ['turn/start', 'turn/end']) assert.deepEqual(ids(type), admitted)
  for (const type of ['turn/stopped', 'turn/failed', 'turn/interrupted', 'input/cancelled'])
    assert.deepEqual(ids(type), [])
  const prompts = Array.from({ length: 7 }, (_, index) => prompt(index + 1))
  assert.deepEqual(packets, prompts)

  // Reload only the isolated renderer. Verify the same committed identities
  // and the newly rendered tail before checking that nothing was resubmitted.
  const loaded = new Promise(resolve => web.once('did-finish-load', () => setImmediate(resolve)))
  // Keep all simulated foreground interactions (including prompt seeking)
  // in a visible document. Blur only for the independent reload check.
  const away = ['cover', 'restore', 'single-frame'].includes(windowCase)
  let cover
  if (away) {
    if (windowCase === 'cover') {
      cover = new BrowserWindow({
        ...win.getBounds(), frame: false, show: false, backgroundColor: '#1e1f20',
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      })
      await cover.loadURL('data:text/html,<title>I-Harness QA</title><body style="background:%231e1f20">')
      cover.show()
      cover.focus()
    } else win.blur()
    await wait('released native focus', () => ui(() => !document.hasFocus()))
    // Let Windows register that the test window is covered before navigating.
    if (windowCase === 'single-frame') await delay(1000)
  }
  web.reload()
  await loaded
  await ui(() => {
    const probe = window.readingReload = { frames: 0, scrolls: 0 }
    document.addEventListener('scroll', event => {
      if (event.target?.classList?.contains('timeline')) probe.scrolls++
    }, true)
    requestAnimationFrame(() => { probe.frames++; requestAnimationFrame(() => { probe.frames++ }) })
  })
  await ready()
  await wait('restored conversation', async () => await current() === sessionId)
  let background
  if (away) {
    await delay(1000)
    background = await ui(() => ({
      ...window.readingReload, focused: document.hasFocus(),
      visibility: document.visibilityState,
      last: document.querySelector('.neo-timeline-area .timeline-inner')?.lastElementChild?.dataset.rowId,
    }))
    background.tail = await measure(ends[7], paragraph(7, count))
    await fs.writeFile(path.join(dir, 'hidden.json'), JSON.stringify(background))
    if (windowCase === 'single-frame' && background.frames === 1 && !background.scrolls)
      assert(background.tail?.visible, 'A single delivered frame must mount the last reply')
    if (cover) {
      cover.destroy()
      win.focus()
    } else {
      const location = mode === 'portable' ? './src/desktop-background.cjs' :
        path.join(source, 'apps/desktop/src/desktop-background.cjs')
      win.minimize()
      await wait('minimized test window', () => win.isMinimized())
      assert(require(location).restoreWindow(win))
    }
    await wait('workspace visible and in foreground', () => ui(() =>
      document.visibilityState === 'visible' && document.hasFocus()))
  }
  const reopened = await atEnd(7, ends[7])
  if (background) {
    await fs.writeFile(path.join(dir, 'after-reload.json'), JSON.stringify({ visibility, background, reopened }))
    web.invalidate()
  }
  await capture('reading-reopened')
  const reload = await ui(() => ({ ...window.readingReload, focused: document.hasFocus() }))
  if (foreground) win.blur()
  const durable = await ui(async sessionId => {
    const view = await window.neo.request('open', { sessionId })
    return {
      starts: view.events.filter(row => row.fact.type === 'turn/start').map(row => row.fact.inputId),
      ends: view.events.filter(row => row.fact.type === 'turn/end').map(row => row.fact.inputId),
      busy: !!view.live,
    }
  }, sessionId)
  assert.deepEqual(durable, { starts: admitted, ends: admitted, busy: false })
  assert.deepEqual(packets, prompts)
  assert.equal(server.calls.length, admitted.length)
  assert.deepEqual(issues, [])
  return {
    mode, windowCase, captures, before, restored, offsetDifference: Math.abs(restored.offset - before.offset), reload, background,
    backgroundReply: revealed, visibility, jumps, followed, reopened,
    admissions: admitted.length, completed: durable.ends.length, modelRequests: packets.length,
    passiveRequests: packets.length - admitted.length,
  }
}

async function run() {
  assert(['dev', 'portable'].includes(mode))
  assert.equal(path.resolve(dir), process.cwd())
  assert.equal(config, path.join(dir, 'settings'))
  assert.equal(process.env.IH_NEO_HOME, path.join(dir, 'state'))
  assert.equal(process.env.IH_NEO_DESKTOP_HOME, path.join(dir, 'profile'))
  const { startLocalModels } = await import(pathToFileURL(path.join(source, 'audit/local-model-server.mjs')))
  server = await startLocalModels({
    onError: error => issues.push(error.message),
    async handleTool({ body }) {
      const n = packets.length + 1
      const last = body.messages.at(-1)
      packets.push(last.content)
      assert.equal(last.role, 'user')
      assert.equal(last.content, prompt(n))
      if (n === 6) await hold.promise
      return { text: reply(n) }
    },
  })
  await fs.mkdir(config)
  const llm = {
    defaultModel: { provider: 'control', model: 'book' },
    providers: { control: {
      protocol: 'openai-completions', baseURL: server.baseUrl, apiKeyEnv: 'QA_READING',
      models: [{ id: 'book', contextWindow: 65536 }],
    } },
  }
  await fs.writeFile(path.join(config, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
  await fs.writeFile(path.join(config, 'credentials.json'), JSON.stringify({ refs: { QA_READING: 'fixture' } }), { flag: 'wx' })
  const ready = new Promise(resolve => app.once('browser-window-created', (_, win) =>
    win.webContents.once('did-finish-load', () => setImmediate(() => resolve(win)))))
  require(mode === 'portable' ? './src/main.cjs' : path.join(source, 'apps/desktop/src/main.cjs'))
  const win = await ready
  try {
    const result = await exercise(win)
    await fs.writeFile(path.join(dir, 'verified.json'), JSON.stringify(result, null, 2), { flag: 'wx' })
  } catch (error) {
    const state = await win.webContents.executeJavaScript('(' + (() => {
      const area = document.querySelector('.neo-timeline-area .timeline')
      const last = [...(area?.querySelectorAll('.timeline-assistant p') ?? [])].at(-1)
      return {
        selected: document.querySelector('button[data-session-id][aria-current=page]')?.dataset.sessionId,
        visible: document.visibilityState, focus: document.hasFocus(), scrollTop: area?.scrollTop,
        reload: window.readingReload,
        windowHeight: innerHeight, viewport: area?.getBoundingClientRect().toJSON(),
        lastRow: last?.getBoundingClientRect().toJSON(), lastText: last?.textContent?.slice(0, 100),
        height: area?.clientHeight, total: area?.scrollHeight,
        mounted: [...(area?.querySelectorAll('[data-row-id]') ?? [])].map(el =>
          [el.dataset.rowId, Math.round(el.getBoundingClientRect().top - area.getBoundingClientRect().top)]),
        events: window.readingQA?.rows.map(row => [row.type, row.revision]),
      }
    }) + ')()').catch(() => null)
    const failed = await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true }).catch(() => null)
    if (failed && !failed.isEmpty()) await fs.writeFile(path.join(dir, 'failed.png'), failed.toPNG())
    throw Error(String(error.stack) + '\n' + JSON.stringify(state))
  }
}

run().catch(error => fs.writeFile(path.join(dir, 'error.txt'),
  String(error.stack) + '\n' + JSON.stringify({ requests: packets.length, issues }))).finally(async () => {
  hold.resolve()
  await server?.close()
  app.quit()
})
