const { app } = require('electron')
const assert = require('node:assert/strict')
const captureHighlight = require('./capture-highlight.cjs')
const fs = require('node:fs/promises')
const { execFileSync } = require('node:child_process')
const receipt = process.env.IH_NEO_APPROVAL_FLOW
async function run(win) {
  const ui = (code) => win.webContents.executeJavaScript(code)
  async function until(code, label) {
    const until = Date.now() + 18000
    while (Date.now() < until) {
      const result = typeof code === 'function' ? await code() : await ui(code)
      if (result) return result
      await new Promise((r) => setTimeout(r, 35))
    }
    throw Error('Waiting for ' + label)
  }
  const match = (selector, label) =>
    '[...document.querySelectorAll(' +
    JSON.stringify(selector) +
    ')].find(e=>e.getClientRects().length && !e.disabled && ' +
    (label ? 'e.textContent.trim()===' + JSON.stringify(label) : 'true') +
    ')'
  const click = async (selector, label) => {
    const element = match(selector, label)
    await until('Boolean(' + element + ')', label || selector)
    await ui(element + '.click()')
  }
  const key = (key) =>
    ui(
      'document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,cancelable:true,key:' +
        JSON.stringify(key) +
        '}))',
    )
  const trigger = '.session-composer .composer-approval-trigger',
    menu = '.composer-approval-menu'
  const options = menu + ' [role=menuitemradio]'
  const isClosed = '!document.querySelector(".composer-approval-menu")'
  const waitCheck = async (name) =>
    until(
      'document.querySelector(\'.composer-approval-menu [aria-checked="true"]\')?.ariaLabel===' +
        JSON.stringify(name),
      'current mode ' + name,
    )
  // This --propose fixture starts with the legacy scoped policy. It must
  // retain that restriction until we actively select one of the three modes.
  const waitLegacy = () => until(
    `document.querySelector('.composer-approval-menu .composer-approval-note')?.textContent === '此會話只允許先前授權的操作。' &&
      !document.querySelector('.composer-approval-menu [aria-checked=true]')`,
    'scoped proposal retained without a false selection',
  )
  await click(trigger)
  await waitLegacy()
  assert.equal(await ui('document.activeElement.ariaLabel'), '要求核准')
  const geometry = await ui(
    `(() => {const b=document.querySelector('.session-composer .composer-approval-trigger').getBoundingClientRect(),m=document.querySelector('.composer-approval-menu'),r=m.getBoundingClientRect();return {gap:b.top-r.bottom,left:r.left-b.left,width:r.width,radius:parseFloat(getComputedStyle(m).borderRadius),rows:[...m.querySelectorAll('[role=menuitemradio]')].map(e=>({label:e.ariaLabel,description:document.getElementById(e.getAttribute('aria-describedby')).textContent,icons:e.querySelectorAll('svg').length})),fits:r.top>=0 && r.right<=innerWidth && r.bottom<=innerHeight}})()`,
  )
  assert(
    geometry.fits &&
      geometry.gap >= 6 &&
      geometry.gap <= 10 &&
      Math.abs(geometry.left) < 2 &&
      Math.abs(geometry.width - 330) < 1 &&
      geometry.radius > 0,
    JSON.stringify(geometry),
  )
  assert.deepEqual(
    geometry.rows.map((e) => e.label),
    ['要求核准', '代我核准', '完整存取權'],
  )
  assert(geometry.rows.every((e) => e.description.length > 5))
  assert.deepEqual(
    geometry.rows.map((e) => e.icons),
    [1, 1, 1],
  )
  assert.match(geometry.rows[0].description, /讀取專案.*進度免問.*改檔.*執行指令/)
  assert.match(geometry.rows[1].description, /AI.*額外核准.*必要時/)
  assert.equal(await ui("document.querySelector('.composer-approval-manage').textContent.trim()"), '會話權限')
  const capability = await ui("window.neo.request('bootstrap').then(b => b.fullAccessAvailable)")
  assert.equal(typeof capability, 'boolean')
  if (process.platform === 'win32') assert.equal(capability, true, 'The desktop fixture has a native runner')
  assert.equal(
    await ui('document.querySelector(\'[role="menuitemradio"][aria-label="完整存取權"]\').disabled'),
    !capability,
  )
  if (capability) assert.match(geometry.rows[2].description, /執行指令.*控制電腦免逐次核准.*另行授權/)
  await key('Home')
  assert.equal(await ui('document.activeElement.ariaLabel'), '要求核准')
  await key('ArrowDown')
  assert.equal(await ui('document.activeElement.ariaLabel'), '代我核准')
  await key('End')
  assert.equal(await ui("document.activeElement.matches('.composer-approval-manage')"), true)
  await key('Escape')
  await until(isClosed, 'Escape dismissal')
  assert.equal(await ui('document.activeElement.matches(' + JSON.stringify(trigger) + ')'), true)
  await key('ArrowUp')
  await waitLegacy()
  assert.equal(await ui('document.activeElement.ariaLabel'), capability ? '完整存取權' : '代我核准')
  await ui(
    'document.querySelector(".session-composer textarea").dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}))',
  )
  await until(isClosed, 'dismissal on outside pointer input')
  await click(trigger)
  await click(options + '[aria-label="要求核准"]')
  await until(isClosed, 'selection')
  await until("document.querySelector('.composer-approval-trigger:enabled')?.textContent === '要求核准'", 'saved selection')
  const loaded = new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
  win.reload()
  await loaded
  await click(trigger)
  await waitCheck('要求核准')
  assert.deepEqual(
    await ui("[...document.querySelectorAll('.composer-approval-menu [role=menuitemradio]')].map(e=>e.querySelectorAll('svg').length)"),
    [2, 1, 1],
  )
  if (process.env.IH_NEO_APPROVAL_CAPTURE) {
    await captureHighlight(win,ui,until,'.composer-approval-menu [aria-checked="true"]',process.env.IH_NEO_APPROVAL_CAPTURE)
  }
  await key('Escape')
  await until(isClosed, 'closed after reload')
  const answers = []
  for (const decision of ['拒絕', '允許一次']) {
    const text = '請把費率函式、呼叫端與測試一起更新。' + decision
    await ui(
      '{const e=document.querySelector(".session-composer textarea");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(e,' +
        JSON.stringify(text) +
        ');e.dispatchEvent(new Event("input",{bubbles:true}))}',
    )
    await click('.session-composer [aria-label="送出訊息"]')
    await until('!!document.querySelector(".neo-permission-detail summary")','permission details control')
    await click('.neo-permission-detail summary')
    const args = JSON.parse(
      await until('document.querySelector(".neo-approval-request .neo-permission-detail[open] pre")?.textContent', 'patch approval'),
    )
    assert.equal(await ui('document.querySelector(".neo-approval-request code").textContent'), 'apply_patch')
    for (const file of ['price.mjs', 'caller.mjs', 'test/price.test.mjs', 'obsolete.txt'])
      assert(args.input.includes(file))
    const refs = execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/ih-neo/operations'], {
      cwd: process.argv[process.argv.indexOf('--workspace') + 1],
      encoding: 'utf8',
      windowsHide: true,
    })
    assert.equal(refs, '')
    await click('.neo-approval-request button', decision)
    const expected = decision === '拒絕' ? 'Fixture declined.' : 'Fixture accepted.'
    await until(
      'document.querySelector(".timeline")?.textContent.includes(' +
        JSON.stringify(expected) +
        ') && !!document.querySelector(\'.session-composer [aria-label="送出訊息"]\')',
      'settled ' + decision,
    )
    answers.push(expected)
  }
  const data = await ui("window.neo.request('open',{sessionId:'approval'}).then(r=>r.events)")
  const decisions = data.filter((x) => x.fact.type === 'tool/approval').map((x) => x.fact)
  assert.deepEqual(data.filter(x => x.fact.type === 'input/admitted').map(x => x.fact.approval), ['ask-changes', 'ask-changes'])
  assert.deepEqual(
    decisions.map((d) => d.decision),
    ['deny', 'allow'],
  )
  await click('button[aria-label="工作台工具"]')
  await click('[role="menuitem"]', '檢閱')
  await until('document.querySelector(".neo-review .neo-file-row")', 'review tree')
  const changes = await ui("[...document.querySelectorAll('.neo-review .neo-file-row')].map(e=>e.title)")
  for (const file of ['price.mjs', 'caller.mjs', 'test/price.test.mjs', 'obsolete.txt'])
    assert(changes.includes(file), JSON.stringify(changes))
  await until(
    'document.querySelector(".session-composer").clientWidth < 36 * parseFloat(getComputedStyle(document.documentElement).fontSize)',
    'compact composer beside review',
  )
  await click(trigger)
  await waitCheck('要求核准')
  const narrow = await ui(
    `(()=>{const m=document.querySelector('.composer-approval-menu').getBoundingClientRect(),b=document.querySelector('.session-composer .composer-approval-trigger');return {labelHidden:getComputedStyle(b.querySelector('span')).display==='none',fits:m.top>=0&&m.left>=0&&m.right<=innerWidth&&m.bottom<=innerHeight,accessible:b.ariaLabel}})()`,
  )
  assert(
    narrow.fits && narrow.labelHidden && narrow.accessible.includes('要求核准'),
    JSON.stringify(narrow),
  )
  return {
    geometry,
    narrow,
    answers,
    changes,
    decisions: decisions.map((d) => ({ request: d.request, callId: d.callId, decision: d.decision })),
  }
}
app.once('browser-window-created', (_event, win) => {
  // This fixture exercises the real renderer and native worker without taking the desktop foreground.
  win.show = () => {}
  win.setSkipTaskbar(true)
  win.webContents.setBackgroundThrottling(false)
  win.webContents.once('did-finish-load', () =>
    setImmediate(async () => {
      try {
        win.setContentSize(1150, 780)
        await fs.writeFile(receipt, JSON.stringify(await run(win)))
      } catch (error) {
        await fs.writeFile(receipt + '.error', error.stack)
        process.exitCode = 1
      } finally {
        app.quit()
      }
    }),
  )
})
require(process.env.IH_NEO_APPROVAL_MAIN)
