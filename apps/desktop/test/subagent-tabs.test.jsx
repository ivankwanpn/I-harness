import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { agentTab, agentAnchor } from '../src/agent-tab.mjs'
import { listedAgents } from '../src/agent-list.mjs'
import { TeamPanel } from '../src/TeamPanel.jsx'
import { SessionProgress } from '../src/SessionProgress.jsx'
import { SessionTodos } from '../src/SessionTodos.jsx'
import { SubagentPage } from '../src/SubagentPage.jsx'
import { sidebarTabs } from '../src/sidebar-tabs.mjs'

vi.mock('../build/retained.mjs', () => ({}))
vi.mock('../src/BackgroundJobs.jsx', () => ({ jobName: (j) => j.title, jobStatus: (j) => j.status }))
const birth = 'a'.repeat(64)
const sessionId = 'work'
const turn = { inputId: 'one', start: 2 }
const view = { birth, sessionId, live: turn, records: [], jobs: [] }
const selection = { model: 'Astra', reasoningEffort: 'max' }
const members = ['m1', 'm2'].map((id) => ({
  name: 'reviewer', role: 'reviewer', id, selection, status: 'idle', description: 'Brief ' + id,
  lastReceipt: { status: 'completed', summary: JSON.stringify({ status: 'completed', answer: 'Report ' + id }) },
}))
const team = { id: 't', birth, roles: { architect: { selection } }, fromChat: true,
  tasks: [{ id: 'one', operationId: 'op', status: 'pending', role: 'architect', brief: 'Draft design' }] }
const data = { birth, sessionId, members, teams: [team] }
let bridge, tabs, root, opened
const find = (selector) => document.querySelector(selector)
const click = (item) => act(async () => item.click())
beforeEach(() => {
  const { window } = new JSDOM('<main></main>', { url: 'https://panel.test/' })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(find('main'))
  tabs = sidebarTabs(window.localStorage, 'test')
  bridge = {
    request: vi.fn(async (kind, args) => {
      if (kind === 'team-board/read') return { supported: true, enabled: true, tasks: [
        { id: 'task-1', title: 'Check receipt', details: 'Read the amounts', status: 'completed' },
      ] }
      if (kind === 'teammates/activity') return { birth, memberId: args.memberId, total: 1,
        calls: [{ name: 'read_file', path: 'src/amount.mjs', state: 'completed' }] }
      throw Error(kind)
    }),
    onEvent() { return () => {} },
  }
  opened = (key, title) => { tabs.show(key); tabs.namePage(key, title) }
})
afterEach(async () => {
  await act(async () => root.unmount())
  window.close()
  vi.unstubAllGlobals()
})
const render = (node) => act(async () => root.render(node))
const page = (key) => <SubagentPage key={key} bridge={bridge} view={view} data={data}
  store={tabs} agents={listedAgents(view, data)} page={key} />

it('offers exactly the same identities on both panels, keeps names separate and does not embed reports', async () => {
  const agents = listedAgents(view, data)
  const props = { bridge, data, view, agents, openAgent: opened }
  await render(<>
    <TeamPanel {...props} close={() => {}} />
    <SessionProgress {...props} visible progress={{ snapshot: {} }} />
  </>)
  const teamRows = [...document.querySelectorAll('.neo-team-float .neo-agent-rows button')]
  const activityRows = [...document.querySelectorAll('.neo-progress-stack .neo-agent-rows button')]
  expect(teamRows).toHaveLength(3)
  expect(teamRows.map((row) => row.textContent)).toEqual(activityRows.map((row) => row.textContent))
  expect(document.body.textContent).not.toMatch(/Brief m1|Report m1|Draft design|Read the amounts/)
  expect(document.querySelectorAll('.neo-team-float .neo-activity-scroll')).toHaveLength(3)
  await click(teamRows[0])
  const primary = tabs.snapshot().current
  tabs.rememberAgentOffset(primary, 118)
  tabs.rememberAgentLog(primary, true)
  await click(activityRows[1])
  const secondary = tabs.snapshot().current
  expect(secondary).not.toBe(primary)
  await click(activityRows[0])
  expect(tabs.snapshot()).toMatchObject({ current: primary, visible: true, tabs: [primary, secondary] })
  expect(tabs.agentOffset(primary)).toBe(118)
  expect(tabs.agentOffset(secondary)).toBe(0)
  expect(tabs.agentLogExpanded(secondary)).toBe(false)
  await click(teamRows[2])
  const assignment = tabs.snapshot().current
  await click(activityRows[2])
  expect(tabs.snapshot().tabs).toEqual([primary, secondary, assignment])
  const renewed = sidebarTabs(window.localStorage, 'test')
  expect(renewed.snapshot()).toEqual(tabs.snapshot())
  expect(window.localStorage.getItem('test')).not.toMatch(/Brief m1|Report m1|Draft design/)
  expect(bridge.request.mock.calls.map(([kind]) => kind)).toEqual(['team-board/read'])
  await click(find('.neo-team-board-task button'))
  const task = tabs.snapshot().current
  expect(agentAnchor(task)).toMatchObject({ type: 'task', id: 'task-1' })
  await render(page(task))
  expect(find('.neo-task-page').textContent).toContain('Read the amounts')
  await render(page(primary))
  expect(find('.neo-agent-log').open).toBe(true)
  expect(find('.neo-agent-log').textContent).toContain('src/amount.mjs')
  expect(find('.neo-agent-report').textContent).toContain('Report m1')
  await render(page(secondary))
  expect(find('.neo-agent-log').open).toBe(false)
  expect(document.body.textContent).toContain('Report m2')
  expect(document.body.textContent).not.toContain('Report m1')
  expect(bridge.request.mock.calls.every(([kind]) => ['team-board/read', 'teammates/activity'].includes(kind))).toBe(true)
})

it('uses a stable assignment tab across acceptance, result and host refresh and rejects stale locators', async () => {
  const key = listedAgents(view, data).at(-1).key
  const running = { ...team, tasks: team.tasks.map((task) => ({ ...task, status: 'claimed', jobId: 'new' })) }
  const rows = listedAgents({ ...view, jobs: [{ kind: 'review', trigger: 'operator', id: 'new' }] },
    { ...data, teams: [running] })
  expect(rows).toHaveLength(3)
  expect(rows.at(-1).key).toBe(key)
  for (const bad of ['agent:{}', 'agent:[]', 'agent:["b","unexpected","1"]', key + ' ', 'agent:bad'])
    expect(agentAnchor(bad)).toBeUndefined()
  await render(page(agentTab('b'.repeat(64), 'member', 'm1')))
  expect(document.body.textContent).toContain('不屬於目前的對話')
  expect(bridge.request).not.toHaveBeenCalled()
})

it('pages long plans without reordering tasks and keeps manual choices until the next turn', async () => {
  const items = Array.from({ length: 13 }, (_, i) => ({ id: String(i), content: 'work-' + (i + 1),
    status: i === 6 ? 'in_progress' : i < 6 ? 'completed' : 'pending' }))
  const show = (tasks = items, current = turn) => render(
    <SessionTodos compact view={{ ...view, live: current }} snapshot={{ list: { sessionId, turn: current, items: tasks } }} />,
  )
  const pageText = () => find('.neo-todo-pages [role="status"]').textContent
  await show()
  expect(pageText()).toBe('2 / 3')
  expect(find('li').textContent).toBe('work-6')
  await click(find('.neo-todo-pages button:last-child'))
  expect(pageText()).toBe('3 / 3')
  expect(find('.neo-todo-pages button:last-child').disabled).toBe(true)
  expect(document.querySelectorAll('li')).toHaveLength(3)
  const moved = items.map((row, i) => ({ ...row, status: i === 0 ? 'in_progress' : 'pending' }))
  await show(moved)
  expect(pageText()).toBe('3 / 3')
  await click(find('.neo-todo-pages button'))
  await click(find('.neo-todo-pages button'))
  expect(pageText()).toBe('1 / 3')
  expect(find('.neo-todo-pages button').disabled).toBe(true)
  await show(items, { start: 23, inputId: 'next' })
  expect(pageText()).toBe('2 / 3')
  await show(items.slice(0, 4))
  expect(find('.neo-todo-pages')).toBeNull()
})
