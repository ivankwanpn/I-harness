import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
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
  export { initializeLanguage, useLanguage, uiText } from './ui-language.mjs'
  export { ToolMenu, ToolSidebar } from './ToolSidebar.jsx'
`
let script, dom, ui, root, stop, main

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
    loader: { '.css': 'empty' },
    plugins: [rendererLanguage(app)],
  })
  script = new Script(outputFiles[0].text)
}, 30000)

beforeEach(() => {
  dom = new JSDOM('<main></main>', { url: 'http://127.0.0.1/' })
  const { window } = dom
  window.HTMLElement.prototype.scrollIntoView = () => {}
  class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  window.ResizeObserver = ResizeObserver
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
    navigator: window.navigator,
    location: window.location,
    URL: window.URL,
    self: window,
    ResizeObserver,
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
  })
  ui = module.exports
  stop = ui.initializeLanguage()
  main = window.document.querySelector('main')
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

async function reactRoot() {
  const { window } = dom
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(main)
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

test('ToolMenu only launches work: grouped launch items, no capability panels or forms', async () => {
  const { window } = dom
  await reactRoot()
  const anchor = window.document.createElement('button')
  anchor.textContent = '工具'
  main.appendChild(anchor)
  const navigate = vi.fn()
  const close = vi.fn()
  function MenuRoot() {
    ui.useLanguage()
    return React.createElement(ui.ToolMenu, {
      anchor,
      layout: { visible: true, current: 'jobs', tabs: ['jobs'] },
      navigate,
      close,
      hasMcp: true,
    })
  }
  await act(async () => root.render(React.createElement(MenuRoot)))
  await flush()
  const menu = window.document.querySelector('.neo-tools-menu')
  expect(menu).toBeTruthy()
  expect(menu.getAttribute('role')).toBe('dialog')
  const sections = [...menu.querySelectorAll('[role="group"]')].map((group) => ({
    name: group.getAttribute('aria-label'),
    labels: [...group.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent.trim()),
  }))
  expect(sections).toEqual([
    { name: '專案', labels: ['開啟檔案', '瀏覽器', '終端機', '工作區筆記'] },
    { name: '會話', labels: ['上下文', '工具輸出', '檢閱'] },
    { name: '工作與協作', labels: ['待辦清單', '子會話與歷史摘要', '會話目標', '背景工作'] },
    { name: '專案工具', labels: ['專案技能', 'MCP 工具'] },
  ])
  expect(menu.querySelectorAll('[role="menuitem"]')).toHaveLength(13)
  expect(menu.querySelector('[role="menuitem"][aria-current="page"]').textContent).toContain('背景工作')
  expect(
    menu.querySelectorAll(
      'input,textarea,select,[role="switch"],.neo-team-mode,.neo-ptc-mode,.neo-team-board,.neo-team-recovery',
    ),
  ).toHaveLength(0)
  expect(menu.textContent).not.toContain('即時隊友')
  expect(menu.textContent).not.toContain('程式化工具')
  expect(menu.textContent).not.toContain('共享任務板')
  expect(menu.textContent).not.toContain('團隊隔離')
  await act(async () => menu.querySelector('[role="menuitem"]').click())
  expect(navigate).toHaveBeenCalledTimes(1)
  expect(navigate).toHaveBeenCalledWith('files')
}, 15000)

test('the Todo panel still renders only session todos, without model-work controls or extra RPCs', async () => {
  const { window } = dom
  await reactRoot()
  const calls = []
  const listeners = new Set()
  const bridge = {
    request: vi.fn(async (kind, params) => {
      calls.push([kind, params])
      if (kind === 'todos') {
        return {
          sessionId: 's1',
          revision: 1,
          items: [
            { id: 'todo-1', content: 'Inspect the renderer', status: 'in_progress' },
            { id: 'todo-2', content: 'Verify the focused tests', status: 'pending' },
          ],
        }
      }
      throw new Error('Unexpected RPC ' + kind)
    }),
    onEvent: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const layout = { visible: true, current: 'todos', tabs: ['todos'] }
  const store = {
    snapshot: () => ({ ...layout, preview: undefined }),
    tabs: layout.tabs,
    label: () => '待辦清單',
    preview: () => undefined,
    recent: () => [],
  }
  const view = { sessionId: 's1', birth: 'b'.repeat(64), jobs: [], live: null, pending: [] }
  function SidebarRoot() {
    ui.useLanguage()
    return React.createElement(ui.ToolSidebar, {
      layout,
      store,
      bridge,
      view,
      workspace: 'fixture',
      returnFocus: vi.fn(),
    })
  }
  await act(async () => root.render(React.createElement(SidebarRoot)))
  await flush()
  const aside = main.querySelector('aside.neo-tool-sidebar')
  expect(aside).toBeTruthy()
  const todo = aside.querySelector('.neo-todo-progress')
  expect(todo).toBeTruthy()
  expect(todo.getAttribute('aria-label')).toBe('待辦進度')
  expect(todo.textContent).toContain('Inspect the renderer')
  expect(todo.textContent).toContain('Verify the focused tests')
  expect(
    aside.querySelectorAll(
      '.neo-team-mode,.neo-ptc-mode,.neo-team-board,.neo-team-recovery,[role="switch"],.neo-tools-menu',
    ),
  ).toHaveLength(0)
  expect(aside.querySelector('input,textarea,select')).toBeNull()
  expect(calls).toEqual([['todos', { sessionId: 's1' }]])
}, 15000)

test('only the floating model-work panel mounts the PTC opt-in; Tools, permissions, Todo and recovery stay separate', async () => {
  const sources = Object.fromEntries(
    await Promise.all(
      ['renderer.jsx', 'ToolSidebar.jsx', 'ConversationPermissions.jsx', 'ModelWorkPanel.jsx'].map(
        async (file) => [file, await readFile(new URL('../src/' + file, import.meta.url), 'utf8')],
      ),
    ),
  )
  for (const file of ['renderer.jsx', 'ToolSidebar.jsx', 'ConversationPermissions.jsx'])
    expect(sources[file], file + ' must not import or mount PTC/recovery UI').not.toMatch(
      /\b(?:PtcModeControl|TeamRecoveryControl)\b/,
    )
  expect(sources['ModelWorkPanel.jsx']).not.toMatch(/\bTeamRecoveryControl\b/)
  const mounts = [...sources['ModelWorkPanel.jsx'].matchAll(/<(PtcModeControl|Team\w+Control)\b/g)].map((match) => match[1])
  expect(mounts).toEqual(['TeamModeControl', 'PtcModeControl', 'TeamBoardControl'])
  expect(sources['renderer.jsx']).toContain('<ModelWorkPanel')
  expect(sources['renderer.jsx']).not.toContain('TeamModeControl')
  expect(sources['renderer.jsx']).not.toContain('PtcModeControl')
  expect(sources['renderer.jsx']).not.toContain('TeamBoardControl')
})
