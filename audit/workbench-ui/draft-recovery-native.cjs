const { app } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const {
  IH_NEO_QA_FOLDER: dir,
  IH_NEO_QA_SOURCE: repo,
  IH_NEO_QA_MODE: mode,
  IH_CONFIG_DIR: config,
} = process.env
const gates = [],
  packets = []
let peer
const reviews = []
function inspectReview(body, offered, result) {
  const step = reviews.push({ offered })
  assert.deepEqual([...offered].sort(), step === 3 ? [] : ['review_read', 'review_search'])
  const input = JSON.stringify(body.messages)
  assert(!input.includes('第一份附件') && !input.includes('第二份附件'))
  if (step === 1) {
    assert(input.includes('README.md') && !input.includes('April closes'))
    return { tool: 'review_search', id: 'match', args: { query: 'April' } }
  }
  if (step === 2) {
    const {
      matches: [hit],
    } = JSON.parse(result.content)
    return { tool: 'review_read', id: 'excerpt', args: { id: hit.id, offset: hit.offset } }
  }
  assert.equal(step, 3)
  assert(JSON.parse(result.content).content.startsWith('April closes on day 30.'))
  return { text: 'README.md 記載四月於 30 日結帳。' }
}
async function poll(f, label) {
  const limit = Date.now() + 16000
  do {
    if (await f()) return
    await new Promise((r) => setTimeout(r, 45))
  } while (Date.now() < limit)
  throw Error('Missing ' + label)
}
async function verify(win) {
  const ui = (s) => win.webContents.executeJavaScript(s)
  const input = 'document.querySelector(".composer-input")'
  const primary = 'document.querySelector("[data-action=composer-primary]")'
  const click = async (expr) => {
    await poll(() => ui('Boolean(' + expr + ')&&!(' + expr + ').disabled'), expr)
    await ui('(' + expr + ').click()')
  }
  const ready = () => poll(() => ui('!!' + input + ' && !' + input + '.disabled'), 'open editor')
  const fill = async (text) => {
    await ready()
    await ui(
      '(()=>{const box=' +
        input +
        '; box.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(box,' +
        JSON.stringify(text) +
        ');box.setSelectionRange(box.value.length,box.value.length);box.dispatchEvent(new Event("input",{bubbles:true}));return true})()',
    )
  }
  const command = async (kind) => {
    // A completed attachment receipt can re-enable the editor before the
    // previous focus restoration frame. Wait for the real editor to settle.
    await ready()
    await ui('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))')
    await fill('/' + kind)
    const focus=await ui('(()=>{const box='+input+';return {enabled:!box.disabled,focused:box===document.activeElement,value:box.value,selection:box.selectionEnd}})()')
    assert.deepEqual(focus,{enabled:true,focused:true,value:'/'+kind,selection:kind.length+1})
    await click(
      '[...document.querySelectorAll(".neo-slash-menu [role=option]")].find(b=>b.querySelector("code").textContent===' +
        JSON.stringify('/' + kind) +
        ')',
    )
  }
  const label = () => ui(primary + '.ariaLabel')
  const go = async (text) => {
    await click(
      '[...document.querySelectorAll(".neo-nav-sessions button")].find(b=>b.title===' +
        JSON.stringify(text) +
        ')',
    )
    await ready()
  }
  const sendAndHold = async (text) => {
    const count = packets.length
    const gate = peer.holdNextEnd(75000)
    gates.push(gate)
    await fill(text)
    await click(primary)
    await poll(
      async () => packets.length === count + 1 && (await label()) === '停止回合',
      'held live response',
    )
    return gate
  }
  const reload = async (pending = false) => {
    const loaded = new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
    win.webContents.reload()
    await loaded
    if (pending) await poll(() => ui('!!document.querySelector(".neo-pending-receipt")'), 'pending receipt')
    else await ready()
  }
  const expected = async (text, action) => {
    await poll(() => ui(input + '.value===' + JSON.stringify(text)), 'draft ' + text)
    assert.equal(await label(), action, 'Wrong delivery for restored draft: ' + text)
  }
  const first = '先核對第一張月結單',
    second = '同時核對另一個帳戶',
    aside = '只在旁問回答這個問題',
    steer = '把更新送給第二個回合'
  const a = await sendAndHold(first)
  await command('btw')
  await fill(aside)
  await expected(aside, '送出旁問')
  await reload()
  await expected(aside, '送出旁問')
  assert.equal(packets.length, 1)
  const sessionId = 'draft-ui'
  const selected = 'document.querySelector(".neo-nav-sessions [aria-current=page]")?.dataset.sessionId'
  await poll(async () => (await ui(selected)) === sessionId, 'original session after reload')
  await click('document.querySelector(".neo-nav-new")')
  await poll(
    () => ui(`(() => {
      const id = ${selected}
      const editor = ${input}
      return id && id !== ${JSON.stringify(sessionId)} && !!document.querySelector('.neo-empty-title')
        && !document.querySelector('.neo-picker, [aria-modal=true]')
        && editor?.offsetWidth && !editor.disabled && editor === document.activeElement
        && editor.value === '' && ${primary}?.ariaLabel === '送出訊息'
    })()`),
    'focused blank second session',
  )
  assert.equal(
    await ui(`window.neo.request('review', {sessionId: ${selected}, statistics: true}).then(r => r.source)`),
    'index',
    'New chat uses the workspace index',
  )
  assert.equal(packets.length, 1)
  const b = await sendAndHold(second)
  await command('steer')
  await fill(steer)
  await expected(steer, '引導目前回合')
  await go(first)
  await expected(aside, '送出旁問')
  assert.equal(packets.length, 2)
  await click(primary)
  await poll(async () => packets.length === 3 && (await label()) === '停止回合', 'side prompt')
  assert(packets[2].includes(aside))
  await go(second)
  await expected(steer, '引導目前回合')
  await click(primary)
  await poll(() => ui('!!document.querySelector(".neo-queued")'), 'pending steer')
  b.release()
  await poll(async () => packets.length === 4 && (await label()) === '送出訊息', 'steered completion')
  assert(packets[3].includes(steer))
  await go(first)
  await poll(async () => (await label()) === '停止回合', 'still waiting for first answer')
  await command('btw')
  const pending = '請暫時不要轉成一般對話'
  await fill(pending)
  a.release()
  await poll(() => ui('!document.querySelector(".neo-stop-link")'), 'original turn ended')
  await reload()
  assert.equal(await ui(input + '.value'), pending)
  assert.equal(await ui(primary + '.disabled'), true)
  assert.equal(packets.length, 4)
  await click('document.querySelector(".neo-delivery-hint button")')
  await expected(pending, '送出訊息')
  await click(primary)
  await poll(
    async () => packets.length === 5 && (await ui(input + '.value===""')) && (await label()) === '送出訊息',
    'explicit send',
  )
  assert(packets[4].includes(pending))
  assert(packets.every((p, i) => i === 2 || !p.includes(aside)))
  assert(gates.every((g) => !g.expired()))
  await reload()
  assert.equal(await ui(input + '.value'), '')
  assert.equal(packets.length, 5)
  // Hold only the first synthetic FileReader. A second session must accept
  // the complete clipboard item while the first session is preparing its image.
  const { PNG, GIF } = await import(pathToFileURL(path.join(repo, 'test/fixtures/images.mjs')))
  await ui(`(()=>{
    const read=FileReader.prototype.readAsDataURL
    FileReader.prototype.readAsDataURL=function(file) {
      if(file.name!=='first.png')return read.call(this,file)
      FileReader.prototype.readAsDataURL=read
      window.releaseImage=()=>read.call(this,file)
    }
    return true
  })()`)
  const paste = async (name, text, image, mime) =>
    ui(`(()=>{
    const data=new DataTransfer()
    data.setData('text/plain',${JSON.stringify(text)})
    data.items.add(new File([Uint8Array.from(atob(${JSON.stringify(image)}),c=>c.charCodeAt(0))],${JSON.stringify(name)},{type:${JSON.stringify(mime)}}))
    document.querySelector('.composer-input').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}))
    return true
  })()`)
  const visibleImage = (name) =>
    ui(
      '!![...document.querySelectorAll(".neo-draft-image button")].find(b=>b.ariaLabel?.includes(' +
        JSON.stringify(name) +
        '))',
    )
  await paste('first.png', '第一份附件', PNG, 'image/png')
  await poll(() => ui("typeof window.releaseImage==='function'"), 'first image held')
  await go(second)
  await poll(() => ui(input + '.value===""'), 'second editor')
  await paste('second.gif', '第二份附件', GIF, 'image/gif')
  await expected('第二份附件', '送出訊息')
  await poll(() => visibleImage('second.gif'), 'image on second session while first reader is held')
  await go(first)
  await expected('第一份附件', '送出訊息')
  await ui('window.releaseImage();true')
  await poll(() => visibleImage('first.png'), 'first image restored')
  assert(!(await visibleImage('second.gif')))
  await go(second)
  await expected('第二份附件', '送出訊息')
  await poll(() => visibleImage('second.gif'), 'second session saved image')
  assert(!(await visibleImage('first.png')))
  await click(primary)
  await poll(async () => packets.length === 6 && (await label()) === '送出訊息', 'second image submit')
  assert(packets[5].includes('第二份附件') && packets[5].includes(GIF) && !packets[5].includes(PNG))
  assert(!packets[5].includes('第一份附件'))
  await reload()
  await expected('第一份附件', '送出訊息')
  await poll(() => visibleImage('first.png'), 'untouched draft after reload')
  assert.equal(packets.length, 6)
  await click(primary)
  await poll(async () => packets.length === 7 && (await label()) === '送出訊息', 'first image submit')
  assert(packets[6].includes('第一份附件') && packets[6].includes(PNG))
  assert(!packets[6].includes('第二份附件') && !packets[6].includes(GIF))
  // Enter from the operator's slash command. Verify the actual visible cost
  // control, file picker, receipt and cold replay on the same conversation.
  await command('review')
  const panel = '.neo-model-work '
  const widget = (s) => 'document.querySelector(' + JSON.stringify(panel + s) + ')'
  const toggle = widget('.neo-review-choice input'),
    start = widget('button[type=submit]')
  await poll(() => ui('!!' + toggle), 'scoped review choice')
  assert.equal(await ui(toggle + '.checked'), false)
  await ui(
    `(()=>{const box=${widget('textarea')}; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(box,'請核對四月份的結帳日，註明來源。');box.dispatchEvent(new Event('input',{bubbles:true}));return true})()`,
  )
  await click(toggle)
  await poll(
    () => ui(start + '.disabled&&' + widget('.neo-review-requests input') + '?.value==="3"'),
    'selection required',
  )
  await click(widget('.neo-review-chips button[aria-expanded]'))
  await click(
    '[...document.querySelectorAll(".neo-file-menu [role=option]")].find(el=>el.textContent.includes("README.md"))',
  )
  await poll(
    () => ui('!!' + widget('.neo-review-chips [title="README.md"]') + '&&!' + start + '.disabled'),
    'selected evidence',
  )
  const snap = async (name) =>
    fs.writeFile(path.join(dir, name + '.png'), (await win.webContents.capturePage()).toPNG())
  await snap('review-form')
  await click(start)
  const job = widget('.neo-model-jobs li button')
  await poll(() => ui(job + '?.textContent.includes("3 / 3")'), 'all recorded review requests')
  assert.equal(reviews.length, 3)
  await click(job)
  await poll(
    () => ui('document.querySelector(".neo-model-result")?.textContent.includes("30 日結帳")'),
    'selected answer',
  )
  const receipt = await ui('document.querySelector(".neo-context-facts").innerText')
  for (const i of [1, 2, 3]) assert(receipt.includes('第 ' + i + ' 步'))
  const rows = await ui(
    '[...document.querySelectorAll(".neo-job-usage tr")].map(r=>[...r.cells].map(c=>c.textContent))',
  )
  assert.deepEqual(rows, [
    ['步驟', '輸入', '命中', '未命中', '輸出'],
    ['第 1 步', '100', '0', '100', '5'],
    ['第 2 步', '200', '70', '130', '7'],
    ['第 3 步', '300', '170', '130', '9'],
    ['合計', '600', '240', '360', '21'],
  ])
  await snap('review-result')
  await reload()
  await command('review')
  await poll(
    () =>
      ui(
        toggle +
          '?.checked&&' +
          widget('.neo-review-requests input') +
          '?.value==="3"&& !' +
          start +
          '.disabled',
      ),
    'scoped intent after reboot',
  )
  await click(start)
  await poll(
    () => ui('!' + start + '.disabled&&' + job + '?.textContent.includes("3 / 3")'),
    'review receipt after reboot',
  )
  assert.equal(reviews.length, 3)
  assert.equal(packets.length, 7)
  // Exercise the native persistence boundary with a synthetic, isolated session.
  await click('document.querySelector("[aria-label=收合右側欄]")')
  const { sessionScope } = await ui('window.neo.request("bootstrap")')
  const draftKey = JSON.stringify(['neo-workspace', sessionScope, 'draft', sessionId])
  const saved = () => ui('JSON.parse(localStorage.getItem(' + JSON.stringify(draftKey) + '))')
  const save = (body) =>
    ui(
      'localStorage.setItem(' +
        JSON.stringify(draftKey) +
        ',' +
        JSON.stringify(JSON.stringify(body)) +
        ');true',
    )
  const message = '確認四月的月結日期'
  await fill(message)
  assert.equal((await saved()).text, message)
  await ui(`window.qaWrite=Storage.prototype.setItem
    Storage.prototype.setItem=function(k,v){
      if(k===${JSON.stringify(draftKey)}&&JSON.parse(v).inputId)throw Error('Simulated quota')
      return window.qaWrite.call(this,k,v)
    };true`)
  await click(primary)
  await poll(() => ui('document.body.innerText.includes("無法保存這筆嘗試")'), 'quota stops before dispatch')
  assert.deepEqual(await saved(), { text: message })
  assert.equal(packets.length, 7)
  await ui('Storage.prototype.setItem=window.qaWrite;true')
  const selection = { profile: 'control', model: 'book' }
  await save({ text: message, selection: { ...selection, reasoningEffort: 'not-supported' } })
  await reload()
  await expected(message, '送出訊息')
  await click(primary)
  await poll(async () => !!(await saved()).retryInputId, 'original rejected before admission')
  const retry = (await saved()).retryInputId
  assert.equal(packets.length, 7)
  await click('document.querySelector("[aria-label^=核準模式]")')
  await click('document.querySelector("[role=menuitemradio][aria-label=要求核准]")')
  await poll(
    () => ui('document.querySelector("[aria-label^=核準模式]")?.ariaLabel.includes("要求核准")'),
    'reselected approval',
  )
  await click(primary)
  await poll(
    async () => packets.length === 8 && (await ui(input + '.value===""')) && (await label()) === '送出訊息',
    'retry using visible policy',
  )
  const opened = await ui('window.neo.request("open",{sessionId:"draft-ui"})')
  const caught = opened.events.filter((r) => r.fact.type === 'input/admitted' && r.fact.inputId === retry)
  assert.equal(caught.length, 1)
  assert.equal(caught[0].fact.approval, 'ask-all')
  const attempt = {
    text: '重新核對已受理的訊息',
    inputId: 'unacknowledged-qa',
    selection,
    approval: 'ask-all',
    attemptBirth: opened.birth,
  }
  await save(attempt)
  await reload(true)
  const verify = 'document.querySelector(".neo-pending-receipt .neo-action")'
  assert.equal(await ui(primary + '.disabled'), true)
  assert.equal(await ui(input + '.disabled'), true)
  await click(verify)
  await poll(
    () => ui('document.body.innerText.includes("暫時未找到受理紀錄")'),
    'missing receipt stays pending',
  )
  assert.deepEqual(await saved(), attempt)
  assert.equal(packets.length, 8)
  await snap('missing-receipt')
  // Model a window losing its notifications. Only the isolated test window is affected.
  const send = win.webContents.send
  const closed = Promise.withResolvers()
  win.webContents.send = function (channel, event, ...args) {
    if (channel === 'neo:event' && event?.sessionId === sessionId) {
      if (event.record?.fact.type === 'turn/end' && event.record.fact.inputId === attempt.inputId)
        closed.resolve()
      return
    }
    return send.call(this, channel, event, ...args)
  }
  try {
    await ui('window.neo.request("submit",' + JSON.stringify({ sessionId, ...attempt }) + ')')
    await closed.promise
    assert.equal(packets.length, 9)
    assert.deepEqual(await saved(), attempt)
    await click(verify)
    await poll(async () => (await saved()).text === '', 'known receipt consumes the original attempt')
  } finally {
    win.webContents.send = send
  }
  await reload()
  assert.equal(packets.length, 9)
  assert.equal(await ui(input + '.value'), '')
  await fill('保留附件說明作為草稿')
  const recording=await ui(`(async()=>{
    const canvas=document.createElement('canvas')
    canvas.width=480;canvas.height=272
    const stream=canvas.captureStream(12)
    const recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'})
    const done=Promise.withResolvers(),data=[]
    recorder.ondataavailable=event=>data.push(event.data)
    recorder.onstop=done.resolve
    recorder.onerror=done.reject
    recorder.start()
    const c=canvas.getContext('2d')
    for(let i=0;i<15;i++){
      c.fillStyle=['#24425f','#28533f','#4a3563'][Math.floor(i/5)]
      c.fillRect(0,0,480,272)
      c.fillStyle='#f0f5ff';c.font='bold 32px sans-serif'
      c.fillText('Monthly ledger',35,88)
      c.font='24px sans-serif'
      c.fillText(['1   Select April','2   Review report','3   Check totals'][Math.floor(i/5)],35,160)
      c.fillRect(35,212,26*(i+1),5)
      await new Promise(r=>setTimeout(r,90))
    }
    recorder.stop();await done.promise;stream.getTracks().forEach(t=>t.stop())
    const file=new File(data,'ledger-steps.webm',{type:'video/webm'})
    window.selectRecording=()=>{
      const transfer=new DataTransfer()
      transfer.items.add(file)
      const field=document.querySelector('.session-composer input[type=file]')
      field.files=transfer.files
      field.dispatchEvent(new Event('change',{bubbles:true}));return true
    }
    window.selectRecording()
    return file.size
  })()`)
  assert(recording>0)
  await poll(()=>ui("document.querySelector('.neo-video-attachment')?.innerText.includes('480 × 272')"),'real recording ready')
  assert.equal(await ui("document.querySelectorAll('.neo-frame-grid,.neo-frames').length"),0)
  assert.equal(await ui(primary+'.disabled'),true)
  await snap('video-unsupported')
  await click('document.querySelector(".neo-video-attachment button")')
  await poll(()=>ui("!document.querySelector('.neo-video-attachment')"),'removed video')
  await reload()
  assert.equal(await ui(input+'.value'),'保留附件說明作為草稿')
  assert.equal(packets.length,9)
  return {
    build: await ui("window.neo.request('bootstrap').then(x=>x.build)"),
    video:{container:'webm',manualPicking:false,blockedUnsupported:true,wire:0},
    sideOnly: true,
    draftAcrossReload: true,
    independentSteer: true,
    idleRequiresDecision: true,
    independentImageDrafts: true,
    scopedReview: { requests: reviews.length, steps: 3, replayed: 0 },
    delivery: { quotaBlocked: true, policy: 'ask-all', recovered: true, replayed: 0 },
    wire: packets.length,
  }
}
async function finish(error) {
  if (error) await fs.writeFile(path.join(dir, 'error.txt'), String(error.stack))
  for (const g of gates) g.release()
  await peer?.close()
  app.quit()
}
;(async () => {
  assert.equal(path.resolve(config), path.resolve(dir, 'settings'))
  const { startLocalModels } = await import(pathToFileURL(path.join(repo, 'audit/local-model-server.mjs')))
  peer = await startLocalModels({
    usage() {
      if (packets.length !== 7 || reviews.length >= 3) return
      const i = reviews.length
      return {
        prompt_tokens: 100 * (i + 1),
        prompt_tokens_details: { cached_tokens: [0, 70, 170][i] },
        completion_tokens: 5 + 2 * i,
      }
    },
    handleTool({ body, offered, result }) {
      if (packets.length === 7 && reviews.length < 3) return inspectReview(body, offered, result)
      packets.push(JSON.stringify(body.messages))
      return { text: '已收到本機對帳訊息。' }
    },
  })
  assert.equal(new URL(peer.baseUrl).hostname, '127.0.0.1')
  await fs.mkdir(config)
  const providers = {
    control: {
      protocol: 'openai-completions',
      displayName: '草稿對照',
      baseURL: peer.baseUrl,
      apiKeyEnv: 'QA_DRAFT',
      models: [{ id: 'book', inputModalities: ['text', 'image'] }],
    },
  }
  await fs.writeFile(
    path.join(config, 'settings.json'),
    JSON.stringify({ llm: { providers, defaultModel: { provider: 'control', model: 'book' } } }),
    { flag: 'wx' },
  )
  await fs.writeFile(
    path.join(config, 'credentials.json'),
    JSON.stringify({ refs: { QA_DRAFT: 'local-only' } }),
    { flag: 'wx' },
  )
  app.once('browser-window-created', (_, win) => {
    win.webContents.on('console-message',(...args)=>{
      const msg=args.at(-1)?.message??args[2]
      if(msg)void fs.appendFile(path.join(dir,'renderer.log'),String(msg).slice(0,400)+'\n')
    })
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', () =>
      setImmediate(async () => {
        try {
          await fs.writeFile(path.join(dir, 'verified.json'), JSON.stringify(await verify(win), null, 2))
        } catch (e) {
          await fs.writeFile(path.join(dir,'error.png'),(await win.webContents.capturePage()).toPNG())
          return finish(e)
        }
        await finish()
      }),
    )
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(repo, 'apps/desktop/src/main.cjs'))
})().catch(finish)
