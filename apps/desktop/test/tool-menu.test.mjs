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
  export { initializeLanguage, setLanguage, useLanguage, uiText } from './ui-language.mjs'
  export { ToolMenu, ToolSidebar } from './ToolSidebar.jsx'
  export { SessionProgress } from './SessionProgress.jsx'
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

test('progress stays in flow, retires the previous turn and accepts only newer session snapshots', async () => {
  await reactRoot()
  const style = document.createElement('style')
  style.textContent = await readFile(path.join(app, 'src/workbench.css'), 'utf8')
  document.head.append(style)
  const sessionId = 's1'
  const first = { inputId: 'shipping', start: 3 }
  const second = { inputId: 'returns', start: 10 }
  const start = ({ inputId, start }) => ({ revision: start, fact: { type: 'turn/start', inputId } })
  const shipping = {
    sessionId, revision: 1, turn: first,
    items: [{ id: '1', content: '修正免運', status: 'in_progress' }],
  }
  const returns = {
    sessionId, revision: 2, turn: second,
    items: [{ id: '2', content: '查退貨政策', status: 'in_progress' }],
  }
  let receive
  const bridge = {
    onEvent(listener) { receive = listener; return () => { receive = null } },
    request: vi.fn(async () => shipping),
  }
  const publish = (snapshot) => act(async () => receive({ type: 'todos/changed', sessionId, snapshot }))
  const rows = Array.from({ length: 4 }, (_, i) => ({
    args: { path: `source-${i}.txt` }, source: { kind: 'read', anchor: `file-${i}` },
  }))
  const openSource = vi.fn(), showTool = vi.fn()
  const render = (live, records, visible = true) => act(async () => {
    const progress = React.createElement(ui.SessionProgress, {
      view: { sessionId, records, live }, bridge, rows, visible, openSource, showTool,
    })
    root.render(React.createElement('div', { className: 'neo-thread-body' }, progress,
      React.createElement('div', { className: 'timeline' }, 'last message')))
  })
  await render(first, [start(first)])
  const stack = main.querySelector('#neo-session-progress')
  const todo = () => stack.querySelector('.neo-todo-progress')
  const layout = window.getComputedStyle(stack)
  expect(window.getComputedStyle(stack.parentElement).flexDirection).toBe('column')
  expect(['absolute', 'fixed']).not.toContain(layout.position)
  expect(layout.overflow).toBe('auto')
  expect(layout.maxHeight).toContain('%')
  expect(todo().dataset.running).toBe('true')
  const toggle = todo().querySelector('[aria-expanded]')
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  await act(async () => toggle.click())
  expect(todo().querySelector('ul').parentElement.hidden).toBe(false)
  await act(async () => todo().querySelector('.neo-icon').click())
  expect(showTool).toHaveBeenCalledWith('todos')
  await render(null, [start(first), { fact: { type: 'turn/end', start: 3 } }])
  expect(todo().querySelector('[aria-label="尚未完成"]')).toBeTruthy()
  await act(async () => toggle.click())
  expect(toggle.textContent).toContain('尚未完成：修正免運')
  await act(async () => toggle.click())
  await render(second, [start(first), start(second)])
  await publish(shipping)
  expect(todo()).toBeNull()
  await render(null, [start(first), start(second)])
  expect(todo()).toBeNull()
  await render(second, [start(first), start(second)])
  await publish(returns)
  await publish(shipping)
  expect(todo().textContent).toContain('查退貨政策')
  expect(todo().querySelector('[aria-expanded]').getAttribute('aria-expanded')).toBe('false')
  expect(todo().dataset.running).toBe('true')
  await publish({ ...returns, revision: 3, items: [{ ...returns.items[0], status: 'completed' }] })
  await render(null, [start(second)])
  expect(todo().textContent).toContain('待辦已完成')
  await render({ inputId: 'third', start: 20 }, [start(second)])
  expect(todo()).toBeNull()
  expect(stack.querySelector('details').open).toBe(false)
  await act(async () => stack.querySelector('summary').click())
  await act(async () => stack.querySelector('.neo-progress-more').click())
  await act(async () => stack.querySelector('[title="source-0.txt"]').click())
  expect(openSource).toHaveBeenCalledWith(rows[0].source)
  await render(null, [], false)
  expect(stack.hidden).toBe(true)
  expect(bridge.request).toHaveBeenCalledTimes(1)
})

test('short approvals leave a full progress row and a separate timeline scrollport', async () => {
  const { document, getComputedStyle } = dom.window
  main.className = 'neo-conversation'
  main.innerHTML = `
    <div class="neo-thread-body">
      <aside class="neo-progress-stack"><section class="neo-todo-progress"><header></header></section>
        <details open><summary>來源</summary><button>source.txt</button></details>
      </aside>
      <div class="neo-timeline-area"><div class="timeline"></div></div>
    </div>
    <div class="neo-dock"><section class="neo-approval-request"></section>
      <div class="composer-surface"><textarea class="composer-input"></textarea></div>
    </div>`
  const style = document.createElement('style')
  style.textContent = await readFile(path.join(app, 'src/workbench.css'), 'utf8')
  const active = document.createElement('style')
  document.head.append(style, active)
  // jsdom doesn't evaluate viewport queries. Apply the stylesheet's matching rules in order.
  const resize = (height) => {
    active.textContent = [...style.sheet.cssRules].flatMap((rule) => {
      const limit = rule.conditionText?.match(/^\(max-height:\s*(\d+)px\)$/)
      return limit && height <= Number(limit[1]) ? [...rule.cssRules].map((r) => r.cssText) : []
    }).join('\n')
  }
  const css = (selector) => getComputedStyle(main.querySelector(selector))
  const floor = (selector) => parseFloat(css(selector).minHeight)
  const normalInput = css('.composer-input').maxHeight
  const source = main.querySelector('details button')
  source.focus()
  for (const height of [470, 540]) {
    resize(height)
    const row = floor('.neo-progress-stack')
    expect(row).toBeGreaterThanOrEqual(33) // 12px × 1.4 + 14px padding + borders
    expect(floor('.neo-thread-body') - row - 4).toBeGreaterThanOrEqual(32)
    expect(['auto', 'scroll']).not.toContain(css('.neo-thread-body').overflowY)
    expect(css('.neo-progress-stack').display).toBe('flex')
    expect(css('.neo-progress-stack').overflow).toBe('auto')
    expect(css('.neo-todo-progress header').position).toBe('static')
    expect(css('.neo-dock').overflowY).toBe('auto')
    const input = css('.composer-input')
    expect(input.minHeight).toBe(input.maxHeight)
    expect(parseFloat(input.maxHeight)).toBeGreaterThanOrEqual(20)
    expect(parseFloat(input.maxHeight)).toBeLessThanOrEqual(34)
    expect(document.activeElement).toBe(source)
  }
  resize(790)
  expect(floor('.neo-progress-stack')).toBe(0)
  expect(css('.neo-todo-progress header').position).toBe('sticky')
  expect(css('.composer-input').maxHeight).toBe(normalInput)
  resize(470)
  main.querySelector('.neo-progress-stack').hidden = true
  expect(floor('.neo-thread-body')).toBe(0)
  main.querySelector('.neo-progress-stack').hidden = false
  main.querySelector('.neo-approval-request').remove()
  expect(floor('.neo-progress-stack')).toBe(0)
  expect(css('.composer-input').maxHeight).toBe(normalInput)
})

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
          turn: { inputId: 'initial', start: 3 },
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
  view.live = { inputId: 'other', start: 10 }
  await act(async () => root.render(React.createElement(SidebarRoot)))
  expect(todo.textContent).toContain('先前的待辦')
  expect(todo.textContent).toContain('尚未完成')
  expect(todo.querySelector('.neo-progress-running')).toBeNull()
  await act(async () => ui.setLanguage('en'))
  expect(todo.textContent).toContain('Previous tasks')
  expect(todo.textContent).toContain('Not yet complete')
  await act(async () => ui.setLanguage('zh-Hans'))
  expect(todo.textContent).toContain('之前的待办')
  expect(todo.textContent).toContain('Inspect the renderer')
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
