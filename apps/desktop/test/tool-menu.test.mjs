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
import { sidebarTabs } from '../src/sidebar-tabs.mjs'
import { turnTab } from '../src/turn-locator.mjs'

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
    static callbacks = new Map()
    constructor(callback) { this.callback = callback }
    observe(node) { ResizeObserver.callbacks.set(node, this.callback) }
    unobserve(node) { ResizeObserver.callbacks.delete(node) }
    disconnect() {
      for (const [node, callback] of ResizeObserver.callbacks)
        if (callback === this.callback) this.unobserve(node)
    }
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

test('floating progress retains the last saved plan through follow-ups until replaced or explicitly cleared', async () => {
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
  expect(layout.position).toBe('absolute')
  expect(window.getComputedStyle(stack.parentElement).position).toBe('relative')
  expect(layout.overflow).toBe('auto')
  expect(layout.maxHeight).toContain('%')
  expect(todo().dataset.running).toBe('true')
  const toggle = todo().querySelector('[aria-expanded]')
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(todo().querySelector('ul').parentElement.hidden).toBe(false)
  await act(async () => toggle.click())
  expect(todo().querySelector('ul').parentElement.hidden).toBe(true)
  await act(async () => toggle.click())
  expect(todo().querySelector('ul').parentElement.hidden).toBe(false)
  await act(async () => todo().querySelector('.neo-icon').click())
  expect(showTool).toHaveBeenCalledWith('todos')
  await render(null, [start(first), { fact: { type: 'turn/end', start: 3 } }])
  expect(todo().querySelector('[aria-label="尚未完成"]')).toBeTruthy()
  await act(async () => toggle.click())
  expect(toggle.textContent).toContain('尚未完成：修正免運')
  await render(second, [start(first), start(second)])
  await publish(shipping)
  expect(todo().textContent).toContain('先前的待辦')
  expect(todo().textContent).toContain('修正免運')
  expect(todo().dataset.running).toBe('false')
  expect(todo().querySelector('.neo-progress-running')).toBeNull()
  await render(null, [start(first), start(second)])
  expect(todo().querySelector('li').textContent).toContain('修正免運')
  expect(todo().querySelector('[aria-label="尚未完成"]')).toBeTruthy()
  await render(second, [start(first), start(second)])
  await publish(returns)
  await publish(shipping)
  expect(todo().textContent).toContain('查退貨政策')
  expect(todo().textContent).not.toContain('修正免運')
  expect(todo().querySelector('[aria-expanded]').getAttribute('aria-expanded')).toBe('true')
  expect(todo().dataset.running).toBe('true')
  await publish({ ...returns, revision: 3, items: [{ ...returns.items[0], status: 'completed' }] })
  await render(null, [start(second)])
  expect(todo().textContent).toContain('待辦已完成')
  const report = { inputId: 'teammate:~tm-c-' + 'a'.repeat(24), start: 16,
    origin: { kind: 'host', purpose: 'teammate' } }
  await render(report, [start(second), start(report)])
  expect(todo().querySelector('li[data-status=completed]').textContent).toContain('查退貨政策')
  expect(todo().querySelector('.neo-progress-running')).toBeNull()
  const third = { inputId: 'third', start: 20, origin: { kind: 'human' } }
  await render(third, [start(second), start(report), start(third)])
  expect(todo().textContent).toContain('先前的待辦')
  expect(todo().textContent).toContain('查退貨政策')
  await publish({ sessionId, revision: 4, turn: third, items: [] })
  await publish(returns)
  expect(todo().textContent).toContain('目前沒有待辦')
  expect(todo().textContent).not.toContain('查退貨政策')
  // Sources are reviewed beside the corresponding turn. Opening or closing
  // the activity panel must never enumerate them or the Git staging area.
  expect(stack.querySelector('details')).toBeNull()
  expect(stack.textContent).not.toContain('source-0.txt')
  expect(openSource).not.toHaveBeenCalled()
  await render(null, [], false)
  expect(stack.hidden).toBe(true)
  expect(bridge.request.mock.calls).toEqual([['todos', { sessionId }]])
})

test('short approvals keep floating progress inside the thread and the dock scrollable', async () => {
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
      <div class="session-composer"><div class="zc-composer"><div class="composer-surface">
        <textarea class="composer-input"></textarea>
      </div></div></div>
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
    expect(css('.neo-progress-stack').position).toBe('absolute')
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
  const bodyHeight = floor('.neo-thread-body')
  main.querySelector('.neo-progress-stack').hidden = true
  expect(floor('.neo-thread-body')).toBe(bodyHeight)
  const team = document.createElement('aside')
  team.className = 'neo-team-float'
  main.querySelector('.neo-thread-body').prepend(team)
  expect(floor('.neo-thread-body')).toBe(bodyHeight)
  team.remove()
  main.querySelector('.neo-progress-stack').hidden = false
  main.querySelector('.neo-approval-request').remove()
  expect(floor('.neo-thread-body')).toBe(0)
  expect(floor('.neo-progress-stack')).toBe(0)
  expect(css('.composer-input').maxHeight).toBe(normalInput)
})

async function renderToolTabs(keys) {
  await reactRoot()
  const store = sidebarTabs(window.localStorage, 'tool-tabs')
  for (const key of keys) store.show(key)
  store.show('files')
  store.openFile('shipping.mjs', 'files')
  const bridge = {
    onEvent: () => () => {},
    async request(kind) {
      if (kind === 'previewFile') throw new Error('Preview unavailable')
      if (kind === 'notes/list') return []
      return { items: [] }
    },
  }
  const view = { sessionId: 's1', jobs: [] }
  function SidebarRoot() {
    ui.useLanguage()
    const layout = React.useSyncExternalStore(store.subscribe, store.snapshot)
    return React.createElement(ui.ToolSidebar, { layout, store, bridge, view, workspace: 'fixture' })
  }
  await act(async () => root.render(React.createElement(SidebarRoot)))
  return { store, rail: main.querySelector('.neo-side-tabs'), add: main.querySelector('.neo-add-tab') }
}

test('keeps same-file review tabs distinct after a move, another file, and a reopen', async () => {
  const keys = [2, 19].map(start => turnTab({ start, birth: 'b'.repeat(64), inputId: 'prompt-' + start }))
  const { rail, store, add } = await renderToolTabs(keys)
  const file = 'bookkeeping/records/ledger.txt'
  const tabs = () => [...rail.querySelectorAll('[data-tool-kind="turn"] [role=tab]')]
  const labels = () => tabs().map(t => t.textContent)
  await act(async () => { for (const key of keys) store.rememberTurn(key, file) })
  expect(labels()).toEqual(['#2 · ledger.txt', '#19 · ledger.txt'])
  expect(tabs()[0].title).toBe('回合變更 · 紀錄 #2 · ' + file)
  expect(tabs()[0].ariaLabel).toBe(tabs()[0].title)
  await act(async () => store.move(keys[0], keys[1], true))
  expect(labels()).toEqual(['#19 · ledger.txt', '#2 · ledger.txt'])
  await act(async () => store.rememberTurn(keys[0], 'books/closing.md'))
  expect(labels()).toEqual(['#19 · ledger.txt', '#2 · closing.md'])
  await act(async () => { store.close(keys[0]); add.click() })
  const recent = main.querySelector('.neo-recent-tab')
  expect(recent.textContent).toContain('#2 · closing.md')
  expect(recent.title).toContain('books/closing.md')
  const saved = sidebarTabs(window.localStorage, 'tool-tabs')
  expect(saved.turnPath(keys[0])).toBe('books/closing.md')
  expect(saved.turnPath(keys[1])).toBe(file)
  await act(async () => { store.reopen(keys[0]); store.show('files') })
  expect(labels()).toEqual(['#19 · ledger.txt', '#2 · closing.md'])
  await act(async () => ui.setLanguage('en'))
  expect(tabs()[1].title).toBe('Turn changes · Record #2 · books/closing.md')
})

test('shows the shortest distinctive file paths and retains the complete path for inspection', async () => {
  const files = ['repo/client/src/index.ts', 'repo/service/src/index.ts', 'repo/common/index.ts', 'index.ts', 'repo/lib/ui.css']
  const { rail } = await renderToolTabs(files.map(name => 'file:' + name))
  const tabs = [...rail.querySelectorAll('[data-tool-kind="file"] [role=tab]')].slice(0, files.length)
  expect(tabs.map(t => t.textContent)).toEqual(['client/src/index.ts', 'service/src/index.ts', 'common/index.ts', 'index.ts', 'ui.css'])
  expect(tabs.map(t => t.title)).toEqual(files)
})

test('offers all open tabs through an accessible menu only when the strip overflows', async () => {
  const { rail, store } = await renderToolTabs(['todos', 'notes', 'changes'])
  expect(main.querySelector('.neo-tab-switcher')).toBeNull()
  Object.defineProperties(rail, {
    clientWidth: { value: 270 }, scrollWidth: { value: 610 },
  })
  await act(async () => window.ResizeObserver.callbacks.get(rail)())
  const trigger = main.querySelector('button[aria-label="切換已開啟的分頁"]')
  await act(async () => trigger.click())
  const items = [...main.querySelectorAll('.neo-open-tabs button')]
  expect(items).toHaveLength(store.snapshot().tabs.length)
  expect(document.activeElement.textContent).toBe('shipping.mjs')
  await act(async () => document.activeElement.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }),
  ))
  expect(document.activeElement).toBe(items[0])
  await act(async () => items[1].click())
  expect(store.snapshot().current).toBe('notes')
  expect(main.querySelector('.neo-open-tabs')).toBeNull()
  expect(rail.querySelector('[aria-selected="true"]').textContent).toContain('工作區筆記')
})

test('overflow reserves separate header actions and reveals the full file tab after shrink without taking focus', async () => {
  // Goal now lives in the composer. A saved tab from a previous version
  // must not reopen a second goal editor or count toward the overflow.
  const { rail, add, store } = await renderToolTabs([
    'todos', 'context', 'notes', 'goal', 'instructions', 'outputs', 'jobs', 'skills', 'model-work', 'changes',
  ])
  expect(store.snapshot().tabs).not.toContain('goal')
  expect(store.snapshot().tabs).toContain('instructions')
  const style = document.createElement('style')
  style.textContent = await readFile(path.join(app, 'src/tool-sidebar.css'), 'utf8')
  document.head.append(style)
  const css = window.getComputedStyle
  expect(rail.getAttribute('role')).toBe('tablist')
  expect(rail.children).toHaveLength(10)
  expect(rail.nextElementSibling).toBe(add)
  expect(css(rail.parentElement).display).toBe('flex')
  expect(css(rail).overflowX).toBe('auto')
  expect(parseFloat(css(rail).minWidth)).toBe(0)
  expect(['sticky', 'fixed', 'absolute']).not.toContain(css(add).position)
  expect(css(add).flexShrink).toBe('0')
  expect(add.tabIndex).toBe(0)
  const item = rail.querySelector('.active')
  const tab = item.querySelector('[role=tab]')
  expect(tab.title).toBe('shipping.mjs')
  expect(document.activeElement).toBe(tab)
  expect(css(item.querySelector('.neo-close-tab')).opacity).toBe('1')

  // jsdom has no layout. Replay the 660×470 report: the old 358px viewport included + and its gap.
  const reserved = parseFloat(css(add).width) + parseFloat(css(rail.parentElement).gap)
  let width = 390, end = 1272 - reserved - 0.2
  Object.defineProperties(rail, {
    clientWidth: { get: () => width },
    scrollWidth: { value: 1272 - reserved },
  })
  rail.scrollLeft = 873
  rail.getBoundingClientRect = () => ({ left: 239, right: 239 + width })
  item.getBoundingClientRect = () => {
    const right = 239 + end - rail.scrollLeft
    return { left: right - 132, right }
  }
  const { callbacks } = window.ResizeObserver
  add.focus()
  await act(async () => callbacks.get(rail)())
  expect(rail.scrollLeft).toBe(873)
  width = 358 - reserved
  await act(async () => callbacks.get(rail)())
  expect(rail.scrollLeft).toBe(914)
  expect(item.getBoundingClientRect().right).toBeLessThanOrEqual(rail.getBoundingClientRect().right)
  expect(document.activeElement).toBe(add)

  await act(async () => ui.setLanguage('en'))
  expect(add.getAttribute('aria-label')).toBe('New tab')
  expect(tab.nextElementSibling.getAttribute('aria-label')).toMatch(/^Close tab ·\s+shipping\.mjs$/)
  end -= 205 // Shorter preceding labels move the same selected file past the left edge.
  callbacks.get(rail.firstElementChild)()
  expect(item.getBoundingClientRect().left).toBeGreaterThanOrEqual(rail.getBoundingClientRect().left)
  expect(document.activeElement).toBe(add)
  const left = rail.scrollLeft
  const wheel = new window.WheelEvent('wheel', { deltaY: -80, cancelable: true })
  rail.dispatchEvent(wheel)
  expect(wheel.defaultPrevented).toBe(true)
  expect(rail.scrollLeft).toBe(left - 80)
  await act(async () => root.render(null))
  expect(callbacks.has(rail)).toBe(false)
})

test('file close, add and keyboard navigation keep distinct targets and a single focused tab', async () => {
  const path = 'src/' + 'long-name-'.repeat(12) + '.mjs'
  const { store, rail, add } = await renderToolTabs(['jobs', 'file:' + path])
  const selected = () => rail.querySelector('[aria-selected=true]')
  const press = (key) => act(async () => {
    document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true }))
  })
  const file = selected()
  expect(main.querySelector('.neo-file-document [role=alert]').textContent).toBe('Preview unavailable')
  const background = rail.querySelector(`[title="${path}"]`)
  const close = background.nextElementSibling
  close.focus()
  await act(async () => close.click())
  expect(document.activeElement).toBe(file)
  expect(store.snapshot().tabs).toEqual(['jobs', 'file:shipping.mjs'])
  await act(async () => file.nextElementSibling.click())
  expect(store.snapshot().tabs).toEqual(['jobs'])
  const jobs = selected()
  expect(document.activeElement).toBe(jobs)
  add.focus()
  await act(async () => add.click())
  expect(store.snapshot().current).toMatch(/^new:/)
  expect(document.activeElement).toBe(selected())
  expect(rail.querySelectorAll('[role=tab][tabindex="0"]')).toHaveLength(1)
  await press('ArrowLeft')
  expect(document.activeElement).toBe(jobs)
  await press('End')
  expect(store.snapshot().current).toMatch(/^new:/)
  await press('Delete')
  expect(store.snapshot().tabs).toEqual(['jobs'])
  expect(document.activeElement).toBe(jobs)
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
  expect(calls).toEqual([['todos', { sessionId: 's1', birth: view.birth }]])
}, 15000)

test('the title bar owns Team beside Tools and session settings own PTC', async () => {
  const sources = Object.fromEntries(
    await Promise.all(
      ['renderer.jsx', 'ToolSidebar.jsx', 'ConversationPermissions.jsx', 'SessionToolSettings.jsx', 'TeamPanel.jsx', 'ModelWork.jsx', 'WorkbenchSettings.jsx'].map(
        async (file) => [file, await readFile(new URL('../src/' + file, import.meta.url), 'utf8')],
      ),
    ),
  )
  for (const file of ['renderer.jsx', 'ToolSidebar.jsx', 'ConversationPermissions.jsx'])
    expect(sources[file], file + ' must not import or mount PTC/recovery UI').not.toMatch(
      /\b(?:PtcModeControl|TeamRecoveryControl)\b/,
    )
  expect(sources['SessionToolSettings.jsx']).not.toMatch(/\bTeamRecoveryControl\b/)
  const mounts = [...sources['SessionToolSettings.jsx'].matchAll(/<(PtcModeControl|Team\w+Control)\b/g)].map((match) => match[1])
  expect(mounts).toEqual(['PtcModeControl'])
  expect(sources['TeamPanel.jsx']).toContain('<TeamBoardControl')
  expect(sources['TeamPanel.jsx']).not.toMatch(/team\/(start|preview|resume|cancel|change-model)|teammates\/mode['"]/)
  expect(sources['renderer.jsx']).toContain('<TeamPanel')
  expect(sources['ModelWork.jsx']).not.toContain('TeamPanel')
  expect(sources['renderer.jsx']).not.toContain('ModelWorkPanel')
  expect(sources['WorkbenchSettings.jsx']).toContain('<SessionToolSettings')
  expect(sources['renderer.jsx'].match(/<TeamModeControl\b/g)).toHaveLength(1)
  const toolbar = sources['renderer.jsx'].split('ref={toolsTrigger}')[1].split('</TitleBar>')[0]
  expect(toolbar).toMatch(/工具\s*<\/button>\s*\{view && fileAccess.editDirectory && \(\s*<TeamModeControl/)
  expect(sources['renderer.jsx']).not.toContain('PtcModeControl')
  expect(sources['renderer.jsx']).not.toContain('TeamBoardControl')
})
