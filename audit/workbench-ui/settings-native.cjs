const assert = require('node:assert/strict')
const { app } = require('electron'),
  fs = require('node:fs/promises'),
  path = require('node:path'),
  url = require('node:url')
const d = process.env.IH_NEO_QA_FOLDER,
  root = process.env.IH_NEO_QA_SOURCE,
  mode = process.env.IH_NEO_QA_MODE
const wait = async (fn, ms, n) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const r = await fn()
    if (r) return r
    await new Promise((f) => setTimeout(f, 75))
  }
  throw Error(n)
}
;(async () => {
  const { startLocalModels } = await import(
      url.pathToFileURL(path.join(root, 'audit/local-model-server.mjs'))
    ),
    packets = [],
    results = [],
    discoveries = []
  const peer = await startLocalModels({
    catalog(url) {
      discoveries.push(url)
      return { object: 'list', data: ['helper', 'helper-large', 'helper-fast', 'unselected'].map(id=>({id,object:'model'})) }
    },
    handleTool({ body, result }) {
      const t = body.messages.findLast((m) => m.role === 'user')?.content ?? ''
      packets.push({ model: body.model, topic: t.includes('無人回答') ? 'question' : 'normal' })
      if (t.includes('無人回答')) {
        if (!result) return { tool: 'tool_search', id: 'find', args: { names: ['ask_user_questions'] } }
        if (result.id === 'find')
          return {
            tool: 'ask_user_questions',
            id: 'choose',
            args: { questions: [{ id: 'book', label: '分類', question: '這份報告使用哪一類？' }] },
          }
        results.push(JSON.parse(result.content))
      }
      return { text: '準備好了。' }
    },
    usage: () => ({ prompt_tokens: 300, completion_tokens: 7 }),
  })
  const cfg = process.env.IH_CONFIG_DIR
  await fs.mkdir(cfg, { recursive: true })
  await fs.writeFile(
    path.join(cfg, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          control: {
            displayName: '對帳',
            protocol: 'openai-completions',
            baseURL: peer.baseUrl,
            apiKeyEnv: 'FIXTURE_TOKEN',
            models: [{ id: 'book', contextWindow: 16384 }],
          },
        },
        defaultProvider: 'control',
        defaultModel: 'book',
      },
    }),
  )
  await fs.writeFile(
    path.join(cfg, 'credentials.json'),
    JSON.stringify({ refs: { FIXTURE_TOKEN: 'fixture-only' } }),
  )
  app.once('browser-window-created', (_, win) => {
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', () =>
      setImmediate(async () => {
        const ui = (s) => win.webContents.executeJavaScript(s),
          proof = {}
        const step = (message) =>
          fs.appendFile(path.join(d, 'progress.log'), Date.now() + ' ' + message + '\n')
        win.webContents.on('render-process-gone', (_, details) => {
          void step('exited ' + details.reason)
        })
        win.webContents.on('did-fail-load', (_, code) => {
          void step('load failed ' + code)
        })
        win.webContents.on('console-message', (...args) => {
          const msg = args.at(-1)?.message ?? args[2]
          if (msg) void step('renderer ' + String(msg).slice(0, 450))
        })
        const expr = (sel, t) =>
          '([...document.querySelectorAll(' +
          JSON.stringify(sel) +
          ')].find(e=>!e.disabled&&e.textContent.trim()===' +
          JSON.stringify(t) +
          '))'
        const click = async (s) => {
          await wait(() => ui('!!(' + s + ')'), 14000, 'No control ' + s)
          await ui('(' + s + ').click()')
        }
        const tap = (sel, t) => click(expr(sel, t)),
          capture = async (name) => {
            await step('capture ' + name)
            await ui('new Promise(r=>{setTimeout(()=>r(true),400);requestAnimationFrame(()=>requestAnimationFrame(()=>r(true)))})')
            await new Promise((r) => setTimeout(r, 100))
            const frame = await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })
            if (frame.isEmpty()) throw Error('No screenshot for ' + name)
            await fs.writeFile(path.join(d, name + '.png'), frame.toPNG())
          }
        const set = async (el, v) =>
          ui(
            '(()=>{const e=' +
              el +
              ';e.focus();const C=e instanceof HTMLSelectElement?HTMLSelectElement:e instanceof HTMLTextAreaElement?HTMLTextAreaElement:HTMLInputElement;Object.getOwnPropertyDescriptor(C.prototype,"value").set.call(e,' +
              JSON.stringify(v) +
              ');e.dispatchEvent(new Event(e instanceof HTMLSelectElement?"change":"input",{bubbles:true}));return true})()',
          )
        const field = (parent, label) =>
          '([...' +
          parent +
          '.querySelectorAll("label")].find(l=>l.firstChild?.textContent.trim()===' +
          JSON.stringify(label) +
          ')?.querySelector("input,textarea,select"))'
        const main = "document.querySelector('.neo-settings')",
          cfgForm = "document.querySelector('.neo-service-settings')"
        const gear = () =>
            click(
              "([...document.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')==='設定'||b.title==='設定'))",
            ),
          back = () => click('document.querySelector(\'[aria-label="返回會話"]\')')
        const send = async (t) => {
          await set("document.querySelector('.session-composer .composer-input')", t)
          await click('document.querySelector(\'[aria-label="送出訊息"]:not(:disabled)\')')
        }
        try {
          await wait(
            () => ui("!!document.querySelector('.session-composer textarea:not(:disabled)')"),
            22000,
            'No composer',
          )
          await ui(
            "window.featureUi={ends:0,reminders:0};window.neo.onEvent(e=>{if(e.record?.fact.type==='turn/end')window.featureUi.ends++;if(e.type==='automations/changed'&&e.reminder)window.featureUi.reminders++});true",
          )
          await send('建立這個對帳會話')
          await wait(() => ui('window.featureUi.ends===1'), 9000, 'first real reply')
          if (process.env.IH_NEO_QUALIFY_NODE) {
            proof.plugin = await ui(`(async()=>{
              const sessionId='settings-ui', entry='tools/ledger/skills/audit/scripts/check.mjs'
              const {revision}=await window.neo.request('model-work/context',{sessionId})
              const query={revision,entry}
              const p=await window.neo.request('commands/preview',{sessionId,query})
              const approved=await window.neo.request('commands/approve-plugin',{sessionId,query,digest:p.digest})
              return {before:p.plugin.status,after:approved.plugin.status,entry}
            })()`)
            if (proof.plugin.before !== 'unapproved' || proof.plugin.after !== 'approved')
              throw Error('not approved')
          }
          const sample = '工作區 · 介面語言 · English · test.md'
          await set("document.querySelector('.session-composer .composer-input')", sample)
          await gear()
          await tap('.neo-settings nav button', '代理偏好')
          await wait(() => ui("!!document.querySelector('[aria-label=問題無人回答時]:enabled')"), 8000, 'Loaded question wait')
          await set('document.querySelector(\'[aria-label="問題無人回答時"]\')', '1')
          await wait(() => ui("document.querySelector('[aria-label=問題無人回答時]:enabled')?.value==='1'"), 8000, 'Saved question wait')
          await tap('.neo-settings nav button', '一般')
          await set('document.querySelector(\'[aria-label="回合進行中按送出"]\')', 'steer')
          await capture('general')
          await tap('.neo-settings nav button', '專案與工作區')
          await wait(() => ui("!!document.querySelector('.project-library .project-row')"), 4000, 'Workspace directory')
          await capture('projects')
          await tap('.neo-settings nav button', '代理偏好')
          await wait(() => ui("!!document.querySelector('.neo-pref-review .neo-pref-note')"),4000,'Review model')
          assert.equal(await ui("document.querySelectorAll('.neo-settings-menu button').length"),10)
          assert.equal(await ui("document.querySelector('.neo-pref-review').previousElementSibling.querySelector('h4').textContent"),'子代理的模型偏好')
          assert.equal(await ui("document.querySelector('.neo-pref-review').nextElementSibling === null"),true)
          await ui("document.querySelector('.neo-pref-review').scrollIntoView({block:'center'})")
          await capture('reviewer')
          await tap('.neo-settings nav button', '關於 I-Harness')
          proof.about = await ui(
            "document.querySelector('.neo-preferences').textContent.includes('Electron')",
          )
          await capture('about')
          await tap('.neo-settings nav button', '外觀與主題')
          await tap('.neo-theme-options button', '淺色')
          await tap('.neo-setting-segment button', '較大')
          await tap('.neo-setting-segment button', '緊湊')
          await wait(
            () =>
              ui(
                "getComputedStyle(document.querySelector('.neo-text-preview .timeline-user')).fontSize==='16px'",
              ),
            4000,
            'Message preview size',
          )
          await tap('.neo-settings nav button', '一般')
          await tap('.neo-settings nav button', '外觀與主題')
          proof.textPreferences = await ui(
            "[...document.querySelectorAll('.neo-setting-segment button[aria-pressed=true]:not([lang])')].map(b=>b.textContent).join(',')",
          )
          await wait(() => ui("document.documentElement.dataset.theme==='light'"), 4000, 'light theme')
          proof.light = await ui(
            "getComputedStyle(document.documentElement).getPropertyValue('--ih-bg').trim()",
          )
          await capture('appearance')
          proof.languages={}
          for (const [tag, text, title] of [['zh-Hans','简体中文','界面语言'], ['en','English','Interface language'], ['zh-Hant','繁體中文','介面語言']]) {
            await tap('.neo-interface-language button',text)
            await wait(()=>ui("document.documentElement.lang==="+JSON.stringify(tag)+"&&document.querySelector('.neo-preferences').innerText.includes("+JSON.stringify(title)+")"),5000,'language '+tag)
            const result = await ui(`(()=>{
              const area = document.querySelector('.neo-interface-language')
              const menu = document.querySelector('.neo-settings-menu')
              return {tag:localStorage.getItem('neo-ui-language-v1'), nav:menu.innerText, width:[area.clientWidth,area.scrollWidth],
                unchanged:document.querySelector('.session-composer .composer-input')?.value === ${JSON.stringify(sample)},
                ends: window.featureUi.ends}
            })()`)
            if(result.tag!==tag||result.width[0]+1<result.width[1]||!result.unchanged||result.ends!==1)throw Error('language state '+JSON.stringify(result))
            if(tag==='en' && /\p{Script=Han}/u.test(result.nav)) throw Error('Untranslated settings: '+result.nav)
            proof.languages[tag]=result
            await capture('appearance-'+tag)
            const searchBox="document.querySelector('.neo-settings-search input')"
            await set(searchBox,title)
            await wait(()=>ui("document.querySelectorAll('.neo-settings-group button').length===1 && !!document.querySelector('.neo-settings-group button[aria-current=page]')"),4000,'settings search '+tag)
            await set(searchBox,'')
          }
          await set("document.querySelector('.session-composer .composer-input')", '')
          await tap('.neo-theme-options button', '深色')
          await ui(
            "[...document.querySelectorAll('.neo-setting-segment button')].filter(b=>b.textContent==='標準').forEach(b=>b.click())",
          )
          await tap('.neo-settings nav button', '供應商與模型')
          await tap('.neo-connections button', '新增 API 連線')
          const conn = "document.querySelector('.neo-connections')"
          await set(field(conn, '連線 ID'), 'working-copy')
          await set(field(conn, '顯示名稱'), 'Review API')
          await set(field(conn, '端點網址'), peer.baseUrl)
          await set(field(conn, '模型 ID，每行一項'), 'helper')
          await capture('new-connection')
          await tap('.neo-connections button', '建立連線')
          await wait(
            () => ui("!!document.querySelector('.neo-connections input[type=password]')"),
            8000,
            'created provider',
          )
          await set(
            "document.querySelector('.neo-connections input[type=password]')",
            'synthetic-not-for-display',
          )
          await tap('.neo-connections button', '儲存金鑰')
          await wait(
            () => ui("document.querySelector('.neo-connections').textContent.includes('已設定憑證')"),
            8000,
            'provider configured',
          )
          proof.credentialHidden = await ui(
            "!document.querySelector('.neo-connections').textContent.includes('synthetic-not-for-display')",
          )
          await wait(
            () =>
              ui(
                "!!document.querySelector('.neo-provider-settings')&&!document.querySelector('.neo-connections input[type=password]')",
              ),
            6000,
            'Cleared credential field',
          )
          await capture('providers')
          if(discoveries.length)throw Error('catalog fetched before request')
          await tap('.neo-catalog button','取得模型清單')
          await wait(()=>ui("!!document.querySelector('.neo-catalog-rows')"),7000,'discovery')
          await set("document.querySelector('.neo-catalog input[type=search]')",'helper-')
          await tap('.neo-catalog button','全選符合項目')
          await capture('provider-catalog')
          await tap('.neo-catalog button','加入所選模型')
          await wait(()=>ui("!document.querySelector('.neo-catalog-choice') && document.querySelector('.neo-connections').textContent.includes('helper-fast')"),8000,'model persisted')
          const catalogText=await ui("document.querySelector('.neo-connections').textContent")
          if(discoveries.length!==1||!catalogText.includes('helper-large')||catalogText.includes('unselected'))throw Error('model selection changed')
          proof.discovery={discoveries,added:['helper-fast','helper-large']}
          await tap('.neo-settings nav button', 'Coding Plan 訂閱')
          await wait(
            () => ui("document.querySelector('.neo-coding-plan')?.textContent.includes('未連接')"),
            8000,
            'subscription state',
          )
          await capture('subscription')
          proof.subscription = 'disconnected; no login started'
          await tap('.neo-settings nav button', '擴充管理')
          await wait(
            () => ui('!!document.querySelector(\'input[aria-label="待辦工具"]\')'),
            8000,
            'installed',
          )
          if (proof.plugin) {
            await wait(
              () => ui("document.querySelector('.neo-script-grants')?.textContent.includes('ledger-check')"),
              9000,
              'approved plugin',
            )
            await tap('.neo-script-grants button', '重新整理')
            await wait(
              () =>
                ui(
                  "document.querySelector('.neo-script-grants [data-active=true]')?.textContent.includes('已核准')",
                ),
              6000,
              'grant recheck',
            )
          }
          await capture('extensions')
          if (proof.plugin) {
            await tap('.neo-script-grants button', '停用')
            await wait(
              () =>
                ui(
                  "document.querySelector('.neo-script-grants [data-active=false]')?.textContent.includes('已停用')",
                ),
              8000,
              'disabled script',
            )
            await tap('.neo-script-grants button', '移除')
            await tap('.neo-script-grants button', '確認移除授權')
            await wait(
              () => ui("document.querySelector('.neo-script-grants')?.textContent.includes('尚無已核准')"),
              8000,
              'removed script',
            )
            proof.plugin.removed = await ui(
              "window.neo.request('extensions/scripts').then(r=>r.revision===4&&r.entries.length===0)",
            )
            if (!proof.plugin.removed) throw Error('script not removed')
          }
          await click('document.querySelector(\'input[aria-label="待辦工具"]\')')
          await wait(
            () => ui('!document.querySelector(\'input[aria-label="待辦工具"]\').checked'),
            8000,
            'disable',
          )
          await click('document.querySelector(\'input[aria-label="待辦工具"]\')')
          await tap('.neo-extension-tabs [role=tab]', '網頁搜尋')
          const provider = "document.querySelector('.neo-web-search select[aria-label=搜尋服務]')"
          const reader = "document.querySelector('.neo-web-search select[aria-label=網頁讀取服務]')"
          const count = "document.querySelector('.neo-web-search input[aria-label=搜尋結果數量]')"
          await wait(() => ui('!!' + provider), 7000, 'web search settings')
          await set(provider, 'deepseek')
          await wait(() => ui('!!' + count), 7000, 'search count')
          await set(count, '8')
          await set(reader, 'http')
          await tap('.neo-web-search button', '儲存搜尋設定')
          const searchState = () => ui("window.neo.request('settings/web-search')")
          await wait(async () => (await searchState()).count === 8, 7000, 'enabled search')
          await tap('.neo-extension-tabs [role=tab]', '已安裝')
          await tap('.neo-extension-tabs [role=tab]', '網頁搜尋')
          await wait(() => ui(count + '?.value === "8" && '+reader+'.value === "http"'), 7000, 'saved search and fetch providers')
          await capture('web-search')
          await set(provider, 'off')
          await set(reader, 'off')
          await tap('.neo-web-search button', '儲存搜尋設定')
          await wait(async () => (await searchState()).searchProvider === 'off', 7000, 'disabled search')
          await tap('.neo-extension-tabs [role=tab]', '市集')
          await wait(() => ui("!!document.querySelector('.neo-market')"), 8000, 'catalog')
          proof.passiveCatalog = await ui(
            "document.querySelector('.neo-market').textContent.includes('才會連線')",
          )
          await capture('market')
          await tap('.neo-extension-tabs [role=tab]', 'MCP 伺服器')
          await wait(
            () =>
              ui(
                "!!document.querySelector('.neo-service-settings')?.textContent.includes('新增 MCP 伺服器')",
              ),
            6000,
            'MCP profiles',
          )
          await capture('mcp')
          await tap('.neo-extension-tabs [role=tab]', '語言服務')
          await tap('.neo-service-settings button', '新增語言服務')
          await set(field(cfgForm, '名稱'), '對帳 TypeScript')
          await set(field(cfgForm, '本機程式的絕對路徑'), mode === 'portable'
            ? path.join(process.resourcesPath, 'node', 'node.exe') : process.env.IH_NEO_NODE)
          await set(
            field(cfgForm, '啟動參數，每行一項'),
            [
              path.join(root, 'apps/desktop/test/fixtures/accounting-service.mjs'),
              'lsp',
              path.join(d, 'lsp-events.txt'),
            ].join('\n'),
          )
          await tap('.neo-service-settings button', '儲存服務')
          await wait(
            () => ui('!!document.querySelector(\'button[aria-label="編輯 對帳 TypeScript"]\')'),
            8000,
            'lsp setting',
          )
          await capture('language')
          await back()
          await click('document.querySelector(\'[aria-label="語言服務狀態"]\')')
          await tap('.neo-lsp-popover button', '啟動')
          await wait(
            () => ui("document.querySelector('.neo-lsp-popover')?.textContent.includes('已連線')"),
            9000,
            'real lsp handshake',
          )
          await capture('lsp-header')
          await tap('.neo-lsp-popover button', '停止')
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
          // Native key delivery is asynchronous. Wait for the active surface
          // to dismiss before opening another page that also handles Escape.
          await wait(
            () => ui("!document.querySelector('.neo-lsp-popover')"),
            5000,
            'language service popover dismissed before entering settings',
          )
          await wait(
            () => ui('!document.querySelector(\'[aria-label="計畫模式"]\')'),
            5000,
            'retired planning control absent',
          )
          proof.standalonePlanningMode = false
          await gear()
          await tap('.neo-settings nav button', '排程與自動化')
          await tap('.neo-automations button', '新增排程')
          await set("document.querySelector('.neo-automations textarea')", '記得核對帳目。')
          const past = new Date(Date.now() - 120000),
            local = new Date(past.getTime() - past.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
          await set("document.querySelector('.neo-automations input[type=datetime-local]')", local)
          await capture('new-schedule')
          await tap('.neo-automations button', '建立排程')
          await wait(
            () => ui("document.querySelector('.neo-automations').textContent.includes('已交付')"),
            8000,
            'one due reminder',
          )
          await capture('schedule')
          proof.reminders = await ui('window.featureUi.reminders')
          await back()
          const before = Date.now()
          await send('無人回答時，請先問報告分類。')
          await step('waiting for question')
          await wait(() => ui("!!document.querySelector('.neo-question-card')"), 12000, 'idle question')
          await wait(() => results.length > 0, 85000, 'one minute automatic skip')
          proof.realIdleMs = Date.now() - before
          await step('automatic dismissal ' + proof.realIdleMs)
          proof.skip = results[0]
          if (proof.skip.reason !== 'idle-timeout' || proof.skip.answers)
            throw Error('Unexpected idle decision')
          await wait(
            () => ui("!document.querySelector('.neo-question-card')&&window.featureUi.ends===2"),
            12000,
            'normal foreground continued',
          )
          // Reopen a fresh renderer against the same isolated profile. No real login,
          // user workspace or provider is needed for the persistence check.
          await gear()
          await tap('.neo-settings nav button', '外觀與主題')
          await tap('.neo-interface-language button','English')
          await wait(()=>ui("document.documentElement.lang==='en'"),4000,'English applied')
          await step('reload')
          const reloaded = new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(Error('Renderer did not finish reloading')), 20000)
            win.webContents.once('did-finish-load', () => {
              clearTimeout(timeout)
              resolve()
            })
          })
          win.webContents.reload()
          await reloaded
          win.webContents.setBackgroundThrottling(false)
          await step('reloaded')
          await wait(
            () => ui("!!document.querySelector('.composer-input:not(:disabled)')"),
            20000,
            'Restored workbench',
          )
          if(await ui('document.documentElement.lang')!=='en')throw Error('lost language on refresh')
          // In a background Electron probe the textarea can be the active
          // element without Chromium delivering the window's focus-in event.
          await ui(`(() => {
            const el = document.querySelector('.session-composer .composer-input')
            el.focus()
            if (document.activeElement === el && !document.hasFocus())
              el.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
          })()`)
          for (const [q,target] of [['/que','queue'],['/st','steer'],['/u','usage'],['/side','btw']]) {
            await set("document.querySelector('.session-composer .composer-input')", q)
            await step(await ui(`(()=>{const e=document.querySelector('.composer-input');return JSON.stringify({length:e.value.length,focused:e===document.activeElement,documentFocus:document.hasFocus(),selection:e.selectionEnd,disabled:e.disabled,selected:document.querySelector('.neo-slash-menu [aria-selected=true] code')?.innerText})})()`))
            await wait(()=>ui("document.querySelector('.neo-slash-menu [aria-selected=true]')?.innerText.includes("+JSON.stringify('/'+target)+")"),4000,'slash intent '+q)
          }
          await capture('english-commands')
          await set("document.querySelector('.session-composer .composer-input')", '')
          await click("([...document.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')==='Settings'||b.title==='Settings'))")
          await tap('.neo-settings nav button', 'Appearance and theme')
          await tap('.neo-interface-language button','繁體中文')
          proof.languageReopened=true
          await tap('.neo-settings nav button', '代理偏好')
          await wait(() => ui("document.querySelector('[aria-label=問題無人回答時]')?.value==='1'"), 10000, 'Restored question wait')
          await tap('.neo-settings nav button', '一般')
          await wait(
            () =>
              ui(`document.querySelector('[aria-label="回合進行中按送出"]')?.value==='steer'`),
            10000,
            'Restored settings',
          )
          proof.reopenedPreferences = true
          const size = win.getSize()
          win.setSize(670, 660)
          const mobile = "document.querySelector('.neo-settings-mobile select')"
          await wait(() => ui(mobile + '.getBoundingClientRect().width>0'), 6000, 'Narrow navigation')
          const panes = await ui(
            "[...document.querySelectorAll('.neo-settings-mobile option')].map(o=>o.value)",
          )
          proof.narrow = {}
          for (const pane of panes) {
            await step('mobile ' + pane)
            await set(mobile, pane)
            await wait(
              () =>
                ui(
                  "document.querySelector('section[data-settings-page]')?.dataset.settingsPage===" +
                    JSON.stringify(pane),
                ),
              6000,
              'Switch ' + pane,
            )
            await wait(
              () => ui("!document.querySelector('.neo-usage-statistics[aria-busy=true]')"),
              12000,
              'Usage overview',
            )
            await ui('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))')
            const widths = await ui(
              `(()=>{const page=document.querySelector('.neo-navigation-page'),body=document.querySelector('section[data-settings-page]');return [page.clientWidth,page.scrollWidth,body.clientWidth,body.scrollWidth]})()`,
            )
            proof.narrow[pane] = widths
            if (pane === 'providers' || pane === 'usage') await capture(pane + '-narrow')
            if (widths[0] + 1 < widths[1] || widths[2] + 1 < widths[3])
              throw Error('Clipped narrow settings ' + pane + ' ' + widths)
          }
          assert.deepEqual(panes.toSorted(), [
            'general', 'appearance', 'projects', 'providers', 'coding-plans',
            'usage', 'agents', 'extensions', 'automations', 'about',
          ].toSorted(), 'Wrong settings categories')
          win.setSize(...size)
          await back()
          await click("document.querySelector('.session-composer .composer-approval-trigger')")
          await tap('.composer-approval-menu button','會話權限')
          await wait(()=>ui("document.querySelector('.neo-chat-permissions')?.textContent.includes('沙箱外執行')"),5000,'sandbox scope')
          await capture('sandbox')
          await tap('.neo-chat-permissions button','設定測試環境')
          await wait(()=>ui("!!document.querySelector('details.neo-project-tests[open] .neo-test-runtime button:enabled')?.offsetWidth"),6000,'sandbox runtime settings')
          await capture('test-runtime')
          proof.sandboxLink = true
          proof.build = await ui("window.neo.request('bootstrap').then(x=>x.build)")
          if (
            !proof.about ||
            proof.textPreferences !== '較大,緊湊' ||
            !proof.credentialHidden ||
            !proof.passiveCatalog ||
            proof.reminders !== 1 ||
            proof.realIdleMs < 57000
          )
            throw Error('Unverified feature ' + JSON.stringify(proof))
          await fs.writeFile(path.join(d, 'verified.json'), JSON.stringify(proof, null, 2))
        } catch (e) {
          await step(String(e.stack))
          await fs.writeFile(
            path.join(d, 'error.txt'),
            String(e.stack) + '\n' + (await ui('document.body.innerText.slice(-2200)').catch(() => '')),
          )
        } finally {
          await step('closing')
          await peer.close()
          app.quit()
        }
      }),
    )
  })
  require(mode === 'portable' ? './src/main.cjs' : path.join(root, 'apps/desktop/src/main.cjs'))
})().catch(async (e) => {
  await fs.writeFile(path.join(d, 'error.txt'), String(e.stack))
  app.quit()
})
