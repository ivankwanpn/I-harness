import { expect, it } from 'vitest'
import { timelineRows } from '../src/view.mjs'

it('distinguishes an unknown external action, a timed-out read, an ordinary failure and success', () => {
  for (const [code, state, failed] of [
    ['TOOL_TIMEOUT_OUTCOME_UNKNOWN', 'unknown', false],
    ['TOOL_CANCELLED_OUTCOME_UNKNOWN', 'unknown', false],
    ['TOOL_TIMEOUT', 'timed-out', false],
    ['TOOL_CANCELLED', 'cancelled', false],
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
