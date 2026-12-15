import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { displayRecord } from '../src/records.mjs'
import { timelineRows } from '../src/view.mjs'
import { ToolActivity, toolLabel } from '../src/RecordedTool.jsx'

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
