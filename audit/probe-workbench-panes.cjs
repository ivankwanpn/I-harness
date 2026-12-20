// Exercise the shipping renderer, preload, main process and worker in a fresh Desktop profile.
const { app } = require('electron')
const http = require('node:http')
const fs = require('node:fs/promises')
const path = require('node:path')
const assert = require('node:assert/strict')
const captureHighlight = require('./capture-highlight.cjs')
const { once } = require('node:events')
const { appendFileSync, writeFileSync } = require('node:fs')
// Delay the display's acknowledgement on the local test transport. Input and process output continue normally.
const childProcesses = require('node:child_process'),
  nativeFork = childProcesses.fork
let holdDisplay = false,
  recoveries = 0,
  delayedAcknowledgements = 0,
  releaseDisplay = () => {}
let terminalResizes = 0
let ownedWorker
let repeatedQuit = false
const contents = new Set()
app.on('web-contents-created', (_event, wc) => {
  const id = wc.id
  contents.add(id)
  wc.once('destroyed', () => {
    contents.delete(id)
    trace('Destroyed WebContents ' + id)
  })
})
childProcesses.fork = function (file, ...args) {
  const child = nativeFork.call(this, file, ...args)
  if (path.basename(file) !== 'worker.mjs') return child
  ownedWorker = child
  trace('Native host PID ' + child.pid + ', Electron PID ' + process.pid)
  let shutdownRequest
  child.on('disconnect', () => trace('Host IPC disconnected'))
  child.on('message', (m) => {
    if (shutdownRequest && m.id === shutdownRequest)
      trace('Host shutdown reply ' + JSON.stringify({ ok: m.ok, code: m.error?.code }))
  })
  child.once('exit', (code, signal) => trace('Host native exit ' + JSON.stringify({ code, signal })))
  const send = child.send.bind(child),
    held = []
  child.send = function (message, ...rest) {
    if (message.kind === 'shutdown' && !repeatedQuit) {
      shutdownRequest = message.id
      repeatedQuit = true
      setImmediate(() => {
        trace('Second quit request before the host receives shutdown')
        app.quit()
        trace('Second app.quit returned; sending host shutdown')
        send(message, ...rest)
        trace('Host shutdown command sent')
      })
      return true
    }
    if (message.kind === 'terminal/resize') terminalResizes++
    if (holdDisplay && message.kind === 'terminal/ack') {
      held.push([message, ...rest])
      delayedAcknowledgements++
      return true
    }
    return send(message, ...rest)
  }
  releaseDisplay = () => {
    holdDisplay = false
    for (const args of held.splice(0)) send(...args)
  }
  child.on('message', (message) => {
    if (holdDisplay && message.event?.type === 'terminal/resync') {
      recoveries++
      releaseDisplay()
    }
  })
  return child
}
const trace = (line) =>
  appendFileSync(process.env.IH_NEO_PANE_PROBE + '.steps', new Date().toISOString() + ' ' + line + '\n')
process.on('uncaughtExceptionMonitor', (error) => trace(error.stack ?? String(error)))
for (const name of ['before-quit', 'will-quit', 'quit']) app.on(name, () => trace(name))
process.once('exit', (code) => trace('Node exit event ' + code))
app.on('will-quit', () => {
  let workerAlive = false
  if (ownedWorker?.pid)
    try {
      process.kill(ownedWorker.pid, 0)
      workerAlive = true
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  const status = {
    workerAlive,
    workerCode: ownedWorker?.exitCode,
    workerSignal: ownedWorker?.signalCode,
    remainingWebContents: [...contents],
    repeatedQuit,
  }
  writeFileSync(process.env.IH_NEO_PANE_PROBE + '.shutdown', JSON.stringify(status))
  trace('Native owners at will-quit ' + JSON.stringify(status))
})
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(read, description, ms = 13000) {
  trace(description)
  const end = Date.now() + ms
  do {
    const value = await read()
    if (value) return value
    await delay(40)
  } while (Date.now() < end)
  throw Error('Waiting for ' + description)
}
async function run(win) {
  const workspace = process.argv[process.argv.indexOf('--workspace') + 1]
  const wc = win.webContents
  const evalUi = async (fn) => {
    let timer
    try {
      return await Promise.race([
        wc.executeJavaScript(fn),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('Renderer did not answer ' + fn.slice(0, 115))), 5000)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  const button = (label) => '[aria-label="' + label + '"]'
  const click = async (selector, text) => {
    const js =
      '[...document.querySelectorAll(' +
      JSON.stringify(selector) +
      ')].find(e=>!e.disabled&&' +
      (text ? 'e.textContent.trim().startsWith(' + JSON.stringify(text) + ')' : 'true') +
      ')'
    // A file-watch notice can replace the row between two renderer evaluations.
    // Look up and click the current element in the same task and verify the usual resulting UI.
    await until(
      () =>
        evalUi(
          '(()=>{const element=' +
            js +
            ';if(!element||!element.isConnected)return false;element.click();return true})()',
        ),
      text ?? selector,
    )
  }
  const tabs = () =>
    evalUi("[...document.querySelectorAll('.neo-tool-sidebar [role=tab]')].map(t=>t.textContent.trim())")
  const selected = () =>
    evalUi("document.querySelector('.neo-tool-sidebar [role=tab][aria-selected=true]')?.textContent.trim()")
  const launch = (label) => click('.neo-launch-row', label)
  const add = () => click(button('新增分頁'))
  const setAddress = async (url, submit = true) => {
    await evalUi(
      `{const e=document.querySelector('[aria-label="網頁位址"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(url)});e.dispatchEvent(new Event('input',{bubbles:true}));}`,
    )
    if (submit) await wc.executeJavaScript("document.querySelector('.neo-browser-bar').requestSubmit()")
  }
  const requests = []
  let held
  const server = http.createServer((req, res) => {
    requests.push(req.url)
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    if (req.url === '/delayed') {
      held = res
      return
    }
    res.end(
      req.url === '/two'
        ? '<title>Second receipt</title><p>Second</p>'
        : '<title>First receipt</title><a href="/two">Next</a>',
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const guest = () => win.contentView.children.find((v) => v.webContents && v.webContents !== wc)
  try {
    await click(button('展開右側欄'))
    await until(async () => (await selected()) === '新增分頁', 'first new tab')
    trace('Reading launcher geometry')
    assert(
      await evalUi(
        `(async()=>{await document.fonts.load('13px "Neo Panel Inter"');return [...document.fonts].some(f=>f.family.includes('Neo Panel Inter')&&f.status==='loaded')})()`,
      ),
      'bundled Inter font loaded',
    )
    const geometry = await evalUi(`(()=>{
      const q=s=>document.querySelector(s),bar=q('.neo-side-header').getBoundingClientRect(),row=q('.neo-launch-row').getBoundingClientRect(),other=q('.neo-launch-row:nth-child(2)').getBoundingClientRect()
      return {gap:q('.neo-tool-sidebar').getBoundingClientRect().left-q('.neo-conversation').getBoundingClientRect().right,
        bar:bar.height,tab:q('[role="tab"]').getBoundingClientRect().height,row:row.height,rowGap:other.top-row.bottom,innerTop:row.top-bar.bottom,items:[...document.querySelectorAll('.neo-launch-row > span:first-child')].map(e=>e.textContent)}
    })()`)
    assert.deepEqual(geometry.items, ['檢閱', '瀏覽器', '終端機', '開啟檔案'])
    for (const [key, value] of Object.entries({
      gap: 8,
      bar: 48,
      tab: 28,
      row: 41,
      rowGap: 12,
      innerTop: 48,
    }))
      assert(Math.abs(geometry[key] - value) < 1.1, key + ' was ' + geometry[key])
    const reports = process.env.IH_NEO_PANE_PROBE
    if (process.env.IH_NEO_CAPTURE_PANES === '1')
      await fs.writeFile(
        reports + '.png',
        (await wc.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG(),
      )
    await add()
    await until(async () => (await tabs()).length === 2, 'two new tabs')
    await launch('檢閱')
    await until(
      () => evalUi("document.querySelector('.neo-git-status')?.textContent.includes('MM panel.txt')"),
      'Git status shows both the staged and working changes',
    )
    await click('.neo-git-views button', '未暫存')
    await until(
      () => evalUi("document.querySelector('.neo-reviewed-diff')?.textContent.includes('UNSTAGED_LOCAL_MARK')"),
      'the unstaged worktree diff',
    )
    await click('.neo-git-views button', '已暫存')
    await until(
      () => evalUi("document.querySelector('.neo-review')?.textContent.includes('STAGED_REVIEW_MARK')"),
      'the staged revision',
    )
    assert(
      !(await evalUi("document.querySelector('.neo-review').textContent.includes('UNSTAGED_LOCAL_MARK')")),
    )
    assert.deepEqual(await tabs(), ['檢閱', '新增分頁'])
    await click('[role=tab]', '新增分頁')
    assert.deepEqual(
      await evalUi(
        "[...document.querySelectorAll('.neo-launch-row > span:first-child')].map(el=>el.textContent)",
      ),
      ['瀏覽器', '終端機', '開啟檔案'],
    )
    await launch('瀏覽器')
    await until(() => evalUi("!!document.querySelector('.neo-browser-bar')"), 'browser toolbar')
    assert.equal(
      Boolean(guest()),
      false,
      'opening an empty browser tab must leave the native guest unallocated',
    )
    await setAddress(base + '/draft-only', false)
    assert.equal(Boolean(guest()), false, 'editing the address must leave the native guest unallocated')
    await setAddress('not-an-address')
    await until(
      () => evalUi("!!document.querySelector('.neo-manual-browser [role=alert]')"),
      'visible invalid address',
    )
    assert.equal(Boolean(guest()), false, 'a refused address must not allocate a guest')
    assert.equal(requests.length, 0)
    await setAddress(base + '/one')
    const live = await until(() => {
      const v = guest()
      return v?.webContents.getURL() === base + '/one' && v.getVisible() && v
    }, 'native browser first page')
    assert.equal(await live.webContents.executeJavaScript('typeof window.neo'), 'undefined')
    await live.webContents.executeJavaScript("document.querySelector('a').click()", true)
    await until(
      () => live.webContents.getURL() === base + '/two' && !live.webContents.isLoading(),
      'normal link navigation',
    )
    trace(
      'Navigation index=' +
        live.webContents.navigationHistory.getActiveIndex() +
        ' back=' +
        live.webContents.navigationHistory.canGoBack() +
        ' entries=' +
        live.webContents.navigationHistory.length(),
    )
    await click(button('上一個網頁'))
    await until(() => live.webContents.getURL() === base + '/one', 'back')
    await click(button('下一個網頁'))
    await until(() => live.webContents.getURL() === base + '/two', 'forward')
    await click(button('工作台工具'))
    await until(() => !live.getVisible(), 'guest hidden under the workbench menu')
    await wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    await until(() => live.getVisible(), 'guest restored after dismissing the menu')
    await setAddress(base + '/delayed')
    await until(() => held, 'a navigation awaiting its response')
    await add()
    await until(() => !live.getVisible(), 'loading page hidden')
    held.end('<title>Background navigation</title><p>Ready</p>')
    await until(
      () => live.webContents.getTitle() === 'Background navigation',
      'navigation completes while hidden',
    )
    await click('[data-tool-kind=browser] [role=tab]')
    await until(() => live.getVisible(), 'same guest visible after background navigation')
    assert.equal(await evalUi("document.querySelector('[aria-label=網頁位址]').value"), base + '/delayed')
    await click('[data-tool-kind=new] .neo-close-tab')
    await click(button('上一個網頁'))
    await until(() => live.webContents.getURL() === base + '/two', 'back to the original second page')
    await add()
    await until(() => !live.getVisible(), 'guest hidden for a new tab')
    await launch('終端機')
    await until(
      () => evalUi("!!document.querySelector('.neo-terminal-location')"),
      'interactive terminal',
      20000,
    )
    const marker = path.join(workspace, 'manual-pane-pid.txt')
    async function typeLine(line) {
      await evalUi("document.querySelector('.xterm-helper-textarea').focus()")
      await wc.insertText(line)
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    }
    await typeLine("[IO.File]::WriteAllText((Join-Path $pwd 'manual-pane-pid.txt'), [string]$PID)")
    const pid = Number(
      await until(
        () => fs.readFile(marker, 'utf8').catch(() => ''),
        'terminal command actually executed',
        18000,
      ),
    )
    assert(pid > 0)
    holdDisplay = true
    await typeLine("Write-Output 'display-ready'")
    await until(() => delayedAcknowledgements === 1, 'one terminal paint acknowledgement withheld')
    await typeLine(
      "[Console]::WriteLine((('x'*240)+[char]10)*12288);Add-Content -LiteralPath 'single-flood.txt' -Value $PID",
    )
    await until(
      () => evalUi("!!document.querySelector('.neo-terminal-recovered')"),
      'the renderer recovers its own screen from a stalled display',
      30000,
    )
    assert.equal(recoveries, 1)
    assert.equal(delayedAcknowledgements, 1)
    const floodMarker = path.join(workspace, 'single-flood.txt')
    await until(
      async () => (await fs.readFile(floodMarker, 'utf8').catch(() => '')).trim() === String(pid),
      'the shell finishes its single command after display recovery',
      15000,
    )
    await click('[data-tool-kind=browser] [role=tab]')
    await until(() => live.getVisible(), 'same browser after switching')
    assert.equal(live.webContents.getURL(), base + '/two')
    const guestId = live.webContents.id
    await click('.navigation-rail ' + button('設定'))
    await until(() => !live.getVisible(), 'settings hides the native browser')
    await click('.navigation-rail ' + button('搜尋會話'))
    await until(() => evalUi("document.activeElement?.type==='search'"), 'search replaces settings')
    assert.equal(live.getVisible(), false)
    await click('.navigation-rail ' + button('首頁'))
    await until(() => live.getVisible(), 'home restores the native browser')
    assert.equal(live.webContents.id, guestId)
    assert.equal(live.webContents.getURL(), base + '/two')
    await click('[role=tab]', '終端機')
    await until(() => evalUi("!!document.querySelector('.neo-terminal-location')"), 'reattached terminal')
    const painted = () =>
      evalUi('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    await painted()
    const resizesBeforeLeaving = terminalResizes
    await click('.navigation-rail ' + button('設定'))
    await until(
      () => evalUi("document.querySelector('.neo-work-area').hidden"),
      'settings hides the PTY display',
    )
    await painted()
    assert.equal(terminalResizes, resizesBeforeLeaving, 'hiding a terminal must not resize the running PTY')
    await click('.navigation-rail ' + button('首頁'))
    await typeLine("[IO.File]::AppendAllText((Join-Path $pwd 'manual-pane-pid.txt'), ','+[string]$PID)")
    await until(
      async () => (await fs.readFile(marker, 'utf8')) === pid + ',' + pid,
      'same PTY after switching',
    )
    await click(button('關閉標籤 · 終端機'))
    await until(() => {
      try {
        process.kill(pid, 0)
        return false
      } catch {
        return true
      }
    }, 'terminal exited on explicit close')
    await click('[data-tool-kind=browser] [role=tab]')
    await click(button('收合右側欄'))
    await until(() => !live.getVisible(), 'guest hidden with side region')
    await click(button('展開右側欄'))
    await until(() => live.getVisible(), 'same session selected after reopening')
    await add()
    await launch('開啟檔案')
    await click('.neo-file-row', 'panel.txt')
    await until(
      () =>
        evalUi(
          "document.querySelector('[aria-label=檔案內容]')?.textContent.includes('UNSTAGED_LOCAL_MARK')",
        ),
      'actual workspace file',
    )
    assert(!(await tabs()).includes('新增分頁'))
    const symbol = 'paneSearchSymbol'
    const sourcePath = path.join(workspace, 'search-proof.js'),
      movedPath = path.join(workspace, 'search-stale.js')
    await fs.writeFile(sourcePath, '// 🦊\r\nexport const ' + symbol + ' = 23\n')
    await fs.writeFile(movedPath, '// stale\n' + symbol + '()\n')
    await click('.neo-file-search-modes button', '內容')
    await evalUi(
      "{const e=document.querySelector('[aria-label=搜尋檔案內容]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'paneSearchSymbol');e.dispatchEvent(new Event('input',{bubbles:true}))}",
    )
    await click(button('執行內容搜尋'))
    await until(
      () => evalUi("document.querySelectorAll('[data-source-hit]').length===2"),
      'two source lines without a filename',
    )
    await click('[data-source-hit]', 'search-proof.js')
    await until(
      () =>
        evalUi(
          "document.querySelector('[aria-label=檔案內容] mark')?.textContent==='paneSearchSymbol' && document.querySelector('.neo-source-detail')?.textContent.includes('第 2 行')",
        ),
      'verified versioned search selection',
    )
    assert(
      (
        await evalUi("document.querySelector('[data-source-hit][aria-current=location]')?.textContent")
      ).includes('search-proof.js'),
    )
    if (process.env.IH_NEO_SOURCE_CAPTURE) {
      await captureHighlight(
        win,
        evalUi,
        until,
        '[aria-label=檔案內容] mark',
        process.env.IH_NEO_SOURCE_CAPTURE,
      )
    }
    await fs.writeFile(movedPath, 'a different newer file\n')
    await click('[data-source-hit]', 'search-stale.js')
    await until(
      () =>
        evalUi(
          "document.querySelector('.neo-file-preview [role=alert]')?.textContent.includes('FILE_CHANGED')",
        ),
      'a stale hit cannot jump silently into a changed file',
    )
    await click('[data-source-hit]', 'search-proof.js')
    await until(
      () => evalUi("document.querySelector('[aria-label=檔案內容] mark')?.textContent==='paneSearchSymbol'"),
      'the original hit is still available',
    )
    await fs.writeFile(sourcePath, 'replacement contents\n')
    await click('[data-source-hit]', 'search-proof.js')
    await until(
      () =>
        evalUi(
          "document.querySelector('.neo-file-preview [role=alert]')?.textContent.includes('FILE_CHANGED')",
        ),
      'reselecting the same open result rechecks its version',
    )
    await click(button('重新讀取檔案'))
    await until(
      () =>
        evalUi(
          "document.querySelector('[aria-label=檔案內容]')?.textContent==='replacement contents\\n' && !document.querySelector('[aria-label=檔案內容] mark')",
        ),
      'refresh explicitly opens the new version at the beginning',
    )
    await click('[data-tool-kind=browser] [role=tab]')
    await click('[data-tool-kind=browser] .neo-close-tab')
    await until(() => !guest(), 'closed native guest')
    await add()
    assert(!(await evalUi("document.querySelector('.neo-recent-tabs')?.textContent.includes('終端機')")))
    await click('.neo-recent-tab', 'Second receipt')
    await until(
      () =>
        guest() && guest() !== live && guest().webContents.getURL() === base + '/two' && guest().getVisible(),
      'explicit recently closed page restored at its address',
    )
    return {
      geometry,
      pid,
      sameTerminalPid: true,
      guestHadNoWorkbenchBridge: true,
      backForward: true,
      retainedBrowser: true,
      restoredPage: true,
      displayRecoveredWithoutInputReplay: recoveries === 1,
      guestsBeforeNavigation: 0,
      hiddenNavigationCompleted: true,
      filesFromWorkspace: true,
      versionedContentHit: true,
      staleContentHitRejected: true,
      requests: requests.filter((x) => x === '/one' || x === '/two'),
    }
  } finally {
    releaseDisplay()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}
app.on('browser-window-created', (_event, win) => {
  win.show = () => win.showInactive()
  trace('BrowserWindow created')
  win.on('close', () => trace('Window closing'))
  win.on('closed', () => trace('Window closed'))
  win.setSkipTaskbar(true)
  win.webContents.setBackgroundThrottling(false)
  if (!process.env.IH_NEO_SOURCE_CAPTURE) {
    win.once('show', () => {
      setImmediate(() => {
        if (!win.isDestroyed()) win.hide()
      })
    })
  }
  win.webContents.once('did-finish-load', () => {
    setImmediate(async () => {
      try {
        trace('Renderer loaded')
        win.setContentSize(1280, 800)
        const result = await run(win)
        await fs.writeFile(process.env.IH_NEO_PANE_PROBE, JSON.stringify(result, null, 2))
      } catch (error) {
        trace(String(error.stack ?? error))
        console.error(error)
        process.exitCode = 1
      } finally {
        if (process.env.IH_NEO_CLOSE_VIA_WINDOW === '1') {
          trace('Closing the last native window')
          win.close()
        } else {
          trace('Requesting application shutdown')
          app.quit()
        }
      }
    })
  })
})
trace('Loading Desktop main')
require(process.env.IH_NEO_PANE_MAIN)
