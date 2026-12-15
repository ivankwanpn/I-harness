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

it('colours diff tokens by the file language and keeps every character', async () => {
  const source = {
    path: 'src/counter.ts',
    status: 'M',
    added: 1,
    deleted: 0,
    hunks: [
      {
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 2,
        lines: [
          { kind: 'context', text: 'const count = load()' },
          { kind: 'add', text: "  return call('x', 2) // note" },
        ],
      },
    ],
  }
  const main = await render({ name: 'edit_workspace_file', args: { path: source.path }, change: source })
  const rows = [...main.querySelectorAll('.neo-recorded-diffrow')]
  expect(rows.map((row) => row.querySelector('code').textContent)).toEqual([
    'const count = load()',
    "  return call('x', 2) // note",
  ])
  expect(rows[0].querySelector('[data-tone=keyword]').textContent).toBe('const')
  expect(rows[0].querySelector('[data-tone=call]').textContent).toBe('load')
  expect(
    [...rows[1].querySelectorAll('[data-tone]')].map((span) => [span.dataset.tone, span.textContent]),
  ).toEqual([
    ['keyword', 'return'],
    ['call', 'call'],
    ['string', "'x'"],
    ['number', '2'],
    ['comment', '// note'],
  ])
})

it('renders a recorded local command as a shell transcript', async () => {
  const output = JSON.stringify({ exitCode: 0, stdout: 'hello\n', stderr: 'warn\n', truncated: false })
  const main = await render({
    name: 'run_local_command',
    args: { command: 'echo hello' },
    output,
    durationMs: 13000,
  })
  const shell = main.querySelector('.neo-recorded-shell')
  expect(shell.getAttribute('aria-label')).toBe('Shell')
  expect(shell.querySelector('.neo-recorded-shell-title').textContent).toBe('Shell')
  expect(shell.querySelector('.neo-recorded-shell-exit').textContent).toBe('結束碼 0')
  expect(shell.querySelector('.neo-recorded-shell-command').textContent).toBe('$ echo hello')
  expect(shell.querySelector('[aria-label="標準輸出"]').textContent).toBe('hello\n')
  expect(shell.querySelector('[aria-label="標準錯誤"]').textContent).toBe('warn\n')
  expect(shell.querySelector('.neo-recorded-shell-state').textContent).toBe('已完成')
  expect(shell.querySelector('.neo-recorded-shell-empty')).toBeNull()
  // The raw JSON stays behind the closed disclosure.
  expect(main.querySelector('details.neo-recorded-raw pre')).toBeNull()
  // The summary row still shows the command and the duration.
  expect(main.querySelector('.neo-recorded-name').textContent).toBe(toolLabel('run_local_command') + 'echo hello')
  expect(main.querySelector('.neo-recorded-duration').textContent).toBe('耗時 13s')
})

it('shows a failed command with its exit code and no output note', async () => {
  const output = 'COMMAND_FAILED · ' + JSON.stringify({ exitCode: 1, stdout: '', stderr: 'boom\n', truncated: true })
  const main = await render({ name: 'run_local_command', args: { command: 'exit 1' }, output, isError: true })
  const shell = main.querySelector('.neo-recorded-shell')
  expect(shell.querySelector('.neo-recorded-shell-exit').textContent).toBe('結束碼 1')
  expect(shell.querySelector('.neo-recorded-shell-stderr').textContent).toBe('boom\n')
  expect(shell.querySelector('.neo-recorded-shell-empty')).toBeNull()
  expect(shell.querySelector('.neo-recorded-shell-foot').textContent).toContain(' · 節錄')
  expect(main.querySelector('.neo-recorded-tool').dataset.toolState).toBe('failed')
})

it('keeps a shell message when the command produced no result record', async () => {
  const main = await render({ name: 'run_local_command', args: { command: 'echo pending' }, output: undefined })
  const shell = main.querySelector('.neo-recorded-shell')
  expect(shell.querySelector('.neo-recorded-shell-command').textContent).toBe('$ echo pending')
  expect(shell.querySelector('.neo-recorded-shell-output')).toBeNull()
  expect(shell.querySelector('.neo-recorded-shell-exit')).toBeNull()
})
