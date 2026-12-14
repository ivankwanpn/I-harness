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
dialog.showOpenDialog = async () => {
  picks++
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
    const loaded = new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
    win.reload()
    await loaded
    await until(streaming, 'renderer reload reattached to the same live turn')
    assert.equal(await ui(win, 'document.querySelector(".neo-conversation textarea").value'), draft)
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
  return { modelRequests: peer.calls.length, terminalRecords: 1, draftPreserved: true }
}
async function run(a, peer) {
  const rail = '.navigation-rail'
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
  assert.deepEqual(keys, ['首頁', '新增會話', '專案', '搜尋會話','擴充管理','用量統計','切換深淺色','設定'])
  await captureNavigation(a, 'collapsed-navigation')
  const draft = 'draft belongs to folder A'
  await input(a, '.neo-conversation textarea', draft)
  await pressRail(a, '設定')
  await until(() => ui(a, '!!document.querySelector(".neo-settings select")'), 'general settings')
  await captureNavigation(a, 'navigation-settings')
  await pressRail(a, '專案')
  await until(() => ui(a, '!!document.querySelector(".neo-setting-path")'), 'direct switch to projects')
  await captureNavigation(a, 'navigation-projects')
  await pressRail(a, '新增會話')
  await until(
    () => ui(a, '!!document.querySelector(".neo-picker[aria-modal=true]")'),
    'new conversation dialog',
  )
  await click(a, by('關閉新增對話'))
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
  await click(a, btn('新增會話'))
  await click(a, by('關閉新增對話'))
  await click(a, btn('設定'))
  await click(a, '.neo-settings nav button', '關於 I-Harness')
  assert(await ui(a, "document.querySelector('.neo-settings').textContent.includes('Electron')"))
  await click(a, by('返回會話'))
  await click(a, btn('專案'))
  await click(a, '.neo-setting-actions button', '建立專案並加入')
  await input(a, '#neo-project-name', '共同專案')
  await click(a, '.neo-project-form button', '儲存')
  await until(
    () =>
      ui(
        a,
        "[...document.querySelectorAll('.neo-setting-row option:checked')].some(x=>x.textContent==='共同專案')",
      ),
    'saved group',
  )
  await click(a, by('返回會話'))
  await click(a, btn('首頁'))
  await until(() => opened(a), 'pinned workspace')
  await pressRail(a, '設定')
  await until(async () => !(await opened(a)), 'settings temporarily covers pinned project tree')
  await pressRail(a, '首頁')
  await until(() => opened(a), 'home restored pinned project tree')
  await click(a, by('開啟工作區'))
  const b = await until(
    () => BrowserWindow.getAllWindows().find((w) => w.id !== a.id),
    'second native window',
  )
  await until(() => ui(b, "!!document.querySelector('.neo-nav-sessions button')"), 'second renderer')
  assert.equal(await ui(b, 'document.querySelector("textarea").value'), '')
  await click(b, btn('專案'))
  await until(
    () =>
      ui(
        b,
        "[...document.querySelectorAll('[aria-label=所屬專案]:enabled option')].some(o=>o.textContent==='共同專案')",
      ),
    'registered second folder with current catalog',
  )
  await ui(
    b,
    "{const s=document.querySelector('[aria-label=所屬專案]');s.value=[...s.options].find(o=>o.textContent==='共同專案').value;s.dispatchEvent(new Event('change',{bubbles:true}));}",
  )
  await until(
    () => ui(a, "document.querySelector('.neo-nav-group')?.querySelectorAll('.neo-nav-folder').length===2"),
    'cross-window membership',
  )
  // Windows grants foreground activation to the user, and may decline it for a background test process.
  // Observe the targeted native focus call while still invoking the original Electron operation.
  const nativeFocus = a.focus.bind(a)
  let focusRequests = 0
  a.focus = () => {
    focusRequests++
    return nativeFocus()
  }
  await click(b, by('返回會話'))
  await click(b, by('開啟工作區 folder-a'))
  await until(() => focusRequests === 1, 'requested focus on original native workspace')
  assert.equal(BrowserWindow.getAllWindows().length, 2)
  assert.equal(await ui(a, 'document.querySelector("textarea").value'), draft)
  b.close()
  await until(() => BrowserWindow.getAllWindows().length === 1, 'closed second window')
  choice = null
  await click(a, by('開啟工作區'))
  await until(() => picks === 2, 'cancelled native folder choice')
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
    'narrow home returned to draft',
  )
  assert.equal(await opened(a), false)
  assert.equal(await ui(a, 'document.querySelector(".neo-conversation textarea").value'), draft)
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
  const target = await until(
    () => BrowserWindow.getAllWindows().find((w) => w.id !== a.id),
    'explicit result opens bound workspace',
  )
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
  )
  assert.equal(await ui(a, 'document.querySelector("textarea").value'), draft)
  target.close()
  const stream = await verifyStreamingNavigation(a, peer)
  await fs.writeFile(
    resultFile,
    JSON.stringify({
      keys,
      railWidth: 48,
      directPageSwitch: true,
      searchFocusRestored: true,
      stream,
      groupedFolders: 2,
      draftPreserved: true,
      focusReused: true,
      historicalHit: 3,
      foreignWindowOpenedOnSelection: true,
      foregroundGranted: a.isFocused(),
      narrow: geometry,
    }),
  )
}
let first = true,
  peer
app.on('browser-window-created', (_event, win) => {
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
    peer = await startLocalModels({ handleTool: () => ({ text: 'navigation-stream-marker' }) })
    process.env.IH_NEO_BASE_URL = peer.baseUrl
    require(process.env.IH_NEO_NAV_MAIN)
  })
  .catch(async (error) => {
    await fs.writeFile(resultFile + '.error', error.stack)
    app.exit(1)
  })
