import { JSDOM } from 'jsdom'
import React, { act, useState } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import desktop from '../package.json'
import { AutomationSettings } from '../src/AutomationSettings.jsx'
import { AboutSettings, ProjectSettings } from '../src/PreferenceSections.jsx'
import { ApprovalSelect } from '../src/ToolApproval.jsx'
import { WorkbenchSettings } from '../src/WorkbenchSettings.jsx'
import { ScriptGrants } from '../src/ScriptGrants.jsx'

// The menu's desktop Escape listener normally comes from the generated bundle.
vi.mock('../build/retained.mjs', () => ({ listenForegroundEscape: () => () => {} }))

const info = { workspace: '/fixture', sessionScope: 'folder' }
const view = { sessionId: 'session' }
let dom, root
beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>', { url: 'https://settings.test/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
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

const render = (element) => act(async () => root.render(element))
const find = (selector) => document.querySelector(selector)
const named = (label) => find('[aria-label="' + label + '"]')
const button = (name) =>
  [...document.querySelectorAll('button')].find((el) => (el.ariaLabel ?? el.textContent.trim()) === name)

async function click(name) {
  const el = button(name)
  expect(el, 'Missing button ' + name).toBeDefined()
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

function key(el, key, isComposing = false) {
  return act(async () => {
    el.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key, isComposing }))
  })
}

function bridgeFor(handlers) {
  const unexpected = []
  const listeners = new Set()
  onTestFinished(() => expect(unexpected).toEqual([]))
  return {
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    emit(type) {
      return act(async () => {
        for (const listener of [...listeners]) listener({ type })
      })
    },
    async request(method, params) {
      if (Object.hasOwn(handlers, method)) return handlers[method](params)
      unexpected.push(method)
      throw Error('Unexpected request ' + method)
    },
  }
}

it('shows the desktop release in the existing About tag and accepts older build metadata', async () => {
  const source = { commit: 'abc123', dirty: false, version: desktop.version }
  await render(<AboutSettings build={{ packaged: true, source }} />)
  expect(find('.neo-pref-tag').textContent).toBe(`Portable v${desktop.version}`)
  expect(find('.neo-pref-facts code').textContent).toBe(source.commit)
  await render(<AboutSettings build={{ packaged: true, installed: true, source }} />)
  expect(find('.neo-pref-tag').textContent).toBe(`已安裝 v${desktop.version}`)
  await render(<AboutSettings build={{ packaged: false, source }} />)
  expect(find('.neo-pref-tag').textContent).toBe(`Dev v${desktop.version}`)
  await render(<AboutSettings build={{ packaged: false, source: { commit: null, dirty: null } }} />)
  expect(find('.neo-pref-tag').textContent).toBe('Dev')
})

it('waits for Chinese composition to finish before opening usage from 命中率', async () => {
  const navigate = vi.fn()
  await render(<WorkbenchSettings info={info} section="about" navigate={navigate} />)
  const search = named('搜尋設定')
  await change(search, '命中率')
  expect([...document.querySelectorAll('nav button')].map((el) => el.textContent)).toEqual(['用量統計'])
  await key(search, 'Enter', true)
  expect(navigate).not.toHaveBeenCalled()
  expect(search.value).toBe('命中率')
  await key(search, 'Enter')
  expect(navigate.mock.calls).toEqual([['usage']])
  expect(search.value).toBe('')
})

it.each(['子代理', '思考强度', 'role', 'subagent'])('finds role preferences through %s', async (term) => {
  const navigate = vi.fn()
  await render(<WorkbenchSettings info={info} section="about" navigate={navigate} />)
  await change(named('搜尋設定'), term)
  await key(named('搜尋設定'), 'Enter')
  expect(navigate.mock.calls).toEqual([['general']])
})

it('routes MCP and LSP searches to different tabs of the same category', async () => {
  const navigate = vi.fn()
  await render(<WorkbenchSettings info={info} section="about" navigate={navigate} />)
  for (const term of ['MCP', 'LSP']) {
    await change(named('搜尋設定'), term)
    await click('擴充管理')
    expect(named('搜尋設定').value).toBe('')
  }
  expect(navigate.mock.calls).toEqual([['mcp'], ['language']])
})

it('restores all three appearance choices after switching pages with the narrow layout selector', async () => {
  function Settings() {
    const [section, navigate] = useState('about')
    return <WorkbenchSettings info={info} section={section} navigate={navigate} />
  }
  await render(<Settings />)
  const switchTo = (page) => change(named('切換設定頁面'), page)
  await switchTo('appearance')
  expect(named('切換設定頁面').selectedOptions[0].textContent).toBe('外觀與主題')
  await click('跟隨系統')
  await click('較大')
  await click('緊湊')
  expect(document.documentElement.dataset).toMatchObject({
    theme: 'light',
    messageSize: 'large',
    messageSpacing: 'compact',
  })
  await switchTo('about')
  expect(named('工作台配色')).toBeNull()
  expect(find('nav [aria-current="page"]').textContent).toBe('關於 I-Harness')
  await switchTo('appearance')
  for (const [group, choice] of [
    ['工作台配色', '跟隨系統'],
    ['訊息文字大小', '較大'],
    ['訊息間距', '緊湊'],
  ]) {
    const pressed = named(group).querySelectorAll('button[aria-pressed="true"]')
    expect(Array.from(pressed, (el) => el.textContent)).toEqual([choice])
  }
})

it('renames only the chosen project and rejects blank names', async () => {
  const edit = vi.fn()
  const state = {
    folders: [{ id: info.sessionScope, project: 'one', path: info.workspace }],
    projects: [
      { id: 'one', name: '甲' },
      { id: 'two', name: '乙' },
    ],
  }
  await render(<ProjectSettings info={info} nav={{ state, edit }} />)
  await click('重新命名專案 乙')
  const name = find('form input')
  expect(name.value).toBe('乙')
  await change(name, '   ')
  expect(button('儲存').disabled).toBe(true)
  expect(edit).not.toHaveBeenCalled()
  await change(name, ' 新名稱 ')
  await click('儲存')
  expect(edit.mock.calls).toStrictEqual([[{ action: 'rename', project: 'two', name: '新名稱' }]])
  expect(find('form')).toBeNull()
  expect(named('所屬專案').value).toBe('one')
})

it('blocks a stale rename after another window updates the same project', async () => {
  const edit = vi.fn()
  const show = (revision, name) => {
    const folders = [{ id: info.sessionScope, path: info.workspace, project: 'one' }]
    const state = { revision, folders, projects: [{ id: 'one', name }] }
    return render(<ProjectSettings info={info} nav={{ state, edit }} />)
  }
  await show(3, '原名')
  await click('重新命名專案 原名')
  await change(find('form input'), '本機草稿')
  await show(4, '其他視窗的新名稱')
  await click('儲存')
  expect(edit).not.toHaveBeenCalled()
  expect(find('[role="alert"]').textContent).toContain('其他視窗')
  expect(find('form input').value).toBe('本機草稿')
  await click('取消')
  await click('重新命名專案 其他視窗的新名稱')
  expect(find('form input').value).toBe('其他視窗的新名稱')
  await change(find('form input'), '重新確認的名稱')
  await click('儲存')
  expect(edit.mock.calls).toStrictEqual([[{ action: 'rename', project: 'one', name: '重新確認的名稱' }]])
})

it('keeps the current approval policy while opening the page and moving menu focus', async () => {
  const choose = vi.fn()
  const runtime=vi.fn(()=>({configured:false,source:null,revision:0}))
  const bridge = bridgeFor({
    'tests/runtime': runtime,
    'settings/reviewer': () => ({ revision: 0, reviewer: null }),
    models: () => ({ choices: [] }),
    'approval/grants': () => [],
  })
  await render(
    <WorkbenchSettings
      section="access"
      info={info}
      view={view}
      bridge={bridge}
      approval={<ApprovalSelect value="ask-all" choose={choose} />}
    />,
  )
  const trigger = named('核準模式 · 要求核准')
  expect(runtime.mock.calls).toEqual([[{sessionId:view.sessionId}]])
  trigger.getBoundingClientRect = () => new window.DOMRect(16, 16, 180, 30)
  window.HTMLElement.prototype.scrollIntoView = () => {}
  await click(trigger.ariaLabel)
  expect(document.activeElement).toBe(named('要求核准'))
  await key(document.activeElement, 'Home')
  expect(document.activeElement).toBe(named('寫入或執行前詢問'))
  expect(named('要求核准').ariaChecked).toBe('true')
  expect(named('完整存取權').disabled).toBe(true)
  expect(choose).not.toHaveBeenCalled()
  await click('寫入或執行前詢問')
  expect(choose.mock.calls).toEqual([['ask-changes']])
})

const choice = { profile: 'first', model: 'example' }
const replacement = { ...choice, profile: 'second' }

it('keeps an unsaved reviewer across model refreshes without falling back to another profile', async () => {
  let choices = [choice, replacement]
  const save = vi.fn(({ selection }) => ({ revision: 5, reviewer: { selection } }))
  const bridge = bridgeFor({
    'settings/reviewer': () => ({ revision: 4, reviewer: { selection: choice } }),
    'settings/save-reviewer': save,
    models: () => ({ choices, preferred: choice }),
  })
  await render(<WorkbenchSettings section="access" info={info} bridge={bridge} />)
  await click('工作模型 · example')
  await click('example · second')
  await bridge.emit('models/changed')
  await click('工作模型 · example')
  expect(button('example · second').ariaPressed).toBe('true')
  await click('工作模型 · example')
  choices = [choice]
  await bridge.emit('models/changed')
  expect(button('儲存代審模型').disabled).toBe(true)
  expect(document.body.textContent).toContain('原模型已不可用')
  choices = [choice, replacement]
  await bridge.emit('models/changed')
  expect(save).not.toHaveBeenCalled()
  await click('儲存代審模型')
  expect(save.mock.calls).toStrictEqual([[{ revision: 4, selection: replacement }]])
})

it('discards a pending skill read on session change without writing to either draft', async () => {
  const skill = {
    id: 'guide',
    skill: '指南',
    plugin: 'docs',
    source: 'fixture',
    sha256: 'a'.repeat(64),
    commit: 'b'.repeat(40),
    pin: { pinSha256: 'c'.repeat(64) },
  }
  const result = { ...skill, text: '範例內容' }
  const pending = Promise.withResolvers()
  const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(result)
  const bridge = bridgeFor({
    'extensions/list': () => ({ entries: [] }),
    'extensions/scripts': () => ({ revision: 0, entries: [] }),
    'market/installed': () => [skill],
    'market/read-skill': read,
  })
  const show = (sessionId, useSkill) =>
    render(
      <WorkbenchSettings
        section="extensions"
        info={info}
        bridge={bridge}
        view={{ sessionId }}
        useSkill={useSkill}
      />,
    )
  const first = vi.fn()
  const second = vi.fn()
  await show('one', first)
  await click('加入草稿')
  expect(read.mock.calls).toStrictEqual([[{ id: skill.id }]])
  await show('two', second)
  await act(async () => pending.resolve(result))
  expect(first).not.toHaveBeenCalled()
  expect(second).not.toHaveBeenCalled()
  await click('加入草稿')
  expect(second.mock.calls).toStrictEqual([[result]])
  expect(first).not.toHaveBeenCalled()
})

const due = new Date(2035, 5, 15, 12, 30).toISOString()
async function newSchedule(text, models) {
  const create = vi.fn()
  const bridge = bridgeFor({
    'automations/list': () => [],
    'automations/create': create,
    ...(models && { models }),
  })
  await render(<AutomationSettings bridge={bridge} view={view} choice={choice} />)
  await click('新增排程')
  await change(find('input[type="datetime-local"]'), '2035-06-15T12:30')
  await change(find('textarea'), text)
  return { create, bridge }
}

async function submitSchedule(create, expected) {
  await click('建立排程')
  const request = { id: expect.stringMatching(/\S/), sessionId: view.sessionId, ...expected }
  expect(create.mock.calls).toStrictEqual([[request]])
}

it('creates a one-off reminder without requesting or sending a model', async () => {
  const { create } = await newSchedule('檢查進度')
  expect(find('form select').value).toBe('reminder')
  await submitSchedule(create, {
    input: { kind: 'reminder', text: '檢查進度' },
    timing: { kind: 'once', dueAt: due },
  })
})

it('requires an explicit replacement for a missing read-only route even with the same model name', async () => {
  const { create } = await newSchedule('整理變更', () => ({ choices: [replacement], preferred: replacement }))
  await change(find('form select'), 'coding-request')
  await change(find('input[type="number"]'), '15')
  expect(button('建立排程').disabled).toBe(true)
  expect(create).not.toHaveBeenCalled()
  await click('工作模型 · example')
  await click('example · second')
  await submitSchedule(create, {
    input: { kind: 'coding-request', text: '整理變更' },
    timing: { kind: 'interval', firstDueAt: due, intervalMs: 900000 },
    selection: replacement,
  })
})

it('blocks submission if a scheduled model disappears while the form is open', async () => {
  let current = choice
  const { create, bridge } = await newSchedule('整理變更', () => ({ choices: [current], preferred: current }))
  await change(find('form select'), 'coding-request')
  expect(button('建立排程').disabled).toBe(false)
  current = replacement
  await bridge.emit('models/changed')
  expect(button('建立排程').disabled).toBe(true)
  expect(find('[role="status"]').textContent).toContain('請選擇目前可用的模型')
  await act(async () => find('form').requestSubmit())
  expect(create).not.toHaveBeenCalled()
  await click('工作模型 · example')
  expect(button('example · second').ariaPressed).toBe('false')
})

async function openSchedule() {
  let state = {
    id: 'task',
    version: 7,
    status: 'active',
    input: { kind: 'reminder', text: '檢查報表' },
    timing: { kind: 'once', dueAt: due },
  }
  const remove = vi.fn()
  const bridge = bridgeFor({
    'automations/list': () => (remove.mock.calls.length ? [] : [{ state }]),
    'automations/change': remove,
  })
  await render(<AutomationSettings bridge={bridge} view={view} />)
  return {
    remove,
    update(version) {
      state = { ...state, version }
      return bridge.emit('automations/changed')
    },
  }
}

it('requires fresh confirmation after keeping a schedule and deletes its displayed version once', async () => {
  const { remove } = await openSchedule()
  await click('刪除')
  expect(remove).not.toHaveBeenCalled()
  await click('保留')
  expect(button('確認刪除')).toBeUndefined()
  await click('刪除')
  expect(remove).not.toHaveBeenCalled()
  await click('確認刪除')
  expect(remove.mock.calls).toStrictEqual([[{ action: 'delete', id: 'task', version: 7 }]])
  expect(button('刪除')).toBeUndefined()
  expect(document.body.textContent).toContain('這個工作區還沒有排程')
})

it('invalidates deletion confirmation when the same schedule advances to a new version', async () => {
  const { remove, update } = await openSchedule()
  await click('刪除')
  expect(button('確認刪除')).toBeDefined()
  await update(8)
  expect(button('確認刪除')).toBeUndefined()
  await click('刪除')
  expect(remove).not.toHaveBeenCalled()
  await click('確認刪除')
  expect(remove.mock.calls).toStrictEqual([[{ action: 'delete', id: 'task', version: 8 }]])
})

it('retains a failed reviewer save across a model event until the user explicitly reloads', async () => {
  const save = vi.fn(async () => {
    throw Error('代審設定已由其他視窗變更')
  })
  const bridge = bridgeFor({
    'settings/reviewer': () => ({ revision: 4, reviewer: { selection: choice } }),
    'settings/save-reviewer': save,
    models: () => ({ choices: [choice, replacement], preferred: choice }),
  })
  await render(<WorkbenchSettings section="access" info={info} bridge={bridge} />)
  await click('工作模型 · example')
  await click('example · second')
  await click('儲存代審模型')
  await bridge.emit('models/changed')
  expect(document.body.textContent).toContain('代審設定已由其他視窗變更')
  expect(document.body.textContent).toContain('未確認儲存')
  await click('重新讀取代審設定')
  expect(document.body.textContent).not.toContain('未確認儲存')
  expect(save).toHaveBeenCalledOnce()
})

it('holds schedule fields steady until the creation result returns', async () => {
  const gate = Promise.withResolvers()
  const { create } = await newSchedule('保存內容')
  create.mockReturnValue(gate.promise)
  await click('建立排程')
  for (const el of document.querySelectorAll('form input,form textarea,form select'))
    expect(el.disabled).toBe(true)
  expect(find('form').getAttribute('aria-busy')).toBe('true')
  await act(async () => gate.resolve())
  expect(find('form')).toBeNull()
})

it('does not revert the selected reviewer when a catalog read finishes after a save', async () => {
  const pending = Promise.withResolvers(),
    catalog = Promise.withResolvers()
  let slow = false
  const choices = [choice, replacement]
  const bridge = bridgeFor({
    'settings/reviewer': () => ({ revision: 1, reviewer: { selection: choice } }),
    'settings/save-reviewer': () => pending.promise,
    models: () => (slow ? catalog.promise : { choices, preferred: choice }),
  })
  await render(<WorkbenchSettings section="access" info={info} bridge={bridge} />)
  await click('工作模型 · example')
  await click('example · second')
  await click('儲存代審模型')
  slow = true
  await bridge.emit('models/changed')
  await act(async () => pending.resolve({ revision: 2, reviewer: { selection: replacement } }))
  await act(async () => catalog.resolve({ choices, preferred: choice }))
  await click('工作模型 · example')
  expect(button('example · second').ariaPressed).toBe('true')
})

it('retries a failed schedule read without submitting or discarding the current draft', async () => {
  const list = vi.fn().mockRejectedValueOnce(Error('暫時讀不到清單')).mockResolvedValueOnce([])
  const bridge = bridgeFor({ 'automations/list': list })
  await render(<AutomationSettings bridge={bridge} view={view} />)
  expect(find('[role="alert"]').textContent).toContain('暫時讀不到清單')
  expect(document.body.textContent).not.toContain('正在讀取排程')
  expect(document.body.textContent).not.toContain('還沒有排程')
  await click('新增排程')
  await change(find('textarea'), '保留這份草稿')
  await click('重新讀取排程')
  expect(list).toHaveBeenCalledTimes(2)
  expect(find('[role="alert"]')).toBeNull()
  expect(document.body.textContent).toContain('還沒有排程')
  expect(find('textarea').value).toBe('保留這份草稿')
})

it('keeps the last good schedule visible but invalidates deletion confirmation after read failure', async () => {
  const row = {
    state: {
      id: 'dry',
      version: 3,
      status: 'active',
      input: { kind: 'reminder', text: '待辦提醒' },
      timing: { kind: 'once', dueAt: due },
    },
  }
  const pending = Promise.withResolvers()
  const list = vi
    .fn()
    .mockResolvedValueOnce([row])
    .mockRejectedValueOnce(Error('重新整理失敗'))
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce([row])
  const bridge = bridgeFor({ 'automations/list': list })
  await render(<AutomationSettings bridge={bridge} view={view} />)
  await click('刪除')
  await bridge.emit('automations/changed')
  expect(button('確認刪除')).toBeUndefined()
  expect(find('[role="alert"]').textContent).toContain('上次讀取')
  expect(document.body.textContent).toContain('待辦提醒')
  expect(button('刪除').disabled).toBe(true)
  expect(button('暫停').disabled).toBe(true)
  await click('重新讀取排程')
  expect(button('重新讀取中…').disabled).toBe(true)
  await bridge.emit('automations/changed')
  await act(async () => pending.resolve([]))
  expect(find('[role="alert"]')).toBeNull()
  expect(button('刪除').disabled).toBe(false)
  expect(button('確認刪除')).toBeUndefined()
  expect(document.body.textContent).toContain('待辦提醒')
})

it('can retry a failed model lookup independently of schedule creation', async () => {
  const models = vi
    .fn()
    .mockRejectedValueOnce(Error('暫時讀不到模型'))
    .mockResolvedValueOnce({ choices: [choice], preferred: choice })
  const { create } = await newSchedule('檢查依賴', models)
  await change(find('form select'), 'coding-request')
  expect(find('[role="alert"]').textContent).toContain('暫時讀不到模型')
  expect(button('建立排程').disabled).toBe(true)
  await click('重新讀取模型')
  expect(models).toHaveBeenLastCalledWith({ refresh: true })
  expect(button('建立排程').disabled).toBe(false)
  expect(find('[role="alert"]')).toBeNull()
  expect(create).not.toHaveBeenCalled()
})

it('rechecks each script revision before disabling or removing a manual grant', async () => {
  const release = {
    pluginId: 'ledger',
    version: '1.0.0',
    sourceId: 'proposal:entry',
    sourceRevision: 'git:' + 'b'.repeat(40),
    contentSha256: 'd'.repeat(64),
  }
  const entry = 'plugin/skills/report/scripts/verify.mjs'
  let snapshot = { revision: 2, entries: [{ entry, release, status: 'approved' }] }
  const revoke = vi.fn(({ action, expectedRevision, sourceId, pluginId }) => {
    expect(expectedRevision).toBe(snapshot.revision)
    expect({ pluginId, sourceId }).toEqual({ pluginId: 'ledger', sourceId: 'proposal:entry' })
    snapshot = {
      revision: snapshot.revision + 1,
      entries: action === 'remove' ? [] : [{ entry, release, status: 'disabled' }],
    }
    return true
  })
  const bridge = bridgeFor({ 'extensions/scripts': () => snapshot, 'extensions/revoke-script': revoke })
  await render(<ScriptGrants bridge={bridge} />)
  expect(named('外掛腳本').textContent).toContain(entry)
  expect(named('外掛腳本').textContent).toContain(release.contentSha256)
  await click('移除')
  expect(revoke).not.toHaveBeenCalled()
  await click('取消')
  await click('停用')
  expect(button('停用')).toBeUndefined()
  expect(named('外掛腳本').textContent).toContain('已停用')
  await click('移除')
  snapshot = { ...snapshot, revision: 9 }
  await bridge.emit('extensions/changed')
  expect(button('確認移除授權')).toBeUndefined()
  await click('移除')
  await click('確認移除授權')
  expect(revoke.mock.calls.map(([r]) => [r.action, r.expectedRevision])).toEqual([
    ['disable', 2],
    ['remove', 9],
  ])
  expect(named('外掛腳本').textContent).toContain('尚無已核准')
})
