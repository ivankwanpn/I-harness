import { JSDOM } from 'jsdom'
import React, { act, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LiveChanges, TurnChangeCard, TurnReviewPanel, TurnReviews } from '../src/TurnChanges.jsx'
import { displayRecord } from '../src/records.mjs'
import { sidebarKey, sidebarTabs } from '../src/sidebar-tabs.mjs'
import { changeRevision, turnAnchor, turnTab } from '../src/turn-locator.mjs'
import { applyNotice, initialView, timelineRows } from '../src/view.mjs'

vi.mock('../build/retained.mjs', () => ({
  LightweightDiffPreview: ({ text }) => <pre>{text}</pre>,
  SettingsDialog: ({ title, children }) => (
    <div role="dialog" aria-label={title}>
      {children}
    </div>
  ),
}))

const sessionId = 'session-a'
const birth = 'a'.repeat(64)
const turn = { start: 2, inputId: 'input-1' }
const anchor = { birth, ...turn }
const query = { sessionId, ...anchor }
const scope = (id) => sidebarKey({ workspace: 'sample', directoryId: 'project' }, id)
const start = [
  { type: 'input/admitted', inputId: turn.inputId, text: '更新範例' },
  { type: 'turn/start', inputId: turn.inputId },
]
const request = {
  type: 'tool/request',
  ...turn,
  calls: [{ id: 'patch', name: 'apply_patch', argumentsJson: '{}' }],
}
const result = { type: 'tool/result', ...turn, request: 3, callId: 'patch', content: '{}' }
const end = { type: 'turn/end', ...turn, answer: '已更新' }

// The locator sees original entries. The renderer receives only display records and the write hint.
function replay(...facts) {
  const entries = new Map()
  let view = initialView({ sessionId, events: [], headRevision: 0, sequence: 0, pending: [], fileSourceKind: 'proposal', writable: true })
  for (const fact of facts) {
    const revision = entries.size + 1
    const record = { revision, fact }
    entries.set(revision, { record })
    view = applyNotice(view, {
      type: 'committed',
      sessionId,
      sequence: revision,
      ...(revision === 1 && { birth }),
      record: { ...displayRecord(record), changeRevision: changeRevision(record, (n) => entries.get(n)) },
    })
  }
  return view
}

const live = replay(...start, request, result)
const finished = replay(...start, request, result, end)
const edits = { ...turn, changeRevision: 4 }
const chosen = 'src/新版/index.ts'
const summary = {
  source: 'proposal',
  parent: '1'.repeat(40),
  revision: '2'.repeat(40),
  version: '3'.repeat(64),
  skippedNames: 0,
  canRewind: true,
  statistics: { files: 5, insertions: 12, deletions: 4, binary: 1 },
  files: [
    { path: 'api/index.ts', status: 'M', insertions: 3, deletions: 2 },
    { path: 'assets/icon.bin', status: 'A', insertions: null, deletions: null },
    { path: 'docs/old.md', status: 'D', insertions: 0, deletions: 2 },
    { path: chosen, status: 'A', insertions: 5, deletions: 0 },
    { path: 'test/sample.ts', status: 'M', insertions: 4, deletions: 0 },
  ],
}
const detail = (path, diff) => ({
  source: 'proposal',
  revision: summary.revision,
  version: summary.version,
  path,
  diff,
})

let root, bridge, tabs
beforeEach(() => {
  const { window } = new JSDOM('<main></main>', { url: 'https://turn.test/' })
  window.HTMLElement.prototype.scrollIntoView = () => {}
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(document.querySelector('main'))
  tabs = sidebarTabs(window.localStorage, scope(sessionId))
  bridge = {
    request: vi.fn(async (method, { path }) => {
      if (!['turn/changes', 'turn/changes-live'].includes(method)) throw Error(method)
      if (path) return detail(path, '+ ' + path)
      return { ...summary, canRewind: method === 'turn/changes' }
    }),
  }
})

afterEach(async () => {
  await act(async () => root.unmount())
  window.close()
  vi.unstubAllGlobals()
})

function Sidebar({ tabs }) {
  const { current, visible } = useSyncExternalStore(tabs.subscribe, tabs.snapshot)
  return visible ? <TurnReviewPanel tab={current} /> : null
}

function render(view, content) {
  return act(async () => {
    root.render(
      <TurnReviews bridge={bridge} view={view} tabs={tabs}>
        {content}
        <Sidebar tabs={tabs} />
      </TurnReviews>,
    )
  })
}

const card = () => document.querySelector('[aria-label="本回合編輯"]')
const panel = () => document.querySelector('[aria-label="本回合變更"]')
const button = (label, within = document) =>
  [...within.querySelectorAll('button')].find(
    (b) => b.title === label || b.textContent.trim() === label || b.getAttribute('aria-label') === label,
  )
function click(target) {
  expect(target).toBeDefined()
  return act(async () => target.click())
}

it('keeps the live write through model activity and opens the same turn after completion', async () => {
  const active = applyNotice(live, {
    type: 'model/activity',
    sessionId,
    sequence: 5,
    ...turn,
    step: 4,
    phase: 'answering',
  })
  expect(active.live).toMatchObject(edits)
  expect(timelineRows(active.records).some((row) => row.changes)).toBe(false)
  await render(active, <LiveChanges turn={active.live} />)
  const chip = document.querySelector('button')
  expect(chip.textContent).toMatch(/已變更 5 個檔案\s*\+12\s*−4\s*1 個二進位檔/)
  expect(bridge.request.mock.calls).toEqual([['turn/changes-live', query]])
  await click(chip)
  expect(turnAnchor(tabs.snapshot().current)).toEqual(anchor)
  expect(panel().textContent).toContain('進行中')
  expect(bridge.request).toHaveBeenLastCalledWith('turn/changes-live', {
    ...query,
    version: summary.version,
    path: 'api/index.ts',
  })

  const completed = applyNotice(active, {
    type: 'committed',
    sessionId,
    sequence: 6,
    record: finished.records.at(-1),
  })
  expect(completed.live).toBeNull()
  const rows = timelineRows(completed.records).filter((row) => row.changes)
  expect(rows).toMatchObject([{ role: 'assistant', text: end.answer, changes: edits }])
  await render(completed, <TurnChangeCard turn={rows[0].changes} />)
  expect(document.body.textContent).not.toContain('已變更')
  expect(card().textContent).toMatch(/已編輯 5 個檔案\s*\+12\s*−4\s*1 個二進位檔/)
  expect(panel().textContent).toContain('本回合 · 5 個檔案')
  expect(bridge.request).toHaveBeenCalledWith('turn/changes', query)
  expect(bridge.request).toHaveBeenLastCalledWith('turn/changes', {
    ...query,
    version: summary.version,
    path: 'api/index.ts',
  })
})

it('shows only three files until expanded and opens the exact path even with duplicate basenames', async () => {
  await render(finished, <TurnChangeCard turn={edits} />)
  const names = () => [...card().querySelectorAll('button[title*=" · "]')].map((b) => b.title)
  const first = ['修改 · api/index.ts', '新增 · assets/icon.bin', '刪除 · docs/old.md']
  expect(names()).toEqual(first)
  expect(button(first[1]).textContent).toContain('二進位')
  expect(button('復原')).toBeDefined()
  const more = button('顯示另外 2 個檔案')
  expect(more.getAttribute('aria-expanded')).toBe('false')
  await click(more)
  expect(button('收合清單').getAttribute('aria-expanded')).toBe('true')
  expect(names()).toEqual([...first, '新增 · ' + chosen, '修改 · test/sample.ts'])
  expect(bridge.request.mock.calls).toEqual([['turn/changes', query]])

  await click(button('新增 · ' + chosen, card()))
  expect(tabs.snapshot()).toEqual({ tabs: [turnTab(anchor)], current: turnTab(anchor), visible: true })
  expect(panel().querySelector('[aria-pressed="true"]').title).toBe('新增 · ' + chosen)
  expect(bridge.request.mock.calls.filter(([, p]) => p.path)).toEqual([
    ['turn/changes', { ...query, version: summary.version, path: chosen }],
  ])
  expect(panel().querySelector('pre').textContent).toBe('+ ' + chosen)
  await click(button('收合清單'))
  expect(names()).toEqual(first)
  expect(panel().querySelector('pre').textContent).toBe('+ ' + chosen)
})

it('keeps the newly selected diff when the previous file finishes last', async () => {
  const old = Promise.withResolvers()
  bridge.request.mockResolvedValueOnce(summary).mockReturnValueOnce(old.promise)
  tabs.show(turnTab(anchor))
  await render(finished)
  expect(bridge.request).toHaveBeenLastCalledWith('turn/changes', {
    ...query,
    version: summary.version,
    path: 'api/index.ts',
  })
  await click(button('新增 · ' + chosen, panel()))
  expect(panel().querySelector('pre').textContent).toBe('+ ' + chosen)
  await act(async () => old.resolve(detail('api/index.ts', '+ late response')))
  expect(panel().querySelector('[aria-pressed="true"]').title).toBe('新增 · ' + chosen)
  expect(panel().querySelector('pre').textContent).toBe('+ ' + chosen)
})

it.each([
  ['version', { version: '4'.repeat(64) }],
  ['path', { path: chosen }],
])('rejects a detail with the wrong %s even on the current request', async (_, mismatch) => {
  bridge.request.mockResolvedValueOnce(summary).mockResolvedValueOnce({
    ...detail('api/index.ts', '+ stale'),
    ...mismatch,
  })
  tabs.show(turnTab(anchor))
  await render(finished)
  expect(bridge.request).toHaveBeenCalledTimes(2)
  expect(panel().querySelector('pre')).toBeNull()
  expect(panel().querySelector('[role="status"]')).toBeNull()
  expect(panel().querySelector('[role="alert"]').textContent).toBe('請重新整理此回合的檢閱清單。')
  await click(button('重新整理本回合變更'))
  expect(panel().querySelector('pre').textContent).toBe('+ api/index.ts')
  expect(panel().querySelector('[role="alert"]')).toBeNull()
})

it('clears the previous preview when refreshing the same file and version, even on a failed read', async () => {
  tabs.show(turnTab(anchor))
  await render(finished)
  await click(button('新增 · ' + chosen, panel()))
  expect(panel().querySelector('pre').textContent).toBe('+ ' + chosen)
  const pending = Promise.withResolvers()
  bridge.request.mockResolvedValueOnce(summary).mockReturnValueOnce(pending.promise)
  const refresh = button('重新整理本回合變更')
  refresh.focus()
  await click(refresh)
  expect(panel().querySelector('pre')).toBeNull()
  expect(panel().querySelector('[role="status"]').textContent).toBe('讀取差異中…')
  await act(async () => pending.reject(Error('REVIEW_CHANGED')))
  expect(panel().querySelector('[role="alert"]').textContent).toBe('REVIEW_CHANGED')
  expect(document.activeElement).toBe(refresh)
  await click(refresh)
  expect(panel().querySelector('[role="alert"]')).toBeNull()
  expect(panel().querySelector('pre').textContent).toBe('+ ' + chosen)
  const diff = panel().querySelector('.neo-reviewed-diff')
  expect(diff.tabIndex).toBe(0)
  expect(diff.getAttribute('aria-label')).toContain(chosen)
})

it('keeps refresh available when all sources are unavailable and flags a partial file list', async () => {
  tabs.show(turnTab(anchor))
  bridge.request
    .mockResolvedValueOnce({ ...summary, unavailableSources: 2, statistics: { files: 0 }, files: [] })
    .mockResolvedValueOnce({ ...summary, unavailableSources: 1, canRewind: false })
  await render(finished)
  expect(panel().querySelector('[role="status"]').textContent).toBe('此回合的變更來源已無法存取。')
  expect(bridge.request).toHaveBeenCalledTimes(1)
  await click(button('重新整理本回合變更'))
  expect(panel().textContent).toContain('部分來源已無法核對，僅顯示可檢閱的變更')
  expect(panel().querySelector('pre').textContent).toBe('+ api/index.ts')
})

it('checks the same turn again after reselection before displaying its saved long path and diff', async () => {
  const path = 'src/' + '深層目錄/'.repeat(30) + 'index.ts'
  const listing = {
    ...summary,
    files: summary.files.map((file) => (file.path === chosen ? { ...file, path } : file)),
  }
  const pending = Promise.withResolvers()
  bridge.request
    .mockResolvedValueOnce(listing)
    .mockResolvedValueOnce(detail(path, '+ old selection'))
    .mockReturnValueOnce(pending.promise)
  tabs.show(turnTab(anchor))
  tabs.rememberTurn(turnTab(anchor), path)
  await render({ ...finished, selectionVersion: 1 })
  expect(panel().querySelector('pre').textContent).toBe('+ old selection')
  await render({ ...finished, selectionVersion: 2 })
  expect(panel().querySelector('pre')).toBeNull()
  expect(panel().querySelector('[role="status"]').textContent).toBe('載入中…')
  await act(async () => pending.resolve({ ...listing }))
  const label = panel().querySelector('.neo-turn-path')
  expect(label.textContent).toBe(path)
  expect(label.tabIndex).toBe(0)
  expect(panel().querySelector('.neo-reviewed-diff').getAttribute('aria-label')).toContain(path)
  expect(panel().querySelector('pre').textContent).toBe('+ ' + path)
})

it('scopes persisted tabs by session and refuses a previous birth before requesting any data', async () => {
  const tab = turnTab(anchor)
  for (const invalid of [tab + ' ', turnTab({ ...anchor, start: 0 }), turnTab({ ...anchor, birth: 'bad' })]) {
    expect(turnAnchor(invalid)).toBeUndefined()
    tabs.show(invalid)
  }
  expect(tabs.snapshot().tabs).toEqual([])
  tabs.show(tab)
  expect(sidebarTabs(window.localStorage, scope(sessionId)).snapshot().tabs).toEqual([tab])
  expect(sidebarTabs(window.localStorage, scope('session-b')).snapshot().tabs).toEqual([])

  await render({ ...finished, sessionId: 'session-b', birth: 'b'.repeat(64) })
  expect(document.querySelector('[role="status"]').textContent).toBe('原回合不屬於目前會話。')
  expect(panel()).toBeNull()
  expect(bridge.request).not.toHaveBeenCalled()
})

it('keeps three files when an older session with the same input and start responds late', async () => {
  const old = Promise.withResolvers()
  bridge.request.mockReturnValueOnce(old.promise).mockResolvedValueOnce({
    ...summary,
    version: '6'.repeat(64),
    revision: '7'.repeat(40),
    canRewind: false,
    files: summary.files.slice(0, 3),
    statistics: { files: 3, insertions: 3, deletions: 4, binary: 1 },
  })
  const other = { ...finished, sessionId: 'session-b', birth: 'b'.repeat(64) }
  await render(finished, <TurnChangeCard turn={edits} />)
  await render(other, <TurnChangeCard turn={edits} />)
  expect(bridge.request.mock.calls).toEqual([
    ['turn/changes', query],
    ['turn/changes', { ...turn, sessionId: other.sessionId, birth: other.birth }],
  ])
  expect(card().textContent).toContain('已編輯 3 個檔案')
  await act(async () => old.resolve(summary))
  expect(card().textContent).toMatch(/已編輯 3 個檔案\s*\+3\s*−4/)
  expect(card().textContent).not.toContain(chosen)
  expect(card().querySelector('[aria-expanded]')).toBeNull()
  expect(button('復原')).toBeUndefined()
})

it.each([
  [
    'a newer edit',
    {
      records: [
        ...finished.records,
        { revision: 10, fact: { ...end, start: 7, inputId: 'input-2' }, changeRevision: 9 },
      ],
    },
  ],
  ['a live turn', { live: { start: 7, inputId: 'input-2' } }],
  ['queued input', { pending: [{ status: 'queued', inputId: 'input-2' }] }],
  ['an unconfirmed turn', { unconfirmed: { inputId: 'input-2' } }],
  ['a read-only view', { writable: false }],
])('hides rewind despite a previously eligible summary after switching to %s', async (_, state) => {
  await render(finished, <TurnChangeCard turn={edits} />)
  expect(button('復原')).toBeDefined()
  await render({ ...finished, ...state }, <TurnChangeCard turn={edits} />)
  expect(button('查看變更', card())).toBeDefined()
  expect(button('復原')).toBeUndefined()
})

it('respects a host refusal and allows retry after a failed summary read', async () => {
  bridge.request
    .mockRejectedValueOnce(Error('無法核對'))
    .mockResolvedValueOnce({ ...summary, canRewind: false })
  await render(finished, <TurnChangeCard turn={edits} />)
  expect(card()).toBeNull()
  const retry = button('無法核對回合變更，重試')
  const issue = document.querySelector('[role="alert"]')
  expect(issue.textContent).toBe('無法核對')
  expect(retry.getAttribute('aria-describedby')).toBe(issue.id)
  await click(retry)
  expect(bridge.request.mock.calls).toEqual([
    ['turn/changes', query],
    ['turn/changes', query],
  ])
  expect(button('查看變更', card())).toBeDefined()
  expect(button('復原')).toBeUndefined()
})

it('previews the exact parent and prevents confirmation once the session is busy', async () => {
  await render(finished, <TurnChangeCard turn={edits} />)
  const range = { revision: summary.revision, target: summary.parent }
  const digest = '5'.repeat(64)
  const path = summary.files[0].path
  bridge.request
    .mockResolvedValueOnce({ ...range, digest, files: summary.files })
    .mockResolvedValueOnce({ path, diff: '- preview' })
  await click(button('復原'))
  expect(bridge.request.mock.calls.slice(1)).toEqual([
    ['rewind/preview', { sessionId, query: range }],
    ['rewind/detail', { sessionId, query: { ...range, digest, path } }],
  ])
  expect(button('確認復原提案').disabled).toBe(false)
  await render({ ...finished, pending: [{ inputId: 'input-2', status: 'queued' }] })
  expect(button('確認復原提案').disabled).toBe(true)
  await render({ ...finished, sessionId: 'session-b', birth: 'b'.repeat(64) })
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})

it('shows neither chip nor card for a confirmed empty diff despite a successful write', async () => {
  bridge.request.mockResolvedValue(null)
  await render(live, <LiveChanges turn={live.live} />)
  expect(document.querySelector('main').childElementCount).toBe(0)
  await render(finished, <TurnChangeCard turn={edits} />)
  expect(document.querySelector('main').childElementCount).toBe(0)
  expect(bridge.request.mock.calls).toEqual([
    ['turn/changes-live', query],
    ['turn/changes', query],
  ])
})

it.each(['turn/end', 'turn/stopped', 'turn/interrupted', 'turn/failed'])(
  'attaches the last successful write to %s without an answer even after a failed tool',
  (type) => {
    const view = replay(
      ...start,
      request,
      result,
      { ...request, calls: [{ ...request.calls[0], id: 'retry' }] },
      { ...result, request: 5, callId: 'retry', errorCode: 'TOOL_APPROVAL_DENIED' },
      { type, ...turn, ...(type === 'turn/end' && { answer: '' }) },
    )
    const rows = timelineRows(view.records)
    expect(rows.filter((row) => row.changes)).toEqual([rows.at(-1)])
    expect(rows.at(-1)).toMatchObject({ kind: 'other', changes: edits })
  },
)

it.each([
  ['read-only tool', { ...request, calls: [{ ...request.calls[0], name: 'read_file' }] }, result],
  ['failed write', request, { ...result, errorCode: 'TOOL_APPROVAL_DENIED' }],
  ['other input', { ...request, inputId: 'input-2' }, result],
  ['other start', { ...request, start: 1 }, result],
  ['unknown call', request, { ...result, callId: 'other' }],
  [
    'replayed rename',
    { ...request, calls: [{ ...request.calls[0], name: 'apply_symbol_rename' }] },
    { ...result, content: '{"created":false}' },
  ],
])('omits write hints for %s', (_, call, reply) => {
  expect(replay(...start, call, reply).live.changeRevision).toBeUndefined()
  const rows = timelineRows(replay(...start, call, reply, end).records)
  expect(rows.some((row) => row.changes)).toBe(false)
  expect(rows.at(-1)).toMatchObject({ role: 'assistant', text: end.answer })
})
