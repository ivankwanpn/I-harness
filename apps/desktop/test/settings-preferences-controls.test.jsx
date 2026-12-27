import { JSDOM } from 'jsdom'
import React, { act, useState } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import desktop from '../package.json'
import { AutomationSettings } from '../src/AutomationSettings.jsx'
import { ConversationPermissions } from '../src/ConversationPermissions.jsx'
import { AboutSettings } from '../src/PreferenceSections.jsx'
import { ProjectLibrary } from '../src/ProjectLibrary.jsx'
import { ApprovalSelect } from '../src/ToolApproval.jsx'
import { WorkbenchSettings } from '../src/WorkbenchSettings.jsx'
import { ScriptGrants } from '../src/ScriptGrants.jsx'
import { InstalledExtensions } from '../src/ExtensionSettings.jsx'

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

const installedTools = (revision, enabled) => ({
  snapshot: { revision },
  entries: [{ id: 'reader', label: 'Reader', kind: 'optional', enabled }],
})
const installedGuide = {
  id: 'guide', skill: 'Guide', plugin: 'docs', source: 'fixture', commit: 'a'.repeat(40),
  sha256: 'b'.repeat(64), pin: { pinSha256: 'c'.repeat(64) }, installedKey: 'key', afterRemoval: 'marker',
}

it('keeps tools usable through a slow, failed and retried skill read without reloading other lists', async () => {
  const first = Promise.withResolvers()
  const retry = Promise.withResolvers()
  const skills = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise)
  const tools = vi.fn().mockReturnValueOnce(installedTools(7, false)).mockReturnValue(installedTools(8, true))
  const scripts = vi.fn(() => ({ revision: 0, entries: [] }))
  const update = vi.fn()
  const bridge = bridgeFor({
    'extensions/scripts': scripts,
    'extensions/list': tools,
    'extensions/change': update,
    'market/installed': skills,
  })
  await render(<InstalledExtensions bridge={bridge} />)
  const toggle = named('Reader')
  expect(toggle.disabled).toBe(false)
  expect(find('[role=status]').textContent).toBe('正在載入已匯入的市集技能…')
  await act(async () => first.reject(Error('catalog offline')))
  expect(find('[role=alert]').textContent).toContain('無法載入已匯入的市集技能。')
  await act(async () => toggle.click())
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 7, action: 'enable' }))
  expect(toggle.checked).toBe(true)
  expect(skills).toHaveBeenCalledTimes(1)

  const again = button('重試載入市集技能')
  expect(again.type).toBe('button')
  expect(again.tabIndex).toBe(0)
  again.focus()
  await act(async () => again.click())
  expect(document.activeElement).toBe(again)
  expect(again.getAttribute('aria-disabled')).toBe('true')
  expect(find('[role=alert]')).toBeNull()
  expect(toggle.disabled).toBe(false)
  await act(async () => again.click())
  expect(skills).toHaveBeenCalledTimes(2)
  await act(async () => retry.resolve([installedGuide]))
  expect(document.body.textContent).toContain(installedGuide.skill)
  expect(find('[role=status], [role=alert]')).toBeNull()
  expect(named('Reader')).toBe(toggle)
  expect(tools).toHaveBeenCalledTimes(2)
  expect(scripts).toHaveBeenCalledTimes(1)
})

it('keeps skill checks and action errors independent of a failed tools list and its retry', async () => {
  const tools = vi.fn().mockRejectedValueOnce(Error()).mockReturnValue(installedTools(4, true))
  const skills = vi.fn(() => [installedGuide])
  const useSkill = vi.fn()
  const bridge = bridgeFor({
    'extensions/scripts': () => ({ entries: [] }),
    'extensions/list': tools,
    'market/installed': skills,
    'market/read-skill': () => ({ ...installedGuide, pin: { pinSha256: 'changed' } }),
  })
  await render(<InstalledExtensions bridge={bridge} useSkill={useSkill} />)
  expect(find('[role=alert]').textContent).toContain('無法載入工作區工具。')
  await click('加入輸入框')
  expect(useSkill).not.toHaveBeenCalled()
  expect(document.querySelectorAll('[role=alert]')).toHaveLength(2)
  await click('重試載入工作區工具')
  expect(named('Reader').checked).toBe(true)
  expect(document.querySelectorAll('[role=alert]')).toHaveLength(1)
  expect(find('[role=alert]').textContent).toBe('技能版本已變更。')
  expect(skills).toHaveBeenCalledTimes(1)
  expect(tools).toHaveBeenCalledTimes(2)
})

it('ignores superseded list successes and failures after extensions change during a retry', async () => {
  const staleTools = Promise.withResolvers()
  const staleSkills = Promise.withResolvers()
  const bridge = bridgeFor({
    'extensions/scripts': () => ({ entries: [] }),
    'extensions/list': vi.fn()
      .mockRejectedValueOnce(Error('unavailable'))
      .mockReturnValueOnce(staleTools.promise)
      .mockReturnValue(installedTools(5, true)),
    'market/installed': vi.fn().mockReturnValueOnce(staleSkills.promise).mockReturnValue([installedGuide]),
  })
  await render(<InstalledExtensions bridge={bridge} />)
  await click('重試載入工作區工具')
  await bridge.emit('extensions/changed')
  expect(named('Reader').checked).toBe(true)
  expect(button('移除').disabled).toBe(false)
  await act(async () => {
    staleTools.resolve(installedTools(3, false))
    staleSkills.reject(Error('old failure'))
  })
  expect(named('Reader').checked).toBe(true)
  expect(button('移除').disabled).toBe(false)
  expect(find('[role=status], [role=alert]')).toBeNull()
})

it('blocks stale controls during refresh and drops rows and late replies across workspace bridges', async () => {
  const old = Promise.withResolvers()
  const current = Promise.withResolvers()
  const first = bridgeFor({
    'extensions/scripts': () => ({ entries: [] }),
    'extensions/list': vi.fn().mockReturnValueOnce(installedTools(1, true)).mockReturnValue(old.promise),
    'market/installed': () => [installedGuide],
  })
  const next = bridgeFor({
    'extensions/scripts': () => ({ entries: [] }),
    'extensions/list': () => current.promise,
    'market/installed': () => [],
  })
  await render(<InstalledExtensions bridge={first} />)
  await first.emit('extensions/changed')
  expect(named('Reader').disabled).toBe(true)
  expect(button('移除').disabled).toBe(false)
  await render(<InstalledExtensions bridge={next} />)
  expect(named('Reader')).toBeNull()
  expect(button('移除')).toBeUndefined()
  await act(async () => old.resolve(installedTools(2, true)))
  expect(named('Reader')).toBeNull()
  expect(find('[role=status]').textContent).toBe('正在載入工作區工具…')
  await act(async () => current.resolve(installedTools(1, false)))
  expect(named('Reader').checked).toBe(false)
  expect(named('Reader').disabled).toBe(false)
})

it('toggles Code Mode in workspace tools without changing required readers', async () => {
  const label = 'Code Mode · 批次讀取檔案'
  let enabled = true,
    revision = 3
  const update = vi.fn(({ bundleId, expectedRevision, action }) => {
    expect(bundleId).toBe('code-mode')
    expect(expectedRevision).toBe(revision)
    enabled = action === 'enable'
    revision++
  })
  const bridge = bridgeFor({
    'teammates/mode/read': () => ({ eligible: true, enabled: false }),
    'ptc/mode/read': () => ({ eligible: true, enabled: false, readOnly: true }),
    'extensions/list': () => ({
      snapshot: { revision },
      entries: [
        { id: 'core', kind: 'core', label: '會話與必要檔案工具', enabled: true },
        { id: 'code-mode', kind: 'optional', label, enabled },
      ],
    }),
    'extensions/scripts': () => ({ revision: 0, entries: [] }),
    'market/installed': () => [],
    'extensions/change': update,
  })
  await render(
    <WorkbenchSettings section="extensions" info={info} bridge={bridge} view={{ sessionId: 'books' }} />,
  )
  expect(named(label).checked).toBe(true)
  await act(async () => named(label).click())
  expect(named(label).checked).toBe(false)
  expect(document.querySelector('[aria-label="會話與必要檔案工具"]')).toBeNull()
  expect(document.querySelectorAll('.neo-workspace-tools input')).toHaveLength(1)
  expect(find('.neo-installed-settings .neo-pref-subhead').textContent).toContain('0／1 已啟用')
  await act(async () => named(label).click())
  expect(named(label).checked).toBe(true)
  expect(update.mock.calls.map(([p]) => p.action)).toEqual(['disable', 'enable'])
})

it('shows computer-use as a default-off read-only screenshot-aware warning in workspace tools', async () => {
  const label = '電腦使用 · 唯讀觀察與截圖'
  const description =
    '允許模型在授權後讀取指定應用的視窗清單與無障礙文字，並可擷取視窗畫面截圖傳送給模型（畫面可能包含敏感內容）。模型不能點擊、輸入、啟動或切換應用。'
  let enabled = false,
    revision = 5
  const update = vi.fn(({ bundleId, expectedRevision, action }) => {
    expect(bundleId).toBe('computer-use')
    expect(expectedRevision).toBe(revision)
    enabled = action === 'enable'
    revision++
  })
  const bridge = bridgeFor({
    'extensions/list': () => ({
      snapshot: { revision },
      entries: [
        { id: 'core', kind: 'core', label: '會話與必要檔案工具', enabled: true },
        { id: 'computer-use', kind: 'optional', label, description, enabled },
      ],
    }),
    'extensions/scripts': () => ({ revision: 0, entries: [] }),
    'market/installed': () => [],
    'extensions/change': update,
  })
  await render(<InstalledExtensions bridge={bridge} useSkill={null} />)
  const toggle = named(label)
  expect(toggle.checked).toBe(false)
  expect(find('.neo-computer-use-note').textContent).toContain(description)
  expect(find('.neo-computer-use-note').textContent).toContain('尚未啟用')
  await act(async () => toggle.click())
  expect(update.mock.calls.map(([p]) => [p.bundleId, p.action])).toEqual([['computer-use', 'enable']])
  expect(named(label).checked).toBe(true)
  expect(find('.neo-computer-use-note').textContent).toContain('已啟用')
  await act(async () => named(label).click())
  expect(update.mock.calls.map(([p]) => p.action)).toEqual(['enable', 'disable'])
  expect(named(label).checked).toBe(false)
})

it('keeps controlled computer use separate and shows the supplied warning only once', async () => {
  const readLabel = '電腦使用 · 唯讀觀察與截圖'
  const controlLabel = '電腦使用 · 受控操作'
  const readDescription = '唯讀觀察與截圖描述'
  const controlDescription = '受控操作描述：可以改動應用程式或送出資料'
  const enabled = { 'computer-use': false, 'computer-use-control': false }
  let revision = 11
  const update = vi.fn(({ bundleId, expectedRevision, action }) => {
    expect(expectedRevision).toBe(revision)
    expect(['computer-use', 'computer-use-control']).toContain(bundleId)
    enabled[bundleId] = action === 'enable'
    revision++
  })
  const bridge = bridgeFor({
    'extensions/list': () => ({
      snapshot: { revision },
      entries: [
        { id: 'core', kind: 'core', label: '會話與必要檔案工具', enabled: true },
        {
          id: 'computer-use',
          kind: 'optional',
          label: readLabel,
          description: readDescription,
          enabled: enabled['computer-use'],
        },
        {
          id: 'computer-use-control',
          kind: 'optional',
          label: controlLabel,
          description: controlDescription,
          requires: ['computer-use'],
          enabled: enabled['computer-use-control'],
        },
      ],
    }),
    'extensions/scripts': () => ({ revision: 0, entries: [] }),
    'market/installed': () => [],
    'extensions/change': update,
  })
  await render(<InstalledExtensions bridge={bridge} useSkill={null} />)
  expect(named(readLabel).checked).toBe(false)
  expect(named(controlLabel).checked).toBe(false)
  const notes = [...document.querySelectorAll('.neo-computer-use-note')].map((el) => el.textContent)
  expect(notes).toHaveLength(2)
  const controlNote = notes.find((text) => text.includes(controlDescription))
  expect(controlNote).toContain('尚未啟用')
  expect(controlNote).toBe(controlDescription + ' · 尚未啟用')
  expect(controlNote).not.toMatch(/scoped|ask-changes/)
  await act(async () => named(controlLabel).click())
  expect(update.mock.calls.map(([p]) => [p.bundleId, p.action])).toEqual([
    ['computer-use-control', 'enable'],
  ])
  expect(named(controlLabel).checked).toBe(true)
  await act(async () => named(controlLabel).click())
  expect(update.mock.calls.map(([p]) => p.action)).toEqual(['enable', 'disable'])
  expect(named(controlLabel).checked).toBe(false)
  expect(named(readLabel).checked).toBe(false)
})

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
  expect(navigate.mock.calls).toEqual([['agents']])
})

it.each(['電腦使用', '只读观察', '受控操作', 'Computer use', 'controlled actions', 'computer-use-control'])(
  'opens installed extensions when searching for computer use via %s',
  async (term) => {
    const navigate = vi.fn()
    await render(<WorkbenchSettings info={info} section="about" navigate={navigate} />)
    await change(named('搜尋設定'), term)
    await key(named('搜尋設定'), 'Enter')
    expect(navigate.mock.calls).toEqual([['extensions']])
  },
)

it.each(['Code Mode', 'code_mode', '批次讀取', '批量读取', 'batch file reads'])(
  'finds the Code Mode control through %s',
  async (term) => {
    const navigate = vi.fn()
    await render(<WorkbenchSettings info={info} section="about" navigate={navigate} />)
    await change(named('搜尋設定'), term)
    await key(named('搜尋設定'), 'Enter')
    expect(navigate.mock.calls).toEqual([['extensions']])
  },
)

it.each(['網頁搜尋', '网页搜索', 'Web search', 'web_search', 'web_fetch', 'DeepSeek Search', '讀取網址'])(
  'routes %s to the web settings tab',
  async (term) => {
    const navigate = vi.fn()
    await render(<WorkbenchSettings info={info} section="about" navigate={navigate} />)
    await change(named('搜尋設定'), term)
    await key(named('搜尋設定'), 'Enter')
    expect(navigate.mock.calls).toEqual([['web-search']])
  },
)

const webDefaults = {
  revision:0, searchProvider:'off', fetchProvider:'off', count:10, maxUses:5,
  searchBilling:'auto',fetchBilling:'auto',hasEnvKey:false,accounts:[{id:'ds',name:'DeepSeek'}],
}

const attemptLeave = async (ref, action = vi.fn()) => {
  let blocked
  await act(async () => { blocked = ref.current(action) })
  return blocked
}

it('keeps the edited settings on Escape and runs only the original confirmed navigation once', async () => {
  const leaveRef = React.createRef()
  const moved = vi.fn()
  const navigate = next => {
    const commit = () => moved(next)
    if (!leaveRef.current(commit)) commit()
  }
  const bridge = bridgeFor({
    'extensions/list': () => ({ entries: [] }),
    'settings/web-search': () => webDefaults,
  })
  await render(<WorkbenchSettings section="web-search" info={info} bridge={bridge} navigate={navigate} leaveRef={leaveRef} />)
  expect(await attemptLeave(leaveRef)).toBe(false)
  await change(named('搜尋服務'), 'deepseek')
  await click('網頁搜尋')
  expect(find('dialog')).toBeNull()
  await click('關於 I-Harness')
  expect(document.activeElement).toBe(button('繼續編輯'))
  await key(find('dialog'), 'Escape', true)
  expect(find('dialog')).toBeTruthy()
  await key(find('dialog'), 'Escape')
  expect(find('dialog')).toBeNull()
  expect(moved).not.toHaveBeenCalled()
  expect(named('搜尋服務').value).toBe('deepseek')
  await change(named('搜尋服務'), 'off')
  expect(await attemptLeave(leaveRef)).toBe(false)
  await change(named('搜尋服務'), 'deepseek')
  await click('關於 I-Harness')
  const another = vi.fn()
  expect(await attemptLeave(leaveRef, another)).toBe(true)
  await click('捨棄變更並離開')
  expect(moved.mock.calls).toEqual([['about']])
  expect(another).not.toHaveBeenCalled()
  expect(find('dialog')).toBeNull()
  await render(null)
  expect(leaveRef.current).toBeNull()
})

it('blocks leaving during a save, keeps a failed edit and requires a fresh navigation after success', async () => {
  const leaveRef = React.createRef()
  const pending = Promise.withResolvers()
  const save = vi.fn().mockImplementationOnce(() => pending.promise)
    .mockImplementationOnce(next => ({ ...webDefaults, ...next, revision: 1 }))
  const bridge = bridgeFor({
    'extensions/list': () => ({ entries: [] }),
    'settings/web-search': () => webDefaults,
    'settings/save-web-search': save,
  })
  await render(<WorkbenchSettings section="web-search" info={info} bridge={bridge} leaveRef={leaveRef} />)
  await change(named('搜尋服務'), 'deepseek')
  await click('儲存搜尋設定')
  const go = vi.fn()
  expect(await attemptLeave(leaveRef, go)).toBe(true)
  expect(find('dialog')).toBeNull()
  expect(find('.neo-settings-saving')).toBeTruthy()
  await act(async () => pending.reject(Error('write failed')))
  expect(find('.neo-settings-saving')).toBeNull()
  expect(await attemptLeave(leaveRef, go)).toBe(true)
  await click('繼續編輯')
  await click('儲存搜尋設定')
  expect(save).toHaveBeenCalledTimes(2)
  expect(go).not.toHaveBeenCalled()
  expect(await attemptLeave(leaveRef, go)).toBe(false)
})

it('guards an edited schedule including a workspace switch but ignores its suggested date', async () => {
  const leaveRef = React.createRef()
  const choose = vi.fn(() => ({ opened: false }))
  const bridge = bridgeFor({ 'automations/list': () => [], 'settings/choose-folder': choose })
  const nav = { state: { folders: [{ id: 'other', path: '/elsewhere' }] } }
  await render(<WorkbenchSettings section="automations" bridge={bridge} nav={nav} info={info} view={view} leaveRef={leaveRef} />)
  await click('新增排程')
  expect(await attemptLeave(leaveRef)).toBe(false)
  await change(find('form textarea'), 'keep the schedule')
  await change(named('切換工作區'), 'other')
  expect(choose).not.toHaveBeenCalled()
  await click('繼續編輯')
  expect(find('form textarea').value).toBe('keep the schedule')
  await change(named('切換工作區'), 'other')
  await click('捨棄變更並離開')
  expect(choose.mock.calls).toEqual([[{ folderId: 'other' }]])
  expect(find('form textarea').value).toBe('keep the schedule')
  await change(find('form textarea'), '')
  expect(await attemptLeave(leaveRef)).toBe(false)
})

it('guards connection and model drafts, including an unsubmitted key without sharing the key', async () => {
  const leaveRef = React.createRef()
  const rows = ['one', 'two'].map(id => ({
    id, name: id, protocol: 'openai-completions', revision: id, configured: true, renameWritable: true,
    credential: false, credentialWritable: true, models: [{ id: 'tiny', name: 'Tiny' }],
  }))
  const bridge = bridgeFor({
    'settings/providers': () => ({ rows, protocols: ['openai-completions', 'openai-responses'] }),
    'settings/model': () => ({ fields: { id: 'tiny', name: 'Tiny' } }),
    'settings/discover-models': () => ({ version: 'v', models: [{ id: 'extra', name: 'Extra' }] }),
  })
  await render(<WorkbenchSettings section="providers" bridge={bridge} info={info} leaveRef={leaveRef} />)
  const openRow = index => act(async () => document.querySelectorAll('.neo-provider-summary')[index].click())
  await openRow(0)
  expect(await attemptLeave(leaveRef)).toBe(false)
  await click('取得模型清單')
  await change(named('篩選可用模型'), 'extra')
  expect(await attemptLeave(leaveRef)).toBe(false)
  const option = find('.neo-catalog input[type=checkbox]')
  await act(async () => option.click())
  expect(await attemptLeave(leaveRef)).toBe(true)
  await click('繼續編輯')
  await act(async () => option.click())
  expect(await attemptLeave(leaveRef)).toBe(false)
  await click('新增模型')
  await change(find('textarea'), 'extra')
  await openRow(1)
  await click('繼續編輯')
  expect(find('textarea').value).toBe('extra')
  await change(find('textarea'), '')
  await click('編輯模型 tiny')
  const name = find('.neo-model-editor input[name=name]')
  await change(name, 'A different name')
  expect(await attemptLeave(leaveRef)).toBe(true)
  await click('繼續編輯')
  await change(name, 'Tiny')
  expect(await attemptLeave(leaveRef)).toBe(false)
  await openRow(1)
  const field = find('input[type=password]')
  const secret = 'synthetic-unsubmitted-value'
  await change(field, secret)
  const value = Object.getOwnPropertyDescriptor(field, 'value')
  Object.defineProperty(field, 'value', { configurable: true, get() { throw Error('Navigation inspected a key') } })
  try {
    await click('新增 API 連線')
  } finally {
    if (value) Object.defineProperty(field, 'value', value)
    else delete field.value
  }
  expect(find('dialog').textContent).not.toContain(secret)
  expect(JSON.stringify(localStorage)).not.toContain(secret)
  await click('繼續編輯')
  expect(find('input[type=password]')).toBe(field)
  await change(field, '')
  expect(await attemptLeave(leaveRef)).toBe(false)
  await click('新增 API 連線')
  expect(await attemptLeave(leaveRef)).toBe(false)
  await change(find('.neo-pref-form input'), 'my-project')
  const leave = vi.fn()
  expect(await attemptLeave(leaveRef, leave)).toBe(true)
  await click('捨棄變更並離開')
  expect(leave).toHaveBeenCalledOnce()
})
async function editProviderWithSibling() {
  const leaveRef = React.createRef()
  const row = {
    id: 'one', name: 'Original', revision: 'r1', protocol: 'openai-completions',
    credentialWritable: true, renameWritable: true, configured: true, models: [{ id: 'tiny', name: 'Tiny' }],
  }
  const save = vi.fn(async patch => ({ rows: [{
    ...row, name: patch.name ?? row.name, revision: 'r2', credential: patch.action === 'credential',
  }] }))
  const bridge = bridgeFor({
    'settings/providers': () => ({ rows: [row] }),
    'settings/change-provider': save,
    'settings/model': () => ({ fields: { id: 'tiny', name: 'Tiny' } }),
    'settings/discover-models': () => ({ version: 'v', models: [{ id: 'other', name: 'Other' }] }),
  })
  await render(<WorkbenchSettings section="providers" bridge={bridge} info={info} leaveRef={leaveRef} />)
  await act(async () => find('.neo-provider-summary').click())
  await click('重新命名')
  const name = button('儲存名稱').form.querySelector('input')
  await change(name, 'Renamed')
  return { leaveRef, save, name }
}

it('checks sibling changes before saving a provider revision and retains both drafts after failure', async () => {
  const { leaveRef, save, name } = await editProviderWithSibling()
  await click('新增模型')
  await change(find('textarea'), 'new-model')
  await click('儲存名稱')
  expect(save).not.toHaveBeenCalled()
  await key(find('dialog'), 'Escape')
  expect(save).not.toHaveBeenCalled()
  expect(find('textarea').value).toBe('new-model')
  expect(name.value).toBe('Renamed')
  save.mockRejectedValueOnce(Error('write failed'))
  await click('儲存名稱')
  await click('捨棄其他變更並儲存')
  expect(save.mock.calls).toEqual([[{ action: 'rename', id: 'one', revision: 'r1', name: 'Renamed' }]])
  expect(find('textarea').value).toBe('new-model')
  expect(name.value).toBe('Renamed')
  await click('儲存名稱')
  await click('捨棄其他變更並儲存')
  expect(save).toHaveBeenCalledTimes(2)
  expect(find('.neo-provider-summary strong').textContent).toBe('Renamed')
  expect(await attemptLeave(leaveRef)).toBe(false)
})

it('defers key submission without clearing or staging the key while another edit is pending', async () => {
  const { leaveRef, save, name } = await editProviderWithSibling()
  const field = find('input[type=password]')
  await change(field, 'temporary-test-value')
  await click('儲存金鑰')
  expect(save).not.toHaveBeenCalled()
  expect(field.validity.valueMissing).toBe(false)
  expect(find('dialog').textContent).not.toContain('temporary-test-value')
  await click('繼續編輯')
  expect(save).not.toHaveBeenCalled()
  expect(field.validity.valueMissing).toBe(false)
  await change(name, 'Original')
  await click('儲存金鑰')
  expect(save).toHaveBeenCalledOnce()
  expect(find('dialog')).toBeNull()
  expect(await attemptLeave(leaveRef)).toBe(false)
})

it.each([
  ['models', '加入模型'],
  ['edit-model', '儲存模型'],
  ['catalog', '加入所選模型'],
  ['default', '設為預設'],
  ['credential', '儲存金鑰'],
])('requires explicit confirmation before %s can discard a pending rename', async (action, submit) => {
  const { leaveRef, save, name } = await editProviderWithSibling()
  if (action === 'models') {
    await click('新增模型')
    await change(find('textarea'), 'new-model')
  } else if (action === 'edit-model') {
    await click('編輯模型 tiny')
    await change(find('.neo-model-editor input[name=name]'), 'New model name')
  } else if (action === 'catalog') {
    await click('取得模型清單')
    await click('全選符合項目')
  } else if (action === 'credential') {
    await change(find('input[type=password]'), 'synthetic')
  }
  await click(submit)
  expect(save).not.toHaveBeenCalled()
  await click('繼續編輯')
  expect(name.value).toBe('Renamed')
  expect(save).not.toHaveBeenCalled()
  await click(submit)
  await click('捨棄其他變更並儲存')
  expect(save).toHaveBeenCalledOnce()
  expect(save.mock.calls[0][0]).toMatchObject({ id: 'one', revision: 'r1', action })
  expect(await attemptLeave(leaveRef)).toBe(false)
})

it('keeps search and fetch choices separate and sends only billing references', async () => {
  let state = webDefaults
  const save = vi.fn((next) => {
    state = { ...state,...next, revision: state.revision + 1 }
    return state
  })
  const bridge = bridgeFor({
    'extensions/list': () => ({ entries: [{id:'connected-services', enabled:true}] }),
    'settings/web-search': () => state,
    'settings/save-web-search': save,
  })
  await render(<WorkbenchSettings info={info} section="web-search" bridge={bridge} view={view} />)
  expect(button('網頁搜尋').getAttribute('aria-selected')).toBe('true')
  expect(named('搜尋結果數量')).toBeNull()
  await change(named('搜尋服務'), 'deepseek')
  await change(named('搜尋結果數量'), '51')
  expect(button('儲存搜尋設定').disabled).toBe(true)
  await change(named('搜尋結果數量'), '7')
  await change(named('搜尋計費連線'), 'ds')
  await change(named('網頁讀取服務'), 'http')
  expect(named('讀取計費連線')).toBeNull()
  expect(save).not.toHaveBeenCalled()
  await click('儲存搜尋設定')
  expect(save.mock.calls[0]).toEqual([{revision:0,searchProvider:'deepseek',fetchProvider:'http',count:7,maxUses:5,searchBilling:'ds',fetchBilling:'auto'}])
  await change(named('搜尋服務'), 'messages')
  expect(named('搜尋結果數量')).toBeNull()
  await change(named('每次請求的搜尋上限'), '0')
  expect(button('儲存搜尋設定').disabled).toBe(true)
  await change(named('每次請求的搜尋上限'), '2')
  await change(named('網頁讀取服務'), 'deepseek')
  expect(named('讀取計費連線').value).toBe('auto')
  await click('儲存搜尋設定')
  expect(save.mock.calls[1][0]).toMatchObject({revision:1, maxUses:2, searchProvider:'messages',fetchProvider:'deepseek'})
})

it('protects drafts from external changes and shows the missing account and services controls', async () => {
  const navigate = vi.fn()
  let state = {...webDefaults, accounts:[],searchProvider:'auto'}
  const bridge = bridgeFor({
    'extensions/list': () => ({ entries: [{ id:'connected-services',enabled:false }] }),
    'settings/web-search': () => state,
  })
  await render(<WorkbenchSettings info={info} section="web-search" bridge={bridge} navigate={navigate} />)
  expect(find('.neo-web-hint').textContent).toContain('尚無可用金鑰')
  await change(named('搜尋結果數量'), '15')
  state = {...state,revision:1,count:20}
  await bridge.emit('web-search/changed')
  expect(named('搜尋結果數量').value).toBe('15')
  expect(button('儲存搜尋設定').disabled).toBe(true)
  await click('重新載入')
  expect(named('搜尋結果數量').value).toBe('20')
  await click('前往工作區工具')
  expect(navigate).toHaveBeenCalledWith('extensions')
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

async function editProject(title) {
  await click('更多選項 ' + title)
  await click('編輯專案')
  const dialog = find('dialog[open]')
  expect(dialog.querySelector('h2').textContent).toBe('編輯專案')
  const name = dialog.querySelector('form input')
  expect(name.value).toBe(title)
  return name
}

it('edits only the chosen project, rejecting blanks without adopting the open workspace', async () => {
  const edit = vi.fn()
  const saveProject = vi.fn()
  const state = {
    revision: 'r1',
    folders: [{ id: info.sessionScope, project: 'one', path: info.workspace }],
    projects: [
      { id: 'one', name: '甲' },
      { id: 'two', name: '乙' },
    ],
  }
  await render(<ProjectLibrary nav={{ state, edit, saveProject }} />)
  expect(find('h1').textContent).toBe('專案')
  const name = await editProject('乙')
  expect(find('dialog [aria-label^="移除資料夾 "]')).toBeNull()
  await change(name, '   ')
  expect(button('儲存變更').disabled).toBe(true)
  await act(async () => name.form.requestSubmit())
  expect(saveProject).not.toHaveBeenCalled()
  expect(edit).not.toHaveBeenCalled()
  await change(name, ' 新名稱 ')
  await click('儲存變更')
  expect(saveProject.mock.calls).toStrictEqual([
    [
      expect.stringMatching(/\S/),
      { project: 'two', name: '新名稱', folderIds: [], primaryFolderId: null, revision: 'r1' },
    ],
  ])
  expect(find('dialog')).toBeNull()
  await editProject('甲')
  expect(named('移除資料夾 fixture').title).toBe(info.workspace)
  await click('取消')
  expect(saveProject).toHaveBeenCalledOnce()
  expect(edit).not.toHaveBeenCalled()
})

it('blocks a stale edit until the updated project is reopened and confirmed', async () => {
  const edit = vi.fn()
  const saveProject = vi.fn()
  const discard = vi.fn()
  const show = (revision, name) => {
    const folders = [{ id: info.sessionScope, path: info.workspace, project: 'one' }]
    const state = { revision, folders, projects: [{ id: 'one', name }] }
    return render(<ProjectLibrary nav={{ state, edit, saveProject, discard }} />)
  }
  await show(3, '原名')
  const name = await editProject('原名')
  await change(name, '本機草稿')
  expect(button('儲存變更').disabled).toBe(false)
  await show(4, '其他視窗的新名稱')
  expect(button('儲存變更').disabled).toBe(true)
  await act(async () => name.form.requestSubmit())
  expect(saveProject).not.toHaveBeenCalled()
  expect(edit).not.toHaveBeenCalled()
  expect(find('dialog [role="alert"]').textContent).toContain('專案清單已更新，請重新開啟編輯')
  expect(find('dialog form input').value).toBe('本機草稿')
  await click('取消')
  expect(discard).toHaveBeenCalledOnce()
  const fresh = await editProject('其他視窗的新名稱')
  expect(find('dialog [role="alert"]')).toBeNull()
  await change(fresh, '重新確認的名稱')
  await click('儲存變更')
  expect(saveProject.mock.calls).toStrictEqual([
    [
      expect.stringMatching(/\S/),
      {
        project: 'one',
        name: '重新確認的名稱',
        folderIds: [info.sessionScope],
        primaryFolderId: info.sessionScope,
        revision: 4,
      },
    ],
  ])
  expect(saveProject.mock.calls[0][0]).not.toBe(discard.mock.calls[0][0])
  expect(edit).not.toHaveBeenCalled()
  expect(find('dialog')).toBeNull()
})

async function openApprovalMenu() {
  const choose = vi.fn()
  const runtime = vi.fn(() => ({ configured: false, source: null, revision: 0 }))
  const grants = vi.fn(() => [])
  const bridge = bridgeFor({ 'tests/runtime': runtime, 'approval/grants': grants })
  function Composer() {
    const [open, setOpen] = useState(false)
    return (
      <>
        <ApprovalSelect compact value="ask-changes" choose={choose} manage={() => setOpen(true)} />
        {open && (
          <ConversationPermissions bridge={bridge} info={info} view={{ ...view, workspaceEdits: true }} close={() => setOpen(false)} />
        )}
      </>
    )
  }
  await render(<Composer />)
  const trigger = named('核準模式 · 要求核准')
  trigger.getBoundingClientRect = () => new window.DOMRect(16, 500, 180, 30)
  window.HTMLElement.prototype.scrollIntoView = () => {}
  await click(trigger.ariaLabel)
  expect(document.activeElement).toBe(named('要求核准'))
  expect(find('dialog')).toBeNull()
  expect(runtime).not.toHaveBeenCalled()
  expect(grants).not.toHaveBeenCalled()
  return { trigger, choose, runtime, grants }
}

it('keeps the current approval policy until a mode is chosen beside the composer', async () => {
  const { choose, runtime, grants } = await openApprovalMenu()
  await key(document.activeElement, 'Home')
  expect(document.activeElement).toBe(named('要求核准'))
  expect(named('要求核准').ariaChecked).toBe('true')
  expect(named('完整存取權').disabled).toBe(true)
  expect(choose).not.toHaveBeenCalled()
  await click('代我核准')
  expect(choose.mock.calls).toEqual([['delegate']])
  expect(runtime).not.toHaveBeenCalled()
  expect(grants).not.toHaveBeenCalled()
})

it('skips unavailable full access when moving between approval modes and conversation permissions', async () => {
  const { choose } = await openApprovalMenu()
  await key(document.activeElement, 'ArrowDown')
  expect(document.activeElement).toBe(named('代我核准'))
  expect(named('完整存取權').disabled).toBe(true)
  await key(document.activeElement, 'ArrowDown')
  expect(document.activeElement).toBe(button('會話權限'))
  await key(document.activeElement, 'ArrowDown')
  expect(document.activeElement).toBe(named('要求核准'))
  expect(named('要求核准').ariaChecked).toBe('true')
  expect(choose).not.toHaveBeenCalled()
})

it('opens conversation permissions from the composer menu without changing the selected mode', async () => {
  const { trigger, choose, runtime, grants } = await openApprovalMenu()
  await key(document.activeElement, 'End')
  expect(document.activeElement).toBe(button('會話權限'))
  expect(button('會話權限').getAttribute('role')).toBe('menuitem')
  await click('會話權限')
  expect(find('[role="menu"]')).toBeNull()
  expect(find('dialog[open] h2').textContent).toBe('會話權限')
  expect(runtime).not.toHaveBeenCalled()
  expect(find('dialog').textContent).not.toMatch(/Linux|WSL2|Git 提案/)
  expect(find('dialog').textContent).toContain('改檔或執行指令前會先問你')
  expect(find('dialog').textContent).toContain('可讀寫工作區外的檔案及使用網路')
  expect(grants.mock.calls).toStrictEqual([[{ sessionId: view.sessionId }]])
  await click('關閉')
  expect(find('dialog')).toBeNull()
  expect(document.activeElement).toBe(trigger)
  expect(choose).not.toHaveBeenCalled()
})

it('uses the active approval policy for the workspace, other project folders and local commands', async () => {
  const bridge = bridgeFor({
    'approval/grants': () => [],
    'project/sources': () => [{ id: 'other', workspace: '/other', available: true }],
  })
  const session = { ...view, workspaceEdits: true, hasProjectSources: true }
  const show = (policy, restorePending = false) => render(
    <ConversationPermissions bridge={bridge} info={info} view={session} approvalPolicy={policy} restorePending={restorePending} />,
  )
  await show('delegate')
  expect(find('dialog .neo-pref-tag').textContent).toBe('代我核准')
  expect(find('dialog').textContent).toContain('AI 只審查需要額外核准的操作')
  expect(find('.neo-permission-sources').textContent).toContain('核准後直接寫入工作區')
  await show('full-access')
  expect(find('dialog .neo-pref-tag').textContent).toBe('完整存取權')
  expect(find('dialog').textContent).toContain('應用程式、滑鼠和鍵盤仍須另行授權')
  expect(find('dialog').textContent).toContain('已啟動的指令可能繼續執行')
  expect(find('dialog').textContent).not.toMatch(/核准後直接寫入|每次都需要你確認|寫入前詢問/)
  expect(find('.neo-permission-sources').textContent).toContain('可直接寫入工作區')
  await show('ask-changes', true)
  expect(find('dialog .neo-pref-tag').textContent).toBe('完整存取權 · 待驗證')
  expect(find('dialog .neo-pref-tag').dataset.fullAccess).toBeUndefined()
  expect(find('dialog').textContent).not.toMatch(/免逐次核准|可直接寫入|改檔或執行指令前會先問你/)
  await show('scoped')
  expect(find('dialog').textContent).toContain('此會話只允許先前授權的操作')
  expect(find('dialog').textContent).not.toMatch(/完整存取權|可直接寫入|本機指令/)
  expect(find('.neo-permission-sources').textContent).toContain('工作區唯讀')
})

const choice = { profile: 'first', model: 'example' }
const replacement = { ...choice, profile: 'second' }

async function openAgentPreferences(handlers, leaveRef) {
  const bridge = bridgeFor({
    'settings/question-wait': () => ({ revision: 1, idleMinutes: 5 }),
    'settings/subagent-capacity': () => ({ revision: 0, maxActiveSubagents: 8 }),
    'settings/role-models': () => ({ revision: 2, shared: null, byRole: {} }),
    ...handlers,
  })
  await render(<WorkbenchSettings section="agents" info={info} bridge={bridge} leaveRef={leaveRef} />)
  return bridge
}

const capacityLabel = '同時執行的子代理數'
const saveCapacity = '儲存子代理數量上限'
const agentDefaults = {
  models: () => ({ choices: [] }),
  'settings/reviewer': () => ({ revision: 0, reviewer: null }),
}

it('keeps a pending subagent limit but lets restored values leave without confirmation', async () => {
  const leaveRef = React.createRef()
  await openAgentPreferences(agentDefaults, leaveRef)
  const field = named(capacityLabel)
  expect(await attemptLeave(leaveRef)).toBe(false)
  await change(field, '12')
  expect(await attemptLeave(leaveRef)).toBe(true)
  await click('繼續編輯')
  expect(field.value).toBe('12')
  await change(field, '8')
  expect(await attemptLeave(leaveRef)).toBe(false)
})

it('offers one shared subagent limit and only saves a changed positive safe integer', async () => {
  const pending = Promise.withResolvers()
  const save = vi.fn(() => pending.promise)
  await openAgentPreferences({ ...agentDefaults, 'settings/save-subagent-capacity': save })
  const field = named(capacityLabel)
  expect(field.value).toBe('8')
  expect(field.min).toBe('1')
  expect(field.max).toBe(String(Number.MAX_SAFE_INTEGER))
  expect(document.querySelectorAll('.neo-subagent-capacity input')).toHaveLength(1)
  expect(field.closest('.neo-pref-card').querySelectorAll('[data-role-key]')).toHaveLength(6)
  expect(field.form.textContent).toMatch(/所有角色共用.*下次啟動或恢復.*執行中的工作不受影響/)
  expect(named(saveCapacity).disabled).toBe(true)
  for (const value of ['', '0', '-1', '1.5', '9007199254740992']) {
    await change(field, value)
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(field.form.querySelector('[role=alert]').textContent).toContain('大於零的整數')
    await act(async () => field.form.requestSubmit())
  }
  expect(save).not.toHaveBeenCalled()
  await change(field, '1')
  expect(named(saveCapacity).disabled).toBe(false)
  await key(field, 'Escape')
  expect(field.value).toBe('8')
  await change(field, String(Number.MAX_SAFE_INTEGER))
  expect(named(saveCapacity).disabled).toBe(false)
  await change(field, '12')
  await act(async () => { field.form.requestSubmit(); field.form.requestSubmit() })
  expect(save.mock.calls).toStrictEqual([[{ revision: 0, maxActiveSubagents: 12 }]])
  expect(field.disabled).toBe(true)
  await act(async () => pending.resolve({ revision: 1, maxActiveSubagents: 12 }))
  expect(field.value).toBe('12')
  expect(field.disabled).toBe(false)
  expect(named(saveCapacity).disabled).toBe(true)
})

it('protects an unsaved subagent limit from another window and reloads only on request', async () => {
  let current = { revision: 2, maxActiveSubagents: 4 }
  const save = vi.fn()
  const bridge = await openAgentPreferences({
    ...agentDefaults,
    'settings/subagent-capacity': () => current,
    'settings/save-subagent-capacity': save,
  })
  const field = named(capacityLabel)
  expect(field.value).toBe('4')
  await change(field, '5')
  current = { revision: 3, maxActiveSubagents: 3 }
  await bridge.emit('subagent-capacity/changed')
  expect(field.value).toBe('5')
  expect(field.form.querySelector('[role=alert]').textContent).toContain('上限已有變更')
  expect(named(saveCapacity)).toBeNull()
  await act(async () => field.form.requestSubmit())
  expect(save).not.toHaveBeenCalled()
  await act(async () => field.form.querySelector('button').click())
  expect(field.value).toBe('3')
  expect(field.form.querySelector('[role=alert]')).toBeNull()
  expect(save).not.toHaveBeenCalled()
})

it('keeps a newer saved limit if an earlier focus refresh finishes late', async () => {
  const delayed = Promise.withResolvers()
  const read = vi.fn().mockResolvedValueOnce({ revision: 2, maxActiveSubagents: 8 })
    .mockReturnValueOnce(delayed.promise)
  const save = vi.fn().mockResolvedValueOnce({ revision: 3, maxActiveSubagents: 6 })
  await openAgentPreferences({
    ...agentDefaults,
    'settings/subagent-capacity': read,
    'settings/save-subagent-capacity': save,
  })
  const field = named(capacityLabel)
  await act(async () => window.dispatchEvent(new window.Event('focus')))
  expect(read).toHaveBeenCalledTimes(2)
  await change(field, '6')
  await click(saveCapacity)
  await act(async () => delayed.resolve({ revision: 2, maxActiveSubagents: 8 }))
  expect(field.value).toBe('6')
  expect(named(saveCapacity).disabled).toBe(true)
  expect(save).toHaveBeenCalledExactlyOnceWith({ revision: 2, maxActiveSubagents: 6 })
})

it('allows retrying a failed limit read and never reports an unsuccessful write as saved', async () => {
  const read = vi.fn().mockRejectedValueOnce(Error('read failed')).mockResolvedValue({ revision: 3, maxActiveSubagents: 2 })
  const save = vi.fn().mockRejectedValueOnce(Error('write failed'))
  await openAgentPreferences({
    ...agentDefaults,
    'settings/subagent-capacity': read,
    'settings/save-subagent-capacity': save,
  })
  const field = named(capacityLabel)
  expect(field.disabled).toBe(true)
  expect(field.form.textContent).toContain('read failed')
  await act(async () => field.form.querySelector('button').click())
  expect(field.value).toBe('2')
  await change(field, '6')
  await click(saveCapacity)
  expect(field.form.textContent).toContain('write failed')
  expect(field.value).toBe('6')
  await act(async () => field.form.querySelector('button').click())
  expect(field.value).toBe('2')
  expect(save.mock.calls).toStrictEqual([[{ revision: 3, maxActiveSubagents: 6 }]])
})

it('keeps the review model after role preferences with its own selection and revision', async () => {
  const role = { profile: 'team', model: 'role-model' }
  const models = vi.fn(() => ({ choices: [role, choice] }))
  const read = vi.fn(() => ({ revision: 7, reviewer: null }))
  const save = vi.fn(({ revision, selection }) => ({
    revision: revision + 1,
    reviewer: selection && { selection },
  }))
  await openAgentPreferences({
    models,
    'settings/role-models': () => ({ revision: 3, byRole: { reviewer: role } }),
    'settings/reviewer': read,
    'settings/save-reviewer': save,
  })
  const groups = [...find('[data-settings-page="agents"]').querySelectorAll(':scope > .neo-pref-group')]
  expect(groups.map((group) => group.querySelector('h4').textContent)).toEqual([
    '問題卡',
    '背景工作',
    '子代理的模型偏好',
    '代審模型',
  ])
  const [roles, reviewer] = groups.slice(2, 4)
  const roleModel = () =>
    roles.querySelector('[aria-label="獨立複核"] [aria-label^="工作模型"]').textContent.trim()
  expect(roleModel()).toBe('role-model')
  expect(reviewer.contains(button('工作模型 · 選擇模型'))).toBe(true)
  expect(reviewer.contains(button('儲存代審模型'))).toBe(true)
  expect(button('儲存代審模型').disabled).toBe(true)
  expect(read).toHaveBeenCalledOnce()
  expect(models.mock.calls).toStrictEqual([[{ refresh: false }]])
  await click('工作模型 · 選擇模型')
  await click('example · first')
  expect(save).not.toHaveBeenCalled()
  expect(reviewer.textContent).toContain('尚未儲存')
  await click('儲存代審模型')
  expect(save.mock.calls).toStrictEqual([[{ revision: 7, selection: choice }]])
  expect(roleModel()).toBe('role-model')
  await click('取消代審模型')
  expect(save.mock.calls).toStrictEqual([
    [{ revision: 7, selection: choice }],
    [{ revision: 8, selection: null }],
  ])
  expect(button('儲存代審模型').disabled).toBe(true)
  expect(button('取消代審模型')).toBeUndefined()
  expect(roleModel()).toBe('role-model')
})

it('does not prompt for a reviewer selection restored to its original route', async () => {
  const leaveRef = React.createRef()
  await openAgentPreferences({
    'settings/reviewer': () => ({ revision: 4, reviewer: { selection: choice } }),
    models: () => ({ choices: [choice, replacement], preferred: choice }),
  }, leaveRef)
  await click('工作模型 · example')
  await click('example · second')
  expect(await attemptLeave(leaveRef)).toBe(true)
  await click('繼續編輯')
  await click('工作模型 · example')
  await click('example · first')
  expect(await attemptLeave(leaveRef)).toBe(false)
})

it('keeps an unsaved reviewer across model refreshes without falling back to another profile', async () => {
  let choices = [choice, replacement]
  const save = vi.fn(({ selection }) => ({ revision: 5, reviewer: { selection } }))
  const bridge = await openAgentPreferences({
    'settings/reviewer': () => ({ revision: 4, reviewer: { selection: choice } }),
    'settings/save-reviewer': save,
    models: () => ({ choices, preferred: choice }),
  })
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
    'teammates/mode/read': () => ({ eligible: true, enabled: false }),
    'ptc/mode/read': () => ({ eligible: true, enabled: false, readOnly: true }),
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
  await click('加入輸入框')
  expect(read.mock.calls).toStrictEqual([[{ id: skill.id }]])
  await show('two', second)
  await act(async () => pending.resolve(result))
  expect(first).not.toHaveBeenCalled()
  expect(second).not.toHaveBeenCalled()
  await click('加入輸入框')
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
  const bridge = await openAgentPreferences({
    'settings/reviewer': () => ({ revision: 4, reviewer: { selection: choice } }),
    'settings/save-reviewer': save,
    models: () => ({ choices: [choice, replacement], preferred: choice }),
  })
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

it('does not revert the reviewer when catalog and reviewer reads finish after a save', async () => {
  const pending = Promise.withResolvers()
  const catalog = Promise.withResolvers()
  const stale = Promise.withResolvers()
  const choices = [choice, replacement]
  const original = { revision: 1, reviewer: { selection: choice } }
  const read = vi.fn().mockResolvedValueOnce(original).mockReturnValueOnce(stale.promise)
  const models = vi
    .fn()
    .mockResolvedValueOnce({ choices, preferred: choice })
    .mockReturnValueOnce(catalog.promise)
  const bridge = await openAgentPreferences({
    'settings/reviewer': read,
    'settings/save-reviewer': () => pending.promise,
    models,
  })
  await click('工作模型 · example')
  await click('example · second')
  await click('儲存代審模型')
  expect(button('儲存代審模型').disabled).toBe(true)
  await bridge.emit('models/changed')
  expect(read).toHaveBeenCalledTimes(2)
  expect(models.mock.calls).toStrictEqual([[{ refresh: false }], [{ refresh: true }]])
  await act(async () => pending.resolve({ revision: 2, reviewer: { selection: replacement } }))
  await act(async () => catalog.resolve({ choices, preferred: choice }))
  await act(async () => stale.resolve(original))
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
