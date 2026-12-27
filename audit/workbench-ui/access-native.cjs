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
// Reading a project file via read_file no longer needs a decision. A managed
// command that reads the same fixture still exercises the live approval gate.
const readCommand = process.platform === 'win32' ? 'Get-Content -LiteralPath ./README.md' : 'cat ./README.md'
const readLedger = (id) => ({ id, tool: 'run_command', args: { command: readCommand } })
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
      if (!result) {
        assert(offered.includes('run_command'))
        return readLedger('read-initial')
      }
      if (result.id === 'read-initial') {
        if (!local || !JSON.parse(result.content).stdout.includes('Monthly ledger'))
          throw Error('Missing read or local command')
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
        return readLedger('read-final')
      }
      assert.equal(result.id, 'read-final')
      assert.match(JSON.parse(result.content).stdout, /Monthly ledger/)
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
        description:document.querySelector('#description').textContent,
        consent:document.querySelector('#control-consent').textContent,
        warning:document.querySelector('#warning-text').textContent,
        overflow:document.body.scrollWidth>innerWidth || document.body.scrollHeight>innerHeight
      })`)
      assert.equal(description.plain, true)
      assert.equal(description.focus, 'cancel')
      assert.equal(description.more, true)
      assert.equal(description.overflow, false)
      assert.equal(path.basename(description.folder), 'books')
      assert.equal(await read('document.documentElement.lang'), language)
      assert.match(description.description, /不再逐次詢問|不再逐次询问|no longer require approval for each action/)
      assert.match(description.consent, /滑鼠和鍵盤仍須另行授權|鼠标和键盘仍须另行授权|mouse and keyboard require separate consent/)
      assert.match(description.warning, /刪除或外傳資料|删除或外传数据|deleting or sharing data/)
      assert.match(description.warning, /重開後.*撤回|重新打开后.*撤回|after reopening.*revoke/)
      assert.deepEqual(
        description.items,
        {
          'zh-Hant': ['檔案和資料夾', '終端機指令', '電腦控制'],
          'zh-Hans': ['文件和文件夹', '终端命令', '电脑控制'],
          en: ['Files and folders', 'Terminal commands', 'Computer control'],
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
                  return el && !el.disabled && el.textContent.trim() === name &&
                    el.hasAttribute('data-full-access') === (name === '完整存取權')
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
          const options = await wait(() => ui(() => {
            const menu = document.querySelector('.composer-approval-menu')
            if (!menu) return
            const rect = menu.getBoundingClientRect()
            return {
              labels: [...menu.querySelectorAll('[role=menuitemradio]')].map(el => el.ariaLabel),
              fits: rect.top >= 0 && rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight &&
                menu.scrollWidth <= menu.clientWidth + 1,
            }
          }), 'approval options')
          assert.deepEqual(options.labels, ['要求核准', '代我核准', '完整存取權'])
          assert(options.fits)
          await click('.composer-approval-menu [role=menuitemradio][aria-label="' + name + '"]')
        }
        try {
          if (phase !== 'verified') {
            const receiptFolder = path.join(folder, 'profile', 'conversation-consent')
            const saved = await fs.readdir(receiptFolder)
            if (phase === 'reopened') {
              assert.equal(saved.length, 1)
              await visible('完整存取權 · 待驗證')
              await click(trigger)
              await wait(() => ui(() => document.querySelector('.composer-approval-note')?.textContent === '完整存取權 · 待驗證'), 'pending verification')
              assert.equal(await ui(() => document.querySelectorAll('.composer-approval-menu [aria-checked=true]').length), 0)
              await click(trigger)
              await ui(() => {
                const field = document.querySelector('.composer-input')
                Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, '重開後核對。')
                field.dispatchEvent(new Event('input', { bubbles: true }))
              })
              await click('.session-composer [aria-label="送出訊息"]')
              await wait(() => ui(() => document.body.innerText.includes('已用原會話核對。')), 'reused native consent')
              await wait(() => ui(() => !!document.querySelector('[data-action="composer-primary"][type="submit"]')), 'restored turn ended')
              await visible('完整存取權')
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
          await visible('要求核准')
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
            wait(() => ui((command) =>
              document.querySelector('.neo-command-approval .neo-permission-command')?.textContent === command &&
              !!document.querySelector('.neo-approval-request .neo-permission-allow:enabled') &&
              !document.querySelector('.neo-approval-request .neo-repeat-trigger'), readCommand), 'managed command approval')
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
              assert.match(await read("document.getElementById('more').innerText"), /run_command.*run_local_command.*cua_control/)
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
          // The original run_command is an execution even though the fixture
          // only reads a file. A policy change re-evaluates an outstanding
          // request, so it must still wait for its own explicit decision.
          await card()
          await wait(() => ui(() => document.querySelector('.neo-approval-request [role=status]')
            ?.textContent === '核准模式已變更，請重新核對這筆操作。'), 'pending execution re-evaluated')
          assert.equal(calls.length, 1)
          await click('.neo-approval-request .neo-permission-allow')
          await wait(() => calls.length === 3, 'the approved local command')
          assert.deepEqual(calls.map(c => c.after), [undefined, 'read-initial', 'host'])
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
            ['full-access', 'ask-changes'],
          )
          assert.equal(facts.filter((f) => f.type === 'turn/start').length, 1)
          assert.equal(facts.filter((f) => f.type === 'tool/result').length, 3)
          assert.equal(view.fullAccessActive, false)
          assert.deepEqual(labels, [
            '啟用完整存取權？',
            'Enable full access?',
            '启用完整访问权限？',
            '啟用完整存取權？',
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
              pendingCommandRechecked: true,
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
