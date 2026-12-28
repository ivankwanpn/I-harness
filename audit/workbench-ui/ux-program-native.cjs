// Pause our own isolated command at a file barrier, not a guessed sleep.
// The loopback script requests only that command and read-only operations.
const { app } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { setTimeout: delay } = require('node:timers/promises')
const { IH_NEO_QA_FOLDER: folder, IH_NEO_QA_SOURCE: source, IH_NEO_QA_MODE: mode, IH_CONFIG_DIR: cfg } = process.env
const workspace = path.join(folder, 'books')
const sessionId = 'program-activity'
const command = 'node check-month.cjs'
const row = '.neo-recorded-tool[data-tool="run_code"]'
const steps = [
  {
    id: 'verify', description: '執行月結日檢查',
    code: 'const test = await tools.run_command({command:"node check-month.cjs"}); inspect(test.exitCode)',
    tools: ['run_command'], value: 0,
  },
  {
    id: 'optional', description: '查閱兩份可選的月結說明',
    code: 'try { await tools.read_file({path:"notes-missing.md"}) } catch {} ' +
      'const ledger = await tools.read_file({path:"README.md"}); inspect(ledger.content.includes("April"))',
    tools: ['read_file', 'read_file'], value: true,
  },
  {
    id: 'review', description: '核對目標與紀錄，再確認結帳日',
    code: 'await tools.get_goal({}); await tools.read_file({path:"README.md"}); ' +
      'await tools.find_files({query:"README"}); ' +
      'const found = await tools.search_text({pattern:"April closes",glob:"README.md"}); inspect(found.matches.length)',
    tools: ['get_goal', 'read_file', 'find_files', 'search_text'], value: 1,
  },
]
const final = '月結日檢查通過。已核對主帳本，未找到補充說明。'
const proof = { requests: 0, approvals: 0, screenshots: [] }
const failed = []
let peer

// The UX regression was first noticed in an automatic Goal turn. Use the
// actual coordinator for a bounded continuation and read back its result.
const objective = '跨輪核對 README.md 和 check-month.cjs 兩個檔案，確認內容與版本沒有變動。核對後結案並讀回目標。'
const task = '請建立目標，最多一個自動回合。' + objective
const completed = '兩份文件與基線一致，已結案並核對目標狀態。'
const pages = 'await Promise.all(["README.md","check-month.cjs"].map(path=>tools.read_file({path,inline:true})))'
let baseline
function goalResponse(body, result) {
  const run = (id, description, code) => ({ tool:'run_code', id, args:{ description, code } })
  if (!result) {
    const user = body.messages.at(-1).content
    if (!baseline && user === task)
      return run('baseline', '建立目標並保存兩份檔案的版本',
        'const g = await tools.create_goal(' + JSON.stringify({ objective, max_goal_rounds:1 }) +
        '); return {goal:g.goal,files:' + pages + '}')
    assert.match(user, /^Goal round 1\b/)
    return run('discover', '載入查閱先前工具結果的功能',
      'return await tools.tool_search({names:["read_saved_output"]})')
  }
  assert(result.content.startsWith('{'), result.id + ' · ' + result.content.slice(0, 380))
  const { calls, status, value } = JSON.parse(result.content)
  assert.equal(status, 'completed')
  assert(calls.every(c => c.status === 'success'))
  if (result.id === 'baseline') {
    baseline = value
    assert.equal(baseline.files.length, 2)
    assert.equal(baseline.goal.phase, 'active')
    return {text:'已保存兩份文件的基線。'}
  }
  if (result.id === 'discover') {
    assert(JSON.stringify(value).includes('read_saved_output'))
    return run('prior', '找回月結紀錄並確認目標',
      'await tools.read_saved_output({kind:"find",tool:"run_code",query:"day 30"}); return await tools.get_goal({})')
  }
  if (result.id === 'prior') {
    assert.equal(value.goal.id, baseline.goal.id)
    return run('both', '核對兩份文件的內容和版本', 'return ' + pages)
  }
  if (result.id === 'both') {
    const versions = list => list.map(f => [f.path, f.version, f.content])
    assert.deepEqual(versions(value), versions(baseline.files))
    return run('goal-finish', '結案並讀回同一個目標',
      'await tools.update_goal(' + JSON.stringify({action:'complete', goal_id:baseline.goal.id,
        revision:baseline.goal.revision}) + '); return await tools.get_goal({})')
  }
  assert.equal(result.id, 'goal-finish')
  assert.equal(value.goal.id, baseline.goal.id)
  assert.equal(value.goal.phase, 'complete')
  return {text:completed}
}

async function run(win) {
  const web = win.webContents
  const ui = (fn,...args) => web.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  async function waitFor(what, fn, ...args) {
    const limit = Date.now() + 20000
    while (Date.now() < limit) {
      if (failed.length) throw failed[0]
      const state = await ui(fn, ...args)
      if (state) return state
      await delay(50)
    }
    throw Error('No ' + what)
  }
  async function capture(name) {
    await ui(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))
    const image = await web.capturePage()
    assert(!image.isEmpty())
    await fs.writeFile(path.join(folder, name + '.png'), image.toPNG(), { flag:'wx' })
    proof.screenshots.push(name)
  }
  win.setContentSize(1162, 791)
  await waitFor('conversation', () => !!document.querySelector('.session-composer .composer-input:enabled'))
  const boot = await ui(() => window.neo.request('bootstrap'))
  assert.equal(path.relative(await fs.realpath(workspace), boot.workspace), '')
  await ui(async sessionId => {
    window.approvals = []
    window.neo.onEvent(e => {
      if (e.sessionId === sessionId && e.type === 'approval/pending' && e.item) window.approvals.push(e.item)
    })
    await window.neo.request('ptc/mode', { sessionId, enabled:true })
    await window.neo.request('submit', {sessionId, mode:'workspace', approval:'ask-changes',
      inputId:'month', text:'請執行月結日檢查，核對帳本和補充說明，並查看目前目標。'})
  }, sessionId)
  const card = await waitFor('command approval', () => {
    if (!document.querySelector('.neo-approval-request .neo-permission-allow:enabled')) return
    const item = window.approvals[0]
    if (item) return [item.tool, JSON.parse(item.argumentsJson), item.outerCallId]
  })
  assert.deepEqual(card, ['run_command', { command }, steps[0].id])
  assert.equal(proof.requests, 1)
  assert(!(await fs.readdir(workspace)).includes('started.txt'))
  await ui(() => document.querySelector('.neo-approval-request .neo-permission-allow').click())
  proof.approvals++
  const running = selector => {
    const entry = document.querySelector(selector)
    const label = entry?.querySelector('.neo-recorded-name')
    return entry?.dataset.toolState === 'waiting' && label?.textContent.includes('執行終端指令') &&
      !!entry.querySelector('svg.lucide-terminal') && !document.querySelector('.neo-approval-request') &&
      label.title.includes('最近派送') &&
      document.querySelector('.neo-status [role=status]')?.innerText.includes('最近派送 · 執行終端指令') && label.textContent
  }
  proof.live = await waitFor('dispatched command while waiting for the receipt', running, row)
  const limit = Date.now() + 12000
  while (!(await fs.readdir(workspace)).includes('started.txt') && Date.now() < limit) await delay(50)
  const marker = () => fs.readFile(path.join(workspace, 'started.txt'), 'utf8')
  assert.equal(await marker(), 'once\n')
  const live = await ui(async sessionId => (await window.neo.request('open', {sessionId})).live, sessionId)
  assert.equal(live.programs.length, 1)
  const { index, callId, tool } = live.programs[0]
  assert.deepEqual({ index, callId, tool }, {index:1, callId:steps[0].id, tool:'run_command'})
  assert.equal(await ui(running, row), proof.live)
  await capture('running')
  assert.equal(proof.requests, 1)
  await fs.writeFile(path.join(workspace, 'release.txt'), 'ready', {flag:'wx'})
  await waitFor('answer', line => document.querySelector('.timeline-assistant')?.innerText.includes(line) &&
    !!document.querySelector('.session-composer [data-action=composer-primary][type=submit]'), final)
  const collect = (selector, text) => {
    const group = document.querySelector('.work-stage-heading[aria-expanded=false]')
    if (group) { group.click(); return }
    const rows = [...document.querySelectorAll(selector)]
    if (rows.length !== 3 || !rows[0].innerText.includes(text)) return
    return rows.map(item => {
      const button = item.querySelector('.neo-recorded-summary')
      const status = button.querySelector('.neo-recorded-status')
      const box = button.getBoundingClientRect()
      const name = button.querySelector('.neo-recorded-name')
      return {state:item.dataset.toolState, label:name.title, visible:name.innerText.replace(/\s+/gu,' '),
        named:button.ariaLabel.includes(text) || button.ariaLabel.includes(item.querySelector('.neo-program-action').textContent),
        fits:button.scrollWidth<=button.clientWidth+1 && status.getBoundingClientRect().right<=box.right+1 &&
          box.right <= innerWidth + 1 && box.left >= -1 }
    })
  }
  proof.views = []
  for (const [locale, zoom, check] of [['zh-Hant',1,'執行終端指令'], ['zh-Hans',1.25,'执行终端指令'], ['en',1.5,'Run shell command']]) {
    web.setZoomFactor(zoom)
    win.setContentSize(locale === 'zh-Hant' ? 1162 : 765, 791)
    await ui(key => {
      localStorage.setItem('neo-ui-language-v1', key)
      window.dispatchEvent(new StorageEvent('storage', {key:'neo-ui-language-v1'}))
    }, locale)
    const items = await waitFor('localized action rows ' + locale, collect, row, check)
    assert.deepEqual(items.map(s=>s.state), ['success','partial','success'])
    assert(items.every(s=>s.fits && s.named && !s.label.includes('PTC') && !s.label.includes('tools.')), JSON.stringify(items))
    assert(items[1].label.includes('×2'))
    assert(items[2].label.includes('1'))
    assert(items[2].visible.includes(locale === 'zh-Hant' ? '+1' : '+2'), items[2].visible)
    assert(!items[2].visible.includes(locale === 'zh-Hant' ? '+2' : '+1'))
    proof.views.push({locale, zoom, items})
    await capture(locale)
  }
  const opened = await ui(async sessionId => {
    const view = await window.neo.request('open', { sessionId })
    return {active:!!view.live,calls:view.events.filter(r => r.program).map(r => r.program.rows.map(c => c.tool)),
      approvals:window.approvals.length}
  },sessionId)
  assert.deepEqual(opened,{active:false, calls:steps.map(s=>s.tools), approvals:1})
  assert.equal(await marker(), 'once\n')
  assert.equal(proof.requests, 4)
  Object.assign(proof,{starts:1, passiveRequests:0, receiptTools:opened.calls})
  web.setZoomFactor(1)
  win.setContentSize(1162, 850)
  await ui(async (sessionId, text) => {
    localStorage.setItem('neo-ui-language-v1', 'zh-Hant')
    window.dispatchEvent(new StorageEvent('storage', {key:'neo-ui-language-v1'}))
    document.querySelector('.work-stage-heading[aria-expanded=true]')?.click()
    await window.neo.request('submit',{sessionId,mode:'workspace',approval:'ask-changes',inputId:'cross-turn',text})
  }, sessionId, task)
  await waitFor('verified goal reply', line => document.querySelector('.timeline')?.innerText.includes(line) &&
    !!document.querySelector('.session-composer [data-action=composer-primary][type=submit]'), completed)
  proof.goal = await waitFor('expanded automatic work log', selector => {
    const latest = [...document.querySelectorAll('.work-stage-heading')].at(-1)
    if (!latest) return
    if (latest.getAttribute('aria-expanded') === 'false') { latest.click(); return }
    const list = [...document.querySelectorAll(selector)]
    if (list.length < 4 || !list.at(-1).innerText.includes('標記目標完成')) return
    list.at(-2).scrollIntoView({ block:'center', behavior:'instant' })
    return list.slice(-4).map(item => ({label:item.querySelector('.neo-recorded-name').innerText.replace(/\s+/gu,' '),
      status:item.dataset.toolState}))
  }, row)
  assert.match(proof.goal[0].label,/尋找工具/)
  assert.match(proof.goal[1].label,/搜尋先前輸出.*讀取會話目標/)
  assert.match(proof.goal[2].label,/讀取檔案 ×2/)
  assert.match(proof.goal[3].label,/標記目標完成.*讀取會話目標/)
  assert(proof.goal.every(r => r.status === 'success'))
  await capture('goal')
  const goal = await waitFor('closed goal round', async sessionId => {
    const { goal } = await window.neo.request('goal-v3/read', {sessionId})
    return goal?.status === 'complete' && goal.roundsClosed === 1 && goal
  }, sessionId)
  assert.equal(goal.id,baseline.goal.id)
  assert.equal(goal.completion.actor,'model')
  assert.equal(goal.roundsStarted, 1)
  const delivered = await ui(async sessionId => {
    const view = await window.neo.request('open', {sessionId})
    return view.events.filter(r => r.program).slice(-4).map(r => r.program.rows.map(c => c.tool))
  }, sessionId)
  assert.deepEqual(delivered, [['tool_search'],['read_saved_output','get_goal'],['read_file','read_file'],['update_goal','get_goal']])
  assert.equal(proof.requests,11)
  assert.equal(await marker(),'once\n')
  Object.assign(proof, {goalCompleted:true, goalReceipts:delivered, rounds:goal.roundsClosed})
  if (failed.length) throw failed[0]
}

async function main() {
  assert.equal(process.cwd(), folder)
  assert.equal(cfg, path.join(folder, 'settings'))
  assert.equal(process.env.IH_NEO_HOME, path.join(folder, 'state'))
  assert.equal(process.argv[process.argv.indexOf('--session')+1], sessionId)
  assert.equal(path.relative(workspace, process.argv[process.argv.indexOf('--workspace')+1]), '')
  assert.equal(path.relative(await fs.realpath(workspace), workspace), '')
  await fs.writeFile(path.join(workspace,'check-month.cjs'), [
    "const fs = require('node:fs')",
    "fs.appendFileSync('started.txt','once\\n')",
    "const timer = setInterval(() => { if (fs.existsSync('release.txt')) {",
    "  clearInterval(timer); process.exitCode = fs.readFileSync('README.md','utf8').includes('day 30') ? 0 : 1",
    "} }, 50)",
    "setTimeout(() => process.exit(2), 18000).unref()",
  ].join('\n'), {flag:'wx'})
  const { startLocalModels } = await import(pathToFileURL(path.join(source,'audit/local-model-server.mjs')))
  peer = await startLocalModels({
    onError:e=>failed.push(e),
    handleTool({offered,result,body}) {
      try {
        assert.deepEqual(offered, ['run_code'])
        proof.requests++
        if (proof.requests > 4) return goalResponse(body,result)
        const prior = steps[proof.requests - 2]
        if (prior) {
          assert.equal(result?.id, prior.id)
          assert(result.content.startsWith('{'), prior.id + ' · ' + result.content.slice(0, 480))
          const receipt = JSON.parse(result.content)
          assert.equal(receipt.status,'completed')
          assert.deepEqual(receipt.calls.map(c => c.tool), prior.tools)
          assert.equal(receipt.value, prior.value)
        }
        const next = steps[proof.requests-1]
        return next ? {tool:'run_code', id:next.id, args:{code:next.code, description:next.description}} : {text:final}
      } catch (e) { failed.push(e); return {text:'Unexpected fixture request.'} }
    },
  })
  await fs.mkdir(cfg, {recursive:true})
  const llm = { defaultModel:{provider:'control',model:'book'}, providers:{
    control:{protocol:'openai-completions', baseURL:peer.baseUrl, apiKeyEnv:'QA_LOCAL',models:[{id:'book'}]},
  }}
  await fs.writeFile(path.join(cfg,'settings.json'),JSON.stringify({llm}),{flag:'wx'})
  await fs.writeFile(path.join(cfg,'credentials.json'),JSON.stringify({refs:{QA_LOCAL:'fixture'}}),{flag:'wx'})
  const ready = new Promise(done=>app.once('browser-window-created',(_,win)=>{
    win.webContents.once('did-finish-load',()=>setImmediate(()=>done(win)))
  }))
  require(mode==='portable' ? './src/main.cjs' : path.join(source, 'apps/desktop/src/main.cjs'))
  const win = await ready
  try {
    await run(win)
    await fs.writeFile(path.join(folder,'verified.json'),JSON.stringify(proof,null,2),{flag:'wx'})
  } catch(error) {
    await fs.writeFile(path.join(folder,'failed.png'),(await win.webContents.capturePage()).toPNG())
    throw error
  }
}
main().catch(e=>fs.writeFile(path.join(folder,'error.txt'),String(e.stack))).finally(async()=>{
  await peer?.close()
  app.quit()
})
