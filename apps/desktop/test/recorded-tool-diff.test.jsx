import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { displayRecord, programActivity } from '../src/records.mjs'
import { timelineRows } from '../src/view.mjs'
import { ToolActivity, changeRows, changeText, toolLabel, toolRowState } from '../src/RecordedTool.jsx'

const durationTitle =
  '從送出工具請求到收到結果的時間，包含核准等待、同批前面呼叫的排隊時間與工具執行；不是單純的工具執行時間。'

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

it('shows the captured Git diff with literal lines and keeps the original result accessible', async () => {
  const text = 'diff --git a/價目 b/價目\n@@ -1 +1 @@\n-18\n+22\n'
  const main = await render({ name: 'read_git_changes', output: JSON.stringify({ view: 'unstaged', text }) })
  expect(main.querySelector('.neo-tool-preview pre').textContent).toBe(text)
  expect(main.querySelector('[data-diff-line=added]').textContent).toBe('+22\n')
  expect(main.querySelector('details.neo-recorded-raw').open).toBe(false)
})
it('never projects truncated or failed tool responses as complete previews', async () => {
  const output = JSON.stringify({ path: 'a.txt', content: 'file contents' })
  for (const flags of [{ isError: true }, { envelope: { truncated: true } }]) {
    const main = await render({ name: 'read_file', output, ...flags })
    expect(main.querySelector('.neo-tool-preview')).toBeNull()
    expect(main.textContent).toContain('file contents')
  }
})

it('labels workspace edits and renders the inline diff with counts, lines and the duration', async () => {
  const main = await render({
    name: 'edit_workspace_file',
    args: { path: 'src/app.ts' },
    change,
    output: '{"path":"src/app.ts","version":"v2"}',
    durationMs: 13000,
  })
  expect(main.querySelector('.neo-recorded-name').textContent).toBe(toolLabel('edit_workspace_file') + 'src/app.ts')
  const duration = main.querySelector('.neo-recorded-status .neo-recorded-duration')
  expect(duration.textContent).toBe('請求至結果 13s')
  expect(duration.getAttribute('title')).toBe(durationTitle)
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
  expect(dom.window.document.querySelector('.neo-recorded-duration').textContent).toBe('請求至結果 1m 41s')
  await render({ name: 'edit_workspace_file', args: { path: 'src/app.ts' }, change, durationMs: 420 })
  expect(dom.window.document.querySelector('.neo-recorded-duration').textContent).toBe('請求至結果 0.4s')
})

it('labels the duration as request-to-result and explains the span in its tooltip', async () => {
  const main = await render({
    name: 'read_file',
    args: { path: 'src/app.ts' },
    output: 'contents',
    durationMs: 13000,
  })
  const duration = main.querySelector('.neo-recorded-status .neo-recorded-duration')
  expect(duration.textContent).toBe('請求至結果 13s')
  expect(duration.textContent).not.toContain('耗時')
  const title = duration.getAttribute('title')
  expect(title).toBe(durationTitle)
  expect(title).toContain('送出工具請求到收到結果')
  expect(title).toContain('核准等待')
  expect(title).toContain('同批前面呼叫')
  expect(title).toContain('工具執行')
  expect(title).toContain('不是單純的工具執行時間')

  const withoutDuration = await render({
    name: 'read_file',
    args: { path: 'src/app.ts' },
    output: 'contents',
  })
  expect(withoutDuration.querySelector('.neo-recorded-duration')).toBeNull()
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
  expect(main.querySelector('.neo-recorded-duration').textContent).toBe('請求至結果 13s')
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

it('numbers an unequal hunk on the new-file side so context after an insertion stays aligned', () => {
  const hunk = {
    oldStart: 10,
    oldLines: 2,
    newStart: 10,
    newLines: 3,
    lines: [
      { kind: 'add', text: 'x' },
      { kind: 'context', text: 'a' },
      { kind: 'context', text: 'b' },
    ],
  }
  expect(changeRows({ hunks: [hunk] })).toEqual([
    { kind: 'add', text: 'x', number: 10 },
    { kind: 'context', text: 'a', number: 11 },
    { kind: 'context', text: 'b', number: 12 },
  ])
  const deletion = {
    oldStart: 10,
    oldLines: 3,
    newStart: 10,
    newLines: 2,
    lines: [
      { kind: 'context', text: 'a' },
      { kind: 'delete', text: 'b' },
      { kind: 'context', text: 'c' },
    ],
  }
  expect(changeRows({ hunks: [deletion] })).toEqual([
    { kind: 'context', text: 'a', number: 10 },
    { kind: 'delete', text: 'b', number: 11 },
    { kind: 'context', text: 'c', number: 11 },
  ])
  // Equal-length hunks keep their existing numbers.
  expect(changeRows(change).map((row) => [row.kind, row.number])).toEqual([
    ['context', 7],
    ['delete', 8],
    ['add', 8],
    ['context', 9],
  ])
})

it('renders new-file line numbers in the inline diff after an inserted line', async () => {
  const shifted = {
    ...change,
    added: 1,
    deleted: 0,
    hunks: [
      {
        oldStart: 10,
        oldLines: 2,
        newStart: 10,
        newLines: 3,
        lines: [
          { kind: 'add', text: 'x' },
          { kind: 'context', text: 'a' },
          { kind: 'context', text: 'b' },
        ],
      },
    ],
  }
  const main = await render({ name: 'edit_workspace_file', args: { path: shifted.path }, change: shifted })
  const rows = [...main.querySelectorAll('.neo-recorded-diffrow')]
  expect(
    rows.map((row) => [
      row.dataset.kind,
      row.querySelector('.neo-recorded-diffnum').textContent,
      row.querySelector('code').textContent,
    ]),
  ).toEqual([
    ['add', '10', 'x'],
    ['context', '11', 'a'],
    ['context', '12', 'b'],
  ])
})

const crlfChange = {
  path: 'src/eol.txt',
  status: 'M',
  added: 2,
  deleted: 2,
  hunks: [
    {
      oldStart: 1,
      oldLines: 2,
      newStart: 1,
      newLines: 2,
      lines: [
        { kind: 'delete', text: 'a', marker: '␍␊' },
        { kind: 'delete', text: 'b', marker: '␍␊' },
        { kind: 'add', text: 'a', marker: '␊' },
        { kind: 'add', text: 'b', marker: '␊' },
      ],
    },
  ],
}
const trailingNewlineChange = {
  path: 'src/last.txt',
  status: 'M',
  added: 1,
  deleted: 1,
  hunks: [
    {
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 1,
      lines: [
        { kind: 'delete', text: 'last line' },
        { kind: 'add', text: 'last line', marker: '␊' },
      ],
    },
  ],
}

it('carries optional EOL markers on display rows and leaves ordinary rows unchanged', () => {
  expect(changeRows(crlfChange)).toEqual([
    { kind: 'delete', text: 'a', number: 1, marker: '␍␊' },
    { kind: 'delete', text: 'b', number: 1, marker: '␍␊' },
    { kind: 'add', text: 'a', number: 1, marker: '␊' },
    { kind: 'add', text: 'b', number: 2, marker: '␊' },
  ])
  expect(changeRows(trailingNewlineChange)).toEqual([
    { kind: 'delete', text: 'last line', number: 1 },
    { kind: 'add', text: 'last line', number: 1, marker: '␊' },
  ])
  for (const row of changeRows(change)) expect('marker' in row).toBe(false)
})

it('renders EOL markers for CRLF and newline-only changes without altering plain diff text', async () => {
  const crlf = await render({ name: 'edit_workspace_file', args: { path: crlfChange.path }, change: crlfChange })
  const crlfRows = [...crlf.querySelectorAll('.neo-recorded-diffrow')]
  expect(
    crlfRows.map((row) => [
      row.dataset.kind,
      row.querySelector('.neo-recorded-diffnum').textContent,
      row.querySelector('code').textContent,
      row.querySelector('.neo-recorded-diffmarker')?.textContent,
    ]),
  ).toEqual([
    ['delete', '1', 'a␍␊', '␍␊'],
    ['delete', '1', 'b␍␊', '␍␊'],
    ['add', '1', 'a␊', '␊'],
    ['add', '2', 'b␊', '␊'],
  ])
  const trailing = await render({
    name: 'edit_workspace_file',
    args: { path: trailingNewlineChange.path },
    change: trailingNewlineChange,
  })
  const trailingRows = [...trailing.querySelectorAll('.neo-recorded-diffrow')]
  expect(
    trailingRows.map((row) => [
      row.dataset.kind,
      row.querySelector('code').textContent,
      row.querySelector('.neo-recorded-diffmarker')?.textContent ?? null,
    ]),
  ).toEqual([
    ['delete', 'last line', null],
    ['add', 'last line␊', '␊'],
  ])
  // Ordinary diffs keep the plain text and add no marker decorations.
  const plain = await render({ name: 'edit_workspace_file', args: { path: change.path }, change })
  expect(plain.querySelector('.neo-recorded-diffmarker')).toBeNull()
  expect(
    [...plain.querySelectorAll('.neo-recorded-diffrow code')].map((code) => code.textContent),
  ).toEqual(['a', 'b', 'x', 'c'])
})

it('copies a plain unified diff without EOL display markers', async () => {
  const expected =
    '--- a/src/eol.txt\n+++ b/src/eol.txt\n@@ -1,2 +1,2 @@\n-a\n-b\n+a\n+b\n'
  expect(changeText(crlfChange)).toBe(expected)
  expect(changeText(crlfChange)).not.toMatch(/[␍␊]/)
  expect(changeText(trailingNewlineChange)).toBe(
    '--- a/src/last.txt\n+++ b/src/last.txt\n@@ -1,1 +1,1 @@\n-last line\n+last line\n',
  )
  expect(changeText(trailingNewlineChange)).not.toMatch(/[␍␊]/)

  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const main = await render({ name: 'edit_workspace_file', args: { path: crlfChange.path }, change: crlfChange })
  const button = main.querySelector('[aria-label="複製差異"]')
  await act(async () => button.click())
  expect(writeText).toHaveBeenCalledTimes(1)
  expect(writeText).toHaveBeenCalledWith(expected)
  expect(writeText.mock.calls[0][0]).not.toMatch(/[␍␊]/)
})

const runningJobId = 'c'.repeat(32)
const runningOutput = JSON.stringify({
  status: 'running',
  jobId: runningJobId,
  timeoutMs: 120000,
  exitCode: null,
  stdout: 'building...\n',
  stderr: '',
  truncated: false,
  note: 'Command is still running as a background job.',
})

it('marks a running background command result on the tool row without an error', () => {
  const request = displayRecord({
    revision: 1,
    fact: {
      type: 'tool/request',
      inputId: 'i',
      start: 2,
      text: '',
      calls: [{ id: 'c', name: 'run_local_command', argumentsJson: JSON.stringify({ command: 'slow-build' }) }],
    },
  })
  const result = displayRecord({
    revision: 2,
    fact: { type: 'tool/result', inputId: 'i', start: 2, request: 1, callId: 'c', content: runningOutput },
  })
  const [row] = timelineRows([request, result])
  expect(row).toMatchObject({
    kind: 'tool',
    name: 'run_local_command',
    resultReceived: true,
    waitState: 'running',
    output: result.fact.outputPreview,
  })
  expect(row.isError).toBeFalsy()
})

it('keeps ordinary command outcomes out of the running state', () => {
  const request = displayRecord({
    revision: 1,
    fact: {
      type: 'tool/request',
      inputId: 'i',
      start: 2,
      text: '',
      calls: [{ id: 'c', name: 'run_local_command', argumentsJson: JSON.stringify({ command: 'task' }) }],
    },
  })
  const rowFor = (content, errorCode) =>
    timelineRows([
      request,
      displayRecord({
        revision: 2,
        fact: {
          type: 'tool/result',
          inputId: 'i',
          start: 2,
          request: 1,
          callId: 'c',
          content,
          ...(errorCode && { errorCode }),
        },
      }),
    ]).find((row) => row.kind === 'tool')
  const success = rowFor(JSON.stringify({ exitCode: 0, stdout: 'ok\n', stderr: '', truncated: false }))
  expect(success).toMatchObject({ resultReceived: true })
  expect(success.waitState).toBeUndefined()
  expect(success.isError).toBeFalsy()
  const failed = rowFor(JSON.stringify({ exitCode: 1, stdout: '', stderr: 'bad\n', truncated: false }), 'COMMAND_FAILED')
  expect(failed).toMatchObject({ isError: true })
  expect(failed.waitState).toBeUndefined()
  const timedOut = rowFor(
    JSON.stringify({ status: 'timed-out', exitCode: null, stdout: '', stderr: '', truncated: false }),
    'TOOL_TIMEOUT',
  )
  expect(timedOut).toMatchObject({ waitState: 'timed-out' })
  expect(timedOut.isError).toBeFalsy()
  const cancelled = rowFor(
    JSON.stringify({ status: 'cancelled', exitCode: null, stdout: '', stderr: '', truncated: false }),
    'TOOL_CANCELLED',
  )
  expect(cancelled).toMatchObject({ waitState: 'cancelled' })
  expect(cancelled.isError).toBeFalsy()
  const stopped = rowFor(
    JSON.stringify({ status: 'stopped', exitCode: null, stdout: '', stderr: '', truncated: false }),
    'COMMAND_STOPPED',
  )
  expect(stopped).toMatchObject({ isError: true })
  expect(stopped.waitState).toBeUndefined()
})

it('resolves row states without ever turning a running result into success', () => {
  expect(toolRowState({ resultReceived: true, running: true })).toBe('running')
  expect(toolRowState({ resultReceived: true })).toBe('success')
  expect(toolRowState({ resultReceived: true, isError: true })).toBe('failed')
  expect(toolRowState({ resultReceived: true, isError: true, running: true })).toBe('failed')
  expect(toolRowState({ resultReceived: true, waitState: 'timed-out', running: true })).toBe('timed-out')
  expect(toolRowState({ resultReceived: true, waitState: 'cancelled' })).toBe('cancelled')
  expect(toolRowState({ meta: { notDispatched: true }, resultReceived: true, running: true })).toBe('disabled')
  expect(toolRowState({ meta: { closed: true }, running: true })).toBe('interrupted')
  expect(toolRowState({ meta: { awaiting: true } })).toBe('pending')
  expect(toolRowState({})).toBe('waiting')
})

it('renders a promoted background command as a receipt-time record with a clock, job id and partial output', async () => {
  const main = await render({ name: 'run_local_command', args: { command: 'slow-build' }, output: runningOutput })
  const tool = main.querySelector('.neo-recorded-tool')
  expect(tool.dataset.toolState).toBe('running')
  const status = main.querySelector('.neo-recorded-status')
  expect(status.textContent).toBe('已轉入背景')
  expect(status.textContent).not.toContain('已完成')
  expect(status.textContent).not.toContain('背景執行中')
  expect(status.querySelector('svg.lucide-clock3')).toBeTruthy()
  expect(status.querySelector('svg.lucide-check')).toBeNull()
  const shell = main.querySelector('.neo-recorded-shell')
  expect(shell.querySelector('.neo-recorded-shell-state').textContent).toBe('已轉入背景')
  expect(shell.querySelector('.neo-recorded-shell-state svg.lucide-check')).toBeNull()
  expect(shell.querySelector('.neo-recorded-shell-state svg.lucide-clock3')).toBeTruthy()
  expect(shell.querySelector('.neo-recorded-shell-exit')).toBeNull()
  expect(shell.querySelector('[aria-label="標準輸出"]').textContent).toBe('building...\n')
  const footer = shell.querySelector('.neo-recorded-shell-foot')
  expect(footer.textContent).toContain(runningJobId)
  expect(footer.textContent).toContain('收到結果當時已轉入背景')
  expect(footer.textContent).toContain('部分輸出')
  expect(footer.textContent).toContain('最新狀態不會在此更新')
  expect(footer.textContent).not.toContain('已完成')
  expect(footer.textContent).not.toContain('仍在')
  expect(footer.textContent).not.toContain('背景執行中')
  const raw = main.querySelector('details.neo-recorded-raw')
  await act(async () => {
    raw.open = true
    raw.dispatchEvent(new dom.window.Event('toggle'))
  })
  expect([...raw.querySelectorAll('small')].map((label) => label.textContent)).toEqual(['工具參數', '結果'])
})

it('shows a promoted background command without receipt-time output as a historical record rather than running or completed', async () => {
  const jobId = 'd'.repeat(32)
  const output = JSON.stringify({
    status: 'running',
    jobId,
    exitCode: null,
    stdout: '',
    stderr: '',
    truncated: false,
  })
  const main = await render({ name: 'run_local_command', args: { command: 'quiet-task' }, output })
  expect(main.querySelector('.neo-recorded-tool').dataset.toolState).toBe('running')
  const status = main.querySelector('.neo-recorded-status').textContent
  expect(status).toBe('已轉入背景')
  expect(status).not.toContain('已完成')
  expect(status).not.toContain('背景執行中')
  const shell = main.querySelector('.neo-recorded-shell')
  expect(shell.querySelector('.neo-recorded-shell-output')).toBeNull()
  expect(shell.querySelector('.neo-recorded-shell-empty').textContent).toBe('當時尚未收到輸出')
  expect(shell.querySelector('.neo-recorded-shell-exit')).toBeNull()
  const footer = shell.querySelector('.neo-recorded-shell-foot').textContent
  expect(footer).toContain(jobId)
  expect(footer).toContain('收到結果當時已轉入背景')
  expect(footer).toContain('當時尚未收到輸出')
  expect(footer).toContain('最新狀態不會在此更新')
  expect(footer).not.toContain('仍在')
  expect(footer).not.toContain('已完成')
  expect(shell.querySelector('.neo-recorded-shell-state').textContent).toBe('已轉入背景')
})

it('shows the individual program actions even with a long local receipt and leaves raw data closed', async () => {
  const program = programActivity(JSON.stringify({
    registry: true, type: 'ptc/run', version: 1, status: 'completed', value: '4 tests',
    calls: [
      { tool: 'read_file', args: { path: 'src/price.ts' }, outcome: { kind: 'success', value: 'omit private file' } },
      { tool: 'edit_workspace_file', args: { path: 'src/price.ts', oldText: 'sensitive' }, outcome: { kind: 'denied' } },
      { tool: 'run_command', args: { command: 'node --test' }, outcome: { kind: 'success', value: { exitCode: 1 } } },
    ],
  }))
  expect(program.issues).toBe(2)
  expect(JSON.stringify(program)).not.toMatch(/omit private|sensitive/)
  const main = await render({ name: 'run_code', envelope: { truncated: true, program }, output: 'raw ledger' })
  expect(main.querySelectorAll('.neo-program-activity li')).toHaveLength(3)
  expect(main.querySelector('[data-status="success"]').textContent).toContain('src/price.ts')
  expect(main.querySelector('[data-status="denied"]').textContent).toContain('已拒絕')
  expect(main.querySelector('[data-status="failed"]').textContent).toContain('node --test')
  expect(main.querySelector('.neo-recorded-status').textContent).toContain('部分未完成')
  expect(main.querySelector('.neo-tool-preview pre').textContent).toBe('4 tests')
  expect(main.querySelector('.neo-recorded-raw').open).toBe(false)
  expect(main.textContent).not.toContain('raw ledger')
})

it('displays the recorded inner outcome instead of inferring execution from broker start', () => {
  const data = programActivity(JSON.stringify({
    registry:true,type:'ptc/run',version:1,status:'completed',
    calls:[
      {tool:'edit_workspace_file', started:true, notStarted:true, outcome:{kind:'abandoned'}},
      {tool:'run_command', outcome:{kind:'success', value:{status:'completed',exitCode:null,signal:'SIGTERM'}}},
      {tool:'run_command', outcomeUnknown:true, outcome:{kind:'error'}},
      {tool:'run_local_command', outcome:{kind:'success',value:{status:'running',jobId:'in-progress'}}},
    ],
  }))
  expect(data.rows.map(r => r.state)).toEqual(['disabled','failed','unknown','running'])
})

it('keeps a cancelled goal read undispatched even when its PTC handler had already started', async () => {
  const program = programActivity(JSON.stringify({
    registry: true, type: 'ptc/run', version: 1, status: 'cancelled', reason: 'cancelled',
    calls: [
      { tool: 'update_goal', started: true, outcome: { kind: 'success', value: { status: 'complete' } } },
      { tool: 'get_goal', dispatched: true, handlerInvoked: true, started: true, notStarted: true,
        outcome: { kind: 'abandoned' }, errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH' },
    ],
  }))
  const main = await render({ name: 'run_code', waitState: 'cancelled', envelope: { program } })
  expect(main.querySelector('.neo-recorded-status').textContent).toContain('已取消')
  const states = [...main.querySelectorAll('.neo-program-state')].map(node => node.textContent)
  expect(states).toEqual(['已完成', '未派送'])
})

it('bounds long activity lists, preserving both ends and all failure counts', () => {
  const program = programActivity(JSON.stringify({
    registry: true, type: 'ptc/run', version: 1, status: 'failed', error: { message: 'stopped' },
    calls: Array.from({ length: 64 }, (_, i) => ({
      tool: 'read_file', args: { path: String(i) }, outcome: { kind: i === 23 ? 'error' : 'success' },
    })),
  }))
  expect(program).toMatchObject({ issues: 1, total: 64, text: 'stopped' })
  expect(program.rows).toHaveLength(40)
  expect(program.rows[0].detail).toBe('0')
  expect(program.rows.at(-1).detail).toBe('63')
  expect(programActivity('{"type":"ptc/run","version":1,"status":"completed","calls":[]}')).toBeUndefined()
})

it.each([
  ['wait_agent', 'TEAMMATE_ABORTED', 'cancelled', '已取消'],
  ['run_code', 'PTC_RUN_CANCELLED', 'cancelled', '已取消'],
  ['run_code', 'PTC_RUN_TIMEOUT', 'timed-out', '等待逾時'],
  ['run_code', 'PTC_RUN_FAILED', 'failed', '執行失敗'],
])('shows the recorded %s outcome for %s', async (name, errorCode, state, label) => {
  const request = displayRecord({
    revision: 3,
    fact: { type: 'tool/request', inputId: 'i', start: 2, text: '', calls: [{ id: 'a', name, argumentsJson: '{}' }] },
  })
  const content = JSON.stringify({
    type: 'ptc/run', version: 1, registry: true,
    status: state === 'failed' ? 'failed' : 'cancelled',
    reason: state === 'timed-out' ? 'timeout' : 'cancelled',
    calls: [
      { tool: 'wait_agent', started: true, outcome: { kind: 'abandoned' } },
      { tool: 'edit_workspace_file', started: true, outcome: { kind: 'abandoned' } },
      { tool: 'wait_agent', started: false, outcome: { kind: 'abandoned' } },
    ],
  })
  const result = displayRecord({
    revision: 4,
    fact: { type: 'tool/result', inputId: 'i', start: 2, request: 3, callId: 'a', errorCode, content },
  })
  if (name === 'run_code') result.program = programActivity(content)
  const row = timelineRows([request, result]).find((entry) => entry.kind === 'tool')
  expect(row.errorCode).toBe(errorCode)
  const main = await render({ ...row, envelope: { program: row.program } })
  expect(main.querySelector('.neo-recorded-tool').dataset.toolState).toBe(state)
  expect(main.querySelector('.neo-recorded-status').textContent).toContain(label)
  if (state === 'cancelled') expect(main.textContent).not.toContain('錯誤詳情')
  if (name === 'run_code') {
    expect(row.program.rows.map((step) => step.state)).toEqual([
      state === 'failed' ? 'unknown' : state, 'unknown', 'disabled',
    ])
  }
})

it('projects only app identity, action and status for nested Computer Use steps', () => {
  const program = programActivity(JSON.stringify({
    registry: true, type: 'ptc/run', version: 1, status: 'completed', value: 'ok',
    calls: [
      { tool:'cua_observe', args:{action:'getApp',selector:'private selector'},
        outcome:{kind:'success',value:{appHandle:'a',name:'Editor',appId:'private path'}} },
      { tool:'cua_control', args:{action:'typeText',appHandle:'a',text:'private input'}, outcome:{kind:'denied'} },
      { tool:'cua_observe', args:{action:'findApps',query:'private query'}, outcome:{kind:'success',value:[]} },
    ],
  }))
  expect(JSON.stringify(program.rows)).not.toContain('private')
  expect(program.rows[0].computer).toEqual({tool:'cua_observe',action:'getApp',handle:'a',name:'Editor'})
  expect(program.rows[1]).toMatchObject({state:'denied',computer:{action:'typeText',handle:'a'}})
})

it('retains the exit code when opening a failed PTC call from an earlier build', () => {
  const record = message => JSON.stringify({
    type:'ptc/run',version:1,registry:true,status:'failed',
    calls:[{tool:'run_local_command',outcome:{kind:'error',error:{code:'tool-error',message}}}],
  })
  const old = programActivity(record('COMMAND_FAILED: {"exitCode":3221225477,"stderr":"older failure"}'))
  expect(old.rows[0]).toMatchObject({ state:'failed', exit:3221225477 })
  expect(programActivity(record('COMMAND_FAILED: {"exitCode":1')).rows[0]).not.toHaveProperty('exit')
})
