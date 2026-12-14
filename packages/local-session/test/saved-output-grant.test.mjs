import { it, expect, vi } from 'vitest'
import { savedOutputTool } from '../src/saved-outputs.mjs'
it('requires the actual turn signal and releases observation on retirement without closing the journal', async () => {
  const read = vi.fn(() => {
    throw Error('unexpected read')
  })
  const log = { open: true, sessionId: 'source', records: read, close: vi.fn() }
  const caller = new AbortController(),
    foreign = new AbortController()
  const state = { status: 'started', start: 3 },
    port = savedOutputTool(log, () => state),
    grant = {
      sessionId: 'source',
      inputId: 'question',
      start: 3,
      signal: caller.signal,
      isActive: () => true,
    }
  const ctx = {
    sessionId: 'source',
    inputId: 'question',
    start: 3,
    signal: caller.signal,
    request: 5,
    callId: 'reader',
  }
  const refused = async (context) =>
    expect(await port.tool.execute({ kind: 'list' }, context)).toMatchObject({
      errorCode: 'RECORDED_OUTPUT_UNAVAILABLE',
    })
  await refused(ctx)
  port.begin(grant)
  await refused({ ...ctx, signal: foreign.signal })
  await refused({ ...ctx, inputId: 'another' })
  port.retire('question', 3)
  await refused(ctx)
  port.begin({ ...grant, isActive: () => false })
  await refused(ctx)
  port.close()
  await refused(ctx)
  expect(read).not.toHaveBeenCalled()
  expect(log.close).not.toHaveBeenCalled()
  expect(caller.signal.aborted).toBe(false)
})
