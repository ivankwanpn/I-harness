// Hold the recovered response until the user has opened the first attempt in usage.
const { app } = require('electron')
const fs = require('node:fs/promises')
const path = require('node:path')
const { createServer } = require('node:http')
const { once } = require('node:events')
const assert = require('node:assert/strict')
const {
  IH_NEO_QA_FOLDER: dir,
  IH_NEO_QA_SOURCE: repo,
  IH_NEO_QA_MODE: mode,
  IH_CONFIG_DIR: config,
} = process.env
const sessionId = 'retry-ui'
const release = Promise.withResolvers(),
  calls = []
const peer = createServer(async (req, res) => {
  calls.push([req.method, req.url])
  req.resume()
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (frame) => res.write('data: ' + JSON.stringify(frame) + '\n\n')
  const usage = (i, c, o) => ({
    prompt_tokens: i,
    prompt_tokens_details: { cached_tokens: c },
    completion_tokens: o,
    total_tokens: i + o,
  })
  if (calls.length === 1) {
    send({ choices: [], usage: usage(137, 96, 3) })
    send({ error: { code: 'server_error', message: 'Synthetic temporary failure' } })
    res.end()
    return
  }
  await release.promise
  send({ choices: [{ index: 0, delta: { content: '本次核對完成。' }, finish_reason: null }] })
  send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: usage(153, 128, 7) })
  res.end('data: [DONE]\n\n')
})
async function verify(win) {
  const ui = (s) => win.webContents.executeJavaScript(s)
  const rpc = (name, p = {}) =>
    ui('window.neo.request(' + JSON.stringify(name) + ',' + JSON.stringify({ sessionId, ...p }) + ')')
  const wait = async (fn, label) => {
    const end = Date.now() + 16000
    do {
      if (await fn()) return
      await new Promise((r) => setTimeout(r, 60))
    } while (Date.now() < end)
    throw Error('Missing ' + label)
  }
  const click = async (expr) => {
    await wait(() => ui('!!(' + expr + ')&&!(' + expr + ').disabled'), expr)
    await ui('(' + expr + ').click()')
  }
  const loaded = (s) => wait(() => ui('!!document.querySelector(' + JSON.stringify(s) + ')'), s)
  const composer = '.composer-input:not(:disabled)'
  const panel = async () => {
    await click("[...document.querySelectorAll('button')].find(b=>b.ariaLabel==='設定'||b.title==='設定')")
    await click(
      "[...document.querySelectorAll('.neo-settings nav button')].find(b=>b.textContent.trim()==='用量統計')",
    )
  }
  async function expectView(pending) {
    const [input, hit, miss, total] = pending ? [137, 96, 41, 140] : [290, 224, 66, 300]
    await wait(
      () =>
        ui(
          'document.querySelector(".neo-usage-statistics")?.ariaBusy==="false"&&document.querySelector(".neo-cache-read strong")?.textContent==="' +
            hit +
            '"',
        ),
      'known cache hits ' + hit,
    )
    const note = await ui('document.querySelector(".neo-usage-notes").textContent')
    assert.equal(note.includes('重試結果待確認'), pending)
    const table = await ui(
      `Array.from(document.querySelectorAll('.neo-usage-breakdown tbody tr'),r=>['input','hit','miss','total'].map(k=>r.querySelector('[data-col="'+k+'"]').firstChild.textContent))`,
    )
    assert.deepEqual(table, [[input, hit, miss, total].map(String)])
    const page = await rpc('usage/requests')
    assert.equal(page.totalRequests, 1)
    const [r] = page.rows
    assert.equal(r.outcome, pending ? 'retry-pending' : 'end')
    assert.equal(r.attempts.length, pending ? 1 : 2)
    assert.equal(r.totals.total, total)
    return { input, hit, miss, total, attempts: r.attempts.length, outcome: r.outcome }
  }
  await loaded(composer)
  await ui(
    `(()=>{const e=document.querySelector('.composer-input');e.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,'核對最新一筆帳目');e.dispatchEvent(new Event('input',{bubbles:true}));return true})()`,
  )
  await click("document.querySelector('[aria-label=送出訊息]')")
  await wait(() => calls.length >= 2, 'second attempt')
  await panel()
  const pending = await expectView(true)
  await click("document.querySelector('.neo-usage-overview > summary')")
  await click("document.querySelector('.neo-trend-plot button[aria-disabled=false]')")
  await loaded('.neo-miss-row')
  assert((await ui('document.querySelector(".neo-miss-row").textContent')).includes('重試結果待確認'))
  await click("document.querySelector('.neo-miss-row')")
  await loaded('.neo-miss-row + .neo-request-detail table')
  const detail = await ui('document.querySelector(".neo-misses .neo-request-detail").textContent')
  assert(detail.includes('重試結果待確認') && detail.includes('已知費用小計'))
  const measured = await ui(
    '[...document.querySelectorAll(".neo-misses .neo-request-detail tbody tr:first-child td")].map(n=>n.textContent)',
  )
  assert.deepEqual(measured.slice(0, 6), ['137', '96', '41', '未回報', '3', '140'])
  await ui('document.querySelector(".neo-misses").scrollIntoView({block:"center",behavior:"instant"})')
  await ui('document.activeElement?.blur()')
  await ui('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
  await fs.writeFile(path.join(dir, 'retry-progress.png'), (await win.webContents.capturePage()).toPNG())
  release.resolve()
  await click("document.querySelector('[aria-label=更新用量]')")
  const final = await expectView(false)
  const reloaded = once(win.webContents, 'did-finish-load')
  win.webContents.reload()
  await reloaded
  await loaded(composer)
  await panel()
  const cold = await expectView(false)
  assert.deepEqual(cold, final)
  assert.deepEqual(calls, Array(2).fill(['POST', '/v1/chat/completions']))
  return { build: (await rpc('bootstrap')).build, wire: calls.length, pending, final, cold }
}
async function finish(error) {
  if (error) await fs.writeFile(path.join(dir, 'error.txt'), String(error.stack))
  release.resolve()
  peer.closeAllConnections()
  peer.close()
  app.quit()
}
;(async () => {
  assert.equal(path.resolve(config), path.resolve(dir, 'settings'))
  peer.listen(0, '127.0.0.1')
  await once(peer, 'listening')
  await fs.mkdir(config)
  const providers = {
    control: {
      protocol: 'openai-completions',
      displayName: '重試用量',
      baseURL: 'http://127.0.0.1:' + peer.address().port,
      apiKeyEnv: 'QA_RETRY',
      models: [{ id: 'book' }],
    },
  }
  await fs.writeFile(
    path.join(config, 'settings.json'),
    JSON.stringify({
      modelRetryLimit: 1,
      llm: { providers, defaultModel: { provider: 'control', model: 'book' } },
    }),
    { flag: 'wx' },
  )
  await fs.writeFile(
    path.join(config, 'credentials.json'),
    JSON.stringify({ refs: { QA_RETRY: 'loopback-only' } }),
    { flag: 'wx' },
  )
  app.once('browser-window-created', (_, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', () =>
      setImmediate(async () => {
        try {
          await fs.writeFile(path.join(dir, 'verified.json'), JSON.stringify(await verify(win), null, 2))
        } catch (e) {
          return finish(e)
        }
        await finish()
      }),
    )
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(repo, 'apps/desktop/src/main.cjs'))
})().catch(finish)
