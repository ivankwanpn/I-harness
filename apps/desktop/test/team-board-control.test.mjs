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
  export { TeamBoardControl } from './TeamBoardControl.jsx'
`
const birth = 'b'.repeat(64)
const view = Object.freeze({ birth, pending: [] })
const board = (tasks = [], revision = 3) => ({
  supported: true, enabled: true, revision, maxTasks: 256, tasks,
})
const sample = board([
  {
    id: 'task-1', revision: 2, title: 'Inspect API', details: 'Read handlers',
    status: 'in_progress', ownerId: 'member-alpha', ownerName: 'alpha',
    blockedBy: [], writeScopes: ['src/api'], ready: false,
    writeScopeWarnings: ['write scopes overlap with task-2'],
  },
  {
    id: 'task-2', revision: 1, title: 'Document', status: 'pending',
    blockedBy: ['task-1'], writeScopes: ['docs'], ready: false, writeScopeWarnings: [],
  },
], 3)

let script, dom, ui, root, stop, main, listeners, calls, handler, current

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
    module, require: createRequire(import.meta.url), window,
    document: window.document, localStorage: window.localStorage, crypto: window.crypto,
    setTimeout: window.setTimeout, clearTimeout: window.clearTimeout,
  })
  ui = module.exports
  stop = ui.initializeLanguage()
  main = window.document.querySelector('main')
  listeners = new Set()
  calls = []
  current = sample
  handler = undefined
  dom.window.neo = undefined
  var bridge = { request: vi.fn(), onEvent: vi.fn() }
  bridge.request.mockImplementation(async (kind, params) => {
    calls.push([kind, params])
    if (kind !== 'team-board/read') throw new Error('Unexpected RPC ' + kind)
    if (handler) return handler(params)
    return structuredClone(current)
  })
  bridge.onEvent.mockImplementation((listener) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  })
  dom.window.__bridge = bridge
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

function bridge() {
  return dom.window.__bridge
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function mount(props = {}) {
  const { window } = dom
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(main)
  const make = (overrides) =>
    React.createElement(function LanguageRoot() {
      ui.useLanguage()
      return React.createElement(ui.TeamBoardControl, {
        bridge: bridge(), sessionId: 's1', view,
        ...overrides,
      })
    })
  await act(async () => root.render(make(props)))
  await flush()
  return make
}

async function rerender(make, props) {
  await act(async () => root.render(make(props)))
  await flush()
}

async function emit(event) {
  await act(async () => {
    for (const listener of [...listeners]) listener(event)
    await Promise.resolve()
  })
  await flush()
}

const section = () => main.querySelector('.neo-team-board')

test('renders an accessible read-only board in zh-Hant, zh-Hans and English, including empty state', async () => {
  await mount()
  const first = section()
  expect(first).toBeTruthy()
  expect(calls[0]).toEqual(['team-board/read', { sessionId: 's1' }])
  const heading = first.querySelector('h3')
  expect(heading.textContent).toBe('共享任務板')
  expect(first.getAttribute('aria-labelledby')).toBe(heading.id)
  expect(main.querySelector(`[id="${first.getAttribute('aria-labelledby')}"]`)).toBe(heading)
  expect(first.querySelector('details')).toBeNull()
  expect(first.querySelector('button.neo-member').textContent).toContain('Inspect API')
  expect(first.querySelector('[role="status"]').textContent).toBe('共 2 項任務')
  expect(first.querySelector('[role=status]').title).toBe('修訂 3')
  expect(first.textContent).toContain('Inspect API')
  expect(first.textContent).not.toContain('Read handlers')
  expect(first.querySelector('.neo-task-alert').getAttribute('aria-label')).toBe('寫入範圍重疊警告')
  expect(first.textContent).toContain('等待前置任務')
  expect(first.textContent).toContain('執行中')
  expect(first.querySelector('ul[aria-label="共享任務"]')).toBeTruthy()
  expect(first.querySelectorAll('button:not(.neo-member),input,select,textarea,[role="switch"]')).toHaveLength(0)

  await act(async () => ui.setLanguage('zh-Hans'))
  expect(section().querySelector('h3').textContent).toBe('共享任务板')
  expect(section().textContent).toContain('共 2 项任务')
  expect(section().textContent).toContain('运行中')
  expect(section().textContent).toContain('等待前置任务')

  await act(async () => ui.setLanguage('en'))
  expect(section().querySelector('h3').textContent).toBe('Shared task board')
  expect(section().querySelectorAll('button.neo-member')).toHaveLength(2)
  expect(section().textContent).toContain('2 tasks')
  expect(section().querySelector('[role=status]').title).toBe('Revision 3')
  expect(section().textContent).toContain('Running')
  expect(section().textContent).toContain('Waiting on dependencies')

  current = board([], 4)
  await emit({ type: 'team-board/changed', sessionId: 's1', birth, revision: 4 })
  expect(calls).toHaveLength(2)
  expect(section().textContent).toContain('There are no shared tasks yet.')
  expect(section().textContent).toContain('0 tasks')
  expect(section().querySelector('.neo-team-board-task')).toBeNull()

  current = { supported: true, enabled: false, revision: 0, maxTasks: 256, tasks: [], reasonCode: 'team-mode-disabled' }
  await emit({ type: 'teammates/mode/changed', sessionId: 's1', birth, enabled: false })
  expect(calls).toHaveLength(3)
  expect(section()).toBeNull()
})

test('refreshes on matching events, follows session/birth/view changes, filters foreign events and ignores stale responses', async () => {
  const pending = []
  bridge().request.mockImplementation((kind, params) => {
    calls.push([kind, params])
    if (kind !== 'team-board/read') return Promise.reject(new Error('Unexpected RPC ' + kind))
    return new Promise((resolve, reject) => pending.push({ resolve, reject }))
  })
  const settle = async (index, value) => {
    await act(async () => {
      pending[index].resolve(value)
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  const make = await mount()
  expect(pending).toHaveLength(1)
  await settle(0, sample)
  expect(section().textContent).toContain('Inspect API')

  // Foreign session or birth events never trigger a read.
  await emit({ type: 'team-board/changed', sessionId: 'other', birth, revision: 9 })
  await emit({ type: 'team-board/changed', sessionId: 's1', birth: 'c'.repeat(64), revision: 9 })
  expect(pending).toHaveLength(1)

  // Matching event refreshes; this request becomes stale after switching sessions.
  await emit({ type: 'team-board/changed', sessionId: 's1', birth, revision: 4 })
  expect(pending).toHaveLength(2)
  await rerender(make, { sessionId: 's2', view: { birth: 'd'.repeat(64), pending: [] } })
  expect(pending).toHaveLength(3)
  expect(calls.at(-1)).toEqual(['team-board/read', { sessionId: 's2' }])
  await settle(2, board([{ ...sample.tasks[1], id: 'task-9', title: 'Session two task' }], 1))
  expect(section().getAttribute('data-session')).toBe('s2')
  expect(section().textContent).toContain('Session two task')
  await settle(1, board([{ ...sample.tasks[0], title: 'Stale session one task' }], 8))
  expect(section().textContent).toContain('Session two task')
  expect(section().textContent).not.toContain('Stale session one task')

  // Replacing the view object (reopen/birth refresh) issues another read and shows its fresh result.
  await rerender(make, { sessionId: 's2', view: { birth: 'd'.repeat(64), pending: [], selectionVersion: 2 } })
  expect(pending).toHaveLength(4)
  await settle(3, board([{ ...sample.tasks[1], id: 'task-10', title: 'Reopened board task' }], 2))
  expect(section().textContent).toContain('Reopened board task')
  expect(calls.every(([kind]) => kind === 'team-board/read')).toBe(true)
})

test('surfaces read failures and invalid journals as localized role alerts without showing stale tasks', async () => {
  bridge().request.mockRejectedValue(new Error('disk unavailable'))
  await mount()
  expect(section()).toBeTruthy()
  expect(section().querySelector('[role="alert"]').textContent).toBe('無法讀取共享任務板，請稍後再試。')
  expect(section().querySelector('.neo-team-board-task')).toBeNull()
  await act(async () => ui.setLanguage('en'))
  expect(section().querySelector('[role="alert"]').textContent).toBe('Couldn’t read the shared task board. Try again shortly.')
  await act(async () => root.unmount())
  root = undefined

  handler = async () => ({
    supported: true, enabled: true, revision: 0, maxTasks: 256, tasks: [], reasonCode: 'board-invalid',
  })
  bridge().request.mockImplementation(async (kind, params) => {
    calls.push([kind, params])
    if (kind !== 'team-board/read') throw new Error('Unexpected RPC ' + kind)
    return handler(params)
  })
  await mount()
  expect(section().querySelector('[role="alert"]').textContent).toBe(
    'The shared task board record is invalid and can’t be shown right now.',
  )
  expect(section().textContent).not.toContain('There are no shared tasks yet.')
})

test('opens one read-only shared task with details and dependencies outside the floating list', async () => {
  const make = await mount({ selectedId: 'task-1' })
  expect(section()).toBeNull()
  expect(main.textContent).toContain('負責人：alpha')
  expect(main.textContent).toContain('Read handlers')
  expect(main.textContent).toContain('寫入範圍：src/api')
  expect(main.textContent).toContain('write scopes overlap with task-2')
  expect(main.querySelector('button,form,input')).toBeNull()
  await act(async () => ui.setLanguage('zh-Hans'))
  expect(main.textContent).toContain('负责人：alpha')
  await act(async () => ui.setLanguage('en'))
  expect(main.textContent).toContain('Owner: alpha')
  expect(main.textContent).toContain('Write scopes: src/api')
  expect(main.querySelector('ul[aria-label="Write-scope overlap warnings"]')).toBeTruthy()
  await rerender(make, { selectedId: 'task-2' })
  expect(main.textContent).toContain('Depends on: Inspect API')
})
