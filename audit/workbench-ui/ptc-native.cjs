// Run the normal settings, approval, timeline and restore surfaces in a private desktop profile.
const { app } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { setTimeout: pause } = require('node:timers/promises')
const { IH_NEO_QA_FOLDER: folder, IH_NEO_QA_SOURCE: source, IH_NEO_QA_MODE: mode, IH_CONFIG_DIR: config } = process.env
const sessionId = 'ptc-ui'
const file = 'april-note.md'
const expected = '四月結帳日為 30 日。\n'
const question = '讀取帳本，搜尋四月的結帳日，新增中文交接備註並核對兩份檔案。若沒有補充說明就略過。計算從 23 日到結帳日還有幾天。'
const privateLine = 'End of the recorded note.'
const missing = 'optional-april-details.md'
const pattern = 'April closes'
const calculation = '計算距離結帳日的天數'
const rows = '.neo-recorded-tool[data-tool="run_code"][data-tool-state]'
const first = [
  "const ledger = await tools.read_file({path:'README.md'})",
  "const line = ledger.content.split('\\n')[1]",
  "const translate = (text: string) => '四月結帳日為 ' + text.match(/\\d+/)[0] + ' 日。\\n'",
  'inspect(line)',
].join('\n')
const mixed = [
  "await tools.todo_write({todos:[{content:'建立交接備註',status:'in_progress'}]})",
  "const body = translate(line)",
  "await tools.write({path:'april-note.md',content:body})",
  "const note = await tools.read({path:'april-note.md'})",
  "await tools.todo_write({todos:[{content:'建立交接備註',status:'completed'}]})",
  "inspect(note.content)",
].join('\n')

// Each entry is one real program, including calls made via SDK aliases.
// Only the selected values and public call outcomes should reach the model.
const steps = [
  { id: 'ledger', description: '讀取四月結帳規則', code: first,
    calls: ['read_file'], value: 'April closes on day 30.' },
  { id: 'search', description: '查找四月結帳規則',
    code: `const results = await tools.search_text({pattern:${JSON.stringify(pattern)},glob:'README.md'}); inspect(results.matches.length)`,
    calls: ['search_text'], value: 1 },
  { id: 'note', description: '建立並核對交接備註', code: mixed,
    calls: ['todo_write', 'create_workspace_file', 'read_file', 'todo_write'], value: expected },
  { id: 'compare', description: '交叉核對帳本與備註', code: [
    "const pair = await Promise.all([tools.read({path:'README.md'}), tools.read({path:'april-note.md'})])",
    "inspect(pair[0].content.includes('30') && pair[1].content.includes('30'))",
  ].join('\n'), calls: ['read_file', 'read_file'], value: true },
  { id: 'optional', description: '檢查補充說明',
    code: `try { await tools.read_file({path:${JSON.stringify(missing)}}) } catch (error) { inspect('未找到補充說明') }`,
    calls: ['read_file'], value: '未找到補充說明', caught: true },
  { id: 'days', description: calculation, code: 'inspect(30 - 23)', calls: [], value: 7 },
]

async function scenario(win, proof, healthy) {
  const ui = (fn, ...args) => win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const wait = async (read, label) => {
    const until = Date.now() + 20000
    while (Date.now() < until) {
      healthy()
      const value = await read()
      if (value) return value
      await pause(65)
    }
    throw Error('Timed out at ' + label)
  }
  const tap = (selector, text = '') => wait(() => ui((selector, text) => {
    const el = [...document.querySelectorAll(selector)].find(x =>
      x.getClientRects().length && !x.disabled && (!text || x.textContent.includes(text)))
    if (!el) return false
    el.scrollIntoView({ block: 'nearest' })
    el.click()
    return true
  }, selector, text), text || selector)
  const capture = async (name) => {
    await ui(async () => {
      await document.fonts.ready
      return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))
    })
    await pause(140)
    await fs.writeFile(path.join(folder, name), (await win.webContents.capturePage()).toPNG())
    proof.screenshots.push(name)
  }
  const settled = () => wait(() => ui(() => document.querySelector('.timeline')?.innerText.includes('已新增 april-note.md') &&
    !!document.querySelector('.session-composer [data-action=composer-primary][type=submit]')), 'settled reply')
  const summaries = async () => {
    await wait(() => ui((selector, count) => {
      const group = document.querySelector('.work-stage-heading[aria-expanded=false]')
      if (group) { group.click(); return false }
      const items = [...document.querySelectorAll(selector)]
      return items.length === count && items.every(row => row.querySelector('.neo-recorded-summary')?.getClientRects().length)
    }, rows, steps.length), 'all program rows')
    await ui(selector => document.querySelectorAll(selector)[2].scrollIntoView({block:'center', behavior:'instant'}), rows)
    await ui(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))
    const list = await ui(selector => [...document.querySelectorAll(selector)].map(row => {
      const summary = row.querySelector('.neo-recorded-summary')
      const name = summary.querySelector('.neo-recorded-name')
      const status = summary.querySelector('.neo-recorded-status')
      const icon = [...summary.querySelectorAll('svg')].find(el =>
        !el.closest('.neo-recorded-status') && !el.classList.contains('neo-recorded-arrow'))
      const box = summary.getBoundingClientRect()
      return {
        state: row.dataset.toolState, name: name?.title, visible: name?.innerText.replace(/\s+/gu,' '),
        width: row.clientWidth, status: status?.textContent.trim(),
        expanded: summary.getAttribute('aria-expanded'),
        icon: icon && [...icon.classList].find(cls => cls.startsWith('lucide-')),
        fits: box.left >= -1 && box.right <= innerWidth + 1 && summary.scrollWidth <= summary.clientWidth + 1 &&
          status?.getBoundingClientRect().right <= box.right + 1 && name?.getBoundingClientRect().width > 0,
      }
    }), rows)
    assert.equal(list.length, steps.length)
    for (const [i, item] of list.entries()) {
      const failed = steps[i].caught === true
      assert.equal(item.state, failed ? 'failed' : 'success', steps[i].id)
      assert.equal(item.expanded, 'false', steps[i].id)
      assert(item.status.includes(failed ? '失敗' : '已完成'), JSON.stringify(item))
      assert(item.fits && item.icon && item.name, JSON.stringify(item))
      assert.doesNotMatch(item.name, /執行 PTC 程式|tools\.|inspect\(/)
      assert(!item.name.includes(privateLine))
    }
    const [read, search, write, pair, caught, compute] = list
    assert(read.name.includes('讀取檔案') && read.name.includes('README.md'), read.name)
    assert(search.name.includes('搜尋文字') && search.name.includes(pattern), search.name)
    assert(write.name.includes('更新待辦') && write.name.includes('新增檔案'), write.name)
    assert(write.name.includes('讀取檔案') && write.visible.includes('更新待辦'), write.name)
    assert.equal(write.visible.includes('讀取檔案'), write.width > 540)
    assert.equal(write.visible.includes('+1'), write.width <= 540)
    assert.match(pair.name, /讀取檔案.*×\s*2/)
    assert(caught.name.includes('讀取檔案') && caught.name.includes(missing), caught.name)
    assert(compute.name.includes(calculation), compute.name)
    assert.equal(read.icon, caught.icon)
    assert.notEqual(read.icon, search.icon)
    assert.notEqual(read.icon, compute.icon)
    assert.equal(await ui(text => document.body.innerText.includes(text), privateLine), false)
    // Keep timings, session identities and absolute paths out of the cross-build proof.
    return list.map(({ name, state, icon }) => ({ name, state, icon }))
  }
  const reload = async () => {
    const before = proof.requests
    await new Promise(resolve => {
      win.webContents.once('did-finish-load', resolve)
      win.webContents.reload()
    })
    await settled()
    assert.deepEqual(await summaries(), proof.summaries)
    assert.equal(await ui(() => !!document.querySelector('.neo-approval-request')), false)
    healthy()
    assert.equal(proof.requests, before)
  }
  win.setContentSize(1220, 884)
  await wait(() => ui(() => !!document.querySelector('.session-composer textarea:enabled')), 'composer')
  await ui((id) => {
    window.ptcAudit = { cards: [], writes: 0, ended: 0, requests: [], dispatched: [], allowed: false, invalid: false }
    window.neo.onEvent((event) => {
      if (event.sessionId !== id) return
      const state = window.ptcAudit
      if (event.record?.fact.type === 'tool/request') {
        for (const call of event.record.fact.calls)
          if (call.name === 'run_code') state.requests.push({ request: event.record.revision, callId: call.id })
      }
      if (event.type === 'ptc/dispatch') {
        const { request, callId, tool, index } = event
        if (!state.requests.some(entry => entry.request === request && entry.callId === callId) ||
            !Number.isSafeInteger(index) || index < 1 ||
            (tool === 'create_workspace_file' && !state.allowed) ||
            /"(?:args|arguments|argumentsJson|argumentsPreview|code)"\s*:/.test(JSON.stringify(event)))
          state.invalid = true
        state.dispatched.push({ request, callId, tool, index })
      }
      if (event.type === 'approval/pending' && event.item) {
        const { tool, argumentsJson, repeatable, outerCallId } = event.item
        state.cards.push({ tool, args: JSON.parse(argumentsJson), repeatable, outerCallId })
      }
      if (event.record?.fact.type === 'turn/end') state.ended++
      if (event.record?.changeRevision) state.writes++
    })
    return true
  }, sessionId)
  const navigate = async () => {
    await tap('button[aria-label="設定"]')
    await tap('.neo-settings-group button', '擴充管理')
    return wait(() => ui(() => {
      const box = document.querySelector('.neo-session-tools .neo-ptc-mode')
      const control = box?.querySelector('button[role=switch]:enabled')
      if (!control || !box.innerText.includes('沿用對話的權限') || box.innerText.includes('唯讀')) return false
      control.scrollIntoView({block:'center'})
      return { checked: control.getAttribute('aria-checked'), count: box.querySelectorAll('button').length }
    }), 'scoped PTC settings')
  }
  const state = (enabled) => wait(() => ui((enabled) =>
    document.querySelector('.neo-ptc-mode-toggle:enabled')?.getAttribute('aria-checked') === enabled,
  String(enabled)), 'saved mode')
  assert.deepEqual(await navigate(), { checked: 'false', count: 1 })
  await tap('.neo-ptc-mode-toggle')
  await state(true)
  await capture('ptc-settings.png')
  await tap('[aria-label="返回會話"]')
  await tap('.session-composer .composer-approval-trigger')
  await tap('.composer-approval-menu [role="menuitemradio"][aria-label="要求核准"]')
  await wait(() => ui((text) => {
    const field = document.querySelector('.session-composer .composer-input:enabled')
    if (!field || !document.querySelector('.composer-approval-trigger:enabled[aria-label="核準模式 · 要求核准"]')) return false
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }, question), 'policy')
  await tap('.session-composer button[aria-label="送出訊息"]')
  const card = await wait(() => ui(() => {
    const button = document.querySelector('.neo-approval-request .neo-permission-allow:enabled')
    if (!button || !document.querySelector('.neo-approval-request').innerText.includes('april-note.md')) return false
    return window.ptcAudit.cards[0]
  }), 'exact file approval')
  assert.deepEqual(card, { tool:'create_workspace_file', args:{path:file,content:expected}, repeatable:false, outerCallId:'note' })
  const pending = await wait(() => ui((selector, file) => {
    const row = document.querySelector(selector + '[data-tool-state=pending] .neo-recorded-summary')
    const label = row?.querySelector('.neo-recorded-name')?.textContent
    if (!label?.includes('新增檔案') || !label.includes(file) ||
        !row.querySelector('.neo-recorded-status')?.textContent.includes('等待核准')) return
    row.scrollIntoView({block:'nearest'})
    return [...row.querySelector('svg').classList].find(cls => cls.startsWith('lucide-'))
  }, rows, file), 'pending file creation with target and icon')
  assert.equal(proof.requests, 3)
  assert.equal(await ui(() => window.ptcAudit.writes), 0)
  await capture('ptc-approval.png')
  assert.deepEqual(await ui(() => window.ptcAudit.dispatched.map(row => row.tool)),
    ['read_file', 'search_text', 'todo_write'])
  await ui(() => {
    const button = document.querySelector('.neo-approval-request .neo-permission-allow:enabled')
    button.addEventListener('click', () => { window.ptcAudit.allowed = true }, { capture: true, once: true })
    button.click()
    return true
  })
  await wait(() => ui(() => window.ptcAudit.ended === 1 &&
    document.querySelector('.neo-turn-changes')?.innerText.includes('april-note.md')), 'turn edits')
  await settled()
  proof.summaries = await summaries()
  assert.notEqual(pending, proof.summaries.at(-1).icon)
  await capture('ptc-summary.png')
  win.setContentSize(660, 800)
  await wait(() => ui(() => innerWidth <= 670), 'narrow window')
  assert.deepEqual(await summaries(), proof.summaries)
  await capture('ptc-narrow.png')
  win.setContentSize(1220, 884)
  await wait(() => ui(() => innerWidth > 1100), 'wide window')
  await tap(rows + ' .neo-recorded-summary', '新增檔案')
  proof.calls = await wait(() => ui(() => {
    const activity = document.querySelector('.neo-program-activity')
    if (!activity?.innerText.includes('四月結帳日為 30 日。')) return false
    activity.scrollIntoView({block:'center'})
    return [...activity.querySelectorAll('li')].map(x => x.dataset.status)
  }), 'selected output')
  assert.deepEqual(proof.calls, Array(4).fill('success'))
  assert.deepEqual(await ui(() => [...document.querySelectorAll('.neo-program-activity .neo-program-step')].map(s => s.title)),
    steps[2].calls)
  assert.equal(await ui(() => !!document.querySelector('.neo-recorded-raw[open]')), false)
  await capture('ptc-steps.png')
  await tap(rows + ' .neo-recorded-summary[aria-expanded=true]')
  const result = await ui(() => window.ptcAudit)
  assert.equal(result.cards.length, 1)
  assert(result.allowed && !result.invalid)
  assert.deepEqual(result.requests.map(row => row.callId), steps.map(step => step.id))
  const dispatches = result.dispatched.sort((a, b) => a.request - b.request || a.index - b.index)
  assert.deepEqual(dispatches, steps.flatMap((step, n) =>
    step.calls.map((tool, i) => ({ ...result.requests[n], tool, index: i + 1 }))))
  proof.dispatches = steps.map(step => dispatches.filter(row => row.callId === step.id).map(row => row.tool))
  assert.deepEqual(proof.dispatches.at(-1), [])
  assert.ok(result.writes > 0)
  assert.equal(proof.requests, steps.length + 1)
  await reload()
  await capture('ptc-reloaded.png')
  await tap('.neo-turn-changes .neo-change-file', file)
  await tap('.neo-restore-file')
  await wait(() => ui(() => !!document.querySelector('.neo-confirm-restore[data-removing=true]:enabled')), 'removal preview')
  await capture('ptc-restore.png')
  await tap('.neo-confirm-restore')
  await wait(() => ui(() => !!document.querySelector('.neo-restore-result') &&
    !!document.querySelector('.neo-restored')), 'restored file')
  await tap('.neo-restore-dialog footer button', '關閉')
  assert.equal((await navigate()).checked, 'true')
  await tap('.neo-ptc-mode-toggle')
  await state(false)
  await tap('[aria-label="返回會話"]')
  await settled()
  await reload()
  assert.equal((await navigate()).checked, 'false')
  const saved = await ui(async id => {
    const view = await window.neo.request('open', { sessionId: id })
    const facts = view.events.map(row => row.fact)
    return { starts: facts.filter(f => f.type === 'turn/start').length,
      results: facts.filter(f => f.type === 'tool/result').map(f => f.callId) }
  }, sessionId)
  assert.deepEqual(saved, { starts: 1, results: steps.map(step => step.id) })
  healthy()
  assert.equal(proof.requests, steps.length + 1)
  Object.assign(proof, { approvals:result.cards.length, retained:true, restored:true, disabled:true,
    reloads: 2, passiveRequests: proof.requests - steps.length - 1 })
}

;(async () => {
  const { startLocalModels } = await import(pathToFileURL(path.join(source, 'audit/local-model-server.mjs')))
  const proof = { requests: 0, screenshots: [] }
  let failure
  const peer = await startLocalModels({
    handleTool({ body, offered, result }) {
      try {
        proof.requests++
        assert.deepEqual(offered, ['run_code'])
        assert.ok(!JSON.stringify(body).includes(privateLine))
        const previous = steps[proof.requests - 2]
        if (previous) {
          assert.equal(result?.id, previous.id)
          const run = JSON.parse(result.content)
          assert.equal(run.status, 'completed')
          assert.equal(run.value, previous.value)
          assert.deepEqual(run.calls.map(call => call.tool), previous.calls)
          assert.deepEqual(run.calls.map(call => call.status),
            previous.calls.map(() => previous.caught ? 'error' : 'success'))
        }
        const next = steps[proof.requests - 1]
        if (next) return { tool: 'run_code', id: next.id, args: { code: next.code, description: next.description } }
        assert.equal(proof.requests, steps.length + 1)
        return { text:'四月結帳日為 30 日。已新增 april-note.md 並確認檔案內容。' }
      } catch (error) { failure = error; return { text:'Verification failed.' } }
    },
  })
  await fs.mkdir(config, {recursive:true})
  const llm = {
    providers:{ control:{displayName:'月結帳本', protocol:'openai-completions',
      baseURL:peer.baseUrl, apiKeyEnv:'QA_PTC', models:[{id:'book',contextWindow:32000}] }},
    defaultProvider:'control', defaultModel:'book',
  }
  await fs.writeFile(path.join(config,'settings.json'),JSON.stringify({llm}),{flag:'wx'})
  await fs.writeFile(path.join(config,'credentials.json'),JSON.stringify({refs:{QA_PTC:'fixture'}}),{flag:'wx'})
  app.once('browser-window-created', (_,win) => {
    win.webContents.once('did-finish-load', () => setImmediate(async () => {
      try {
        await scenario(win, proof, () => { if(failure) throw failure })
        await fs.writeFile(path.join(folder,'verified.json'),JSON.stringify(proof,null,2))
      } catch (error) {
        await fs.writeFile(path.join(folder,'failure.png'),(await win.webContents.capturePage()).toPNG()).catch(()=>{})
        await fs.writeFile(path.join(folder,'error.txt'),String(error.stack))
      } finally {
        await peer.close()
        app.quit()
      }
    }))
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(source,'apps/desktop/src/main.cjs'))
})().catch(async (error) => {
  await fs.writeFile(path.join(folder,'error.txt'),String(error.stack))
  app.quit()
})
