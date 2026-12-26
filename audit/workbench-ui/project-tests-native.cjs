const { app } = require('electron'),
  fs = require('node:fs/promises'),
  path = require('node:path'),
  { pathToFileURL } = require('node:url')
const folder = process.env.IH_NEO_QA_FOLDER,
  repo = process.env.IH_NEO_QA_SOURCE,
  mode = process.env.IH_NEO_QA_MODE,
  id = 'vitest-ui'
const until = async (f, name, ms = 90000) => {
  const end = Date.now() + ms
  do {
    const value = await f()
    if (value) return value
    await new Promise((r) => setTimeout(r, 120))
  } while (Date.now() < end)
  throw Error(name)
}
;(async () => {
  const { startLocalModels } = await import(pathToFileURL(path.join(repo, 'audit/local-model-server.mjs')))
  let edited = false
  const peer = await startLocalModels({
    handleTool({ result }) {
      if (!result) return { tool: 'tool_search', id: 'tools', args: { names: ['read_file', 'edit_file'] } }
      if (result.id === 'tools')
        return { tool: 'read_file', id: 'original-fee', args: { path: 'src/fees.ts' } }
      if (result.id === 'original-fee') {
        const v = JSON.parse(result.content)
        return {
          tool: 'edit_file',
          id: 'changed-fee',
          args: {
            path: v.path,
            version: v.version,
            revision: v.revision,
            oldText: 'return n + 2',
            newText: 'return n + 3',
          },
        }
      }
      if (result.id === 'changed-fee') {
        const r = JSON.parse(result.content)
        if (!r.revision) throw Error('Edit not committed')
        edited = true
        return { text: '費用已在 Git 提案改成加三，原測試保留。' }
      }
      throw Error('Unexpected local QA model step')
    },
  })
  const cfg = process.env.IH_CONFIG_DIR
  await fs.mkdir(cfg, { recursive: true })
  await fs.writeFile(
    path.join(cfg, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          'test-local': {
            protocol: 'openai-completions',
            displayName: '本機專案測試驗收',
            baseURL: peer.baseUrl,
            apiKeyEnv: 'SYNTHETIC_TESTS',
            models: [{ id: 'suite', contextWindow: 32768 }],
          },
        },
        defaultProvider: 'test-local',
        defaultModel: 'suite',
      },
    }),
  )
  await fs.writeFile(
    path.join(cfg, 'credentials.json'),
    JSON.stringify({ refs: { SYNTHETIC_TESTS: 'synthetic' } }),
  )
  app.once('browser-window-created', (_, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', () =>
      setImmediate(async () => {
        const ui = (s) => win.webContents.executeJavaScript(s),
          rpc = (k, p = {}) =>
            ui(
              'window.neo.request(' + JSON.stringify(k) + ',' + JSON.stringify({ sessionId: id, ...p }) + ')',
            )
        async function tap(sel, label) {
          const e =
            '[...document.querySelectorAll(' +
            JSON.stringify(sel) +
            ')].find(b=>!b.disabled' +
            (label ? '&&b.textContent.trim()===' + JSON.stringify(label) : '') +
            ')'
          await until(() => ui('!!(' + e + ')'), 'Missing ' + (label ?? sel))
          await ui('(' + e + ').click()')
        }
        const shot = async (n) => {
          await ui('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))')
          await fs.writeFile(path.join(folder, n + '.png'), (await win.webContents.capturePage()).toPNG())
        }
        async function tests() {
          await tap('button[aria-label="工作台工具"]')
          await tap('[role=menuitem]', '背景工作')
          await until(() => ui("!!document.querySelector('details.neo-project-tests')"), 'No tests')
          if (!(await ui("document.querySelector('.neo-project-tests').open")))
            await tap('.neo-project-tests > summary')
          await until(
            () => ui("!!document.querySelector('select[aria-label=測試指令] option[value=test]')"),
            'Scripts unavailable',
          )
          await ui(
            "(()=>{const e=document.querySelector('select[aria-label=測試指令]');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(e,'test');e.dispatchEvent(new Event('change',{bubbles:true}));return true})()",
          )
        }
        async function completed(status) {
          return until(
            () =>
              ui(
                "(()=>{const e=document.querySelector('pre.neo-job-result');if(!e)return false;const j=JSON.parse(e.textContent);return j.kind==='verify_project_tests'&&j.status===" +
                  JSON.stringify(status) +
                  '?j:false})()',
              ),
            'No ' + status + ' report',
          )
        }
        let step = 'open'
        try {
          await until(() => ui("!!document.querySelector('.composer-input:not(:disabled)')"), step)
          const b = await rpc('bootstrap')
          if (b.profile !== 'test-local' || b.model !== 'suite' || b.initialSession !== id)
            throw Error('Unexpected local model route')
          const original = await rpc('previewFile', { path: 'src/fees.ts' })
          step = 'import dependencies'
          await tests()
          await tap('.neo-project-tests button', '匯入工作區依賴')
          await until(
            () => ui("!!document.querySelector('select[aria-label=測試依賴]')?.value"),
            'Dependency import not shown',
          )
          const dep = await ui("document.querySelector('select[aria-label=測試依賴]').value")
          await shot('prepared-tests')
          step = 'original suite'
          await tap('.neo-project-tests button', '執行測試')
          const green = await completed('passed')
          if (
            green.result.summary.counts.passed !== 2 ||
            green.result.summary.counts.tests !== 4 ||
            green.revision !== original.revision ||
            !green.result.treeDrained ||
            peer.calls.length
          )
            throw Error('Initial results incorrect')
          step = 'edit in proposal'
          await ui(
            `(()=>{const e=document.querySelector('.composer-input');e.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,'將提案中的運費加二改成加三，保留原測試。');e.dispatchEvent(new Event('input',{bubbles:true}));return true})()`,
          )
          await tap('button[aria-label="送出訊息"]')
          await until(async () => {
            const control = await ui(
              "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='允許一次'&&!b.disabled)?.outerHTML??null",
            )
            if (control) await tap('button', '允許一次')
            return edited && (await ui("document.body.innerText.includes('費用已在 Git 提案改成加三')"))
          }, 'Synthetic edit incomplete')
          const revised = await rpc('previewFile', { path: 'src/fees.ts' })
          if (revised.revision === original.revision || !revised.content.includes('return n + 3'))
            throw Error('No new proposal version')
          step = 'unchanged original tests'
          await tests()
          await tap('.neo-project-tests button', '讀取測試指令')
          await until(
            () =>
              ui(
                "document.querySelector('.neo-project-tests .neo-source-detail')?.textContent.includes(" +
                  JSON.stringify(revised.revision.slice(0, 10)) +
                  ")&&document.querySelector('select[aria-label=測試依賴]')?.value===" +
                  JSON.stringify(dep),
              ),
            'Changed commit did not reuse exact dependency image',
          )
          await tap('.neo-project-tests button', '執行測試')
          const red = await completed('failed')
          if (
            red.revision !== revised.revision ||
            red.result.exitCode !== 1 ||
            red.result.reportStatus !== 'valid' ||
            red.result.summary.counts.failed !== 1 ||
            red.result.dependencySha256 !== dep
          )
            throw Error('Failed test receipt mismatch')
          await shot('test-failure')
          step = 'open original failure'
          await tap('.neo-project-test-receipt button', 'test/fees.test.ts')
          await until(
            () => ui("document.querySelector('.neo-file-preview code')?.textContent.includes('toBe(7)')"),
            'Failed test source not shown',
          )
          const pinned = await ui(
            "document.querySelector('.neo-file-preview .neo-source-detail span')?.title",
          )
          if (pinned !== red.revision) throw Error('Failure opened a different revision')
          await shot('original-test')
          await fs.writeFile(
            path.join(folder, 'verified.json'),
            JSON.stringify(
              {
                mode,
                build: b.build,
                packageDir: green.packageDir,
                script: green.script,
                green: green.result.summary.counts,
                red: red.result.summary.counts,
                greenCommit: green.revision,
                redCommit: red.revision,
                sharedImage: dep,
                pinnedFailure: { file: red.result.failures[0].file, version: red.result.failures[0].version },
                reportedFramework: red.result.vitestVersion,
                sourceOnClick: pinned,
                modelSteps: peer.calls.length,
                gitEditOnlyInProposal: true,
              },
              null,
              2,
            ),
          )
        } catch (e) {
          await fs.writeFile(path.join(folder, 'error.txt'), step + ' ' + String(e.stack))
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
  await fs.writeFile(path.join(folder, 'startup-error.txt'), String(e.stack))
  app.quit()
})
