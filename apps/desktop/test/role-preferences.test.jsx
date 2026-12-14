import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { RoleModelSettings } from '../src/RoleModels.jsx'
import { useWorkModelChoices } from '../src/WorkControls.jsx'

vi.mock('../build/retained.mjs', () => ({ listenForegroundEscape: () => () => {} }))

const selection = { profile: 'fixture-west', model: 'sample', protocol: 'openai-compatible' }
const high = { ...selection, reasoningEffort: 'high' }
const low = { ...selection, reasoningEffort: 'low' }
const route = { ...selection, providerLabel: '測試供應商', reasoningEfforts: ['low', 'high'] }
const other = { ...route, profile: 'fixture-east' }
let dom, root

beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>', { url: 'http://127.0.0.1/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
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
    await act(async () => root.unmount())
  } finally {
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

function Preferences({ bridge, scope }) {
  const directory = useWorkModelChoices(bridge, scope)
  return <RoleModelSettings bridge={bridge} directory={directory} />
}

async function mount({ shared, byRole = {}, choices = [route], firstError } = {}) {
  const listeners = new Set()
  const unexpected = []
  onTestFinished(() => expect(unexpected).toEqual([]))
  const host = {
    settings: { revision: 3, byRole, ...(shared && { shared }) },
    choices,
    read: vi.fn(() => structuredClone(host.settings)),
    save: vi.fn(({ revision, role, selection }) => {
      if (revision !== host.settings.revision) throw Error('角色的模型設定已變更，請重新讀取。')
      const next = structuredClone(host.settings)
      next.revision++
      if (role === null) {
        if (selection) next.shared = selection
        else delete next.shared
      } else if (selection) next.byRole[role] = selection
      else delete next.byRole[role]
      host.settings = next
      return structuredClone(next)
    }),
    emit(event) {
      return act(async () => {
        for (const listener of [...listeners]) listener(event)
      })
    },
  }
  if (firstError) host.read.mockRejectedValueOnce(Error(firstError))
  let cached
  const bridge = {
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async request(method, params) {
      if (method === 'settings/role-models') return host.read()
      if (method === 'settings/save-role-model') return host.save(params)
      if (method === 'models') {
        // A different host can update providers without invalidating this host's cache.
        if (!cached || params?.refresh) cached = { choices: host.choices }
        return structuredClone(cached)
      }
      unexpected.push(method)
      throw Error('Unexpected request ' + method)
    },
  }
  await act(async () => root.render(<Preferences bridge={bridge} scope="fixture" />))
  return host
}

const row = (role) => document.querySelector('[role="group"][data-role-key="' + role + '"]')
const model = (role) => row(role).querySelector('button[aria-label^="工作模型"]')
const effortButton = (role) => row(role).querySelector('button[aria-label^="工作思考強度"]')
const effort = (role) => effortButton(role).textContent.trim()
const option = (profile) =>
  [...document.querySelectorAll('[role="dialog"] button[aria-pressed]')].find((el) =>
    el.ariaLabel?.includes(profile),
  )
const button = (name) =>
  [...document.querySelectorAll('button')].find((el) => (el.ariaLabel ?? el.textContent.trim()) === name)
const refocus = () => act(async () => window.dispatchEvent(new window.Event('focus')))

function expectSave(save, role, selection, revision = 3) {
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision, role, selection }))
  expect(save.mock.calls[0][0].effortOnly).not.toBe(true)
}

async function click(target) {
  const el = typeof target === 'string' ? button(target) : target
  expect(el, typeof target === 'string' ? target : 'Missing button').toBeTruthy()
  expect(el.disabled).toBe(false)
  await act(async () => {
    el.focus()
    expect(document.activeElement === el).toBe(true)
    el.click()
  })
}

it.each([
  ['role override', 'reviewer', 'direct', { shared: low, byRole: { reviewer: high } }],
  ['inherited model', 'reviewer', 'shared', { shared: high }],
  ['shared default', '', 'direct', { shared: high }],
])('preserves High and the %s when reselecting the checked model', async (_, key, source, init) => {
  const { save } = await mount(init)
  expect(effort(key)).toBe('High')
  expect(row(key).dataset.source).toBe(source)
  await click(model(key))
  const current = option(route.profile)
  expect(current.ariaPressed).toBe('true')
  await click(current)
  expect.soft(save).not.toHaveBeenCalled()
  expect.soft(row(key).dataset.source).toBe(source)
  expect(effort(key)).toBe('High')
})

it('keeps a role on the shared model when the checked effort is reselected', async () => {
  const host = await mount({ shared: high })
  await click(effortButton('reviewer'))
  expect(button('High').ariaPressed).toBe('true')
  await click('High')
  expect(host.save).not.toHaveBeenCalled()
  host.settings = { revision: 4, shared: low, byRole: {} }
  await host.emit({ type: 'role-models/changed', revision: 4 })
  expect(row('reviewer').dataset.source).toBe('shared')
  expect(effort('reviewer')).toBe('Low')
})

it.each([
  ['direct', 'reviewer', { byRole: { reviewer: high } }],
  ['shared', null, { shared: high }],
])('requires explicit confirmation of the changed %s route and keeps High', async (source, owner, init) => {
  const { save } = await mount(init)
  const message = '這個角色的連線無法核對。請重新確認模型和提供商。'
  save.mockRejectedValueOnce(Object.assign(Error(message), { code: 'ROLE_ROUTE_CHANGED' }))
  await click(effortButton('reviewer'))
  await click('Low')
  const edit = { revision: 3, role: 'reviewer', selection: low, effortOnly: true }
  expect(save.mock.calls).toStrictEqual([[edit]])
  expect(document.querySelector('[role="alert"]').textContent).toContain(message)
  expect(effort('reviewer')).toBe('High')
  expect(row('reviewer').dataset.source).toBe(source)

  // A failed effort change must never become a full model save on its own.
  await click(model(owner ?? ''))
  await click(option(route.profile))
  expect(save.mock.calls).toStrictEqual([[edit]])
  const confirm = [...document.querySelectorAll('button')].find((el) =>
    /重新確認/.test(el.ariaLabel ?? el.textContent),
  )
  expect(confirm, 'Missing explicit confirmation for the changed route').toBeDefined()
  await click(confirm)
  expect(save.mock.calls).toStrictEqual([[edit], [{ revision: 3, role: owner, selection: high }]])
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(effort('reviewer')).toBe('High')
  expect(row('reviewer').dataset.source).toBe(source)
})

it('reloads the latest role preference on focus and uses its revision for the next reset', async () => {
  const host = await mount({ byRole: { reviewer: high } })
  expect(effort('reviewer')).toBe('High')
  host.settings = { revision: 4, byRole: { reviewer: low } }
  await refocus()
  expect(effort('reviewer')).toBe('Low')
  expect(host.save).not.toHaveBeenCalled()
  await click('恢復預設 · 獨立複核')
  expectSave(host.save, 'reviewer', null, 4)
  expect(row('reviewer').dataset.source).toBe('leader')
})

it('keeps a newer role update when an earlier read finishes late', async () => {
  const host = await mount({ byRole: { reviewer: high } })
  const pending = Promise.withResolvers()
  host.read.mockReturnValueOnce(pending.promise)
  await host.emit({ type: 'role-models/changed', revision: 4 })
  host.settings = { revision: 5, byRole: { reviewer: low } }
  await host.emit({ type: 'role-models/changed', revision: 5 })
  expect(effort('reviewer')).toBe('Low')
  await act(async () => pending.resolve({ revision: 4, byRole: { reviewer: high } }))
  expect(effort('reviewer')).toBe('Low')
  expect(host.save).not.toHaveBeenCalled()
})

it('shows the winning edit without replaying a reset rejected for a stale revision', async () => {
  const host = await mount({ byRole: { reviewer: high } })
  host.settings = { revision: 4, byRole: { reviewer: low } }
  await click('恢復預設 · 獨立複核')
  expectSave(host.save, 'reviewer', null)
  expect(document.querySelector('[role="alert"]').textContent).toContain('設定已變更')
  expect(effort('reviewer')).toBe('Low')
  expect(row('reviewer').dataset.source).toBe('direct')
})

it.each(['focus', 'models/changed'])('refreshes the open model picker on %s', async (type) => {
  const host = await mount({ shared: high })
  await click(model('reviewer'))
  expect(option(route.profile).ariaPressed).toBe('true')
  host.choices = [other]
  if (type === 'focus') await refocus()
  else await host.emit({ type })
  expect(option(route.profile)?.ariaLabel).toBeUndefined()
  expect(option(other.profile).ariaPressed).toBe('false')
  expect(row('reviewer').textContent).toContain('模型無法使用')
  expect(host.save).not.toHaveBeenCalled()
})

it('does not mark the same provider and model on a different protocol as selected', async () => {
  const replacement = { ...route, protocol: 'openai-responses' }
  const { save } = await mount({ byRole: { reviewer: high }, choices: [replacement] })
  expect(row('reviewer').textContent).toContain('模型無法使用')
  await click(model('reviewer'))
  const candidate = option(route.profile)
  expect.soft(candidate.ariaPressed).toBe('false')
  expect.soft(candidate.querySelectorAll('.lucide-check')).toHaveLength(0)
  expect(save).not.toHaveBeenCalled()
  await click(candidate)
  expectSave(save, 'reviewer', { ...selection, protocol: replacement.protocol })
  expect(row('reviewer').textContent).not.toContain('模型無法使用')
  await click(model('reviewer'))
  expect(option(route.profile).ariaPressed).toBe('true')
  expect(option(route.profile).querySelector('.lucide-check')).not.toBeNull()
})

it('identifies the selected profile in the row and accessible name when provider names match', async () => {
  const { save } = await mount({ byRole: { reviewer: selection }, choices: [route, other] })
  const check = (current, inactive) => {
    for (const text of [row('reviewer').textContent, model('reviewer').ariaLabel]) {
      expect.soft(text).toContain(current.profile)
      expect(text).not.toContain(inactive.profile)
    }
  }
  check(route, other)
  await click(model('reviewer'))
  expect(option(route.profile).ariaPressed).toBe('true')
  expect(option(other.profile).ariaPressed).toBe('false')
  await click(option(other.profile))
  expectSave(save, 'reviewer', { ...selection, profile: other.profile })
  check(other, route)
})

function expectFocus(...targets) {
  const active = document.activeElement
  expect(targets.includes(active), 'Focus is on ' + (active.ariaLabel || active.tagName)).toBe(true)
  expect(active.disabled).toBe(false)
}

it('returns focus to the model in the same row after a reset to the shared default', async () => {
  const { save } = await mount({ shared: low, byRole: { reviewer: high } })
  await click('恢復預設 · 獨立複核')
  expectSave(save, 'reviewer', null)
  expect(row('reviewer').dataset.source).toBe('shared')
  expect(effort('reviewer')).toBe('Low')
  expectFocus(model('reviewer'))
})

it('moves focus to a neighbouring control after removing the last custom role', async () => {
  const { save } = await mount({ byRole: { writer: high } })
  await click('移除指定模型 · writer')
  expectSave(save, 'writer', null)
  expect(row('writer')).toBeNull()
  expectFocus(model('diagnostician'), button('自訂角色'))
})

it('returns focus to the add button on cancel without creating an override', async () => {
  const { save } = await mount()
  await click('自訂角色')
  expectFocus(document.querySelector('input[aria-label="角色 ID"]'))
  await click('取消')
  expect(save).not.toHaveBeenCalled()
  expectFocus(button('自訂角色'))
})

it('keeps focus in role settings after creating a custom role with the picker', async () => {
  const { save } = await mount()
  await click('自訂角色')
  const input = document.querySelector('input[aria-label="角色 ID"]')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'writer')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await click('工作模型 · 選擇模型')
  await click(option(route.profile))
  expectSave(save, 'writer', selection)
  expect(row('writer').dataset.source).toBe('direct')
  expectFocus(model('writer'), button('自訂角色'))
})

it('retries a failed initial role read in place and restores all rows and the add action', async () => {
  const { read, save } = await mount({ shared: high, firstError: '角色設定暫時無法讀取' })
  expect(document.querySelector('[role="alert"]').textContent).toContain('角色設定暫時無法讀取')
  expect(row('reviewer')).toBeNull()
  await click('重新讀取角色設定')
  expect(read).toHaveBeenCalledTimes(2)
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(button('重新讀取角色設定')).toBeUndefined()
  const roles = document.querySelectorAll('[role="group"][data-role-key]')
  expect(Array.from(roles, (el) => el.dataset.roleKey).sort()).toEqual([
    '',
    'architect',
    'diagnostician',
    'implementer',
    'reviewer',
    'test_engineer',
  ])
  expect(effort('reviewer')).toBe('High')
  expect(button('自訂角色').disabled).toBe(false)
  expect(save).not.toHaveBeenCalled()
})
