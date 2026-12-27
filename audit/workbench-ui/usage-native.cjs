const { app } = require('electron'),
  fs = require('node:fs/promises'),
  path = require('node:path'),
  { pathToFileURL } = require('node:url')
const dir = process.env.IH_NEO_QA_FOLDER,
  repo = process.env.IH_NEO_QA_SOURCE,
  mode = process.env.IH_NEO_QA_MODE,
  id = 'usage-ui'
const wait = async (fn, msg, ms = 14000) => {
  const end = Date.now() + ms
  do {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 60))
  } while (Date.now() < end)
  throw Error(msg)
}
;(async () => {
  const { startLocalModels } = await import(pathToFileURL(path.join(repo, 'audit/local-model-server.mjs')))
  let calls = 0
  const packets = []
  const peer = await startLocalModels({
    usage() {
      calls++
      return calls === 1
        ? { prompt_tokens: 131, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens: 6 }
        : calls === 2
          ? { prompt_tokens: 200, prompt_tokens_details: { cached_tokens: 120 }, completion_tokens: 12 }
          : undefined
    },
    handleTool({ result, body }) {
      // Keep the actual wire inputs in this fixture only. Persist just the
      // comparison, never the instructions or schemas themselves.
      packets.push({
        model: body.model,
        tools: JSON.stringify(body.tools),
        instructions: body.messages.filter(m => m.role === 'system' || m.role === 'developer')
          .map(m => m.content).join('\n'),
      })
      if (calls === 1) return { tool: 'read_file', id: 'ledger_file', args: { path: 'README.md' } }
      if (calls === 2 && result?.id !== 'ledger_file') throw Error('Missing read result')
      return { text: calls === 2 ? '已讀取月結原文。' : '第二筆收據保留未回報的數值。' }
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
            displayName: '月結驗收',
            baseURL: peer.baseUrl,
            apiKeyEnv: 'QA_USAGE',
            models: [{ id: 'book', contextWindow: 32768 }],
          },
        },
        defaultProvider: 'control',
        defaultModel: 'book',
      },
    }),
  )
  await fs.writeFile(path.join(cfg, 'credentials.json'), JSON.stringify({ refs: { QA_USAGE: 'synthetic' } }))
  app.once('browser-window-created', (_, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', () =>
      setImmediate(async () => {
        const ui = (s) => win.webContents.executeJavaScript(s),
          rpc = (k, p = {}) =>
            ui(
              'window.neo.request(' + JSON.stringify(k) + ',' + JSON.stringify({ sessionId: id, ...p }) + ')',
            )
        const click = async (expr) => {
          await wait(() => ui('!!(' + expr + ')'), 'Missing control ' + expr)
          await ui('(' + expr + ').click()')
        }
        const pick = async (sel, value) =>
          ui(
            '(()=>{const e=document.querySelector(' +
              JSON.stringify(sel) +
              ');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,"value").set.call(e,' +
              JSON.stringify(value) +
              ');e.dispatchEvent(new Event("change",{bubbles:true}));return true})()',
          )
        const send = async (text, n) => {
          await ui(
            '(()=>{const e=document.querySelector(".composer-input");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(e,' +
              JSON.stringify(text) +
              ');e.dispatchEvent(new Event("input",{bubbles:true}));return true})()',
          )
          await click('document.querySelector(\'[aria-label="送出訊息"]:not(:disabled)\')')
          await wait(() => ui('window.usageProbeEnds===' + n), 'Missing committed reply')
        }
        try {
          await wait(() => ui('!!document.querySelector(".composer-input:not(:disabled)")'), 'Composer')
          await ui(
            "window.usageProbeEnds=0;window.neo.onEvent(e=>{if(e.record?.fact.type==='turn/end')window.usageProbeEnds++});true",
          )
          await send('讀取工作區的帳本。', 1)
          await send('保留沒有回報的資料。', 2)
          await click(
            "[...document.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')==='設定'||b.title==='設定')",
          )
          await click(
            "[...document.querySelectorAll('.neo-settings nav button')].find(b=>b.textContent.trim()==='用量統計')",
          )
          await wait(
            () => ui('!!document.querySelector(\'[aria-label="用量統計範圍"] option[value="usage-ui"]\')'),
            'No session with receipts',
          )
          const settled = (predicate, name) =>
            wait(
              () =>
                ui(
                  "document.querySelector('.neo-usage-statistics')?.getAttribute('aria-busy')==='false'&&(" +
                    predicate +
                    ')',
                ),
              name,
            )
          await settled(
            "document.querySelector('.neo-cache-read strong')?.textContent==='120'",
            'Missing absolute cache hits',
          )
          await click("document.querySelector('.neo-usage-overview > summary')")
          await settled(
            "document.querySelector('.neo-usage-overview').open&&document.querySelector('.neo-trend-plot')?.clientWidth>0",
            'Open daily trend',
          )
          const overview = await ui(`(() => ({
            series: [...document.querySelectorAll('.neo-trend-plot [data-series]')].map(g=>g.dataset.series),
            days: document.querySelectorAll('[data-day-index]').length,
            hits: document.querySelector('.neo-cache-read strong').textContent,
            rate: document.querySelector('.neo-hit [data-kind=hit] strong').textContent,
            coverage: document.querySelector('.neo-usage-notes').textContent,
            total: document.querySelector('.neo-trend-total').firstChild?.textContent,
            widthOk: document.querySelector('.neo-usage-statistics').scrollWidth<=document.querySelector('.neo-usage-statistics').clientWidth+1
          }))()`)
          if (
            overview.days !== 7 ||
            !overview.series.includes('hit') ||
            overview.hits !== '120' ||
            overview.total !== '349' ||
            !overview.coverage.includes('2／3') ||
            !overview.widthOk
          )
            throw Error('Unexpected usage chart ' + JSON.stringify(overview))
          await fs.writeFile(
            path.join(dir, 'usage-overview.png'),
            (await win.webContents.capturePage()).toPNG(),
          )
          await click('document.querySelector(\'[aria-label="長條圖"]\')')
          await settled(
            "document.querySelectorAll('.neo-trend-plot [data-series=hit] rect').length===1",
            'Cache bars',
          )
          await click("document.querySelector('.neo-trend-plot button[aria-disabled=false]')")
          await settled("document.querySelectorAll('[data-day-index]').length===1", 'Selected receipt day')
          overview.highestMisses = await ui(
            "[...document.querySelectorAll('.neo-miss-count strong')].map(el=>el.textContent)",
          )
          if (overview.highestMisses.join(',') !== '131,80')
            throw Error('Unexpected daily high misses ' + overview.highestMisses)
          await click("document.querySelector('.neo-miss-row')")
          await settled(
            "!!document.querySelector('.neo-misses .neo-request-detail')?.textContent.includes('131')",
            'Direct usage receipt',
          )
          await click("document.querySelector('.neo-miss-row')")
          await click(
            "[...document.querySelectorAll('.neo-usage-reset button')].find(b=>b.textContent.includes('返回期間趨勢'))",
          )
          await settled("document.querySelectorAll('[data-day-index]').length===7", 'Back to weekly view')
          await click('document.querySelector(\'[aria-label="折線圖"]\')')
          await click("document.querySelector('.neo-usage-breakdown tbody tr th button')")
          await settled(
            '!!document.querySelector(\'table[aria-label="模型用量明細"]\')',
            'Provider drilldown',
          )
          await click("document.querySelector('.neo-usage-breakdown tbody tr th button')")
          await settled('!!document.querySelector(\'table[aria-label="會話用量明細"]\')', 'Model drilldown')
          await click(
            "[...document.querySelectorAll('.neo-usage-reset button')].find(b=>b.textContent.includes('清除篩選'))",
          )
          await settled('!!document.querySelector(\'table[aria-label="供應商用量明細"]\')', 'Reset filters')
          await pick('[aria-label="用量統計範圍"]', id)
          await click("document.querySelector('.neo-usage-requests > summary')")
          const table = 'table[aria-label="逐筆模型請求"]'
          await wait(
            () => ui('document.querySelectorAll(' + JSON.stringify(table + ' > tbody > tr') + ').length===3'),
            'Wrong request count',
          )
          const seen = await rpc('usage/requests')
          if (seen.rows.length !== 3 || seen.totalRequests !== 3)
            throw Error('Expected three actual provider steps')
          const known = seen.rows.find((r) => r.totals.cacheRead === 120),
            first = seen.rows.find((r) => r.totals.cacheRead === 0),
            absent = seen.rows.find((r) => r.attempts[0].state === 'missing')
          if (!known?.inputComparison?.previous || !first || !absent || absent.totals.total !== null)
            throw Error('Missing observed comparisons or unknown coverage')
          await click(
            '[...document.querySelectorAll(' +
              JSON.stringify(table + ' > tbody > tr') +
              ')].find(row=>row.cells[2]?.textContent.trim()==="120")?.querySelector("button")',
          )
          const [initial, afterRead] = packets
          const comparison = known.inputComparison
          const wire = {
            sameModel: initial.model === afterRead.model,
            sameTools: initial.tools === afterRead.tools,
            firstStepGoalHint: initial.instructions.includes('proactively call create_goal') &&
              !afterRead.instructions.includes('proactively call create_goal'),
            stableBase: Boolean(afterRead.instructions) && initial.instructions.startsWith(
              afterRead.instructions + '\n\nIf the user asks for new work that needs sustained effort'),
          }
          if (!Object.values(wire).every(Boolean) || comparison.instructionsChanged !== true ||
            comparison.toolsChanged !== false || comparison.route !== 'same' ||
            !['inputId', 'step', 'start'].every(key => comparison.previous[key] === first[key]) ||
            comparison.previousMessages !== 1 || comparison.commonMessages !== comparison.previousMessages ||
            comparison.messages !== comparison.previousMessages + 2)
            throw Error('Wire and comparison mismatch ' + JSON.stringify({ wire, sameRoute: comparison.route,
              common: comparison.commonMessages, count: comparison.messages, prior: comparison.previousMessages }))
          await wait(
            () => ui(`(() => {
              const text = document.querySelector('.neo-request-comparison')?.textContent
              return ['保留上筆的全部 1 則訊息，續加 2 則','系統指令有變更','提供的工具相同','模型路由相同']
                .every(term => text?.includes(term))
            })()`),
            'Missing selected comparison',
          )
          if (
            !(await ui(
              "document.querySelector('[aria-label=\"每次模型嘗試的用量\"]')?.textContent.includes('212')",
            ))
          )
            throw Error('Original attempt detail lost')
          await ui("document.querySelector('.neo-request-detail').scrollIntoView({block:'center'});true")
          const navigationVisible = await ui(
            "(()=>{const b=document.querySelector('.neo-settings nav button[aria-current=page]').getBoundingClientRect();return b.top>=0&&b.bottom<=innerHeight})()",
          )
          if (!navigationVisible) throw Error('Settings navigation disappeared when reading a long receipt')
          await new Promise((r) => setTimeout(r, 180))
          await fs.writeFile(
            path.join(dir, 'request-detail.png'),
            (await win.webContents.capturePage()).toPNG(),
          )
          await pick('[aria-label="請求用途"]', 'summary')
          await wait(
            () => ui("document.querySelector('.neo-usage-requests')?.textContent.includes('沒有符合用途')"),
            'Misapplied purpose filter',
          )
          if (calls !== 3) throw Error('Browsing caused a provider call')
          await fs.writeFile(
            path.join(dir, 'verified.json'),
            JSON.stringify(
              {
                build: await rpc('bootstrap').then((b) => b.build),
                wireCalls: calls, wire,
                overview,
                actualRequests: seen.totalRequests,
                knownZero: first.totals.cacheRead,
                missing: absent.totals.total,
                compared: known.inputComparison.commonMessages,
                visibleStepTotal: known.totals.total,
                navigationVisible,
                purposeFiltered: true,
                browseDidNotCallModel: true,
              },
              null,
              2,
            ),
          )
        } catch (e) {
          await fs.writeFile(
            path.join(dir, 'error.txt'),
            String(e.stack) + '\n' + (await ui('document.body.innerText.slice(-2200)').catch(() => '')),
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
  await fs.writeFile(path.join(dir, 'error.txt'), String(e.stack))
  app.quit()
})
