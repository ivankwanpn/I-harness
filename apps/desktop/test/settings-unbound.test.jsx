import { JSDOM } from 'jsdom'
import { createRequire } from 'node:module'
import React, { act, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { WorkbenchSettings } from '../src/WorkbenchSettings.jsx'

vi.mock('../build/retained.mjs', () => ({ listenForegroundEscape: () => () => {} }))

const build = { source: { version: '1.2.3-test' } }
const home = { mode: 'home', workspace: null, windowId: 'home', build }
const workspace = { workspace: '/fixture/current', sessionScope: 'current', build }
const other = { id: 'other', path: '/fixture/other', project: null }
const view = { sessionId: 'current-chat', proposal: true, writable: true }
const prices = { priceList: { revision: 0, catalog: [] }, priceStamp: 'empty' }
const workspaceReads = {
  'teammates/mode/read': { enabled: false, eligible: true },
  'ptc/mode/read': { enabled: false, eligible: true, readOnly: true },
  'settings/question-wait': { revision: 1, idleMinutes: 5 },
  'settings/subagent-capacity': { revision: 0, maxActiveSubagents: 8 },
  'settings/role-models': { revision: 1, shared: null, byRole: {} },
  'settings/reviewer': { revision: 1, reviewer: null },
  models: { choices: [] },
  'extensions/list': { entries: [] },
  'extensions/scripts': { revision: 0, entries: [] },
  'market/installed': [],
  'automations/list': [],
  'usage/cache-comparison': { revision: 0, enabled: false },
  'usage/overview': {
    ...prices,
    period: 7,
    timeZone: 'UTC',
    filter: { from: '2026-01-01', through: '2026-01-07' },
    usage: { attempts: 0, comparableAttempts: 0, models: [] },
    modelWork: { receipts: 0, unconfirmed: 0 },
    sessions: [],
    sessionOptions: [],
    days: [],
    providers: [],
    routes: [],
  },
}
const pages = {
  general: '一般',
  appearance: '外觀與主題',
  projects: '專案與工作區',
  providers: '供應商與模型',
  'coding-plans': 'Coding Plan 訂閱',
  usage: '用量統計',
  agents: '代理偏好',
  extensions: '擴充管理',
  automations: '排程與自動化',
  about: '關於 I-Harness',
}

let dom, root
beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>', { url: 'https://settings.test/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  vi.stubGlobal('Event', dom.window.Event)
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.getElementById('app'))
})

afterEach(async () => {
  try {
    await act(async () => root?.unmount())
  } finally {
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

async function mount(initial = 'about', info = home, { folders = [], handlers = {} } = {}) {
  const nav = {
    state: { revision: folders.length ? 'r1' : null, projects: [], folders },
    open: vi.fn(),
    edit: vi.fn(),
    register: vi.fn(),
    pickConversation: vi.fn(),
    compose: vi.fn(),
    pickSources: vi.fn(),
    saveProject: vi.fn(),
    discard: vi.fn(),
  }
  const unexpected = []
  const bridge = {
    onEvent: () => () => {},
    request: vi.fn(async (method, params) => {
      if (Object.hasOwn(handlers, method)) return handlers[method](params)
      if (info.sessionScope && Object.hasOwn(workspaceReads, method)) {
        if (method === 'usage/overview' && params.release) return true
        return workspaceReads[method]
      }
      if (params === undefined) {
        if (method === 'settings/prices') return prices
        if (method === 'settings/providers')
          return {
            protocols: ['openai-responses'],
            rows: [{ id: 'fixture', name: 'Fixture API', protocol: 'openai-responses', configured: true }],
          }
        if (method === 'coding-plans/read')
          return {
            provider: 'openai-codex',
            status: 'connected',
            label: 'Fixture Plan',
            windows: [],
            models: [],
          }
      }
      unexpected.push(method)
      throw Error('Unexpected settings request ' + method)
    }),
  }
  // Pages may handle a rejected request themselves. Include cleanup calls in the check.
  onTestFinished(() => {
    expect(unexpected).toEqual([])
    for (const action of [
      'open',
      'edit',
      'register',
      'pickConversation',
      'compose',
      'pickSources',
      'saveProject',
    ])
      expect(nav[action], action).not.toHaveBeenCalled()
  })
  const navigate = vi.fn()
  function Settings() {
    const [section, setSection] = useState(initial)
    const [sort, setSort] = useState('recent')
    return (
      <WorkbenchSettings
        bridge={bridge}
        info={info}
        nav={nav}
        view={info.sessionScope ? view : null}
        section={section}
        navigate={(key) => {
          navigate(key)
          setSection(key)
        }}
        sort={sort}
        setSort={setSort}
      />
    )
  }
  await act(async () => root.render(<Settings />))
  return { navigate, request: bridge.request, discard: nav.discard }
}

const named = (label, scope = document) => scope.querySelector('[aria-label="' + label + '"]')
const menu = () => [...named('設定分類').querySelectorAll('button')]
const narrow = () => named('切換設定頁面')
const text = (el) => el.textContent.trim()
const button = (label, scope = document) =>
  [...scope.querySelectorAll('button')].find((el) => (el.ariaLabel ?? text(el)) === label)

async function click(el) {
  expect(el).toBeDefined()
  expect(el.disabled).toBe(false)
  await act(async () => el.click())
}

function change(el, value) {
  expect(el.disabled).toBe(false)
  return act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value)
    el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
}

function panel(key) {
  const title = pages[key]
  const section = document.querySelector('section[aria-label="' + title + '"]')
  const heading = section?.querySelector('h1, h2, h3, [role="heading"]')
  expect(heading?.textContent, key).toBe(key === 'projects' ? '專案' : title)
  if (key === 'projects') expect(heading.tagName).toBe('H1')
  return section
}

function expectPage(key) {
  expect(
    menu()
      .filter((el) => el.ariaCurrent === 'page')
      .map(text),
  ).toEqual([pages[key]])
  expect(narrow().value).toBe(key)
  const section = panel(key)
  expect(section.dataset.settingsPage).toBe(key)
  expect(section.querySelector('[role="alert"]')).toBeNull()
  expect(section.querySelector('[aria-label^="核準模式"]')).toBeNull()
  expect(text(section)).not.toMatch(/會話的操作範圍|本會話已記住的核準|允許後續訊息編輯此提案/)
  return section
}

function expectScope(section) {
  const controls = [...section.querySelectorAll('select, button, [role="combobox"]')]
  const names = controls.map((el) => el.ariaLabel || el.labels?.[0]?.textContent || text(el))
  expect(names).toContainEqual(expect.stringMatching(/工作區|資料夾|設定範圍|目標會話/))
}

async function search(term, key) {
  const input = named('搜尋設定')
  await change(input, term)
  expect(menu().map(text), term).toEqual([pages[key]])
  await act(async () => {
    input.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }))
  })
  expect(named('搜尋設定').value).toBe('')
  return expectPage(key)
}

describe.each([
  ['home', home],
  ['an open workspace', workspace],
])('settings from %s', (_, info) => {
  it('opens all settings pages in menu order without choosing a folder', async () => {
    await mount('about', info)
    expect(menu().map(text)).toEqual(Object.values(pages))
    for (const [key, title] of Object.entries(pages)) {
      await click(menu().find((el) => text(el) === title))
      expectPage(key)
    }
  })

  it('opens the same settings pages in order from the narrow selector', async () => {
    await mount('about', info)
    const options = [...narrow().options].map((el) => [el.value, text(el)])
    expect(options).toEqual(Object.entries(pages))
    for (const key of Object.keys(pages)) {
      expect([...narrow().options].find((el) => el.value === key).disabled).toBe(false)
      await change(narrow(), key)
      expectPage(key)
    }
  })

  it.each(Object.entries(pages))('finds and opens %s by title', async (key, title) => {
    const { navigate } = await mount(key === 'about' ? 'appearance' : 'about', info)
    await search(title, key)
    expect(navigate.mock.calls).toStrictEqual([[key]])
  })

  it('finds the review model in Agent preferences and has no execution permissions destination', async () => {
    const { navigate, request } = await mount('about', info)
    const input = named('搜尋設定')
    await change(input, '執行權限')
    expect(menu()).toEqual([])
    await act(async () => {
      input.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }))
    })
    expect(navigate).not.toHaveBeenCalled()
    const section = await search('代審模型', 'agents')
    expect(navigate.mock.calls).toStrictEqual([['agents']])
    expectScope(section)
    expect(text(section)).toContain('代審模型')
    if (info.sessionScope) {
      expect(request).toHaveBeenCalledWith('settings/reviewer')
      expect(button('儲存代審模型', section).disabled).toBe(true)
    } else {
      expect(request).not.toHaveBeenCalled()
      expect(button('儲存代審模型', section)).toBeUndefined()
      expect(button('選擇資料夾', section).disabled).toBe(false)
    }
  })

  it('opens the project editor and cancels without assigning a current folder', async () => {
    const { discard, request } = await mount('projects', info)
    const section = expectPage('projects')
    expect(named('搜尋專案', section).disabled).toBe(false)
    expect(named('切換工作區', section)).toBeNull()
    expect(text(section)).toContain('建立專案來整理對話和來源資料夾')
    await click(button('建立', section))
    const editor = document.querySelector('dialog[open]')
    expect(text(editor.querySelector('h2'))).toBe('建立專案')
    expect(editor.querySelector('input').value).toBe('')
    expect(editor.querySelector('[aria-label^="移除資料夾 "]')).toBeNull()
    expect(button('新增資料夾', editor).disabled).toBe(false)
    expect(button('建立專案', editor).disabled).toBe(true)
    await change(editor.querySelector('input'), '新專案')
    expect(button('建立專案', editor).disabled).toBe(false)
    await click(button('取消', editor))
    expect(document.querySelector('dialog')).toBeNull()
    expect(discard.mock.calls).toStrictEqual([[expect.stringMatching(/\S/)]])
    expect(request).not.toHaveBeenCalled()
  })
})

it.each(['同時執行的子代理數', '并发', 'Concurrent subagents', 'subagent limit'])(
  'finds the workspace subagent limit when searching for %s', async term => {
    let revealed
    window.HTMLElement.prototype.scrollIntoView = function () { revealed = this }
    await mount('about', workspace)
    const section = await search(term, 'agents')
    expect(section.contains(revealed)).toBe(true)
    expect(revealed.querySelector('input').value).toBe('8')
  },
)

it.each(['代審模型', '代审模型', 'Review model', '代我核准'])(
  'reveals the review model group in Agent preferences when searching for %s',
  async (term) => {
    let revealed
    window.HTMLElement.prototype.scrollIntoView = function () {
      revealed = this
    }
    await mount('about', workspace)
    const section = await search(term, 'agents')
    expect(section.contains(revealed)).toBe(true)
    expect(revealed.querySelector('h4').textContent).toBe('代審模型')
    expect(button('儲存代審模型', revealed)).toBeDefined()
  },
)

it.each([
  ['MCP', 'extensions', 'mcp'],
  ['LSP', 'extensions', 'language'],
  ['角色', 'agents', 'agents'],
])('keeps the %s destination while waiting for a settings target', async (term, key, destination) => {
  const { navigate } = await mount()
  const section = await search(term, key)
  expect(navigate.mock.calls).toEqual([[destination]])
  expectScope(section)
})

it('renders device settings and local connection data without a session', async () => {
  await mount('about', { ...home, build: { source: { version: '1.2.3-test' } } })
  expect(text(panel('about'))).toContain('1.2.3-test')
  await change(narrow(), 'appearance')
  expect(named('工作台配色', panel('appearance')).querySelector('button:enabled')).not.toBeNull()
  await change(narrow(), 'providers')
  expect(text(panel('providers'))).toContain('Fixture API')
  await change(narrow(), 'coding-plans')
  expect(text(panel('coding-plans'))).toContain('Fixture Plan')
})

it('keeps send and sort choices across page changes before selecting a workspace', async () => {
  await mount('general')
  const send = () => named('回合進行中按送出', panel('general'))
  const sort = () => named('側欄會話順序', panel('general'))
  expect(send().value).toBe('queue')
  expect(sort().value).toBe('recent')
  await change(send(), 'steer')
  await change(sort(), 'name')
  expect(send().value).toBe('steer')
  expect(sort().value).toBe('name')
  await change(narrow(), 'about')
  panel('about')
  await change(narrow(), 'general')
  expect(send().value).toBe('steer')
  expect(sort().value).toBe('name')
})

it.each(['agents', 'usage', 'extensions', 'automations'])(
  'offers a settings target on %s without starting workspace services',
  async (key) => {
    await mount(key)
    expectScope(panel(key))
    await act(async () => window.dispatchEvent(new window.Event('focus')))
  },
)

it('saves device prices before any workspace or conversation has been selected', async () => {
  const save = vi.fn()
  const { request } = await mount('usage', home, { handlers: { 'usage/save-prices': save } })
  await click(button('編輯模型價目'))
  await change(named('模型名稱'), 'fixture')
  await change(named('協議名稱'), 'openai-responses')
  await change(named('一般輸入'), '2.5')
  expect(save).not.toHaveBeenCalled()
  await click(button('儲存價目'))
  expect(save.mock.calls).toStrictEqual([
    [
      {
        revision: 0,
        priceStamp: 'empty',
        catalog: [
          {
            profile: null,
            model: 'fixture',
            protocol: 'openai-responses',
            billing: 'api',
            rates: { currency: 'USD', input: 2.5 },
          },
        ],
      },
    ],
  ])
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    'settings/prices',
    'usage/save-prices',
    'settings/prices',
  ])
  expect(button('編輯模型價目').disabled).toBe(false)
})

const target = { opened: true, token: 'settings-only', sessionScope: other.id, workspace: other.path }

it('routes the shared limit only through an explicitly selected workspace', async () => {
  const { desktopRequestKinds, homeRequestKinds } = createRequire(import.meta.url)('../src/desktop-requests.cjs')
  for (const kind of ['settings/subagent-capacity', 'settings/save-subagent-capacity']) {
    expect(desktopRequestKinds.filter(item => item === kind)).toHaveLength(1)
    expect(homeRequestKinds).not.toContain(kind)
  }
  const scoped = vi.fn(({ kind }) => kind === 'settings/save-subagent-capacity'
    ? { revision: 1, maxActiveSubagents: 3 } : workspaceReads[kind])
  const { request } = await mount('agents', home, {
    folders: [other], handlers: {
      'settings/choose-folder': () => target, 'settings/for-folder': scoped, 'settings/unbind': () => true,
    },
  })
  expect(named('同時執行的子代理數')).toBeNull()
  expect(request).not.toHaveBeenCalled()
  await change(named('切換工作區'), other.id)
  const field = named('同時執行的子代理數')
  expect(field.value).toBe('8')
  await change(field, '3')
  await act(async () => field.form.requestSubmit())
  expect(scoped).toHaveBeenLastCalledWith({
    token: target.token, kind: 'settings/save-subagent-capacity', params: { revision: 0, maxActiveSubagents: 3 },
  })
  expect(field.value).toBe('3')
  expect(scoped.mock.calls.every(([params]) => params.token === target.token)).toBe(true)
})

it('waits for an explicit target after picker cancellation, then writes only through that target', async () => {
  const choose = vi.fn().mockResolvedValueOnce({ opened: false }).mockResolvedValueOnce(target)
  const scoped = vi.fn(({ kind }) =>
    kind === 'settings/save-question-wait' ? { revision: 2, idleMinutes: 10 } : workspaceReads[kind],
  )
  const release = vi.fn()
  const { request } = await mount('agents', home, {
    folders: [other],
    handlers: { 'settings/choose-folder': choose, 'settings/for-folder': scoped, 'settings/unbind': release },
  })
  expect(named('切換工作區').value).toBe('')
  expect(named('問題無人回答時')).toBeNull()
  expect(request).not.toHaveBeenCalled()
  await click(button('其他資料夾'))
  expect(choose.mock.calls).toStrictEqual([[{}]])
  expect(scoped).not.toHaveBeenCalled()
  expect(named('切換工作區').value).toBe('')
  expect(named('問題無人回答時')).toBeNull()
  await change(named('切換工作區'), other.id)
  expect(choose.mock.calls).toStrictEqual([[{}], [{ folderId: other.id }]])
  expect(named('切換工作區').title).toBe(other.path)
  expect(named('問題無人回答時').value).toBe('5')
  await change(named('問題無人回答時'), '10')
  expect(named('問題無人回答時').value).toBe('10')
  expect(scoped.mock.calls.map(([p]) => p.kind).sort()).toEqual([
    'models',
    'settings/question-wait',
    'settings/reviewer',
    'settings/role-models',
    'settings/save-question-wait',
    'settings/subagent-capacity',
  ])
  for (const [p] of scoped.mock.calls) expect(p.token).toBe(target.token)
  expect(scoped).toHaveBeenLastCalledWith({
    token: target.token,
    kind: 'settings/save-question-wait',
    params: { revision: 1, idleMinutes: 10 },
  })
  await change(named('切換工作區'), '')
  expect(release.mock.calls).toStrictEqual([[{ token: target.token }]])
  expect(named('問題無人回答時')).toBeNull()
  expect(button('儲存代審模型')).toBeUndefined()
  await change(narrow(), 'general')
  expect(named('回合進行中按送出').disabled).toBe(false)
})

it('reads and saves the reviewer only for the chosen workspace without borrowing the current chat', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
  const original = { profile: 'other', model: 'original' }
  const selection = { profile: 'other', model: 'replacement' }
  const forFolder = (kind, params) => ['settings/for-folder', { token: target.token, kind, params }]
  const scoped = ({ kind }) => {
    if (kind === 'models') return { choices: [original, selection] }
    if (kind === 'settings/reviewer') return { revision: 7, reviewer: { selection: original } }
    if (kind === 'settings/save-reviewer') return { revision: 8, reviewer: { selection } }
    return workspaceReads[kind]
  }
  const release = vi.fn()
  const { request } = await mount('agents', workspace, {
    folders: [other],
    handlers: {
      'settings/choose-folder': () => target,
      'settings/for-folder': scoped,
      'settings/unbind': release,
    },
  })
  expect(named('切換工作區').value).toBe(workspace.sessionScope)
  expect(request).toHaveBeenCalledWith('settings/reviewer')
  expect(button('儲存代審模型', expectPage('agents')).disabled).toBe(true)
  const before = request.mock.calls.length
  await change(named('切換工作區'), other.id)
  expect(named('切換工作區').value).toBe(other.id)
  expect(expectPage('agents').querySelector('input[type="checkbox"]')).toBeNull()
  await click(button('工作模型 · original'))
  await click(button('replacement · other'))
  expect(request.mock.calls.slice(before)).toStrictEqual([
    ['settings/choose-folder', { folderId: other.id }],
    forFolder('settings/question-wait'),
    forFolder('settings/subagent-capacity'),
    forFolder('settings/role-models'),
    forFolder('settings/reviewer'),
    forFolder('models', { refresh: false }),
  ])
  const afterPick = request.mock.calls.length
  await click(button('儲存代審模型'))
  expect(button('工作模型 · replacement')).toBeDefined()
  await change(narrow(), 'automations')
  expect(named('切換工作區').value).toBe(other.id)
  expect(button('新增排程').disabled).toBe(true)
  expect(text(panel('automations'))).toContain('請先開啟要接收提醒或任務的會話')
  expect(request.mock.calls.slice(afterPick)).toStrictEqual([
    forFolder('settings/save-reviewer', { revision: 7, selection }),
    forFolder('automations/list'),
  ])
  await change(named('切換工作區'), workspace.sessionScope)
  expect(release.mock.calls).toStrictEqual([[{ token: target.token }]])
  expect(button('新增排程').disabled).toBe(false)
  await change(narrow(), 'agents')
  expect(named('切換工作區').value).toBe(workspace.sessionScope)
  expect(button('工作模型 · replacement')).toBeUndefined()
  expect(button('儲存代審模型', expectPage('agents')).disabled).toBe(true)
})

it('releases a late picker result without reading or applying its settings after unmount', async () => {
  const pending = Promise.withResolvers()
  const { request } = await mount('agents', home, {
    handlers: { 'settings/choose-folder': () => pending.promise, 'settings/unbind': () => true },
  })
  await click(button('選擇資料夾'))
  expect(button('選擇資料夾').disabled).toBe(true)
  await act(async () => root.render(null))
  await act(async () => pending.resolve(target))
  expect(request.mock.calls).toStrictEqual([
    ['settings/choose-folder', {}],
    ['settings/unbind', { token: target.token }],
  ])
})
