import { expect, it, vi } from 'vitest'
import { modelInput } from '@ih-neo/contracts'

it('keeps retry confirmation out of the portable model input', () => {
  const body = { instructions: 'task', messages: [{ role: 'user', content: 'question' }] }
  const onRetryWait = vi.fn(() => false)
  const beforeRetry = vi.fn()
  expect(modelInput({ ...body, onRetryWait, beforeRetry })).toStrictEqual(modelInput(body))
  expect(beforeRetry).not.toHaveBeenCalled()
  expect(onRetryWait).not.toHaveBeenCalled()
})
