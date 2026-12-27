// check-workbench-ui supplies the private profile, workspace and --session locale-ui --ih-profile control --model book.
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')

const sample = {
  session: 'locale-ui',
  provider: 'Ledger API',
  modelName: '設定',
  question: 'Alex keeps 設定。',
  reply: '設定',
  draft: '設定\nDraft for Alex',
}
const languages = ['zh-Hant', 'zh-Hans', 'en']
const names = ['繁體中文', '简体中文', 'English']
// Independent expectations for both forms of navigation, the heading and a control in each pane.
const pages = {
  general: ['一般', '常规', 'General'],
  appearance: ['外觀與主題', '外观和主题', 'Appearance and theme'],
  projects: ['專案與工作區', '项目和工作区', 'Projects and workspaces'],
  providers: ['供應商與模型', '提供商和模型', 'Providers and models'],
  'coding-plans': ['Coding Plan 訂閱', 'Coding Plan 订阅', 'Coding Plans'],
  usage: ['用量統計', '用量统计', 'Usage statistics'],
  agents: ['代理偏好', '代理偏好', 'Agent preferences'],
  extensions: ['擴充管理', '扩展管理', 'Manage extensions'],
  automations: ['排程與自動化', '定时任务和自动化', 'Automations'],
  about: ['關於 I-Harness', '关于 I-Harness', 'About I-Harness'],
}
const controls = {
  general: ['option[value="steer"]', '引導目前回合', '引导当前回合', 'Steer the current turn'],
  appearance: ['.neo-pref-group h4', '介面語言', '界面语言', 'Interface language'],
  projects: ['.project-library header .project-primary', '建立', '创建', 'Create'],
  providers: ['.neo-pref-toolbar button', '新增 API 連線', '添加 API 连接', 'Add API connection'],
  'coding-plans': ['.neo-plan-login button', '使用 ChatGPT 繼續', '使用 ChatGPT 继续', 'Continue with ChatGPT'],
  usage: ['.neo-usage-filter option[value="7"]', '最近 7 天', '最近 7 天', 'Last 7 days'],
  agents: ['.neo-role-settings .neo-role-add', '自訂角色', '自定义角色', 'Custom role'],
  extensions: ['[role="tab"][aria-selected="true"]', '已安裝', '已安装', 'Installed'],
  automations: ['.neo-pref-toolbar button', '新增排程', '添加定时任务', 'Add schedule'],
  about: ['.neo-setting-row button', '會話診斷', '会话诊断', 'Session diagnostics'],
}
const ready = {
  general: '.neo-setting-row select:enabled option[value="steer"]',
  agents: '.neo-setting-row select:enabled option[value="60"]',
  appearance: '.neo-interface-language button[aria-pressed="true"]',
  projects: '.project-library .project-row',
  providers: '.neo-provider-summary:enabled',
  'coding-plans': '.neo-plan-login button',
  usage: '.neo-usage-statistics[aria-busy="false"] .neo-usage-breakdown tbody tr',
  extensions: '.neo-installed-settings input[type="checkbox"]',
  automations: '.neo-automations .neo-pref-empty',
  about: '.neo-pref-facts',
}

// Executed in the actual document. Return dimensions, counts and failing UI labels only.
// Native option elements have no layout boxes, even when their select is visible.
function inspect({ page, tag, narrow, fixture, languages, names, pages, controls }) {
  const index = languages.indexOf(tag)
  const workbench = page === 'workbench'
  const one = (selector) => document.querySelector(selector)
  const all = (selector) => [...document.querySelectorAll(selector)]
  const visible = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible'
  const clean = (s) => (s ?? '').replace(/\s+/gu, ' ').trim()
  const direct = (el) => clean([...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join(''))
  const issues = new Set()
  const counts = { labels: 0, buttons: 0, headings: 0, selects: 0, options: 0 }
  const widths = {}
  const requireMatch = (ok, label) => {
    if (!ok) issues.add(label)
  }
  const shown = (el) => el?.tagName === 'OPTION' ? visible(el.closest('select')) : visible(el)
  const expect = (el, label, value, attr) => {
    const actual = clean(attr ? el?.getAttribute(attr) : el?.textContent)
    requireMatch(shown(el) && actual === value, label + ' expected ' + JSON.stringify(value))
  }
  const unexpected = {
    en: /[\p{Script=Han}\u3000-\u303f\ufe10-\ufe19\ufe30-\ufe4f\uff01-\uff60\uffe0-\uffe6]/u,
    // Distinct forms in desktop labels. Shared characters and Chinese punctuation are legitimate in both.
    'zh-Hans': /快取|介面|[體語設換選擇儲檔機預題頁觀與應訂閱統計輸總嘗試數據報時帳號說連線啟動權執審擴裝關於會話訊傳區務專夾開閉發現對這為從裡讓當顯稱錯誤覽讀寫額點擊錄詳單種實驗變獨後長間編輯隱資費價鍵劃確義簡標籤項遙經則類運隨進過環軟屬無條憑證僅導轉廣優風臺樣斷將載準異認見該]/u,
    'zh-Hant': /缓存|界面|[体语设换选择储档机预题页观应订阅统计输总尝试数据报时帐号说连线启动权执审扩装关于会话讯传区务专夹开闭发现对这为从让当显称错误览读写额点击录详单种实验变独长间编辑隐资费价键划确义简标签项遥经则类运随进过环软属无条凭证仅导转广优风样断将载异认见该]/u,
  }[tag]
  const sessionOption = '.neo-usage-filter option[value="' + fixture.session + '"]'
  const model = '.neo-provider-settings .neo-connections-list li > span:first-child'
  const choice = '#neo-model-menu .model-picker-option[aria-pressed="true"]'
  const title = '.neo-thread-heading h1'
  const current = '.neo-nav-sessions button[aria-current="page"]'
  const optionsForChat = ['對話選項 ', '对话选项 ', 'Chat options for '][index] + fixture.question
  const pickerLabel = [fixture.modelName, 'book', fixture.provider, 'control'].join(' · ')

  // A dictionary collision is allowed only at its exact data slot. Never remove 設定 globally.
  function original(el, kind, text) {
    if (kind === 'aria-label' && el.matches(current + ' + .neo-nav-more') && text === optionsForChat)
      return true
    if (kind === 'text') {
      if (el.matches('.neo-interface-language button[lang]') && names[languages.indexOf(el.lang)] === text)
        return true
      if (el.matches(model) && text === fixture.modelName) return true
      if (el.closest(choice) && text === fixture.modelName) return true
      if (el.matches(sessionOption) && text === fixture.question + ' · ' + fixture.session) return true
      if (el.closest('.neo-conversation .timeline-user') && text === fixture.question) return true
      if (el.closest('.neo-conversation .timeline-assistant') && text === fixture.reply) return true
    }
    if (el.matches(choice) && ['title', 'aria-label'].includes(kind) && text === pickerLabel) return true
    if ((kind === 'text' || kind === 'title') && el.closest(title + ', ' + current) && text === fixture.question)
      return true
    const folder=fixture.workspace.split(/[\\/]/).at(-1)
    if(kind==='text' && el.matches('.neo-settings-target select option') && text===folder+' · '+fixture.workspace) return true
    if(kind==='text' && el.matches('.neo-session-folder, .project-title>span, .neo-nav-target>span') && text===folder) return true
    return ((kind === 'title' && el.matches('.neo-session-folder, .neo-settings-target select, .project-title, .neo-nav-target')) ||
      (kind === 'text' && el.matches('.neo-setting-path small'))) && text === fixture.workspace
  }

  function scan(el, kind, value) {
    const text = clean(value)
    if (!text || original(el, kind, text)) return
    counts.labels++
    if (!unexpected.test(text)) return
    const part = el.closest('[class*="neo-"]') ?? el
    const css = [...part.classList].find((c) => /^neo-[a-z-]+$/.test(c))
    const where = (css ? '.' + css + ' ' : '') + el.localName + ' ' + kind
    // A bare punctuation node often follows an inline icon or a translated span.
    const owner = el.closest('button, label, p, summary, th, h1, h2, h3, h4')
    const label = kind === 'text' && owner && !/[\p{L}\p{N}]/u.test(text)
      ? clean(owner.innerText ?? owner.textContent) : text
    const safe = label.replaceAll(fixture.workspace, '[workspace]')
      .replace(/(?:[a-z]:[\\/]|https?:\/\/|\\\\)\S+|\S+@\S+/giu, '[redacted]')
    const start = Math.max(0, safe.search(unexpected) - 42)
    issues.add(where + ' ' + JSON.stringify(safe.slice(start, start + 110)))
  }

  const shell = one('.neo-workbench')
  // The model and approval pickers render outside the workbench via a portal.
  const surfaces = '.neo-workbench *, #neo-model-menu, #neo-model-menu *, .composer-approval-menu, .composer-approval-menu *'
  for (const el of all(surfaces)) {
    if (!visible(el) || el.matches('option, optgroup, script, style')) continue
    if (el.matches('button')) counts.buttons++
    if (el.matches('h1,h2,h3,h4,h5,h6,[role=heading]')) counts.headings++
    if (el.matches('select')) {
      counts.selects++
      for (const opt of el.options) {
        if (opt.hidden) continue
        counts.options++
        scan(opt, 'text', opt.label)
        scan(opt, 'title', opt.title)
        scan(opt, 'aria-label', opt.getAttribute('aria-label'))
      }
    } else if (!el.matches('textarea')) scan(el, 'text', direct(el))
    for (const attr of ['aria-label', 'title', 'placeholder', 'alt']) scan(el, attr, el.getAttribute(attr))
    if (el.matches('[role=alert]') && clean(el.textContent)) issues.add('visible alert in ' + el.localName)
  }

  function measure(label, el) {
    requireMatch(visible(el) && el.clientWidth > 0, 'missing container ' + label)
    if (!el) return
    widths[label] = [el.clientWidth, el.scrollWidth]
    requireMatch(el.scrollWidth <= el.clientWidth + 1, label + ' width ' + widths[label].join(' < '))
  }
  measure('document', document.documentElement)
  measure('workbench', shell)
  measure('workspace', one('.neo-workspace'))
  requireMatch(document.documentElement.lang === tag, 'html lang')
  requireMatch(localStorage.getItem('neo-ui-language-v1') === tag, 'persisted language')
  const gear = one('.navigation-settings')
  const setting = ['設定', '设置', 'Settings'][index]
  expect(gear, 'settings button', setting, 'aria-label')
  expect(gear, 'settings tooltip', setting, 'title')
  requireMatch(one('.session-composer .composer-input')?.value === fixture.draft, 'draft changed')
  requireMatch(counts.buttons > 0 && counts.headings > 0, 'missing buttons or headings')

  if (workbench) {
    measure('work area', one('.neo-work-area'))
    measure('conversation', one('.neo-conversation'))
    expect(one('[data-action="composer-primary"]'), 'send', ['送出訊息', '发送消息', 'Send message'][index], 'aria-label')
    expect(one('.neo-model'), 'active route', 'control · book', 'title')
    requireMatch(visible(one(title)) && one(title).textContent.trim() === fixture.question, 'session title changed')
    if (!narrow)
      requireMatch(visible(one(current)) && one(current).title === fixture.question &&
        one(current).textContent.trim() === fixture.question, 'selected session changed')
    if (!narrow)
      requireMatch(one(current + ' + .neo-nav-more')?.ariaLabel === optionsForChat, 'chat menu must preserve user text')
    for (const [role, text] of [['user', fixture.question], ['assistant', fixture.reply]]) {
      const rows = all('.neo-conversation .timeline-' + role).filter(visible)
      requireMatch(rows.length === 1 && [rows[0], ...rows[0].querySelectorAll('*')].some(
        (el) => visible(el) && el.textContent.trim() === text), role + ' message changed or duplicated')
    }
    const name = one(choice + ' .neo-model-name')
    requireMatch(visible(name) && direct(name) === fixture.modelName, 'model name changed')
    expect(name?.querySelector('small'), 'model identifier', 'book')
    requireMatch(one(choice)?.title === pickerLabel, 'model option identity changed')
  } else {
    const section = one('section[data-settings-page]')
    measure('page', one('.neo-navigation-page'))
    measure('settings', one('.neo-settings'))
    measure('section', section)
    const heading = pages[page][index]
    requireMatch(section?.dataset.settingsPage === page, 'wrong settings page')
    expect(section, 'section', heading, 'aria-label')
    if (page === 'projects') expect(section?.querySelector('.project-library h1'), 'heading', ['專案', '项目', 'Projects'][index])
    else expect(section?.querySelector('h3'), 'heading', heading)
    const [selector, ...values] = controls[page]
    expect(section?.querySelector(selector), selector, values[index])
    const mobile = one('.neo-settings-mobile select')
    const buttons = all('.neo-settings-group button')
    const keys = Object.keys(pages)
    requireMatch(keys.length === 10 && buttons.length === keys.length && mobile?.options.length === keys.length, 'expected ten pages')
    requireMatch(mobile?.value === page && visible(mobile) === narrow, 'responsive navigation')
    for (const [i, key] of keys.entries()) {
      const item = narrow ? mobile?.options[i] : buttons[i]
      expect(item, 'navigation ' + key, pages[key][index])
      requireMatch(mobile?.options[i]?.value === key, 'page option ' + key)
      if (!narrow) requireMatch((item?.getAttribute('aria-current') === 'page') === (page === key), 'active ' + key)
    }
    if (page === 'extensions') {
      const session = one('.neo-session-tools .neo-ptc-mode-track')
      const workspace = one('.neo-workspace-tools input[type=checkbox]')
      requireMatch(visible(session) && visible(workspace) &&
        Math.abs(session.getBoundingClientRect().right - workspace.getBoundingClientRect().right) <= 1,
        'session and workspace tool switches aligned')
    }
    if (page === 'agents') {
      expect(one('.neo-role-settings .neo-role-add'), 'role option',
        ['自訂角色', '自定义角色', 'Custom role'][index])
      const rows = all('.neo-role-settings [data-role-key]')
      requireMatch(rows.length === 6 && rows.every((row) => visible(row) &&
        row.getAttribute('data-source') === 'leader' && row.querySelector('.neo-work-route button') &&
        row.scrollWidth <= row.clientWidth + 1), 'all role preferences visible and aligned')
      expect(one('.neo-role-settings [data-role-key="architect"] .neo-role-title'), 'architect label',
        ['架構分析', '架构分析', 'Architecture'][index])
      expect(one('.neo-pref-review button.neo-pref-primary'), 'review preference', ['儲存代審模型','保存代审模型','Save review model'][index])
      requireMatch(!!one('.neo-pref-review')?.previousElementSibling?.querySelector('.neo-role-settings') &&
        !one('.neo-pref-review')?.nextElementSibling, 'independent reviewer section follows roles')
    }
    if (page === 'appearance') {
      measure('language', one('.neo-interface-language'))
      const switches = all('.neo-interface-language button')
      requireMatch(switches.length === 3, 'expected three language buttons')
      for (const [i, id] of languages.entries()) {
        const button = switches.find((el) => el.lang === id)
        expect(button, 'language ' + id, names[i])
        requireMatch(button?.getAttribute('aria-pressed') === String(id === tag), 'language pressed ' + id)
      }
    }
    if (page === 'providers') {
      const row = one(model)
      requireMatch(visible(row) && direct(row) === fixture.modelName && row.querySelector('code')?.textContent === 'book',
        'provider model name or ID changed')
    }
    if (page === 'coding-plans') {
      const picker = one('.neo-plan-provider select')
      expect(picker, 'subscription provider', ['訂閱提供商', '订阅提供商', 'Subscription provider'][index], 'aria-label')
      requireMatch(picker?.options.length === 1 && picker.value === 'openai-codex' &&
        picker.selectedOptions[0].textContent === 'OpenAI / Codex', 'registered providers only')
      expect(one('.neo-plan-account .neo-pref-status'), 'offline account', ['未連接', '未连接', 'Not connected'][index])
    }
    if (page === 'usage') {
      measure('usage', one('.neo-usage-statistics'))
      const caption = one('.neo-usage-heading p')
      const notes = one('.neo-usage-notes p')
      const attempts = ['1 次模型嘗試', '1 次模型尝试', '1 model attempt'][index]
      const coverage = ['可核對快取 1／1 次', '缓存数据可核对 1／1 次', 'Cache data available for 1 of 1 attempt'][index]
      requireMatch(visible(caption) && clean(caption.textContent).split(' · ').at(-1) === attempts, 'usage attempt caption')
      requireMatch(visible(notes) && clean(notes.textContent).split(/[。.]/u)[0] === coverage, 'cache coverage sentence')
      const fields = all('.neo-usage-total > div > span').filter(visible)
      const io = [['輸入', '輸出'], ['输入', '输出'], ['Input', 'Output']][index]
      requireMatch(fields.length === 2 && fields.every((el, i) => direct(el) === io[i]), 'usage input/output labels')
      requireMatch(all('.neo-usage-filter select').filter(visible).length === 4, 'usage filters')
      requireMatch(one(sessionOption)?.label === fixture.question + ' · ' + fixture.session, 'usage session title changed')
      expect(one('.neo-usage-total .neo-trend-total'), 'token total', '207')
      expect(one('.neo-hit header span'), 'cache heading', ['輸入快取', '输入缓存', 'Input cache'][index])
      expect(one('.neo-cache-read strong'), 'cached tokens', '120')
    }
  }
  return { widths, counts, issues: [...issues] }
}

class Failure extends Error {}
function check(ok, label) {
  if (!ok) throw new Failure(label)
}

async function wait(fn, label, timeout = 12000) {
  const end = Date.now() + timeout
  do {
    if (await fn()) return
    await pause(65)
  } while (Date.now() < end)
  throw new Failure('Timed out waiting for ' + label)
}

async function verify(win, fixture, folder, audit) {
  const web = win.webContents
  const ui = (fn, ...args) => web.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const shown = (selector) => ui((s) => !!document.querySelector(s)?.getClientRects().length, selector)
  const tap = (selector) => wait(() => ui((s) => {
    const el = document.querySelector(s)
    if (!el?.getClientRects().length || el.disabled || el.getAttribute('aria-disabled') === 'true') return false
    el.click()
    return true
  }, selector), selector)
  const fill = (selector, value) => ui((s, value) => {
    const el = document.querySelector(s)
    if (!el?.getClientRects().length || el.disabled) return false
    el.focus()
    const select = el instanceof HTMLSelectElement
    const proto = select ? HTMLSelectElement.prototype : HTMLTextAreaElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value)
    el.dispatchEvent(new Event(select ? 'change' : 'input', { bubbles: true }))
    return true
  }, selector, value)
  const paint = () => ui(async () => {
    await document.fonts.ready
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
    return true
  })
  const proof = { languages: {}, screenshots: [] }
  async function capture(name) {
    await paint()
    await pause(100)
    const image = await web.capturePage()
    check(!image.isEmpty(), 'Empty screenshot ' + name)
    await fs.writeFile(path.join(folder, name + '.png'), image.toPNG(), { flag: 'wx' })
    proof.screenshots.push(name + '.png')
  }

  const input = '.session-composer .composer-input'
  const mobile = '.neo-settings-mobile select'
  const pageButton = '.neo-settings-group button'
  const composer = () => wait(() => shown(input + ':enabled'), 'active conversation', 22000)
  async function size(narrow) {
    win.setSize(...(narrow ? [670, 660] : [1160, 790]))
    await wait(() => ui((small) => small ? innerWidth <= 700 : innerWidth >= 960, narrow), 'window size')
    await paint()
  }
  async function navigate(page, narrow) {
    if (narrow) {
      check(await fill(mobile, page), 'Cannot select narrow page ' + page)
    } else {
      // The two menus have the same page order. Navigate even when the label being tested is incorrect.
      check(await ui((s, i) => {
        const el = document.querySelectorAll(s)[i]
        if (!el?.getClientRects().length || el.disabled) return false
        el.click()
        return true
      }, pageButton, Object.keys(pages).indexOf(page)), 'Missing wide button ' + page)
    }
    await wait(() => ui((id, target) => {
      const section = document.querySelector('section[data-settings-page]')
      if (section?.dataset.settingsPage !== id) return false
      return !!section.querySelector(target) && !section.querySelector('.neo-script-grants [role=status]')
    }, page, ready[page]), 'loaded ' + page + ' ' + ready[page])
    if (page === 'agents') {
      await wait(() => shown('.neo-role-settings .neo-role-add'), 'expanded role preferences')
    }
    if(page==='agents')await wait(()=>shown('.neo-pref-review .neo-pref-note'),'reviewer ready')
    if (page === 'providers') {
      await tap('.neo-connections .neo-provider-summary')
      await wait(() => shown('.neo-provider-settings .neo-connections-list'), 'custom model list')
    }
    if (page === 'usage') {
      await tap('.neo-usage-overview > summary')
      await wait(() => shown('.neo-usage-overview[open] .neo-trend-plot'), 'usage trend')
    }
    await paint()
  }
  async function observe(page, tag, narrow, reopened = false) {
    const { issues, ...summary } = await ui(inspect, { page, tag, narrow, fixture, languages, names, pages, controls })
    for (const issue of issues) audit.issues.add(audit.step + ' ' + issue)
    if (!reopened) {
      check(await ui((s) => {
        const state = window.localeProbe
        return state?.ended === 1 && state.admitted === 1 && !state.failed &&
          state.input === document.querySelector(s)
      }, input), 'Composer replaced, session changed or turn repeated')
    }
    return summary
  }

  audit.step = 'initial zh-Hant workbench'
  await composer()
  await size(false)
  check(await ui((s, id) => {
    if (document.documentElement.lang !== 'zh-Hant' || document.querySelector(s).value !== '') return false
    const state = window.localeProbe = { admitted: 0, ended: 0, failed: false }
    window.neo.onEvent((e) => {
      if (e.type !== 'committed') return
      const type = e.record.fact.type
      if (e.sessionId !== id || ['turn/failed', 'turn/stopped', 'turn/interrupted'].includes(type)) state.failed = true
      if (type === 'input/admitted') state.admitted++
      if (type === 'turn/end') state.ended++
    })
    return true
  }, input, fixture.session), 'Expected fresh Traditional Chinese profile')
  check(await fill(input, fixture.question), 'Missing composer')
  await tap('[data-action="composer-primary"][aria-label="送出訊息"]')
  await wait(() => ui(() => window.localeProbe.ended || window.localeProbe.failed), 'committed turn', 20000)
  check(await ui(() => !window.localeProbe.failed && window.localeProbe.ended === 1), 'Synthetic turn failed')
  await wait(() => ui((s) => document.querySelector(s + ':enabled')?.value === '' &&
    !!document.querySelector('.neo-conversation .timeline-assistant'), input), 'completed answer')
  check(await fill(input, fixture.draft), 'Missing draft editor')
  await wait(() => ui((s, text) => {
    const el = document.querySelector(s)
    if (el?.value !== text) return false
    window.localeProbe.input = el
    return true
  }, input, fixture.draft), 'unsent draft')

  async function appearance() {
    await tap('.navigation-settings')
    await wait(() => shown(pageButton), 'settings menu')
    await navigate('appearance', false)
  }
  async function workbench(tag, narrow, reopened = false) {
    await composer()
    await wait(() => shown('.neo-conversation .timeline-assistant'), 'restored timeline')
    await tap('.session-composer .neo-model')
    await wait(() => shown('#neo-model-menu .model-picker-option[aria-pressed="true"]'), 'selected model option')
    await paint()
    const result = await observe('workbench', tag, narrow, reopened)
    await tap('.session-composer .neo-model')
    await wait(async () => !(await shown('#neo-model-menu')), 'closed model picker')
    await tap('.session-composer .composer-approval-trigger')
    await wait(() => shown('.composer-approval-menu [role=menuitemradio]'), 'approval options')
    const expected = {
      'zh-Hant': ['核準模式', '會話權限', '要求核准', '代我核准', '完整存取權'],
      'zh-Hans': ['批准模式', '对话权限', '要求批准', '代我批准', '完全访问权限'],
      en: ['Approval mode', 'Chat permissions', 'Require approval', 'Delegate approval', 'Full access'],
    }
    check(await ui(([name, manage, ...labels]) => {
      const menu = document.querySelector('.composer-approval-menu')
      const options = [...menu.querySelectorAll('[role=menuitemradio]')]
      return menu.ariaLabel === name && menu.querySelector('.composer-approval-manage')?.textContent.trim() === manage &&
        options.length === labels.length && options.every((el, i) => el.ariaLabel === labels[i] &&
          el.querySelector('strong')?.textContent === labels[i] &&
          document.getElementById(el.getAttribute('aria-describedby'))?.textContent.trim().length > 0) &&
        menu.scrollWidth <= menu.clientWidth + 1
    }, expected[tag]), 'approval menu in composer')
    await tap('.session-composer .composer-approval-trigger')
    return result
  }

  for (const [i, tag] of languages.entries()) {
    audit.step = tag + ' wide appearance'
    await appearance()
    await tap('.neo-interface-language button[lang="' + tag + '"]')
    await wait(() => ui((id) => document.documentElement.lang === id &&
      document.querySelector('.neo-interface-language button[aria-pressed=true]')?.lang === id, tag),
    'live language switch ' + tag)
    await paint()
    const results = { workbench: {} }
    proof.languages[tag] = results
    for (const narrow of [false, true]) {
      const layout = narrow ? 'narrow' : 'wide'
      const measurements = results[layout] = {}
      if (narrow) {
        await size(true)
        await wait(() => shown(mobile), 'narrow page selector')
      }
      for (const page of ['appearance', ...Object.keys(pages).filter((key) => key !== 'appearance')]) {
        audit.step = tag + ' ' + layout + ' ' + page
        if (narrow || page !== 'appearance') await navigate(page, narrow)
        measurements[page] = await observe(page, tag, narrow)
        if (narrow && page === 'agents') {
          await ui(() => document.querySelector('.neo-role-settings').scrollIntoView({ block: 'center' }))
          await capture('role-list-' + tag)
        }
        if (!narrow && page === 'appearance') await capture('appearance-' + tag)
      }
    }
    audit.step = tag + ' narrow workbench'
    const back = ['返回會話', '返回会话', 'Back to session'][i]
    await tap('.desktop-titlebar button[aria-label="' + back + '"]')
    results.workbench.narrow = await workbench(tag, true)
    audit.step = tag + ' wide workbench'
    await size(false)
    results.workbench.wide = await workbench(tag, false)
  }

  audit.step = 'en reopened workbench'
  let loaded = false
  web.once('did-finish-load', () => { loaded = true })
  web.reload()
  await wait(() => loaded, 'new renderer', 20000)
  proof.reopened = await workbench('en', false, true)
  check(await ui(async (id) => {
    const info = await window.neo.request('bootstrap')
    return !window.localeProbe && info.initialSession === id && info.explicitSession
  }, fixture.session), 'Expected fresh renderer in the original session')
  await capture('workbench-en')
  audit.step = 'en reopened appearance'
  await appearance()
  proof.reopenedAppearance = await observe('appearance', 'en', false, true)
  return proof
}

function launchFixture(app, folder) {
  const { values } = require('node:util').parseArgs({
    args: process.argv.slice(process.defaultApp ? 2 : 1),
    options: {
      workspace: { type: 'string' }, session: { type: 'string' },
      'ih-profile': { type: 'string' }, model: { type: 'string' },
    },
  })
  const { IH_CONFIG_DIR: cfg, IH_NEO_DESKTOP_HOME: profile, IH_NEO_HOME: state } = process.env
  check(path.isAbsolute(folder) && path.isAbsolute(values.workspace) &&
    path.dirname(path.resolve(values.workspace)) === path.dirname(path.resolve(folder)) &&
    /^[a-z][a-z0-9._ -]*$/i.test(path.basename(values.workspace)) &&
    values.session === sample.session && values['ih-profile'] === 'control' && values.model === 'book' &&
    !process.env.IH_NEO_BASE_URL, 'Expected the isolated locale-ui workspace and control/book launch')
  for (const [location, name] of [[profile, 'profile'], [state, 'state'], [cfg, 'settings']]) {
    check(path.resolve(location) === path.resolve(folder, name), 'Expected isolated ' + name)
    // The harness gives each case a new folder. Never open a previous profile or merge settings.
    require('node:fs').mkdirSync(location)
  }
  app.setPath('userData', profile)
  return { cfg, workspace: values.workspace }
}

async function run(app) {
  const { IH_NEO_QA_FOLDER: folder, IH_NEO_QA_SOURCE: root, IH_NEO_QA_MODE: mode } = process.env
  const audit = { step: 'launch', issues: new Set() }
  let peer
  function fail(error) {
    // Do not serialize Electron exceptions, file paths, model packets or the DOM.
    const type = [error?.name, error?.code].filter((v) => typeof v === 'string' && /^[A-Za-z_0-9]+$/.test(v))
    const line = error?.stack?.match(/locale-native\.cjs:(\d+):\d+/)?.[1]
    const reason = error instanceof Failure ? error.message : type.join(' ') + (line ? ' at line ' + line : '')
    audit.issues.add(audit.step + ' ' + (reason || 'unexpected error'))
  }
  try {
    check(['dev', 'portable'].includes(mode), 'Missing QA mode')
    const { cfg, workspace } = launchFixture(app, folder)
    const fixture = { ...sample, workspace: await fs.realpath(workspace) }
    const { startLocalModels } = await import(pathToFileURL(path.join(root, 'audit/local-model-server.mjs')))
    peer = await startLocalModels({
      usage: () => ({ prompt_tokens: 200, prompt_tokens_details: { cached_tokens: 120 }, completion_tokens: 7 }),
      handleTool({ body, protocol }) {
        const content = body.messages?.findLast((entry) => entry.role === 'user')?.content
        const text = Array.isArray(content) ? content.map((part) => part.text).join('') : content
        check(protocol === 'chat' && body.model === 'book' && text === fixture.question, 'Wrong model or input')
        return { text: fixture.reply }
      },
      onError: fail,
    })
    check(new URL(peer.baseUrl).hostname === '127.0.0.1', 'Expected loopback peer')
    const control = {
      displayName: fixture.provider,
      protocol: 'openai-completions',
      baseURL: peer.baseUrl,
      apiKeyEnv: 'QA_LOCALE_FIXTURE',
      models: [{ id: 'book', name: fixture.modelName, contextWindow: 32768 }],
    }
    const llm = { providers: { control }, defaultModel: { provider: 'control', model: 'book' } }
    await fs.writeFile(path.join(cfg, 'settings.json'), JSON.stringify({ llm }), { flag: 'wx' })
    await fs.writeFile(path.join(cfg, 'credentials.json'), JSON.stringify({
      refs: { QA_LOCALE_FIXTURE: 'synthetic-only' },
    }), { flag: 'wx' })

    const origin = new URL(peer.baseUrl).origin
    let loaded
    app.once('browser-window-created', (_, win) => {
      const web = win.webContents
      web.setBackgroundThrottling(false)
      web.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
        ({ url }, callback) => {
          const cancel = new URL(url).origin !== origin
          if (cancel) fail(new Failure('Unexpected external renderer request'))
          callback({ cancel })
        })
      web.on('did-fail-load', (_, code) => fail(new Failure('Page load failed ' + code)))
      web.on('render-process-gone', (_, e) => fail(new Failure('Renderer exited ' + e.reason)))
      web.once('did-finish-load', () => { loaded = win })
    })
    require(mode === 'portable' ? './src/main.cjs' : path.join(root, 'apps/desktop/src/main.cjs'))
    await wait(() => loaded, 'initial renderer', 25000)
    const proof = await verify(loaded, fixture, folder, audit)
    check(peer.calls.length === 1 && peer.calls[0] === 'chat', 'Expected exactly one loopback turn')
    proof.requests = peer.calls.length
    await peer.close()
    peer = undefined
    if (!audit.issues.size)
      await fs.writeFile(path.join(folder, 'verified.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' })
  } catch (error) {
    fail(error)
  } finally {
    if (peer) await peer.close().catch(fail)
    if (audit.issues.size)
      await fs.writeFile(path.join(folder, 'error.txt'), [...audit.issues].join('\n') + '\n', { flag: 'wx' })
  }
}

// Portable loads this probe via require(). A Node import exposes just the in-memory DOM check.
if (process.versions.electron) {
  const { app } = require('electron')
  run(app).then(() => app.quit(), () => {
    console.error('Locale UI audit could not write error.txt')
    app.exit(1)
  })
} else if (require.main === module) {
  throw new Error('Run the locale UI probe through the Electron workbench harness')
} else {
  module.exports = { inspect, sample, languages, names, pages, controls }
}
