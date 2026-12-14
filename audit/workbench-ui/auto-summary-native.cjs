// Native Electron entry and loopback-only preload for the separate Node worker.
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
const main = process.env.IH_NEO_QA_MAIN
const write = (name, data) => fs.writeFile(path.join(folder, name), data)
const readJson = async (name) => JSON.parse(await fs.readFile(path.join(folder, name), 'utf8'))
const check = (label) => write(phase + '.phase.txt', label)

function guardWorkerSockets() {
  assert.ok(folder && Number.isInteger(port) && port > 0)
  const { Socket } = require('node:net')
  const connect = Socket.prototype.connect
  Socket.prototype.connect = function (...args) {
    const [first, host] = Array.isArray(args[0]) ? args[0] : args
    const address = first && typeof first === 'object' ? first : { port: first, host }
    const allowed = address.host === '127.0.0.1' && Number(address.port) === port && !address.path
    appendFileSync(path.join(folder, 'worker-network.log'), allowed ? 'loopback\n' : 'blocked\n')
    if (!allowed) throw Error('Auto-summary audit permits only the synthetic loopback peer')
    return Reflect.apply(connect, this, args)
  }
}

async function seed(fixture) {
  guardWorkerSockets()
  const { localWorkspace, withResource } = await import('@ih-neo/local-session')
  const { commitLogJournal } = await import('@ih-neo/commit-log-journal')
  const evidence = {}
  for (const [name, data] of Object.entries(fixture.sessions)) {
    assert.equal(path.relative(folder, data.workspace), 'workspace-' + name)
    await withResource(await localWorkspace(data.workspace), async (local) =>
      withResource(await local.location(data.id).writer(false), async (log) => {
        const journal = commitLogJournal(log)
        const unsubscribe = journal.subscribe(() => {})
        try {
          let revision = 0
          for (const { inputId, prompt, answer } of data.turns) {
            const input = await journal.append(revision, { type: 'input/admitted', inputId, text: prompt })
            const start = await journal.append(input.revision, { type: 'turn/start', inputId })
            const end = await journal.append(start.revision, {
              type: 'turn/end',
              inputId,
              start: start.revision,
              answer,
            })
            revision = end.revision
          }
          evidence[name] = { sessionId: data.id, completedTurns: data.turns.length, lastRevision: revision }
        } finally {
          unsubscribe()
        }
      }),
    )
  }
  return evidence
}

const composer = '.session-composer'
const editor = composer + ' textarea'
const send = composer + ' button[aria-label="送出訊息"]'
const ring = composer + ' button[aria-label^="上下文用量"]'
const sidebar = 'aside[aria-label="工作台右側欄"]'
const panel = sidebar + ' [role="tabpanel"]'
const section = panel + ' section[aria-label="背景自動摘要"]'
const history = panel + ' .neo-history-window'
const enable = '啟用自動摘要'
const disable = '停用新的自動摘要'
const restore = '還原上次自動摘要前的選擇'
const originalJob = '查看原摘要工作'
const pendingText = '尚未套用。'
const conflictEvidence = section + ' :is(section, [role="status"])[aria-label="摘要結算證據"]'
const conflictTitle = '模型已回覆 · 供應商用量已回報 · 這次自動摘要未套用'

async function seen(read, label, timeout = 15_000) {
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
  const text = (selector) =>
    ui((sel) => {
      const node = document.querySelector(sel)
      return node?.getClientRects().length ? node.innerText : ''
    }, selector)
  async function focus(selector, label = '') {
    await seen(
      () =>
        ui(
          (sel, label) => {
            const node = [...document.querySelectorAll(sel)].find(
              (element) =>
                element.getClientRects().length && !element.disabled && element.innerText.includes(label),
            )
            node?.focus()
            return node && document.activeElement === node
          },
          selector,
          label,
        ),
      label || selector,
    )
  }
  async function activate(selector, label) {
    // Keep the native activation on the focused button even if the meter above it reflows.
    await focus(selector, label)
    for (const type of ['rawKeyDown', 'keyUp'])
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key: ' ',
        code: 'Space',
        windowsVirtualKeyCode: 32,
      })
  }
  const contains = (selector, phrase) =>
    seen(async () => {
      const value = await text(selector)
      return value.includes(phrase) && value
    }, phrase)
  const reply = (phrase) =>
    seen(
      () =>
        ui(
          (phrase) =>
            [...document.querySelectorAll('.timeline .timeline-assistant')].some(
              (node) => node.getClientRects().length && node.innerText.includes(phrase),
            ),
          phrase,
        ),
      phrase,
    )
  const capture = async (name) => write(name + '.png', (await wc.capturePage()).toPNG())
  return { ui, text, focus, activate, contains, reply, capture }
}

async function acceptance(app, win, fixture, data) {
  const { ui, text, focus, activate, contains, reply, capture } = renderer(win)
  const button = (label) => activate(section + ' button', label)
  const showContext = async () => {
    if (!(await text(section))) await activate(ring)
    await contains(section, '背景自動摘要')
  }
  const request = (kind, params = {}) =>
    ui((kind, params) => window.neo.request(kind, params), kind, { sessionId: data.id, ...params })
  // Use native UI input for automatic-summary controls. The conflict injects only the operator's
  // competing history selection through the same command used by the history selector.
  const status = () => request('context/automatic')
  const context = () => request('model-work/context')
  const selected = async () => (await context()).selected
  async function ask(name) {
    const { prompt, answer } = fixture.turns[name]
    await focus(editor)
    await win.webContents.insertText(prompt)
    await seen(
      () =>
        ui(
          (sel, prompt) => {
            const node = document.querySelector(sel)
            return node && !node.disabled && node.value === prompt
          },
          editor,
          prompt,
        ),
      'composer containing ' + name,
    )
    await write('send-' + name, '')
    await activate(send)
    await reply(answer)
    await seen(
      () => ui((sel) => Boolean(document.querySelector(sel)), send),
      'ordinary composer after ' + name,
    )
    await seen(async () => (await context()).cuts[0]?.label === prompt, 'committed foreground turn ' + name)
  }
  async function localPressure() {
    const detail = await contains(
      history,
      '先前對話預算 ' + fixture.historyBytes.toLocaleString() + ' bytes（啟動時指定）',
    )
    const sizes = detail.match(/歷史訊息 ([\d,]+) \/ ([\d,]+) bytes/)
    assert.ok(sizes, 'Context panel must show the selected and full history bytes')
    const [chosen, full] = sizes.slice(1).map((n) => Number(n.replaceAll(',', '')))
    assert.ok(chosen > 0 && chosen <= fixture.historyBytes && full > fixture.historyBytes)
    return { chosen, full }
  }
  async function applied() {
    const source = await readJson('summary-source.json')
    const panelText = await contains(section, '最近一次 · 已套用 · 涵蓋 ' + source.turns + ' 個已完成回合')
    assert.ok(!panelText.includes(pendingText))
    const { pending, lastSettled, recovery } = await status()
    assert.equal(pending, null)
    assert.equal(lastSettled?.status, 'applied')
    assert.equal(lastSettled.intent.jobId, recovery.jobId)
    assert.equal(lastSettled.intent.evidence.source.sha256, source.sha256)
    assert.equal(lastSettled.intent.pressure.localHistory, true)
    const selection = await selected()
    assert.equal(selection.version, recovery.selectionVersion)
    assert.equal(selection.summary?.key, lastSettled.receipt.summaryKey)
    assert.equal(selection.summary?.text, fixture.summary)
    return { jobId: recovery.jobId, summaryKey: recovery.summaryKey, version: selection.version }
  }
  async function inspectOriginal(original) {
    await button(originalJob)
    await seen(
      () =>
        ui(
          (selector) => Boolean(document.querySelector(selector)),
          sidebar + ' [data-tool-kind="job"] [role="tab"][aria-selected="true"]',
        ),
      'selected original job tab',
    )
    const text = await contains(panel + ' .neo-model-result', fixture.summary)
    assert.equal(text.trim(), fixture.summary)
    const receiptText = await contains(panel, '原始模型')
    assert.ok(receiptText.includes('已完成'))
    assert.ok(receiptText.includes(fixture.model + ' · ' + fixture.provider))
    // A single visible step with no second attempt, including both sides of the cache split.
    const rows = await ui((sel) => {
      const tables = document.querySelectorAll(sel + ' table[aria-label="各步驟的 token 用量"]')
      if (tables.length !== 1 || !tables[0].getClientRects().length) return
      return [...tables[0].rows].map((row) =>
        [...row.cells].map((cell) => cell.getClientRects().length ? cell.innerText.trim() : null),
      )
    }, panel)
    assert.deepEqual(rows, [
      ['步驟', '輸入', '命中', '未命中', '輸出'],
      ['第 1 步', ...[2048, 1536, 512, 25].map((n) => n.toLocaleString())],
    ])
    const job = await request('job', { id: original.jobId })
    assert.equal(job.id, original.jobId)
    assert.equal(job.trigger, 'automatic-summary')
    assert.equal(job.status, 'completed')
    assert.equal(job.result?.summary?.key, original.summaryKey)
    assert.equal(job.usageReceipt?.attempts.length, 1)
    assert.equal(job.usageSteps?.length, 1)
    const [raw] = job.usageReceipt.attempts
    assert.deepEqual([raw.inputTokens, raw.cacheReadTokens, raw.outputTokens], [2048, 1536, 25])
    const [step] = job.usageSteps
    assert.equal(step.step, 1)
    assert.equal(step.attempts.length, 1)
    const [attempt] = step.attempts
    assert.deepEqual(
      [attempt.attempt, attempt.input, attempt.cacheRead, attempt.cacheMiss, attempt.output],
      [1, 2048, 1536, 512, 25],
    )
    return receiptText
  }
  async function inspectConflict() {
    const evidence = await contains(conflictEvidence, conflictTitle)
    assert.ok(evidence.includes('原選擇 v0，下一版 v1，結算時 v1。'))
    const { pending, lastSettled, selectionConflict, jobEvidence } = await status()
    assert.equal(pending, null)
    assert.equal(lastSettled?.status, 'superseded')
    const { wasSelectedAtSuccessor, ...conflictReceipt } = selectionConflict ?? {}
    assert.deepEqual(conflictReceipt, lastSettled.receipt)
    assert.equal(conflictReceipt.kind, 'selection-conflict')
    assert.equal(conflictReceipt.expectedVersion, 0)
    assert.equal(conflictReceipt.successorVersion, 1)
    assert.equal(conflictReceipt.observedVersion, 1)
    assert.equal(conflictReceipt.successorKey, null)
    assert.equal(wasSelectedAtSuccessor, false)
    const source = await readJson('conflict-summary-source.json')
    assert.equal(lastSettled.intent.evidence.source.sha256, source.sha256)
    const { jobId, summaryKey } = conflictReceipt
    assert.equal(lastSettled.intent.jobId, jobId)
    assert.equal(lastSettled.intent.manualSelectionVersion, 0)
    assert.equal(jobEvidence?.id, jobId)
    assert.equal(jobEvidence?.summaryKey, summaryKey)
    assert.equal(jobEvidence?.dispatchRecorded, true)
    assert.equal(jobEvidence?.usageRecorded, true)
    assert.equal(jobEvidence?.attempts, 1)
    assert.equal(jobEvidence?.reported?.input, 2048)
    assert.equal(jobEvidence?.reported?.output, 25)
    const displayedJobId = await ui(
      (selector) => document.querySelector(selector)?.title,
      conflictEvidence + ' code',
    )
    assert.equal(displayedJobId, jobId)
    assert.ok(evidence.includes(jobId.slice(0, 12)))
    const selection = await selected()
    assert.deepEqual(selection, { version: 1, summary: null })
    await seen(
      () =>
        ui(
          async (selector, panelSelector) => {
            const evidence = document.querySelector(selector)
            if (!evidence) return false
            evidence.scrollIntoView({ block: 'center', behavior: 'instant' })
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
            const rect = evidence.getBoundingClientRect()
            const viewport = document.querySelector(panelSelector).getBoundingClientRect()
            const atCenter = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
            return evidence.contains(atCenter) && rect.top >= viewport.top &&
              rect.bottom <= Math.min(innerHeight, viewport.bottom)
          },
          conflictEvidence,
          panel,
        ),
      'settlement evidence within the visible sidebar',
    )
    await capture(phase + '-evidence')
    const jobReceipt = await inspectOriginal({ jobId, summaryKey })
    await capture(phase + '-original-job')
    return {
      settlement: {
        evidence,
        conflictReceipt,
        selection,
        usageAttempts: jobEvidence.attempts,
        reported: jobEvidence.reported,
      },
      jobReceipt,
    }
  }

  await check('native bootstrap and seeded history')
  win.webContents.debugger.attach('1.3')
  await seen(() => ui((sel) => Boolean(document.querySelector(sel)), editor), 'native composer', 25_000)
  const boot = await request('bootstrap')
  assert.equal(path.relative(data.workspace, boot.workspace), '')
  assert.equal(path.relative(path.join(folder, 'profile'), app.getPath('userData')), '')
  assert.equal(boot.initialSession, data.id)
  assert.equal(boot.profile, fixture.provider)
  assert.equal(boot.model, fixture.model)
  assert.equal(boot.modelConfigured, true)
  assert.equal(boot.build.mode, mode)
  assert.equal(boot.build.packaged, mode === 'portable')
  const rendererPath = path.join(path.dirname(main), '..', 'build', 'index.html')
  assert.equal(win.webContents.getURL(), pathToFileURL(rendererPath).href)
  const proof = {
    processId: process.pid,
    rendererSha256: hash('sha256', await fs.readFile(path.join(path.dirname(rendererPath), 'workbench.js'))),
  }
  const cold = phase === 'cold' || phase === 'conflict-cold'
  const resumedTurn = phase === 'conflict-cold' ? 'conflict' : 'concurrent'
  await reply(cold ? fixture.turns[resumedTurn].answer : data.turns.at(-1).answer)
  await seen(
    async () => (await context()).cuts.some(({ inputId }) => inputId === data.turns[0].inputId),
    'seeded original history',
  )
  await showContext()
  if (!cold) {
    const initial = await contains(section, '未啟用。')
    assert.ok(initial.includes('用 ' + fixture.model + ' ' + enable))
    assert.ok(initial.includes('用你選定的模型另發摘要請求') && initial.includes('並記錄用量'))
    assert.equal((await context()).cuts.length, data.turns.length)
    assert.deepEqual(await selected(), { version: 0, summary: null })
  }

  if (phase === 'default') {
    await check('default-off with a normal turn under history pressure')
    await ask('baseline')
    const pressure = await localPressure()
    const text = await contains(section, '未啟用。')
    assert.ok(!text.includes(originalJob) && !text.includes(pendingText))
    const state = await status()
    assert.equal(state.policyVersion, 0)
    assert.equal(state.lastSettled, null)
    assert.equal(state.pending, null)
    await capture('default-off')
    return { ...proof, pressure, text }
  }

  const route = '已啟用 · ' + fixture.provider + ' · ' + fixture.model
  if (phase === 'conflict') {
    await check('selection conflict: dispatch summary and hold the provider response')
    await button(enable)
    await contains(section, route)
    await ask('conflict')
    const pressure = await localPressure()
    await seen(
      () => fs.access(path.join(folder, 'conflict-summary-held')).then(() => true, (error) => {
        if (error.code !== 'ENOENT') throw error
        return false
      }),
      'provider received the summary and is holding its response',
    )
    await contains(section + ' [role="status"]', pendingText)
    const { pending, jobEvidence } = await status()
    assert.equal(pending?.dispatchClaimed, true)
    assert.equal(pending?.manualSelectionVersion, 0)
    assert.equal(jobEvidence?.id, pending.jobId)
    assert.equal(jobEvidence?.dispatchRecorded, true)
    assert.equal(jobEvidence?.usageRecorded, false)
    assert.deepEqual(await selected(), { version: 0, summary: null })

    await check('selection conflict: operator chooses original history during the held response')
    const operatorSelection = await request('model-work/select', { version: 0, key: null })
    assert.deepEqual(operatorSelection, { version: 1, summary: null })
    assert.deepEqual(await selected(), operatorSelection)
    const held = await status()
    assert.equal(held.pending?.jobId, pending.jobId)
    assert.equal(held.jobEvidence?.usageRecorded, false)
    await write('conflict-selected', '')

    await check('selection conflict: settled UI label and original usage receipt')
    const outcome = await inspectConflict()
    assert.equal(outcome.settlement.conflictReceipt.jobId, pending.jobId)
    return { ...proof, pressure, operatorSelection, ...outcome }
  }

  if (phase === 'conflict-cold') {
    await check('selection conflict: cold reopen reads the same evidence without dispatch')
    await contains(section, route)
    return { ...proof, ...(await inspectConflict()) }
  }

  if (phase === 'enabled') {
    await check('opt in and verify selected route and separate-request notice')
    await button(enable)
    const consent = await contains(section, route)
    assert.ok(consent.includes(disable) && consent.includes('另發摘要請求'))
    await capture('enabled-route')

    await check('first foreground reply and pending summary')
    await ask('trigger')
    const pressure = await localPressure()
    await contains(section + ' [role="status"]', pendingText)
    const pending = (await status()).pending
    assert.equal(pending?.dispatchClaimed, true)

    await check('second foreground reply before summary stream ends')
    await seen(
      () =>
        fs.access(path.join(folder, 'summary-held')).then(
          () => true,
          (error) => {
            if (error.code !== 'ENOENT') throw error
            return false
          },
        ),
      'provider holding the summary stream open',
    )
    await ask('concurrent')
    await contains(section + ' [role="status"]', pendingText)
    assert.equal((await status()).pending?.jobId, pending.jobId)
    assert.deepEqual(await selected(), { version: 0, summary: null })
    await capture('concurrent-reply')
    await write('concurrent-completed', '')

    await check('summary applied after release')
    const original = await applied()
    assert.equal(original.jobId, pending.jobId)
    await capture('applied')
    return { ...proof, pressure, consent, original }
  }

  await check('cold restart reads the same selection and original job without dispatch')
  await contains(section, route)
  const original = await applied()
  const jobReceipt = await inspectOriginal(original)
  await capture('cold-original-job')
  await showContext()

  await check('persisted summary is used in the next ordinary request')
  await ask('applied')
  await contains(history, '本回合使用已核對的歷史摘要')

  await check('restore the original selection via the right sidebar and disable new summaries')
  await button(restore)
  const restored = await seen(async () => {
    const value = await selected()
    return value.version === original.version + 1 && value.summary === null && value
  }, 'original unsummarized history selection')
  assert.ok(await ui((sel) => [...document.querySelectorAll(sel + ' [role="alert"]')].length === 0, section))
  await button(disable)
  await contains(section, '未啟用。')
  await ask('restored')
  await localPressure()
  assert.ok(!(await text(history)).includes('本回合使用已核對的歷史摘要'))
  assert.deepEqual(await selected(), restored)
  await capture('restored-original')
  return { ...proof, original, jobReceipt, restored }
}

async function start() {
  assert.ok(folder && ['dev', 'portable'].includes(mode), 'Use check-auto-summary-ui.mjs')
  const fixture = await readJson('fixture.json')
  if (phase === 'seed') {
    await write('seed.json', JSON.stringify(await seed(fixture)))
    return
  }
  const { app, session } = require('electron')
  const sessionName = {
    default: 'default',
    enabled: 'enabled',
    cold: 'enabled',
    conflict: 'conflict',
    'conflict-cold': 'conflict',
  }[phase]
  assert.ok(main && sessionName)
  guardWorkerSockets()
  process.env.NODE_OPTIONS = '--require "' + process.env.IH_NEO_QA_PRELOAD + '"'
  app.setPath('userData', path.join(folder, 'profile'))
  // Chromium has already consumed its switches. Keep them out of the product's CLI parser.
  const switches = JSON.parse(process.env.IH_NEO_QA_CHROMIUM_SWITCHES)
  process.argv = process.argv.filter((arg) => !switches.includes(arg))
  app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest((request, done) => {
      const url = new URL(request.url)
      const network = ['http:', 'https:', 'ws:', 'wss:', 'ftp:'].includes(url.protocol)
      const allowed = !network || (url.hostname === '127.0.0.1' && url.port === String(port))
      if (!allowed) appendFileSync(path.join(folder, 'renderer-network.log'), 'blocked\n')
      done({ cancel: !allowed })
    })
  })
  const data = fixture.sessions[sessionName]
  app.once('browser-window-created', (_event, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', async () => {
      try {
        const proof = await acceptance(app, win, fixture, data)
        await write(phase + '.json', JSON.stringify(proof, null, 2) + '\n')
      } catch (error) {
        const body = await win.webContents
          .executeJavaScript('document.body.innerText.slice(0, 12000)')
          .catch(() => '')
        await write(phase + '.error.txt', String(error.stack) + '\n\n' + body)
        await renderer(win)
          .capture(phase + '-error')
          .catch(() => {})
      } finally {
        app.quit()
      }
    })
  })
  require(main)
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
