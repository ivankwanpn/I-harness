import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LiveChanges, TurnChangeCard, TurnReviewPanel, TurnReviews } from '../src/TurnChanges.jsx'
import { displayRecord } from '../src/records.mjs'
import { sidebarKey, sidebarTabs } from '../src/sidebar-tabs.mjs'
import { changeRevision, turnTab } from '../src/turn-locator.mjs'
import { applyNotice, initialView, timelineRows } from '../src/view.mjs'

vi.mock('../build/retained.mjs', () => ({
  LightweightDiffPreview: ({ text }) => <pre>{text}</pre>,
  SettingsDialog: ({ title, children }) => (
    <div role="dialog" aria-label={title}>
      {children}
    </div>
  ),
}))

const sessionId = 'session-workspace'
const birth = 'a'.repeat(64)
const turn = { start: 2, inputId: 'input-1' }
const query = { sessionId, birth, ...turn }
const start = [
  { type: 'input/admitted', inputId: turn.inputId, text: '更新檔案' },
  { type: 'turn/start', inputId: turn.inputId },
]
const request = {
  type: 'tool/request',
  ...turn,
  calls: [
    {
      id: 'edit',
      name: 'edit_workspace_file',
      argumentsJson: JSON.stringify({
        path: 'src/a.ts',
        version: 'v1',
        oldText: 'a\nb',
        newText: 'a\nx',
      }),
    },
  ],
}
const result = {
  type: 'tool/result',
  ...turn,
  request: 3,
  callId: 'edit',
  content: JSON.stringify({ path: 'src/a.ts', version: 'v2', totalBytes: 3 }),
}
const end = { type: 'turn/end', ...turn, answer: '已更新' }
const summary = {
  source: 'workspace',
  version: '3'.repeat(64),
  canRewind: false,
  statistics: { files: 1, insertions: 1, deletions: 1, binary: 0 },
  files: [{ path: 'src/a.ts', status: 'M', insertions: 1, deletions: 1 }],
}

// The locator sees original entries. The renderer receives display records and the write hint.
function replay(...facts) {
  const entries = new Map()
  let view = initialView({ sessionId, events: [], headRevision: 0, sequence: 0, pending: [], writable: false })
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

it('tracks workspace writes in the live view and on the finished turn', () => {
  const live = replay(...start, request, result)
  expect(live.live.changeRevision).toBe(4)
  expect(timelineRows(live.records).some((row) => row.changes)).toBe(false)

  const finished = replay(...start, request, result, end)
  expect(finished.live).toBeNull()
  const rows = timelineRows(finished.records).filter((row) => row.changes)
  expect(rows).toMatchObject([
    { role: 'assistant', text: end.answer, changes: { start: 2, inputId: 'input-1', changeRevision: 4 } },
  ])
})

it('ignores failed workspace writes and workspace reads', () => {
  const failed = { ...result, errorCode: 'FILE_CHANGED' }
  const view = replay(...start, request, failed, end)
  expect(timelineRows(view.records).some((row) => row.changes)).toBe(false)
  const readRequest = {
    type: 'tool/request',
    ...turn,
    calls: [{ id: 'read', name: 'read_file', argumentsJson: '{"path":"src/a.ts"}' }],
  }
  const readResult = { type: 'tool/result', ...turn, request: 3, callId: 'read', content: '{}' }
  expect(
    timelineRows(replay(...start, readRequest, readResult, end).records).some((row) => row.changes),
  ).toBe(false)
})

let root, bridge, tabs
beforeEach(() => {
  const { window } = new JSDOM('<main></main>', { url: 'https://turn.test/' })
  window.HTMLElement.prototype.scrollIntoView = () => {}
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(document.querySelector('main'))
  tabs = sidebarTabs(window.localStorage, sidebarKey({ workspace: 'sample', directoryId: 'project' }, sessionId))
  bridge = {
    request: vi.fn(async (method, { path } = {}) => {
      if (!['turn/changes', 'turn/changes-live'].includes(method)) throw Error(method)
      if (path) return { version: summary.version, path, diff: '- a\n+ x' }
      return { ...summary }
    }),
  }
})

afterEach(async () => {
  await act(async () => root.unmount())
  window.close()
  vi.unstubAllGlobals()
})

function render(view, content) {
  return act(async () => {
    root.render(
      <TurnReviews bridge={bridge} view={view} tabs={tabs}>
        {content}
      </TurnReviews>,
    )
  })
}

it('shows the live chip for an active workspace turn and the card after it ends', async () => {
  const cumulative = '依每次已記錄的編輯加總，非檔案最終淨變更'
  const live = replay(...start, request, result)
  await render(live, <LiveChanges turn={live.live} />)
  const chip = document.querySelector('button')
  expect(chip.textContent).toMatch(/本回合記錄了 1 個檔案的編輯操作\s*\+1\s*−1/)
  expect(chip.getAttribute('title')).toBe(cumulative)
  expect(chip.querySelector('.neo-diff-stat').getAttribute('title')).toBe(cumulative)
  expect(bridge.request.mock.calls).toEqual([['turn/changes-live', query]])

  const finished = replay(...start, request, result, end)
  const changes = timelineRows(finished.records).find((row) => row.changes).changes
  await render(finished, <TurnChangeCard turn={changes} />)
  const card = document.querySelector('[aria-label="本回合記錄的編輯"]')
  expect(card.textContent).toMatch(/本回合記錄了 1 個檔案的編輯操作\s*\+1\s*−1/)
  expect(card.textContent).toContain(cumulative)
  expect(card.querySelector('.neo-diff-stat').getAttribute('title')).toBe(cumulative)
  expect(card.querySelector('.neo-change-file .neo-diff-stat').getAttribute('title')).toBe(cumulative)
  expect([...card.querySelectorAll('button')].some((button) => button.textContent === '查看編輯紀錄')).toBe(
    true,
  )
  expect(card.textContent).not.toContain('查看變更')
  expect(card.textContent).toContain('src/a.ts')
  expect([...card.querySelectorAll('button')].some((button) => button.textContent.includes('復原'))).toBe(false)
  expect(bridge.request).toHaveBeenLastCalledWith('turn/changes', query)
})

it('labels the workspace review panel as recorded edits and explains the cumulative counts', async () => {
  const cumulative = '依每次已記錄的編輯加總，非檔案最終淨變更'
  const finished = replay(...start, request, result, end)
  await render(finished, <TurnReviewPanel tab={turnTab({ birth, ...turn })} />)
  const panel = document.querySelector('[aria-label="本回合記錄的編輯"]')
  expect(panel.textContent).toContain('本回合記錄的編輯 · 1 個檔案')
  expect(panel.textContent).toContain(cumulative)
  expect(panel.querySelector('.neo-turn-stat-note').getAttribute('role')).toBe('note')
  expect(panel.querySelector('.neo-reviewed-diff pre').textContent).toBe('- a\n+ x')
  expect(panel.querySelector('header .neo-diff-stat').getAttribute('title')).toBe(cumulative)
  expect(panel.querySelector('button.neo-icon').getAttribute('aria-label')).toBe('重新整理本回合記錄的編輯')
  expect(panel.querySelector('.neo-change-file .neo-diff-stat').getAttribute('title')).toBe(cumulative)
})
