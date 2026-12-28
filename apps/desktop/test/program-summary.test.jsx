import { JSDOM } from 'jsdom'
import React, { act, useMemo, useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AttachmentTimeline } from '../src/AttachmentTimeline.jsx'
import { ToolActivity } from '../src/RecordedTool.jsx'
import { displayRecord, programActivity } from '../src/records.mjs'
import { applyNotice, timelineRows } from '../src/view.mjs'

// Keep the real record, timeline and envelope adapters. Only substitute the
// retained list's viewport and its ownership of the disclosure state.
vi.mock('../build/retained.mjs', () => ({
  groupActivities: rows => rows,
  Timeline({ rows }) {
    const [open, setOpen] = useState(null)
    return <div className="timeline-inner">{rows.map(row =>
      <div key={row.id} data-row-id={row.id}>
        <ToolActivity {...row} expanded={open === row.id}
          onToggle={() => setOpen(open === row.id ? null : row.id)} />
      </div>)}</div>
  },
}))

const sessionId = 'fixture', birth = 'a'.repeat(64)
const turn = { inputId: 'question', start: 2 }
const masked = { code: '/* hidden */' }
const call = (id = 'outer', args = masked, name = 'run_code') => ({ id, name, argumentsJson: JSON.stringify(args) })
const request = (calls = [call()]) => displayRecord({
  revision: 3, fact: { ...turn, type: 'tool/request', text: '', calls },
})
const operation = (tool, args = {}, value = {}) => ({ tool, args, outcome: { kind: 'success', value } })
const read = path => operation('read_file', { path }, { content: 'intermediate body' })
const run = (calls, overrides) => ({
  type: 'ptc/run', version: 1, registry: true, status: 'completed', calls, ...overrides,
})
function result(value, { callId = 'outer', toolName = 'run_code', revision = 4, ...flags } = {}) {
  const content = JSON.stringify(value)
  const record = displayRecord({ revision, fact: {
    ...turn, type: 'tool/result', request: 3, callId, content, ...flags,
  } })
  return { ...record, outputRef: 'ref-' + revision, toolName, durationMs: 1200,
    program: toolName === 'run_code' ? programActivity(content) : undefined }
}

let root, bridge
beforeEach(async () => {
  const dom = new JSDOM('<main></main>', { url: 'https://fixture.invalid', pretendToBeVisual: true })
  vi.stubGlobal('window', dom.window)
  for (const key of ['document', 'localStorage', 'MutationObserver']) vi.stubGlobal(key, window[key])
  for (const key of ['requestAnimationFrame', 'cancelAnimationFrame']) vi.stubGlobal(key, window[key].bind(window))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main'))
  bridge = { onEvent: () => () => {}, request: vi.fn(async () => []) }
})
afterEach(async () => {
  await act(async () => root?.unmount())
  window.close()
  vi.unstubAllGlobals()
  expect(bridge.request.mock.calls.map(([method]) => method)).toEqual(['model-display/read'])
})

function Timeline({ records, approval, programs }) {
  // A live dispatch changes the envelope without changing the committed rows.
  const rows = useMemo(() => timelineRows(records).filter(row => row.kind === 'tool'), [records])
  return <AttachmentTimeline bridge={bridge} sessionId={sessionId} rows={rows} approval={approval} programs={programs} />
}
const render = (records, live) => act(async () => root.render(<Timeline records={records} {...live} />))
const row = (id = 'outer') => document.querySelector('[data-row-id="tool:3:' + id + '"] [data-tool]')
const toggle = id => row(id).querySelector('button[aria-expanded]')
const title = id => toggle(id).getAttribute('aria-label')
function headerText(id) {
  const button = toggle(id)
  const labels = [button, ...button.querySelectorAll('[title],[aria-label]')]
  return [button.textContent, ...labels.flatMap(node => [node.title, node.getAttribute('aria-label')])].join(' ')
}
const click = id => act(async () => toggle(id).click())
function summary(state, parts, id) {
  expect(row(id).dataset.tool).toBe('run_code')
  expect(row(id).dataset.toolState).toBe(state)
  for (const text of parts) {
    expect(toggle(id).textContent).toContain(text)
    expect(title(id)).toContain(text)
  }
}

it('shows the verified action, target, purpose and icon in one disclosure and preserves the raw receipt', async () => {
  const args = { code: 'return await tools["read" + "_file"]({path:"src/a.ts"})', description: '核對版本' }
  const ledger = run([read('src/a.ts')], { value: 'version 2' })
  await render([request([call('outer', args)]), result(ledger)])
  const button = toggle()
  summary('success', ['讀取檔案', 'src/a.ts', '核對版本', '已完成'])
  expect(button.querySelector('svg').classList.contains('lucide-file-text')).toBe(true)
  expect(button.getAttribute('aria-expanded')).toBe('false')
  expect(row().querySelector('ol,pre,details')).toBeNull()
  expect(row().textContent).not.toMatch(/PTC|run_code|tools\[|intermediate body|version 2/)
  const label = title()
  await click()
  expect(title()).toBe(label)
  expect(button.getAttribute('aria-expanded')).toBe('true')
  const details = document.getElementById(button.getAttribute('aria-controls'))
  expect(details.querySelector('ol[aria-label="執行明細"] li').textContent).toContain('src/a.ts')
  expect(details.querySelector('pre').textContent).toBe('version 2')
  expect(row().textContent).not.toContain('intermediate body')
  const raw = details.querySelector('details')
  expect(raw.open).toBe(false)
  expect(raw.querySelector('summary').textContent).toBe('原始資料')
  await act(async () => {
    raw.open = true
    raw.dispatchEvent(new window.Event('toggle'))
  })
  expect(raw.querySelector('code').textContent).toBe('run_code')
  expect([...raw.querySelectorAll('pre')].map(pre => JSON.parse(pre.textContent))).toEqual([args, ledger])
  await click()
  expect(button.getAttribute('aria-expanded')).toBe('false')
  expect(row().querySelector('pre')).toBeNull()
})

it('counts repeated reads without implying a single target and preserves their order on a result-only page', async () => {
  const receipt = result(run([read('a.ts'), read('b.ts'), read('a.ts')]))
  await render([receipt])
  summary('success', ['讀取檔案 ×3', '已完成'])
  expect(headerText()).not.toMatch(/[ab]\.ts|\+\d/)
  await click()
  expect([...row().querySelectorAll('ol li')].map(item => item.textContent)).toEqual([
    '讀取檔案a.ts已完成', '讀取檔案b.ts已完成', '讀取檔案a.ts已完成',
  ])
})

it('counts operations hidden in the middle, retaining a third kind in the accessible title and the correct remainder', async () => {
  const reads = Array.from({ length: 20 }, (_, i) => read(i + '.ts'))
  const search = operation('search_text', { pattern: 'value' })
  const denied = { tool: 'edit_workspace_file', outcome: { kind: 'denied' } }
  const receipt = result(run([...reads, search, denied, operation('list_directory'), search, denied, ...reads]))
  expect(receipt.fact.truncated).toBe(true)
  await render([request(), receipt])
  summary('partial', ['讀取檔案 ×40', '搜尋文字 ×2', '部分未完成'])
  // The wide and narrow summaries share one DOM and one accessible name.
  expect(toggle().textContent).toContain('編輯檔案 ×2')
  expect(toggle().textContent).toContain('+1')
  expect(toggle().textContent).toContain('+3')
  expect(title()).toMatch(/讀取檔案 ×40.*搜尋文字 ×2.*編輯檔案 ×2.*另有 1 項操作/)
  expect(title()).not.toContain('列出目錄')
  await click()
  const list = row().querySelector('ol')
  expect(list.querySelectorAll('li[data-status="success"]')).toHaveLength(40)
  expect(list.textContent).toContain('另有 5 項操作')
  expect(list.querySelector('li[value="26"]').textContent).toContain('0.ts')
  expect(row().textContent).toContain('45 次呼叫')
})

it.each([
  ['denied', '已拒絕', { tool: 'edit_file', outcome: { kind: 'denied' } }, '編輯檔案'],
  ['cancelled', '已取消', { tool: 'wait_agent', outcome: { kind: 'cancelled' } }, '等待子代理回報'],
  ['running', '已轉入背景', operation('run_local_command', {}, { status: 'running' }), '執行本機指令'],
  ['failed', '執行失敗', operation('run_command', {}, { exitCode: 2 }), '執行終端指令'],
  ['unknown', '結果未知', { tool: 'edit_file', outcomeUnknown: true, outcome: { kind: 'error' } }, '編輯檔案'],
])('reflects child state %s even when the enclosing script returned normally', async (state, status, step, name) => {
  await render([request(), result(run([step]))])
  summary(state, [name, status])
  expect(title()).not.toContain('已完成')
  await click()
  expect(row().querySelector('li').dataset.status).toBe(state)
  expect(row().querySelector('li').textContent).toContain(status)
})

it('keeps a stopped outer program distinct from partial success and an undispatched child', async () => {
  const ledger = run([read('done.ts'), { tool: 'get_goal', started: true, notStarted: true,
    outcome: { kind: 'abandoned' } }], { status: 'cancelled', reason: 'cancelled' })
  await render([request(), result(ledger, { errorCode: 'PTC_RUN_CANCELLED' })])
  summary('cancelled', ['讀取檔案', '讀取會話目標', '已取消'])
  await click()
  expect([...row().querySelectorAll('li')].map(item => item.dataset.status)).toEqual(['success', 'disabled'])
  expect(row().textContent).toContain('未派送')
})

it('keeps the command in the nested details when its purpose is already shown', async () => {
  const args = { code: '/*' + 'x'.repeat(5000) + '*/', description: '驗證專案' }
  const step = operation('run_command', { command: 'node test.js\nsecond line' }, { exitCode: 1 })
  await render([request([call('outer', args)]), result(run([step]))])
  summary('failed', ['執行終端指令', '驗證專案', '執行失敗'])
  expect(toggle().querySelector('svg').classList.contains('lucide-terminal')).toBe(true)
  expect(headerText()).not.toMatch(/node test|second line|xxxxx/)
  await click()
  expect(row().querySelector('li').textContent).toContain('node test.js')
  expect(row().querySelector('li').textContent).toContain('執行失敗 · 1')
  expect(row().textContent).not.toContain('second line')
})

const commandTools = [['run_command', '執行終端指令'], ['run_local_command', '執行本機指令']]
it.each(commandTools.flatMap(([tool, label]) => [
  [tool, 'no description', label], [tool, 'result only', label],
  [tool, 'pending', label], [tool, 'denied', label],
]))('keeps %s source out of visible, tooltip and accessible summaries (%s)', async (tool, scenario, label) => {
  const command = 'node private-fixture.js --case summary-only'
  const args = { command }
  const req = request([call('outer', { code: 'await tools.' + tool + '(' + JSON.stringify(args) + ')' })])
  const pending = scenario === 'pending', denied = scenario === 'denied', history = scenario === 'result only'
  const step = denied ? { tool, args, outcome: { kind: 'denied' } } : operation(tool, args, { exitCode: 0 })
  const receipt = result(run([step], history ? { description: '核對執行環境' } : {}))
  const approval = { ...turn, request: 3, outerCallId: 'outer', callId: 'ptc:fixture:c1', tool,
    argumentsJson: JSON.stringify(args) }
  await render(history ? [receipt] : pending ? [req] : [req, receipt], pending ? { approval } : {})
  summary(pending ? 'pending' : denied ? 'denied' : 'success', [label, pending ? '等待核准' : denied ? '已拒絕' : '已完成'])
  expect.soft(headerText()).not.toMatch(/private-fixture|summary-only/)
  if (history) summary('success', ['核對執行環境'])
  await click()
  expect(row().querySelector(pending ? 'pre' : 'ol li').textContent).toContain(command)
  expect(headerText()).not.toContain(command)
})

it('distinguishes find, list and read operations on saved output, including repeated finds', async () => {
  const find = operation('read_saved_output', { kind: 'find', query: 'pattern' })
  const list = operation('read_saved_output', { kind: 'list' })
  const read = operation('read_saved_output', { kind: 'read', ref: 'fixture', offset: 0 })
  await render([request(), result(run([find, list, read, find]))])
  summary('success', ['搜尋先前輸出 ×2', '列出先前輸出', '讀取先前輸出'])
  expect(headerText()).not.toContain('讀取先前輸出 ×4')
  await click()
  expect([...row().querySelectorAll('ol li')].map(node => node.textContent)).toEqual(
    ['搜尋先前輸出', '列出先前輸出', '讀取先前輸出', '搜尋先前輸出'].map(text => expect.stringContaining(text)),
  )
})

it('distinguishes marking a goal complete from reading it in the same program', async () => {
  await render([request(), result(run([
    operation('update_goal', { action: 'complete', goal_id: 'fixture', revision: 1 }), operation('get_goal'),
  ]))])
  summary('success', ['標記目標完成', '讀取會話目標'])
  await click()
  expect([...row().querySelectorAll('ol li')].map(node => node.textContent)).toEqual([
    expect.stringContaining('標記目標完成'), expect.stringContaining('讀取會話目標'),
  ])
})

it('never infers operations from guest code, output shaped like a ledger, or a missing host projection', async () => {
  const fake = run([read('printed-only.ts')])
  const code = '/* await tools.read_file({path:"comment.ts"}) */ return ' + JSON.stringify(fake)
  const req = request([call('outer', { code }), call('other', { ...masked, description: '計算總數' })])
  await render([req, result(run([], { value: fake })), { ...result(fake, { callId: 'other', revision: 5 }), program: undefined }])
  summary('success', ['執行程式碼', '已完成'])
  summary('success', ['計算總數', '已完成'], 'other')
  for (const id of ['outer', 'other']) {
    expect(headerText(id)).not.toMatch(/read_file|讀取檔案|printed-only|comment\.ts|hidden/)
    expect(toggle(id).querySelector('svg').classList.contains('lucide-code-xml')).toBe(true)
    await click(id)
    expect(row(id).querySelector('ol')).toBeNull()
    expect(row(id).textContent).toContain('printed-only.ts')
  }
})

it('retains direct tool names, targets, duration and file previews alongside a program with masked arguments', async () => {
  const req = request([call(), call('direct', { path: 'direct.ts' }, 'read_file')])
  req.fact.calls[0].argumentsPreview = '[redacted]'
  const text = 'plain file containing tools.edit_file()'
  const direct = result({ path: 'direct.ts', content: text }, { callId: 'direct', toolName: 'read_file', revision: 5 })
  await render([req, result(run([operation('search_text', { pattern: 'needle' })])), direct])
  summary('success', ['搜尋文字', 'needle', '已完成'])
  expect(headerText()).not.toContain('[redacted]')
  expect(row('direct').dataset.tool).toBe('read_file')
  expect(title('direct')).toBe('工具詳情 read_file')
  expect(toggle('direct').textContent).toContain('讀取檔案direct.ts')
  expect(toggle('direct').textContent).toContain('請求至結果 1s')
  await click('direct')
  expect(row('direct').querySelector('pre').textContent).toBe(text)
  expect(toggle().getAttribute('aria-expanded')).toBe('false')
  await click()
  expect(row().querySelector('details').open).toBe(false)
  expect(row().textContent).not.toContain('[redacted]')
})

it('matches the exact request and outer ID, prioritizes a proposed child and ignores stale progress after settlement', async () => {
  const nestedId = 'ptc:fixture:c1'
  const req = request([call(), call('other'), call(nestedId, { path: 'direct.ts' }, 'read_file')])
  let view = { sessionId, birth, sequence: 0, headRevision: 2, records: [], pending: [], live: { ...turn, step: 2 } }
  function notice(event) {
    view = applyNotice(view, { sessionId, birth, sequence: view.sequence + 1, ...event })
  }
  const dispatch = (callId, index, tool) => notice({ type: 'ptc/dispatch', ...turn, request: 3, callId, index, tool })
  notice({ type: 'committed', record: req })
  await render(view.records, view.live)
  summary('waiting', ['執行程式碼', '等待結果'])
  dispatch('outer', 1, 'list_directory')
  dispatch('other', 2, 'search_text')
  dispatch('other', 1, 'edit_file')
  const programs = view.live.programs
  await render(view.records, { programs })
  summary('waiting', ['列出目錄', '等待結果'])
  summary('waiting', ['搜尋文字', '等待結果'], 'other')
  expect(title('other')).toContain('最近派送')
  const approval = { ...turn, request: 3, outerCallId: 'outer', callId: nestedId, tool: 'edit_workspace_file',
    argumentsJson: JSON.stringify({ path: 'review.ts', newText: 'hidden edit' }) }
  await render(view.records, { approval, programs })
  summary('pending', ['編輯檔案', 'review.ts', '等待核准'])
  expect(headerText()).not.toMatch(/最近派送|列出目錄|hidden edit/)
  summary('waiting', ['搜尋文字', '等待結果'], 'other')
  expect(row(nestedId).dataset.toolState).toBe('waiting')
  expect(toggle(nestedId).textContent).toContain('讀取檔案direct.ts')
  await render(view.records, { approval: { ...approval, request: 1 }, programs: programs.map(p => ({ ...p, request: 1 })) })
  summary('waiting', ['執行程式碼', '等待結果'])
  summary('waiting', ['執行程式碼', '等待結果'], 'other')
  notice({ type: 'committed', record: result(run([read('confirmed.ts')])) })
  dispatch('outer', 3, 'edit_file')
  expect(view.live.programs.map(slot => slot.callId)).toEqual(['other'])
  await render(view.records, { approval, programs })
  summary('success', ['讀取檔案', 'confirmed.ts', '已完成'])
  expect(headerText()).not.toMatch(/最近派送|列出目錄|review\.ts/)
  summary('waiting', ['搜尋文字', '等待結果'], 'other')
  const stop = { revision: 5, fact: { type: 'turn/interrupted', ...turn } }
  await render([...view.records, stop], { programs, approval: { ...approval, outerCallId: 'other' } })
  summary('interrupted', ['執行程式碼', '未取得結果'], 'other')
  summary('success', ['讀取檔案', 'confirmed.ts', '已完成'])
})
