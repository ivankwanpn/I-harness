import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { build, transform } from 'esbuild'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { localizeSource, rendererLanguage } from '../scripts/renderer-language.mjs'
import {
  COMPUTER_USE_CONTROL_EXTENSION_METADATA,
  COMPUTER_USE_EXTENSION_METADATA,
} from '@ih-neo/computer-use-runtime'

const app = fileURLToPath(new URL('../', import.meta.url))
const src = path.join(app, 'src')
const languages = ['zh-Hant', 'zh-Hans', 'en', 'zh-Hant']
const sideNames = { 'zh-Hant': '旁問', 'zh-Hans': '旁问', en: 'Side question' }

// The inline entry exercises localizeSource directly. Its imports go through the desktop plugin.
const fixture = `
  import { uiText, searchNames, useLanguage } from './ui-language.mjs'
  export { initializeLanguage, setLanguage, locale, preferenceKey } from './ui-language.mjs'
  export { Appearance } from './Appearance.jsx'
  export { CodingPlansSettings } from './ConnectionsSettings.jsx'
  export { ComputerUseConsent } from './ComputerUseConsent.jsx'
  export { InstalledExtensions } from './ExtensionSettings.jsx'
  export { ToolActivity, toolLabel } from './RecordedTool.jsx'
  export { useLanguage }
  export { UsageHighlights } from './UsageRequests.jsx'
  export { matchingSlash, slashCommands } from './SlashMenu.jsx'
  export { fields, amount, coverage } from './usage-display.mjs'
  export { usageCsv } from './usage-export.mjs'

  export const titles = Object.freeze({ '設定': '介面語言' })
  export const nouns = new Map([['file', '檔案'], ['session', '會話']])
  export const calendar = new Intl.DateTimeFormat('zh-Hant', { dateStyle: 'full', timeZone: 'UTC' })
  export function lookup(key) {
    switch (key) {
      case '設定': return titles['設定']
      default: return key === '檔案' ? nouns.get('file') : key
    }
  }
  export const names = () => searchNames('介面語言')
  export const edited = count => uiText('已編輯 {count} 個檔案', { count })
  export const caption = (file, status) => \`檔名 \${file} 訊息 \${status} 已完成\`
  export const skillDraft = file => '參考已審閱的技能文件 ' + file
  export const unknown = () => '  測試專用   未登錄詞條  '

  export function Preview({ value, file, draft, reply }) {
    useLanguage()
    return <section id="preview">
      <input aria-label="介面語言" readOnly value={value} />
      <code title="檔名">{file}</code>
      <textarea aria-label="訊息" readOnly value={draft} />
      <output>{reply}</output>
    </section>
  }
`

const missing = new Set()
let script, dom, ui, stop, root
beforeAll(async () => {
  const js = await transform(fixture, { loader: 'jsx', jsx: 'automatic', target: 'chrome130', charset: 'utf8' })
  const contents = localizeSource(js.code, 'fixture.mjs', missing)
  const { outputFiles } = await build({
    absWorkingDir: app,
    stdin: { contents, resolveDir: src },
    plugins: [rendererLanguage(app, missing)],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    external: ['react', 'react-dom', 'lucide-react'],
  })
  script = new Script(outputFiles[0].text)
})

beforeEach(() => {
  dom = new JSDOM('<main></main>', { url: 'http://127.0.0.1/' })
  const { window } = dom
  const module = {}
  // Reuse the compilation, with fresh language state, listeners and storage for each test.
  script.runInNewContext({
    module,
    require: createRequire(import.meta.url),
    window,
    document: window.document,
    localStorage: window.localStorage,
    crypto: window.crypto,
  })
  ui = module.exports
  stop = ui.initializeLanguage()
})

afterEach(async () => {
  try {
    if (root) await act(async () => root.unmount())
  } finally {
    root = undefined
    stop()
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

// Mount the actual JSX transformed by rendererLanguage, with the same locale subscription as Workbench.
async function mountLocalized(Component, props) {
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main'))
  function View() {
    ui.useLanguage()
    return React.createElement(Component, props)
  }
  await act(async () => root.render(React.createElement(View)))
}

test('refreshes recorded tool names without rewriting commands, tool IDs or output', async () => {
  const command = 'echo  "建立會話目標"\r\n\techo "{app} $&"'
  const output = '檢視工具定義'
  await mountLocalized(ui.ToolActivity, {
    name: 'run_command', args: { command }, expanded: true, resultReceived: true, output,
  })
  for (const [language, labels] of [
    ['en', ['Create session goal', 'Update session goal', 'View tool definition']],
    ['zh-Hans', ['创建会话目标', '更新会话目标', '查看工具定义']],
    ['zh-Hant', ['建立會話目標', '更新會話目標', '檢視工具定義']],
  ]) {
    await act(async () => ui.setLanguage(language))
    expect(['create_goal', 'update_goal', 'get_tool_details'].map(ui.toolLabel)).toEqual(labels)
    expect(ui.toolLabel('subagent')).toBe({ en: 'Start subagent', 'zh-Hans': '启动子智能体', 'zh-Hant': '啟動子代理' }[language])
    expect(ui.toolLabel('建立會話目標')).toBe('建立會話目標')
    const block = document.querySelector('.neo-recorded-shell-command')
    expect(block.querySelector('[aria-hidden=true]').textContent).toBe('$ ')
    expect(block.lastChild.textContent).toBe(command)
    expect(document.querySelector('.neo-recorded-shell-output').textContent).toBe(output)
  }
})

test.each(['read', 'control', 'system-input'])('localizes live %s consent without replaying or widening it', async (mode) => {
  const system = mode === 'system-input'
  const name = '設定 {app} $& <Demo> ' + 'x'.repeat(260)
  const path = 'C:\\檔案\\' + 'y'.repeat(260) + '\\應用程式.exe'
  const item = { kind: system ? mode : 'application', mode, requestId: 'r', sessionId: 's', name, executablePaths: [path] }
  const bridge = { onEvent: () => () => {}, request: vi.fn(async () => ({ items: [item] })) }
  await mountLocalized(ui.ComputerUseConsent, { bridge })
  const dialog = document.querySelector('dialog')
  const options = () => [...dialog.querySelectorAll('button')].map((b) => b.textContent)
  const copy = () => dialog.textContent.replaceAll(name, '').replaceAll(path, '')
  await act(async () => ui.setLanguage('en'))
  expect(dialog.getAttribute('aria-label')).toBe('Computer use approval')
  expect(copy()).not.toMatch(/\p{Script=Han}/u)
  expect(options()).toEqual(system
    ? ['Allow for this session', 'Deny', 'Cancel']
    : ['Allow for this session', 'Always allow this app', 'Deny', 'Always deny this app', 'Cancel'])
  if (system) {
    expect(copy()).toContain('waits until you stop using the mouse and keyboard')
    expect(copy()).toContain('cannot be saved permanently')
  } else {
    expect(dialog.querySelector('h3').textContent).toBe(`Allow the model to ${mode === 'control' ? 'read and control' : 'read'} “${name}”?`)
    expect(dialog.querySelector('dd code').textContent).toBe(path)
    expect(copy()).toContain('send screenshots to the model. Screenshots may contain sensitive information.')
    expect(copy()).toContain('takes precedence over any approval')
    expect(copy()).toContain(mode === 'control' ? 'separate system input consent' : 'cannot click, type')
  }
  if (mode !== 'read') expect(copy()).not.toContain('confirm each action')
  await act(async () => ui.setLanguage('zh-Hans'))
  expect(dialog.getAttribute('aria-label')).toBe('电脑使用权限审批')
  expect(copy()).not.toMatch(/[電腦會權讀圖檔傳鍵應執無儲許認]/u)
  expect(options()).toEqual(system
    ? ['仅本次会话允许', '拒绝', '取消']
    : ['仅本次会话允许', '始终允许此应用', '拒绝', '始终拒绝此应用', '取消'])
  if (system) {
    expect(copy()).toContain('控制鼠标和键盘')
    expect(copy()).toContain('停止使用鼠标和键盘')
  } else {
    expect(dialog.querySelector('h3').textContent).toBe(`允许模型${mode === 'control' ? '读取并控制' : '读取'}“${name}”吗？`)
    expect(dialog.querySelector('dd code').textContent).toBe(path)
    expect(copy()).toContain('将截图发送给模型')
    expect(copy()).toContain(mode === 'control' ? '与只读观察分开保存' : '模型仍不能点击')
  }
  await act(async () => dialog.querySelector('button').click())
  expect(bridge.request.mock.calls).toEqual([
    ['computer-use/pending'],
    ['computer-use/answer', { requestId: 'r', sessionId: 's', decision: system ? 'granted' : 'allow' }],
  ])
})

test('localizes retry and stale-request errors even when the language changes after failure', async () => {
  const item = { requestId: 'r', sessionId: 's', kind: 'system-input' }
  const request = vi.fn()
    .mockRejectedValueOnce(Error('offline'))
    .mockResolvedValueOnce({ items: [item] })
    .mockRejectedValueOnce(Error())
    .mockResolvedValueOnce({ items: [item] })
    .mockRejectedValueOnce(Error('COMPUTER_USE_REQUEST_UNKNOWN · This computer-use request is no longer pending.'))
    .mockResolvedValueOnce({ items: [] })
  const alert = () => document.querySelector('[role=alert]').textContent
  ui.setLanguage('en')
  await mountLocalized(ui.ComputerUseConsent, { bridge: { request, onEvent: () => () => {} } })
  expect(alert()).toContain('Could not load pending computer use requests.')
  await act(async () => document.querySelector('[role=alert] button').click())
  const cancel = () => act(async () => document.querySelector('footer button:last-child').click())
  await cancel()
  expect(alert()).toBe('Could not submit your decision. Try again.')
  await act(async () => ui.setLanguage('zh-Hans'))
  expect(alert()).toBe('无法提交此决定，请重试。')
  expect(request).toHaveBeenCalledTimes(4)
  await cancel()
  expect(document.querySelector('dialog')).toBeNull()
  expect(alert()).toContain('此电脑使用请求已不再等待批准。')
  expect(request.mock.calls.filter(([method]) => method === 'computer-use/answer').map(([, p]) => p.decision))
    .toEqual(['dismissed', 'dismissed'])
})

test('localizes both installed-list failures and distinct retries without replaying reads', async () => {
  const tools = Promise.withResolvers()
  const skills = Promise.withResolvers()
  const detail = '建立會話目標 <fixture> ' + 'x'.repeat(500)
  const request = vi.fn(async (method) => {
    if (method === 'extensions/scripts') return { entries: [] }
    if (method === 'extensions/list') return tools.promise
    if (method === 'market/installed') return skills.promise
    throw Error(method)
  })
  const texts = (selector) => [...document.querySelectorAll(selector)].map((node) => node.textContent)
  await mountLocalized(ui.InstalledExtensions, { bridge: { request, onEvent: () => () => {} } })
  await act(async () => ui.setLanguage('en'))
  expect(texts('[role=status]')).toEqual(['Loading workspace tools…', 'Loading imported marketplace skills…'])
  await act(async () => {
    tools.reject(Error(detail))
    skills.reject(null)
  })
  for (const [language, failures, retries, summary] of [
    ['en', ['Couldn’t load workspace tools.', 'Couldn’t load imported marketplace skills.'],
      ['Retry loading workspace tools', 'Retry loading marketplace skills'], 'Error details'],
    ['zh-Hans', ['无法加载工作区工具。', '无法加载从市场导入的技能。'],
      ['重试加载工作区工具', '重试加载市场技能'], '错误详情'],
    ['zh-Hant', ['無法載入工作區工具。', '無法載入已匯入的市集技能。'],
      ['重試載入工作區工具', '重試載入市集技能'], '錯誤詳情'],
  ]) {
    await act(async () => ui.setLanguage(language))
    expect(texts('[role=alert] span')).toEqual(failures)
    expect(texts('[role=alert] button')).toEqual(retries)
    expect(texts('[role=alert] summary')).toEqual([summary])
    const details = document.querySelector('[role=alert] details')
    expect(details.open).toBe(false)
    expect(details.textContent).toContain(detail)
  }
  expect(request).toHaveBeenCalledTimes(3)
})

test('uses the runtime computer-use labels and descriptions, not translations of arbitrary extension text', async () => {
  const entries = [
    { ...COMPUTER_USE_EXTENSION_METADATA, enabled: true, kind: 'optional' },
    { ...COMPUTER_USE_CONTROL_EXTENSION_METADATA, enabled: false, kind: 'optional' },
    { id: 'custom', label: 'custom', description: '建立會話目標', enabled: false, kind: 'optional' },
  ]
  const request = vi.fn(async (method, params) => {
    if (method === 'extensions/scripts') return { revision: 0, entries: [] }
    if (method === 'market/installed') return []
    if (method === 'extensions/list') return { entries, snapshot: { revision: 3 } }
    if (method === 'extensions/change') {
      const code = params.bundleId === 'computer-use-control' ? 'DEPENDENCY_DISABLED' : 'REQUIRED_BY_ENABLED'
      throw Error('EXTENSION_CHANGE_' + code + ' · 擴充選擇未更新')
    }
    throw Error(method)
  })
  await mountLocalized(ui.InstalledExtensions, { bridge: { request, onEvent: () => () => {} } })
  const [read, control, custom] = document.querySelectorAll('.neo-setting-row input')
  const note = (input) => document.getElementById(input.getAttribute('aria-describedby')).textContent
  await act(async () => ui.setLanguage('en'))
  expect(read.getAttribute('aria-label')).toBe('Computer use · Read-only observation and screenshots')
  expect(control.getAttribute('aria-label')).toBe('Computer use · Controlled actions')
  expect(note(read)).toContain('Screenshots may contain sensitive information.')
  expect(note(read)).toContain(' · Enabled')
  expect(note(control)).toContain(' · Not enabled')
  expect(note(control)).toContain('“Ask before writing or executing”')
  expect(note(control)).toContain('Each action still needs confirmation.')
  expect(note(control)).not.toMatch(/ask-changes|scoped/)
  expect(note(read) + note(control)).not.toMatch(/\p{Script=Han}/u)
  expect(note(custom)).toBe('建立會話目標 · Not enabled')
  await act(async () => control.click())
  expect(document.querySelector('[role=alert]').textContent).toContain('Enable “Computer use · Read-only')
  await act(async () => ui.setLanguage('zh-Hans'))
  expect(document.querySelector('[role=alert]').textContent).toContain('请先启用')
  expect(read.getAttribute('aria-label')).toBe('电脑使用 · 只读观察与截图')
  expect(control.getAttribute('aria-label')).toBe('电脑使用 · 受控操作')
  expect(note(read)).toContain('将窗口截图发送给模型')
  expect(note(control)).toContain('使用鼠标和键盘')
  expect(note(control)).toContain('尚未启用')
  expect(note(control)).toContain('每次操作仍需确认')
  expect(note(control)).not.toMatch(/ask-changes|scoped/)
  await act(async () => read.click())
  expect(document.querySelector('[role=alert]').textContent).toContain('请先停用“电脑使用 · 受控操作”')
  expect(request.mock.calls.filter(([method]) => method === 'extensions/change').map(([, p]) => [p.bundleId, p.action]))
    .toEqual([['computer-use-control', 'enable'], ['computer-use', 'disable']])
})

test('switches device sign-in instructions without repeating requests or translating the code', async () => {
  const { window } = dom
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main'))
  const bridge = {
    onEvent: () => () => {},
    request: vi.fn(async (kind) => {
      if (kind === 'coding-plans/read') return { status: 'pending', login: { code: 'TEST-ONLY' } }
      return kind === 'coding-plans/open-login'
    }),
  }
  function Settings() {
    ui.useLanguage()
    return React.createElement(ui.CodingPlansSettings, { bridge })
  }
  await act(async () => root.render(React.createElement(Settings)))
  await act(async () => document.querySelector('.neo-plan-login .neo-pref-primary').click())
  for (const [language, notice, action] of [
    ['en', 'Browser open requested', 'Reopen authorization page'],
    ['zh-Hans', '已请求系统打开浏览器', '重新打开授权页面'],
    ['zh-Hant', '已請求系統開啟瀏覽器', '重新開啟授權頁'],
  ]) {
    await act(async () => ui.setLanguage(language))
    const login = document.querySelector('.neo-plan-login')
    expect(login.textContent).toContain(notice)
    expect(login.textContent).toContain(action)
    expect(login.textContent).toContain('https://auth.openai.com/codex/device')
    expect(login.querySelector('code').textContent).toBe('TEST-ONLY')
  }
  expect(bridge.request.mock.calls).toEqual([['coding-plans/read'], ['coding-plans/open-login']])
})

test('refreshes display tables, templates and counts without translating keys or substitutions', () => {
  const file = '設定 {count} $&.md'
  const cases = {
    'zh-Hant': ['介面語言', '檔案', '會話', `檔名 ${file} 訊息 設定 已完成`, '已編輯 1 個檔案'],
    'zh-Hans': ['界面语言', '文件', '会话', `文件名 ${file} 消息 設定 已完成`, '已编辑 1 个文件'],
    en: ['Interface language', 'Files', 'Session', `File name ${file} Message 設定 Completed`, 'Edited 1 file'],
  }
  for (const lang of languages) {
    ui.setLanguage(lang)
    const [title, files, session, caption, edited] = cases[lang]
    expect(ui.titles).toEqual({ 設定: title })
    expect(ui.lookup('設定')).toBe(title)
    expect(ui.lookup('檔案')).toBe(files)
    expect(ui.nouns.get('session')).toBe(session)
    expect(ui.names()).toBe('介面語言 界面语言 Interface language')
    expect(ui.caption(file, '設定')).toBe(caption)
    expect(ui.skillDraft(file)).toBe(`參考已審閱的技能文件 ${file}`)
    expect(ui.edited(1)).toBe(edited)
  }
  ui.setLanguage('en')
  expect([0, '1', 2].map(ui.edited)).toEqual(['Edited 0 files', 'Edited 1 file', 'Edited 2 files'])
})

test('refreshes a module-level date formatter on storage changes and falls back for an unknown locale', () => {
  const { window } = dom
  const date = new Date('2026-03-07T12:34:56Z')
  const key = ui.preferenceKey
  const preferences = [
    ['en-GB', 'en'],
    ['zh-CN', 'zh-Hans'],
    ['unknown', 'zh-Hant'],
  ]
  for (const [value, lang] of preferences) {
    window.localStorage.setItem(key, value)
    window.dispatchEvent(new window.StorageEvent('storage', { key, newValue: value }))
    expect(ui.locale()).toBe(lang)
    expect(ui.calendar.resolvedOptions().locale).toBe(lang)
    expect(ui.calendar.format(date)).toBe(date.toLocaleDateString(lang, { dateStyle: 'full', timeZone: 'UTC' }))
  }
})

test('reports a missing label in normalized form but renders the original spacing', () => {
  expect(missing).toEqual(new Set(['測試專用 未登錄詞條']))
  ui.setLanguage('en')
  expect(ui.unknown()).toBe('  測試專用   未登錄詞條  ')
})

test('prioritizes command IDs over matches inside translated names', () => {
  const ids = () => ui.slashCommands.map(([id]) => id)
  const original = ids()
  const first = (text) => ui.matchingSlash(text, text.length, text.length)[0]
  const prefixes = [
    ['/que', 'queue'],
    ['/st', 'steer'],
    ['/u', 'usage'],
  ]
  for (const lang of languages) {
    ui.setLanguage(lang)
    expect(ids()).toEqual(original)
    for (const [query, id] of prefixes) {
      expect(first(query)?.[0], lang + ' ' + query).toBe(id)
    }
    const query = lang === 'en' ? '/side' : '/' + sideNames[lang]
    expect(first(query)?.slice(0, 2)).toEqual(['btw', sideNames[lang]])
    if (lang === 'en') expect(first('/Side')?.[0]).toBe('btw')
  }
})

test('localizes usage labels and coverage while the entire CSV stays identical', () => {
  const usage = { attempts: 2, knownInputTokens: 8, inputReports: 1, comparableAttempts: 1, cacheHitRate: 0.25 }
  const rows = [{ source: { profile: '設定', protocol: '測試', model: '會話' }, usage, prices: [] }]
  const csv = () => ui.usageCsv(rows, 'models', { filter: {} })
  const original = csv()
  expect(original).toContain('\ufeff"分組","供應商設定","協議","模型"')
  expect(original).toContain('\r\n"模型","設定","測試","會話"')
  const inputs = { 'zh-Hant': '輸入', 'zh-Hans': '输入', en: 'Input' }
  for (const lang of languages) {
    ui.setLanguage(lang)
    expect(ui.fields.input).toEqual([inputs[lang], 'knownInputTokens', 'inputReports'])
    expect(ui.amount(usage, 'input')).toBe('8')
    expect(ui.coverage(usage, 'input')).toBe(lang === 'en' ? '1 of 2 attempts' : '1／2 次')
    expect(csv()).toBe(original)
  }
})

test('changes the mounted settings and receipt date while keeping user and model text verbatim', async () => {
  const { window } = dom
  const { document, localStorage } = window
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main'))
  const data = { value: '設定', file: '檔案', draft: '會話', reply: '介面語言' }
  const at = '2026-03-07T20:34:56Z'
  const row = {
    digest: 'fixture',
    sessionId: 's',
    at,
    model: '設定',
    profile: '會話',
    protocol: '測試',
    purpose: 'aside',
    attempts: 1,
    cacheMissReports: 1,
    cacheMissTokens: 20,
  }
  const report = {
    timeZone: 'Asia/Hong_Kong',
    sessionOptions: [{ sessionId: 's', title: '工作區' }],
    highestMisses: [row],
  }
  const clock = {
    timeZone: report.timeZone,
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }
  await act(async () => {
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(ui.Appearance),
        React.createElement(ui.Preview, data),
        React.createElement(ui.UsageHighlights, { report }),
      ),
    )
  })

  const find = (selector) => document.querySelector(selector)
  const preview = (selector) => find('#preview ' + selector)
  const input = preview('input')
  const titles = { 'zh-Hant': '介面語言', 'zh-Hans': '界面语言', en: 'Interface language' }
  const fileNames = { 'zh-Hant': '檔名', 'zh-Hans': '文件名', en: 'File name' }
  for (const lang of languages) {
    const button = find(`button[lang="${lang}"]`)
    await act(async () => button.click())
    expect(document.documentElement.lang).toBe(lang)
    expect(localStorage.getItem(ui.preferenceKey)).toBe(lang)
    expect(button.getAttribute('aria-pressed')).toBe('true')
    expect(find('h4').textContent).toBe(titles[lang])
    expect(preview('input')).toBe(input)
    expect(input.getAttribute('aria-label')).toBe(titles[lang])
    expect(input.value).toBe(data.value)
    expect(preview('code').title).toBe(fileNames[lang])
    expect(preview('code').textContent).toBe(data.file)
    expect(preview('textarea').value).toBe(data.draft)
    expect(preview('output').textContent).toBe(data.reply)
    const time = find('time')
    const receipt = time.closest('button')
    expect(receipt.querySelector('strong').textContent).toBe('設定 · 會話')
    expect(receipt.querySelector('small').textContent).toBe(`測試 · ${sideNames[lang]} · 工作區`)
    expect(time.dateTime).toBe(at)
    expect(time.textContent).toBe(new Date(at).toLocaleString(lang, clock))
  }
})
