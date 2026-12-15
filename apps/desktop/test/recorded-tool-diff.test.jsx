import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { displayRecord } from '../src/records.mjs'
import { timelineRows } from '../src/view.mjs'
import { ToolActivity, toolLabel } from '../src/RecordedTool.jsx'

const change = {
  path: 'src/app.ts',
  status: 'M',
  added: 1,
  deleted: 1,
  hunks: [
    {
      oldStart: 7,
      oldLines: 3,
      newStart: 7,
      newLines: 3,
      lines: [
        { kind: 'context', text: 'a' },
        { kind: 'delete', text: 'b' },
        { kind: 'add', text: 'x' },
        { kind: 'context', text: 'c' },
      ],
    },
  ],
}

it('carries the recorded change and duration from the result record to the tool row', () => {
  const request = displayRecord({
    revision: 1,
    fact: {
      type: 'tool/request',
      inputId: 'i',
      start: 2,
      text: '',
      calls: [{ id: 'c', name: 'edit_workspace_file', argumentsJson: '{}' }],
    },
  })
  const result = displayRecord({
    revision: 2,
    fact: {
      type: 'tool/result',
      inputId: 'i',
      start: 2,
      request: 1,
      callId: 'c',
      content: '{}',
    },
  })
  result.change = change
  result.durationMs = 13000
  const rows = timelineRows([request, result])
  expect(rows).toMatchObject([
    {
      kind: 'tool',
      name: 'edit_workspace_file',
      resultReceived: true,
      change,
      durationMs: 13000,
    },
  ])
})

let dom, root
beforeEach(async () => {
  dom = new JSDOM('<main></main>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(dom.window.document.querySelector('main'))
})
afterEach(async () => {
  try {
    await act(async () => root?.unmount())
  } finally {
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

async function render(props) {
  await act(async () =>
    root.render(React.createElement(ToolActivity, { resultReceived: true, expanded: true, ...props })),
  )
  return dom.window.document.querySelector('main')
}

it('labels workspace edits and renders the inline diff with counts, lines and the duration', async () => {
  const main = await render({
    name: 'edit_workspace_file',
    args: { path: 'src/app.ts' },
    change,
    output: '{"path":"src/app.ts","version":"v2"}',
    durationMs: 13000,
  })
  expect(main.querySelector('.neo-recorded-name').textContent).toBe(toolLabel('edit_workspace_file') + 'src/app.ts')
  expect(main.querySelector('.neo-recorded-status .neo-recorded-duration').textContent).toBe('耗時 13s')
  expect(main.querySelector('.neo-recorded-diff').getAttribute('aria-label')).toBe('檔案差異 src/app.ts')
  expect(main.querySelector('.neo-recorded-diffhead code').textContent).toBe('src/app.ts')
  expect(main.querySelector('.neo-recorded-diffstat').textContent).toBe('+1−1')
  const rows = [...main.querySelectorAll('.neo-recorded-diffrow')]
  expect(rows.map((row) => [row.dataset.kind, row.querySelector('.neo-recorded-diffnum').textContent, row.querySelector('code').textContent])).toEqual([
    ['context', '7', 'a'],
    ['delete', '8', 'b'],
    ['add', '8', 'x'],
    ['context', '9', 'c'],
  ])
  // Raw arguments and results stay available behind the closed disclosure.
  const raw = main.querySelector('details.neo-recorded-raw')
  expect(raw.querySelector('summary').textContent).toBe('原始資料')
  expect(raw.querySelector('pre')).toBeNull()
  await act(async () => {
    raw.open = true
    raw.dispatchEvent(new dom.window.Event('toggle'))
  })
  expect([...raw.querySelectorAll('pre')].map((p) => p.textContent)).toEqual([
    JSON.stringify({ path: 'src/app.ts' }, null, 2),
    JSON.stringify({ path: 'src/app.ts', version: 'v2' }, null, 2),
  ])
})

it('formats minutes and sub-second durations', async () => {
  await render({ name: 'edit_workspace_file', args: { path: 'src/app.ts' }, change, durationMs: 101000 })
  expect(dom.window.document.querySelector('.neo-recorded-duration').textContent).toBe('耗時 1m 41s')
  await render({ name: 'edit_workspace_file', args: { path: 'src/app.ts' }, change, durationMs: 420 })
  expect(dom.window.document.querySelector('.neo-recorded-duration').textContent).toBe('耗時 0.4s')
})

it('keeps the raw argument and result blocks for tools without a recorded change', async () => {
  const main = await render({
    name: 'read_file',
    args: { path: 'src/app.ts' },
    output: 'contents',
  })
  expect(main.querySelector('.neo-recorded-diff')).toBeNull()
  expect([...main.querySelectorAll('.neo-recorded-details pre')].map((p) => p.textContent)).toEqual([
    JSON.stringify({ path: 'src/app.ts' }, null, 2),
    'contents',
  ])
})

it('notes a truncated diff', async () => {
  const main = await render({
    name: 'create_workspace_file',
    args: { path: 'big.txt' },
    change: { ...change, truncated: true },
  })
  expect(main.querySelector('.neo-recorded-diffnote').textContent).toBe('差異已截斷')
})
