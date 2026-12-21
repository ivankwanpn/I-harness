// Two independent composers and a real, scoped read from a linked conversation.
const { app } = require('electron')
const fs = require('node:fs/promises')
const path = require('node:path')
const assert = require('node:assert/strict')
const { pathToFileURL } = require('node:url')
const folder = process.env.IH_NEO_QA_FOLDER
const source = process.env.IH_NEO_QA_SOURCE
const mode = process.env.IH_NEO_QA_MODE
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function wait(fn, name) {
  const until = Date.now() + 16000
  while (Date.now() < until) {
    const value = await fn()
    if (value) return value
    await pause(65)
  }
  throw Error(name)
}

;(async () => {
  const { startLocalModels } = await import(pathToFileURL(path.join(source, 'audit/local-model-server.mjs')))
  const main = Promise.withResolvers(), packets = []
  const model = await startLocalModels({
    async handleTool({ body, result, offered }) {
      const text = JSON.stringify(body.messages)
      packets.push({ model: body.model, effort: body.reasoning_effort, side: text.includes('查核月份'),
        read: offered.includes('read_file'), reference: offered.includes('read_session') })
      if (text.includes('獨立問題')) return { text: '這是另一段對話的回答。' }
      if (text.includes('補充一個結論')) return { text: '已在原側邊對話追加結論。' }
      if (text.includes('查核月份')) {
        if (!result) return { tool: 'read_file', id: 'read', args: { path: 'README.md' } }
        assert.match(result.content, /April/)
        return { text: '側邊已查核四月帳本。' }
      }
      await main.promise
      return { text: '主對話已完成。' }
    },
  })
  const config = process.env.IH_CONFIG_DIR
  await fs.mkdir(config, { recursive: true })
  await fs.writeFile(path.join(config, 'settings.json'), JSON.stringify({
    llm: { providers: { control: { displayName: 'QA', protocol: 'openai-completions',
      baseURL: model.baseUrl, apiKeyEnv: 'QA_TOKEN', models: [{ id: 'book' }, { id: 'editor' }] } },
      defaultProvider: 'control', defaultModel: 'book' },
  }))
  await fs.writeFile(path.join(config, 'credentials.json'), JSON.stringify({ refs: { QA_TOKEN: 'fixture' } }))
  app.once('browser-window-created', (_, win) => {
    const errors = []
    win.webContents.on('console-message', (_, info) => {
      if (info.level === 'error') errors.push(info.message)
    })
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', () => setImmediate(async () => {
      const ui = (fn, ...args) => win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
      const find = sel => wait(() => ui(s => !!document.querySelector(s), sel), sel)
      const click = async sel => {
        await find(sel)
        await ui(s => document.querySelector(s).click(), sel)
      }
      const set = async (sel, text) => {
        await find(sel)
        await ui((s, text) => {
          const t = document.querySelector(s)
          t.focus()
          if (!document.hasFocus() && document.activeElement === t)
            t.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, text)
          t.dispatchEvent(new Event('input', { bubbles: true }))
        }, sel, text)
      }
      const input = '.session-composer .composer-input:enabled'
      const send = '.session-composer [data-action=composer-primary][type=submit]:enabled'
      const right = '.neo-linked-chat '
      const answered = text => wait(() => ui((s, t) => document.querySelector(s)?.innerText.includes(t), right, text), text)
      const save = async name => {
        await pause(210)
        await fs.writeFile(path.join(folder, name + '.png'), (await win.webContents.capturePage()).toPNG())
      }
      try {
        await ui(() => {
          window.sideErrors = []
          window.addEventListener('error', e => window.sideErrors.push(e.error?.stack || e.message))
        })
        if (process.env.IH_NEO_QA_PHASE === 'reopened') {
          await answered('這是另一段對話的回答。')
          await click('.neo-progress-toggle')
          await wait(() => ui(() => document.querySelectorAll('.neo-progress-asides .neo-job-rows button').length === 2),
            'Both side conversations are listed')
          await ui(() => [...document.querySelectorAll('.neo-progress-asides .neo-job-rows button')]
            .find(button => button.textContent.includes('查核月份'))?.click())
          await answered('已在原側邊對話追加結論。')
          await answered('側邊已查核四月帳本。')
          await wait(() => ui(s => {
            const child = document.querySelector(s)
            return child?.querySelector('.neo-model')?.title.includes('editor') &&
              child.querySelector('.neo-effort-label')?.textContent.includes('Max')
          }, right), 'Saved side conversation lost its selected model or effort')
          assert.equal(packets.length, 0)
          await save('reopened')
          await fs.writeFile(path.join(folder, 'reopened.json'),
            JSON.stringify({ packets: packets.length, threads: 2, restored: true, effort: 'max' }))
          return
        }
        await set(input, '先處理主對話')
        await click(send)
        await wait(() => packets.length === 1, 'main started')
        await set(input, '/btw')
        await click('.neo-slash-menu [role=option]')
        await find(right + input)
        assert.equal(packets.length, 1)
        await set(input, '保留主草稿')
        for (const selector of ['.composer-approval-trigger', '.neo-model', '.neo-effort', '[data-action=composer-primary]'])
          await find(right + selector)
        await click(right + '.neo-model')
        await click('.model-picker-option[aria-label*="editor"]')
        await click(right + '.neo-effort')
        await click('.model-effort-options button[data-option]:last-child')
        await set(right + input, '查核月份')
        await click(right + send)
        await answered('側邊已查核四月帳本。')
        await find(right + '[data-action=composer-primary][type=submit]')
        assert.equal(await ui(s => document.querySelector(s).value, input), '保留主草稿')
        assert.equal(packets.length, 3)
        assert.equal(packets[0].model, 'book')
        assert.deepEqual(packets.slice(1).map(p => [p.model, p.effort]), [['editor', 'max'], ['editor', 'max']])
        assert(packets[1].read && packets[1].reference)
        const gap = await ui(() => {
          const [a, b] = [...document.querySelectorAll('.session-composer .composer-surface')]
          return Math.abs(a.getBoundingClientRect().bottom - b.getBoundingClientRect().bottom)
        })
        assert(gap <= 2, 'Composer bottoms differ by ' + gap)
        assert(await ui(s => {
          const effort = document.querySelector(s + '.neo-effort-label')
          const bar = document.querySelector(s + '.composer-toolbar')
          return effort.offsetWidth && effort.textContent.includes('Max') && bar.scrollWidth <= bar.clientWidth + 1
        }, right), 'Effort hidden or toolbar clipped')
        await save('side-answer')
        await click('.neo-side-tab.active button')
        await click('.neo-progress-toggle')
        await find('.neo-progress-asides .neo-job-rows button')
        assert(await ui(() => {
          const panel = document.querySelector('.neo-progress-stack').getBoundingClientRect()
          const row = document.querySelector('.neo-progress-asides .neo-job-rows button').getBoundingClientRect()
          return row.bottom <= panel.bottom
        }), 'Side chat title clipped in split view')
        await save('side-list')
        await click('.neo-progress-asides .neo-job-rows button')
        await answered('側邊已查核四月帳本。')
        assert.equal(packets.length, 3)
        main.resolve()
        await wait(() => ui(() => document.body.innerText.includes('主對話已完成。')), 'main completion')
        await set(right + input, '補充一個結論')
        await click(right + send)
        await answered('已在原側邊對話追加結論。')
        await find(right + '[data-action=composer-primary][type=submit]')
        assert.equal(packets.length, 4)
        assert.equal(packets[3].side, true)
        await set(input, '/btw 獨立問題')
        await click(send)
        await answered('這是另一段對話的回答。')
        // Streaming preview is not a durable turn/end. Close only after
        // the control has switched back to the idle send button.
        await find(right + '[data-action=composer-primary][type=submit]')
        assert.equal(packets.length, 5)
        assert.equal(packets[4].side, false)
        await fs.writeFile(path.join(folder, 'verified.json'), JSON.stringify({ packets, draft: true, reopens: true, idleFollowUp: true }))
      } catch (e) {
        await save('error')
        await fs.writeFile(path.join(folder, 'error.txt'), String(e.stack) + '\n' +
          JSON.stringify(errors.slice(-3)) + '\n' +
          await ui(() => JSON.stringify(window.sideErrors) + '\n' + document.body.innerText.slice(-1600)).catch(() => ''))
      } finally {
        main.resolve()
        await model.close()
        app.quit()
      }
    }))
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(source, 'apps/desktop/src/main.cjs'))
})()
