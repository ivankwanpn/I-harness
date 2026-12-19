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
  export { initializeLanguage, setLanguage, useLanguage, uiText } from './ui-language.mjs'
  export { ModelWorkPanel } from './ModelWorkPanel.jsx'
`
const birth = 'b'.repeat(64)
let script, dom, ui, root, stop, main, listeners, calls, bridge, statuses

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
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
  })
  ui = module.exports
  stop = ui.initializeLanguage()
  main = window.document.querySelector('main')
  listeners = new Set()
  calls = []
  statuses = {
    team: { enabled: false, eligible: true, busy: false },
    ptc: { enabled: false, eligible: true, busy: false, readOnly: true, guardedWriteTools: false },
    board: {
      supported: true,
      enabled: true,
      revision: 3,
      maxTasks: 256,
      tasks: [
        {
          id: 'task-1',
          revision: 2,
          title: 'Inspect API',
          details: 'Read handlers',
          status: 'in_progress',
          ownerId: 'member-alpha',
          ownerName: 'alpha',
          blockedBy: [],
          writeScopes: ['src/api'],
          ready: false,
          writeScopeWarnings: ['write scopes overlap with task-2'],
        },
      ],
    },
  }
  bridge = {
    request: vi.fn(async (kind, params) => {
      calls.push([kind, params])
      if (kind === 'teammates/mode/read') return { ...statuses.team }
      if (kind === 'teammates/mode') {
        statuses.team = { ...statuses.team, enabled: params.enabled, busy: false }
        return { enabled: params.enabled, birth }
      }
      if (kind === 'ptc/mode/read') return { ...statuses.ptc }
      if (kind === 'ptc/mode') {
        statuses.ptc = { ...statuses.ptc, enabled: params.enabled, busy: false }
        return { enabled: params.enabled, birth }
      }
      if (kind === 'team-board/read') return structuredClone(statuses.board)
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

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function mount() {
  const { window } = dom
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(main)
  function Harness() {
    ui.useLanguage()
    const [open, setOpen] = React.useState(false)
    return React.createElement(
      React.Fragment,
      null,
      React.createElement(ui.ModelWorkPanel, {
        open,
        onOpenChange: setOpen,
        bridge,
        sessionId: 's1',
        view: { birth, pending: [] },
      }),
      React.createElement('div', { className: 'todo-sibling' }, 'Todo stays independent'),
    )
  }
  await act(async () => root.render(React.createElement(Harness)))
  await flush()
}

const trigger = () => main.querySelector('button[aria-haspopup="dialog"]')
const panel = () => dom.window.document.querySelector('.neo-model-work-panel')

test('toolbar toggle opens Team mode, PTC opt-in and the compact read-only Team board in the Neo floating panel', async () => {
  await mount()
  const button = trigger()
  expect(button).toBeTruthy()
  expect(button.disabled).toBe(false)
  expect(button.getAttribute('aria-label')).toBe('模型工作能力')
  expect(button.getAttribute('aria-haspopup')).toBe('dialog')
  expect(button.getAttribute('aria-expanded')).toBe('false')
  expect(button.getAttribute('aria-controls')).toBeNull()
  expect(panel()).toBeNull()

  await act(async () => button.click())
  await flush()
  const dialog = panel()
  expect(dialog).toBeTruthy()
  expect(dialog.getAttribute('role')).toBe('dialog')
  expect(dialog.classList.contains('ih-menu-surface')).toBe(true)
  expect(dialog.classList.contains('neo-tools-menu')).toBe(true)
  expect(trigger().getAttribute('aria-expanded')).toBe('true')
  expect(trigger().getAttribute('aria-controls')).toBe(dialog.id)
  const heading = dom.window.document.getElementById(dialog.getAttribute('aria-labelledby'))
  expect(heading.textContent).toBe('模型工作能力')
  expect([...dialog.querySelector('.neo-model-work-panel-body').children].map((el) => el.className)).toEqual([
    'neo-team-mode',
    'neo-ptc-mode',
    'neo-team-board compact',
  ])
  expect(dialog.querySelector('.neo-team-recovery')).toBeNull()
  expect(dialog.querySelector('[role="menu"], [role="menuitem"], .neo-tools-groups')).toBeNull()
  expect(dialog.querySelector('.neo-todo-progress, .neo-tasks')).toBeNull()
  expect(dialog.querySelector('input,textarea,select,[role="checkbox"]')).toBeNull()
  expect(main.querySelector('.todo-sibling').textContent).toBe('Todo stays independent')
  expect([...dialog.querySelectorAll('button')].map((el) => el.getAttribute('aria-label') ?? el.textContent.trim())).toEqual([
    '關閉模型工作能力面板',
    expect.stringContaining('預設關閉'),
    expect.stringContaining('預設關閉'),
  ])
  expect(dialog.querySelector('.neo-team-board').textContent).toContain('Inspect API')
  expect(dialog.querySelector('.neo-ptc-mode').textContent).toContain('程式化工具（唯讀）')
  expect(dialog.querySelector('.neo-ptc-mode').textContent).toContain('預設只提供唯讀工具')
  expect(calls).toEqual([
    ['teammates/mode/read', { sessionId: 's1' }],
    ['ptc/mode/read', { sessionId: 's1' }],
    ['team-board/read', { sessionId: 's1' }],
  ])
  expect(calls.some(([kind]) => /quarantine|ptc\/mode$/.test(kind))).toBe(false)

  const close = dialog.querySelector('button[aria-label="關閉模型工作能力面板"]')
  await act(async () => close.click())
  await flush()
  expect(panel()).toBeNull()
  expect(trigger().getAttribute('aria-expanded')).toBe('false')
  expect(dom.window.document.activeElement).toBe(trigger())

  await act(async () => trigger().click())
  await flush()
  expect(panel()).toBeTruthy()
  await act(async () => {
    panel()
      .querySelector('.neo-team-mode [role="switch"]')
      .dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  await flush()
  expect(panel()).toBeNull()
  expect(dom.window.document.activeElement).toBe(trigger())

  await act(async () => trigger().click())
  await flush()
  expect(panel()).toBeTruthy()
  await act(async () => {
    dom.window.document.body.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }))
  })
  await flush()
  expect(panel()).toBeNull()

  await act(async () => trigger().click())
  await flush()
  await act(async () => trigger().click())
  await flush()
  expect(panel()).toBeNull()
}, 15000)

test('the panel keeps the human-only Team toggle and passive board projection exact, and localizes its chrome', async () => {
  await mount()
  await act(async () => trigger().click())
  await flush()
  const dialog = panel()
  const teamSwitch = dialog.querySelector('.neo-team-mode [role="switch"]')
  expect(teamSwitch.getAttribute('aria-checked')).toBe('false')
  expect(teamSwitch.textContent).toContain('預設關閉')
  expect(dialog.querySelector('.neo-team-mode').textContent).toContain('只有你能切換')
  const board = dialog.querySelector('.neo-team-board.compact')
  expect(board.textContent).toContain('唯讀：顯示目前即時隊友的共享任務')
  expect(board.textContent).toContain('Inspect API')
  expect(board.textContent).toContain('Read handlers')
  expect(board.textContent).toContain('write scopes overlap with task-2')
  expect(board.querySelector('button, input, select, textarea, [role="switch"]')).toBeNull()
  const ptc = dialog.querySelector('.neo-ptc-mode')
  expect(ptc.querySelector('[role="switch"]').getAttribute('aria-checked')).toBe('false')
  expect(ptc.textContent).toContain('預設只提供唯讀工具')
  expect(dialog.querySelector('.neo-team-recovery, [data-recovery-group]')).toBeNull()

  await act(async () => teamSwitch.click())
  await flush()
  expect(calls.filter(([kind]) => kind === 'teammates/mode')).toEqual([
    ['teammates/mode', { sessionId: 's1', enabled: true }],
  ])
  expect(calls.filter(([kind]) => kind === 'teammates/mode').every(([, params]) => Object.keys(params).sort().join() === 'enabled,sessionId')).toBe(true)
  expect(dialog.querySelector('.neo-team-mode [role="switch"]').getAttribute('aria-checked')).toBe('true')
  expect(calls.some(([kind]) => kind === 'ptc/mode' || kind === 'teammates/quarantine/abandon')).toBe(false)
  expect(calls.some(([kind]) => !['teammates/mode/read', 'teammates/mode', 'ptc/mode/read', 'team-board/read'].includes(kind))).toBe(false)

  await act(async () => ui.setLanguage('en'))
  await flush()
  expect(trigger().getAttribute('aria-label')).toBe('Model-work capabilities')
  expect(panel().querySelector('strong').textContent).toBe('Model-work capabilities')
  expect(panel().querySelector('button').getAttribute('aria-label')).toBe('Close model-work capabilities')
  await act(async () => ui.setLanguage('zh-Hans'))
  await flush()
  expect(trigger().getAttribute('aria-label')).toBe('模型工作能力')
  expect(panel().querySelector('strong').textContent).toBe('模型工作能力')
}, 15000)

test('the mounted PTC control reflects host capability wording and toggles only the human mode RPC', async () => {
  statuses.ptc = { enabled: false, eligible: true, busy: false, readOnly: false, guardedWriteTools: true }
  await mount()
  await act(async () => trigger().click())
  await flush()
  const dialog = panel()
  const ptc = dialog.querySelector('.neo-ptc-mode')
  const ptcSwitch = ptc.querySelector('[role="switch"]')
  expect(ptc.querySelector('h3').textContent).toBe('程式化工具')
  expect(ptc.textContent).toContain('在受限沙箱中執行程式化呼叫')
  expect(ptc.textContent).toContain('操作者已啟用受控寫入工具')
  expect(ptc.textContent).toContain('每個巢狀寫入呼叫都須個別核准')
  expect(ptc.textContent).toContain('不能執行任意 shell 指令或存取網路')
  expect(ptcSwitch.getAttribute('aria-checked')).toBe('false')
  expect(ptcSwitch.disabled).toBe(false)
  expect(calls.filter(([kind]) => kind === 'ptc/mode/read')).toEqual([
    ['ptc/mode/read', { sessionId: 's1' }],
  ])

  await act(async () => ptcSwitch.click())
  await flush()
  expect(calls.filter(([kind]) => kind === 'ptc/mode')).toEqual([
    ['ptc/mode', { sessionId: 's1', enabled: true }],
  ])
  expect(calls.filter(([kind]) => kind === 'ptc/mode').every(([, params]) => Object.keys(params).sort().join() === 'enabled,sessionId')).toBe(true)
  expect(dialog.querySelector('.neo-ptc-mode [role="switch"]').getAttribute('aria-checked')).toBe('true')
  expect(dialog.querySelector('.neo-ptc-mode [role="switch"]').textContent).toContain('已開啟')
  expect(dialog.querySelector('.neo-team-mode [role="switch"]').getAttribute('aria-checked')).toBe('false')
  expect(dialog.querySelector('.neo-ptc-mode h3').textContent).toBe('程式化工具')
  expect(dialog.querySelector('.neo-ptc-mode').textContent).toContain('操作者已啟用受控寫入工具')
  expect(calls.some(([kind]) => /quarantine|teammates\/mode$/.test(kind))).toBe(false)
}, 15000)
