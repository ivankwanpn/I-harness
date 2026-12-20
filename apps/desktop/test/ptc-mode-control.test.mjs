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
  export { PtcModeControl } from './PtcModeControl.jsx'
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
  current = { enabled: false, eligible: true, busy: false, readOnly: true, guardedWriteTools: false }
  setBehavior = undefined
  bridge = {
    request: vi.fn(async (kind, params) => {
      calls.push([kind, params])
      if (kind === 'ptc/mode/read') return { ...current }
      if (kind === 'ptc/mode') {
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
      return React.createElement(ui.PtcModeControl, {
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
      return React.createElement(ui.PtcModeControl, { bridge, sessionId: 's1', view: { birth: 'b'.repeat(64), pending: [] }, ...props })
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
const section = () => main.querySelector('.neo-ptc-mode')

test('explains inherited permissions with one switch and does not ask users to manage individual tools', async () => {
  current = { enabled: false, eligible: true, busy: false, inheritsTools: true }
  await mount()
  await flush()
  expect(section().textContent).toContain('程式串連目前對話可用的工具')
  expect(section().textContent).toContain('編輯檔案和執行指令沿用對話的權限')
  expect(section().textContent).not.toMatch(/唯讀|只開放讀取|操作者/)
  expect(section().querySelectorAll('[role="switch"]')).toHaveLength(1)
  await act(async () => switchButton().click())
  await flush()
  expect(calls.filter(([kind]) => kind === 'ptc/mode')).toEqual([
    ['ptc/mode', { sessionId: 's1', enabled: true }],
  ])
})

test('renders an accessible default-off human opt-in, calls only the set RPC on click, and follows response/events', async () => {
  await mount()
  await flush()
  expect(calls[0]).toEqual(['ptc/mode/read', { sessionId: 's1' }])
  const button = switchButton()
  expect(button).toBeTruthy()
  expect(button.getAttribute('aria-checked')).toBe('false')
  expect(button.disabled).toBe(false)
  expect(button.textContent).toContain('預設關閉')
  expect(section().textContent).toContain('PTC · 程式化工具')
  expect(section().textContent).toContain('預設關閉。')
  expect(section().textContent).toContain('在受限沙箱中執行程式化呼叫')
  expect(section().textContent).toContain('預設只提供唯讀工具')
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
  expect(calls.filter(([kind]) => kind === 'ptc/mode')).toEqual([
    ['ptc/mode', { sessionId: 's1', enabled: true }],
  ])
  expect(calls.some(([kind, params]) => kind !== 'ptc/mode' && kind !== 'ptc/mode/read')).toBe(false)
  expect(calls.filter(([kind]) => kind === 'ptc/mode').every(([, params]) => Object.keys(params).sort().join() === 'enabled,sessionId')).toBe(true)
  expect(switchButton().getAttribute('aria-checked')).toBe('true')
  expect(switchButton().textContent).toContain('已開啟')

  // External/durable event refresh for the active session and birth.
  current = { enabled: false, eligible: true, busy: false, readOnly: true, guardedWriteTools: false }
  await emit({ type: 'ptc/mode/changed', sessionId: 's1', birth: 'b'.repeat(64) })
  await flush()
  expect(switchButton().getAttribute('aria-checked')).toBe('false')
  expect(switchButton().textContent).toContain('預設關閉')

  // Events for another session or birth do not reload the current status.
  const readsBefore = calls.filter(([kind]) => kind === 'ptc/mode/read').length
  current = { enabled: true, eligible: true, busy: false, readOnly: true, guardedWriteTools: false }
  await emit({ type: 'ptc/mode/changed', sessionId: 'other', birth: 'b'.repeat(64) })
  await emit({ type: 'ptc/mode/changed', sessionId: 's1', birth: 'c'.repeat(64) })
  await flush()
  expect(calls.filter(([kind]) => kind === 'ptc/mode/read')).toHaveLength(readsBefore)
  expect(switchButton().getAttribute('aria-checked')).toBe('false')

  // Changing active session/birth reloads status through the read RPC.
  await rerender({ sessionId: 's2', view: { birth: 'b'.repeat(64), pending: [] } })
  await flush()
  expect(calls.at(-1)).toEqual(['ptc/mode/read', { sessionId: 's2' }])
  expect(switchButton().getAttribute('aria-checked')).toBe('true')
  expect(switchButton().textContent).toContain('已開啟')
}, 15000)

test('disables during busy/unavailable reads, reports localized reasons, and handles failures safely', async () => {
  current = { enabled: false, eligible: true, busy: true, readOnly: true, guardedWriteTools: false, reasonCode: 'busy' }
  await mount()
  await flush()
  expect(switchButton().disabled).toBe(true)
  expect(switchButton().textContent).toContain('預設關閉')
  expect(section().textContent).toContain('回合進行中，結束後才能切換。')

  current = { enabled: false, eligible: false, busy: false, readOnly: true, guardedWriteTools: false, reasonCode: 'not-found' }
  await emit({ type: 'ptc/mode/changed', sessionId: 's1', birth: 'b'.repeat(64) })
  await flush()
  expect(switchButton().disabled).toBe(true)
  expect(switchButton().textContent).toContain('尚未建立')
  expect(section().textContent).toContain('送出第一則訊息後即可選擇程式化工具。')

  current = { enabled: false, eligible: false, busy: false, readOnly: true, guardedWriteTools: false, reasonCode: 'unsupported-session' }
  await emit({ type: 'ptc/mode/changed', sessionId: 's1', birth: 'b'.repeat(64) })
  await flush()
  expect(switchButton().disabled).toBe(true)
  expect(switchButton().textContent).toContain('不可用')
  expect(section().textContent).toContain('只有你工作區中的一般會話可以使用程式化工具。')

  // Live/pending view state also disables the control even if the last read was idle.
  current = { enabled: true, eligible: true, busy: false, readOnly: true, guardedWriteTools: false }
  await rerender({ view: { birth: 'b'.repeat(64), live: { inputId: 'turn' }, pending: [] } })
  await flush()
  expect(switchButton().disabled).toBe(true)
  expect(switchButton().getAttribute('aria-checked')).toBe('true')
  expect(section().textContent).toContain('回合進行中，結束後才能切換。')

  // A failed read is a safe disabled alert state.
  bridge.request.mockImplementation(async (kind) => {
    calls.push([kind])
    if (kind === 'ptc/mode/read') throw new Error('offline')
    throw new Error('unexpected')
  })
  await rerender({ sessionId: 's3', view: { birth: 'd'.repeat(64), pending: [] } })
  await flush()
  expect(switchButton().disabled).toBe(true)
  expect(switchButton().textContent).toContain('不可用')
  expect(main.querySelector('[role="alert"]')?.textContent).toContain('無法讀取程式化工具設定，請稍後再試。')

  // Busy rejection from set refreshes the status instead of claiming success.
  bridge.request.mockImplementation(async (kind, params) => {
    calls.push([kind, params])
    if (kind === 'ptc/mode/read') return { ...current }
    throw Object.assign(new Error('busy'), { code: 'PTC_MODE_BUSY' })
  })
  current = { enabled: false, eligible: true, busy: false, readOnly: true, guardedWriteTools: false }
  await rerender({ sessionId: 's4', view: { birth: 'e'.repeat(64), pending: [] } })
  await flush()
  const beforeBusy = switchButton().getAttribute('aria-checked')
  current = { enabled: false, eligible: true, busy: true, readOnly: true, guardedWriteTools: false, reasonCode: 'busy' }
  await act(async () => {
    switchButton().click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(beforeBusy).toBe('false')
  expect(switchButton().getAttribute('aria-checked')).toBe('false')
  expect(switchButton().disabled).toBe(true)
  expect(section().textContent).toContain('回合進行中，結束後才能切換。')
  expect(main.querySelector('[role="alert"]')).toBeNull()
  expect(calls.filter(([kind]) => kind === 'ptc/mode').at(-1)).toEqual([
    'ptc/mode',
    { sessionId: 's4', enabled: true },
  ])
}, 15000)

test('distinguishes operator-enabled guarded writes from the read-only default and fails closed on incomplete capability status', async () => {
  current = { enabled: false, eligible: true, busy: false, readOnly: false, guardedWriteTools: true }
  await mount()
  await flush()
  expect(section().querySelector('h3')?.textContent).toBe('PTC · 程式化工具')
  expect(section().textContent).toContain('在受限沙箱中執行程式化呼叫')
  expect(section().textContent).toContain('操作者已啟用受控寫入工具')
  expect(section().textContent).toContain('每個巢狀寫入呼叫都須個別核准')
  expect(section().textContent).toContain('不能執行任意 shell 指令或存取網路')
  expect(section().textContent).not.toContain('預設只提供唯讀工具')
  expect(switchButton().getAttribute('aria-checked')).toBe('false')
  expect(switchButton().textContent).toContain('預設關閉')

  await act(async () => {
    switchButton().click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(calls.filter(([kind]) => kind === 'ptc/mode')).toEqual([
    ['ptc/mode', { sessionId: 's1', enabled: true }],
  ])
  expect(calls.filter(([kind]) => kind === 'ptc/mode').every(([, params]) => Object.keys(params).sort().join() === 'enabled,sessionId')).toBe(true)
  expect(switchButton().getAttribute('aria-checked')).toBe('true')
  // The durable mode change must not lose or invent the host capability fields.
  expect(section().querySelector('h3')?.textContent).toBe('PTC · 程式化工具')
  expect(section().textContent).toContain('操作者已啟用受控寫入工具')

  for (const capability of [
    {},
    { readOnly: false },
    { guardedWriteTools: true },
    { readOnly: true, guardedWriteTools: true },
    { readOnly: 'false', guardedWriteTools: true },
  ]) {
    current = { enabled: true, eligible: true, busy: false, ...capability }
    await emit({ type: 'ptc/mode/changed', sessionId: 's1', birth: 'b'.repeat(64) })
    await flush()
    expect(section().querySelector('h3')?.textContent).toBe('PTC · 程式化工具')
    expect(section().textContent).toContain('預設只提供唯讀工具')
    expect(section().textContent).not.toContain('受控寫入工具')
    expect(switchButton().getAttribute('aria-checked')).toBe('true')
  }
}, 15000)

test('localizes the opt-in control in zh-Hant, zh-Hans and English', async () => {
  current = { enabled: false, eligible: true, busy: false, readOnly: true, guardedWriteTools: false }
  await mount()
  await flush()
  const check = async (language, expected) => {
    await act(async () => {
      ui.setLanguage(language)
      await Promise.resolve()
    })
    expect(section().querySelector('h3')?.textContent).toBe(expected.heading)
    expect(switchButton().textContent).toContain(expected.state)
    for (const fragment of expected.description) expect(section().textContent).toContain(fragment)
    expect(section().textContent).toContain(expected.hint)
  }
  await check('zh-Hant', {
    heading: 'PTC · 程式化工具',
    state: '預設關閉',
    description: ['在受限沙箱中執行程式化呼叫', '預設只提供唯讀工具'],
    hint: '只有你能切換；主代理無法自行開啟。',
  })
  await check('en', {
    heading: 'PTC · Programmatic tools',
    state: 'Off by default',
    description: ['make programmatic calls in a restricted sandbox', 'by default only read tools are offered'],
    hint: 'Only you can change this; the main agent can’t turn it on by itself.',
  })
  await check('zh-Hans', {
    heading: 'PTC · 程序化工具',
    state: '默认关闭',
    description: ['在受限沙箱中执行程序化调用', '默认只提供只读工具'],
    hint: '只有你能切换；主代理无法自行开启。',
  })
  await check('zh-Hant', {
    heading: 'PTC · 程式化工具',
    state: '預設關閉',
    description: ['在受限沙箱中執行程式化呼叫', '預設只提供唯讀工具'],
    hint: '只有你能切換；主代理無法自行開啟。',
  })

  current = { enabled: false, eligible: true, busy: false, readOnly: false, guardedWriteTools: true }
  await emit({ type: 'ptc/mode/changed', sessionId: 's1', birth: 'b'.repeat(64) })
  await flush()
  await check('zh-Hant', {
    heading: 'PTC · 程式化工具',
    state: '預設關閉',
    description: ['操作者已啟用受控寫入工具', '每個巢狀寫入呼叫都須個別核准', '不能執行任意 shell 指令或存取網路'],
    hint: '只有你能切換；主代理無法自行開啟。',
  })
  await check('en', {
    heading: 'PTC · Programmatic tools',
    state: 'Off by default',
    description: ['the operator has enabled guarded write tools', 'each nested write call requires individual approval', 'cannot execute arbitrary shell commands or access the network'],
    hint: 'Only you can change this; the main agent can’t turn it on by itself.',
  })
  await check('zh-Hans', {
    heading: 'PTC · 程序化工具',
    state: '默认关闭',
    description: ['操作者已启用受控写入工具', '每个嵌套写入调用都须单独批准', '不能执行任意 shell 命令或访问网络'],
    hint: '只有你能切换；主代理无法自行开启。',
  })
}, 15000)

test('packaged Desktop main RPC allowlist admits both human-only PTC mode operations', () => {
  const { desktopRequestKinds, homeRequestKinds } = createRequire(import.meta.url)('../src/desktop-requests.cjs')
  expect(desktopRequestKinds).toContain('ptc/mode/read')
  expect(desktopRequestKinds).toContain('ptc/mode')
  // The home surface has no workspace session host and must not gain PTC mutations.
  expect(homeRequestKinds).not.toContain('ptc/mode')
})
