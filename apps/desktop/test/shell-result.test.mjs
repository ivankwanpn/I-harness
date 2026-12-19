import { expect, it } from 'vitest'
import { shellFailed, shellResult } from '../src/shell-result.mjs'

it('reads a recorded local command result', () => {
  const output = JSON.stringify({ exitCode: 0, stdout: 'hello\n', stderr: '', truncated: false })
  expect(shellResult(output)).toEqual({ exitCode: 0, stdout: 'hello\n', stderr: '', truncated: false })
})

it('keeps the error code the view places before the result', () => {
  const output =
    'COMMAND_FAILED · ' + JSON.stringify({ exitCode: 1, stdout: 'out', stderr: 'bad\n', truncated: true })
  expect(shellResult(output)).toEqual({
    exitCode: 1,
    stdout: 'out',
    stderr: 'bad\n',
    truncated: true,
    errorCode: 'COMMAND_FAILED',
  })
})

it('recovers fields from the preview when the JSON was cut', () => {
  const text = JSON.stringify({ exitCode: 3, stdout: 'x'.repeat(5000), stderr: '', truncated: true })
  const preview = text.slice(0, 4096) + '…'
  const result = shellResult(preview)
  expect(result.exitCode).toBe(3)
  expect(result.stdout.length).toBeGreaterThan(3000)
  expect(result.stdout.startsWith('xxxx')).toBe(true)
  expect(result.stdout.endsWith('…')).toBe(false)
  expect(result.stderr).toBe('')
})

it('drops a partial escape sequence at the end of a cut preview', () => {
  expect(shellResult('{"exitCode":0,"stdout":"first line\\nsecond\\')).toMatchObject({
    exitCode: 0,
    stdout: 'first line\nsecond',
    stderr: '',
  })
  expect(shellResult('{"exitCode":0,"stdout":"keep\\u4e')).toMatchObject({ stdout: 'keep' })
})

it('ignores text that is not a local command result', () => {
  expect(shellResult(undefined)).toBeUndefined()
  expect(shellResult('The local command was cancelled before dispatch.')).toBeUndefined()
  expect(shellResult('COMMAND_FAILED · Could not start the local shell.')).toBeUndefined()
  expect(shellResult('{"path":"a.ts"}')).toBeUndefined()
})

it('reports an unknown outcome and a null exit code from the recorded status', () => {
  const output = JSON.stringify({
    exitCode: null,
    stdout: '',
    stderr: '',
    truncated: false,
    status: 'outcome-unknown',
    cleanup: 'unconfirmed',
  })
  expect(shellResult(output)).toEqual({
    exitCode: null,
    stdout: '',
    stderr: '',
    truncated: false,
    status: 'outcome-unknown',
  })
})

it('keeps the background job id and running status of a promoted command', () => {
  const jobId = 'a'.repeat(32)
  const output = JSON.stringify({
    status: 'running',
    jobId,
    timeoutMs: 120000,
    exitCode: null,
    stdout: 'partial\n',
    stderr: '',
    truncated: false,
    note: 'Command is still running as a background job.',
  })
  expect(shellResult(output)).toEqual({
    exitCode: null,
    stdout: 'partial\n',
    stderr: '',
    truncated: false,
    status: 'running',
    jobId,
  })
})

it('recovers the job id and running status from a cut preview', () => {
  const jobId = 'b'.repeat(32)
  const full = JSON.stringify({
    status: 'running',
    jobId,
    exitCode: null,
    stdout: 'x'.repeat(5000),
    stderr: '',
    truncated: false,
  })
  const result = shellResult(full.slice(0, 4096) + '…')
  expect(result).toMatchObject({ status: 'running', jobId, exitCode: null, truncated: false })
  expect(result.stdout.length).toBeGreaterThan(3000)
  expect(result.stdout.endsWith('…')).toBe(false)
})

const managedReceipt = (overrides = {}) => ({
  status: 'completed',
  exitCode: 7,
  signal: null,
  timedOut: false,
  cancelled: false,
  durationMs: 12,
  cwd: 'C:\\work',
  stdout: 'out\n',
  stderr: 'err\n',
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutBytes: 4,
  stderrBytes: 4,
  cleanupConfirmed: null,
  timeoutMs: 120000,
  authority: 'host-user',
  sandbox: false,
  ...overrides,
})

it('reads a managed run_command receipt with an errorCode prefix and stream truncation flags', () => {
  const output = 'COMMAND_FAILED · ' + JSON.stringify(managedReceipt())
  expect(shellResult(output)).toEqual({
    exitCode: 7,
    stdout: 'out\n',
    stderr: 'err\n',
    truncated: false,
    status: 'completed',
    errorCode: 'COMMAND_FAILED',
  })
  for (const flags of [
    { stdoutTruncated: true },
    { stderrTruncated: true },
    { stdoutTruncated: true, stderrTruncated: true },
  ]) {
    const result = shellResult('COMMAND_FAILED · ' + JSON.stringify(managedReceipt(flags)))
    expect(result).toMatchObject({
      exitCode: 7,
      status: 'completed',
      truncated: true,
      errorCode: 'COMMAND_FAILED',
    })
  }
  expect(
    shellResult(
      JSON.stringify({ ...managedReceipt(), truncated: true, stdoutTruncated: false, stderrTruncated: false }),
    ).truncated,
  ).toBe(true)
  expect(shellResult(JSON.stringify({ exitCode: 0, stdout: 'x', stderr: '', truncated: true })).truncated).toBe(true)
})

it('keeps managed receipt statuses and embedded error codes without changing local-command results', () => {
  for (const [status, exitCode, errorCode] of [
    ['completed', 0, undefined],
    ['completed', 7, undefined],
    ['failed', null, 'TOOL_EXECUTION_FAILED'],
    ['timed-out', null, 'COMMAND_TIMEOUT'],
    ['cancelled', null, 'COMMAND_CANCELLED'],
    ['cancelled-before-spawn', null, 'COMMAND_CANCELLED'],
    ['spawn-failed', null, 'COMMAND_SPAWN_FAILED'],
    ['cleanup-unconfirmed', null, 'COMMAND_CLEANUP_UNCONFIRMED'],
  ]) {
    const result = shellResult(JSON.stringify(managedReceipt({ status, exitCode, ...(errorCode && { errorCode }) })))
    expect(result).toMatchObject({ exitCode, status, stdout: 'out\n', stderr: 'err\n', truncated: false })
    expect(result.errorCode).toBe(errorCode)
  }
  expect(
    shellResult(
      'COMMAND_TIMEOUT · ' +
        JSON.stringify(managedReceipt({ status: 'timed-out', exitCode: null, errorCode: 'COMMAND_TIMEOUT' })),
    ),
  ).toMatchObject({ status: 'timed-out', exitCode: null, errorCode: 'COMMAND_TIMEOUT' })
})

it('recovers a managed receipt with an errorCode prefix when the preview was cut', () => {
  const content = JSON.stringify(
    managedReceipt({ stdout: 'x'.repeat(5000), stdoutTruncated: true, stderr: '', stderrTruncated: false }),
  )
  const result = shellResult('COMMAND_FAILED · ' + content.slice(0, 4096) + '…')
  expect(result).toMatchObject({ exitCode: 7, status: 'completed', errorCode: 'COMMAND_FAILED' })
  expect(result.stdout.length).toBeGreaterThan(3000)
  expect(result.stdout.startsWith('xxxx')).toBe(true)
  expect(result.stdout.endsWith('…')).toBe(false)
  expect(result.stderr).toBe('')
  expect(
    shellResult(
      '{"exitCode":7,"stdout":"x","stderr":"","stdoutTruncated":true,"stderrTruncated":false,"status":"completed","tail":"cut…',
    ),
  ).toMatchObject({ exitCode: 7, status: 'completed', truncated: true })
})

it('preserves a signal-terminated managed receipt without a numeric exit code', () => {
  const receipt = managedReceipt({ exitCode: null, signal: 'SIGKILL', stdout: 'signal-out\n', stderr: 'killed-err\n' })
  expect(shellResult(JSON.stringify(receipt))).toEqual({
    exitCode: null,
    signal: 'SIGKILL',
    stdout: 'signal-out\n',
    stderr: 'killed-err\n',
    truncated: false,
    status: 'completed',
  })
  expect(shellResult('COMMAND_FAILED · ' + JSON.stringify(receipt))).toMatchObject({
    exitCode: null,
    signal: 'SIGKILL',
    status: 'completed',
    errorCode: 'COMMAND_FAILED',
  })
  expect(shellResult(JSON.stringify(managedReceipt({ exitCode: 137, signal: 'SIGKILL' })))).toMatchObject({
    exitCode: 137,
    signal: 'SIGKILL',
  })
})

it('recovers a signal-terminated managed receipt from a cut preview', () => {
  const content = JSON.stringify(
    managedReceipt({
      exitCode: null,
      signal: 'SIGTERM',
      stdout: 'x'.repeat(5000),
      stdoutTruncated: true,
      stderr: '',
      stderrTruncated: false,
    }),
  )
  const result = shellResult(content.slice(0, 4096) + '…')
  expect(result).toMatchObject({ exitCode: null, signal: 'SIGTERM', status: 'completed' })
  expect(result.stdout.length).toBeGreaterThan(3000)
  expect(result.stdout.endsWith('…')).toBe(false)
})

it('treats signal termination and a missing numeric exit code as shell failure', () => {
  expect(shellFailed(shellResult(JSON.stringify(managedReceipt({ exitCode: null, signal: 'SIGKILL' }))))).toBe(true)
  expect(shellFailed({ status: 'completed', exitCode: 0, signal: 'SIGKILL' })).toBe(true)
  expect(shellFailed({ status: 'completed', exitCode: null, signal: null })).toBe(true)
  expect(shellFailed({ status: 'completed', exitCode: null })).toBe(true)
  expect(shellFailed({ status: 'completed' })).toBe(true)
  expect(shellFailed({ status: 'completed', exitCode: '0' })).toBe(true)
  expect(shellFailed({ status: 'completed', exitCode: 0, signal: null })).toBe(false)
  expect(shellFailed({ status: 'completed', exitCode: 7, signal: null })).toBe(true)
  expect(shellFailed({ status: 'running', exitCode: null, signal: null })).toBe(false)
  expect(shellFailed({ status: 'timed-out', exitCode: null, signal: null })).toBe(false)
  expect(shellFailed({ status: 'cancelled', exitCode: null })).toBe(false)
  expect(shellFailed({ status: 'cleanup-unconfirmed', exitCode: null })).toBe(false)
  expect(shellFailed(undefined)).toBe(false)
})
