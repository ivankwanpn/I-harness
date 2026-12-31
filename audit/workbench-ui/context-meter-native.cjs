// Native Electron entry for the runner. The same file preloads the audit's
// loopback-only socket policy into the separately spawned Node worker.
const assert = require('node:assert/strict')
const { hash } = require('node:crypto')
const { appendFileSync } = require('node:fs')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')

const folder = process.env.IH_NEO_QA_FOLDER
const phase = process.env.IH_NEO_QA_PHASE
const mode = process.env.IH_NEO_QA_MODE
const port = Number(process.env.IH_NEO_QA_PORT)
const workspace = folder && path.join(folder, 'workspace')
const rendererMain = process.env.IH_NEO_QA_MAIN
const write = (name, data) => fs.writeFile(path.join(folder, name), data)
const readJson = async (name) => JSON.parse(await fs.readFile(path.join(folder, name), 'utf8'))

function guardWorkerSockets() {
  assert.ok(folder && Number.isInteger(port) && port > 0)
  const { Socket } = require('node:net')
  const connect = Socket.prototype.connect
  Socket.prototype.connect = function (...args) {
    const [first, host] = Array.isArray(args[0]) ? args[0] : args
    const address = first && typeof first === 'object' ? first : { port: first, host }
    const allowed = address.host === '127.0.0.1' && Number(address.port) === port && !address.path
    appendFileSync(path.join(folder, 'worker-network.log'), allowed ? 'loopback\n' : 'blocked\n')
    if (!allowed) throw Error('Context meter audit permits only the synthetic loopback peer')
    return Reflect.apply(connect, this, args)
  }
}

async function seed(fixture) {
  guardWorkerSockets()
  const { localWorkspace, withResource } = await import('@ih-neo/local-session')
  const { commitLogJournal } = await import('@ih-neo/commit-log-journal')
  return withResource(await localWorkspace(workspace), async (local) =>
    withResource(await local.location(fixture.session).writer(false), async (log) => {
      const journal = commitLogJournal(log)
      const unsubscribe = journal.subscribe(() => {})
      try {
        const inputId = 'synthetic-history'
        await journal.append(0, { type: 'input/admitted', inputId, text: fixture.history[0].content })
        const start = await journal.append(1, { type: 'turn/start', inputId })
        await journal.append(2, {
          type: 'turn/end',
          inputId,
          start: start.revision,
          answer: fixture.history[1].content,
        })
        return { completedHistoryTurns: 1, messages: fixture.history.length }
      } finally {
        unsubscribe()
      }
    }),
  )
}

const composer = '.session-composer'
const editor = composer + ' textarea'
const turnSend = composer + ' button[aria-label="送出訊息"]'
const ring = composer + ' button[aria-label^="上下文用量"]'
const closeTab = 'aside [data-tool-kind="context"] .neo-close-tab'
const contextPanel = 'aside[aria-label="工作台右側欄"] [role="tabpanel"] .neo-session-context'
const meterSection = 'section[aria-label="模型輸入分項"]'
// The session statistics use a separate disclosure in the same panel.
const meterDetails = `${contextPanel} details.neo-context-details:has(${meterSection})`
const meter = `${meterDetails}[open] ${meterSection}`
const components = {
  system: '系統與專案指令',
  toolSchemas: '工具定義',
  visibleText: '可見訊息文字',
  toolArguments: '工具參數',
  toolResults: '工具結果',
  replayedReasoning: '帶入的推理資料',
  opaqueContinuation: '供應商專用續接資料',
  images: '圖片',
  otherInput: '其他輸入',
  framing: '協議格式',
}
const usageLabels = { input: '輸入', cacheRead: '快取命中', cacheMiss: '未命中', output: '輸出' }

async function seen(read, label, timeout = 12_000) {
  const deadline = Date.now() + timeout
  do {
    const value = await read()
    if (value) return value
    await pause(50)
  } while (Date.now() < deadline)
  throw Error('Timed out waiting for ' + label)
}

function renderer(win) {
  const wc = win.webContents
  const ui = (fn, ...args) => wc.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const usable = (selector) =>
    ui((sel) => {
      const node = document.querySelector(sel)
      return Boolean(node?.getClientRects().length && !node.disabled)
    }, selector)
  const click = async (selector) => {
    const point = await seen(
      () =>
        ui((sel) => {
          const node = document.querySelector(sel)
          if (!node?.getClientRects().length || node.disabled) return null
          node.scrollIntoView({ block: 'nearest', inline: 'nearest' })
          const r = node.getBoundingClientRect()
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
        }, selector),
      selector,
    )
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      ...point,
      button: 'left',
      clickCount: 1,
    })
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      ...point,
      button: 'left',
      clickCount: 1,
    })
  }
  const attach = async (file) => {
    const { root } = await wc.debugger.sendCommand('DOM.getDocument')
    const { nodeId } = await wc.debugger.sendCommand('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: composer + ' input[type="file"]',
    })
    assert.ok(nodeId, 'Chromium must find the composer file input')
    await wc.debugger.sendCommand('DOM.setFileInputFiles', { nodeId, files: [file] })
  }
  const snapshot = () =>
    ui((selector) => {
      const section = document.querySelector(selector)
      if (!section?.getClientRects().length) return null
      if (!section.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return null
      const lists = [...section.querySelectorAll('dl')].map((list) => ({
        label: list.getAttribute('aria-label'),
        cells: [...list.children].map((node) => [node.tagName, node.innerText.trim()]),
      }))
      return {
        text: section.innerText,
        draft: section.querySelector('[data-draft-size]')?.innerText ?? null,
        comparison: section.querySelector('[data-estimate-error]')?.innerText ?? null,
        lists,
      }
    }, meter)
  const replyVisible = (answer) =>
    ui(
      (answer) =>
        [...document.querySelectorAll('.timeline .timeline-assistant')].some(
          (node) => node.getClientRects().length && node.innerText.includes(answer),
        ),
      answer,
    )
  return { ui, usable, click, attach, snapshot, replyVisible }
}

const number = '([0-9]+(?:[,\\u00a0\\u202f][0-9]{3})*)'
function count(value) {
  assert.match(value, new RegExp('^' + number + '$'))
  const parsed = Number(value.replace(/[,\u00a0\u202f]/g, ''))
  assert.ok(Number.isSafeInteger(parsed))
  return parsed
}
function pairs(snapshot, label) {
  const lists = snapshot.lists.filter((list) => list.label === label)
  assert.equal(lists.length, 1, 'Exactly one definition list for ' + (label ?? 'the protocol estimates'))
  const cells = lists[0].cells
  assert.equal(cells.length % 2, 0)
  const entries = []
  for (let i = 0; i < cells.length; i += 2) {
    assert.equal(cells[i][0], 'DT')
    assert.equal(cells[i + 1][0], 'DD')
    entries.push([cells[i][1], cells[i + 1][1]])
  }
  const rows = Object.fromEntries(entries)
  assert.equal(Object.keys(rows).length, entries.length, 'Rows must have unique labels')
  return rows
}

function labeledCounts(rows, labels) {
  assert.deepEqual(Object.keys(rows).sort(), Object.values(labels).sort())
  return Object.fromEntries(Object.entries(labels).map(([key, label]) => [key, count(rows[label])]))
}

function estimated(snapshot, expected, wire) {
  const rows = pairs(snapshot, '訊息來源大小')
  assert.deepEqual(Object.keys(rows).sort(), ['已帶入歷史', '目前回合'].sort())
  const source = (label) => {
    const matched = rows[label].match(new RegExp('^' + number + ' 則 · ' + number + ' bytes$'))
    assert.ok(matched, label + ' must show separate message and JSON byte counts')
    return { messages: count(matched[1]), bytes: count(matched[2]) }
  }
  const sources = { history: source('已帶入歷史'), current: source('目前回合') }
  assert.deepEqual(sources, expected.sources, 'Compare each source against the independent fixture JSON')
  const body = snapshot.text.match(new RegExp('序列化 HTTP 本文 ' + number + ' bytes'))
  assert.ok(body, 'Meter must show serialized HTTP bytes')
  const bodyBytes = count(body[1])
  assert.equal(bodyBytes, wire.bytes, 'Meter bytes must match the actual HTTP request')
  const detail = labeledCounts(pairs(snapshot, null), components)
  for (const bucket of ['system', 'toolSchemas', 'visibleText', 'images', 'framing']) {
    assert.ok(detail[bucket] > 0, bucket + ' must account for exercised native input')
  }
  for (const bucket of ['toolArguments', 'toolResults', 'replayedReasoning', 'opaqueContinuation']) {
    assert.equal(detail[bucket], 0, bucket + ' was absent from the fixture')
  }
  const total = snapshot.text.match(new RegExp('整份輸入估算 ' + number + ' tokens'))
  assert.ok(total, 'A complete estimate is required for this known request')
  const tokens = count(total[1])
  assert.equal(
    tokens,
    Object.values(detail).reduce((sum, value) => sum + value, 0),
  )
  return { sources, bodyBytes, components: detail, tokens }
}

function completed(snapshot, expected, wire) {
  assert.match(snapshot.text, /最近一次已發出請求/)
  assert.equal(snapshot.draft, null, 'Completed panel must drop the submitted draft')
  const estimate = estimated(snapshot, expected, wire)
  const reported = labeledCounts(pairs(snapshot, '供應商實報用量'), usageLabels)
  assert.deepEqual(reported, expected.reported)
  assert.match(snapshot.text, /一筆實際嘗試/)
  const errorTokens = estimate.tokens - reported.input
  const direction = errorTokens === 0 ? 'equal' : errorTokens > 0 ? 'high' : 'low'
  const render =
    direction === 'equal'
      ? /^本筆估算與實報相同。$/
      : new RegExp('^本筆估算' + (direction === 'high' ? '偏高 ' : '偏低 ') + number + ' tokens。$')
  const parsed = snapshot.comparison?.match(render)
  assert.ok(parsed, 'The renderer must state the direction of this request’s estimate')
  if (errorTokens) assert.equal(count(parsed[1]), Math.abs(errorTokens))
  return { ...estimate, reported, comparison: { direction, errorTokens } }
}

async function nativeAcceptance(app, win, fixture) {
  const { ui, usable, click, attach, snapshot, replyVisible } = renderer(win)
  const check = (label) => write(phase + '.phase.txt', label)
  const rendererPath = path.join(path.dirname(rendererMain), '..', 'build', 'index.html')
  // A collapsed disclosure also hides the meter, so check the panel itself for closure.
  const contextClosed = async () => !(await usable(contextPanel)) && !(await snapshot())
  const showMeter = async () => {
    assert.equal(await usable(contextPanel), false, 'Context panel must be closed before clicking the ring')
    await click(ring)
    await click(`${meterDetails}:not([open]) > summary`)
    return seen(snapshot, 'visible context meter in the right sidebar')
  }

  await check('native-bootstrap')
  await seen(() => usable(editor), 'enabled workbench composer', 25_000)
  const boot = await ui(() => window.neo.request('bootstrap'))
  assert.equal(path.relative(workspace, boot.workspace), '')
  assert.equal(path.relative(path.join(folder, 'profile'), app.getPath('userData')), '')
  assert.equal(boot.initialSession, fixture.session)
  assert.equal(boot.profile, fixture.provider)
  assert.equal(boot.model, fixture.model)
  assert.equal(boot.modelConfigured, true)
  assert.equal(boot.build.mode, mode)
  assert.equal(boot.build.packaged, mode === 'portable')
  assert.equal(win.webContents.getURL(), pathToFileURL(rendererPath).href)
  assert.ok(process.versions.chrome)
  const provenance = {
    processId: process.pid,
    chromium: process.versions.chrome,
    rendererSha256: hash('sha256', await fs.readFile(path.join(path.dirname(rendererPath), 'workbench.js'))),
  }
  win.webContents.debugger.attach('1.3')

  if (phase === 'cold') {
    await check('cold-sidebar-reading')
    await seen(() => replyVisible(fixture.answer), 'persisted assistant reply', 20_000)
    assert.equal(await snapshot(), null, 'Cold restart must restore the closed sidebar state')
    await showMeter()
    const panel = await seen(async () => {
      const value = await snapshot()
      return value?.comparison && value
    }, 'persisted estimate comparison and usage')
    return { ...provenance, completed: completed(panel, fixture.expected, await readJson('wire.json')) }
  }

  await check('draft')
  await seen(() => replyVisible(fixture.history[1].content), 'synthetic history replayed in the timeline')
  assert.equal(await snapshot(), null, 'Context sidebar should start closed in the private profile')
  await showMeter()
  await click(editor)
  await win.webContents.insertText(fixture.prompt)
  await seen(async () => (await snapshot())?.draft?.includes('bytes'), 'draft text footprint')
  await attach(path.join(workspace, fixture.image))
  const expected = fixture.expected
  await seen(() => usable('[aria-label^="檢視待送圖片"]'), 'visible attached image in the composer')
  await ui(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
  const draft = await snapshot()
  const textSize = draft.draft.match(new RegExp('尚未送出的文字 ' + number + ' bytes'))
  assert.ok(textSize, 'Draft must show its UTF-8 byte count')
  assert.equal(count(textSize[1]), expected.draft.bytes)
  const match = draft.draft.match(new RegExp('另有 ' + number + ' 張附件（原檔 ' + number + ' bytes）'))
  const draftObserved = {
    bytes: count(textSize[1]),
    attachments: match ? count(match[1]) : null,
    attachmentBytes: match ? count(match[2]) : null,
  }
  const failures = []
  if (
    draftObserved.attachments !== expected.draft.attachments ||
    draftObserved.attachmentBytes !== expected.draft.attachmentBytes
  ) {
    failures.push({ check: 'draft-attachments', expected: expected.draft, observed: draftObserved })
  }
  assert.equal(draft.lists.length, 0, 'A fresh draft has no selected or reported request')
  assert.equal(draft.comparison, null)
  assert.equal(await ui((selector) => document.querySelector(selector).value, editor), fixture.prompt)

  await check('before-provider-reply')
  await seen(() => usable(turnSend), 'image-capable model with a sendable draft')
  await write('allow-send', '')
  await click(turnSend)
  const wire = await seen(
    () =>
      readJson('wire.json').catch((error) => {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
      }),
    'the one loopback request',
  )
  const pending = await seen(async () => {
    const value = await snapshot()
    return value?.text.includes('本次已選擇的請求') && value
  }, 'selected request before any provider output')
  assert.ok(!pending.lists.some((list) => list.label === '供應商實報用量'))
  assert.doesNotMatch(pending.text, /供應商用量|供應商實報/)
  assert.equal(pending.comparison, null, 'There is no estimate error before the receipt')
  assert.equal(await replyVisible(fixture.answer), false)
  const beforeReply = estimated(pending, expected, wire)

  await click(closeTab)
  await seen(contextClosed, 'context sidebar closed before completion')
  await write('release-provider', '')

  await check('completed-sidebar-reading')
  await seen(() => replyVisible(fixture.answer), 'loopback assistant reply', 20_000)
  await seen(
    () => ui((selector) => Boolean(document.querySelector(selector)), turnSend),
    'ordinary composer after completion',
  )
  assert.equal(await snapshot(), null, 'The circle must open the context sidebar after generation')
  await showMeter()
  const finished = await seen(async () => {
    const value = await snapshot()
    return value?.text.includes('最近一次已發出請求') && value
  }, 'completed request in the context meter')
  const reading = completed(finished, expected, wire)
  const { reported, comparison, ...afterEstimate } = reading
  assert.deepEqual(afterEstimate, beforeReply, 'Receipt arrival must preserve the selected estimate')
  await click(closeTab)
  await seen(contextClosed, 'closed sidebar state before full app quit')
  return {
    ...provenance,
    draft: { ...draftObserved, physicalRequests: 0 },
    failures,
    beforeReply: { ...beforeReply, reported: null, comparison: null },
    completed: reading,
  }
}

async function start() {
  assert.ok(folder && ['dev', 'portable'].includes(mode), 'Use check-context-meter-ui.mjs')
  const fixture = await readJson('fixture.json')
  assert.equal(path.relative(workspace, fixture.workspace), '')
  if (phase === 'seed') {
    await write('seed.json', JSON.stringify(await seed(fixture)))
    return
  }

  const { app, session } = require('electron')
  assert.ok(rendererMain && ['turn', 'cold'].includes(phase))
  process.env.NODE_OPTIONS = '--require "' + process.env.IH_NEO_QA_PRELOAD + '"'
  app.setPath('userData', path.join(folder, 'profile'))
  // Electron consumes these switches before loading JS. The product parser owns the remaining argv.
  const switches = JSON.parse(process.env.IH_NEO_QA_CHROMIUM_SWITCHES)
  process.argv = process.argv.filter((arg) => !switches.includes(arg))
  app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest((request, done) => {
      const url = new URL(request.url)
      const allowed =
        !['http:', 'https:', 'ws:', 'wss:', 'ftp:'].includes(url.protocol) ||
        (url.hostname === '127.0.0.1' && url.port === String(port))
      if (!allowed) appendFileSync(path.join(folder, 'renderer-network.log'), 'blocked\n')
      done({ cancel: !allowed })
    })
  })
  app.once('browser-window-created', (_event, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', async () => {
      try {
        const proof = await nativeAcceptance(app, win, fixture)
        await write(phase + '.json', JSON.stringify(proof, null, 2) + '\n')
      } catch (error) {
        const body = await win.webContents
          .executeJavaScript('document.body.innerText.slice(0, 8000)')
          .catch(() => '')
        await write(phase + '.error.txt', String(error.stack) + '\n\n' + body)
      } finally {
        app.quit()
      }
    })
  })
  require(rendererMain)
}

if (!process.versions.electron && phase !== 'seed') {
  guardWorkerSockets()
} else {
  start().catch(async (error) => {
    if (folder) await write(phase + '.error.txt', String(error.stack) + '\n')
    else console.error(error)
    if (process.versions.electron) require('electron').app.quit()
    else process.exitCode = 1
  })
}
