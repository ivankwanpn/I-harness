// Start twice with the same isolated home. The second OS process must recover a verified native receipt.
const { app } = require('electron'),
  fs = require('node:fs/promises'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const { pathToFileURL } = require('node:url')
const d = process.env.IH_NEO_QA_FOLDER,
  repo = process.env.IH_NEO_QA_SOURCE,
  mode = process.env.IH_NEO_QA_MODE,
  phase = process.env.IH_NEO_QA_PHASE,
  id = 'cache-book'
const file = (n) => path.join(d, n)
const wait = async (fn, msg) => {
  const end = Date.now() + 18000
  do {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 55))
  } while (Date.now() < end)
  throw Error(msg)
}
;(async () => {
  const inspect = phase === 'inspect',
    again = phase === 'restore' || inspect,
    before = again && JSON.parse(await fs.readFile(file('seed.json'), 'utf8'))
  const { startLocalModels } = await import(pathToFileURL(path.join(repo, 'audit/local-model-server.mjs')))
  let bytes, sha
  const peer = await startLocalModels({
    port: again ? before.port : 0,
    usage: () => ({ prompt_tokens: 220, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens: 6 }),
    handleTool: async (r) => {
      await new Promise((done) => setTimeout(done, 900))
      bytes = r.bytes
      sha = r.wireSha256
      return { text: 'The invoice subtotal and recorded quantity agree.' }
    },
  })
  const cfg = process.env.IH_CONFIG_DIR
  await fs.mkdir(cfg, { recursive: true })
  await fs.writeFile(
    path.join(cfg, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          control: {
            protocol: 'openai-completions',
            displayName: '本機帳本驗收',
            baseURL: peer.baseUrl,
            apiKeyEnv: 'QA_CACHE_BOOK',
            models: [{ id: 'book', contextWindow: 32768 }],
          },
        },
        defaultProvider: 'control',
        defaultModel: 'book',
      },
    }),
  )
  await fs.writeFile(
    path.join(cfg, 'credentials.json'),
    JSON.stringify({ refs: { QA_CACHE_BOOK: 'loopback-only' } }),
  )
  app.once('browser-window-created', (_, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', () =>
      setImmediate(async () => {
        const ui = (js) => win.webContents.executeJavaScript(js),
          rpc = (k, p = {}) => ui('window.neo.request(' + JSON.stringify(k) + ',' + JSON.stringify(p) + ')')
        const element = async (expr) => wait(() => ui('!!(' + expr + ')'), 'Missing ' + expr),
          click = async (expr) => {
            await element(expr)
            await ui('(' + expr + ').click()')
          }
        const gear = async () => {
          await click(
            "[...document.querySelectorAll('button')].find(b=>b.title==='設定'||b.getAttribute('aria-label')==='設定')",
          )
          await click(
            "[...document.querySelectorAll('.neo-settings nav button')].find(b=>b.textContent.trim()==='用量統計')",
          )
        }
        try {
          const build = await wait(
            () => rpc('bootstrap').then((b) => b.initialSession === id && b.build),
            'Missing book',
          )
          await element("document.querySelector('.composer-input:not(:disabled)')")
          await gear()
          await click("document.querySelector('.neo-cache-pref > summary')")
          const toggle = "document.querySelector('.neo-cache-pref input[role=switch]:not(:disabled)')"
          await element(toggle)
          assert.equal(await ui('(' + toggle + ').checked'), again && !inspect)
          if (!again) {
            await click(toggle)
            await wait(() => ui('!!(' + toggle + ')?.checked'), 'Enable did not persist')
          }
          if (!inspect) {
            win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
            win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
            await wait(() => ui("!document.querySelector('.neo-settings')"), 'Close settings')
            const text = again
              ? 'Explain the same subtotal.'
              : 'Use this synthetic ledger for the stock review.'
            await ui(
              '(()=>{window.cacheEnds=0;window.neo.onEvent(e=>{if(e.record?.fact?.type==="turn/end")window.cacheEnds++});const e=document.querySelector(".composer-input");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(e,' +
                JSON.stringify(text) +
                ');e.dispatchEvent(new Event("input",{bubbles:true}));return true})()',
            )
            await click('document.querySelector(\'[aria-label="送出訊息"]:not(:disabled)\')')
            await wait(() => ui('window.cacheEnds===1'), 'No terminal turn')
            assert.equal(peer.calls.length, 1)
            await gear()
          }
          const selector = 'select[aria-label="用量統計範圍"]'
          await element(
            'document.querySelector(' + JSON.stringify(selector + ' option[value="cache-book"]') + ')',
          )
          await ui(
            '(()=>{const e=document.querySelector(' +
              JSON.stringify(selector) +
              ');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,"value").set.call(e,"cache-book");e.dispatchEvent(new Event("change",{bubbles:true}));return true})()',
          )
          await click("document.querySelector('.neo-usage-requests > summary')")
          await click('document.querySelector(\'table[aria-label="逐筆模型請求"] tbody button\')')
          await wait(
            () => ui("document.querySelector('.neo-request-detail')?.innerText.includes('供應商快取')"),
            'Missing local/provider distinction',
          )
          const detail = await ui("document.querySelector('.neo-request-detail').innerText")
          assert.ok(detail.includes('未命中'))
          assert.ok(detail.includes('重送會產生新請求'))
          assert.ok(detail.includes(again ? '已在重開後核對原用量收據' : '第一筆輸入'))
          const receipts = await rpc('usage/requests', { sessionId: id }),
            r = receipts.rows[0]
          assert.equal(r.inputComparison.checkpoint.state, again ? 'restored' : 'first')
          if (again) {
            assert.equal(r.inputComparison.previous.inputId, before.inputId)
            assert.equal(r.cacheEvidence.local.prefix, 'append')
            assert.equal(r.cacheEvidence.local.route, 'same')
          }
          assert.equal(r.cacheEvidence.provider.status, 'no-hit')
          assert.equal(r.totals.cacheRead, 0)
          await wait(
            () =>
              ui(`(async () => {
            const e = document.querySelector('.neo-request-detail')
            e.scrollIntoView({block:'center',behavior:'instant'})
            await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
            const box=e.getBoundingClientRect()
            return box.top>=0 && box.bottom<=innerHeight
          })()`),
            'Expanded receipt was not in view',
          )
          // Wait for Chromium's committed compositor frame on a background Windows desktop.
          await new Promise((r) => setTimeout(r, 200))
          if (inspect) assert.equal(peer.calls.length, 0)
          await fs.writeFile(file(phase + '.png'), (await win.webContents.capturePage()).toPNG())
          if (again && !inspect) {
            await click("document.querySelector('.neo-cache-pref > summary')")
            await click(
              "[...document.querySelectorAll('.neo-cache-pref button')].find(b=>b.textContent.includes('清除已儲存'))",
            )
            await wait(
              () => rpc('usage/cache-comparison').then((p) => p.revision >= 2 && !p.cleanupPending),
              'Clear',
            )
            await element(toggle)
            await click(toggle)
            await wait(
              () => rpc('usage/cache-comparison').then((p) => !p.enabled && !p.cleanupPending),
              'Disable',
            )
            assert.deepEqual(await rpc('usage/requests', { sessionId: id }), receipts)
          }
          await fs.writeFile(
            file(phase + '.json'),
            JSON.stringify({
              processId: process.pid,
              mode,
              build,
              port: new URL(peer.baseUrl).port,
              inputId: r.inputId,
              reported: r.cacheEvidence,
              wireCalls: peer.calls.length,
              bytes,
              sha,
              requests: receipts.totalRequests,
              controlsUsed: true,
            }),
          )
        } catch (e) {
          await fs.writeFile(
            file(phase + '-error.txt'),
            e.stack + '\n' + (await ui('document.body.innerText.slice(-1500)').catch(() => '')),
          )
        } finally {
          await peer.close()
          app.quit()
        }
      }),
    )
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(repo, 'apps/desktop/src/main.cjs'))
})().catch(async (e) => {
  await fs.writeFile(file(phase + '-error.txt'), e.stack)
  app.quit()
})
