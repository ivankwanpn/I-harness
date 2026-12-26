// Exercise native windows and the shipping renderer. Only the native folder picker's answer is supplied by the fixture.
const { app, BrowserWindow, dialog } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const folderB = process.env.IH_NEO_NAV_FOLDER,
  resultFile = process.env.IH_NEO_NAV_PROBE
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let choice = folderB,
  picks = 0
dialog.showOpenDialog = async (_owner, options) => {
  picks++
  if (options.properties.includes('multiSelections'))
    return { canceled: false, filePaths: [path.join(path.dirname(folderB), 'folder-a'), folderB] }
  return { canceled: !choice, filePaths: choice ? [choice] : [] }
}

async function until(read, what) {
  await fs.appendFile(resultFile + '.steps', what + '\n')
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await delay(35)
  }
  throw Error('Missing ' + what)
}
const ui = (win, js) => win.webContents.executeJavaScript(js)
const by = (label) => '[aria-label="' + label + '"]'
async function click(win, selector, text) {
  const match =
    '[...document.querySelectorAll(' +
    JSON.stringify(selector) +
    ')].find(e => e.offsetWidth && !e.disabled && ' +
    (text ? 'e.textContent.trim()===' + JSON.stringify(text) : 'true') +
    ')'
  await until(() => ui(win, 'Boolean(' + match + ')'), text ?? selector)
  await ui(win, match + '.click()')
}
async function input(win, selector, value) {
  await ui(
    win,
    '{const e=document.querySelector(' +
      JSON.stringify(selector) +
      '); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),"value").set.call(e,' +
      JSON.stringify(value) +
      '); e.dispatchEvent(new Event("input",{bubbles:true}));}',
  )
}
async function pressRail(win, name) {
  const target = await ui(
    win,
    `(() => {
    const button = document.querySelector('.navigation-rail [aria-label=' + CSS.escape(${JSON.stringify(name)}) + ']')
    const box = button.getBoundingClientRect()
    const x = Math.floor(box.left + box.width / 2), y = Math.floor(box.top + box.height / 2)
    return { x, y, reachable: button.contains(document.elementFromPoint(x, y)) && !button.closest('[inert]') }
  })()`,
  )
  assert.equal(target.reachable, true, 'Primary navigation must receive pointer input: ' + name)
  const { x, y } = target
  win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x, y })
  win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x, y })
}
async function captureNavigation(win, name) {
  const directory = process.env.IH_NEO_NAV_CAPTURE
  if (!directory) return
  await ui(win, 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const capture = await win.webContents.capturePage()
  await fs.writeFile(path.join(directory, name + '.png'), capture.toPNG())
}
async function openSidebar(win) {
  if (!(await ui(win, "document.querySelector('#navigation-sidebar')?.offsetWidth")))
    await click(win, by('切換側欄'))
  await until(() => ui(win, elementVisible('#navigation-sidebar')), 'project tree visible')
}
function folderIdFor(win, name) {
  return ui(
    win,
    'window.neo.request("navigation/list").then(list=>list.folders.find(row=>row.path.endsWith(' +
      JSON.stringify(name) +
      ')).id)',
  )
}
async function selectConversation(win, name) {
  await openSidebar(win)
  const folder = '.neo-nav-target[aria-label="專案 共同專案"]'
  const folderId = await folderIdFor(win, name)
  await until(() => ui(win, elementVisible(folder)), 'listed ' + name)
  if (!(await ui(win, 'document.querySelector(' + JSON.stringify(folder) + ').ariaExpanded==="true"')))
    await click(win, folder)
  const row = `.neo-nav-folder:has(${folder}) [data-folder-id="${folderId}"][data-session-id="reference"]`
  await click(win, row)
  await until(
    () =>
      ui(
        win,
        `document.querySelector(${JSON.stringify(row)})?.getAttribute('aria-current') === 'page'
          && document.querySelector('.neo-session-folder')?.textContent.includes(${JSON.stringify(name)})
          && !!document.querySelector('.neo-conversation textarea:enabled')`,
      ),
    'same page switched to ' + name,
  )
}
async function newChatAtPrimary(win, peer, start) {
  const count = peer.calls.length
  const folderId = await folderIdFor(win, 'folder-a')
  const before = await ui(
    win,
    `window.neo.request('navigation/sessions', {folderId: ${JSON.stringify(folderId)}}).then(r => r.sessions.map(s => s.id))`,
  )
  await start()
  const id = await until(async () => {
    const state = await ui(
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
          blank: row?.textContent.includes('新對話') && title?.includes('folder-a')
            && editor?.offsetWidth && editor === document.activeElement && editor.value === ''
        }
      })()`,
    )
    assert.equal(state.dialog, false, 'New chat must not open a dialog')
    assert.equal(state.error, false, 'New chat must not show a Git or composer error')
    if (!state.blank || !state.id || before.includes(state.id)) return
    assert.equal(state.folderId, folderId)
    assert.notEqual(state.id, 'main')
    return state.id
  }, 'new blank chat with a focused composer at the project primary')
  const folder = await ui(win, "window.neo.request('bootstrap').then(r=>r.workspace)")
  assert.equal(path.basename(folder), 'folder-a')
  const after = await ui(win, "window.neo.request('list').then(rows => rows.map(s => s.id))")
  assert.deepEqual(after.sort(), [...before, id].sort(), 'one new conversation per click')
  assert.equal(peer.calls.length, count)
}
function elementVisible(selector) {
  return '!!document.querySelector(' + JSON.stringify(selector) + ')?.getBoundingClientRect().width'
}
async function manageProjects(win) {
  const catalog = async () => ui(win, 'window.neo.request("navigation/list")')
  const headline = '.project-library header .project-primary'
  // A project can also be created before its local folders are available.
  for (const name of ['收據整理', '文件校對', '行動版介面']) {
    await click(win, headline)
    await input(win, '.project-name-field input', name)
    await click(win, '.neo-project-editor button[type=submit]')
    await until(() => ui(win, "!document.querySelector('.neo-project-editor')"), 'saved folderless project')
  }
  await click(win, headline)
  await input(win, '.project-name-field input', '共同專案')
  await click(win, '.project-add-source')
  await until(() => ui(win, "document.querySelectorAll('.project-source').length===2"), 'picked both folders')
  await click(win, '.make-primary')
  await until(
    () =>
      ui(win, "document.querySelector('.primary-source')?.parentElement.textContent.includes('folder-b')"),
    'picked alternative primary',
  )
  await captureNavigation(win, 'project-create')
  await click(win, '.neo-project-editor button[type=submit]')
  await until(
    () =>
      ui(
        win,
        "!document.querySelector('.neo-project-editor') && document.querySelector('.project-title')?.textContent.includes('共同專案')",
      ),
    'saved project',
  )
  const saved = await catalog()
  const group = saved.projects.find((p) => p.name === '共同專案')
  const byName = (name) => saved.folders.find((f) => f.path.endsWith(name)).id
  const root = '.project-record[data-project-id="' + group.id + '"]'
  assert.equal(group.primaryFolderId, byName('folder-b'))
  assert.deepEqual(group.folderIds, [byName('folder-a'), byName('folder-b')])
  await captureNavigation(win, 'project-list')
  await click(win, root + ' .project-more button')
  assert.deepEqual(
    await ui(win, "[...document.querySelectorAll('.project-popover button')].map(el=>el.textContent.trim())"),
    ['新對話', '釘選專案', '編輯專案', '封存對話', '移除專案'],
  )
  await captureNavigation(win, 'project-menu')
  await click(win, '.project-popover button', '編輯專案')
  await click(win, '.make-primary')
  await click(win, '.neo-project-editor button[type=submit]')
  await until(() => ui(win, "!document.querySelector('.neo-project-editor')"), 'saved new primary')
  assert.equal((await catalog()).projects.find((p) => p.id === group.id).primaryFolderId, byName('folder-a'))
  await click(win, root + ' .project-action[aria-pressed=false]')
  await until(
    () => ui(win, "!!document.querySelector('.project-action[aria-pressed=true]:enabled')"),
    'pinned project',
  )
  await click(win, root + ' .project-more button')
  await click(win, '.project-popover button', '封存對話')
  await until(
    () => ui(win, "document.querySelectorAll('.project-source input').length===3"),
    'both like-named sessions available',
  )
  await click(win, '.project-source[title$=folder-b] input')
  await click(win, '.neo-project-editor footer button')
  await until(
    () =>
      ui(
        win,
        "document.querySelectorAll('.project-source input').length===2 && document.querySelector('.project-archive-tabs button:enabled')!==null",
      ),
    'only one archived',
  )
  await click(win, '.project-archive-tabs button', '已封存')
  await until(
    () => ui(win, "!!document.querySelector('.project-source[title$=folder-b]')"),
    'find archived conversation',
  )
  await captureNavigation(win, 'project-archive')
  await click(win, '.project-source[title$=folder-b] input')
  await click(win, '.neo-project-editor footer button', '還原對話')
  await until(() => ui(win, "!document.querySelector('.project-source')"), 'restored')
  await click(win, '.neo-project-editor header button')
  await click(win, root + ' .project-title')
  await until(
    () => ui(win, "document.querySelectorAll('.project-chats [data-session-id=reference]').length===2"),
    'same id in two folders',
  )
}
async function verifyPendingNavigation(win, peer) {
  win.setSize(1160, 790)
  await until(() => ui(win, 'window.innerWidth>1000'), 'wide project navigation')
  // Chromium reports innerWidth before the media-query change event and
  // React's drawer update. Inspect the completed wide layout before toggling.
  await ui(win, 'new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))')
  const turn = async (text) => {
    await input(win, '.session-composer textarea', text)
    await click(win, by('送出訊息'))
  }
  await selectConversation(win, 'folder-b')
  await selectConversation(win, 'folder-a')
  await turn('驗收問題草稿')
  await until(() => ui(win, elementVisible('.neo-question-card input')), 'question in A')
  await input(win, '.neo-question-card input', '原會話的草稿')
  await click(win, by('下一題'))
  await input(win, '.neo-question-card input', '第二題')
  const calls = peer.calls.length
  await selectConversation(win, 'folder-b')
  await openSidebar(win)
  await until(
    () => ui(win, elementVisible('.neo-nav-sessions [aria-label=等待回答]')),
    'A still awaiting answer',
  )
  await captureNavigation(win, 'pending-answer')
  assert.equal(await ui(win, "!!document.querySelector('.neo-question-card')"), false)
  await selectConversation(win, 'folder-a')
  await until(
    () => ui(win, "document.querySelector('.neo-question-card input')?.value==='第二題'"),
    'restored answer and question',
  )
  await click(win, by('上一題'))
  assert.equal(await ui(win, "document.querySelector('.neo-question-card input').value"), '原會話的草稿')
  assert.equal(peer.calls.length, calls)
  await click(win, '.neo-question-send')
  // The streamed preview can already contain the final sentence. Wait for
  // the idle composer so the next choice targets the next message rather
  // than racing a live policy change against the ending turn.
  await until(
    () => ui(win, "document.querySelector('.timeline')?.textContent.includes('問題驗收完成') && !!document.querySelector('.session-composer button[aria-label=送出訊息]')"),
    'answered once',
  )
  assert.equal(peer.calls.length, calls + 1)
  // The two read-only CLI sessions share an ID. Seed a restrictive legacy
  // preference only for A in the QA profile so a read still needs approval.
  assert.equal(path.relative(path.join(path.dirname(resultFile), 'desktop'), app.getPath('userData')), '')
  const scope = await folderIdFor(win, 'folder-a')
  assert.equal(await ui(win, "window.neo.request('bootstrap').then(info => info.sessionScope)"), scope)
  const key = JSON.stringify(['neo-workspace', scope, 'approval', 'reference'])
  await ui(win, `(() => {
    const key = ${JSON.stringify(key)}
    const newValue = JSON.stringify({ policy: 'ask-all', at: Date.now() })
    localStorage.setItem(key, newValue)
    window.dispatchEvent(new StorageEvent('storage', {key, newValue}))
  })()`)
  await until(
    () => ui(win, "document.querySelector('.composer-approval-trigger:enabled')?.ariaLabel.includes('讀取專案時也會詢問')"),
    'restored ask-all for the first folder only',
  )
  await turn('驗收待審提示')
  await until(() => ui(win, elementVisible('.neo-approval-request')), 'approval pending in A')
  const awaiting = peer.calls.length
  await selectConversation(win, 'folder-b')
  await openSidebar(win)
  assert.equal(await ui(win, "document.querySelector('.composer-approval-trigger')?.ariaLabel.includes('讀取專案時也會詢問')"), false)
  await until(
    () => ui(win, elementVisible('.neo-nav-sessions [aria-label=待核準]')),
    'A still awaiting approval',
  )
  assert.equal(await ui(win, "!!document.querySelector('.neo-approval-request')"), false)
  await selectConversation(win, 'folder-a')
  assert.equal(peer.calls.length, awaiting)
  await click(win, '.neo-approval-request button', '拒絕')
  await until(
    () => ui(win, "document.querySelector('.timeline')?.textContent.includes('待審驗收完成') && !!document.querySelector('.session-composer button[aria-label=送出訊息]')"),
    'denied once',
  )
  await click(win, '.session-composer .composer-approval-trigger')
  await click(win, '.composer-approval-menu [role=menuitemradio][aria-label=要求核准]')
  await until(
    () => ui(win, "document.querySelector('.composer-approval-trigger:enabled')?.textContent === '要求核准'"),
    'explicitly replaced ask-all with ask-changes',
  )
  assert.equal(await ui(win, `JSON.parse(localStorage.getItem(${JSON.stringify(key)})).policy`), 'ask-changes')
  const count = peer.calls.length
  assert.equal(count, awaiting + 1)
  await selectConversation(win, 'folder-b')
  await openSidebar(win)
  const startAtPrimary = () => click(win, '.neo-nav-folder [aria-label="新增對話 共同專案"]')
  await newChatAtPrimary(win, peer, startAtPrimary)
  await click(win, '.session-composer .composer-approval-trigger')
  await click(win, '.composer-approval-manage')
  await until(
    () => ui(win, "document.querySelector('.neo-permission-sources')?.textContent.includes('folder-b')"),
    'new conversation received B',
  )
  await until(
    () => ui(win, "document.querySelectorAll('.neo-nav-sessions [data-session-id=reference]').length===2"),
    'both folders loaded',
  )
  await captureNavigation(win, 'multiple-sources')
  await click(win, '.neo-chat-permissions [aria-label=關閉]')
  assert.equal(peer.calls.length, count)
  // An empty project has no session rows and does not keep unsent text after
  // switching to a different project; a fresh conversation starts blank.
  const folderC = path.join(path.dirname(folderB), 'folder-c')
  await fs.mkdir(folderC)
  choice = folderC
  await openSidebar(win)
  await click(win, by('開啟工作區'))
  await until(
    () =>
      ui(
        win,
        "document.querySelector('.neo-empty-title')?.textContent.includes('folder-c') && !!document.querySelector('.session-composer textarea:enabled')",
      ),
    'empty project C',
  )
  const draft = '這是尚未送出的第三個專案草稿'
  assert.deepEqual(await ui(win, "window.neo.request('list')"), [])
  await input(win, '.session-composer textarea', draft)
  await openSidebar(win)
  await newChatAtPrimary(win, peer, startAtPrimary)
  await openSidebar(win)
  const c = '.neo-nav-target[title$="folder-c"]'
  if (!(await ui(win, 'document.querySelector(' + JSON.stringify(c) + ')?.ariaExpanded==="true"')))
    await click(win, c)
  assert.equal(await ui(win, 'document.body.innerText.includes(' + JSON.stringify(draft) + ')'), false)
  const sessionsC = '.neo-nav-folder:has(' + c + ') .neo-nav-sessions'
  assert.equal(
    await ui(win, 'document.querySelectorAll(' + JSON.stringify(sessionsC + ' [data-session-id]') + ').length'),
    0,
  )
  const start = sessionsC + ' button'
  await until(() => ui(win, elementVisible(start)), 'empty project offers a start')
  assert.equal(
    await ui(win, 'document.querySelector(' + JSON.stringify(start) + ')?.textContent.includes(' + JSON.stringify('開始對話') + ')'),
    true,
  )
  await click(win, start, '開始對話')
  await until(
    () =>
      ui(
        win,
        "document.querySelector('.neo-empty-title')?.textContent.includes('folder-c') && document.querySelector('.session-composer textarea:enabled')?.value === ''",
      ),
    'fresh conversation starts blank',
  )
  const started = await ui(win, "window.neo.request('list')")
  assert.equal(started.length, 1)
  assert.notEqual(started[0].id, 'main')
  assert.equal(peer.calls.length, count)
  return { question: true, approval: true, newChatAtPrimary: true, unsentDraft: false }
}

async function verifyReferenceDraft(win, peer) {
  const count = peer.calls.length
  const area = '.session-composer'
  const chips = () => ui(win, "[...document.querySelectorAll('.neo-reference-open span')].map(b=>b.textContent)")
  const text = '核對兩份引用，先不要送出'
  const draft = () => ui(win, 'document.querySelector(".session-composer textarea").value')
  await input(win, area + ' textarea', text)
  const source = await folderIdFor(win, 'folder-b')
  const selector = '[data-folder-id="' + source + '"][data-session-id="reference"]'
  const drag = () => ui(win, `(() => {
    const row = document.querySelector(${JSON.stringify(selector)})
    const editor = document.querySelector('.composer-input')
    const point = (node, type, buttons) => {
      const rect = node.getBoundingClientRect()
      node.dispatchEvent(new PointerEvent(type, { bubbles:true, cancelable:true, pointerId:11,
        pointerType:'mouse', isPrimary:true, button:0, buttons,
        clientX:rect.left+12, clientY:rect.top+10 }))
    }
    point(row,'pointerdown',1)
    point(editor,'pointermove',1)
    point(editor,'pointerup',0)
  })()`)
  await drag()
  await until(async () => (await chips()).length === 1, 'dragged an exact foreign conversation onto the draft')
  const first = await chips()
  await drag()
  await delay(60)
  assert.deepEqual(await chips(), first)
  await ui(win, `(() => {
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(new File(['const shipping = 49'], 'quote.ts', {type: 'text/plain'}))
    const input = document.querySelector('.composer-input')
    for (const name of ['dragenter','dragover','drop'])
      input.dispatchEvent(new DragEvent(name, {bubbles:true,cancelable:true,dataTransfer}))
  })()`)
  await until(async () => (await chips()).includes('quote.ts'), 'OS file transfer accepted without sending')
  // Use Chromium's file input on a real project file as well. A JS-created
  // File has no native path, so it cannot exercise Electron's preload bridge.
  const directory = path.join(path.dirname(folderB), 'folder-a', 'src')
  await fs.mkdir(directory, { recursive: true })
  const selected = path.join(directory, 'refund-policy.ts')
  await fs.writeFile(selected, '// ' + 'not in the prompt'.repeat(4000))
  const driver = win.webContents.debugger
  await ui(win, `document.querySelector('.session-composer input[type=file]').addEventListener('change', event => {
    const file = event.target.files[0]
    window.__selection = { name:file.name, type:file.type }
  }, {once:true})`)
  driver.attach('1.3')
  try {
    const { root } = await driver.sendCommand('DOM.getDocument')
    const { nodeId } = await driver.sendCommand('DOM.querySelector', {
      nodeId: root.nodeId, selector: '.session-composer input[type=file]',
    })
    await driver.sendCommand('DOM.setFileInputFiles', { nodeId, files: [selected] })
  } finally {
    driver.detach()
  }
  await until(async () => (await chips()).includes('src/refund-policy.ts'), 'native path kept workspace-relative')
    .catch(async (error) => {
      const state = await ui(win, `({ file:window.__selection, message:document.querySelector('.session-composer [role=alert]')?.textContent, text:document.querySelector('.session-composer').innerText.slice(0,240) })`)
      throw Error(error.message + ' ' + JSON.stringify(state))
    })
  await fs.appendFile(resultFile + '.steps', JSON.stringify(await ui(win, 'window.__selection')) + '\n')
  assert.equal(await ui(win, "!!document.querySelector('.neo-reference small')"), false)
  await click(win, '.composer-add')
  await until(() => ui(win, '!!document.querySelector(".neo-composer-add-menu")'), 'add menu opened')
  const geometry = await ui(win, `(() => {
    const a=document.querySelector('.composer-surface').getBoundingClientRect()
    const b=document.querySelector('.neo-composer-add-menu').getBoundingClientRect()
    return { difference:Math.abs(a.width-b.width),above:b.bottom<=a.top, height:a.height }
  })()`)
  assert(geometry.above && geometry.difference < 2, JSON.stringify(geometry))
  await captureNavigation(win, 'reference-menu')
  await click(win,'.composer-add')
  assert.equal(await draft(), text)
  await selectConversation(win, 'folder-b')
  assert.equal(await draft(), '')
  assert.deepEqual(await chips(), [])
  await selectConversation(win, 'folder-a')
  assert.equal(await draft(), text)
  assert.deepEqual(await chips(), [...first, 'quote.ts', 'src/refund-policy.ts'])
  await click(win, '.neo-reference-open')
  await until(() => ui(win, "!!document.querySelector('.neo-reference-messages pre')"), 'preview of referenced chat')
  await click(win, by('關閉預覽'))
  await captureNavigation(win, 'reference-restored')
  for (let i = 0; i < 3; i++) await click(win, '.neo-reference-remove')
  await input(win, area + ' textarea', '')
  assert.equal(peer.calls.length, count)
  return { chat: true, localFile: true, relativePath: true, isolated: true, noDispatch: true }
}

async function verifyStreamingNavigation(win, peer) {
  const question = '跨頁串流驗收'
  const draft = '模型回覆時寫下的下一筆草稿'
  const answer = 'navigation-stream-marker'
  const gate = peer.holdNextEnd(25000)
  const occurrences = () =>
    ui(
      win,
      "document.querySelector('.timeline')?.textContent.split(" + JSON.stringify(answer) + ').length - 1',
    )
  const streaming = async () =>
    (await occurrences()) === 1 &&
    (await ui(win, "!!document.querySelector('.neo-conversation [aria-label=停止回合]')?.offsetWidth"))
  try {
    await input(win, '.neo-conversation textarea', question)
    await click(win, by('送出訊息'))
    await until(streaming, 'the provider emitted text and still owns the active turn')
    await input(win, '.neo-conversation textarea', draft)
    await pressRail(win, '設定')
    await pressRail(win, '專案')
    await pressRail(win, '搜尋會話')
    await pressRail(win, '首頁')
    await until(streaming, 'home restored one live partial answer')
    await selectConversation(win, 'folder-b')
    assert.equal(await ui(win, 'document.querySelector(".neo-conversation textarea").value'), '')
    assert.equal(await occurrences(), 0)
    await selectConversation(win, 'folder-a')
    await until(streaming, 'original workspace reattached without submitting twice')
    assert.equal(await ui(win, 'document.querySelector(".neo-conversation textarea").value'), draft)
    assert.equal(await ui(win, 'window.__ihFirstDocument'), 'unchanged')
    const loaded = new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
    win.reload()
    await loaded
    await until(streaming, 'renderer reload reattached to the same live turn')
    assert.equal(await ui(win, 'document.querySelector(".neo-conversation textarea").value'), draft)
    await input(win, '.neo-conversation textarea', '')
    assert.equal(gate.expired(), false)
  } finally {
    gate.release()
  }
  await until(
    async () =>
      (await occurrences()) === 1 &&
      (await ui(win, "!!document.querySelector('.neo-conversation [aria-label=送出訊息]')?.offsetWidth")),
    'one committed answer after stream completion',
  )
  const facts = await ui(
    win,
    "window.neo.request('open', { sessionId: 'reference' }).then(r => r.events.map(e => e.fact))",
  )
  const admissions = facts.filter((f) => f.type === 'input/admitted' && f.text === question)
  assert.equal(admissions.length, 1)
  const turn = facts.filter((f) => f.inputId === admissions[0].inputId)
  assert.deepEqual(
    turn.map((f) => f.type),
    ['input/admitted', 'turn/start', 'turn/end'],
  )
  assert.equal(turn[2].answer, answer)
  assert.deepEqual(peer.calls, ['chat'])
  return { modelRequests: peer.calls.length, terminalRecords: 1 }
}
async function run(a, peer) {
  const rail = '.navigation-rail'
  const webId = a.webContents.id
  let loads = 0
  a.webContents.on('did-start-loading', () => {
    loads++
  })
  await ui(a, "window.__ihFirstDocument='unchanged'")
  const btn = (name) => rail + ' ' + by(name)
  const width = (w) =>
    ui(w, "Math.round(document.querySelector('.navigation-rail').getBoundingClientRect().width)")
  const opened = (w) => ui(w, "Boolean(document.querySelector('#navigation-sidebar')?.offsetWidth)")
  await until(
    () =>
      ui(
        a,
        "!!document.querySelector('#navigation-sidebar input[type=search]') && !!document.querySelector('.neo-nav-sessions button')",
      ),
    'active conversation',
  )
  await click(a, by('切換側欄'))
  await until(async () => !(await opened(a)), 'collapsed sidebar')
  assert.equal(await width(a), 48)
  const keys = await ui(a, "[...document.querySelectorAll('.navigation-rail button')].map(b=>b.ariaLabel)")
  assert.deepEqual(keys, [
    '首頁',
    '新增會話',
    '專案',
    '搜尋會話',
    '擴充管理',
    '用量統計',
    '切換深淺色',
    '設定',
  ])
  await captureNavigation(a, 'collapsed-navigation')
  const draft = 'draft belongs to folder A'
  await input(a, '.neo-conversation textarea', draft)
  await pressRail(a, '設定')
  await until(() => ui(a, '!!document.querySelector(".neo-settings select")'), 'general settings')
  await captureNavigation(a, 'navigation-settings')
  await pressRail(a, '專案')
  await until(
    () => ui(a, '!!document.querySelector(".project-library .project-row")'),
    'direct switch to projects',
  )
  await captureNavigation(a, 'navigation-projects')
  assert.equal(
    await ui(a, "document.querySelector('.navigation-rail [aria-current=page]')?.ariaLabel"),
    '專案',
  )
  await pressRail(a, '搜尋會話')
  await until(() => ui(a, 'document.activeElement?.type==="search"'), 'direct switch to search')
  assert.equal(
    await ui(a, "document.querySelector('.navigation-rail [aria-current=page]')?.ariaLabel"),
    '搜尋會話',
  )
  await pressRail(a, '首頁')
  await until(
    () => ui(a, '!!document.querySelector(".neo-conversation textarea")?.offsetWidth'),
    'home returned to draft',
  )
  assert.equal(await opened(a), false)
  assert.equal(await ui(a, 'document.querySelector(".neo-conversation textarea").value'), draft)
  await click(a, btn('搜尋會話'))
  await until(() => ui(a, 'document.activeElement?.type==="search"'), 'search focus')
  await ui(
    a,
    "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))",
  )
  await until(
    () =>
      ui(
        a,
        "!document.querySelector('.neo-transcript-search') && document.activeElement?.ariaLabel==='搜尋會話'",
      ),
    'Escape returned focus to the rail search button',
  )
  assert.equal(await opened(a), false)
  await click(a, btn('設定'))
  await click(a, '.neo-settings nav button', '關於 I-Harness')
  assert(await ui(a, "document.querySelector('.neo-settings').textContent.includes('Electron')"))
  await click(a, by('返回會話'))
  await click(a, btn('專案'))
  await manageProjects(a)
  // Keep the archive check above scoped to the two seeded sessions.
  await newChatAtPrimary(a, peer, () => pressRail(a, '新增會話'))
  assert.equal(
    await ui(a, "document.querySelector('.navigation-rail [aria-current=page]')?.ariaLabel"),
    '首頁',
  )
  assert.equal(await opened(a), false)
  await newChatAtPrimary(a, peer, () => click(a, btn('新增會話')))
  await click(a, btn('首頁'))
  await until(() => opened(a), 'pinned workspace')
  await selectConversation(a, 'folder-a')
  assert.equal(await ui(a, 'document.querySelector(".neo-conversation textarea").value'), draft)
  await input(a, '.neo-conversation textarea', '')
  assert.equal(peer.calls.length, 0)
  await pressRail(a, '設定')
  await until(async () => !(await opened(a)), 'settings temporarily covers pinned project tree')
  await pressRail(a, '首頁')
  await until(() => opened(a), 'home restored pinned project tree')
  await click(a, by('開啟工作區'))
  await until(
    () =>
      ui(
        a,
        "document.querySelector('.neo-session-folder,.neo-empty-title')?.textContent.includes('folder-b') && !!document.querySelector('.neo-conversation textarea:enabled')",
      ),
    'same renderer, second workspace',
  )
  assert.equal(await ui(a, 'document.querySelector(".neo-conversation textarea").value'), '')
  await click(a, btn('設定'))
  await click(a, '.neo-settings nav button', '專案與工作區')
  await until(
    () => ui(a, "document.querySelectorAll('.neo-settings .project-row').length===4"),
    'same catalog in settings',
  )
  assert.equal(
    await ui(a, "document.querySelector('.neo-settings').textContent.includes('目前工作區')"),
    false,
  )
  await captureNavigation(a, 'workspace-management')
  const libraryShape = () =>
    ui(
      a,
      `(() => {
    const library=document.querySelector('.project-library')
    const computed=(element)=> {
      const s=getComputedStyle(element)
      return [s.fontSize,s.backgroundColor,s.height,s.padding,s.borderRadius]
    }
    return {
      title:library.querySelector('h1').textContent,
      rows:[...library.querySelectorAll('.project-record')].map(row=>row.dataset.projectId),
      layout:['h1','.project-row','.project-title','.project-search','.project-primary','.project-action'].map(s=>computed(library.querySelector(s)))
    }
  })()`,
    )
  await click(a, '.project-columns button', '名稱')
  await input(a, '.project-search input', '共同')
  await until(() => ui(a, "document.querySelectorAll('.project-row').length===1"), 'filtered in settings')
  const embedded = await libraryShape()
  assert.equal(embedded.title, '專案')
  await click(a, btn('專案'))
  await until(
    () =>
      ui(
        a,
        "!document.querySelector('.neo-settings') && document.querySelector('.project-search input')?.value==='共同'",
      ),
    'project page retained search',
  )
  assert.deepEqual(await libraryShape(), embedded)
  await input(a, '.project-search input', '')
  await until(() => ui(a, "document.querySelectorAll('.project-row').length===4"), 'full catalog')
  await click(a, '.project-columns button', '已更新')
  await click(a, by('返回會話'))
  await until(
    () => ui(a, "document.querySelectorAll('.neo-nav-folder [data-session-id=reference]').length===2"),
    'shared membership',
  )
  await selectConversation(a, 'folder-a')
  await until(
    () =>
      ui(
        a,
        "document.querySelectorAll('.neo-nav-folder .neo-nav-sessions [data-session-id=reference]').length===2",
      ),
    'two expanded workspaces with the same session id',
  )
  assert.equal(BrowserWindow.getAllWindows().length, 1)
  assert.equal(a.webContents.id, webId)
  assert.equal(loads, 0)
  assert.equal(await ui(a, 'document.querySelector(".neo-conversation textarea").value'), '')
  await captureNavigation(a, 'multiple-workspaces')
  const references = await verifyReferenceDraft(a, peer)
  choice = null
  await click(a, by('開啟工作區'))
  await until(() => picks === 3, 'cancelled native folder choice')
  assert.equal(BrowserWindow.getAllWindows().length, 1)
  const cfg = await ui(a, "window.neo.request('bootstrap')")
  assert.equal(cfg.workspace.endsWith('folder-a'), true)
  a.setSize(780, 670)
  await until(async () => !(await opened(a)), 'narrow navigation')
  await click(a, btn('首頁'))
  await until(() => opened(a), 'narrow drawer opened')
  const geometry = await ui(
    a,
    "({rail:document.querySelector('.navigation-rail').getBoundingClientRect().right,drawer:document.querySelector('#navigation-sidebar').getBoundingClientRect().left,main:document.querySelector('.neo-workspace').getBoundingClientRect().left})",
  )
  assert(geometry.drawer >= geometry.rail && Math.abs(geometry.drawer - geometry.main) < 10)
  await pressRail(a, '設定')
  await until(
    () => ui(a, "!!document.querySelector('.neo-settings select')"),
    'narrow drawer allowed settings',
  )
  await pressRail(a, '搜尋會話')
  await until(() => ui(a, 'document.activeElement?.type==="search"'), 'narrow search focus')
  await pressRail(a, '首頁')
  await until(
    () => ui(a, '!!document.querySelector(".neo-conversation textarea")?.offsetWidth'),
    'narrow home returned to composer',
  )
  assert.equal(await opened(a), false)
  assert.equal(await ui(a, 'document.querySelector(".neo-conversation textarea").value'), '')
  assert.equal(await width(a), 48)
  await click(a, btn('搜尋會話'))
  const field = by('搜尋對話原文或會話 ID')
  await until(() => ui(a, '!!document.querySelector(' + JSON.stringify(field) + ')'), 'targeted search input')
  await input(a, field, '索引[跨區]🧪')
  await until(
    () => ui(a, "document.querySelector('.neo-search-footer')?.textContent.includes('找不到符合')"),
    'foreign text absent in current workspace',
  )
  await ui(
    a,
    "{const s=document.querySelector('[aria-label=搜尋範圍]');s.value='project';s.dispatchEvent(new Event('change',{bubbles:true}));}",
  )
  await until(
    () => ui(a, "document.querySelector('[data-hit] mark')?.textContent==='索引[跨區]🧪'"),
    'matched original CLI reply',
  )
  assert.equal(BrowserWindow.getAllWindows().length, 1)
  assert(await ui(a, "document.querySelector('[data-hit]').textContent.includes('第二工作區題目')"))
  assert(
    await ui(
      a,
      "{const h=document.querySelector('[data-hit]'), box=k=>h.querySelector(k).getBoundingClientRect(); getComputedStyle(h).display==='grid' && box('.neo-hit-text').top>=box('.neo-hit-location').bottom && box('.neo-hit-origin').top>=box('.neo-hit-text').bottom && h.querySelector('.neo-hit-origin code').title.length>63 && h.querySelector('.neo-hit-origin').textContent.includes('folder-b')}",
    ),
  )
  await click(a, '[data-hit]')
  const target = a
  await until(
    () => ui(target, "document.querySelector('[data-search-target=true]')?.dataset.rowId==='message:3'"),
    'verified historical message centered',
  )
  assert(
    await ui(
      target,
      "document.querySelector('[data-search-target=true]').textContent.includes('真實 CLI 回覆')",
    ),
  )
  await click(target, by('較後片段'))
  await click(target, '.neo-search-history header button', '回到命中處')
  await until(
    () => ui(target, "document.querySelector('[data-search-target=true]')?.dataset.rowId==='message:3'"),
    'returned to original hit',
  )
  await captureNavigation(target, 'history-search-hit')
  await click(target, '.neo-search-history header button', '回到最新內容')
  await until(
    () =>
      ui(
        target,
        "!document.querySelector('.neo-search-history') && document.querySelector('.timeline')?.textContent.includes('later-37')",
      ),
    'returned to latest actual answer',
  ).catch(async (error) => {
    const state = await ui(target, `(() => {
      const timeline = document.querySelector('.timeline')
      return JSON.stringify({ historical: !!document.querySelector('.neo-search-history'),
        top: timeline?.scrollTop, height: timeline?.clientHeight, scroll: timeline?.scrollHeight,
        lastVisible: timeline?.innerText.slice(-130), latestButton: !!document.querySelector('.timeline-latest'),
        selected: document.querySelector('.neo-nav-sessions [aria-current=page]')?.dataset.sessionId,
        issue: document.querySelector('[role=alert]')?.textContent.slice(0, 150) })
    })()`)
    throw Error(error.message + ' ' + state)
  })
  await selectConversation(a, 'folder-a')
  assert.equal(await ui(a, 'document.querySelector(".neo-conversation textarea").value'), '')
  assert.equal(loads, 0)
  assert.equal(a.webContents.id, webId)
  assert.equal(BrowserWindow.getAllWindows().length, 1)
  const stream = await verifyStreamingNavigation(a, peer)
  const reloads = loads
  const pending = await verifyPendingNavigation(a, peer)
  assert.equal(loads, reloads)
  assert.equal(BrowserWindow.getAllWindows().length, 1)
  assert.equal(a.webContents.id, webId)
  await fs.writeFile(
    resultFile,
    JSON.stringify({
      keys,
      railWidth: 48,
      directPageSwitch: true,
      searchFocusRestored: true,
      stream,
      pending,
      groupedFolders: 2,
      switchedPrimary: true,
      archivedAndRestored: true,
      draftRestored: true,
      references,
      sameWindow: true,
      historicalHit: 3,
      singleRenderer: true,
      simultaneousWorkspaces: true,
      foregroundGranted: a.isFocused(),
      narrow: geometry,
    }),
  )
}
let first = true,
  peer
app.on('browser-window-created', (_event, win) => {
  win.setSkipTaskbar(true)
  win.show = () => win.showInactive()
  if (!first) return
  first = false
  win.webContents.once('did-finish-load', () =>
    run(win, peer)
      .catch(async (error) => {
        process.exitCode = 1
        console.error(error.stack)
        await fs.writeFile(resultFile + '.error', error.stack)
      })
      .finally(async () => {
        await peer.close()
        app.quit()
      }),
  )
})
import('./local-model-server.mjs')
  .then(async ({ startLocalModels }) => {
    peer = await startLocalModels({
      handleTool: ({ body, result }) => {
        const prompt = body.messages.findLast((m) => m.role === 'user')?.content ?? ''
        if (prompt.includes('驗收問題草稿')) {
          if (!result) return { tool: 'tool_search', id: 'find', args: { names: ['ask_user_questions'] } }
          if (result.id === 'find')
            return {
              tool: 'ask_user_questions',
              id: 'choose',
              args: {
                questions: [
                  { id: 'a', label: '分類', question: '使用哪一類？' },
                  { id: 'b', label: '說明', question: '要補充什麼？' },
                ],
              },
            }
          assert(result.content.includes('原會話的草稿') && result.content.includes('第二題'))
          return { text: '問題驗收完成' }
        }
        if (prompt.includes('驗收待審提示')) {
          if (!result) return { tool: 'read_file', id: 'request', args: { path: 'README.md' } }
          assert.match(result.content, /TOOL_APPROVAL_DENIED/)
          return { text: '待審驗收完成' }
        }
        return { text: 'navigation-stream-marker' }
      },
    })
    process.env.IH_NEO_BASE_URL = peer.baseUrl
    require(process.env.IH_NEO_NAV_MAIN)
  })
  .catch(async (error) => {
    await fs.writeFile(resultFile + '.error', error.stack)
    app.exit(1)
  })
