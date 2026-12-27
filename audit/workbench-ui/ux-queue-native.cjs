// Use the real main process, renderer and worker with the runner's private
// profile. All text and keyboard events are confined to this webContents.
const { app } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')

const dir = process.env.IH_NEO_QA_FOLDER
const source = process.env.IH_NEO_QA_SOURCE
const mode = process.env.IH_NEO_QA_MODE
const config = process.env.IH_CONFIG_DIR
const sessionId = 'ux-queue'
const input = '.session-composer textarea.composer-input'
const primary = '.session-composer [data-action="composer-primary"]'
const retrieve = '.neo-queue button[aria-label="取回編輯"]'
const current = '.neo-sidebar button[data-session-id][aria-current="page"]'
const running = '.neo-chat-activity button[data-kind="1"]'
const first = '核對四月的帳目 QA-A1'
const withdrawn = '這一筆必須取回 QA-Q2'
const draft = '另一份未送出的草稿 QA-D3'
const edited = '更正後的獨立問題 QA-E4'
const steer = '本回合改查月底日期 QA-S5'
const other = '另外一個對話的問題 QA-B6'
const packets = []
let peer, gate

async function wait(label, check) {
  const end = Date.now() + 16000
  do {
    const result = await check()
    if (result) return result
    await delay(50)
  } while (Date.now() < end)
  throw Error('Missing ' + label)
}

async function exercise(win) {
  const ui = (fn, ...args) => win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const frame = () => ui(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))
  const ready = (text, label) => ui((s, p, text, label) => {
    const field = document.querySelector(s)
    const send = document.querySelector(p)
    return !!field && !field.disabled && field.value === text &&
      (!label || (send?.ariaLabel === label && !send.disabled))
  }, input, primary, text, label)
  const expectDraft = (text, label) => wait('composer ' + (label || text.slice(0, 24)), () => ready(text, label))
  const write = async (text, label) => {
    await ui((selector, value) => {
      const field = document.querySelector(selector)
      if (!field || field.disabled) throw Error('Composer not editable')
      field.focus()
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, value)
      field.setSelectionRange(value.length, value.length)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }, input, text)
    await frame()
    await expectDraft(text, label)
  }
  const key = async (key, ctrlKey = false) => {
    const handled = await ui((s, key, ctrlKey) => {
      const field = document.querySelector(s)
      if (!field || field.disabled) throw Error('Composer not ready for ' + key)
      field.focus()
      const event = new KeyboardEvent('keydown', { key, code: key, ctrlKey, bubbles: true, cancelable: true })
      field.dispatchEvent(event)
      return event.defaultPrevented
    }, input, key, ctrlKey)
    assert(handled, 'Unhandled ' + (ctrlKey ? 'Ctrl+' : '') + key)
    await frame()
  }
  const click = selector => wait('enabled ' + selector, () => ui(s => {
    const el = document.querySelector(s)
    if (!el || el.disabled || !el.getClientRects().length) return false
    el.click()
    return true
  }, selector))
  const facts = (type, id = sessionId) => ui((type, id) =>
    window.queueQA.filter(row => row.id === id && row.fact.type === type).map(row => row.fact), type, id)
  const observed = (type, count, id = sessionId) => wait(type + ' ' + count, async () => {
    const rows = await facts(type, id)
    return rows.length >= count && rows
  })
  const recalled = async (expected) => {
    await key('ArrowUp')
    await expectDraft(expected)
    assert(await ui(s => {
      const field = document.querySelector(s)
      return field.selectionStart === field.value.length && field.selectionEnd === field.value.length
    }, input))
  }

  win.setContentSize(1160, 800)
  await expectDraft('')
  await ui(() => {
    window.queueQA = []
    window.neo.onEvent(event => {
      if (event.type === 'committed' && event.record?.fact)
        window.queueQA.push({ id: event.sessionId, fact: event.record.fact })
    })
  })
  await write(first, '送出訊息')
  await key('Enter')
  const [active] = await observed('turn/start', 1)
  const visiblePrompts = () => ui(() =>
    [...document.querySelectorAll('.timeline .timeline-user')].map(row => row.innerText.trim()))
  await wait('held response', () => packets.length === 1)
  await expectDraft('', '停止回合')
  const elapsed = () => ui(() => {
    const clock = document.querySelector('.neo-status [role=timer][aria-live=off]')
    if (!clock || clock.closest('[aria-live=polite]')) return null
    return clock.innerText.split(':').reduce((total, value) => total * 60 + Number(value), 0)
  })
  const beforeSwitch = await wait('running clock', async () => (await elapsed()) >= 1 && elapsed())

  // Plain Enter uses the fresh profile's queue preference. An existing draft
  // must lock retrieval, even though the original turn is still running.
  await write(withdrawn, '加入下一回合佇列')
  await key('Enter')
  const [, queued] = await observed('input/admitted', 2)
  assert.equal(queued.text, withdrawn)
  await expectDraft('', '停止回合')
  await wait('withdrawable queue row', () => ui((s, text) => {
    const button = document.querySelector(s)
    return button && !button.disabled && button.closest('.neo-queued').innerText.includes(text)
  }, retrieve, withdrawn))
  await write(draft, '加入下一回合佇列')
  assert.deepEqual(await visiblePrompts(), [first])
  assert(await ui(s => {
    const button = document.querySelector(s)
    if (!button?.disabled) return false
    button.click()
    return true
  }, retrieve))
  await frame()
  assert(await ready(draft))
  assert.deepEqual(await facts('input/cancelled'), [])

  // Give a second chat a distinct human prompt. Return through its actual
  // background activity control, without navigating via a host RPC.
  await click('.neo-create-thread')
  const otherId = await wait('different active conversation', () => ui((s, id) => {
    const selected = document.querySelector(s)?.dataset.sessionId
    return selected && selected !== id && document.querySelector('.neo-empty-chat textarea.composer-input:enabled')
      ? selected : null
  }, current, sessionId))
  await expectDraft('')
  await write(other, '送出訊息')
  await key('Enter')
  await observed('turn/end', 1, otherId)
  await expectDraft('')
  await recalled(other)
  await key('Escape')
  await expectDraft('')
  await wait('one background turn', () => ui(s => document.querySelector(s + ' b')?.textContent === '1', running))
  await click(running)
  await wait('return to original chat', () => ui((s, id) =>
    document.querySelector(s)?.dataset.sessionId === id, current, sessionId))
  await expectDraft(draft, '加入下一回合佇列')
  const afterSwitch = await elapsed()
  assert(afterSwitch >= beforeSwitch, 'The clock restarted on a return visit')
  assert(await ui(s => document.querySelector(s)?.disabled === true, retrieve))

  await write('', '停止回合')
  await click(retrieve)
  const [cancelled] = await observed('input/cancelled', 1)
  assert.equal(cancelled.inputId, queued.inputId)
  await expectDraft(withdrawn, '加入下一回合佇列')
  assert(await ui(s => !document.querySelector(s), retrieve))
  assert.deepEqual((await facts('turn/start')).map(row => row.inputId), [active.inputId])
  assert.deepEqual(await facts('turn/stopped'), [])
  assert.deepEqual(await facts('turn/end'), [])
  assert.equal(packets.length, 2)

  await write(edited, '加入下一回合佇列')
  await key('Enter')
  const [, , replacement] = await observed('input/admitted', 3)
  assert.equal(replacement.text, edited)
  assert.notEqual(replacement.inputId, queued.inputId)
  await expectDraft('', '停止回合')

  // Reject an overlong command before any cancellation or compaction request.
  const command = '/compact ' + '帳'.repeat(2001)
  await write(command)
  await key('Enter')
  await wait('compact length error', () => ui(() =>
    [...document.querySelectorAll('[role=alert]')].some(el => el.innerText.includes('2000'))))
  assert(await ready(command))
  assert.deepEqual(await facts('turn/stopped'), [])
  assert.equal(packets.length, 2)

  await write(steer, '加入下一回合佇列')
  assert.deepEqual(await visiblePrompts(), [first])
  assert(await ui(() => ![...document.querySelectorAll('[role=alert]')].some(el => el.innerText.includes('2000'))))
  assert(await ui(() => !document.querySelector('.neo-diagnostics-shortcuts')))
  assert(await ui(s => document.querySelector(s).title.includes('Ctrl+Enter'), primary))
  assert(await ui(() => document.querySelector('.neo-followup-hint')?.textContent.includes('Ctrl+Enter')))
  await fs.writeFile(path.join(dir, 'busy-alternative.png'), (await win.webContents.capturePage()).toPNG())
  await key('Enter', true)
  const [direction] = await observed('steer/admitted', 1)
  assert.equal(direction.inputId, active.inputId)
  assert.equal(direction.text, steer)
  assert(!gate.expired())
  gate.release()
  await observed('turn/end', 2)
  await expectDraft('')
  assert.deepEqual((await facts('steer/applied')).flatMap(row => row.steerIds), [direction.steerId])
  assert.equal((await facts('steer/admitted')).length, 1)
  assert.deepEqual((await facts('input/admitted')).map(row => row.text), [first, withdrawn, edited])
  assert.deepEqual((await facts('input/cancelled')).map(row => row.inputId), [queued.inputId])
  const expected = [active.inputId, replacement.inputId]
  for (const type of ['turn/start', 'turn/end'])
    assert.deepEqual((await facts(type)).map(row => row.inputId), expected)
  for (const type of ['turn/stopped', 'turn/failed', 'turn/interrupted'])
    assert.deepEqual(await facts(type), [])

  // Recall skips the cancelled item, the control and the other conversation.
  await wait('delivered follow-up in transcript order', () => ui(text => {
    const rows = [...document.querySelectorAll('.timeline-message')]
    const index = rows.findIndex(r => r.innerText.trim() === text)
    return index > 0 && rows.slice(0, index).some(row => row.classList.contains('timeline-assistant'))
  }, edited))
  // A human steer remains a visible message in the current turn. Only the
  // withdrawn admission is absent from the user bubbles.
  assert.deepEqual(await visiblePrompts(), [first, steer, edited])
  assert.equal(await ui(() => [...document.querySelectorAll('.timeline summary')].filter(node =>
    node.textContent.includes('已取消排隊，未送至模型')).length), 1)
  await fs.writeFile(path.join(dir, 'delivered-order.png'), (await win.webContents.capturePage()).toPNG())
  await recalled(edited)
  await recalled(first)
  await key('Escape')
  await expectDraft('')
  assert.equal(packets.length, 4)
  for (const [index, text] of [first, other, steer, edited].entries())
    assert(packets[index].includes(text), 'Missing expected prompt at request ' + (index + 1))
  for (const text of [withdrawn, draft, command]) assert(!packets.some(body => body.includes(text)))
  assert.equal(packets.filter(body => body.includes(edited)).length, 1)
  assert(!packets[1].includes(first) && !packets[3].includes(other))
  return {
    mode, admitted: 3, withdrawn: 1, completed: expected.length, stopped: 0, modelRequests: packets.length,
    clock: { beforeSwitch, afterSwitch }, protectedDraft: true, returnedViaActivity: true,
    steeredSameTurn: true, editedDeliveredOnce: true,
    conversationHistory: true, retainedCompactLength: command.length,
  }
}

async function run() {
  assert(['dev', 'portable'].includes(mode))
  assert.equal(path.resolve(dir), process.cwd())
  assert.equal(config, path.join(dir, 'settings'))
  assert.equal(process.env.IH_NEO_HOME, path.join(dir, 'state'))
  assert.equal(process.env.IH_NEO_DESKTOP_HOME, path.join(dir, 'profile'))
  const { startLocalModels } = await import(pathToFileURL(path.join(source, 'audit/local-model-server.mjs')))
  peer = await startLocalModels({
    handleTool({ body }) {
      packets.push(JSON.stringify(body.messages))
      return { text: '已核對測試資料 ' + packets.length }
    },
  })
  gate = peer.holdNextEnd(100000)
  await fs.mkdir(config)
  const llm = {
    defaultModel: { provider: 'control', model: 'book' },
    providers: { control: {
      protocol: 'openai-completions', baseURL: peer.baseUrl, apiKeyEnv: 'QA_QUEUE', models: [{ id: 'book' }],
    } },
  }
  await fs.writeFile(path.join(config, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
  await fs.writeFile(path.join(config, 'credentials.json'), JSON.stringify({ refs: { QA_QUEUE: 'fixture' } }), { flag: 'wx' })
  const ready = new Promise(resolve => app.once('browser-window-created', (_, win) =>
    win.webContents.once('did-finish-load', () => setImmediate(() => resolve(win)))))
  require(mode === 'portable' ? './src/main.cjs' : path.join(source, 'apps/desktop/src/main.cjs'))
  const win = await ready
  try {
    const result = await exercise(win)
    await fs.writeFile(path.join(dir, 'verified.json'), JSON.stringify(result, null, 2))
  } catch (error) {
    const evidence = await win.webContents.executeJavaScript('(' + (() => ({
      selected: document.querySelector('button[data-session-id][aria-current=page]')?.dataset.sessionId,
      draftLength: document.querySelector('.session-composer textarea.composer-input')?.value.length,
      button: document.querySelector('[data-action=composer-primary]')?.ariaLabel,
      events: window.queueQA?.map(({ id, fact }) => [id, fact.type, fact.inputId]),
      alerts: [...document.querySelectorAll('[role=alert]')].map(el => el.innerText.slice(0, 160)),
    })) + ')()').catch(() => null)
    throw Error(String(error.stack) + '\n' + JSON.stringify({ requests: packets.length, evidence }))
  }
}

run().catch(error => fs.writeFile(path.join(dir, 'error.txt'), String(error.stack))).finally(async () => {
  gate?.release()
  await peer?.close()
  app.quit()
})
