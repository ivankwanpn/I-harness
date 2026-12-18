import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { rendererLanguage } from '../scripts/renderer-language.mjs'

const app = fileURLToPath(new URL('../', import.meta.url))
const entry = `
  export { initializeLanguage, setLanguage, useLanguage, ui } from './ui-language.mjs'
  export { TeamModeControl, TeamRecoveryControl } from './TeamModeControl.jsx'
`
let script, dom, ui, root, stop, main, listeners, bridge, current, calls, setBehavior

beforeAll(async () => {
  const { outputFiles } = await build({
    absWorkingDir: app,
    stdin: { contents: entry, resolveDir: path.join(app, 'src') },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'chrome130',
    external: ['react', 'react-dom', 'lucide-react'],
    plugins: [rendererLanguage(app)],
  })
  script = new Script(outputFiles[0].text)
})

beforeEach(() => {
  dom = new JSDOM('<main></main>', { url: 'http://127.0.0.1/' })
  const { window } = dom
  const module = {}
  script.runInNewContext({
    module,
    require: createRequire(import.meta.url),
    window,
    document: window.document,
    localStorage: window.localStorage,
    crypto: window.crypto,
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
  })
  ui = module.exports
  stop = ui.initializeLanguage()
  main = window.document.querySelector('main')
  listeners = new Set()
  calls = []
  current = { enabled: false, eligible: true, busy: false }
  setBehavior = undefined
  bridge = {
    request: vi.fn(async (kind, params) => {
      calls.push([kind, params])
      if (kind === 'teammates/mode/read') return { ...current }
      if (kind === 'teammates/mode') {
        if (setBehavior) return setBehavior(params)
        current = { ...current, enabled: params.enabled, busy: false }
        return { enabled: params.enabled, birth: 'b'.repeat(64) }
      }
      throw new Error('Unexpected RPC ' + kind)
    }),
    onEvent: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
})

afterEach(async () => {
  try {
    if (root) await act(async () => root.unmount())
  } finally {
    root = undefined
    stop?.()
    dom.window.close()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  }
})

async function mount(props = {}) {
  const { window } = dom
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(main)
  const element = React.createElement(
    function LanguageRoot() {
      ui.useLanguage()
      return React.createElement(ui.TeamModeControl, {
        bridge,
        sessionId: 's1',
        view: { birth: 'b'.repeat(64), pending: [] },
        ...props,
      })
    },
  )
  await act(async () => root.render(element))
  return element
}

async function rerender(props) {
  const element = React.createElement(
    function LanguageRoot() {
      ui.useLanguage()
      return React.createElement(ui.TeamModeControl, { bridge, sessionId: 's1', view: { birth: 'b'.repeat(64), pending: [] }, ...props })
    },
  )
  await act(async () => root.render(element))
}

async function emit(event) {
  await act(async () => {
    for (const listener of [...listeners]) listener(event)
    await Promise.resolve()
  })
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const switchButton = () => main.querySelector('[role="switch"]')

test('TeamRecoveryControl separates blocked from abandoned-unknown and requires per-member explicit confirmation plus reason', async () => {
  const { window } = dom
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const blockedAgent = {
    id: 'alpha',
    name: 'alpha',
    role: 'implementer',
    status: 'blocked',
    blocked: true,
    recovery: { code: 'orphan-running', turnId: 'turn-a-1' },
    lastReceipt: null,
  }
  const abandonedAgent = {
    id: 'beta',
    name: 'beta',
    role: 'reviewer',
    status: 'abandoned-unknown',
    blocked: false,
    recovery: { code: 'orphan-running', turnId: 'turn-b-1' },
    disposition: {
      outcome: 'abandoned-unknown',
      code: 'orphan-running',
      turnId: 'turn-b-1',
      operatorId: 'desktop-window',
      reason: 'operator note for beta',
    },
    lateTerminalFact: { turnId: 'turn-b-1', status: 'failed', summary: '{"status":"failed"}' },
    lastReceipt: null,
  }
  let state = {
    supported: true,
    revision: 4,
    agents: [blockedAgent, abandonedAgent],
    blockedAgents: [blockedAgent],
    abandonedAgents: [abandonedAgent],
  }
  bridge.request = vi.fn(async (kind, params) => {
    calls.push([kind, params])
    if (kind === 'teammates/quarantine/read') return { ...state }
    if (kind === 'teammates/quarantine/abandon') {
      state = {
        supported: true,
        revision: 5,
        agents: [{ ...blockedAgent, status: 'abandoned-unknown', blocked: false, disposition: { outcome: 'abandoned-unknown', ...params } }, abandonedAgent],
        blockedAgents: [],
        abandonedAgents: [abandonedAgent],
      }
      return { status: 'applied', revision: 5 }
    }
    throw new Error('Unexpected RPC ' + kind)
  })
  const { createRoot } = await import('react-dom/client')
  root = createRoot(main)
  await act(async () => {
    root.render(
      React.createElement(function LanguageRoot() {
        ui.useLanguage()
        return React.createElement(ui.TeamRecoveryControl, {
          bridge,
          sessionId: 's1',
          view: { birth: 'b'.repeat(64), pending: [] },
        })
      }),
    )
  })
  await flush()
  expect(calls[0]).toEqual(['teammates/quarantine/read', { sessionId: 's1' }])
  const blocked = main.querySelector('[data-recovery-group="blocked"]')
  const abandoned = main.querySelector('[data-recovery-group="abandoned-unknown"]')
  expect(blocked).toBeTruthy()
  expect(abandoned).toBeTruthy()
  expect(blocked.textContent).toContain('alpha')
  expect(blocked.textContent).not.toContain('beta')
  expect(abandoned.textContent).toContain('beta')
  expect(abandoned.textContent).not.toContain('alpha')
  expect(abandoned.textContent).toContain('operator note for beta')
  expect(abandoned.textContent).toContain('desktop-window')
  expect(abandoned.textContent).toContain('turn-b-1')
  expect(abandoned.textContent).toContain('abandoned-unknown')
  expect(abandoned.textContent).toContain('副作用與成本未知')
  expect(abandoned.textContent).toContain('一次付費回合')
  expect(abandoned.textContent).toContain('不會自動重試')
  expect(abandoned.textContent).toContain('晚到的 terminal 事實')
  expect(abandoned.textContent).toContain('failed')
  // No auto action or clear-all: the only control is the per-member explicit action.
  expect(calls.filter(([kind]) => kind === 'teammates/quarantine/abandon')).toEqual([])
  expect(main.textContent).not.toMatch(/全部清除|clear all/i)
  await act(async () => {
    blocked.querySelector('button').click()
  })
  await flush()
  const group = blocked.querySelector('[role="group"]')
  expect(group.textContent).toContain('副作用與 token 成本未知')
  expect(group.textContent).toContain('可能喚醒閒置中的父代理並觸發一次實際付費回合')
  expect(group.textContent).toContain('不會自動重試此處置')
  const textarea = group.querySelector('textarea')
  const checkbox = group.querySelector('input[type="checkbox"]')
  const confirm = [...group.querySelectorAll('button')].find((button) => button.textContent.includes('確認記錄未知處置'))
  expect(confirm.disabled).toBe(true)
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
  await act(async () => {
    setter.call(textarea, '  operator verified unknown state  ')
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await flush()
  expect(confirm.disabled).toBe(true)
  await act(async () => {
    checkbox.click()
  })
  await flush()
  expect(confirm.disabled).toBe(false)
  await act(async () => {
    confirm.click()
  })
  await flush()
  expect(calls.filter(([kind]) => kind === 'teammates/quarantine/abandon')).toEqual([
    [
      'teammates/quarantine/abandon',
      {
        sessionId: 's1',
        memberId: 'alpha',
        turnId: 'turn-a-1',
        code: 'orphan-running',
        reason: 'operator verified unknown state',
      },
    ],
  ])
  expect(calls.filter(([kind]) => kind === 'teammates/quarantine/abandon')[0][1]).not.toHaveProperty('operatorId')
  expect(calls.filter(([kind]) => kind === 'teammates/quarantine/read')).toHaveLength(2)
  expect(main.querySelector('[data-recovery-group="blocked"]')).toBeNull()
}, 15000)

test('TeamRecoveryControl surfaces the specific abandon failure and keeps the confirmed form for retry', async () => {
  const { window } = dom
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const blockedAgent = {
    id: 'alpha',
    name: 'alpha',
    role: 'implementer',
    status: 'blocked',
    blocked: true,
    recovery: { code: 'orphan-running', turnId: 'turn-a-1' },
    lastReceipt: null,
  }
  const state = {
    supported: true,
    revision: 4,
    agents: [blockedAgent],
    blockedAgents: [blockedAgent],
    abandonedAgents: [],
  }
  bridge.request = vi.fn(async (kind) => {
    calls.push([kind])
    if (kind === 'teammates/quarantine/read') return { ...state }
    if (kind === 'teammates/quarantine/abandon') {
      throw new Error('MODEL_NOT_CONFIGURED · 請先在工作台選擇模型。')
    }
    throw new Error('Unexpected RPC ' + kind)
  })
  const { createRoot } = await import('react-dom/client')
  root = createRoot(main)
  await act(async () => {
    root.render(
      React.createElement(function LanguageRoot() {
        ui.useLanguage()
        return React.createElement(ui.TeamRecoveryControl, {
          bridge,
          sessionId: 's1',
          view: { birth: 'b'.repeat(64), pending: [] },
        })
      }),
    )
  })
  await flush()
  const blocked = main.querySelector('[data-recovery-group="blocked"]')
  await act(async () => {
    blocked.querySelector('button').click()
  })
  await flush()
  const group = blocked.querySelector('[role="group"]')
  const textarea = group.querySelector('textarea')
  const checkbox = group.querySelector('input[type="checkbox"]')
  const confirm = [...group.querySelectorAll('button')].find((button) => button.textContent.includes('確認記錄未知處置'))
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
  await act(async () => {
    setter.call(textarea, 'operator confirmed unknown state')
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await flush()
  await act(async () => {
    checkbox.click()
  })
  await flush()
  await act(async () => {
    confirm.click()
  })
  await flush()
  const alert = group.querySelector('[role="alert"]')
  expect(alert).toBeTruthy()
  expect(alert.textContent).toContain('無法記錄操作處置：')
  expect(alert.textContent).toContain('MODEL_NOT_CONFIGURED')
  expect(alert.textContent).toContain('請先在工作台選擇模型')
  expect(alert.textContent).not.toBe('無法記錄操作處置；請重新讀取後再試。')
  expect(blocked.querySelector('[role="group"]')).toBeTruthy()
  expect(blocked.querySelector('textarea').value).toBe('operator confirmed unknown state')
  expect(blocked.querySelector('input[type="checkbox"]').checked).toBe(true)
  expect(
    [...blocked.querySelectorAll('[role="group"] button')].find((button) =>
      button.textContent.includes('確認記錄未知處置'),
    ).disabled,
  ).toBe(false)
  expect(calls.filter(([kind]) => kind === 'teammates/quarantine/abandon')).toHaveLength(1)
}, 15000)
const section = () => main.querySelector('.neo-team-mode')

test('renders an accessible default-off human opt-in, calls only the set RPC on click, and follows response/events', async () => {
  await mount()
  await flush()
  expect(calls[0]).toEqual(['teammates/mode/read', { sessionId: 's1' }])
  const button = switchButton()
  expect(button).toBeTruthy()
  expect(button.getAttribute('aria-checked')).toBe('false')
  expect(button.disabled).toBe(false)
  expect(button.textContent).toContain('預設關閉')
  expect(section().textContent).toContain('即時隊友')
  expect(section().textContent).toContain('預設關閉。')
  expect(section().textContent).toContain('手動分工')
  expect(section().textContent).toContain('只有你能切換')
  expect(section().textContent).not.toContain('error')
  for (const attr of ['aria-labelledby', 'aria-describedby']) {
    for (const id of button.getAttribute(attr).split(' '))
      expect(main.querySelector(`[id="${id}"]`)).toBeTruthy()
  }
  const snapshotIds = [...button.getAttribute('aria-labelledby').split(' '), ...button.getAttribute('aria-describedby').split(' ')]
  expect(new Set(snapshotIds).size).toBe(snapshotIds.length)

  await act(async () => {
    button.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(calls.filter(([kind]) => kind === 'teammates/mode')).toEqual([
    ['teammates/mode', { sessionId: 's1', enabled: true }],
  ])
  expect(calls.some(([kind, params]) => kind !== 'teammates/mode' && kind !== 'teammates/mode/read')).toBe(false)
  expect(calls.filter(([kind]) => kind === 'teammates/mode').every(([, params]) => Object.keys(params).sort().join() === 'enabled,sessionId')).toBe(true)
  expect(switchButton().getAttribute('aria-checked')).toBe('true')
  expect(switchButton().textContent).toContain('已開啟')

  // External/durable event refresh for the active session and birth.
  current = { enabled: false, eligible: true, busy: false }
  await emit({ type: 'teammates/mode/changed', sessionId: 's1', birth: 'b'.repeat(64) })
  await flush()
  expect(switchButton().getAttribute('aria-checked')).toBe('false')
  expect(switchButton().textContent).toContain('預設關閉')

  // Events for another session or birth do not reload the current status.
  const readsBefore = calls.filter(([kind]) => kind === 'teammates/mode/read').length
  current = { enabled: true, eligible: true, busy: false }
  await emit({ type: 'teammates/mode/changed', sessionId: 'other', birth: 'b'.repeat(64) })
  await emit({ type: 'teammates/mode/changed', sessionId: 's1', birth: 'c'.repeat(64) })
  await flush()
  expect(calls.filter(([kind]) => kind === 'teammates/mode/read')).toHaveLength(readsBefore)
  expect(switchButton().getAttribute('aria-checked')).toBe('false')

  // Changing active session/birth reloads status through the read RPC.
  await rerender({ sessionId: 's2', view: { birth: 'b'.repeat(64), pending: [] } })
  await flush()
  expect(calls.at(-1)).toEqual(['teammates/mode/read', { sessionId: 's2' }])
  expect(switchButton().getAttribute('aria-checked')).toBe('true')
  expect(switchButton().textContent).toContain('已開啟')
}, 15000)

test('disables during busy/unavailable reads, reports localized reasons, and handles failures safely', async () => {
  current = { enabled: false, eligible: true, busy: true, reasonCode: 'busy' }
  await mount()
  await flush()
  expect(switchButton().disabled).toBe(true)
  expect(switchButton().textContent).toContain('預設關閉')
  expect(section().textContent).toContain('回合進行中，結束後才能切換。')

  current = { enabled: false, eligible: false, busy: false, reasonCode: 'not-found' }
  await emit({ type: 'teammates/mode/changed', sessionId: 's1', birth: 'b'.repeat(64) })
  await flush()
  expect(switchButton().disabled).toBe(true)
  expect(switchButton().textContent).toContain('尚未建立')
  expect(section().textContent).toContain('送出第一則訊息後即可選擇即時隊友。')

  current = { enabled: false, eligible: false, busy: false, reasonCode: 'unsupported-session' }
  await emit({ type: 'teammates/mode/changed', sessionId: 's1', birth: 'b'.repeat(64) })
  await flush()
  expect(switchButton().disabled).toBe(true)
  expect(switchButton().textContent).toContain('不可用')
  expect(section().textContent).toContain('只有你工作區中的一般會話可以使用即時隊友。')

  // Live/pending view state also disables the control even if the last read was idle.
  current = { enabled: true, eligible: true, busy: false }
  await rerender({ view: { birth: 'b'.repeat(64), live: { inputId: 'turn' }, pending: [] } })
  await flush()
  expect(switchButton().disabled).toBe(true)
  expect(switchButton().getAttribute('aria-checked')).toBe('true')
  expect(section().textContent).toContain('回合進行中，結束後才能切換。')

  // A failed read is a safe disabled alert state.
  bridge.request.mockImplementation(async (kind) => {
    calls.push([kind])
    if (kind === 'teammates/mode/read') throw new Error('offline')
    throw new Error('unexpected')
  })
  await rerender({ sessionId: 's3', view: { birth: 'd'.repeat(64), pending: [] } })
  await flush()
  expect(switchButton().disabled).toBe(true)
  expect(switchButton().textContent).toContain('不可用')
  expect(main.querySelector('[role="alert"]')?.textContent).toContain('無法讀取即時隊友設定，請稍後再試。')

  // Busy rejection from set refreshes the status instead of claiming success.
  bridge.request.mockImplementation(async (kind, params) => {
    calls.push([kind, params])
    if (kind === 'teammates/mode/read') return { ...current }
    throw Object.assign(new Error('busy'), { code: 'TEAMMATES_BUSY' })
  })
  current = { enabled: false, eligible: true, busy: false }
  await rerender({ sessionId: 's4', view: { birth: 'e'.repeat(64), pending: [] } })
  await flush()
  const beforeBusy = switchButton().getAttribute('aria-checked')
  current = { enabled: false, eligible: true, busy: true, reasonCode: 'busy' }
  await act(async () => {
    switchButton().click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(beforeBusy).toBe('false')
  expect(switchButton().getAttribute('aria-checked')).toBe('false')
  expect(switchButton().disabled).toBe(true)
  expect(section().textContent).toContain('回合進行中，結束後才能切換。')
  expect(main.querySelector('[role="alert"]')).toBeNull()
  expect(calls.filter(([kind]) => kind === 'teammates/mode').at(-1)).toEqual([
    'teammates/mode',
    { sessionId: 's4', enabled: true },
  ])
}, 15000)

test('localizes the opt-in control in zh-Hant, zh-Hans and English', async () => {
  current = { enabled: false, eligible: true, busy: false }
  await mount()
  await flush()
  const check = async (language, expected) => {
    await act(async () => {
      ui.setLanguage(language)
      await Promise.resolve()
    })
    expect(section().querySelector('h3')?.textContent).toBe(expected.heading)
    expect(switchButton().textContent).toContain(expected.state)
    expect(section().textContent).toContain(expected.description)
    expect(section().textContent).toContain(expected.hint)
  }
  await check('zh-Hant', {
    heading: '即時隊友',
    state: '預設關閉',
    description: '與唯讀的「手動分工」批次不同',
    hint: '只有你能切換；主代理無法自行開啟。',
  })
  await check('en', {
    heading: 'Live teammates',
    state: 'Off by default',
    description: 'Separate from the read-only manual assignments batch.',
    hint: 'Only you can change this; the main agent can’t turn it on by itself.',
  })
  await check('zh-Hans', {
    heading: '实时队友',
    state: '默认关闭',
    description: '与只读的“手动分工”批次不同',
    hint: '只有你能切换；主代理无法自行开启。',
  })
  await check('zh-Hant', {
    heading: '即時隊友',
    state: '預設關閉',
    description: '與唯讀的「手動分工」批次不同',
    hint: '只有你能切換；主代理無法自行開啟。',
  })
}, 15000)
