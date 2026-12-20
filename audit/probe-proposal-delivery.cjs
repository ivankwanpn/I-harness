const { app, dialog } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const result = process.env.IH_NEO_DELIVERY_PROBE,
  workspace = process.argv[process.argv.indexOf('--workspace') + 1]
const original = path.join(workspace, 'math.mjs'),
  exported = path.join(path.dirname(result), 'saved-original.mjs')
dialog.showSaveDialog = async () => ({ canceled: false, filePath: exported })
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
async function run(win) {
  const evalUi = (script) => win.webContents.executeJavaScript(script)
  async function until(task, label) {
    await fs.appendFile(result + '.steps', label + '\n')
    const deadline = Date.now() + 17000
    while (Date.now() < deadline) {
      const value = await task()
      if (value) return value
      await delay(35)
    }
    throw Error('Waiting for ' + label)
  }
  async function click(selector, text) {
    const js =
      '[...document.querySelectorAll(' +
      JSON.stringify(selector) +
      ')].find(e=>e.offsetWidth&&!e.disabled&&' +
      (text ? 'e.textContent.trim().startsWith(' + JSON.stringify(text) + ')' : 'true') +
      ')'
    await until(() => evalUi('Boolean(' + js + ')'), text ?? selector)
    await evalUi(js + '.click()')
  }
  const opened = await fs.readFile(original, 'utf8')
  const index = await fs.readFile(path.join(workspace, '.git', 'index'))
  await click('[aria-label="展開右側欄"]')
  await click('.neo-launch-row', '檢閱')
  await click('.neo-delivery-actions button', '套用到工作區')
  await click('.neo-delivery-summary button', '全選')
  await click('.neo-delivery-path', 'math.mjs')
  await until(
    () => evalUi("document.querySelector('.neo-delivery-primary:enabled')?.textContent.includes('2 個檔案')"),
    'actual two-file preview',
  )
  await until(
    () => evalUi("document.querySelector('.neo-delivery-diff')?.textContent.includes('a + b')"),
    'actual merged working diff',
  )
  assert.equal(await fs.readFile(original, 'utf8'), opened)
  const before = opened + '// edit after preview\n'
  await fs.writeFile(original, before)
  await click('.neo-delivery-primary')
  await until(
    () =>
      evalUi(
        "document.querySelector('.neo-delivery-dialog [role=alert]')?.textContent.includes('DELIVERY_TARGET_CHANGED')",
      ),
    'stale preview refused',
  )
  assert.equal(await fs.readFile(original, 'utf8'), before)
  await assert.rejects(fs.access(path.join(workspace, 'checks', 'sum.test.mjs')), { code: 'ENOENT' })
  await click('.neo-delivery-dialog footer button', '重新預覽')
  await until(
    () => evalUi("document.querySelector('.neo-delivery-primary:enabled')?.textContent.includes('2 個檔案')"),
    'fresh merge with late user edit',
  )
  if (process.env.IH_NEO_DELIVERY_CAPTURE) {
    await evalUi('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
    await fs.writeFile(
      path.join(process.env.IH_NEO_DELIVERY_CAPTURE, 'reviewed-apply.png'),
      (await win.webContents.capturePage()).toPNG(),
    )
  }
  await click('.neo-delivery-primary')
  await until(
    () =>
      evalUi(
        "document.querySelector('.neo-delivery-receipt .neo-delivery-summary strong')?.textContent==='已套用並核對'",
      ),
    'confirmed native workspace receipt',
  )
  assert.equal(await fs.readFile(original, 'utf8'), before.replace('a - b', 'a + b'))
  assert.deepEqual(await fs.readFile(path.join(workspace, '.git', 'index')), index)
  const id = await evalUi(
    "[...document.querySelectorAll('.neo-delivery-receipt dt')].find(x=>x.textContent==='套用識別碼').nextElementSibling.textContent",
  )
  assert.match(id, /^[a-f0-9]{64}$/)
  await click('.neo-delivery-receipt li button', '另存原檔')
  await until(
    async () => (await fs.readFile(exported, 'utf8').catch(() => null)) === before,
    'exported original bytes',
  )
  await fs.writeFile(exported, 'independent destination')
  await click('.neo-delivery-receipt li button', '另存原檔')
  await until(
    () =>
      evalUi(
        "document.querySelector('.neo-delivery-receipt [role=alert]')?.textContent.includes('RECOVERY_DESTINATION_EXISTS')",
      ),
    'existing export destination preserved',
  )
  assert.equal(await fs.readFile(exported, 'utf8'), 'independent destination')
  await click('[aria-label="關閉套用提案"]')
  await click('.neo-delivery-actions button', '套用收據')
  await click('.neo-delivery-receipt button', '核對目前工作檔')
  await until(
    () => evalUi("document.querySelector('.neo-delivery-receipt')?.textContent.includes('目前工作檔')"),
    'reopened original receipt',
  )
  return { id, staleRejected: true, backupMatched: true, existingExportPreserved: true, indexPreserved: true }
}
app.once('browser-window-created', (_event, win) => {
  win.setSkipTaskbar(true)
  win.show = () => win.showInactive()
  win.webContents.setBackgroundThrottling(false)
  win.webContents.once('did-finish-load', () =>
    run(win)
      .then((r) => fs.writeFile(result, JSON.stringify(r)))
      .catch((e) => fs.writeFile(result + '.error', String(e.stack)))
      .finally(() => app.quit()),
  )
})
require(process.env.IH_NEO_DELIVERY_MAIN)
