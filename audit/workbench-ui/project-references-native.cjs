const { app } = require('electron'),
  fs = require('node:fs/promises'),
  path = require('node:path')
const dir = process.env.IH_NEO_QA_FOLDER,
  repo = process.env.IH_NEO_QA_SOURCE,
  mode = process.env.IH_NEO_QA_MODE,
  id = 'public-ui'
async function seen(f, label) {
  const end = Date.now() + 45000
  do {
    const r = await f()
    if (r) return r
    await new Promise((r) => setTimeout(r, 100))
  } while (Date.now() < end)
  throw Error(label)
}
;(async () => {
  let graphJob
  const { pathToFileURL } = require('node:url')
  const { startLocalModels } = await import(pathToFileURL(path.join(repo, 'audit/local-model-server.mjs')))
  const peer = await startLocalModels({
    handleTool({ result }) {
      if (!graphJob) throw Error('Unrequested model call')
      if (!result) return { tool: 'tool_search', id: 'tools', args: { names: ['read_references'] } }
      if (result.id === 'tools')
        return { tool: 'read_references', id: 'actual_range', args: { id: graphJob } }
      return { text: '已讀到原始符號引用和該次查詢的範圍。' }
    },
  })
  const cfg = process.env.IH_CONFIG_DIR
  await fs.mkdir(cfg, { recursive: true })
  await fs.writeFile(
    path.join(cfg, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          'graph-local': {
            protocol: 'openai-completions',
            displayName: '本機引用驗收',
            baseURL: peer.baseUrl,
            apiKeyEnv: 'QA_GRAPH',
            models: [{ id: 'scope', contextWindow: 32768 }],
          },
        },
        defaultProvider: 'graph-local',
        defaultModel: 'scope',
      },
    }),
  )
  await fs.writeFile(path.join(cfg, 'credentials.json'), JSON.stringify({ refs: { QA_GRAPH: 'synthetic' } }))
  app.once('browser-window-created', (_, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', () =>
      setImmediate(async () => {
        const ui = (s) => win.webContents.executeJavaScript(s),
          rpc = (k, p = {}) =>
            ui(
              'window.neo.request(' + JSON.stringify(k) + ',' + JSON.stringify({ sessionId: id, ...p }) + ')',
            )
        const tap = async (sel, label) => {
          const exp =
            '[...document.querySelectorAll(' +
            JSON.stringify(sel) +
            ')].find(b=>!b.disabled' +
            (label ? '&& b.textContent.trim()===' + JSON.stringify(label) : '') +
            ')'
          await seen(() => ui('!!(' + exp + ')'), 'Missing ' + (label ?? sel))
          await ui('(' + exp + ').click()')
        }
        const fill = async (sel, text) => {
          await seen(() => ui('!!document.querySelector(' + JSON.stringify(sel) + ')'), 'Input unavailable')
          await ui(
            '(()=>{const e=document.querySelector(' +
              JSON.stringify(sel) +
              ');e.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(e,' +
              JSON.stringify(text) +
              ');e.dispatchEvent(new Event("input",{bubbles:true}));return true})()',
          )
        }
        const shot = async (name) => {
          await ui('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))')
          await fs.writeFile(path.join(dir, name + '.png'), (await win.webContents.capturePage()).toPNG())
        }
        const count = (n) =>
          seen(
            () =>
              ui(
                "document.querySelector('.neo-ref-results h3 small')?.textContent===" +
                  JSON.stringify(String(n)),
              ),
            'Reference count ' + n,
          )
        let phase = 'launch'
        try {
          const f = JSON.parse(await fs.readFile(process.env.IH_NEO_QA_SCOPE_CONFIG, 'utf8'))
          await seen(() => ui("!!document.querySelector('.composer-input:not(:disabled)')"), phase)
          const b = await rpc('bootstrap')
          if (b.initialSession !== id || b.profile !== 'graph-local' || b.model !== 'scope')
            throw Error('Unexpected QA route or session')
          const page = await rpc('previewFile', { path: f.file })
          if (page.source !== 'proposal' || page.revision !== f.revision) throw Error('Wrong proposal')
          phase = 'open public source'
          await tap('button[aria-label="工作台工具"]')
          await tap('[role="menuitem"]', '開啟檔案')
          await fill('input[aria-label="篩選檔案"]', f.file)
          await tap('[role="treeitem"][data-path="' + f.file + '"]')
          await seen(
            () =>
              ui(
                "document.querySelector('.neo-file-preview code')?.textContent.includes('class HarnessError')",
              ),
            'Code not visible',
          )
          await ui(
            `(()=>{const e=document.querySelector('.neo-file-preview code'),t=e.firstChild,i=t.textContent.indexOf('class HarnessError')+6,r=document.createRange(),s=window.getSelection();r.setStart(t,i);r.setEnd(t,i+12);s.removeAllRanges();s.addRange(r);e.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));return true})()`,
          )
          phase = 'narrow scope'
          await tap('.neo-file-ref-actions summary', '查詢選項')
          await fill('.neo-file-ref-actions input[list]', f.leaf)
          await tap('.neo-file-ref-actions input[type="checkbox"]')
          await tap('.neo-file-ref-actions button', '查找引用')
          await count(1)
          await tap('.neo-ref-scope > summary')
          await seen(
            () =>
              ui(
                "document.querySelector('.neo-ref-scope ul')?.textContent.includes('packages/util/error/tsconfig.json')",
              ),
            'Original config absent',
          )
          await tap('.neo-ref-scope button', '更換查詢範圍')
          await fill('.neo-ref-scope input[list]', f.solution)
          await tap('.neo-ref-scope button', '以選定範圍重查')
          await count(3)
          phase = 'broader scope'
          await tap('.neo-ref-scope > summary')
          await seen(
            () => ui("document.querySelectorAll('.neo-ref-scope ul li').length===2"),
            'Two original configs not shown',
          )
          const rows = await ui(
              "[...document.querySelectorAll('.neo-ref-results > ul > li > button')].map(x=>x.textContent)",
            ),
            tabs = await ui(
              "[...document.querySelectorAll('.neo-side-tabs [role=tab]')].map(x=>x.textContent.trim())",
            )
          if (
            !rows.includes(f.consumer + ':220:36') ||
            !tabs.some((t) => t.includes('atomic-write')) ||
            !tabs.some((t) => t.includes('error'))
          )
            throw Error('Expanded ranges or scope labels inaccurate')
          await shot('project-scope')
          phase = 'original config'
          graphJob = await ui("JSON.parse(document.querySelector('pre.neo-job-result').textContent).id")
          await tap('.neo-ref-scope ul button', f.solution)
          await seen(
            () => ui("document.querySelector('.neo-file-preview code')?.textContent.includes('../error')"),
            'Did not open the config that links both projects',
          )
          const cfg = await ui("document.querySelector('.neo-file-preview .neo-source-detail span')?.title")
          if (cfg !== f.revision) throw Error('Config commit changed')
          await tap('.neo-side-tabs [role=tab]', '引用 · atomic-write')
          await count(3)
          await tap('.neo-side-content button', '查看原查詢')
          await count(1)
          await tap('.neo-side-tabs [role=tab]', '引用 · atomic-write')
          await count(3)
          phase = 'original source'
          await tap('.neo-ref-results > ul button', f.consumer + ':220:36')
          await seen(
            () => ui("document.querySelector('.neo-file-preview mark')?.textContent==='HarnessError'"),
            'Lost original highlighted span',
          )
          const rev = await ui("document.querySelector('.neo-file-preview .neo-source-detail span')?.title")
          if (rev !== f.revision) throw Error('Wrong source commit')
          await shot('original-source')
          if (peer.calls.length) throw Error('Browsing used the model')
          phase = 'conversation source'
          await ui(
            `(()=>{const e=document.querySelector('.composer-input');e.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,'請讀取剛才那份符號引用收據。');e.dispatchEvent(new Event('input',{bubbles:true}));return true})()`,
          )
          await tap('button[aria-label="送出訊息"]')
          await tap('button.neo-timeline-source', '查看本回合來源')
          await seen(
            () =>
              ui(
                "document.querySelector('.neo-recorded-file .neo-source-detail span[title='+JSON.stringify(" +
                  JSON.stringify(f.solution) +
                  ")+']')?.textContent.includes('2 個專案')",
              ),
            'Citation did not retain its selected config',
          )
          const steps = peer.calls.length
          const picked = await ui(
            "(()=>{const row=[...document.querySelectorAll('[data-recorded-item]')].find(n=>n.textContent.includes(" +
              JSON.stringify(f.consumer + ':220:36') +
              '));if(!row)return false;row.click();return true})()',
          )
          if (!picked) throw Error('Missing recorded downstream range')
          await seen(
            () =>
              ui(
                "document.querySelector('.neo-recorded-file code mark')?.textContent==='HarnessError'&&document.querySelector('.neo-recorded-file header strong')?.textContent.includes('220:36')",
              ),
            'Original model citation did not open',
          )
          if (peer.calls.length !== steps || steps !== 3) throw Error('Unexpected additional model request')
          await shot('recorded-citation')
          await fs.writeFile(
            path.join(dir, 'verified.json'),
            JSON.stringify(
              {
                mode,
                build: b.build,
                publicRevision: rev,
                configurationVersion: cfg,
                leaf: 1,
                dependent: rows,
                disambiguatedTabs: true,
                originalReceiptReopened: true,
                originalHighlight: 'HarnessError',
                browsingModelCalls: 0,
                scriptedModelSteps: steps,
                citationScope: f.solution,
                citationHit: 'HarnessError',
              },
              null,
              2,
            ),
          )
        } catch (e) {
          await fs.writeFile(path.join(dir, 'error.txt'), phase + ' ' + String(e.stack))
          await shot('error')
        } finally {
          await peer.close()
          app.quit()
        }
      }),
    )
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(repo, 'apps/desktop/src/main.cjs'))
})().catch(async (e) => {
  await fs.writeFile(path.join(dir, 'startup-error.txt'), String(e.stack))
  app.quit()
})
