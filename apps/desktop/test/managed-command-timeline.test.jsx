import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { managedCommandTool } from '../../../packages/managed-command/src/index.mjs'
import { displayRecord } from '../src/records.mjs'
import { timelineRows } from '../src/view.mjs'
import { ToolActivity, toolLabel } from '../src/RecordedTool.jsx'

let temp, options
beforeAll(async () => {
  const base = await realpath(os.tmpdir())
  temp = await mkdtemp(path.join(base, 'neo-managed-timeline-'))
  const workspace = path.join(temp, 'work')
  await mkdir(workspace)
  await writeFile(
    path.join(workspace, 'fixture-seven.mjs'),
    'console.log("seven-out"); console.error("seven-err"); process.exit(7)',
  )
  await writeFile(
    path.join(workspace, 'fixture-zero.mjs'),
    'console.log("zero-out"); console.error("zero-err"); process.exit(0)',
  )
  const identity = await stat(workspace, { bigint: true })
  options = {
    workspace,
    identity: { dev: identity.dev, ino: identity.ino },
    env: { ...process.env, PATH: process.env.PATH },
  }
})
afterAll(async () => {
  await rm(temp, { recursive: true, force: true })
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

function toolRow(output, command) {
  const request = displayRecord({
    revision: 1,
    fact: {
      type: 'tool/request',
      inputId: 'i',
      start: 2,
      text: '',
      calls: [{ id: 'c', name: 'run_command', argumentsJson: JSON.stringify({ command, timeoutMs: 30000 }) }],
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
      content: output.content,
      ...(output.errorCode && { errorCode: output.errorCode }),
    },
  })
  return timelineRows([request, result]).find((row) => row.kind === 'tool')
}

function restoredRow(content, command) {
  return timelineRows(
    [
      {
        revision: 1,
        fact: {
          type: 'tool/request',
          inputId: 'restored',
          start: 2,
          text: '',
          calls: [{ id: 'c', name: 'run_command', argumentsJson: JSON.stringify({ command, timeoutMs: 30000 }) }],
        },
      },
      {
        revision: 2,
        fact: {
          type: 'tool/result',
          inputId: 'restored',
          start: 2,
          request: 1,
          callId: 'c',
          content,
        },
      },
    ].map((record) => displayRecord(record)),
  ).find((row) => row.kind === 'tool')
}

function signalSpawn(signal) {
  return () => {
    const child = new EventEmitter()
    child.pid = 2147483646
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => true
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from('signal-out\n'))
      child.stderr.emit('data', Buffer.from('killed-err\n'))
      child.emit('exit', null, signal)
      child.emit('close', null, signal)
    })
    return child
  }
}

const displayReceipt = (overrides = {}) => ({
  status: 'completed',
  exitCode: 0,
  signal: null,
  timedOut: false,
  cancelled: false,
  durationMs: 4,
  cwd: 'C:\\work',
  stdout: '',
  stderr: '',
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutBytes: 0,
  stderrBytes: 0,
  cleanupConfirmed: null,
  timeoutMs: 120000,
  authority: 'host-user',
  sandbox: false,
  ...overrides,
})

it(
  'records a real run_command nonzero exit as an error and renders it as a failed shell transcript, not completed',
  async () => {
    const output = await managedCommandTool(options).execute(
      { command: 'node fixture-seven.mjs', timeoutMs: 30000 },
      { signal: new AbortController().signal },
    )
    expect('errorCode' in output).toBe(false)
    expect(output.outcomeUnknown).toBeUndefined()
    expect(JSON.parse(output.content)).toMatchObject({ status: 'completed', exitCode: 7 })
    const row = toolRow(output, 'node fixture-seven.mjs')
    expect(row).toMatchObject({
      name: 'run_command',
      resultReceived: true,
      isError: true,
    })
    expect(row.errorCode).toBeUndefined()
    expect(row.output).toBe(output.content)
    expect(toolLabel('run_command')).toBe('執行終端指令')
    const main = await render(row)
    const tool = main.querySelector('.neo-recorded-tool')
    expect(tool.dataset.toolState).toBe('failed')
    const status = main.querySelector('.neo-recorded-status')
    expect(status.textContent).toContain('執行失敗')
    expect(status.textContent).toContain('結束碼 7')
    expect(status.textContent).not.toContain('已完成')
    expect(main.querySelector('.neo-recorded-name').textContent).toBe('執行終端指令node fixture-seven.mjs')
    const shell = main.querySelector('.neo-recorded-shell')
    expect(shell).not.toBeNull()
    expect(shell.querySelector('.neo-recorded-shell-exit').textContent).toBe('結束碼 7')
    expect(shell.querySelector('.neo-recorded-shell-command').textContent).toBe('$ node fixture-seven.mjs')
    expect(shell.querySelector('[aria-label="標準輸出"]').textContent).toContain('seven-out')
    expect(shell.querySelector('[aria-label="標準錯誤"]').textContent).toContain('seven-err')
    expect(shell.querySelector('.neo-recorded-shell-state').textContent).toBe('執行失敗')
    expect(shell.querySelector('.neo-recorded-shell-empty')).toBeNull()
  },
  30000,
)

it(
  'keeps a real run_command zero exit completed with exit code 0 and its output',
  async () => {
    const output = await managedCommandTool(options).execute(
      { command: 'node fixture-zero.mjs', timeoutMs: 30000 },
      { signal: new AbortController().signal },
    )
    expect(output.errorCode).toBeUndefined()
    expect('errorCode' in output).toBe(false)
    const row = toolRow(output, 'node fixture-zero.mjs')
    expect(row.isError).toBeFalsy()
    const main = await render(row)
    expect(main.querySelector('.neo-recorded-tool').dataset.toolState).toBe('success')
    const status = main.querySelector('.neo-recorded-status')
    expect(status.textContent).toContain('已完成')
    expect(status.textContent).toContain('結束碼 0')
    expect(status.textContent).not.toContain('執行失敗')
    const shell = main.querySelector('.neo-recorded-shell')
    expect(shell.querySelector('.neo-recorded-shell-exit').textContent).toBe('結束碼 0')
    expect(shell.querySelector('.neo-recorded-shell-command').textContent).toBe('$ node fixture-zero.mjs')
    expect(shell.querySelector('[aria-label="標準輸出"]').textContent).toContain('zero-out')
    expect(shell.querySelector('[aria-label="標準錯誤"]').textContent).toContain('zero-err')
    expect(shell.querySelector('.neo-recorded-shell-state').textContent).toBe('已完成')
    expect(shell.querySelector('.neo-recorded-shell-state').textContent).not.toContain('執行失敗')
  },
  30000,
)

it('shows the complete recorded run_command command and managed stream truncation', async () => {
  const command = 'Write-Output "first"\nGet-ChildItem'
  const receipt = displayReceipt({ stdout: 'A'.repeat(32768), stdoutTruncated: true, stdoutBytes: 33000 })
  const main = await render({
    name: 'run_command',
    args: { command },
    resultReceived: true,
    output: JSON.stringify(receipt),
  })
  expect(main.querySelector('.neo-recorded-name strong').textContent).toBe('Write-Output "first"')
  expect(main.querySelector('.neo-recorded-tool').dataset.toolState).toBe('success')
  const status = main.querySelector('.neo-recorded-status')
  expect(status.textContent).toContain('結束碼 0')
  expect(status.textContent).toContain('節錄')
  expect(status.textContent).toContain('已完成')
  const shell = main.querySelector('.neo-recorded-shell')
  expect(shell.querySelector('.neo-recorded-shell-command').textContent).toBe('$ ' + command)
  expect(shell.querySelector('.neo-recorded-shell-exit').textContent).toBe('結束碼 0')
  expect(shell.querySelector('[aria-label="標準輸出"]').textContent).toBe('A'.repeat(32768))
  expect(shell.querySelector('.neo-recorded-shell-foot').textContent).toContain(' · 節錄')
})

it('falls back to the recorded run_command summary when the argument preview was cut', async () => {
  const main = await render({
    name: 'run_command',
    args: '{"command":"Write-Output \\"hi\\"","timeou…',
    summary: 'Write-Output "hi"',
    isError: true,
    output: 'COMMAND_FAILED · ' + JSON.stringify(displayReceipt({ exitCode: 7 })),
  })
  expect(main.querySelector('.neo-recorded-name strong').textContent).toBe('Write-Output "hi"')
  expect(main.querySelector('.neo-recorded-tool').dataset.toolState).toBe('failed')
  const shell = main.querySelector('.neo-recorded-shell')
  const shown = shell.querySelector('.neo-recorded-shell-command')
  expect(shown.textContent).toBe('Write-Output "hi"')
  expect(shown.getAttribute('data-command-complete')).toBe('false')
  expect(shell.querySelector('.neo-recorded-shell-command-note').textContent).toContain('非完整指令')
  expect(shell.querySelector('.neo-recorded-shell-exit').textContent).toBe('結束碼 7')
  expect(main.querySelector('.neo-recorded-status').textContent).toContain('結束碼 7')
  expect(shell.textContent).not.toContain('{"command"')
})

it('derives failure from recorded managed receipts even without a recorded errorCode', async () => {
  for (const receipt of [
    displayReceipt({ exitCode: 7 }),
    displayReceipt({ status: 'failed', exitCode: null, stderr: 'boom', stderrBytes: 4 }),
    displayReceipt({ status: 'spawn-failed', exitCode: null }),
    displayReceipt({ exitCode: null, signal: 'SIGKILL', stdout: 'partial', stdoutBytes: 7 }),
    displayReceipt({ exitCode: null, signal: null }),
  ]) {
    const main = await render({
      name: 'run_command',
      args: { command: 'old-record' },
      resultReceived: true,
      output: JSON.stringify(receipt),
    })
    expect(main.querySelector('.neo-recorded-tool').dataset.toolState).toBe('failed')
    const status = main.querySelector('.neo-recorded-status')
    expect(status.textContent).toContain('執行失敗')
    expect(status.textContent).not.toContain('已完成')
    const shell = main.querySelector('.neo-recorded-shell')
    if (typeof receipt.exitCode === 'number') {
      expect(shell.querySelector('.neo-recorded-shell-exit').textContent).toBe('結束碼 ' + receipt.exitCode)
    } else {
      const exit = shell.querySelector('.neo-recorded-shell-exit').textContent
      expect(exit).toContain('結束碼 未知')
      expect(status.textContent).toContain('結束碼 未知')
      if (receipt.signal) {
        expect(exit).toContain(receipt.signal)
        expect(status.textContent).toContain(receipt.signal)
      } else {
        expect(exit).not.toContain(' · ')
      }
    }
  }
})

it('marks a real managed receipt terminated by signal as failed in live and restored rows', async () => {
  const output = await managedCommandTool({ ...options, spawnImpl: signalSpawn('SIGKILL') }).execute(
    { command: 'fake-signal.mjs', timeoutMs: 30000 },
    { signal: new AbortController().signal },
  )
  expect('errorCode' in output).toBe(false)
  expect(output.outcomeUnknown).toBeUndefined()
  const receipt = JSON.parse(output.content)
  expect(receipt).toMatchObject({
    status: 'completed',
    exitCode: null,
    signal: 'SIGKILL',
    timedOut: false,
    cancelled: false,
    stdout: 'signal-out\n',
    stderr: 'killed-err\n',
  })
  expect(receipt).not.toHaveProperty('errorCode')
  const live = toolRow(output, 'fake-signal.mjs')
  const restored = restoredRow(output.content, 'fake-signal.mjs')
  for (const [kind, row] of [
    ['live', live],
    ['restored', restored],
  ]) {
    expect(row, kind).toMatchObject({
      name: 'run_command',
      resultReceived: true,
      isError: true,
      output: output.content,
    })
    expect(row.errorCode, kind).toBeUndefined()
    expect(row.waitState, kind).toBeUndefined()
    const main = await render(row)
    expect(main.querySelector('.neo-recorded-tool').dataset.toolState, kind).toBe('failed')
    const status = main.querySelector('.neo-recorded-status')
    expect(status.textContent, kind).toContain('執行失敗')
    expect(status.textContent, kind).toContain('結束碼 未知')
    expect(status.textContent, kind).toContain('SIGKILL')
    expect(status.textContent, kind).not.toContain('已完成')
    const shell = main.querySelector('.neo-recorded-shell')
    expect(shell, kind).not.toBeNull()
    expect(shell.querySelector('.neo-recorded-shell-exit').textContent, kind).toBe('結束碼 未知 · SIGKILL')
    expect(shell.querySelector('.neo-recorded-shell-command').textContent, kind).toBe('$ fake-signal.mjs')
    expect(shell.querySelector('[aria-label="標準輸出"]').textContent, kind).toBe('signal-out\n')
    expect(shell.querySelector('[aria-label="標準錯誤"]').textContent, kind).toBe('killed-err\n')
    expect(shell.querySelector('.neo-recorded-shell-state').textContent, kind).toBe('執行失敗')
    expect(shell.querySelector('.neo-recorded-shell-state').textContent, kind).not.toContain('已完成')
  }
})

it('projects restored run_command facts from their receipt without changing the recorded output', () => {
  const failedReceipt = JSON.stringify(displayReceipt({ exitCode: 1, stdout: 'F', stderr: 'E' }))
  const succeededReceipt = JSON.stringify(displayReceipt({ exitCode: 0, stdout: 'ok\n' }))
  const timedOutReceipt = JSON.stringify(displayReceipt({ status: 'timed-out', exitCode: 1, errorCode: 'COMMAND_TIMEOUT' }))
  const rows = timelineRows([
    {
      revision: 1,
      fact: {
        type: 'tool/request',
        inputId: 'restored',
        start: 2,
        text: '',
        calls: [
          { id: 'failed', name: 'run_command', argumentsJson: '{"command":"exit 1"}' },
          { id: 'succeeded', name: 'run_command', argumentsJson: '{"command":"echo ok"}' },
          { id: 'timed-out', name: 'run_command', argumentsJson: '{"command":"slow"}' },
        ],
      },
    },
    {
      revision: 2,
      fact: {
        type: 'tool/result',
        inputId: 'restored',
        start: 2,
        request: 1,
        callId: 'failed',
        content: failedReceipt,
      },
    },
    {
      revision: 3,
      fact: {
        type: 'tool/result',
        inputId: 'restored',
        start: 2,
        request: 1,
        callId: 'succeeded',
        content: succeededReceipt,
      },
    },
    {
      revision: 4,
      fact: {
        type: 'tool/result',
        inputId: 'restored',
        start: 2,
        request: 1,
        callId: 'timed-out',
        content: timedOutReceipt,
        errorCode: 'COMMAND_TIMEOUT',
      },
    },
  ].map((record) => displayRecord(record)))
  const failed = rows.find((row) => row.id === 'tool:1:failed')
  expect(failed).toMatchObject({ name: 'run_command', resultReceived: true, isError: true, output: failedReceipt })
  expect(failed.errorCode).toBeUndefined()
  expect(failed.waitState).toBeUndefined()
  const succeeded = rows.find((row) => row.id === 'tool:1:succeeded')
  expect(succeeded).toMatchObject({ name: 'run_command', resultReceived: true, output: succeededReceipt })
  expect(succeeded.isError).toBeFalsy()
  expect(succeeded.waitState).toBeUndefined()
  const timedOut = rows.find((row) => row.id === 'tool:1:timed-out')
  expect(timedOut).toMatchObject({ name: 'run_command', waitState: 'timed-out', errorCode: 'COMMAND_TIMEOUT' })
  expect(timedOut.isError).toBeFalsy()
})
