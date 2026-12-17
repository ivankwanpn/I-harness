import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { displayRecord } from '../src/records.mjs'
import { timelineRows } from '../src/view.mjs'
import { ToolActivity, recordedCommand, toolLabel } from '../src/RecordedTool.jsx'

function request(name, args, text = JSON.stringify(args)) {
  return displayRecord({
    revision: 1,
    fact: {
      type: 'tool/request',
      inputId: 'i',
      start: 2,
      text: '',
      calls: [{ id: 'c', name, argumentsJson: text }],
    },
  })
}

it('records a readable summary from the command before preview truncation', () => {
  const record = request('run_local_command', { command: 'git status' })
  expect(record.fact.calls[0].summary).toBe('git status')
  expect(timelineRows([record])[0]).toMatchObject({ name: 'run_local_command', summary: 'git status' })
})

it('prefers a description, keeps the first non-empty line and bounds the text', () => {
  expect(request('run_local_command', { description: ' List files ', command: 'ls' }).fact.calls[0].summary).toBe(
    'List files',
  )
  expect(
    request('run_local_command', { command: '\n  Write-Output   "a"\r\n  Get-ChildItem\n' }).fact.calls[0].summary,
  ).toBe('Write-Output "a"')
  const long = request('run_local_command', { command: 'x'.repeat(300) }).fact.calls[0].summary
  expect(long).toBe('x'.repeat(159) + '…')
  expect(long.length).toBe(160)
})

it('keeps the summary when the argument preview itself is truncated', () => {
  const command = 'Write-Output "' + 'y'.repeat(6000) + '"\nGet-ChildItem'
  const call = request('run_local_command', { command }).fact.calls[0]
  expect(call.argumentsPreview.endsWith('…')).toBe(true)
  expect(() => JSON.parse(call.argumentsPreview)).toThrow()
  expect(call.summary.length).toBe(160)
  expect(call.summary.startsWith('Write-Output "')).toBe(true)
  expect(call.summary.endsWith('…')).toBe(true)
})

it('omits the summary for calls without a description or command and for invalid arguments', () => {
  const read = request('read_file', { path: 'src/a.ts' })
  expect('summary' in read.fact.calls[0]).toBe(false)
  expect('summary' in timelineRows([read])[0]).toBe(false)
  const broken = request('run_local_command', null, '{"command":')
  expect('summary' in broken.fact.calls[0]).toBe(false)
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
  await act(async () => root.render(React.createElement(ToolActivity, { resultReceived: true, ...props })))
  return dom.window.document.querySelector('main')
}

it('shows the command after the tool label using the existing row markup', async () => {
  const main = await render({ name: 'run_local_command', args: { command: 'git status' } })
  const name = main.querySelector('.neo-recorded-name')
  expect(name.textContent).toBe(toolLabel('run_local_command') + 'git status')
  expect(name.querySelector('strong').getAttribute('title')).toBe('git status')
  expect(main.querySelector('.neo-recorded-status').textContent).toBe('已完成')
})

it('prefers the recorded summary when the previewed arguments cannot be parsed', async () => {
  const main = await render({
    name: 'run_local_command',
    args: '{"command":"Write-Output \\"hi\\"","timeou…',
    summary: 'Write-Output "hi"',
  })
  expect(main.querySelector('.neo-recorded-name').textContent).toBe(toolLabel('run_local_command') + 'Write-Output "hi"')
})

it('collapses a multi-line command to its first line and bounds long text', async () => {
  const main = await render({
    name: 'run_local_command',
    args: { command: '\n  Write-Output "a"\n  Get-ChildItem' },
  })
  expect(main.querySelector('.neo-recorded-name strong').textContent).toBe('Write-Output "a"')
  const long = 'z'.repeat(300)
  const second = await render({ name: 'start_project_shell', args: { command: long } })
  const strong = second.querySelector('.neo-recorded-name strong')
  expect(strong.textContent).toBe('z'.repeat(159) + '…')
  expect(second.querySelector('.neo-recorded-name').textContent).toBe(
    toolLabel('start_project_shell') + 'z'.repeat(159) + '…',
  )
})

it('leaves other tools and their argument summaries unchanged', async () => {
  const main = await render({ name: 'read_file', args: { path: 'src/a.ts' } })
  expect(main.querySelector('.neo-recorded-name').textContent).toBe(toolLabel('read_file') + 'src/a.ts')
  const plain = await render({ name: 'read_official_docs', args: { url: 'https://example.com' } })
  expect(plain.querySelector('.neo-recorded-name').textContent).toBe(toolLabel('read_official_docs'))
})

it('treats only parsed arguments with a command string as the full command', () => {
  expect(recordedCommand({ command: 'echo hi' }, 'short summary')).toEqual({ text: 'echo hi', complete: true })
  expect(recordedCommand({ command: 'echo hi', timeoutMs: 1000 }, undefined)).toEqual({
    text: 'echo hi',
    complete: true,
  })
  expect(recordedCommand('{"command":"Write-Output \\"hi\\"","timeou…', 'Write-Output "hi"')).toEqual({
    text: 'Write-Output "hi"',
    complete: false,
  })
  expect(recordedCommand({ path: 'src/a.ts' }, 'summary text')).toEqual({ text: 'summary text', complete: false })
  expect(recordedCommand(null, undefined)).toEqual({ text: '', complete: false })
})

it('shows the trusted summary instead of a cut argument preview and copies only that command text', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const command = 'Write-Output "' + 'y'.repeat(6000) + '"\nGet-ChildItem'
  const record = request('run_local_command', { command, timeoutMs: 120000 })
  const result = displayRecord({
    revision: 2,
    fact: {
      type: 'tool/result',
      inputId: 'i',
      start: 2,
      request: 1,
      callId: 'c',
      content: JSON.stringify({ exitCode: 0, stdout: 'STDOUT-ONLY\n', stderr: 'STDERR-ONLY\n', truncated: false }),
    },
  })
  const [row] = timelineRows([record, result])
  expect(typeof row.args).toBe('string')
  expect(row.args.startsWith('{"command":"Write-Output')).toBe(true)
  expect(row.args.endsWith('…')).toBe(true)
  expect(row.summary).toBe('Write-Output "' + 'y'.repeat(145) + '…')

  const main = await render({ ...row, expanded: true })
  const shell = main.querySelector('.neo-recorded-shell')
  expect(shell.textContent).not.toContain('{"command"')
  expect(shell.textContent).not.toContain(row.args)
  const shown = shell.querySelector('.neo-recorded-shell-command')
  expect(shown.textContent).toBe(row.summary)
  expect(shown.getAttribute('data-command-complete')).toBe('false')
  expect(shown.getAttribute('title')).toContain('非完整指令')
  expect(shell.querySelector('.neo-recorded-shell-command-note').textContent).toContain('非完整指令')
  expect(main.querySelector('.neo-recorded-name strong').textContent).toBe(row.summary)
  expect(main.querySelector('.neo-recorded-name strong').getAttribute('title')).toContain('非完整指令')
  // The cut preview stays available only behind the raw disclosure.
  expect(main.querySelector('details.neo-recorded-raw pre')).toBeNull()

  const button = shell.querySelector('[aria-label="複製指令"]')
  await act(async () => button.click())
  expect(writeText).toHaveBeenCalledTimes(1)
  expect(writeText).toHaveBeenCalledWith(row.summary)
  expect(writeText.mock.calls[0][0]).not.toContain('STDOUT-ONLY')
  expect(writeText.mock.calls[0][0]).not.toContain('STDERR-ONLY')
  expect(writeText.mock.calls[0][0]).not.toContain('{"command"')
})

it('never shows or copies a malformed fragment when no summary was recorded', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const main = await render({
    name: 'run_local_command',
    args: '{"command":"echo partial-fragment',
    expanded: true,
    output: JSON.stringify({ exitCode: 0, stdout: 'done\n', stderr: '', truncated: false }),
  })
  const shell = main.querySelector('.neo-recorded-shell')
  expect(shell.textContent).not.toContain('{"command"')
  expect(shell.textContent).not.toContain('partial-fragment')
  expect(shell.querySelector('.neo-recorded-shell-command').textContent).toBe('')
  expect(shell.querySelector('.neo-recorded-shell-command-note').textContent).toContain('完整指令')
  const button = shell.querySelector('[aria-label="複製指令"]')
  expect(button.disabled).toBe(true)
  await act(async () => button.click())
  expect(writeText).not.toHaveBeenCalled()
})

it('copies only the full parsed command and never stdout, stderr or the prompt', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const command = 'Write-Output "' + 'q'.repeat(300) + '"'
  const main = await render({
    name: 'run_local_command',
    args: { command },
    expanded: true,
    output: JSON.stringify({ exitCode: 0, stdout: 'STDOUT-ONLY\n', stderr: 'STDERR-ONLY\n', truncated: false }),
  })
  const shell = main.querySelector('.neo-recorded-shell')
  const shown = shell.querySelector('.neo-recorded-shell-command')
  expect(shown.textContent).toBe('$ ' + command)
  expect(shown.getAttribute('data-command-complete')).toBe('true')
  expect(shell.querySelector('.neo-recorded-shell-command-note')).toBeNull()
  const button = shell.querySelector('[aria-label="複製指令"]')
  await act(async () => button.click())
  expect(writeText).toHaveBeenCalledTimes(1)
  expect(writeText).toHaveBeenCalledWith(command)
  expect(writeText.mock.calls[0][0]).not.toContain('STDOUT-ONLY')
  expect(writeText.mock.calls[0][0]).not.toContain('STDERR-ONLY')
  expect(writeText.mock.calls[0][0].startsWith('$ ')).toBe(false)
})
