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
  export { SessionToolSettings } from './SessionToolSettings.jsx'
  export { TeamPanel, useTeamActivity } from './TeamPanel.jsx'
  export { SubagentPage } from './SubagentPage.jsx'
  export { listedAgents } from './agent-list.mjs'
`
const birth = 'b'.repeat(64)
let script, dom, ui, root, stop, main, listeners, calls, bridge, statuses

beforeAll(async () => {
  const { outputFiles } = await build({
    absWorkingDir: app,
    stdin: { contents: entry, resolveDir: path.join(app, 'src') },
    bundle: true,
    write: false,
    loader: { '.css': 'empty' },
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
    TextDecoder,
    TextEncoder,
    URL,
    AbortController,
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
      if (kind === 'team/list') return statuses.runs ?? []
      if (kind === 'job')
        return { result: { text: statuses.result ?? '**Search** passed. ![remote](https://example.invalid/logo)' } }
      if (kind === 'teammates/quarantine/read') return { agents: statuses.agents ?? [] }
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

const view = { sessionId: 's1', birth, pending: [], records: [], jobs: [] }
async function mount(Component, props) {
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(main)
  await act(async () => root.render(React.createElement(Component, props)))
  await flush()
}

test('session preferences expose PTC without a second Team toggle', async () => {
  await mount(ui.SessionToolSettings, { bridge, view })
  expect(calls).toEqual([['ptc/mode/read', { sessionId: 's1' }]])
  const [ptc] = main.querySelectorAll('[role=switch]')
  expect(main.querySelector('.neo-team-board, .neo-team-mode')).toBeNull()
  expect(main.querySelector('.neo-ptc-mode').textContent).toContain('PTC')
  expect(main.textContent).toContain('不影響一般對話的編輯權限')
  await act(async () => ptc.click())
  expect(calls.filter(([kind]) => kind.endsWith('/mode'))).toEqual([
    ['ptc/mode', { sessionId: 's1', enabled: true }],
  ])
  await act(async () => ui.setLanguage('en'))
  expect(main.querySelector('.neo-ptc-mode').textContent).toContain('Programmatic tools')
  await act(async () => ui.setLanguage('zh-Hans'))
  expect(main.textContent).toContain('程序化工具')
})

test('no conversation means no mode request or mutation', async () => {
  await mount(ui.SessionToolSettings, { bridge, view: null })
  expect(main.querySelector('button')).toBeNull()
  expect(calls).toEqual([])
  expect(main.textContent).toContain('開啟對話')
})

const close = vi.fn()
function Panel({ value = view, job, choices }) {
  const data = ui.useTeamActivity(bridge, value, true)
  const [page, open] = React.useState()
  const agents = ui.listedAgents(value, data)
  if (page) return React.createElement(ui.SubagentPage, { bridge, page, view: value, data, agents, choices })
  return React.createElement(ui.TeamPanel, {
    key: value.birth,
    bridge,
    data,
    view: value,
    openAgent: open,
    agents,
    close,
  })
}

test('refreshes the open roster when a late completion retires without starting a lead turn', async () => {
  const child = { id: 'child', role: 'reviewer', name: 'Recheck', status: 'running' }
  statuses.agents = [child]
  const records = [{ revision: 5, fact: { type: 'turn/stopped', inputId: 'lead', start: 2 } }]
  const update = async (record) => {
    records.push(record)
    await act(async () => root.render(React.createElement(Panel, { value: { ...view, records: [...records] } })))
    await flush()
  }
  const reads = () => calls.filter(([kind]) => kind === 'teammates/quarantine/read').length
  await mount(Panel, { value: { ...view, records: [...records] } })
  expect(main.querySelector('.neo-agent-state').textContent).toBe('執行中')
  expect(reads()).toBe(1)
  const inputId = 'teammate:~tm-c-' + 'c'.repeat(24)
  const text = JSON.stringify({ status: 'completed', answer: 'Checked' })
  await update({ revision: 6, fact: { type: 'input/admitted', inputId: 'human', origin: {kind:'human'}, text } })
  expect(reads()).toBe(1)
  statuses.agents = [{ ...child, status: 'idle', lastReceipt: { status: 'completed', turnId: 'work', summary: text } }]
  await update({ revision: 7, fact: { type: 'input/admitted', inputId, origin: {kind:'host', purpose:'teammate'}, text } })
  expect(main.querySelector('.neo-agent-state').textContent).toBe('已提交報告')
  expect(reads()).toBe(2)
  await update({ revision: 8, fact: { type: 'input/cancelled', inputId }, teammateReportOnly: true, teammateReportText: text })
  expect(main.querySelector('.neo-agent-state').textContent).toBe('已提交報告')
  expect(reads()).toBe(2)
})

test('observes a brokered subagent while the lead is still running and refreshes after interruption', async () => {
  const visible = { ...view, live: { inputId: 'lead', start: 2 }, workspaceEdits: true, headRevision: 3 }
  function Summary({ value }) {
    const data = ui.useTeamActivity(bridge, value, false)
    return React.createElement('output', null, data?.members[0]?.status)
  }
  const result = tool => ({
    revision: 4, toolName: 'run_code', fact: {type: 'tool/result'}, program: { rows: [{ tool }] },
  })
  await mount(Summary, { value: { ...visible, records: [result('read_file')] } })
  expect(calls).toEqual([])
  statuses.agents = [{ id: 'child', status: 'running' }]
  await act(async () => root.render(React.createElement(Summary, { value: { ...visible, records: [result('subagent')] } })))
  expect(main.textContent).toBe('running')
  statuses.agents = [{ id: 'child', status: 'idle' }]
  const records = [result('subagent'), { revision: 5, fact: { type: 'turn/interrupted' } }]
  await act(async () => root.render(React.createElement(Summary, { value: { ...visible, live: null, records } })))
  expect(main.textContent).toBe('idle')
  expect(calls.filter(([kind]) => kind === 'teammates/quarantine/read')).toHaveLength(2)
})

test('the separate team overlay follows assigned work and never exposes manual dispatch or remote content', async () => {
  statuses.runs = [
    { birth: 'stale', id: 'old', tasks: [{ brief: 'other session' }] },
    {
      birth,
      id: 't1',
      fromChat: true,
      phase: 'completed',
      running: false,
      roles: { reviewer: { selection: { model: 'Astra', reasoningEffort: 'max' } } },
      tasks: [
        { role: 'reviewer', jobId: 'job1', operationId: 'op1', status: 'completed', brief: 'Review search' },
      ],
    },
  ]
  await mount(Panel, { job: 'job1', value: { ...view, heldReports: ['t1'] } })
  expect(main.querySelector('.neo-team-float')).toBeTruthy()
  expect(main.textContent).toContain('結果尚未交回主代理')
  expect(main.textContent).not.toContain('Review search')
  expect(main.textContent).toContain('獨立複核 · Astra')
  expect(main.querySelector('.neo-member-result')).toBeNull()
  expect(calls.some(([kind]) => kind === 'job')).toBe(false)
  expect(main.querySelector('img, a, form, [role=switch], input, textarea, select')).toBeNull()
  expect(main.textContent).not.toContain('other session')
  expect(main.querySelectorAll('button.neo-member')).toHaveLength(2)
  expect(main.querySelector('.neo-team-board')).toBeTruthy()
  expect(
    calls.every(([kind]) =>
      ['team/list', 'team-board/read', 'teammates/quarantine/read', 'job'].includes(kind),
    ),
  ).toBe(true)
  await act(async () =>
    main
      .querySelector('.neo-team-run button.neo-member')
      .dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  )
  expect(close).toHaveBeenCalledWith(true)
  await act(async () => main.querySelector('.neo-team-run button.neo-member').click())
  expect(main.querySelector('.neo-team-float')).toBeNull()
  expect(main.querySelector('.neo-agent-page').textContent).toContain('Review search')
  expect(main.textContent).toContain('Astra · Max')
  expect(main.querySelector('.neo-member-result strong').textContent).toBe('Search')
  expect(main.querySelector('img, a, form, [role=switch], input, textarea, select')).toBeNull()
})

test('expands a verified review into its provider, inputs and summary without exposing internal IDs', async () => {
  const choices = ['north', 'south'].map((profile) => ({
    profile, model: 'Astra', providerLabel: 'Company', protocol: 'openai-responses',
  }))
  statuses.result = JSON.stringify({ verdict: 'approve', summary: 'Both checks passed.', evidence: ['hidden-id'] })
  statuses.runs = [{
    birth, id: 't1', fromChat: true, phase: 'completed', running: false,
    roles: { architect: {}, reviewer: {} },
    tasks: [
      { id: 'a', role: 'architect', operationId: 'op1', status: 'completed', brief: 'Look up the source' },
      {
        role: 'reviewer', permission: 'review', operationId: 'op2', jobId: 'j', status: 'completed',
        selection: { profile: 'south', model: 'Astra', reasoningEffort: 'max' },
        protocol: 'openai-responses', receipt: { approved: true }, files: ['src/price.ts'], dependsOn: ['a'],
      },
    ],
  }]
  await mount(Panel, { choices })
  expect(main.querySelector('.neo-member-route')).toBeNull()
  await act(async () => main.querySelectorAll('.neo-team-run button.neo-member')[1].click())
  expect(main.querySelector('.neo-member-route').textContent).toBe('Company (south) · Astra · Max')
  expect(main.textContent).toContain('src/price.ts')
  expect(main.textContent).toContain('依賴：架構分析')
  expect(main.textContent).toContain('複核通過')
  expect(main.textContent).toContain('Both checks passed.')
  expect(main.textContent).not.toContain('hidden-id')
})

test('members without shared tasks are visible and switching sessions drops old activity', async () => {
  statuses.board = { supported: true, enabled: false, tasks: [] }
  statuses.agents = [
    { isRoot: true, id: 'root', name: 'The lead' },
    { isRoot: false, id: 'a', role: 'reviewer', name: 'First reviewer', status: 'running' },
  ]
  await mount(Panel)
  expect(main.textContent).toContain('First reviewer')
  expect(main.textContent).not.toContain('The lead')
  statuses.agents = []
  await act(async () =>
    root.render(React.createElement(Panel, { value: { ...view, sessionId: 's2', birth: 'c'.repeat(64) } })),
  )
  await flush()
  expect(main.textContent).not.toContain('First reviewer')
  expect(main.textContent).toContain('目前沒有子代理')
  expect(main.textContent).toContain('目前沒有分工')
  expect(main.querySelector('.neo-team-board')).toBeTruthy()
})
