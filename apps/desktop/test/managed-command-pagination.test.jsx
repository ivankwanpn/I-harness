import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'
import { earlierPage, initialView, timelineRows } from '../src/view.mjs'
import { ToolActivity } from '../src/RecordedTool.jsx'

const sessionId = 'long-managed-commands'
const inputId = 'turn-tools'
const requestRevision = 3

const receipt = (overrides = {}) =>
  JSON.stringify({
    status: 'completed',
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    durationMs: 7,
    cwd: '/work',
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

const outputs = {
  lead: receipt({ stdout: 'lead\n', stdoutBytes: 5 }),
  nonzero: receipt({ exitCode: 1, stdout: 'nonzero-out\n', stderr: 'nonzero-err\n', stdoutBytes: 12, stderrBytes: 12 }),
  zero: receipt({ exitCode: 0, stdout: 'zero-out\n', stdoutBytes: 9 }),
  signal: receipt({ exitCode: null, signal: 'SIGKILL', stdout: 'signal-out\n', stderr: 'killed-err\n', stdoutBytes: 11, stderrBytes: 11 }),
  truncated: receipt({ stdout: 'short-tail\n', stdoutTruncated: true, stdoutBytes: 50000 }),
  long: receipt({ stdout: 'L'.repeat(5000), stdoutTruncated: true, stdoutBytes: 5000 }),
  final: receipt({ stdout: 'final\n', stdoutBytes: 6 }),
}

const calls = [
  ['lead', 'echo lead'],
  ['nonzero', 'exit 1'],
  ['zero', 'echo ok'],
  ['signal', 'sleep 100'],
  ['truncated', 'emit-short-tail'],
  ['long', 'emit-long-output'],
  ['final', 'echo final'],
]

async function seedJournal(workspace, home) {
  const ws = await localWorkspace(workspace, { home })
  try {
    await withResource(await ws.location(sessionId).writer(false), async (log) => {
      const append = (fact) => log.append({ ops: [{ kind: 'meta', patch: { neoTextFact: fact } }] })
      await append({ type: 'input/admitted', inputId, text: 'Run the managed commands.' })
      await append({ type: 'turn/start', inputId })
      await append({
        type: 'tool/request',
        inputId,
        start: 2,
        text: '',
        calls: calls.map(([id, command]) => ({
          id,
          name: 'run_command',
          argumentsJson: JSON.stringify({ command }),
        })),
      })
      for (const [callId] of calls)
        await append({
          type: 'tool/result',
          inputId,
          start: 2,
          request: requestRevision,
          callId,
          content: outputs[callId],
        })
      await append({ type: 'turn/end', inputId, start: 2, answer: 'All commands settled.' })
      // Revisions 12..68: nineteen complete filler turns. The newest 64
      // records are revisions 5..68, so every command result in the newest
      // page is separated from its request at revision 3 by the page boundary.
      for (let i = 0; i < 19; i++) {
        const fillerId = 'filler-' + i
        const start = log.records().length + 1
        await append({ type: 'input/admitted', inputId: fillerId, text: 'Filler turn ' + i })
        await append({ type: 'turn/start', inputId: fillerId })
        await append({ type: 'turn/end', inputId: fillerId, start, answer: 'Filler answer ' + i })
      }
      expect(log.records()).toHaveLength(69)
    })
  } finally {
    await ws.close?.().catch(() => {})
  }
}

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

async function render(row) {
  await act(async () =>
    root.render(
      React.createElement(ToolActivity, {
        resultReceived: true,
        expanded: true,
        // AttachmentTimeline carries the row's preview-truncation flag in envelope.
        ...(row.truncated === true && { envelope: { truncated: true } }),
        ...row,
      }),
    ),
  )
  return dom.window.document.querySelector('main')
}

async function projectedView(row) {
  const main = await render(row)
  const shell = main.querySelector('.neo-recorded-shell')
  return {
    state: main.querySelector('.neo-recorded-tool').dataset.toolState,
    status: main.querySelector('.neo-recorded-status').textContent,
    label: main.querySelector('.neo-recorded-name').textContent,
    exit: shell?.querySelector('.neo-recorded-shell-exit')?.textContent ?? null,
    shellState: shell?.querySelector('.neo-recorded-shell-state')?.textContent ?? null,
    command: shell?.querySelector('.neo-recorded-shell-command')?.textContent ?? null,
    stdout: shell?.querySelector('[aria-label="標準輸出"]')?.textContent ?? null,
    stderr: shell?.querySelector('[aria-label="標準錯誤"]')?.textContent ?? null,
    truncated: shell?.querySelector('.neo-recorded-shell-foot')?.textContent.includes('節錄') ?? false,
  }
}

const classified = (row) => ({
  name: row.name,
  isError: Boolean(row.isError),
  waitState: row.waitState,
  errorCode: row.errorCode,
  truncated: Boolean(row.truncated),
  output: row.output,
})

const toolRow = (rows, callId) => rows.find((row) => row.id === `tool:${requestRevision}:${callId}`)

it(
  'keeps result-only run_command identity and failure classification across the 64-record page boundary',
  async () => {
    const base = await realpath(os.tmpdir())
    const temp = await mkdtemp(path.join(base, 'neo-managed-pages-'))
    const workspace = path.join(temp, 'work')
    const home = path.join(temp, 'state')
    await mkdir(workspace)
    let host
    try {
      await seedJournal(workspace, home)
      host = await createDesktopHost({ workspace, home }, () => {})
      const latest = await host.request('open', { sessionId })
      expect(latest.events.map((event) => event.revision)).toEqual(
        Array.from({ length: 64 }, (_, index) => index + 5),
      )
      expect(latest.nextBefore).toEqual(expect.any(String))
      for (const [callId] of calls.slice(1)) {
        const event = latest.events.find(
          (item) => item.fact.type === 'tool/result' && item.fact.callId === callId,
        )
        expect(event, callId).toBeDefined()
        expect(event.toolName, callId).toBe('run_command')
        expect(event.fact.errorCode, callId).toBeUndefined()
      }
      // Revision 3, the request carrying the canonical tool names, is on the older page.
      expect(latest.events.some((event) => event.fact.type === 'tool/request')).toBe(false)

      const first = initialView(latest)
      const older = await host.request('older', { sessionId, before: latest.nextBefore })
      expect(older.events.map((event) => event.revision)).toEqual([1, 2, 3, 4])
      expect(older.nextBefore).toBeNull()
      const restored = earlierPage(first, older)
      expect(restored.records.map((record) => record.revision)).toEqual(
        Array.from({ length: 68 }, (_, index) => index + 1),
      )
      expect(restored.records.find((record) => record.revision === requestRevision)?.fact.calls[0].name).toBe(
        'run_command',
      )

      const beforeRows = timelineRows(first.records)
      const afterRows = timelineRows(restored.records)
      const expected = {
        nonzero: true,
        zero: false,
        signal: true,
        truncated: false,
        long: false,
      }
      for (const [callId, isError] of Object.entries(expected)) {
        const before = toolRow(beforeRows, callId)
        const after = toolRow(afterRows, callId)
        expect(before, callId).toMatchObject({ name: 'run_command' })
        expect(after, callId).toMatchObject({ name: 'run_command' })
        expect(Boolean(before.isError), callId).toBe(isError)
        expect(Boolean(after.isError), callId).toBe(isError)
        expect(before.errorCode, callId).toBeUndefined()
        expect(after.errorCode, callId).toBeUndefined()
        expect(before.waitState, callId).toBeUndefined()
        expect(after.waitState, callId).toBeUndefined()
        expect(classified(before), callId).toEqual(classified(after))
        expect(before.output, callId).toBe(latest.events.find((event) => event.fact.callId === callId).fact.outputPreview)
      }
      expect(toolRow(beforeRows, 'truncated').truncated).toBeFalsy()
      expect(toolRow(beforeRows, 'truncated').output).not.toContain('…')
      expect(toolRow(beforeRows, 'long').truncated).toBe(true)
      expect(toolRow(beforeRows, 'long').output.endsWith('…')).toBe(true)
      expect(toolRow(beforeRows, 'long').output.length).toBeLessThan(outputs.long.length)

      const cases = {
        nonzero: {
          state: 'failed',
          shellState: '執行失敗',
          exit: '結束碼 1',
          stdout: 'nonzero-out\n',
          stderr: 'nonzero-err\n',
          truncated: false,
        },
        zero: {
          state: 'success',
          shellState: '已完成',
          exit: '結束碼 0',
          stdout: 'zero-out\n',
          stderr: null,
          truncated: false,
        },
        signal: {
          state: 'failed',
          shellState: '執行失敗',
          exit: '結束碼 未知 · SIGKILL',
          stdout: 'signal-out\n',
          stderr: 'killed-err\n',
          truncated: false,
        },
        truncated: {
          state: 'success',
          shellState: '已完成',
          exit: '結束碼 0',
          stdout: 'short-tail\n',
          stderr: null,
          truncated: true,
        },
        long: {
          state: 'success',
          shellState: '已完成',
          exit: '結束碼 0',
          stdout: null,
          stderr: null,
          truncated: true,
        },
      }
      for (const [callId, want] of Object.entries(cases)) {
        const before = await projectedView(toolRow(beforeRows, callId))
        const after = await projectedView(toolRow(afterRows, callId))
        expect(before.state, callId).toBe(want.state)
        expect(before.shellState, callId).toBe(want.shellState)
        expect(before.exit, callId).toBe(want.exit)
        expect(before.status, callId).toContain(want.shellState)
        expect(before.status, callId).toContain(want.exit)
        expect(before.label.startsWith('執行終端指令'), callId).toBe(true)
        if (callId === 'long') {
          expect(before.stdout.startsWith('L'), callId).toBe(true)
          expect(before.stdout.length, callId).toBeGreaterThan(3000)
          expect(before.stdout.endsWith('…'), callId).toBe(false)
        } else expect(before.stdout, callId).toBe(want.stdout)
        expect(before.stderr, callId).toBe(want.stderr)
        expect(before.truncated, callId).toBe(want.truncated)
        if (want.truncated) expect(before.status, callId).toContain('節錄')
        if (want.state === 'failed') {
          expect(before.status, callId).toContain('執行失敗')
          expect(before.status, callId).not.toContain('已完成')
        } else {
          expect(before.status, callId).not.toContain('執行失敗')
        }
        // Classification, exit, output and truncation stay identical after the
        // request page arrives; only the command text can be recovered from it.
        for (const key of ['state', 'status', 'exit', 'shellState', 'stdout', 'stderr', 'truncated'])
          expect(after[key], callId + ' ' + key).toBe(before[key])
      }
      const nonzeroAfter = toolRow(afterRows, 'nonzero')
      expect(nonzeroAfter.args).toEqual({ command: 'exit 1' })
      expect(nonzeroAfter.summary).toBe('exit 1')
    } finally {
      await host?.close()
      await rm(temp, { recursive: true, force: true })
    }
  },
  30000,
)
