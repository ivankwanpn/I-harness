import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LiveChanges, RecentDirectoryEdits, TurnChangeCard, TurnReviewPanel, TurnReviews } from '../src/TurnChanges.jsx'
import { displayRecord } from '../src/records.mjs'
import { sidebarKey, sidebarTabs } from '../src/sidebar-tabs.mjs'
import { changeRevision, turnTab } from '../src/turn-locator.mjs'
import { locale, setLanguage } from '../src/ui-language.mjs'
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

// The live proof can finish on either side of the terminal notice. Workspace
// summaries deliberately keep the same version when no further edit was made.
const approvedEdit = [
  ...start,
  { ...request, calls: [{ id: 'read', name: 'read_file', argumentsJson: '{"path":"src/a.ts"}' }] },
  { ...result, callId: 'read', content: '{"path":"src/a.ts","version":"v1"}' },
  request,
  { type: 'tool/approval', ...turn, request: 5, callId: 'edit', decision: 'allow' },
  { ...result, request: 5 },
]
const nextQuestion = [
  ...approvedEdit,
  end,
  { type: 'input/admitted', inputId: 'next', text: '下一個問題' },
  { type: 'turn/start', inputId: 'next' },
]
const tab = turnTab({ birth, ...turn })

it.each([
  'INVALID_TURN_REVIEW_REQUEST · 請重新選取這個回合。',
  'TURN_CHANGED · 這一輪已結束，請從對話查看變更。',
])('keeps the finished edit when a live read is refused after the next question: %s', async (reason) => {
  const delayed = Promise.withResolvers()
  bridge.request.mockReturnValueOnce(delayed.promise)
  const live = replay(...approvedEdit)
  expect(live.live.changeRevision).toBe(7)
  await render(
    live,
    <>
      <LiveChanges turn={live.live} />
      <TurnReviewPanel tab={tab} />
    </>,
  )
  expect(bridge.request.mock.calls).toEqual([['turn/changes-live', query]])

  const next = replay(...nextQuestion)
  expect(next.live.inputId).toBe('next')
  const changes = timelineRows(next.records).find((row) => row.changes).changes
  expect(changes).toEqual({ ...turn, changeRevision: 7 })
  await render(
    next,
    <>
      <TurnChangeCard turn={changes} />
      <TurnReviewPanel tab={tab} />
    </>,
  )
  await act(async () => delayed.reject(Error(reason)))
  expect(bridge.request).toHaveBeenLastCalledWith('turn/changes', {
    ...query,
    version: summary.version,
    path: 'src/a.ts',
  })
  expect(document.querySelector('.neo-live-changes, [role="alert"]')).toBeNull()
  expect(document.body.textContent).not.toContain(reason)
  expect(document.querySelector('.neo-turn-changes').textContent).toContain('src/a.ts')
  expect(document.querySelector('.neo-reviewed-diff pre').textContent).toBe('- a\n+ x')
})

it('does not carry a live detail refusal into the finished review of the same version and path', async () => {
  const reason = 'TURN_CHANGED · 這一輪已結束，請從對話查看變更。'
  const pending = Promise.withResolvers()
  bridge.request
    .mockResolvedValueOnce(summary)
    .mockRejectedValueOnce(Error(reason))
    .mockResolvedValueOnce({ ...summary })
    .mockReturnValueOnce(pending.promise)
  await render(replay(...approvedEdit), <TurnReviewPanel tab={tab} />)
  expect(document.querySelector('[role="alert"]').textContent).toBe(reason)
  await render(replay(...nextQuestion), <TurnReviewPanel tab={tab} />)
  const file = { version: summary.version, path: 'src/a.ts' }
  expect(bridge.request).toHaveBeenLastCalledWith('turn/changes', { ...query, ...file })
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(document.querySelector('[role="status"]').textContent).toBe('讀取差異中…')
  await act(async () => pending.resolve({ ...file, diff: '+ x' }))
  expect(document.querySelector('.neo-reviewed-diff pre').textContent).toBe('+ x')
})

it('keeps a current live failure visible and the focused retry usable after a second failure', async () => {
  const previous = locale()
  vi.stubGlobal('localStorage', window.localStorage)
  setLanguage('en')
  try {
    const pending = Promise.withResolvers()
    const reason = 'INVALID_TURN_REVIEW_REQUEST · Select this turn again.'
    bridge.request.mockRejectedValueOnce(Error(reason)).mockReturnValueOnce(pending.promise)
    const live = replay(...approvedEdit)
    await render(live, <LiveChanges turn={live.live} />)
    const retry = document.querySelector('button')
    const alert = document.querySelector('[role="alert"]')
    expect(alert.textContent).toBe(reason)
    expect(retry.getAttribute('aria-describedby')).toBe(alert.id)
    expect(retry.textContent).toBe('Recheck changes for this turn')
    retry.focus()
    await act(async () => retry.click())
    expect(document.querySelector('[role="alert"]')).toBeNull()
    expect(document.querySelector('[role="status"]').textContent).toBe('Loading…')
    expect(document.activeElement).toBe(retry)
    await act(async () => retry.click())
    expect(bridge.request).toHaveBeenCalledTimes(2)
    await act(async () => pending.reject(Error('Unavailable')))
    expect(document.querySelector('[role="alert"]').textContent).toBe('Unavailable')
    expect(document.activeElement).toBe(retry)
    await act(async () => retry.click())
    expect(document.querySelector('[role="alert"]')).toBeNull()
    expect(document.querySelector('.neo-live-changes').textContent).toContain(
      'This turn recorded edit operations on 1 file',
    )
    expect(bridge.request.mock.calls).toEqual(Array(3).fill(['turn/changes-live', query]))
  } finally {
    setLanguage(previous)
  }
})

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
  expect(card.textContent).toContain('累計編輯行數')
  expect(card.querySelector('.neo-turn-stat-note').title).toBe(cumulative)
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

const action = (name) => [...document.querySelectorAll('button')].find((button) => button.textContent.trim() === name)
const editView = () => ({ ...replay(...start, request, result, end), workspaceEdits: true })
const restorePath = { ...query, path: 'src/a.ts', version: summary.version }
const preview = {
  digest: 'b'.repeat(64), path: restorePath.path, action: 'restore', diff: '- x\n+ a', truncated: false,
}
function restoreBridge(result = preview) {
  let restored = false
  bridge.request.mockImplementation(async (method, p) => {
    if (method === 'turn/restore-preview') return result
    if (method === 'turn/restore-file') {
      restored = true
      return { path: p.path, action: result.action, digest: result.digest, restored: true }
    }
    if (p.path) return { path: p.path, version: summary.version, diff: '- a\n+ x' }
    return { ...summary, files: [{ ...summary.files[0], restore: restored ? 'restored' : 'preview' }] }
  })
}

it('previews the inverse before submitting one pinned restore and refreshes the recorded diff', async () => {
  restoreBridge()
  await render(editView(), <TurnReviewPanel tab={tab} />)
  const wrap = document.querySelector('button[aria-label="自動換行"]')
  expect(wrap.getAttribute('aria-pressed')).toBe('true')
  await act(async () => wrap.click())
  expect(wrap.closest('.neo-review-lines').dataset.wrap).toBe('false')
  await act(async () => action('預覽復原').click())
  expect(bridge.request).toHaveBeenLastCalledWith('turn/restore-preview', restorePath)
  expect(document.querySelector('[role="dialog"]').textContent).toContain('命令和外部程式造成的變更不在復原範圍內')
  expect(document.querySelector('[role="dialog"] pre').textContent).toBe(preview.diff)
  expect(action('確認移除新檔')).toBeUndefined()
  await act(async () => {
    const submit = action('確認復原此檔案')
    submit.click()
    submit.click()
  })
  expect(bridge.request.mock.calls.filter(([kind]) => kind === 'turn/restore-file'))
    .toEqual([['turn/restore-file', { ...restorePath, digest: preview.digest }]])
  expect(document.querySelector('main').textContent).toContain('已復原 · 歷史差異')
  expect(document.querySelector('[role="dialog"] [role="status"]').textContent).toContain('已復原預覽中的編輯')
  expect(action('預覽復原')).toBeUndefined()
  expect(document.querySelector('.neo-reviewed-diff pre').textContent).toBe('- a\n+ x')
})

it('keeps the recorded diff visible but withholds undo for an unconfirmed write to that file', async () => {
  bridge.request.mockImplementation(async (_, p) => p.path
    ? { path: p.path, version: summary.version, diff: '- a\n+ x' }
    : { ...summary, hasUnconfirmedWrites: true, files: [{ ...summary.files[0], unconfirmedWrite: true }] })
  await render(editView(), <TurnReviewPanel tab={tab} />)
  expect(document.querySelector('.neo-reviewed-diff').textContent).toContain('這個檔案有未確認的寫入')
  expect(document.querySelector('.neo-reviewed-diff pre').textContent).toBe('- a\n+ x')
  expect(action('預覽復原')).toBeUndefined()
})

it('does not label the whole turn restored if an unconfirmed write has no successful diff', async () => {
  bridge.request.mockResolvedValue({
    ...summary, hasUnconfirmedWrites: true, files: [{ ...summary.files[0], restore: 'restored' }],
  })
  const view = editView()
  await render(view, <RecentDirectoryEdits view={view} />)
  expect(document.querySelector('.neo-recent-edits').textContent).toContain('部分已復原')
})

it('previews the removal of an empty file without inventing a diff', async () => {
  restoreBridge({ ...preview, action: 'remove', currentBytes: 0, diff: '' })
  await render(editView(), <TurnReviewPanel tab={tab} />)
  await act(async () => action('預覽復原').click())
  expect(document.querySelector('[role="dialog"]').textContent).toContain('這是空檔案。')
  expect(action('確認移除新檔').disabled).toBe(false)
})

it('explains removal of a newly created file, disables the action while busy and drops it on view change', async () => {
  restoreBridge({ ...preview, action: 'remove' })
  const original = editView()
  await render(original, <TurnReviewPanel tab={tab} />)
  await act(async () => action('預覽復原').click())
  expect(action('確認移除新檔').disabled).toBe(false)
  expect(action('確認復原此檔案')).toBeUndefined()
  await render({ ...original, pending: [{ status: 'queued' }] }, <TurnReviewPanel tab={tab} />)
  expect(action('確認移除新檔').disabled).toBe(true)
  await render({ ...original, selectionVersion: 2 }, <TurnReviewPanel tab={tab} />)
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(bridge.request.mock.calls.some(([kind]) => kind === 'turn/restore-file')).toBe(false)
})

it.each([
  { ...preview, truncated: true }, { ...preview, path: 'b' }, { ...preview, digest: '' },
  { ...preview, diff: '' }, { ...preview, action: 'remove', currentBytes: 1, diff: '' },
])(
  'keeps the file unchanged when the preview is incomplete or mismatched',
  async (invalid) => {
    restoreBridge(invalid)
    await render(editView(), <TurnReviewPanel tab={tab} />)
    await act(async () => action('預覽復原').click())
    expect(document.querySelector('[role="dialog"] [role="alert"]')).toBeTruthy()
    expect(action('確認復原此檔案')).toBeUndefined()
    expect(bridge.request.mock.calls.some(([kind]) => kind === 'turn/restore-file')).toBe(false)
  },
)

it('links the latest directory edit in review without reading the Git index, even after a later question', async () => {
  const view = { ...replay(...nextQuestion), workspaceEdits: true }
  await render(view, <RecentDirectoryEdits view={view} />)
  const link = document.querySelector('.neo-recent-edits button')
  expect(link.textContent).toContain('最近編輯')
  await act(async () => link.click())
  expect(tabs.snapshot().current).toBe(tab)
  expect(bridge.request.mock.calls).toEqual([['turn/changes', query]])
})
