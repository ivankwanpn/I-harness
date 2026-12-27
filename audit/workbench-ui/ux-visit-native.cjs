// One isolated desktop window with two disposable folders. Supply only the
// native picker result. The actual router, host, history and forks are live.
const { app, dialog } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const children = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')

const dir = process.env.IH_NEO_QA_FOLDER
const source = process.env.IH_NEO_QA_SOURCE
const mode = process.env.IH_NEO_QA_MODE
const config = process.env.IH_CONFIG_DIR
const books = path.join(dir, 'books')
const archive = path.join(dir, 'archive')
const sessionId = 'ux-visit'
const composer = '.session-composer textarea.composer-input'
const primary = '.session-composer [data-action="composer-primary"]'
const selected = '.neo-sidebar button[data-session-id][aria-current="page"]'
const quick = '.neo-quick-search input'
const back = '.neo-visit-controls [aria-keyshortcuts="Control+["]'
const forward = '.neo-visit-controls [aria-keyshortcuts="Control+]"]'
const first = '核對四月份的月結日期。'
const response = '四月的最後一天是三十日。'
const held = '暫時保留執行中的第二項工作。'
const released = '第二項工作已經完成。'
const literal = '/goal literal'
const second = '已收到這段純文字。'
const draftA = '帳簿留下的草稿 A，請勿送出。'
const draftB = '封存資料夾的草稿 B，請勿送出。'
const packets = [], opens = [], issues = []
let server, gate, picks = 0

// Observe the renderer's own open replies. An extra diagnostic open would
// replace the selection, so the probe never issues one.
function observeOpens() {
  const fork = children.fork
  children.fork = function (file, ...args) {
    const child = fork.call(this, file, ...args)
    if (path.basename(file) !== 'worker.mjs') return child
    const pending = new Map()
    const send = child.send.bind(child)
    child.send = function (message, ...rest) {
      if (message.kind === 'open') {
        const entry = { id: message.params.sessionId, channel: message.channel }
        opens.push(entry)
        pending.set(message.channel + ':' + message.id, entry)
      }
      return send(message, ...rest)
    }
    child.on('message', message => {
      const key = message.channel + ':' + message.id
      const entry = pending.get(key)
      if (!entry) return
      pending.delete(key)
      if (!message.ok) return issues.push('Open failed ' + message.error?.code)
      const view = message.value
      entry.snapshot = {
        birth: view.birth, head: view.headRevision, branch: view.branch,
        busy: !!view.live, pending: view.pending?.length,
        events: view.events.map(row => [row.revision, row.fact.type, row.fact.inputId,
          row.fact.text, row.fact.answer]),
      }
    })
    return child
  }
}

async function wait(label, check) {
  const end = Date.now() + 16000
  do {
    if (issues.length) throw Error(issues.join(' | '))
    const result = await check()
    if (result) return result
    await delay(55)
  } while (Date.now() < end)
  throw Error('Missing ' + label)
}

async function exercise(win) {
  const web = win.webContents
  const ui = (fn, ...args) => web.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const frame = () => ui(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))
  const click = async selector => {
    await wait(selector, () => ui(s => {
      const el = [...document.querySelectorAll(s)].find(item => item.getClientRects().length && !item.disabled)
      if (!el) return false
      el.click()
      return true
    }, selector))
    await frame()
  }
  const key = async (selector, key, code, ctrlKey = true) => {
    const used = await ui((s, key, code, ctrlKey) => {
      const el = document.querySelector(s)
      if (!el || el.disabled) throw Error('No input for ' + code)
      el.focus({ preventScroll: true })
      return !el.dispatchEvent(new KeyboardEvent('keydown', { key, code, ctrlKey, bubbles: true, cancelable: true }))
    }, selector, key, code, ctrlKey)
    assert(used, 'Unhandled ' + code)
    await frame()
  }
  async function write(text) {
    await ui((s, value) => {
      const el = document.querySelector(s)
      if (!el || el.disabled) throw Error('No editable composer')
      el.focus({ preventScroll: true })
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }, composer, text)
    await frame()
    assert.equal(await ui(s => document.querySelector(s).value, composer), text)
  }
  const captures = []
  async function capture(name) {
    await frame()
    const page = await web.capturePage()
    assert(!page.isEmpty())
    await fs.writeFile(path.join(dir, name + '.png'), page.toPNG())
    captures.push(name + '.png')
  }
  const visits = () => ui(() => window.visitQA.visits)
  const events = () => ui(() => window.visitQA.events)
  const available = selector => wait('enabled ' + selector, () => ui(s => {
    const button = document.querySelector(s)
    return button && !button.disabled
  }, selector))
  const active = (label, folderId, id, text) => wait(label, () => ui((s, field, folder, id, text) => {
    const row = document.querySelector(s)
    const input = document.querySelector(field)
    if (!input || input.disabled || input.value !== text || !row || row.dataset.folderId !== folder) return
    if (id && row.dataset.sessionId !== id) return
    return row.dataset.sessionId
  }, selected, composer, folderId, id, text))
  async function destination(n, expectedPath, id, text) {
    const entry = await wait('workspace visit ' + n, async () => (await visits())[n - 1])
    assert.equal(path.relative(expectedPath, entry.workspace), '')
    const actual = await active('verified draft at visit ' + n, entry.scope, id, text)
    assert.equal((await visits()).length, n)
    return { id: actual, scope: entry.scope }
  }

  win.setContentSize(1160, 800)
  await wait('initial composer', () => ui(s => !!document.querySelector(s + ':enabled'), composer))
  const boot = await ui(() => window.neo.request('bootstrap'))
  assert.equal(boot.initialSession, sessionId)
  assert.equal(path.relative(books, boot.workspace), '')
  assert(!boot.propose)
  await ui(() => {
    const qa = window.visitQA = { visits: [], events: [] }
    window.neo.onWorkspace(({ visit, config }) => {
      qa.visits.push({ visit, workspace: config.workspace, scope: config.sessionScope })
    })
    window.neo.onEvent(event => {
      if (event.type !== 'committed') return
      const { type, text, inputId, answer } = event.record.fact
      qa.events.push({ sessionId: event.sessionId, type, text, inputId, answer, birth: event.birth })
    })
  })
  await active('initial conversation', boot.sessionScope, sessionId, '')
  await write(first)
  await click(primary + '[aria-label="送出訊息"]')
  await wait('first completed turn', async () => (await events()).some(row => row.type === 'turn/end'))
  await active('ready to hold next request', boot.sessionScope, sessionId, '')
  gate = server.holdNextEnd(60000)
  await write(held)
  await click(primary + '[aria-label="送出訊息"]')
  await wait('held second request', () => packets.length === 2)
  await available(primary + '[aria-label="停止回合"]')
  await write('/queue ' + literal)
  await click(primary + '[aria-label="加入下一回合佇列"]')
  const admissions = await wait('literal admitted while busy', async () => {
    const rows = (await events()).filter(row => row.type === 'input/admitted')
    return rows.length === 3 && rows
  })
  assert.deepEqual(admissions.map(row => row.text), [first, held, literal])
  assert.equal(packets.length, 2)
  assert(!gate.expired())
  gate.release()
  await wait('three completed turns', async () => (await events()).filter(row => row.type === 'turn/end').length === 3)
  await wait('original answers visible', () => ui(text => document.querySelector('.timeline')?.innerText.includes(text), second))
  assert.deepEqual(packets, [first, held, literal])
  await write(draftA)
  await capture('visit-source')

  // B stays unwritten. Forward travel must return to that exact draft,
  // without prompting for the folder again or creating a second chat.
  await click('.neo-sidebar button[aria-label="開啟工作區"]')
  const b = await destination(1, archive, null, '')
  assert.notEqual(b.scope, boot.sessionScope)
  await write(draftB)
  await available(back)
  await capture('visit-archive')
  await key(composer, '[', 'BracketLeft')
  const a = await destination(2, books, sessionId, draftA)
  assert.equal(a.scope, boot.sessionScope)
  await available(forward)
  await capture('visit-back')
  await key(composer, ']', 'BracketRight')
  assert.deepEqual(await destination(3, archive, b.id, draftB), b)
  await available(back)
  assert.equal(await ui(s => document.querySelector(s)?.disabled, forward), true)
  await capture('visit-forward')

  await key(composer, 'k', 'KeyK')
  const recent = await wait('one recent conversation from books', () => ui(s => {
    const input = document.querySelector(s)
    const first = document.querySelector('.neo-quick-heading')
    const row = document.querySelector('.neo-quick-item[aria-selected=true]')
    if (!input || input !== document.activeElement || input.value || first?.textContent !== '最近的對話' ||
        !row || row !== first.nextElementSibling || row.querySelector('small')?.textContent !== 'books') return
    const rows = [...document.querySelectorAll('.neo-quick-item')].filter(item =>
      item.querySelector('small')?.textContent === 'books')
    return { count: rows.length, title: row.querySelector('.neo-quick-title')?.textContent }
  }, quick))
  assert.equal(recent.count, 1)
  assert(recent.title)
  await capture('visit-recent')
  await key(quick, 'Enter', 'Enter', false)
  assert.deepEqual(await destination(4, books, sessionId, draftA), a)
  const history = await visits()
  assert.equal(new Set(history.map(item => item.visit)).size, 4)
  assert.deepEqual(history.map(item => item.scope), [b.scope, a.scope, b.scope, a.scope])
  assert.equal(picks, 1)
  assert.deepEqual(opens.map(entry => entry.id), [sessionId, b.id, sessionId, b.id, sessionId])
  assert.equal(opens[0].channel, opens[2].channel)
  assert.equal(opens[2].channel, opens[4].channel)
  assert.equal(opens[1].channel, opens[3].channel)
  assert.notEqual(opens[0].channel, opens[1].channel)
  assert.deepEqual(opens[2].snapshot, opens[4].snapshot)
  assert.equal(opens[2].snapshot.birth, admissions[0].birth)
  assert.equal(opens[1].snapshot.head, 0)
  assert.deepEqual(opens[1].snapshot, opens[3].snapshot)

  // Select part of a literal slash prompt. The fork should receive the full
  // text as an unsent ordinary message and only previously completed context.
  const literalRow = await wait('queued literal in original timeline', () => ui(text =>
    [...document.querySelectorAll('.timeline-user')].find(el => el.textContent === text)
      ?.closest('[data-row-id]')?.dataset.rowId, literal))
  await ui(row => document.querySelector('[data-row-id="' + row + '"]').scrollIntoView({ block: 'nearest' }), literalRow)
  await frame()
  await ui(row => {
    const root = document.querySelector('[data-row-id="' + row + '"] .timeline-user')
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let node = walk.nextNode(); node; node = walk.nextNode()) {
      const start = node.data.indexOf('literal')
      if (start < 0) continue
      window.getSelection().setBaseAndExtent(node, start, node, start + 'literal'.length)
      node.parentElement.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
      return
    }
    throw Error('Literal prompt cannot be selected')
  }, literalRow)
  await click('.neo-quote-actions button:last-child')
  await wait('branch prompt', () => ui(text =>
    document.querySelector('.neo-branch-prompt')?.textContent === text, literal))
  await capture('visit-fork-prompt')
  await click('.neo-branch-submit')
  const forkId = await active('literal prefilled on new branch', a.scope, null, literal)
  assert.match(forkId, /^fork-[a-f0-9-]{36}$/)
  await available(primary + '[aria-label="送出訊息"]')
  assert(await ui(() => !!document.querySelector('.neo-delivery-hint [aria-label="取消這次投遞方式"]') &&
    !document.querySelector('.neo-goal-v3-form') && !document.querySelector('.neo-branch-dialog')))
  const branch = opens.at(-1)
  assert.equal(branch.id, forkId)
  assert.equal(branch.snapshot.branch.sourceSessionId, sessionId)
  assert.equal(branch.snapshot.branch.inheritedTurns, 1)
  assert.equal(branch.snapshot.head, 0)
  assert.equal(branch.snapshot.pending, 0)
  assert(!branch.snapshot.busy)
  assert.deepEqual(branch.snapshot.events, [])
  const read = (kind, id) => ui((kind, sessionId) => window.neo.request(kind, { sessionId }), kind, id)
  const fork = await read('fork/history', forkId)
  assert.equal(fork.rows.length, 1)
  assert.deepEqual(fork.rows[0].messages, [
    { role: 'user', content: first }, { role: 'assistant', content: response },
  ])
  assert.equal((await read('goal-v3/read', forkId)).goal, null)
  await capture('visit-fork-ready')

  await available(back)
  await key(composer, '[', 'BracketLeft')
  await active('original draft after branching', a.scope, sessionId, draftA)
  await available(forward)
  assert.deepEqual(opens.map(entry => entry.id), [sessionId, b.id, sessionId, b.id, sessionId, forkId, sessionId])
  assert.deepEqual(opens.at(-1).snapshot, opens[2].snapshot)
  assert.equal((await read('goal-v3/read', sessionId)).goal, null)
  const chatIds = await ui(async () =>
    (await window.neo.request('list', { withIssues: true })).sessions.map(s => s.id))
  assert.deepEqual(chatIds.sort(), [sessionId, forkId].sort())
  await capture('visit-source-unchanged')
  assert.deepEqual(await visits(), history)
  const log = await events()
  assert(log.every(row => row.sessionId === sessionId))
  const ids = type => log.filter(row => row.type === type).map(row => row.inputId)
  const admitted = ids('input/admitted')
  assert.equal(new Set(admitted).size, 3)
  assert.deepEqual(ids('turn/start'), admitted)
  assert.deepEqual(ids('turn/end'), admitted)
  assert.deepEqual(log.filter(row => row.type === 'turn/end').map(row => row.answer), [response, released, second])
  assert.deepEqual(packets, [first, held, literal])
  assert.equal(server.calls.length, 3)
  assert.equal(picks, 1)
  assert.deepEqual(issues, [])
  return {
    mode, captures, recent, folderPicks: picks, workspaceVisits: history.map(v => v.scope === a.scope ? 'A' : 'B'),
    opens: opens.map(entry => entry.id === sessionId ? 'source' : entry.id === forkId ? 'branch' : 'archive'),
    keptBothDrafts: true, sourceHead: opens.at(-1).snapshot.head, sourceUnchanged: true,
    literalBranch: { prompt: literal, head: branch.snapshot.head, inheritedTurns: fork.rows.length, goal: null },
    humanTurns: admitted.length, modelRequests: packets.length, passiveRequests: packets.length - admitted.length,
  }
}

async function run() {
  assert(['dev', 'portable'].includes(mode))
  assert.equal(path.resolve(dir), process.cwd())
  assert.equal(config, path.join(dir, 'settings'))
  assert.equal(process.env.IH_NEO_HOME, path.join(dir, 'state'))
  assert.equal(process.env.IH_NEO_DESKTOP_HOME, path.join(dir, 'profile'))
  assert.equal(path.relative(await fs.realpath(dir), await fs.realpath(books)), 'books')
  await fs.mkdir(archive)
  const { startLocalModels } = await import(pathToFileURL(path.join(source, 'audit/local-model-server.mjs')))
  server = await startLocalModels({
    onError: error => issues.push(error.message),
    handleTool({ body }) {
      const last = body.messages.at(-1)
      const n = packets.length
      packets.push(last.content)
      if (last.role !== 'user' || last.content !== [first, held, literal][n])
        issues.push('Unexpected message at model request ' + (n + 1))
      return { text: [response, released, second][n] ?? '意外收到重複訊息。' }
    },
  })
  await fs.mkdir(config)
  const llm = {
    defaultModel: { provider: 'control', model: 'book' },
    providers: { control: {
      protocol: 'openai-completions', baseURL: server.baseUrl, apiKeyEnv: 'QA_VISIT', models: [{ id: 'book' }],
    } },
  }
  await fs.writeFile(path.join(config, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
  await fs.writeFile(path.join(config, 'credentials.json'), JSON.stringify({ refs: { QA_VISIT: 'fixture' } }), { flag: 'wx' })
  dialog.showOpenDialog = async (_owner, options) => {
    if (++picks !== 1 || options.properties?.length !== 1 || options.properties[0] !== 'openDirectory') {
      issues.push('Unexpected native picker')
      return { canceled: true, filePaths: [] }
    }
    return { canceled: false, filePaths: [archive] }
  }
  observeOpens()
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
      visits: window.visitQA?.visits, events: window.visitQA?.events.map(row => row.type),
      selected: document.querySelector('button[data-session-id][aria-current=page]')?.dataset.sessionId,
      draft: document.querySelector('textarea.composer-input')?.value,
      actions: [...document.querySelectorAll('.neo-visit-controls button')].map(el => [el.title, el.disabled]),
      alerts: [...document.querySelectorAll('[role=alert]')].map(el => el.textContent.slice(0, 180)),
    })) + ')()').catch(() => null)
    throw Error(String(error.stack) + '\n' + JSON.stringify({ state, picks, opens: opens.map(entry => entry.id) }))
  }
}

run().catch(error => fs.writeFile(path.join(dir, 'error.txt'),
  String(error.stack) + '\n' + JSON.stringify({ requests: packets.length, issues }))).finally(async () => {
  gate?.release()
  await server?.close()
  app.quit()
})
