import { expect, it } from 'vitest'
import { timelineRows } from '../src/view.mjs'

it('distinguishes an unknown external action, a timed-out read, an ordinary failure and success', () => {
  for (const [code, state, failed] of [
    ['TOOL_TIMEOUT_OUTCOME_UNKNOWN', 'unknown', false],
    ['TOOL_CANCELLED_OUTCOME_UNKNOWN', 'unknown', false],
    ['COMMAND_CLEANUP_UNCONFIRMED', 'unknown', false],
    ['TOOL_TIMEOUT', 'timed-out', false],
    ['TOOL_CANCELLED', 'cancelled', false],
    ['COMMAND_TIMEOUT', 'timed-out', false],
    ['COMMAND_CANCELLED', 'cancelled', false],
    ['LSP_POSITION_INVALID', undefined, true],
    [undefined, undefined, false],
  ]) {
    const id = 'test-call'
    const row = timelineRows([
      {
        revision: 1,
        fact: {
          type: 'tool/request',
          inputId: 'x',
          start: 1,
          calls: [{ id, name: 'lookup', argumentsPreview: '{}' }],
        },
      },
      {
        revision: 2,
        fact: {
          type: 'tool/result',
          inputId: 'x',
          start: 1,
          request: 1,
          callId: id,
          outputPreview: 'diagnostic',
          ...(code && { errorCode: code }),
        },
      },
    ]).find((x) => x.kind === 'tool')
    expect(row.waitState).toBe(state)
    expect(Boolean(row.isError)).toBe(failed)
    expect(row.resultReceived).toBe(true)
  }
})

it('restores the same command wait states and keeps a follow-up sibling undispatched after unconfirmed cleanup', () => {
  const records = [
    { revision: 1, fact: { type: 'input/admitted', inputId: 'turn-1', text: 'run' } },
    { revision: 2, fact: { type: 'turn/start', inputId: 'turn-1' } },
    {
      revision: 3,
      fact: {
        type: 'tool/request',
        inputId: 'turn-1',
        start: 2,
        calls: [
          { id: 'command-call', name: 'run_command', argumentsPreview: '{"command":"npm run build"}' },
          { id: 'follow-up', name: 'read_file', argumentsPreview: '{"path":"result.txt"}' },
        ],
      },
    },
  ]
  for (const [code, waitState] of [
    ['COMMAND_CLEANUP_UNCONFIRMED', 'unknown'],
    ['COMMAND_TIMEOUT', 'timed-out'],
    ['COMMAND_CANCELLED', 'cancelled'],
    ['TOOL_TIMEOUT_OUTCOME_UNKNOWN', 'unknown'],
  ]) {
    const rows = timelineRows([
      ...records,
      {
        revision: 4,
        fact: {
          type: 'tool/result',
          inputId: 'turn-1',
          start: 2,
          request: 3,
          callId: 'command-call',
          outputPreview: JSON.stringify({ status: code }),
          errorCode: code,
        },
      },
    ])
    const command = rows.find((row) => row.kind === 'tool' && row.name === 'run_command')
    const followUp = rows.find((row) => row.kind === 'tool' && row.name === 'read_file')
    expect(command).toMatchObject({ resultReceived: true, waitState, errorCode: code })
    expect(Boolean(command.isError)).toBe(false)
    expect(followUp).toMatchObject({ kind: 'tool', name: 'read_file' })
    expect(followUp.notDispatched === true).toBe(waitState === 'unknown')
    expect(followUp?.resultReceived).toBeFalsy()
  }
})
