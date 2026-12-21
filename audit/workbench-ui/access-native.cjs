// Use an isolated profile and a synthetic localhost conversation. Native mouse
// and keyboard events go to the same confirmation view used by the product.
const { app, webContents } = require('electron')
const fs = require('node:fs/promises')
const path = require('node:path')
const assert = require('node:assert/strict')
const { pathToFileURL } = require('node:url')
const { setTimeout: delay } = require('node:timers/promises')
const folder = process.env.IH_NEO_QA_FOLDER
const source = process.env.IH_NEO_QA_SOURCE
const mode = process.env.IH_NEO_QA_MODE
const config = process.env.IH_CONFIG_DIR
assert.equal(config, path.join(folder, 'settings'))
assert.equal(process.env.IH_NEO_HOME, path.join(folder, 'state'))
assert.equal(process.env.IH_NEO_DESKTOP_HOME, path.join(folder, 'profile'))
assert.equal(path.resolve(process.cwd()), path.resolve(folder))
const sessionId = 'access-ui'
const phase = process.env.IH_NEO_QA_PHASE || 'verified'
const release = Promise.withResolvers()
const labels = []
const calls = []
const failures = []
async function wait(fn, label) {
  const end = Date.now() + 20000
  do {
    if (failures.length) throw failures[0]
    const result = await fn()
    if (result) return result
    await delay(50)
  } while (Date.now() < end)
  throw Error('Timed out waiting for ' + label)
}
async function capture(contents) {
  // A hidden native layer can be mounted one frame before its first surface.
  for (let i = 0; ; i++) {
    try {
      const picture = await contents.capturePage()
      if (!picture.isEmpty()) return picture.toPNG()
      throw Error('UnknownVizError')
    } catch (error) {
      if (i >= 6 || !String(error).includes('UnknownVizError')) throw error
      contents.invalidate()
      await delay(110)
    }
  }
}
async function start() {
  const { startLocalModels } = await import(pathToFileURL(path.join(source, 'audit/local-model-server.mjs')))
  const model = await startLocalModels({
    async handleTool({ offered, result }) {
      const local = offered.includes('run_local_command')
      calls.push({ local, after: result?.id })
      if (phase !== 'verified') return { text: '已用原會話核對。' }
      if (!result) return { id: 'read-initial', tool: 'read_file', args: { path: 'README.md' } }
      if (result.id === 'read-initial') {
        if (!local || !result.content.includes('Monthly ledger')) throw Error('Missing read or local command')
        return {
          id: 'host',
          tool: 'run_local_command',
          args: {
            command: process.platform === 'win32' ? 'Write-Output "April ledger"' : 'echo "April ledger"',
          },
        }
      }
      if (result.id === 'host') {
        if (!JSON.parse(result.content).stdout.includes('April ledger'))
          throw Error('Unexpected command receipt')
        await release.promise
        return { id: 'read-final', tool: 'read_file', args: { path: 'README.md' } }
      }
      return { text: '已核對四月帳本。' }
    },
  })
  await fs.mkdir(config, { recursive: true })
  await fs.writeFile(
    path.join(config, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          control: {
            displayName: '本機測試',
            protocol: 'openai-completions',
            baseURL: model.baseUrl,
            apiKeyEnv: 'SAMPLE_ACCESS',
            models: [{ id: 'book', contextWindow: 32000 }],
          },
        },
        defaultProvider: 'control',
        defaultModel: 'book',
      },
    }),
    { flag: phase === 'verified' ? 'wx' : 'w' },
  )
  await fs.writeFile(
    path.join(config, 'credentials.json'),
    JSON.stringify({ refs: { SAMPLE_ACCESS: 'fixture' } }),
    { flag: phase === 'verified' ? 'wx' : 'w' },
  )
  app.once('browser-window-created', (_, win) => {
    // Leave the user's foreground and taskbar alone while keeping the
    // compositor active for the live screenshot.
    win.setSkipTaskbar(true)
    win.setIgnoreMouseEvents(true)
    win.setOpacity(0)
    win.show = () => win.showInactive()
    win.webContents.setBackgroundThrottling(false)
    async function accessPrompt(language) {
      const prompt = await wait(async () => {
        const child = webContents
          .getAllWebContents()
          .find((c) => !c.isDestroyed() && c.getURL().endsWith('/access-dialog.html'))
        if (!child || child.isLoading()) return
        if (await child.executeJavaScript("Boolean(document.querySelector('#folder')?.textContent)"))
          return child
      }, 'mounted confirmation view')
      const read = (expression) => prompt.executeJavaScript(expression)
      const description = await read(`({
        title:document.querySelector('h1 [data-label]').textContent,
        items:[...document.querySelectorAll('li strong')].map(el=>el.textContent),
        plain:!window.neo && !document.querySelector('[type=checkbox]'),
        focus:document.activeElement.id,more:document.querySelector('#more').hidden,
        folder:document.querySelector('#folder').textContent,
        warning:document.querySelector('#warning-text').textContent,
        overflow:document.body.scrollWidth>innerWidth || document.body.scrollHeight>innerHeight
      })`)
      assert.equal(description.plain, true)
      assert.equal(description.focus, 'cancel')
      assert.equal(description.more, true)
      assert.equal(description.overflow, false)
      assert.equal(path.basename(description.folder), 'books')
      assert.equal(await read('document.documentElement.lang'), language)
      assert.match(description.warning, /遺失或洩露資料|数据丢失或泄露|data loss or exposure/)
      assert.match(description.warning, /重開後|重启后|after restart/)
      assert.deepEqual(
        description.items,
        {
          'zh-Hant': ['檔案和資料夾', '終端機指令', '網際網路和外部服務'],
          'zh-Hans': ['文件和文件夹', '终端命令', '互联网和外部服务'],
          en: ['Files and folders', 'Terminal commands', 'Internet and external services'],
        }[language],
      )
      if (language === 'en')
        assert.equal(
          await read(
            "[...document.querySelectorAll('[data-label]')].every(e=>!/[一-龥]/u.test(e.textContent))",
          ),
          true,
        )
      labels.push(description.title)
      const press = async (id) => {
        const { x, y } = await read(
          `(()=>{const b=document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();return{x:Math.floor(b.x+b.width/2),y:Math.floor(b.y+b.height/2)}})()`,
        )
        prompt.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
        prompt.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
      }
      const closed = () => wait(() => prompt.isDestroyed(), 'closed confirmation view')
      return { prompt, read, press, closed }
    }
    win.webContents.once('did-finish-load', () =>
      setImmediate(async () => {
        const ui = (fn, ...args) =>
          win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
        const trigger = '.session-composer .composer-approval-trigger'
        const visible = (label) =>
          wait(
            () =>
              ui(
                (sel, name) => {
                  const el = document.querySelector(sel)
                  return el && !el.disabled && el.textContent.includes(name)
                },
                trigger,
                label,
              ),
            label,
          )
        const click = (sel) =>
          wait(
            () =>
              ui((selector) => {
                const el = document.querySelector(selector)
                if (!el || el.disabled) return false
                el.click()
                return true
              }, sel),
            sel,
          )
        const pick = async (name) => {
          await click(trigger)
          await click('.composer-approval-menu button[aria-label="' + name + '"]')
        }
        try {
          if (phase !== 'verified') {
            const receiptFolder = path.join(folder, 'profile', 'conversation-consent')
            const saved = await fs.readdir(receiptFolder)
            if (phase === 'reopened') {
              assert.equal(saved.length, 1)
              await visible('完整存取權')
              await ui(() => {
                const field = document.querySelector('.composer-input')
                Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, '重開後核對。')
                field.dispatchEvent(new Event('input', { bubbles: true }))
              })
              await click('.session-composer [aria-label="送出訊息"]')
              await wait(() => ui(() => document.body.innerText.includes('已用原會話核對。')), 'reused native consent')
              await wait(() => ui(() => !!document.querySelector('[data-action="composer-primary"][type="submit"]')), 'restored turn ended')
              assert.deepEqual(calls.map(c => c.local), [true])
              assert.equal(webContents.getAllWebContents().some(c => c.getURL().endsWith('/access-dialog.html')), false)
              await pick('要求核准')
              await visible('要求核准')
              assert.deepEqual(await fs.readdir(receiptFolder), [])
            } else {
              await visible('要求核准')
              assert.equal(saved.length, 0)
              await pick('完整存取權')
              const dialog = await accessPrompt('zh-Hant')
              await dialog.press('cancel')
              await dialog.closed()
              await visible('要求核准')
              assert.equal(calls.length, 0)
              assert.deepEqual(await fs.readdir(receiptFolder), [])
            }
            await fs.writeFile(path.join(folder, phase + '.json'), JSON.stringify({ phase, calls, passed: true }))
            return
          }
          // New workspace conversations ask before writes or execution.
          await visible('寫入或執行前詢問')
          const identity = await ui(() => window.neo.request('bootstrap'))
          assert.equal(identity.fullAccessAvailable, true)
          const blocked = await ui(async (sessionId) => {
            try {
              await window.neo.request('approval/native-full', { sessionId, policy: 'full-access' })
              return false
            } catch (e) {
              return e.message.includes('UNKNOWN_DESKTOP_REQUEST')
            }
          }, sessionId)
          assert(blocked)
          await pick('要求核准')
          await visible('要求核准')
          await ui(() => {
            const field = document.querySelector('.session-composer .composer-input')
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(
              field,
              '請核對四月帳本。',
            )
            field.dispatchEvent(new Event('input', { bubbles: true }))
            return true
          })
          await click('.session-composer [aria-label="送出訊息"]')
          const card = () =>
            wait(() => ui(() => !!document.querySelector('.neo-approval-request')), 'approval card')
          await card()
          const initialSize = win.getSize()
          for (const [action, language] of [
            ['cancel', 'zh-Hant'],
            ['escape', 'en'],
            ['cancel', 'zh-Hans'],
            ['confirm', 'zh-Hant'],
          ]) {
            await ui((language) => window.neo.request('window/language', { language }), language)
            if (language === 'zh-Hans') {
              win.setSize(660, 470)
              await wait(() => ui(() => window.innerWidth <= 670), 'smallest supported window')
            }
            if (language === 'en') await click('.navigation-theme')
            await pick('完整存取權')
            const { prompt, read, press, closed } = await accessPrompt(language)
            await read("document.querySelector('#confirm').click()")
            await delay(100)
            assert(!prompt.isDestroyed())
            assert.equal(calls.length, 1)
            if (language === 'zh-Hans') {
              assert(
                await read("document.querySelector('#confirm').getBoundingClientRect().bottom<=innerHeight"),
              )
              await fs.writeFile(
                path.join(folder, 'confirmation-narrow.png'),
                await capture(prompt),
              )
            }
            if (language === 'en') {
              assert.equal(await read('document.documentElement.dataset.theme'), 'light')
              await fs.writeFile(
                path.join(folder, 'confirmation-light-en.png'),
                await capture(prompt),
              )
            }
            if (action === 'cancel' && language === 'zh-Hant') {
              await fs.writeFile(path.join(folder, 'confirmation.png'), await capture(prompt))
              await fs.writeFile(
                path.join(folder, 'confirmation-window.png'),
                await capture(win.webContents),
              )
              await press('learn')
              await wait(() => read("!document.getElementById('more').hidden"), 'expanded risk details')
              await press('cancel')
            } else if (action === 'cancel') await press('cancel')
            else if (action === 'escape') {
              prompt.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
            } else await press('confirm')
            await closed()
            if (language === 'zh-Hans') win.setSize(...initialSize)
            if (language === 'en') await click('.navigation-theme')
            if (action !== 'confirm') {
              await visible('要求核准')
              await card()
              assert.equal(calls.length, 1)
            }
          }
          await visible('完整存取權')
          await wait(() => calls.length === 3, 'the approved local command')
          assert.equal(await ui(() => !!document.querySelector('.neo-approval-request')), false)
          assert.equal(await ui(() => Object.values(localStorage).includes('full-access')), false)
          await ui(
            () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))),
          )
          await delay(220)
          await fs.writeFile(
            path.join(folder, 'full-access.png'),
            (await win.webContents.capturePage()).toPNG(),
          )
          await pick('要求核准')
          await visible('要求核准')
          release.resolve()
          await card()
          const last = await ui(() => document.querySelector('.neo-approval-request').innerText)
          assert(last.includes('README.md'))
          const clickOnce = await ui(() => {
            const found = [...document.querySelectorAll('.neo-approval-request button')].find(
              (el) => el.textContent.trim() === '允許一次',
            )
            found?.click()
            return !!found
          })
          assert(clickOnce)
          await wait(() => ui(() => document.body.innerText.includes('已核對四月帳本。')), 'completed reply')
          const idle = () => wait(() => ui(() =>
            !!document.querySelector('.composer-input:enabled') &&
            !!document.querySelector('[data-action="composer-primary"][type="submit"]')), 'settled turn')
          await idle()
          const view = await ui((sessionId) => window.neo.request('open', { sessionId }), sessionId)
          const facts = view.events.map((row) => row.fact)
          assert.deepEqual(
            calls.map((v) => v.local),
            [false, true, true, false],
          )
          assert.deepEqual(
            facts.filter((f) => f.type === 'turn/approval-policy').map((f) => f.policy),
            ['full-access', 'ask-all'],
          )
          assert.equal(facts.filter((f) => f.type === 'turn/start').length, 1)
          assert.equal(facts.filter((f) => f.type === 'tool/result').length, 3)
          assert.equal(view.fullAccessActive, false)
          assert.deepEqual(labels, [
            '要開啟完整存取權限嗎？',
            'Enable full access?',
            '要开启完全访问权限吗？',
            '要開啟完整存取權限嗎？',
          ])
          // Retain an explicit idle confirmation for a real second process.
          await click('[aria-label="重新讀取對話"]')
          await idle()
          await visible('要求核准')
          await pick('完整存取權')
          const confirm = await accessPrompt('zh-Hant')
          await confirm.press('confirm')
          await confirm.closed()
          await visible('完整存取權')
          await delay(180)
          await fs.writeFile(
            path.join(folder, 'verified.json'),
            JSON.stringify({
              build: identity.build,
              labels,
              calls,
              retired: true,
              privateRouteBlocked: blocked,
              turns: 1,
            }),
          )
        } catch (e) {
          await fs.writeFile(
            path.join(folder, 'error.txt'),
            String(e.stack) +
              '\n' +
              JSON.stringify({ calls, labels }) +
              '\n' +
              (await ui(() => document.body.innerText.slice(-1250)).catch(() => '')),
          )
        } finally {
          release.resolve()
          await model.close()
          app.quit()
        }
      }),
    )
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(source, 'apps/desktop/src/main.cjs'))
}
start().catch(async (e) => {
  await fs.writeFile(path.join(folder, 'error.txt'), String(e.stack))
  app.quit()
})
