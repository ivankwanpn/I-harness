import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { agentTab, agentAnchor } from '../src/agent-tab.mjs'
import { listedAgents } from '../src/agent-list.mjs'
import { TeamPanel } from '../src/TeamPanel.jsx'
import { MemberUsage, TeamUsage } from '../src/TeamUsage.jsx'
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

it('keeps every section on the progress and Team panels when there are no entries', async () => {
  bridge.request.mockImplementation(async (kind) => {
    expect(kind).toBe('team-board/read')
    return { supported: true, enabled: false, reasonCode: 'team-mode-disabled', tasks: [] }
  })
  const info = { ...data, members: [], teams: [] }
  const titleRows = id => [...find(id).querySelectorAll(':scope > section')].map(section =>
    section.querySelector('.neo-team-kicker')?.textContent)
  const snapshot = { list: { sessionId, turn, items: [] } }
  await render(<>
    <SessionProgress visible bridge={bridge} view={view} progress={{ snapshot }} />
    <TeamPanel data={info} bridge={bridge} view={view} close={() => {}} />
  </>)
  const empty = ['待辦0', '子代理0', '背景工作0', 'Computer Use0', '側邊對話 /btw']
  expect(titleRows('.neo-progress-stack')).toEqual(empty)
  expect(titleRows('.neo-team-float')).toEqual(['子代理0', '主代理分工0', '共享任務板'])
  expect(find('.neo-team-board').textContent).toContain('頂端「工具」旁')
  expect(find('.neo-progress-stack .neo-member, .neo-team-float .neo-member')).toBeNull()
  expect(bridge.request).toHaveBeenCalledTimes(1)
  const stale = { list: { sessionId, turn: { inputId: 'other', start: 1 },
    items: [{ id: 'old', status: 'pending', content: 'old plan' }] } }
  await render(<SessionProgress visible bridge={bridge} view={view} progress={{ snapshot: stale }} />)
  expect(titleRows('.neo-progress-stack')).toEqual(empty)
  expect(find('.neo-progress-stack').textContent).not.toContain('old plan')
})

it('keeps the empty subagent section between a paged plan and a job', async () => {
  const items = Array.from({length: 7}, (_, i) => ({ id: 'todo-' + i, status: 'completed', content: 'step ' + i }))
  const progress = { snapshot: { list: { sessionId, items, turn } } }
  const current = { ...view, jobs: [{ id: 'job-1', title: 'task', status: 'running' }] }
  await render(<SessionProgress visible bridge={bridge} view={current} progress={progress} />)
  expect(find('.neo-progress-stack').children).toHaveLength(5)
  expect(find('.neo-progress-agents').textContent).toContain('目前沒有子代理')
  expect(find('.neo-progress-jobs .neo-job-rows').textContent).toContain('task')
  expect(document.querySelectorAll('.neo-todo-progress li')).toHaveLength(5)
  await click(find('.neo-todo-pages button:last-child'))
  expect(document.querySelectorAll('.neo-todo-progress li')).toHaveLength(2)
  expect(find('.neo-progress-agents').textContent).toContain('目前沒有子代理')
})

it('shows observed app activity from receipts without exposing text or calling any native endpoint', async () => {
  const control = { action: 'typeText', appHandle: 'opaque', text: 'do not expose input', windowId: 'private-window' }
  const request = (rev, name, args) => ({ revision: rev, fact: { type: 'tool/request',
    inputId: 'one', start: 2, calls: [{id: 'op', name, argumentsPreview: JSON.stringify(args)}] } })
  const result = (revision, value, outputRef, errorCode) => ({ revision, outputRef, fact: {
    type: 'tool/result', request: revision - 1, callId: 'op', start: 2, inputId: 'one',
    outputPreview: JSON.stringify(value), errorCode,
  } })
  const records = [
    request(3, 'cua_observe', { action: 'getApp', selector: 'do not show selector' }),
    result(4, {appHandle: 'opaque', name: 'Editor', appId: 'private-id'}, 'app-result'),
    request(5, 'cua_control', control),
    result(6, { message: 'private output' }, 'safe-ref', 'TOOL_APPROVAL_DENIED'),
    request(7, 'cua_observe', { action: 'getScreenshot', appHandle: 'opaque', windowId: 'private-window' }),
  ]
  const open = vi.fn()
  const renderPanel = list => render(<SessionProgress visible view={{ ...view, records: list }}
    progress={{snapshot:{list:{items:[]}}}} bridge={bridge} openOutput={open} />)
  await renderPanel(records)
  const panel = () => find('.neo-progress-computer')
  expect(panel().textContent).toContain('Editor')
  expect(panel().textContent).toContain('執行中')
  expect(panel().querySelectorAll('button')).toHaveLength(1)
  expect(panel().querySelector('button').disabled).toBe(true)
  await renderPanel(records.slice(0, -1))
  expect(panel().textContent).toContain('已拒絕')
  expect(panel().innerHTML).not.toMatch(/private|opaque|expose input|selector/)
  await click(panel().querySelector('button'))
  expect(open).toHaveBeenCalledWith({ref:'safe-ref',inputId:'one',revision:6})
  expect(bridge.request).not.toHaveBeenCalled()
})

it('opens a local Shell in a separate tab and never mistakes an old launch for a live process', async () => {
  const { commandActivity, commandReceipt, shellTab } = await import('../src/command-activity.mjs')
  const { LocalCommandPage } = await import('../src/LocalCommands.jsx')
  const id = 'c'.repeat(32)
  const promotion = commandReceipt('run_local_command',{command:'demo'},{status:'running',jobId:id})
  const records = [{commandReceipt:promotion}]
  const history = commandActivity({records})
  expect(history).toMatchObject([{id,status:'unconfirmed'}])
  expect(commandReceipt('stop_local_command',{id:'other'},{id,status:'stopped',running:false})).toBeUndefined()
  records.push({commandReceipt:commandReceipt('check_local_command',{id},{id,status:'completed',running:false,exitCode:0})})
  expect(commandActivity({records})).toMatchObject([{id,status:'completed',exitCode:0}])
  const commands=commandActivity({records,localCommands:[{id,status:'running',startedAt:Date.now(),command:'demo'}]})
  expect(commands).toHaveLength(1)
  const key = shellTab(birth,id)
  const show = vi.fn(k=>tabs.show(k))
  await render(<SessionProgress visible commands={commands} bridge={bridge} view={view}
    progress={{snapshot:{list:{items:[]}}}} showTool={show} />)
  expect(find('.neo-progress-jobs').textContent).toContain('執行中')
  expect(bridge.request).not.toHaveBeenCalled()
  await click(find('.neo-progress-jobs button'))
  expect(show).toHaveBeenCalledWith(key)
  expect(tabs.snapshot().current).toBe(key)
  bridge.request.mockResolvedValue({id,running:false,stdout:{tail:'captured result'},stderr:{tail:''}})
  await render(<LocalCommandPage tab={key} view={{...view,selectionVersion:5}} bridge={bridge} commands={commands} />)
  expect(bridge.request).toHaveBeenCalledWith('local-command/details',{id,sessionId,birth,selectionVersion:5})
  expect(document.body.textContent).toContain('captured result')
  await render(<LocalCommandPage tab={key} view={view} bridge={bridge} commands={history} />)
  expect(document.body.textContent).not.toContain('captured result')
  expect(document.body.textContent).toContain('結果待確認')
  expect(bridge.request).toHaveBeenCalledTimes(1)
})

it('opens a passive team subtotal, labels unknown costs and never mixes generations', async () => {
  const data = { knownInputTokens:49820,outputTokens:2134,knownTotalTokens:51954,attempts:2,complete:false,
    cacheReadTokens:null,cacheReadReports:0,billing:'subscription',estimatedCosts:null }
  const usage = {...data,byAgent:[{memberId:'lead', isRoot:true,attempts:0},
    { ...data,memberId:'m1',isRoot:false }]}
  bridge.request.mockResolvedValueOnce({birth,usage})
  await render(<TeamUsage bridge={bridge} view={view} members={members} />)
  expect(bridge.request).toHaveBeenCalledWith('teammates/usage',{sessionId,birth})
  const sheet = find('.neo-team-usage')
  expect(sheet.textContent).toContain('已知小計')
  expect(sheet.textContent).toContain((51954).toLocaleString())
  expect(sheet.textContent).toContain('訂閱 · 費用未知')
  expect(sheet.textContent).toContain('尚無用量收據')
  expect(sheet.textContent).not.toContain('USD 0')
  bridge.request.mockResolvedValueOnce({birth:'c'.repeat(64),usage})
  await click(sheet.querySelector('button'))
  expect(sheet.textContent).toContain('用量收據無法核對')
  expect(sheet.textContent).not.toContain((51954).toLocaleString())
  await render(<MemberUsage usage={{...data,complete:true,turnCount:1,turns:[
    {...data,number:1,lastToolCount:2,lastMessageCount:8},
  ]}} />)
  expect(find('.neo-agent-usage').textContent).toContain('8 則訊息、2 個工具定義')
  expect(bridge.request).toHaveBeenCalledTimes(2)
})
