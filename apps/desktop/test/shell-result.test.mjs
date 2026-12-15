import { expect, it } from 'vitest'
import { shellResult } from '../src/shell-result.mjs'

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
