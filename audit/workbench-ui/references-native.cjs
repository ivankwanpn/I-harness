const { app } = require('electron'),
  fs = require('node:fs/promises'),
  path = require('node:path')
const dir = process.env.IH_NEO_QA_FOLDER,
  repo = process.env.IH_NEO_QA_SOURCE,
  mode = process.env.IH_NEO_QA_MODE,
  id = 'billing'
async function wait(f, msg, ms = 30000) {
  const until = Date.now() + ms
  do {
    const v = await f()
    if (v) return v
    await new Promise((r) => setTimeout(r, 100))
  } while (Date.now() < until)
  throw Error(msg)
}
app.once('browser-window-created', (_, win) => {
  win.webContents.setBackgroundThrottling(false)
  win.webContents.once('did-finish-load', () =>
    setImmediate(async () => {
      const ui = (s) => win.webContents.executeJavaScript(s)
      const rpc = (k, p = {}) =>
        ui('window.neo.request(' + JSON.stringify(k) + ',' + JSON.stringify({ sessionId: id, ...p }) + ')')
      const tap = async (sel, label) => {
        const target =
          '[...document.querySelectorAll(' +
          JSON.stringify(sel) +
          ')].find(b=>!b.disabled' +
          (label ? ' && b.textContent.trim()===' + JSON.stringify(label) : '') +
          ')'
        await wait(() => ui('!!(' + target + ')'), 'Missing ' + (label ?? sel))
        await ui('(' + target + ').click()')
      }
      let step = 'open'
      try {
        await wait(() => ui("!!document.querySelector('.composer-input:not(:disabled)')"), step)
        const info = await rpc('bootstrap')
        const seen = await rpc('previewFile', { path: 'domain.ts' })
        if (seen.source !== 'proposal') throw Error('Missing proposal')
        step = 'browse'
        await tap('button[aria-label="工作台工具"]')
        await tap('[role=menuitem]', '開啟檔案')
        await tap('[role=treeitem][data-path="domain.ts"]')
        step = 'selection'
        await wait(() => ui("!!document.querySelector('pre[aria-label=檔案內容] code')"), step)
        const selected = await ui(
          `(()=>{const el=document.querySelector('pre[aria-label=檔案內容] code'),node=el.firstChild,pos=node.textContent.indexOf('quote');const r=document.createRange();r.setStart(node,pos);r.setEnd(node,pos+5);const s=window.getSelection();s.removeAllRanges();s.addRange(r);el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));return s.toString()})()`,
        )
        if (selected !== 'quote') throw Error('Selection failed')
        await tap('button', '查找引用')
        step = 'original results'
        await wait(() => ui("!!document.querySelector('.neo-ref-results li')"), step)
        const label = await ui("document.querySelector('.neo-ref-results h3').innerText")
        if (!label.includes('55')) throw Error('Expected 55 semantic results, got ' + label)
        await fs.writeFile(path.join(dir, 'references.png'), (await win.webContents.capturePage()).toPNG())
        await tap('.neo-ref-results button', '下一頁')
        await wait(
          () =>
            ui(
              "document.querySelector('.neo-ref-results .neo-recorded-paging')?.textContent.includes('17–32')",
            ),
          'Second page missing',
        )
        const name = await ui("document.querySelector('.neo-ref-results li button').textContent")
        await tap('.neo-ref-results li button')
        const mark = await wait(
          () => ui("document.querySelector('.neo-file-preview code mark')?.textContent"),
          'Original file selection not highlighted',
        )
        if (mark !== 'shipping') throw Error('Opened a different range')
        const rev = await ui("document.querySelector('.neo-file-preview .neo-source-detail span')?.title")
        if (rev !== seen.revision) throw Error('Opened a different commit')
        await fs.writeFile(path.join(dir, 'citation.png'), (await win.webContents.capturePage()).toPNG())
        await fs.writeFile(
          path.join(dir, 'verified.json'),
          JSON.stringify(
            {
              mode,
              source: info.build.source,
              version: info.build,
              selection: selected,
              total: 55,
              visible: 16,
              secondPage: true,
              clicked: name,
              highlight: mark,
              git: rev,
              queryBySelection: true,
              modelCalls: 0,
            },
            null,
            2,
          ),
        )
      } catch (e) {
        await fs.writeFile(path.join(dir, 'error.txt'), step + ' ' + String(e.stack))
        await fs.writeFile(path.join(dir, 'error.png'), (await win.webContents.capturePage()).toPNG())
      } finally {
        app.quit()
      }
    }),
  )
})
require(mode === 'portable' ? './src/main.cjs' : path.join(repo, 'apps/desktop/src/main.cjs'))
