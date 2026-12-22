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
      (!label || b.ariaLabel === label || b.textContent.trim() === label))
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
  async function create(objective, launch, cap) {
    await wait('empty prompt', () => ui(() => document.querySelector('textarea.composer-input')?.value === ''))
    await write('textarea.composer-input', '/goal ' + objective)
    await click('[data-action="composer-primary"]')
    await wait('pre-filled goal', () => ui(t => document.querySelector('.neo-goal-v3-form textarea')?.value === t, objective))
    if (cap) {
      await click('.neo-goal-v3-form summary')
      await write('.neo-goal-v3-form input', String(cap))
    }
    await action(launch ? '建立並開始' : '僅儲存目標')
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
  const composer = 'textarea.composer-input'
  const draft = '這個草稿不應被目標選單清除。'
  await write(composer, draft)
  for (const entry of ['add', 'tools']) {
    if (entry === 'add') {
      await click('button.composer-add')
      await click('.neo-composer-add-menu [role=menuitem]', '目標')
    } else {
      await click('[aria-label="工作台工具"]')
      await click('.neo-tools-menu [role=menuitem]', '會話目標')
    }
    await wait('same inline Goal editor via ' + entry, () => ui(() =>
      !!document.querySelector('.neo-goal-v3-form textarea') && !document.querySelector('.neo-goal-panel')))
    await action('取消')
    assert.equal(await ui(s => document.querySelector(s).value, composer), draft)
    assert.equal(seen.length + ordinaryRequests, 0)
  }
  await write(composer, '')
  await create(subject,false,2)
  await wait('saved inactive goal', async () => (await strip()) === '待繼續的目標')
  assert.equal(seen.length,0)
  await click('[aria-label="工作台工具"]')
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
  assert.match(await ui(s => document.querySelector(s)?.title || '', original), /核對發票規則/)
  await click(original)
  await wait('return to saved goal from sidebar', async () => (await strip()) === '待繼續的目標')
  assert.equal((await goal()).goal.objective, subject)
  assert.equal(seen.length + ordinaryRequests, 0)
  for (const width of [1160,740,660,1160]) await measure(width)
  await action('修改目標')
  assert.equal(await ui(() => document.querySelector('.neo-goal-editor textarea').value),subject)
  await capture('edit')
  await action('取消')
  await action('繼續目標')
  await wait('first request', () => seen.length === 1)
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
  await click('.neo-goal-v3 .neo-goal-overview')
  await capture('blocked')
  const details = await ui(() => document.querySelector('.neo-goal-details').textContent)
  assert.match(details,/timeline\.test\.mjs/)
  assert.match(details,/上次未能結案/)
  assert.doesNotMatch(details,/Goal reached its configured limit/)
  const prior = seen.length
  const load = once(win.webContents, 'did-finish-load')
  win.webContents.reload()
  await load
  await wait('reopened goal', async () => (await strip()) === '受阻的目標')
  assert.equal(seen.length,prior)
  assert.doesNotMatch(await text(), /Goal round [12] of|automatic continuation round/)
  assert.match(await text(), /繼續執行目標/)
  await capture('reopened')
  await action('清除目標')
  await wait('cleared goal', async () => !(await strip()) && (await goal()).goal === null)
  assert.equal(seen.length,prior)
  await create('請回覆已完成核對。',true,1)
  await wait('completed without permanent strip', async () => {
    const { goal: g } = await goal()
    return g?.status === 'complete' && g.roundsClosed === 1 && !(await strip())
  })
  await capture('complete')
  await write(composer, '/goal')
  await click('[data-action="composer-primary"][type="submit"]')
  await wait('completed Goal keyboard focus', () => ui(() =>
    document.activeElement?.closest('.neo-goal-details')?.textContent.includes('已啟動 1 輪，上限 1 輪')))
  win.webContents.sendInputEvent({ type:'keyDown', keyCode:'Escape' })
  win.webContents.sendInputEvent({ type:'keyUp', keyCode:'Escape' })
  await wait('Escape returns to original composer', () => ui(s => !document.querySelector('.neo-goal-details') &&
    document.activeElement === document.querySelector(s), composer))
  assert.deepEqual(seen.map(r=>r.round), [1,2,2,2,2,1,1,1])
  await click('button.neo-create-thread')
  await wait('empty secondary conversation', () => ui(() => !!document.querySelector('.neo-empty-chat textarea.composer-input:not(:disabled)')))
  await write(composer, priorMessage)
  await click('[data-action="composer-primary"][type="submit"]')
  await wait('ordinary turn ended', async () => ordinaryRequests === 1 && (await text()).includes('可以開始核對。') &&
    await ui(() => !!document.querySelector('[data-action="composer-primary"][type="submit"]')))
  await create('在原會話核對發票。',false,2)
  await wait('goal created after first chat message', async () => (await strip()) === '待繼續的目標')
  assert.equal(await ui(() => document.querySelector('.neo-goal-v3-objective').innerText), '在原會話核對發票。')
  assert.match(await ui(() => document.querySelector('.neo-title-button span').innerText), /先建立發票/)
  assert.equal(seen.length,8)
  assert.equal(ordinaryRequests,1)
  await capture('after-message')
  return { mode, dimensions, seen, lastVerification:blocked.lastVerification, passiveRequests:0, completeHidden:true,
    preservedDraft:true, savedOnlyReturn:true, ordinaryRequests, afterMessage:true }
}

async function run() {
  assert.equal(path.join(dir,'settings'), config)
  const { startLocalModels } = await import(pathToFileURL(path.join(source,'audit/local-model-server.mjs')))
  let round
  peer = await startLocalModels({
    onError: e => issues.push(e.message),
    usage: () => ({ prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }),
    async handleTool({ body, result }) {
      if (!result && body.messages.at(-1).content === priorMessage) {
        ordinaryRequests++
        return { text: '可以開始核對。' }
      }
      if (!result) round = Number(/Goal round (\d+) of/.exec(body.messages.at(-1).content)?.[1])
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
        await fs.writeFile(path.join(dir,'error.txt'),String(error.stack)+'\n'+JSON.stringify({seen,issues}))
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
