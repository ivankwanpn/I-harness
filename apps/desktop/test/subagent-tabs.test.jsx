import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { agentTab, agentAnchor } from '../src/agent-tab.mjs'
import { listedAgents } from '../src/agent-list.mjs'
import { TeamPanel } from '../src/TeamPanel.jsx'
import { MemberUsage, TeamUsage } from '../src/TeamUsage.jsx'
import { setLanguage } from '../src/ui-language.mjs'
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
  vi.stubGlobal('localStorage', window.localStorage)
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
  setLanguage('zh-Hant')
  window.close()
  vi.unstubAllGlobals()
})
const render = (node) => act(async () => root.render(node))
const page = (key) => <SubagentPage key={key} bridge={bridge} view={view} data={data}
  store={tabs} agents={listedAgents(view, data)} page={key} />

function showTester(turnId, status = 'idle', answer = 'Report m1') {
  const member = { ...members[0], role: 'test_engineer', name: 'tester', status,
    lastReceipt: { turnId, status: 'completed', summary: JSON.stringify({ status: 'completed', answer }) } }
  const roster = { ...data, members: [member] }
  return render(<SubagentPage bridge={bridge} view={view} data={roster} store={tabs}
    agents={listedAgents(view, roster)} page={agentTab(birth, 'member', member.id)} />)
}
const activity = (verificationTurnId, checks, omitted = 0) => ({
  birth, memberId: 'm1', calls: [], total: 0, verificationTurnId, verification: { scope: 'turn', checks, omitted },
})

it('distinguishes the original assignment and latest report without exposing a disconnected subscription key', async () => {
  const member = {
    ...members[0], name: 'tester', role: 'test_engineer', description: 'Check the first version.',
    selection: { ...selection, profile: 'codex-sub-9876543210abcdef' },
    lastReceipt: { turnId: 'follow-up', status: 'completed', summary: JSON.stringify({
      status: 'completed', answer: 'Second run failed.',
    }) },
  }
  const roster = { ...data, members: [member] }
  bridge.request.mockResolvedValue(activity('follow-up', [{ tool: 'run_workspace_check', id: 'unit',
    status: 'failed', exitCode: 1 }]))
  await render(<SubagentPage bridge={bridge} view={view} data={roster} store={tabs}
    agents={listedAgents(view, roster)} page={agentTab(birth, 'member', member.id)} />)
  expect(find('.neo-member-route').textContent).toBe('測試工程師 · ChatGPT 訂閱 · Astra · Max')
  expect(find('.neo-agent-brief h3').textContent).toBe('最初指派')
  expect(find('.neo-agent-report h3').textContent).toBe('最新回報')
  expect(find('.neo-agent-report').textContent).toContain('Second run failed.')
  expect(find('.neo-agent-state').textContent).toBe('已提交報告')
  expect(find('.neo-agent-checks').textContent).toContain('退出碼 1')
  await act(async () => setLanguage('en'))
  expect(find('.neo-member-route').textContent).toBe('Test engineer · ChatGPT subscription · Astra · Max')
  expect(find('.neo-agent-report h3').textContent).toBe('Latest report')
  expect(find('.neo-agent-brief h3').textContent).toBe('Original assignment')
})

it('shows the check verdict and exit code separately from the completed task in all three languages', async () => {
  const tool = 'run_workspace_check'
  const checks = [
    { tool, id: 'unit', status: 'passed', exitCode: 0 },
    { tool, id: 'lint', status: 'failed', exitCode: 1 },
    { tool, id: 'typecheck', status: 'unrun', exitCode: null },
    { tool, id: null, status: 'unknown', exitCode: null },
  ]
  const calls = checks.map(check => ({ name: tool, state: check.exitCode === null ? check.status : 'completed', check }))
  calls.push({ name: tool, state: 'pending', check: { ...checks[3], id: 'queued' } })
  bridge.request.mockResolvedValue({ ...activity('first', checks, 1), calls, total: calls.length })
  await showTester('first')
  expect(find('.neo-agent-state').textContent).toBe('已提交報告')
  for (const [language, passed, failed, unrun, unknown, fallback, omitted, pending] of [
    ['zh-Hant', '通過 · 退出碼 0', '失敗 · 退出碼 1', '未執行', '未知', '工作區檢查', '另有 1 項檢查未顯示', '等待結果'],
    ['zh-Hans', '通过 · 退出码 0', '失败 · 退出码 1', '未执行', '未知', '工作区检查', '另有 1 项检查未显示', '等待结果'],
    ['en', 'Passed · Exit code 0', 'Failed · Exit code 1', 'Not run', 'Unknown', 'Workspace check', '1 check omitted', 'Waiting for results'],
  ]) {
    await act(async () => setLanguage(language))
    const summary = find('.neo-agent-checks')
    expect(summary.textContent).toContain(omitted)
    expect([...summary.querySelectorAll('li bdi')].map(node => node.textContent)).toEqual(['unit', 'lint', 'typecheck', fallback])
    const states = area => [...area.querySelectorAll('li small')].map(node => node.textContent)
    expect(states(summary)).toEqual([passed, failed, unrun, unknown])
    expect(states(find('.neo-agent-log'))).toEqual([passed, failed, unrun, unknown, pending])
  }
  expect(bridge.request).toHaveBeenCalledTimes(1)
})

it('requires integration evidence for the exact delivered turn independently of successful checks', async () => {
  const check = { tool: 'run_workspace_check', id: 'unit', status: 'passed', exitCode: 0 }
  const integration = { turnId: 'first', goalId: 'A', revision: 2 }
  let refresh
  bridge.onEvent = listener => { refresh = listener; return () => {} }
  bridge.request.mockResolvedValueOnce({ ...activity('second', [check]), integration })
  await showTester('second')
  expect(find('.neo-agent-checks').textContent).toContain('通過')
  expect(find('.neo-agent-hint')).toBeNull()
  expect(find('.neo-agent-state').textContent).toBe('已提交報告')
  bridge.request.mockResolvedValueOnce({ ...activity('first', [check]), integration })
  await showTester('first')
  expect(find('.neo-agent-hint').textContent).toContain('納入目前目標的驗收')
  await act(async () => setLanguage('en'))
  expect(find('.neo-agent-hint').textContent).toContain('verify the current goal')
  bridge.request.mockResolvedValueOnce(activity('first', [check]))
  await act(async () => refresh({ type: 'goal-v3/changed', sessionId, birth: 'other' }))
  expect(bridge.request).toHaveBeenCalledTimes(2)
  await act(async () => refresh({ type: 'goal-v3/changed', sessionId, birth }))
  expect(find('.neo-agent-hint')).toBeNull()
  expect(find('.neo-agent-checks').textContent).toContain('Passed')
  expect(bridge.request.mock.calls.map(([kind]) => kind)).toEqual(Array(3).fill('teammates/activity'))
})

it('keeps an inconclusive snapshot check unknown even with exit code zero', async () => {
  const check = { tool: 'run_confined_snapshot_check', id: null, status: 'unknown', exitCode: 0 }
  const command = { tool: 'run_confined_snapshot_command', id: null, status: 'failed', exitCode: 1 }
  const calls = [check, command].map(check => ({ name: check.tool, state: check.status, check }))
  bridge.request.mockResolvedValue({ ...activity('first', [check, command]), calls, total: calls.length })
  await showTester('first')
  for (const [language, name, commandName, unknown] of [
    ['zh-Hant', '隔離快照檢查', '隔離快照指令', '未知 · 退出碼 0'],
    ['zh-Hans', '隔离快照检查', '隔离快照命令', '未知 · 退出码 0'],
    ['en', 'Isolated snapshot check', 'Isolated snapshot command', 'Unknown · Exit code 0'],
  ]) {
    await act(async () => setLanguage(language))
    for (const area of ['.neo-agent-checks', '.neo-agent-log']) {
      expect(find(area).textContent).toContain(name)
      expect(find(area).textContent).toContain(commandName)
      expect(find(area + ' li small').textContent).toBe(unknown)
    }
  }
})

it('warns when check output was truncated even if the process returned zero', async () => {
  const check = { tool: 'run_workspace_check', id: 'unit', status: 'unknown', exitCode: 0, outputTruncated: true }
  bridge.request.mockResolvedValue(activity('large', [check]))
  await showTester('large')
  expect(find('.neo-agent-checks').textContent).toContain('記錄的輸出已截斷')
  expect(find('.neo-agent-checks').textContent).not.toContain('通過')
  await act(async () => setLanguage('en'))
  expect(find('.neo-agent-checks').textContent).toContain('Recorded output truncated')
})

it('distinguishes an empty check record from omitted or absent evidence', async () => {
  bridge.request.mockResolvedValueOnce(activity('first', []))
  await showTester('first')
  for (const [language, label] of [
    ['zh-Hant', '本回合未執行檢查。'], ['zh-Hans', '本轮未执行检查。'], ['en', 'No checks ran this turn.'],
  ]) {
    await act(async () => setLanguage(language))
    expect(find('.neo-agent-checks').textContent).toContain(label)
  }
  bridge.request.mockResolvedValueOnce(activity('second', [], 2))
  await showTester('second')
  expect(find('.neo-agent-checks').textContent).toContain('2 checks omitted')
  expect(find('.neo-agent-checks').textContent).not.toContain('No checks ran')
  bridge.request.mockResolvedValueOnce({ birth, memberId: 'm1', calls: [], total: 0 })
  await showTester('third')
  expect(find('.neo-agent-checks')).toBeNull()
})

it('waits for the matching report before displaying newer activity as this turn’s checks', async () => {
  const check = { tool: 'run_workspace_check', id: 'test-B', status: 'passed', exitCode: 0 }
  bridge.request.mockResolvedValue(activity('B', [check]))
  await showTester('A', 'idle', 'Report A failed')
  expect(find('.neo-agent-report').textContent).toContain('Report A failed')
  expect(find('.neo-agent-checks')).toBeNull()
  await showTester('B', 'idle', 'Report B')
  expect(find('.neo-agent-report').textContent).toContain('Report B')
  expect(find('.neo-agent-checks').textContent).toContain('test-B')
  expect(find('.neo-agent-checks').textContent).toContain('通過')
})

it.each([['A', undefined], [undefined, 'A'], [undefined, undefined], ['', ''], ['B', 'A']])(
  'never claims no checks ran when receipt %s and verification %s cannot be matched',
  async (turnId, verificationTurnId) => {
    bridge.request.mockResolvedValueOnce(activity(verificationTurnId, []))
    await showTester(turnId)
    expect(find('.neo-agent-checks')).toBeNull()
  },
)

it('clears a prior check when an identical receipt belongs to a new turn and ignores late replies', async () => {
  const first = activity('first', [{ tool: 'run_workspace_check', id: 'unit', status: 'passed', exitCode: 0 }])
  const late = Promise.withResolvers()
  bridge.request.mockResolvedValueOnce(first).mockReturnValueOnce(late.promise).mockResolvedValueOnce(activity('third', []))
  await showTester('first')
  expect(find('.neo-agent-checks').textContent).toContain('通過')
  await showTester('second')
  expect(find('.neo-agent-checks')).toBeNull()
  await showTester('third')
  await act(async () => late.resolve({ ...first, verificationTurnId: 'third' }))
  expect(find('.neo-agent-checks').textContent).toContain('本回合未執行檢查。')
  bridge.request.mockResolvedValueOnce({ ...first, verificationTurnId: 'third' })
  await showTester('third', 'running')
  expect(find('.neo-agent-checks')).toBeNull()
  bridge.request.mockResolvedValueOnce(activity('fourth', []))
  await showTester('fourth')
  expect(find('.neo-agent-checks').textContent).toContain('本回合未執行檢查。')
})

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

const todoRows = () => [...document.querySelectorAll('.neo-todo-progress li')].map(node => node.textContent)
const todoPage = () => find('.neo-todo-pages [role="status"]').textContent

it('keeps completed tasks in order as a short plan grows from five to six items and finishes', async () => {
  const items = Array.from({ length: 6 }, (_, i) => ({
    id: String(i), content: 'step-' + i, status: i < 2 ? 'completed' : i === 2 ? 'in_progress' : 'pending',
  }))
  const show = tasks => render(<SessionTodos compact view={view} snapshot={{ list: { sessionId, turn, items: tasks } }} />)
  const firstPage = items.slice(0, 5).map(item => item.content)
  await show(items.slice(0, 5))
  expect(todoRows()).toEqual(firstPage)
  expect(find('.neo-todo-pages')).toBeNull()
  await show(items)
  expect(todoRows()).toEqual(firstPage)
  expect(todoPage()).toBe('1 / 2')
  await click(find('.neo-todo-pages button:last-child'))
  await show(items.map(item => ({ ...item, status: 'completed' })))
  expect(todoPage()).toBe('2 / 2')
  expect(todoRows()).toEqual(['step-5'])
  expect(find('.neo-progress-running')).toBeNull()
  await click(find('.neo-todo-pages button'))
  expect(todoRows()).toEqual(firstPage)
})

it('keeps a legacy snapshot without turn metadata readable and collapsible', async () => {
  const list = { sessionId, revision: 2, items: [{ id: 'old', status: 'in_progress', content: 'historic item' }] }
  await render(<SessionTodos compact view={view} snapshot={{ list }} />)
  expect(todoRows()).toEqual(['historic item'])
  expect(find('.neo-progress-running')).toBeNull()
  expect(find('[aria-label="尚未完成"]')).toBeTruthy()
  const toggle = find('.neo-todo-progress [aria-expanded]')
  await click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  await click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(todoRows()).toEqual(['historic item'])
})

it('resets the same session ID on a new birth and rejects stale events and late initial reads', async () => {
  const replacement = 'b'.repeat(64)
  const initial = Promise.withResolvers()
  const plan = (label, revision) => ({
    sessionId, revision, turn, items: Array.from({ length: 6 }, (_, i) => ({
      id: String(i), content: label + i, status: 'pending',
    })),
  })
  let notify
  bridge.onEvent = fn => { notify = fn; return () => {} }
  bridge.request.mockResolvedValueOnce(plan('old-', 12)).mockReturnValueOnce(initial.promise)
  const show = birth => render(<SessionTodos compact view={{ ...view, birth }} bridge={bridge} />)
  const publish = (birth, snapshot) => act(async () => notify({ type: 'todos/changed', sessionId, birth, snapshot }))
  await show(birth)
  await click(find('.neo-todo-pages button:last-child'))
  expect(todoRows()).toEqual(['old-5'])
  await click(find('.neo-todo-progress [aria-expanded]'))
  expect(find('.neo-todo-progress [aria-expanded]').getAttribute('aria-expanded')).toBe('false')
  await show(replacement)
  expect(bridge.request.mock.calls).toEqual([['todos', { sessionId, birth }], ['todos', { sessionId, birth: replacement }]])
  expect(todoRows()).toEqual([])
  await publish(replacement, plan('new-', 2))
  expect(todoRows()[0]).toBe('new-0')
  await publish(birth, plan('wrong-birth-', 13))
  await publish(replacement, plan('stale-', 1))
  await act(async () => initial.resolve(plan('late-', 1)))
  expect(todoPage()).toBe('1 / 2')
  expect(find('.neo-todo-progress [aria-expanded]').getAttribute('aria-expanded')).toBe('true')
  expect(todoRows()).toEqual(['new-0', 'new-1', 'new-2', 'new-3', 'new-4'])
  await publish(undefined, plan('legacy-', 3))
  expect(todoRows()[0]).toBe('legacy-0')
})

it('resets the page and expands a fresh plan after an explicit clear in the same turn', async () => {
  const show = (items) => render(<SessionTodos compact view={view} snapshot={{ list: { sessionId, turn, items } }} />)
  const plan = (prefix) => Array.from({ length: 6 }, (_, i) => ({
    id: prefix + i, content: prefix + i, status: i === 0 ? 'in_progress' : 'pending',
  }))
  await show(plan('old-'))
  await click(find('.neo-todo-pages button:last-child'))
  await click(find('.neo-todo-progress [aria-expanded]'))
  await show([])
  expect(todoRows()).toEqual([])
  await show(plan('new-'))
  expect(todoPage()).toBe('1 / 2')
  expect(find('.neo-todo-progress [aria-expanded]').getAttribute('aria-expanded')).toBe('true')
  expect(todoRows()[0]).toBe('new-0')
})

it('pages long plans without reordering tasks and keeps manual choices until the next turn', async () => {
  const items = Array.from({ length: 13 }, (_, i) => ({ id: String(i), content: 'work-' + (i + 1),
    status: i === 6 ? 'in_progress' : i < 6 ? 'completed' : 'pending' }))
  const show = (tasks = items, current = turn) => render(
    <SessionTodos compact view={{ ...view, live: current }} snapshot={{ list: { sessionId, turn: current, items: tasks } }} />,
  )
  await show()
  expect(todoPage()).toBe('2 / 3')
  expect(todoRows()).toEqual(items.slice(5, 10).map(item => item.content))
  await click(find('.neo-todo-pages button:last-child'))
  expect(todoPage()).toBe('3 / 3')
  expect(find('.neo-todo-pages button:last-child').disabled).toBe(true)
  expect(todoRows()).toEqual(items.slice(10).map(item => item.content))
  const moved = items.map((row, i) => ({ ...row, status: i === 0 ? 'in_progress' : 'pending' }))
  await show(moved)
  expect(todoPage()).toBe('3 / 3')
  expect(todoRows()).toEqual(items.slice(10).map(item => item.content))
  await click(find('.neo-todo-pages button'))
  await click(find('.neo-todo-pages button'))
  expect(todoPage()).toBe('1 / 3')
  expect(todoRows()).toEqual(items.slice(0, 5).map(item => item.content))
  expect(find('.neo-todo-pages button').disabled).toBe(true)
  await show(items, { start: 23, inputId: 'next' })
  expect(todoPage()).toBe('2 / 3')
  await show(items.slice(0, 4))
  expect(find('.neo-todo-pages')).toBeNull()
})

it('keeps empty sections on both panels alongside the last saved plan', async () => {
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
  expect(titleRows('.neo-progress-stack').slice(1)).toEqual(empty.slice(1))
  expect(find('.neo-todo-progress').textContent).toContain('先前的待辦')
  expect(todoRows()).toEqual(['old plan'])
})

it('keeps long activity lists in separate scroll regions without paging completed results away', async () => {
  const many = Array.from({ length: 7 }, (_, i) => ({ ...members[0], id: 'agent-' + i }))
  const roster = { ...data, members: many, teams: [] }
  const jobs = many.map(({ id }) => ({ id: 'job-' + id, title: id, status: 'completed' }))
  const tasks = jobs.map(job => ({ ...job, id: 'task-' + job.id }))
  bridge.request.mockResolvedValue({ supported: true, enabled: true, tasks })
  const progress = { snapshot: { list: { sessionId, turn, items: [] } } }
  await render(<>
    <SessionProgress visible bridge={bridge} view={{ ...view, jobs }} progress={progress} agents={listedAgents(view, roster)} />
    <TeamPanel data={roster} bridge={bridge} view={view} close={() => {}} />
  </>)
  for (const selector of ['.neo-progress-agents .neo-agent-rows', '.neo-progress-jobs .neo-job-rows',
    '.neo-team-float .neo-agent-rows', '.neo-team-board-list']) {
    const region = find(selector)
    expect(region.classList.contains('neo-activity-scroll'), selector).toBe(true)
    expect(region.querySelectorAll('button'), selector).toHaveLength(7)
  }
  expect(find('.neo-todo-pages')).toBeNull()
})

it('counts active agents consistently and lists a delegated job only once', async () => {
  const current = { ...view, live: null, jobs: [
    { id: 'assigned', owned: true, title: 'Assigned job', status: 'running' },
    { id: 'retained', owned: false, title: 'No owner', status: 'running' },
    { id: 'other', owned: true, title: 'Background check', status: 'draining' },
  ] }
  const roster = { ...data, members: [{ ...members[0], status: 'running' }, members[1]],
    teams: [{ ...team, phase: 'active', running: true,
      tasks: [{ ...team.tasks[0], status: 'claimed', jobId: 'assigned' }] }] }
  const agents = listedAgents(current, roster)
  await render(<>
    <SessionProgress visible bridge={bridge} view={current} agents={agents} progress={{ snapshot: {} }} />
    <TeamPanel data={roster} bridge={bridge} view={current} agents={agents} close={() => {}} />
  </>)
  expect(find('.neo-progress-agents .neo-team-kicker span').textContent).toBe('進行中 2 / 3')
  expect(find('.neo-progress-jobs .neo-team-kicker span').textContent).toBe('進行中 1 / 2')
  expect(find('.neo-progress-jobs').textContent).not.toContain('Assigned job')
  expect(find('.neo-team-float .neo-team-kicker span').textContent).toBe('進行中 1 / 2')
  expect(find('.neo-team-run .neo-team-kicker').textContent).toContain('進行中 1 / 1')
  expect(bridge.request.mock.calls.map(([name]) => name)).toEqual(['team-board/read'])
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
  expect(document.body.textContent).toContain('結果未知')
  expect(bridge.request).toHaveBeenCalledTimes(1)
})

it('keeps recovered commands read-only and downgrades a missing live identity to unknown', async () => {
  const { commandActivity, shellTab } = await import('../src/command-activity.mjs')
  const { LocalCommandPage } = await import('../src/LocalCommands.jsx')
  const { applyNotice } = await import('../src/view.mjs')
  const id = '9'.repeat(32)
  const saved = { id, command: 'build', status: 'unconfirmed' }
  const commands = commandActivity({
    records: [{ commandReceipt: saved }],
    localCommands: [{ id, recovered: true, status: 'running', startedAt: Date.now() }],
  })
  expect(commands).toMatchObject([{ id, command: 'build', owned: false, status: 'running' }])
  const next = applyNotice({ ...view, sequence: 1, localCommands: commands }, {
    type: 'local-commands/changed', sessionId, birth, sequence: 2,
    commands: [{ id: '8'.repeat(32), status: 'running' }],
  })
  expect(next.localCommands.map(row => row.id)).toEqual(['8'.repeat(32), id])
  bridge.request.mockResolvedValue({ id, recovered: true, status: 'unconfirmed', running: null })
  await render(<LocalCommandPage tab={shellTab(birth, id)} view={view} bridge={bridge} commands={commands} />)
  expect(document.body.textContent).toContain('結果未知')
  expect(document.body.textContent).not.toContain('執行中')
  expect(bridge.request).toHaveBeenCalledTimes(1)
  expect(bridge.request.mock.calls[0][0]).toBe('local-command/details')
  const terminal = commandActivity({
    records: [{ commandReceipt: { ...saved, status: 'failed', exitCode: 7 } }],
    localCommands: [{ id, recovered: true, status: 'unconfirmed' }],
  })
  expect(terminal).toMatchObject([{ id, status: 'failed', exitCode: 7 }])
  expect(commandActivity({
    records: [{ commandReceipt: { ...saved, status: 'failed', exitCode: 7 } }],
    localCommands: [{ id, recovered: true, status: 'running' }],
  })).toMatchObject([{ id, status: 'failed', exitCode: 7 }])
})

it('polls one visible recovered roster per session and stops when results are final or unknown', async () => {
  const { LocalCommandRows } = await import('../src/LocalCommands.jsx')
  const commands = ['2', '3'].map(c => ({ id: c.repeat(32), recovered: true, status: 'running', startedAt: Date.now() }))
  const props = { commands, birth, show: vi.fn(), bridge, view: { ...view, selectionVersion: 4 } }
  bridge.request.mockResolvedValueOnce([
    { id: commands[0].id, recovered: true, status: 'failed', exitCode: 7 },
    { id: commands[1].id, recovered: true, status: 'unconfirmed' },
  ])
  vi.useFakeTimers()
  try {
    const advance = ms => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    await render(<LocalCommandRows {...props} visible={false} />)
    await advance(6000)
    expect(bridge.request).not.toHaveBeenCalled()
    await render(<><LocalCommandRows {...props} visible /><LocalCommandRows {...props} visible /></>)
    await advance(3000)
    expect(bridge.request).toHaveBeenCalledTimes(1)
    expect(bridge.request).toHaveBeenCalledWith('local-command/list', { sessionId, birth, selectionVersion: 4 })
    expect(document.querySelectorAll('[data-state=failed]')).toHaveLength(2)
    expect(document.querySelectorAll('[data-state=unconfirmed]')).toHaveLength(2)
    await advance(9000)
    expect(bridge.request).toHaveBeenCalledTimes(1)
    await render(<LocalCommandRows {...props} visible={false} />)
    await advance(6000)
    expect(bridge.request).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers() }
})

it.each(['turn/failed', 'turn/stopped', 'turn/interrupted'])(
  'refreshes an open team summary after %s even when the completed count is unchanged',
  async (type) => {
    const show = (records) => render(<TeamUsage bridge={bridge} members={members}
      view={{ ...view, records, live: null, completedCount: 1 }} />)
    const usage = { byAgent: [], knownTotalTokens: 30, attempts: 1, complete: true }
    bridge.request.mockResolvedValueOnce({ birth, usage })
    const previous = { revision: 3, fact: { type: 'turn/end' } }
    await show([previous])
    const sheet = find('.neo-team-usage')
    expect(sheet.textContent).toContain('已核對合計')
    bridge.request.mockResolvedValueOnce({ birth, usage: { ...usage, knownTotalTokens: 48, complete: false } })
    const records = [previous, { revision: 5, fact: { type: 'turn/start' } }, { revision: 6, fact: { type } }]
    await show(records)
    expect(sheet.textContent).toContain('已知小計')
    expect(sheet.textContent).toContain('48 tokens')
    await show(structuredClone(records))
    expect(bridge.request).toHaveBeenCalledTimes(2)
  },
)

it('refreshes team usage at lead turn boundaries without re-reading for streamed text or tools', async () => {
  const show = (records, live) => render(<TeamUsage bridge={bridge} members={members}
    view={{ ...view, records, live, headRevision: records.at(-1)?.revision }} />)
  bridge.request.mockResolvedValue({ birth, usage: { byAgent: [], attempts: 1, knownTotalTokens: 30 } })
  await show([], null)
  const start = { revision: 2, fact: { type: 'turn/start' } }
  await show([start], turn)
  expect(bridge.request).toHaveBeenCalledTimes(2)
  const tools = [start, { revision: 3, fact: { type: 'tool/request' } }, { revision: 4, fact: { type: 'tool/result' } }]
  await show(tools, { ...turn, step: 4, phase: 'requesting' })
  await show(tools, { ...turn, step: 4, text: 'streamed text' })
  expect(bridge.request).toHaveBeenCalledTimes(2)
  await show([...tools, { revision: 5, fact: { type: 'turn/end' } }], null)
  expect(bridge.request).toHaveBeenCalledTimes(3)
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
