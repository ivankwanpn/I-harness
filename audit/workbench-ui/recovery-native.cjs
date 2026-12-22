// Real Electron renderer and worker. The only provider is the loopback server
// below. Each run uses the test harness's private profile and workspace.
const { app } = require('electron')
const { createServer } = require('node:http')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs/promises')

const dir = process.env.IH_NEO_QA_FOLDER
const cfg = process.env.IH_CONFIG_DIR
const sessionId = 'recover-ui'
const interrupt = '確認停止等候'
const continueAfter = '檢查短暫斷線'
const partial = '檢查部分回覆'
const fragment = '交付前仍需核對的項目'
const requests = [], errors = []
const peer = createServer(async (req, res) => {
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    const text = body.messages.at(-1)?.content
    assert.equal(req.method, 'POST')
    assert.ok([interrupt, continueAfter, partial].includes(text), 'unexpected model turn')
    requests.push({ id:[interrupt,continueAfter,partial].indexOf(text), at:Date.now() })
    if (text === interrupt || (text === continueAfter && requests.length === 2)) {
      res.writeHead(503, {'content-type':'application/json', 'retry-after': text === interrupt ? '7' : '2'})
      res.end(JSON.stringify({error:{code:'server_error', message:'Service busy'}}))
      return
    }
    res.writeHead(200, {'content-type':'text/event-stream'})
    function send(frame) { res.write('data: ' + JSON.stringify(frame) + '\n\n') }
    send({choices:[{index:0,delta:{content:text === partial ? fragment : '服務已恢復。'},finish_reason:null}]})
    if (text === partial) {
      await delay(180)
      res.end()
      return
    }
    send({choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:11,completion_tokens:5,total_tokens:16}})
    res.end('data: [DONE]\n\n')
  } catch (error) {
    errors.push(String(error))
    res.writeHead(400).end()
  }
})

async function verify(win) {
  const ui = (fn, ...args) => win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const wait = async (name, test) => {
    const end = Date.now() + 20000
    do {
      if (errors.length) throw Error(errors.join('\n'))
      const found = await test()
      if (found) return found
      await delay(65)
    } while (Date.now() < end)
    throw Error('Missing ' + name)
  }
  const capture = async name => {
    await ui(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))
    await fs.writeFile(path.join(dir, name + '.png'), (await win.webContents.capturePage()).toPNG())
  }
  const text = () => ui(() => document.body.innerText)
  const status = () => ui(() => document.querySelector('.neo-retry-progress')?.innerText ?? '')
  const active = () => ui(() => !!document.querySelector('.neo-retry-progress button:not(:disabled)'))
  const ready = async () => wait('idle composer', () => ui(() => {
    const button = document.querySelector('[data-action="composer-primary"]')
    return button?.ariaLabel === '送出訊息' && document.querySelector('.composer-input:not(:disabled)')
      ? button.disabled : false
  }))
  const submit = async prompt => {
    await ready()
    await ui(prompt => {
      const editor = document.querySelector('.composer-input')
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(editor,prompt)
      editor.dispatchEvent(new Event('input',{bubbles:true}))
    }, prompt)
    await wait('send button', () => ui(() => !!document.querySelector('[data-action="composer-primary"]:not(:disabled)')))
    await ui(() => document.querySelector('[data-action="composer-primary"]').click())
  }
  const reload = async () => {
    const loaded = once(win.webContents, 'did-finish-load')
    win.webContents.reload()
    await loaded
    await wait('reopen', () => ui(() => !!document.querySelector('.composer-input')))
  }
  await submit(interrupt)
  await wait('live retry', active)
  const waiting = await status()
  assert.match(waiting, /等候重試/)
  assert.match(waiting, /503/)
  assert.match(waiting, /1\s*\/\s*2/)
  assert.match(waiting, /最早可重試時間/)
  const deadline = await ui(() => document.querySelector('.neo-retry-details time')?.dateTime)
  assert.ok(Date.parse(deadline) >= requests[0].at + 6500)
  await capture('waiting')
  await reload()
  await wait('same wait on reconnect', active)
  assert.equal(await ui(() => document.querySelector('.neo-retry-details time')?.dateTime), deadline)
  assert.equal(requests.length, 1)
  await ui(() => document.querySelector('.neo-retry-progress button').click())
  await ready()
  await wait('stopped', async () => (await status()).includes('已停止重試'))
  await reload()
  await ready()
  assert.equal(await active(), false)
  const cancelled = await status()
  assert.match(cancelled, /已停止重試/)
  await delay(Math.max(0, Date.parse(deadline) + 250 - Date.now()))
  assert.equal(requests.length, 1)
  await submit(continueAfter)
  await wait('second wait', active)
  await wait('successful retry', async () => (await text()).includes('服務已恢復。'))
  await ready()
  assert.equal(await status(), '')
  assert.equal(requests.length, 3)
  assert.ok(requests[2].at - requests[1].at >= 1900)
  await submit(partial)
  await wait('partial answer', async () => (await text()).includes(fragment))
  await ready()
  await reload()
  await ready()
  const restored = await wait('saved answer', async () => {
    const body = await text()
    return body.includes(fragment) && body
  })
  assert.equal(restored.split(fragment).length - 1, 1)
  assert.match(restored, /中斷前的回覆/)
  await capture('partial-response')
  assert.deepEqual(requests.map(q => q.id), [0,1,1,2])
  const counts = await ui(sessionId => window.neo.request('usage/requests',{sessionId}),sessionId)
  return { waiting, cancelled, requests, deadline, reported:counts.totalRequests,
    attempts:counts.rows.map(r=>r.attempts.length), extraRequests:0, partialCopies:1 }
}

async function run() {
  assert.equal(cfg, path.join(dir,'settings'))
  assert.equal(process.env.IH_NEO_HOME, path.join(dir,'state'))
  assert.equal(process.env.IH_NEO_DESKTOP_HOME, path.join(dir,'profile'))
  peer.listen(0,'127.0.0.1')
  await once(peer,'listening')
  await fs.mkdir(cfg)
  const providers = { control:{protocol:'openai-completions', displayName:'重試驗收',
    baseURL:'http://127.0.0.1:' + peer.address().port, apiKeyEnv:'QA_RECOVER', models:[{id:'book'}]} }
  await fs.writeFile(path.join(cfg,'settings.json'),JSON.stringify({
    modelRetryLimit:2, llm:{providers,defaultModel:{provider:'control',model:'book'}},
  }),{flag:'wx'})
  await fs.writeFile(path.join(cfg,'credentials.json'),JSON.stringify({refs:{QA_RECOVER:'loopback-only'}}),{flag:'wx'})
  app.once('browser-window-created', (_,win) => {
    win.webContents.once('did-finish-load', () => setImmediate(async () => {
      try {
        await fs.writeFile(path.join(dir,'verified.json'),JSON.stringify(await verify(win),null,2))
      } catch (error) {
        await fs.writeFile(path.join(dir,'error.txt'), String(error.stack) + '\n' + JSON.stringify(requests))
        await fs.writeFile(path.join(dir,'failed.png'),(await win.webContents.capturePage()).toPNG())
      } finally {
        peer.closeAllConnections()
        peer.close()
        app.quit()
      }
    }))
  })
  require(process.env.IH_NEO_QA_MODE==='portable' ? './src/main.cjs' :
    path.join(process.env.IH_NEO_QA_SOURCE,'apps/desktop/src/main.cjs'))
}
run().catch(async error => {
  await fs.writeFile(path.join(dir,'error.txt'), String(error.stack))
  peer.close()
  app.quit()
})
