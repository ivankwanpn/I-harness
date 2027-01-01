// Exercise the real renderer, worker and scheduler against one loopback provider.
// The first automatic request is held until pause. The next lacks a file receipt.
const { app } = require('electron')
const fs = require('node:fs/promises')
const { pathToFileURL } = require('node:url')
const path = require('node:path')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { once } = require('node:events')
const dir = process.env.IH_NEO_QA_FOLDER
const source = process.env.IH_NEO_QA_SOURCE
const mode = process.env.IH_NEO_QA_MODE
const config = process.env.IH_CONFIG_DIR
const sessionId = 'strip-ui'
const subject = '核對發票規則。讀取 README.md 和 timeline.test.mjs，核對兩份檔案的版本。' +
  '確認已交付的內容，避免重複派送，並檢查長目標在窄視窗的顯示。'.repeat(9)
const resumeSubject = '等候月結資料，核對後交付說明。'
const resumeRequests = []
const seen = []
const issues = []
const hold = Promise.withResolvers()
const priorMessage = '先建立發票核對的對話。'
let ordinaryRequests = 0
let peer

async function exercise(win) {
  const ui = (fn, ...args) => win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const wait = async (description, test) => {
    const end = Date.now() + 16000
    do {
      if (issues.length) throw Error(issues.join(' | '))
      const result = await test()
      if (result) return result
      await delay(50)
    } while (Date.now() < end)
    throw Error('Missing ' + description)
  }
  const click = async (selector, text) => wait(text || selector, () => ui((s, label) => {
    const el = [...document.querySelectorAll(s)].find(b => !b.disabled && b.getClientRects().length &&
      (!label || b.ariaLabel === label || b.textContent.trim() === label ||
        b.querySelector(':scope[role=menuitem] > span')?.textContent === label))
    if (!el) return false
    el.click()
    return true
  }, selector, text))
  const action = label => click('.neo-goal-v3 button', label)
  const write = (selector, value) => ui((selector, value) => {
    const field = document.querySelector(selector)
    field.focus()
    const t = field.tagName === 'INPUT' ? HTMLInputElement : HTMLTextAreaElement
    Object.getOwnPropertyDescriptor(t.prototype, 'value').set.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  }, selector, value)
  const frame = () => ui(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))
  const capture = async name => {
    await frame()
    await fs.writeFile(path.join(dir, name + '.png'), (await win.webContents.capturePage()).toPNG())
  }
  const goal = () => ui(id => window.neo.request('goal-v3/read', { sessionId: id }), sessionId)
  const text = () => ui(() => document.body.innerText)
  const strip = () => ui(() => document.querySelector('.neo-goal-v3-status')?.textContent)
  const checkControls = async () => {
    const info = await ui(() => {
      const dock = document.querySelector('.neo-goal-v3')
      return {
        actions: [...dock.querySelectorAll('button')].map(el => el.ariaLabel || el.textContent.trim()),
        titleIsControl: !!dock.querySelector('button.neo-goal-overview, .neo-goal-overview[role="button"]'),
        fields: dock.querySelectorAll('input, select, details, summary').length,
        body: dock.innerText,
      }
    })
    assert.equal(info.titleIsControl, false)
    assert.equal(info.fields, 0)
    assert.doesNotMatch(info.body, /調整限制|標記完成|標記受阻|確認完成|確認受阻|完成依據|僅儲存目標|上次未能結案|tokens|用量待核對/i)
    return info
  }
  const composer = 'textarea.composer-input'
  async function create(objective) {
    await wait('empty prompt', () => ui(s => document.querySelector(s)?.value === '', composer))
    await write(composer, '/goal ' + objective)
    const submit = '[data-action="composer-primary"][type="submit"][aria-label="建立並開始"]:enabled'
    await wait('single Goal submit', () => ui(s => !!document.querySelector(s), submit))
    assert.equal(await ui(() => !!document.querySelector('.neo-goal-v3-form')), false)
    await capture('create')
    await click(submit)
    await wait('accepted Goal clears its own draft', () => ui(s => document.querySelector(s)?.value === '', composer))
  }
  const dimensions = []
  async function measure(width) {
    win.setContentSize(width, 790)
    await delay(150)
    await frame()
    const result = await ui(() => {
      const bar = document.querySelector('.neo-goal-v3 .neo-goal-strip')
      const field = document.querySelector('.neo-goal-v3-objective')
      const box = bar.getBoundingClientRect()
      const composer = document.querySelector('.session-composer .composer-surface').getBoundingClientRect()
      return { width: innerWidth, bar: box.width, height: box.height, left: box.left - composer.left,
        gap: composer.top - box.bottom, right: composer.right - box.right,
        clipped: field.clientWidth < field.scrollWidth && getComputedStyle(field).textOverflow === 'ellipsis',
        objectiveWidth: field.clientWidth, overflow: bar.scrollWidth - bar.clientWidth,
        actions: [...bar.querySelectorAll('.neo-goal-icon')].map(b => b.ariaLabel),
        controlsInside: [...bar.querySelectorAll('button')].every(b => {
          const pos = b.getBoundingClientRect()
          return pos.bottom <= box.bottom && pos.right <= box.right && pos.left >= box.left
        }) }
    })
    dimensions.push(result)
    assert.equal(result.height,36)
    assert(result.gap >= 5 && result.gap <= 10)
    assert(result.left >= 0 && Math.abs(result.left - result.right) <= 1)
    assert.equal(result.overflow,0)
    assert(result.controlsInside && result.clipped && result.objectiveWidth > 0)
    assert.deepEqual(result.actions,['修改目標','清除目標','繼續目標'])
    await capture('strip-' + width)
  }
  await wait('ready input', () => ui(() => !!document.querySelector('textarea.composer-input:not(:disabled)')))
  await wait('eligible conversation', async () => (await goal()).supported)
  const draft = '這個草稿不應被目標選單清除。'
  for (const entry of ['add', 'tools']) {
    const open = async () => {
      if (entry === 'add') {
        await click('button.composer-add')
        await click('.neo-composer-add-menu [role=menuitem]', '目標')
      } else {
        await click('button[aria-label="工作台工具"]')
        await click('.neo-tools-menu [role=menuitem]', '會話目標')
      }
    }
    await write(composer, draft)
    await open()
    await wait('draft-safe status via ' + entry, () => ui(() =>
      document.querySelector('.neo-goal-details header strong')?.textContent === '尚未設定目標'))
    assert.deepEqual((await checkControls()).actions, ['關閉', '建立新目標'])
    await action('關閉')
    assert.equal(await ui(s => document.querySelector(s).value, composer), draft)
    await write(composer, '')
    await open()
    await wait('empty composer Goal shortcut via ' + entry, () => ui(s =>
      document.activeElement === document.querySelector(s) && document.activeElement.value === '/goal ' &&
      !!document.querySelector('.neo-goal-hint') && !document.querySelector('.neo-goal-v3-form'), composer))
    await write(composer, '')
    assert.equal(seen.length + ordinaryRequests, 0)
  }
  // Simulate a previously saved two-round Goal. Limits are part of the
  // host record, never an input supplied by the user in the editor.
  const initial = await goal()
  await ui((sessionId, birth, expectedSeq, objective) => window.neo.request('goal-v3/control', {
    sessionId, birth, expectedSeq, command: { type: 'create', commandId: 'carried', expected: null,
      objective, maxGoalRounds: 2 },
  }), sessionId, initial.birth, initial.seq, subject)
  await wait('saved inactive goal', async () => (await strip()) === '待繼續的目標')
  assert.equal(seen.length,0)
  await click('button[aria-label="工作台工具"]')
  await click('.neo-tools-menu [role=menuitem]', '會話目標')
  await wait('same objective in Tools', () => ui(t => document.querySelector('.neo-goal-details')?.innerText.includes(t), subject))
  await action('關閉')
  // The first virtual chat is absent from the loaded catalog. Saving
  // a Goal alone has to retain it when its temporary selection goes away.
  await click('button.neo-create-thread')
  await wait('different new chat', () => ui(id => {
    const selected = document.querySelector('button[data-session-id][aria-current="page"]')
    return selected && selected.dataset.sessionId !== id && !!document.querySelector('.neo-empty-chat textarea.composer-input')
  }, sessionId))
  const original = 'button[data-session-id="' + sessionId + '"]'
  assert(await ui(s => !!document.querySelector(s), original))
  await click(original)
  await wait('return to saved goal from sidebar', async () => (await strip()) === '待繼續的目標')
  assert.equal((await goal()).goal.objective, subject)
  assert.equal(seen.length + ordinaryRequests, 0)
  for (const width of [1160,740,660,1160]) await measure(width)
  await action('修改目標')
  assert.equal(await ui(() => document.querySelector('.neo-goal-editor textarea').value),subject)
  const saved = (await goal()).goal
  await write('.neo-goal-editor textarea', '未儲存的修改')
  await capture('edit')
  await action('取消')
  assert.deepEqual((await goal()).goal, saved)
  await action('繼續目標')
  await wait('first request', () => seen.length === 1)
  assert.deepEqual((await checkControls()).actions, ['修改目標','清除目標','暫停持續工作'])
  assert.equal(await ui(() => document.querySelector('.neo-goal-v3 .neo-goal-overview').title), '')
  await capture('active')
  await action('暫停持續工作')
  await wait('paused', async () => (await strip()) === '已暫停的目標')
  hold.resolve()
  await capture('paused')
  await wait('pause settles first round', async () => (await goal()).goal?.roundsClosed === 1)
  await action('繼續目標')
  const blocked = await wait('blocked after missing evidence', async () => {
    const row = await goal()
    return row.goal?.status === 'blocked' && row
  })
  assert.equal(blocked.goal.roundsClosed,2)
  assert.equal(blocked.goal.blockedReason.code,'round-limit')
  assert.equal(blocked.lastVerification?.path,'timeline.test.mjs')
  await wait('visible blocked bar', async () => (await strip()) === '受阻的目標')
  const blockedStrip = await checkControls()
  assert.deepEqual(blockedStrip.actions, ['修改目標','清除目標','恢復目標'])
  assert.equal(await ui(() => document.querySelector('.neo-goal-v3 .neo-goal-overview').title), '已達輪數上限')
  await click('.neo-goal-v3 .neo-goal-overview')
  assert(!await ui(() => !!document.querySelector('.neo-goal-details')))
  await capture('blocked')
  await action('恢復目標')
  await wait('show the unchanged cap after a resume attempt', () => ui(() =>
    document.querySelector('.neo-goal-strip [role=alert]')?.textContent === '已達輪數上限'))
  assert.deepEqual((await goal()).goal, blocked.goal)
  assert.equal(seen.length, 5)
  assert.equal(await ui(() => document.querySelector('.neo-goal-strip').offsetHeight), 36)
  await capture('still-at-limit')
  await write(composer, '/goal')
  await click('[data-action="composer-primary"][type="submit"]')
  await wait('read-only status', () => ui(() => !!document.querySelector('.neo-goal-details')))
  const status = await checkControls()
  assert.deepEqual(status.actions, ['關閉', '修改目標', '清除目標', '恢復目標'])
  assert.match(status.body,/已達輪數上限/)
  assert.match(status.body,/已啟動 2 個自動回合，上限 2 個/)
  assert.doesNotMatch(status.body,/Goal reached its configured limit/)
  await capture('status')
  await action('關閉')
  const prior = seen.length
  const load = once(win.webContents, 'did-finish-load')
  win.webContents.reload()
  await load
  await wait('reopened goal', async () => (await strip()) === '受阻的目標')
  assert.equal(seen.length,prior)
  assert.doesNotMatch(await text(), /Goal round [12] of|automatic continuation round/)
  assert.match(await text(), /繼續執行目標/)
  await capture('reopened')
  assert.deepEqual((await checkControls()).actions, ['修改目標', '清除目標', '恢復目標'])
  await action('清除目標')
  await wait('cleared goal', async () => !(await strip()) && (await goal()).goal === null)
  assert.equal(seen.length,prior)
  await create('請回覆已完成核對。')
  await wait('completed without permanent strip', async () => {
    const { goal: g } = await goal()
    return g?.status === 'complete' && g.roundsClosed === 1 && !(await strip())
  })
  const completed = await goal()
  assert.equal(completed.goal.maxGoalRounds, null)
  assert.equal(completed.goal.budgetTokens, null)
  assert.equal(completed.goal.completion.actor, 'model')
  await capture('complete')
  await write(composer, '/goal')
  await ui(() => document.querySelector('[data-action="composer-primary"][type="submit"]').focus())
  await click('[data-action="composer-primary"][type="submit"]')
  await wait('completed Goal keyboard focus', () => ui(() =>
    document.activeElement?.closest('.neo-goal-details')?.querySelector('.neo-goal-v3-progress')?.textContent === '已啟動 1 個自動回合'))
  assert.deepEqual((await checkControls()).actions,['關閉','建立新目標'])
  await capture('completed-status')
  win.webContents.sendInputEvent({ type:'keyDown', keyCode:'Escape' })
  win.webContents.sendInputEvent({ type:'keyUp', keyCode:'Escape' })
  await wait('Escape returns to original composer', () => ui(s => !document.querySelector('.neo-goal-details') &&
    document.activeElement === document.querySelector(s), composer))
  assert.equal(await ui(s => document.querySelector(s).value, composer), '', 'dismissed /goal left its command in the draft')
  assert.deepEqual(seen.map(r=>r.round), [1,2,2,2,2,1,1,1])
  // A real model-originated block with capacity left must keep the same
  // goal and use exactly one more round after the explicit Resume.
  await create(resumeSubject)
  const stopped = await wait('model reports a blocker', async () => {
    const { goal:g } = await goal()
    return g?.status === 'blocked' && g.roundsClosed === 3 && (await strip()) === '受阻的目標' && g
  })
  assert.equal(stopped.blockedReason.code,'model-reported')
  assert.equal(await ui(() => document.querySelector('.neo-goal-overview').title),'月結資料尚未到齊')
  assert.deepEqual((await checkControls()).actions,['修改目標','清除目標','恢復目標'])
  assert.deepEqual(resumeRequests,[1,2,3,3,3])
  await capture('blocked-resumable')
  // A pending round-closed notification may cross the preflight. This
  // single user action must finish the same objective without a second click.
  await action('恢復目標')
  const resumed = await wait('same Goal completes on the next automatic round', async () => {
    const {goal:g} = await goal()
    return g?.status === 'complete' && g.roundsClosed === 4 && !(await strip()) && g
  })
  assert.equal(resumed.id,stopped.id)
  assert.equal(resumed.maxGoalRounds, stopped.maxGoalRounds)
  assert.equal(resumed.budgetTokens, stopped.budgetTokens)
  assert.equal(resumed.completion.actor,'model')
  assert.deepEqual(resumeRequests,[1,2,3,3,3,4,4,4])
  await capture('resumed-complete')
  const liveToolSync = await checkLiveToolSync(ui, wait, goal)
  await click('button.neo-create-thread')
  await wait('empty secondary conversation', () => ui(() => !!document.querySelector('.neo-empty-chat textarea.composer-input:not(:disabled)')))
  await write(composer, priorMessage)
  await click('[data-action="composer-primary"][type="submit"]')
  await wait('ordinary turn ended', async () => ordinaryRequests === 1 && (await text()).includes('可以開始核對。') &&
    await ui(() => !!document.querySelector('[data-action="composer-primary"][type="submit"]')))
  await create('在原會話核對發票。')
  await wait('completed Goal after first chat message', async () =>
    seen.length === 11 && (await text()).includes('已完成核對。') && !(await strip()))
  assert.match(await ui(() => document.querySelector('.neo-title-button span').innerText), /先建立發票/)
  assert.deepEqual(seen.map(r=>r.round), [1,2,2,2,2,1,1,1,1,1,1])
  assert.equal(ordinaryRequests,1)
  await capture('after-message')
  return { mode, dimensions, seen, lastVerification:blocked.lastVerification, passiveRequests:0, completeHidden:true,
    preservedDraft:true, savedOnlyReturn:true, statusCommandCleared:true, ordinaryRequests, afterMessage:true,
    textOnly:true, blockedActions:blockedStrip.actions, automatedCompletion:completed.goal.completion.actor,
    resumeRequests, extraAtLimit:0, preservedLimit:true, resumedSameGoal:true, liveToolSync }
}

let liveRequest
async function checkLiveToolSync(ui, wait, goal) {
  const baseline = peer.calls.length
  const control = ({ birth, ref }, command) => ui(data => window.neo.request('goal-v3/control', data), {
    sessionId, birth, command: { ...command, expected: ref },
  })
  // The original conversation still owns the completed Goal. Replace it by
  // exact reference, without supplying a start route or a new grant.
  const saved = await control(await goal(), {
    type: 'create', commandId: 'live-invoice', objective: '核對發票原稿。', maxGoalRounds: 2,
  })
  let view = await control(saved, { type: 'blocked', commandId: 'live-hold', blockedReason: '缺少發票' })
  assert.equal(view.activation, 'disarmed')
  assert.equal(view.goal.status, 'blocked')
  assert.equal(view.goal.roundsStarted, 0)
  const matchesStrip = objective => ui((id, wanted) => {
    if (document.querySelector('button[data-session-id][aria-current="page"]')?.dataset.sessionId !== id) return false
    const bar = document.querySelector('.neo-goal-v3 .neo-goal-strip')
    if (wanted === null) return !bar
    const field = bar?.querySelector('.neo-goal-v3-objective')
    return bar?.dataset.status === 'blocked' && field?.getClientRects().length > 0 && field.textContent === wanted
  }, sessionId, objective)
  await wait('original blocked objective', () => matchesStrip(saved.goal.objective))
  assert.equal(peer.calls.length, baseline)
  await ui(id => {
    const trace = { inputs: [], starts: [], ends: [], notices: [], policyChanges: [] }
    const off = window.neo.onEvent(event => {
      if (event.sessionId !== id) return
      if (event.type === 'goal-v3/changed') trace.notices.push(event.event)
      if (event.type !== 'committed') return
      const f = event.record.fact
      if (f.type === 'input/admitted') trace.inputs.push([f.inputId, f.approval])
      if (f.type === 'turn/start') trace.starts.push(f.inputId)
      if (f.type === 'turn/end') trace.ends.push(f.inputId)
      if (f.type === 'turn/approval-policy') trace.policyChanges.push(f.policy)
    })
    window.liveGoalProbe = { trace, off }
  }, sessionId)
  const objective = '核對修訂版發票。'
  const calls = [], ids = []
  try {
    for (const action of ['edit', 'clear']) {
      const editing = action === 'edit'
      const inputId = 'foreground-' + action
      const text = editing ? '請將目前目標修改為：' + objective : '請清除目前目標。'
      const args = { action, goal_id: view.ref.id, revision: view.ref.revision, ...(editing && { objective }) }
      liveRequest = { text, args, calls }
      ids.push(inputId)
      await ui(data => window.neo.request('submit', data), {
        sessionId, inputId, text, mode: 'workspace', approval: 'ask-changes',
        attemptBirth: view.birth, goalAtSend: view.ref,
      })
      await wait(inputId + ' ended', () => ui(id => window.liveGoalProbe.trace.ends.includes(id), inputId))
      // Only observe the mounted renderer until the change is visible. A
      // manual read, another submission or navigation must not reveal it.
      await wait('live update_goal ' + action, () => matchesStrip(editing ? objective : null))
      const next = await goal()
      assert.equal(next.birth, view.birth)
      assert.equal(next.seq, view.seq + 1)
      assert.equal(next.activation, 'disarmed')
      if (editing) {
        assert.equal(next.goal.id, view.ref.id)
        assert.equal(next.goal.revision, view.ref.revision + 1)
        assert.equal(next.goal.objective, objective)
        assert.equal(next.goal.status, 'blocked')
        assert.equal(next.goal.roundsStarted, 0)
        assert.equal(next.goal.maxGoalRounds, 2)
      } else assert.equal(next.goal, null)
      assert.deepEqual(await ui(() => window.liveGoalProbe.trace), {
        inputs: ids.map(id => [id, 'ask-changes']), starts: ids, ends: ids,
        notices: ids.map(() => 'goal-v3/tool-applied'), policyChanges: [],
      })
      assert.equal(peer.calls.length - baseline, ids.length * 2)
      view = next
    }
    assert.deepEqual(calls, ['edit', 'edit-receipt', 'clear', 'clear-receipt'])
    return { calls, foregroundTurns: ids, editedObjective: objective, stripRemoved: true,
      activation: view.activation, automaticRounds: 0, approval: 'ask-changes' }
  } finally {
    liveRequest = undefined
    await ui(() => { window.liveGoalProbe.off(); delete window.liveGoalProbe })
  }
}

async function run() {
  assert.equal(path.join(dir,'settings'), config)
  const { startLocalModels } = await import(pathToFileURL(path.join(source,'audit/local-model-server.mjs')))
  let round, resuming
  peer = await startLocalModels({
    onError: e => issues.push(e.message),
    usage: () => ({ prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }),
    async handleTool({ body, result, offered }) {
      if (liveRequest) {
        const { text, args, calls } = liveRequest
        if (!result) {
          assert.equal(body.messages.at(-1).content, text)
          assert(offered.includes('update_goal'))
          assert(!calls.includes(args.action), 'repeated foreground request')
          calls.push(args.action)
          return { tool: 'update_goal', id: args.action, args }
        }
        assert.equal(result.id, args.action)
        const receipt = JSON.parse(result.content)
        if (args.action === 'edit') {
          assert.equal(receipt.goal.id, args.goal_id)
          assert.equal(receipt.goal.revision, args.revision + 1)
          assert.equal(receipt.goal.objective, args.objective)
          assert.equal(receipt.goal.phase, 'blocked')
          assert.equal(receipt.activation, 'disarmed')
        } else assert.equal(receipt.goal, null)
        calls.push(result.id + '-receipt')
        return { text: '已記錄。' }
      }
      if (!result && body.messages.at(-1).content === priorMessage) {
        ordinaryRequests++
        return { text: '可以開始核對。' }
      }
      if (!result) round = Number(/^Goal round (\d+)\b/.exec(body.messages.at(-1).content)?.[1])
      if (!result) resuming = body.messages.at(-1).content.includes(resumeSubject)
      if (resuming) {
        resumeRequests.push(round)
        if (round < 3) return { text: '本輪已核對可用資料。' }
        if (!result) return { tool:'get_goal', id:'state', args:{} }
        if (result.id === 'state') {
          const {goal:g} = JSON.parse(result.content)
          return { tool:'update_goal', id:'status', args:{ goal_id:g.id, revision:g.revision,
            ...(round === 3 ? {action:'blocked', blocked_reason:'月結資料尚未到齊'} : {action:'complete'}) } }
        }
        return { text: round === 3 ? '月結資料尚未到齊。' : '月結資料已核對。' }
      }
      seen.push({ round, result: result?.id })
      if (seen.length === 1) { await hold.promise; return { text:'已暫停。' } }
      if (!result && round === 2) return { tool:'read_file', id:'first-file', args:{path:'README.md'} }
      if (!result || result.id === 'first-file') return { tool:'get_goal', id:'read', args:{} }
      if (result.id === 'read') {
        const {goal} = JSON.parse(result.content)
        return { tool:'update_goal', id:'finish', args:{goal_id:goal.id, revision:goal.revision, action:'complete'} }
      }
      return { text: round===2 ? '缺少另一份讀檔紀錄。' : '已完成核對。' }
    },
  })
  await fs.mkdir(config)
  const llm = {defaultModel:{provider:'control',model:'book'},providers:{control:{
    protocol:'openai-completions',baseURL:peer.baseUrl,apiKeyEnv:'GOAL_STRIP',models:[{id:'book'}],
  }}}
  await fs.writeFile(path.join(config,'settings.json'),JSON.stringify({llm}),{flag:'wx'})
  await fs.writeFile(path.join(config,'credentials.json'),JSON.stringify({refs:{GOAL_STRIP:'local-test'}}),{flag:'wx'})
  app.once('browser-window-created', (_,win) => {
    win.webContents.once('did-finish-load', () => setImmediate(async () => {
      try {
        const result = await exercise(win)
        await fs.writeFile(path.join(dir,'verified.json'),JSON.stringify(result,null,2))
      } catch (error) {
        await fs.writeFile(path.join(dir,'error.txt'),String(error.stack)+'\n'+
          JSON.stringify({ seen, issues, resumeRequests, ordinaryRequests }))
        await fs.writeFile(path.join(dir,'failed.png'),(await win.webContents.capturePage()).toPNG())
      } finally {
        hold.resolve()
        await peer.close()
        app.quit()
      }
    }))
  })
  require(mode==='portable' ? './src/main.cjs' : path.join(source,'apps/desktop/src/main.cjs'))
}
run().catch(async e=>{await fs.writeFile(path.join(dir,'error.txt'),String(e.stack));app.quit()})
