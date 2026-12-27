import { createHash } from 'node:crypto'
import { JSDOM } from 'jsdom'
import React, { act, useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { hasWorkspaceProgramEdits, programReceipts, workspaceFileChange } from '@ih-neo/local-session'
import { AttachmentTimeline } from '../src/AttachmentTimeline.jsx'
import { ToolActivity } from '../src/RecordedTool.jsx'
import { TurnReviews, TurnReviewPanel } from '../src/TurnChanges.jsx'
import { SelectionDraft } from '../src/selection-draft.jsx'
import { displayRecord, programActivity } from '../src/records.mjs'
import { changeRevision, turnTab, verifiedEditTargets } from '../src/turn-locator.mjs'
import { timelineRows } from '../src/view.mjs'
import { setLanguage } from '../src/ui-language.mjs'

// Exercise the real envelope adapter. Replace only the retained list's
// virtualization and the diff painter, preserving the props they forward.
vi.mock('../build/retained.mjs', () => ({
  groupActivities: rows => rows,
  LightweightDiffPreview: ({ text }) => <pre>{text}</pre>,
  Timeline: ({ rows }) => {
    const [expanded, expand] = useState(null)
    return <div className="timeline-inner">{rows.map(row => (
      <div data-row-id={row.id} key={row.id}>
        <ToolActivity {...row} expanded={expanded === row.id}
          onToggle={() => expand(expanded === row.id ? null : row.id)} />
      </div>
    ))}</div>
  },
}))

const sessionId = 'session', birth = 'a'.repeat(64)
const shared = 'src/共用 file.ts'
const turn = start => ({ start, inputId: 'turn-' + start })
const tab = start => turnTab({ birth, ...turn(start) })
function records(start, name, args, value, flags) {
  const call = { name, id: 'same-call', argumentsJson: JSON.stringify(args) }
  const req = { revision: start + 1, fact: { type: 'tool/request', ...turn(start), text: '', calls: [call] } }
  const result = { revision: start + 2, fact: { type: 'tool/result', ...turn(start), request: req.revision,
    callId: call.id, content: JSON.stringify(value), ...flags } }
  const program = name === 'run_code' && programActivity(result.fact.content)
  const receipt = {
    ...displayRecord(result), outputRef: 'ref-' + result.revision, toolName: name,
    changeRevision: changeRevision(result, () => ({ record: req }), hasWorkspaceProgramEdits),
    editTargets: verifiedEditTargets(call, result.fact, programReceipts, program?.rows),
    change: !flags?.errorCode && workspaceFileChange(name, call.argumentsJson, result.fact.content),
    program,
  }
  return [displayRecord(req), receipt]
}
const write = (start, flags) => records(start, 'edit_workspace_file',
  { path: shared, oldText: 'before', newText: 'after', version: 'a'.repeat(64) },
  { path: shared, version: 'b'.repeat(64), line: 7 }, flags)
const summary = (start, paths = [shared]) => ({
  version: 'version-' + start, source: 'workspace', statistics: { files: paths.length, insertions: 1, deletions: 1 },
  files: paths.map(path => ({ path, status: 'M', insertions: 1, deletions: 1 })),
})
let dom, root, bridge, tabs, append, summaries
beforeEach(async () => {
  dom = new JSDOM('<main></main>', { url: 'https://fixture.invalid', pretendToBeVisual: true })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  vi.stubGlobal('MutationObserver', dom.window.MutationObserver)
  vi.stubGlobal('cancelAnimationFrame', window.cancelAnimationFrame.bind(window))
  vi.stubGlobal('requestAnimationFrame', window.requestAnimationFrame.bind(window))
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  setLanguage('zh-Hant')
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main'))
  summaries = new Map()
  bridge = { onEvent: () => () => {}, request: vi.fn(async (method, q) => {
    if (method === 'model-display/read') return []
    if (method !== 'turn/changes') throw Error('Unexpected request ' + method)
    return q.path === undefined ? summaries.get(q.start) ?? summary(q.start)
      : { version: q.version, path: q.path, diff: q.inputId + '/' + q.path }
  }) }
  tabs = { show: vi.fn(), rememberTurn: vi.fn() }
  append = vi.fn(() => true)
})
afterEach(async () => {
  await act(async () => root.unmount())
  dom.window.close()
  vi.unstubAllGlobals()
})
async function render(events, selected) {
  const view = { sessionId, birth, workspaceEdits: true, records: events }
  const rows = timelineRows(events).filter(row => row.kind === 'tool')
  await act(async () => root.render(
    <SelectionDraft.Provider value={{ sessionId, owner: bridge, append }}>
      <TurnReviews bridge={bridge} view={view} tabs={tabs}>
        <AttachmentTimeline bridge={bridge} sessionId={sessionId} rows={rows} />
        {selected && <TurnReviewPanel tab={selected} />}
      </TurnReviews>
    </SelectionDraft.Provider>,
  ))
}
const all = selector => Array.from(document.querySelectorAll(selector))
const click = node => act(async () => node.click())
const links = () => all('.neo-tool-review-link')
const toggles = () => all('.neo-recorded-summary[aria-expanded],.neo-tool-toggle')

it.each([['zh-Hant', '檢閱本回合的 ' + shared], ['zh-Hans', '审阅本轮的 ' + shared], ['en', 'Review ' + shared + ' in this turn']])(
  'opens the exact turn when a later call reused the path and call ID (%s)', async (locale, title) => {
    setLanguage(locale)
    const events = [...write(2), ...write(12)]
    await render(events)
    expect(links()).toHaveLength(2)
    const first = links()[0]
    expect(first.getAttribute('aria-label')).toBe(title)
    expect(first.closest('button button')).toBeNull()
    first.focus()
    expect(document.activeElement).toBe(first)
    await click(first)
    expect(toggles()[0].getAttribute('aria-expanded')).toBe('false')
    expect(tabs.rememberTurn).toHaveBeenLastCalledWith(tab(2), shared)
    await render(events, tab(2))
    expect(document.querySelector('.neo-reviewed-diff pre').textContent).toBe('turn-2/' + shared)
    await click(links()[1])
    expect(tabs.rememberTurn).toHaveBeenLastCalledWith(tab(12), shared)
    await render(events, tab(12))
    expect(document.querySelector('.neo-reviewed-diff pre').textContent).toBe('turn-12/' + shared)
    await click(toggles()[0])
    expect(document.querySelector('.neo-recorded-diffhead .neo-tool-review-link').textContent).toBe(shared)
    expect(document.querySelector('.neo-recorded-diffhead .neo-recorded-copy')).not.toBeNull()
    expect(bridge.request.mock.calls.every(([method]) => ['model-display/read', 'turn/changes'].includes(method))).toBe(true)
  },
)

it('uses the patch receipt for multiple files and never substitutes another file on a stale summary', async () => {
  const paths = ['one.ts', shared, 'three.ts']
  const events = records(2, 'apply_patch', { revision: 'parent', input: 'not a path source' }, {
    operation: 'issued', ref: 'proposal', parent: 'parent', revision: 'published',
    changes: paths.map(path => ({ kind: 'edit', path })),
  })
  summaries.set(2, { ...summary(2, [...paths, 'unrelated.ts']), source: 'proposal' })
  await render(events)
  expect(links().map(n => n.textContent)).toEqual(paths.slice(0, 2))
  await click(toggles()[0])
  expect(links().map(n => n.textContent)).toEqual(paths)
  await click(links()[2])
  expect(tabs.rememberTurn).toHaveBeenCalledWith(tab(2), 'three.ts')
  expect(toggles()[0].getAttribute('aria-expanded')).toBe('true')
  summaries.set(2, { ...summary(3, ['unrelated.ts']), source: 'proposal' })
  await render(events, tab(2))
  expect(document.querySelector('.neo-turn-review').textContent).toContain('請重新選取檔案')
  expect(bridge.request.mock.calls.some(([, q]) => q.path)).toBe(false)
})

it('matches only confirmed PTC writes by ordinal, even after a later script failure', async () => {
  const path = 'deep/' + 'a'.repeat(180) + '.ts'
  const code = 'await tools.write({path:"' + path + '",content:"ok"}); throw Error("later")'
  const step = { tool: 'create_workspace_file', args: { path, content: 'ok' }, callId: 'c1', effect: 'write',
    status: 'settled', dispatched: true, handlerInvoked: true, started: true, ignoredSettlement: false,
    outcome: { kind: 'success', value: { path, version: 'a'.repeat(64) } } }
  const run = {
    type: 'ptc/run', version: 1, registry: true, runId: 'fixture', status: 'failed', partial: true,
    scriptBytes: Buffer.byteLength(code), scriptDigest: 'sha256:' + createHash('sha256').update(code).digest('hex'),
    calls: [step, { ...step, callId: 'c2', outcomeUnknown: true, outcome: { kind: 'error' }, args: { path: 'unknown.ts' } },
      { ...step, callId: 'c3', started: false, outcome: { kind: 'denied' }, args: { path: 'denied.ts' } }],
    error: { message: 'later' }, value: { path: 'invented.ts' },
  }
  const flags = { errorCode: 'PTC_RUN_FAILED' }
  const events = records(2, 'run_code', { code }, run, flags)
  expect(events[1].program.rows[0].detail).not.toBe(path)
  summaries.set(2, summary(2, [path, 'unknown.ts', 'denied.ts', 'invented.ts']))
  await render(events)
  await click(toggles()[0])
  expect(links().map(n => n.textContent)).toEqual([path])
  await click(links()[0])
  expect(tabs.rememberTurn).toHaveBeenCalledWith(tab(2), path)
  expect(records(2, 'run_code', { code }, { ...run, scriptDigest: 'wrong' }, flags)[1].editTargets).toBeUndefined()
  expect(records(2, 'run_code', { code }, run, { errorCode: 'PTC_RECORD_UNCONFIRMED' })[1].editTargets).toBeUndefined()
  expect(records(2, 'run_code', { code }, run, { errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN' })[1].editTargets)
    .toEqual([{ path, index: 1, tool: step.tool }])
})

it('leaves missing, ambiguous and unknown receipts inert', async () => {
  summaries.set(2, { ...summary(2), files: [{ path: shared, unconfirmedWrite: true }] })
  summaries.set(8, summary(8, ['not-the-requested-file']))
  summaries.set(14, { ...summary(14), partial: true })
  const unknown = write(20, { outcomeUnknown: true })
  expect(unknown[1].editTargets).toBeUndefined()
  await render([...write(2), ...write(8), ...write(14), ...unknown])
  expect(links()).toHaveLength(0)
  expect(tabs.show).not.toHaveBeenCalled()
})

it('preserves keyboard focus while verifying a file and ignores a removed tool row', async () => {
  const proof = Promise.withResolvers()
  bridge.request.mockImplementation(async method => method === 'model-display/read' ? [] : proof.promise)
  const first = write(2)
  await render(first)
  expect(links()).toHaveLength(0)
  const toggle = toggles()[0]
  toggle.focus()
  await act(async () => proof.resolve(summary(2)))
  expect(links()).toHaveLength(1)
  expect(document.activeElement).toBe(toggle)
  await click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  const discarded = links()[0]
  await render(write(8, { errorCode: 'TOOL_APPROVAL_DENIED' }))
  await click(discarded)
  expect(tabs.show).not.toHaveBeenCalled()
})

it('quotes keyboard-selected preview text with the original path, version and line', async () => {
  const events = records(2, 'read_file', { path: shared },
    { path: shared, version: 'v1', offset: 0, content: 'first\nsecond\nprivate' })
  await render(events)
  await click(toggles()[0])
  const pre = document.querySelector('.neo-tool-preview pre')
  await act(async () => {
    pre.focus()
    document.getSelection().setBaseAndExtent(pre.firstChild, 6, pre.firstChild, 12)
    pre.dispatchEvent(new window.KeyboardEvent('keyup', { key: 'ArrowRight', shiftKey: true, bubbles: true }))
  })
  const add = document.querySelector('.neo-selection-add')
  await act(async () => {
    add.focus()
    document.getSelection().removeAllRanges()
    document.dispatchEvent(new window.Event('selectionchange'))
  })
  expect(append).not.toHaveBeenCalled()
  await click(add)
  expect(append).toHaveBeenCalledWith('read_file · #4 · ' + shared + ':2 · v1 · ref-4', 'second')
})

it('quotes selected stderr through the owning composer without reissuing or toggling the command', async () => {
  const events = records(2, 'run_local_command', { command: 'do not repeat' },
    { status: 'completed', stdout: 'other output', stderr: 'first error here', exitCode: 1 })
  await render(events)
  await click(toggles()[0])
  const pre = document.querySelector('.neo-recorded-shell-stderr')
  await act(async () => {
    document.getSelection().setBaseAndExtent(pre.firstChild, 6, pre.firstChild, 11)
    pre.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true }))
  })
  expect(append).not.toHaveBeenCalled()
  const add = document.querySelector('.neo-selection-add')
  const press = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true })
  add.dispatchEvent(press)
  expect(press.defaultPrevented).toBe(true)
  expect(document.getSelection().toString()).toBe('error')
  await click(add)
  expect(append).toHaveBeenCalledWith(expect.stringContaining('標準錯誤'), 'error')
  expect(toggles()[0].getAttribute('aria-expanded')).toBe('true')
  expect(bridge.request.mock.calls.map(([method]) => method)).toEqual(['model-display/read'])
})
