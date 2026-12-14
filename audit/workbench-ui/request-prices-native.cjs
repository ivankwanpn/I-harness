const { app } = require('electron'),
  fs = require('node:fs/promises'),
  path = require('node:path'),
  assert = require('node:assert/strict'),
  { pathToFileURL } = require('node:url')
const d = process.env.IH_NEO_QA_FOLDER,
  src = process.env.IH_NEO_QA_SOURCE,
  mode = process.env.IH_NEO_QA_MODE,
  id = 'price-book'
const wait = async (fn, label) => {
  const end = Date.now() + 18000
  do {
    const r = await fn()
    if (r) return r
    await new Promise((ok) => setTimeout(ok, 60))
  } while (Date.now() < end)
  throw Error(label)
}
;(async () => {
  const { startLocalModels } = await import(pathToFileURL(path.join(src, 'audit/local-model-server.mjs')))
  const peer = await startLocalModels({
    usage: () => ({
      prompt_tokens: 1000,
      prompt_tokens_details: { cached_tokens: 800 },
      completion_tokens: 100,
    }),
    handleTool: () => ({ text: 'The synthetic invoice amounts are ready to inspect.' }),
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
            displayName: '驗收用模型',
            baseURL: peer.baseUrl,
            apiKeyEnv: 'QA_PRICE',
            models: [{ id: 'deepseek-flash', contextWindow: 32768 }],
          },
        },
        defaultProvider: 'control',
        defaultModel: 'deepseek-flash',
      },
    }),
  )
  await fs.writeFile(
    path.join(cfg, 'credentials.json'),
    JSON.stringify({ refs: { QA_PRICE: 'loopback-only' } }),
  )
  app.once('browser-window-created', (_, w) => {
    w.webContents.setBackgroundThrottling(false)
    w.webContents.once('did-finish-load', () =>
      setImmediate(async () => {
        const ui = (s) => w.webContents.executeJavaScript(s),
          rpc = (k, p = {}) => ui('window.neo.request(' + JSON.stringify(k) + ',' + JSON.stringify(p) + ')')
        const click = async (expr) => {
          await wait(() => ui('!!(' + expr + ')'), 'Missing ' + expr)
          await ui('(' + expr + ').click()')
        }
        const exact = (s, t) =>
          '[...document.querySelectorAll(' +
          JSON.stringify(s) +
          ')].find(e=>e.textContent.trim()===' +
          JSON.stringify(t) +
          ')'
        const set = async (expr, v) =>
          ui(
            '(()=>{const e=(' +
              expr +
              ');Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),"value").set.call(e,' +
              JSON.stringify(v) +
              ');e.dispatchEvent(new Event(e.tagName==="SELECT"?"change":"input",{bubbles:true}));return true})()',
          )
        const cases = () =>
          rpc('usage/requests', { sessionId: id, prices: 'deepseek-public' }).then((p) => p.rows[0])
        const text = (s) => ui('document.querySelector(' + JSON.stringify(s) + ')?.innerText || ""')
        async function editor() {
          await click(exact('.neo-expense button', '編輯模型價目'))
          await wait(() => ui("!!document.querySelector('.neo-price-editor')"), 'No editor')
        }
        const billingSelect =
          "[...document.querySelectorAll('.neo-price-editor select')].find(e=>[...e.options].some(o=>o.value==='subscription'))"
        async function save() {
          await click(exact('.neo-price-editor button', '儲存價目'))
          await wait(() => ui("!document.querySelector('.neo-price-editor')"), 'Editor did not complete')
        }
        let stage = 'bootstrap'
        try {
          const b = await wait(
            () => rpc('bootstrap').then((b) => b.initialSession === id && b.build),
            'No native book',
          )
          await wait(
            () => ui("!!document.querySelector('.composer-input:not(:disabled)')"),
            'Missing composer',
          )
          await ui(
            "window.priceEnds=0;window.neo.onEvent(e=>{if(e.record?.fact?.type==='turn/end')window.priceEnds++});true",
          )
          await set("document.querySelector('.composer-input')", 'Review the synthetic stock invoice.')
          await click('document.querySelector(\'[aria-label="送出訊息"]:not(:disabled)\')')
          await wait(() => ui('window.priceEnds===1'), 'No original reply')
          await click(
            "[...document.querySelectorAll('button')].find(e=>e.title==='設定'||e.getAttribute('aria-label')==='設定')",
          )
          await click(exact('.neo-settings nav button', '用量統計'))
          stage = 'custom rate'
          await editor()
          for (const [k, v] of [
            ['幣別', 'HKD'],
            ['一般輸入', '5'],
            ['快取讀取單價', '1'],
            ['輸出單價', '7'],
          ])
            await set('document.querySelector(' + JSON.stringify('input[aria-label="' + k + '"]') + ')', v)
          await click(
            "[...document.querySelectorAll('.neo-price-match')].find(e=>e.textContent.includes('寫入')).querySelector('input')",
          )
          await save()
          await wait(() => cases().then((r) => r.pricing?.cost === 0.0025), 'Wrong saved charge')
          stage = 'receipt'
          await set('document.querySelector(\'[aria-label="用量統計範圍"]\')', id)
          await click("document.querySelector('.neo-usage-requests > summary')")
          await click('document.querySelector(\'table[aria-label="逐筆模型請求"] tbody button\')')
          await wait(
            () => text('.neo-receipt-cost').then((s) => s.includes('HKD 0.0025')),
            'Missing subtotal',
          )
          await click(exact('.neo-receipt-cost summary', '查看各次嘗試的計價明細'))
          await wait(
            () => text('.neo-receipt-cost table').then((s) => s.includes('已計入一般輸入')),
            'Combined rows were ambiguous',
          )
          assert.equal(await ui("!!document.querySelector('.neo-public-quote')"), false)
          await click(exact('.neo-receipt-cost button', '用 DeepSeek 公開牌價試算'))
          await wait(
            () =>
              text('.neo-public-quote').then(
                (s) => s.includes('USD 0.0001848') && s.includes('USD 0.0000924'),
              ),
            'Missing explicit reference',
          )
          assert.equal(await ui("document.querySelector('.neo-receipt-cost details').open"), true)
          await click(exact('.neo-public-formula summary', '查看原 token 與算式'))
          await wait(
            () =>
              text('.neo-public-formula').then(
                (t) =>
                  t.includes('800 × (0.15 − 0.003)') &&
                  t.includes('USD 0.0000924') &&
                  t.includes('200 × 0.15'),
              ),
            'Untraceable public calculation',
          )
          await click(exact('.neo-public-formula summary', '查看原 token 與算式'))
          await ui(
            "(async()=>{const e=document.querySelector('.neo-public-quote');e.scrollIntoView({behavior:'instant',block:'center'});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));return true})()",
          )
          await new Promise((r) => setTimeout(r, 200))
          await fs.writeFile(
            path.join(d, 'public-reference.png'),
            (await w.webContents.capturePage()).toPNG(),
          )
          const original = await cases()
          assert.equal(original.pricing.currency, 'HKD')
          assert.equal(original.pricing.cacheReadDifference, 0.0032)
          stage = 'independent billing entries'
          await editor()
          await set(billingSelect, 'subscription')
          await save()
          const ambiguous = await wait(
            () => cases().then((r) => r.pricing.billing === 'unknown' && !r.referenceAvailable && r),
            'Ambiguous old route received a charge',
          )
          const pair = (await rpc('usage/statistics')).priceList.catalog
          assert.deepEqual(pair.map((e) => e.billing).sort(), ['api', 'subscription'])
          assert.equal(ambiguous.pricing.cost, null)
          await editor()
          await set(billingSelect, 'subscription')
          await click(exact('.neo-price-editor button', '移除價目'))
          await wait(() => ui("!document.querySelector('.neo-price-editor')"), 'Removal did not finish')
          const final = await cases()
          assert.deepEqual(final.pricing, original.pricing)
          const prices = (await rpc('usage/statistics')).priceList
          assert.equal(prices.catalog.length, 1)
          assert.equal(prices.catalog[0].rates.cacheWrite, 'input')
          assert.equal(peer.calls.length, 1)
          await fs.writeFile(
            path.join(d, 'verified.json'),
            JSON.stringify({
              build: b,
              mode,
              realComposer: true,
              modelCalls: 1,
              currency: 'HKD',
              estimated: original.pricing.cost,
              readDifference: original.pricing.cacheReadDifference,
              publicScenarios: original.publicReference.scenarios.map((s) => ({
                id: s.id,
                cost: s.cost,
                delta: s.cacheReadDifference,
              })),
              revision: prices.revision,
              keptApiTariff: true,
              ambiguousCharge: null,
            }),
          )
        } catch (e) {
          await fs.writeFile(
            path.join(d, 'error.txt'),
            stage +
              '\n' +
              e.stack +
              '\n' +
              (await text('.neo-settings')
                .then((s) => s.slice(-1700))
                .catch(() => '')),
          )
        } finally {
          await peer.close()
          app.quit()
        }
      }),
    )
  })
  require(
    mode === 'portable'
      ? path.join(process.resourcesPath, 'app/src/main.cjs')
      : path.join(src, 'apps/desktop/src/main.cjs'),
  )
})().catch(async (e) => {
  await fs.writeFile(path.join(d, 'error.txt'), e.stack)
  app.quit()
})
