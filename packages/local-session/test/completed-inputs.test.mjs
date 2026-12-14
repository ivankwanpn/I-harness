import { expect, it } from 'vitest'
import { completedTextTurns, replayTextHistory } from '@ih-neo/core'
import { completedInputs } from '../src/completed-inputs.mjs'

const message = 'Original text, also present in a notification.'
const review = 'team-review:0f5eccc2-7e59-4bdb-b393-df278ace7635'
const report = 'team-report:chat-' + '8'.repeat(64)
function history(id, steer) {
  return [
    { type: 'input/admitted', inputId: id, text: message },
    { type: 'turn/start', inputId: id },
    { type: 'steer/admitted', inputId: id, start: 2, steerId: steer, text: message },
    { type: 'steer/admitted', inputId: id, start: 2, steerId: 'human', text: message },
    {
      type: 'steer/applied',
      inputId: id,
      start: 2,
      after: 2,
      steerIds: [steer, 'human'],
      priorAnswer: 'started',
    },
    { type: 'turn/end', inputId: id, start: 2, answer: 'synthesis' },
  ].map((fact, index) => ({ revision: index + 1, fact }))
}

it.each([
  [review, report],
  [report, review],
])('keeps the original receipts and projects only addressed notices for %s', (id, steer) => {
  const records = history(id, steer)
  const raw = structuredClone(records)
  const [turn] = completedInputs(records)
  const messages = turn.messages.map((m) => m.content)
  expect(messages[0]).not.toContain(message)
  expect(messages[2]).not.toContain(message)
  expect(messages[0]).not.toEqual(messages[2])
  expect(messages[1]).toBe('started')
  expect(messages.slice(3)).toEqual([message, 'synthesis'])
  expect(turn.revisions).toEqual([1, 5, 3, 4, 6])
  expect(records).toEqual(raw)
  expect(replayTextHistory(records).messages.map((m) => m.content)).toEqual([
    message,
    'started',
    message,
    message,
    'synthesis',
  ])
})

it('does not rewrite user text based on similar content or a partial prefix', () => {
  const records = history('team-review:customer', 'team-report:customer')
  expect(completedInputs(records)).toEqual(completedTextTurns(records))
})
