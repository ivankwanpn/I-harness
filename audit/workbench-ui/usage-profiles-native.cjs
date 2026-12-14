// End-to-end coverage for identical model IDs served over separate local connections.
const { app } = require('electron')
const fs = require('node:fs/promises')
const path = require('node:path')
const assert = require('node:assert/strict')
const { pathToFileURL } = require('node:url')
const {
  IH_NEO_QA_FOLDER: dir,
  IH_NEO_QA_SOURCE: repo,
  IH_NEO_QA_MODE: mode,
  IH_CONFIG_DIR: cfg,
} = process.env
const id = 'routes-ui'
const peers = []
const packets = [
  [
    'local-a',
    'openai-completions',
    { prompt_tokens: 1800, prompt_tokens_details: { cached_tokens: 1550 }, completion_tokens: 43 },
    1550,
    250,
  ],
  [
    'local-b',
    'openai-completions',
    { prompt_tokens: 200, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens: 17 },
    10,
    190,
  ],
  ['local-c', 'openai-responses', { input_tokens: 350, output_tokens: 18 }, null, null],
  [
    'local-d',
    'anthropic-messages',
    { input_tokens: 80, cache_read_input_tokens: 300, cache_creation_input_tokens: 20, output_tokens: 22 },
    300,
    100,
  ],
  [
    'local-e',
    'openai-responses',
    { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 9 },
    0,
    100,
  ],
]
const wait = async (fn, what) => {
  const end = Date.now() + 16000
  do {
    if (await fn()) return
    await new Promise((done) => setTimeout(done, 60))
  } while (Date.now() < end)
  throw Error(what)
}
async function verify(win) {
  const ui = (s) => win.webContents.executeJavaScript(s)
  const rpc = (kind, p = {}) =>
    ui('window.neo.request(' + JSON.stringify(kind) + ',' + JSON.stringify(p) + ')')
  const click = async (expr) => {
    await wait(() => ui('!!(' + expr + ')'), 'Missing control ' + expr)
    await ui('(' + expr + ').click()')
  }
  const settled = (expr) =>
    wait(
      () =>
        ui(
          'document.querySelector(".neo-usage-statistics")?.getAttribute("aria-busy")==="false"&&(' +
            expr +
            ')',
        ),
      expr,
    )
  const screenshot = async (name) => {
    await ui('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
    await fs.writeFile(path.join(dir, name + '.png'), (await win.webContents.capturePage()).toPNG())
  }
  win.setContentSize(1440, 1020)
  await wait(() => ui('!!document.querySelector(".composer-input:not(:disabled)")'), 'Composer')
  await ui(
    "window.doneIds=[];window.neo.onEvent(e=>{const f=e.record?.fact;if(f?.type==='turn/end')window.doneIds.push(f.inputId)});true",
  )
  for (const [profile] of packets) {
    const inputId = 'count-' + profile
    await rpc('submit', {
      sessionId: id,
      inputId,
      text: '按連線核對今日用量 ' + profile,
      selection: { profile, model: 'cedar' },
      mode: 'read',
      approval: 'scoped',
    })
    await wait(
      () => ui('window.doneIds.includes(' + JSON.stringify(inputId) + ')'),
      'No response for ' + profile,
    )
  }
  await click(
    "[...document.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')==='設定'||b.title==='設定')",
  )
  await click(
    "[...document.querySelectorAll('.neo-settings nav button')].find(b=>b.textContent.trim()==='用量統計')",
  )
  const ring = 'document.querySelector(".neo-cache-read strong")?.textContent'
  await settled(ring + '==="1,860"')
  const { usage } = await rpc('usage/statistics')
  assert.equal(usage.knownInputTokens, 2850)
  assert.equal(usage.cacheReadTokens, 1860)
  assert.equal(usage.cacheMissTokens, 640)
  assert.equal(usage.comparableInputTokens, 2500)
  assert.equal(usage.comparableAttempts, 4)
  assert.equal(usage.cacheHitRate, 1860 / 2500)
  assert.equal(usage.models.length, 5)
  assert.equal(await ui('document.querySelector(".neo-hit [data-kind=hit] strong").textContent'), '74.4%')
  assert.match(await ui('document.querySelector(".neo-usage-notes").textContent'), /1,860 ÷ 2,500/)
  await ui('document.activeElement?.blur()')
  const table = '.neo-usage-breakdown'
  async function checkBreakdown(label) {
    const rows =
      await ui(`[...document.querySelectorAll('.neo-usage-breakdown tbody tr, .neo-usage-breakdown tfoot tr')].map(row => ({
      title: row.querySelector('th button')?.title ?? row.querySelector('th').textContent,
      values: ['input','hit','rate','miss','output','total'].map(key => {
        const cell=row.querySelector('[data-col="'+key+'"]')
        return cell?.getClientRects().length ? cell.firstChild.textContent.trim() : null
      })
    }))`)
    const expected = {
      'local-a · OpenAI Chat': ['1,800', '1,550', '86.11%', '250', '43', '1,843'],
      'local-b · OpenAI Chat': ['200', '10', '5%', '190', '17', '217'],
      'local-c · OpenAI Responses': ['350', '未回報', '無法計算', '未回報', '18', '368'],
      'local-d · Anthropic Messages': ['400', '300', '75%', '100', '22', '422'],
      'local-e · OpenAI Responses': ['100', '0', '0%', '100', '9', '109'],
    }
    assert.equal(rows.length, 6)
    for (const [route, values] of Object.entries(expected)) {
      const title = label === 'models' ? 'cedar · ' + route : route
      assert.deepEqual(rows.find((r) => r.title === title)?.values, values, title)
    }
    assert.deepEqual(rows.find((r) => r.title === '合計')?.values, [
      '2,850',
      '1,860',
      '74.4%',
      '640',
      '109',
      '2,959',
    ])
  }
  const group = (name) =>
    click(
      "[...document.querySelectorAll('" +
        table +
        " header button')].find(b=>b.textContent.trim()===" +
        JSON.stringify(name) +
        ')',
    )
  await settled('document.querySelectorAll(".neo-usage-breakdown tbody tr").length===5')
  await checkBreakdown('providers')
  const summary = await ui(`[...document.querySelectorAll('.neo-cache-legend strong')].map(e=>e.textContent)`)
  assert.deepEqual(summary, ['1,860', '640', '350'])
  const bars = await ui(
    `[...document.querySelectorAll('.neo-cache-track i')].map(e=>e.getBoundingClientRect().width/e.parentElement.getBoundingClientRect().width)`,
  )
  for (const [i, n] of [1860, 640, 350].entries()) assert(Math.abs(bars[i] - n / 2850) < 0.001)
  assert.equal(await ui("document.querySelector('.neo-usage-overview').open"), false)
  await screenshot('usage-profiles')
  await group('按模型')
  const entries = '[...document.querySelectorAll(".neo-usage-breakdown tbody tr th button")]'
  await settled(entries + '.every(b=>b.title.includes("cedar"))&&' + entries + '.length===5')
  await checkBreakdown('models')
  await ui(
    'document.querySelector(".neo-usage-breakdown").scrollIntoView({block:"center",behavior:"instant"})',
  )
  await screenshot('usage-models')
  const rows = []
  for (const [profile, , , hit, miss] of packets) {
    const meter = usage.models.find((r) => r.profile === profile && r.model === 'cedar')
    assert.equal(meter.attempts, 1)
    assert.equal(meter.cacheReadTokens, hit)
    assert.equal(meter.cacheMissTokens, miss)
    await group('按模型')
    await settled(entries + '.every(b=>b.title.includes("cedar"))&&' + entries + '.length===5')
    await click(entries + '.find(b=>b.title.includes(' + JSON.stringify(profile) + '))')
    const display = hit == null ? '未回報' : hit.toLocaleString('zh-Hant')
    await settled(
      ring +
        '===' +
        JSON.stringify(display) +
        '&&!!document.querySelector(\'table[aria-label="會話用量明細"]\')',
    )
    assert.equal(
      await ui(
        'document.querySelector(\'select[aria-label="用量供應商"]\').selectedOptions[0].textContent.split(" · ")[0]',
      ),
      profile,
    )
    rows.push({ profile, model: meter.model, protocol: meter.protocol, hit, miss })
    await click(
      "[...document.querySelectorAll('.neo-usage-reset button')].find(b=>b.textContent.includes('清除篩選'))",
    )
    await settled(ring + '==="1,860"')
  }
  assert.deepEqual(
    peers.map((p) => p.calls.length),
    [1, 1, 1, 1, 1],
  )
  return {
    checkedDisplayCells: 72,
    models: rows,
    cacheRead: usage.cacheReadTokens,
    miss: usage.cacheMissTokens,
    comparableInput: usage.comparableInputTokens,
    rate: usage.cacheHitRate,
  }
}
async function exit(error) {
  if (error) await fs.writeFile(path.join(dir, 'error.txt'), String(error.stack))
  await Promise.all(peers.map((p) => p.close()))
  app.quit()
}
;(async () => {
  assert.equal(path.resolve(cfg), path.resolve(dir, 'settings'))
  const { startLocalModels } = await import(pathToFileURL(path.join(repo, 'audit/local-model-server.mjs')))
  const providers = {}
  for (const [profile, protocol, usage] of packets) {
    const peer = await startLocalModels({ usage: () => usage })
    peers.push(peer)
    assert.equal(new URL(peer.baseUrl).hostname, '127.0.0.1')
    providers[profile] = {
      displayName: profile,
      protocol,
      baseURL: peer.baseUrl,
      apiKeyEnv: 'QA_METER',
      models: [{ id: 'cedar', name: 'Cedar' }],
    }
  }
  await fs.mkdir(cfg)
  await fs.writeFile(
    path.join(cfg, 'settings.json'),
    JSON.stringify({ llm: { providers, defaultModel: { provider: 'local-a', model: 'cedar' } } }),
    { flag: 'wx' },
  )
  await fs.writeFile(
    path.join(cfg, 'credentials.json'),
    JSON.stringify({ refs: { QA_METER: 'synthetic-qa' } }),
    { flag: 'wx' },
  )
  app.once('browser-window-created', (_, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', () =>
      setImmediate(async () => {
        try {
          const facts = await verify(win)
          await fs.writeFile(path.join(dir, 'verified.json'), JSON.stringify(facts, null, 2))
        } catch (e) {
          return exit(e)
        }
        await exit()
      }),
    )
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(repo, 'apps/desktop/src/main.cjs'))
})().catch(exit)
