import { expect, it } from 'vitest'
import {
  isUnconfirmedToolCode,
  unconfirmedTool,
  unconfirmedToolGuidance,
} from '../src/unconfirmed-tool.mjs'

const input = { inputId: 'turn-1', start: 1 }
const entry = (revision, fact, digest) => ({
  record: { revision, fact },
  anchor: revision + '.' + digest,
})

function journal({
  name = 'run_command',
  args = { command: 'npm run build' },
  argumentsJson,
  code = 'COMMAND_CLEANUP_UNCONFIRMED',
  pending = false,
} = {}) {
  const facts = [
    entry(1, { type: 'input/admitted', inputId: input.inputId }, 'admitted-digest'),
    entry(
      2,
      {
        type: 'tool/request',
        inputId: input.inputId,
        start: input.start,
        calls: [
          {
            id: 'call-1',
            name,
            argumentsJson: argumentsJson ?? JSON.stringify(args),
          },
        ],
      },
      'request-digest',
    ),
  ]
  if (!pending)
    facts.push(
      entry(
        3,
        {
          type: 'tool/result',
          inputId: input.inputId,
          start: input.start,
          request: 2,
          callId: 'call-1',
          content: JSON.stringify({ status: 'cleanup-unconfirmed' }),
          ...(code && { errorCode: code }),
        },
        'result-digest',
      ),
    )
  const byRevision = new Map(facts.map((fact) => [fact.record.revision, fact]))
  return { head: facts.at(-1).record.revision, at: (revision) => byRevision.get(revision) }
}

it('shares COMMAND_CLEANUP_UNCONFIRMED with the desktop recovery projection', () => {
  expect(isUnconfirmedToolCode('COMMAND_CLEANUP_UNCONFIRMED')).toBe(true)
})

it('projects unconfirmed run_command cleanup detail with its bounded command and proof anchors', () => {
  const command = 'npm run build && node scripts/wait-for-file.mjs'
  const { head, at } = journal({ args: { command, timeoutMs: 120000 } })
  expect(unconfirmedTool(input, head, at)).toEqual({
    name: 'run_command',
    callId: 'call-1',
    request: 2,
    revision: 3,
    code: 'COMMAND_CLEANUP_UNCONFIRMED',
    command,
    resultAnchor: '3.result-digest',
    requestAnchor: '2.request-digest',
  })
})

it('keeps the command as inert text and accepts only bounded control-free values', () => {
  const markup = 'echo "<img src=x onerror=alert(1)>" && printf \'%s\' done'
  const { head, at } = journal({ args: { command: markup } })
  expect(unconfirmedTool(input, head, at).command).toBe(markup)

  const longest = 'a'.repeat(512)
  const longestJournal = journal({ args: { command: longest } })
  expect(unconfirmedTool(input, longestJournal.head, longestJournal.at).command).toBe(longest)

  for (const command of [
    '',
    'b'.repeat(513),
    'echo one\necho two',
    'echo one\r\necho two',
    'echo\tone',
    'echo\u0000one',
    'echo\u001bone',
    'echo\u007fone',
    7,
    ['echo', 'one'],
    null,
  ]) {
    const { head: h, at: lookup } = journal({ args: { command } })
    const detail = unconfirmedTool(input, h, lookup)
    expect(detail, String(command)).toMatchObject({
      name: 'run_command',
      callId: 'call-1',
      resultAnchor: '3.result-digest',
      requestAnchor: '2.request-digest',
    })
    expect(Object.hasOwn(detail, 'command'), String(command)).toBe(false)
  }
})

it('omits the command when the request arguments cannot be parsed safely', () => {
  for (const options of [
    { argumentsJson: '{"command":"echo partial' },
    { argumentsJson: JSON.stringify({ command: 'echo hidden', padding: 'x'.repeat(65536) }) },
  ]) {
    const { head, at } = journal(options)
    const detail = unconfirmedTool(input, head, at)
    expect(detail).toMatchObject({
      name: 'run_command',
      callId: 'call-1',
      resultAnchor: '3.result-digest',
      requestAnchor: '2.request-digest',
    })
    expect(Object.hasOwn(detail, 'command')).toBe(false)
  }
})

it('preserves target and version projection for existing tools without exposing their command arguments', () => {
  const { head, at } = journal({
    name: 'held_change',
    args: { command: 'echo not-for-this-tool', path: 'src/app.ts', baseRevision: 'rev-7' },
  })
  const detail = unconfirmedTool(input, head, at)
  expect(detail).toMatchObject({
    name: 'held_change',
    callId: 'call-1',
    target: 'src/app.ts',
    version: 'rev-7',
    resultAnchor: '3.result-digest',
    requestAnchor: '2.request-digest',
  })
  expect(Object.hasOwn(detail, 'command')).toBe(false)

  const local = journal({ name: 'run_local_command', args: { command: 'echo local' } })
  const localDetail = unconfirmedTool(input, local.head, local.at)
  expect(localDetail.name).toBe('run_local_command')
  expect(Object.hasOwn(localDetail, 'command')).toBe(false)
})

it('keeps pending requests and confirmed command failures out of the recovery detail', () => {
  const pending = journal({ pending: true })
  expect(unconfirmedTool(input, pending.head, pending.at)).toBeUndefined()
  const confirmed = journal({ code: 'COMMAND_TIMEOUT' })
  expect(unconfirmedTool(input, confirmed.head, confirmed.at)).toBeUndefined()
})

it('gives run_command recovery guidance for process inspection, files/output and the limits of acknowledgement', () => {
  const guidance = unconfirmedToolGuidance({ name: 'run_command', code: 'COMMAND_CLEANUP_UNCONFIRMED' })
  expect(guidance).toEqual([
    '指令可能已執行，或仍有衍生的子程序在背景執行。',
    '請先檢查系統程序、工作區檔案及已保存的輸出，核對實際結果。',
    '確認只會結束本回合，不會重送指令、終止仍在執行的程序或啟動佇列中的工作。',
  ])
  expect(guidance.join('\n')).toMatch(/子程序在背景執行/)
  expect(guidance.join('\n')).toMatch(/系統程序、工作區檔案及已保存的輸出/)
  expect(guidance.join('\n')).toMatch(/不會重送指令、終止仍在執行的程序或啟動佇列/)
  expect(unconfirmedToolGuidance({ name: 'held_change', code: 'TOOL_TIMEOUT_OUTCOME_UNKNOWN' })).toBeNull()
  expect(unconfirmedToolGuidance()).toBeNull()
})
