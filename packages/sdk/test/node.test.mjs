import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { createSession, SdkError } from '@ih-neo/sdk'

const options = {
  workspace: 'a folder & b (資料)',
  sessionId: 'example',
  nodePath: process.execPath,
  cliPath: fileURLToPath(new URL('./cli-fixture.mjs', import.meta.url)),
  env: { SDK_FIXTURE: 'explicit' },
}

describe('explicit Node launcher and synthetic CLI', () => {
  it('preserves named arguments and exact prompt bytes, then reopens for offline reads', async () => {
    const session = createSession(options)
    const prompt = '  --propose "$(ignored)" & tea\n茶🍵\r\n'
    const events = []
    session.subscribe((event) => events.push(event))
    const result = await session.send({ inputId: 'one', prompt, model: '--propose', profile: 'id=2' })
    expect(result.input.answer).toBe(prompt)
    expect(result.received).toEqual([options.workspace, '--propose', 'id=2', 'explicit'])
    expect(events).toEqual([expect.objectContaining({ type: 'assistant/chunk', text: '模擬' }), result])
    await session.close()

    const reopened = createSession(options)
    expect((await reopened.history({ limit: 1 })).events[0].fact.text).toBe('第一筆')
    expect((await reopened.usage()).usage).toMatchObject({ attempts: 1, totalTokens: 30 })
    await reopened.close()
  })

  it('drains a full stderr pipe and exposes only the CLI refusal code', async () => {
    const session = createSession(options)
    const error = await session.send({ inputId: 'refuse', prompt: 'synthetic' }).catch((e) => e)
    expect(error).toBeInstanceOf(SdkError)
    expect(error).toMatchObject({ code: 'CLI_EXIT', exitCode: 1, cliCode: 'INPUT_ID_CONFLICT' })
    expect(String(error) + JSON.stringify(error)).not.toContain('synthetic')
    await session.close()
  })

  it('interrupts the child on a live event and waits for its pipes to close', async () => {
    const session = createSession(options)
    const seen = []
    session.subscribe((event) => { seen.push(session.cancel(event.inputId)) })
    const outcome = await session.send({ inputId: 'wait', prompt: 'synthetic' }).catch((e) => e)
    expect(seen).toEqual([true])
    // Windows terminates the process directly. A POSIX child can return a receipt.
    if (process.platform === 'win32') expect(outcome).toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
    else expect(outcome.input.status).toBe('stopped')
    await session.close()
  })

  it('rejects a missing executable without waiting forever for an exit event', async () => {
    const session = createSession({ ...options, nodePath: options.cliPath + '.absent' })
    await expect(session.usage()).rejects.toMatchObject({ code: 'TRANSPORT' })
    await session.close()
  })

  it('requires explicit executable and CLI paths', () => {
    for (const change of [{ nodePath: 'node' }, { cliPath: '-e' }, { nodePath: undefined }, { cooperativeCancel: 1 }]) {
      expect(() => createSession({ ...options, ...change })).toThrow(SdkError)
    }
  })
})

describe('Neo cooperative cancellation over IPC', () => {
  const open = () => createSession({ ...options, cooperativeCancel: true })
  const inputId = 'coop=測試=a=b'
  const expected = [{ listening: true, value: { type: 'ih-neo/cancel', inputId } }]

  it('keeps normal exits, a legacy CLI and passive reads independent of ready', async () => {
    const session = open()
    const normal = await session.send({ inputId, prompt: 'normal' })
    expect(normal.input.status).toBe('completed')
    expect(normal.received).toEqual([])
    expect((await session.send({ inputId: 'one', prompt: 'legacy' })).input.answer).toBe('legacy')
    expect((await session.history()).events).toHaveLength(1)
    expect((await session.usage()).usage.attempts).toBe(1)
    await session.close()
  })

  it('waits for a matching ready on immediate abort and sends exactly once for an ID containing =', async () => {
    const session = open()
    const controller = new AbortController()
    const sending = session.send({ inputId, prompt: 'before-ready', signal: controller.signal })
    controller.abort()
    expect(session.cancel(inputId)).toBe(false)
    const result = await sending
    expect(result.received).toEqual(expected)
    expect(result.input).toMatchObject({ inputId, status: 'stopped' })
    await session.close()
  })

  it.each([
    ['after-ready', 'turn/stopped', 'stopped'],
    ['raced', 'turn/end', 'completed'],
  ])('preserves verified terminal events and the receipt on %s', async (prompt, eventType, status) => {
    const session = open()
    const seen = []
    const cancellations = []
    session.subscribe((event) => {
      seen.push(event.type)
      if (event.type === 'model/activity') {
        cancellations.push(session.cancel('other'), session.cancel(inputId), session.cancel(inputId))
      }
    })
    const result = await session.send({ inputId, prompt })
    expect(result.input.status).toBe(status)
    expect(result.received).toEqual(expected)
    expect(seen).toEqual(['model/activity', eventType, 'result'])
    expect(cancellations).toEqual([false, true, false])
    await session.close()
  })

  it.each(['disconnect', 'wrong-receipt', 'wrong-exit'])('reports an unknown outcome on %s', async (prompt) => {
    const session = open()
    const seen = []
    session.subscribe((event) => {
      seen.push(event.type)
      if (event.type === 'model/activity') session.cancel(inputId)
    })
    await expect(session.send({ inputId, prompt })).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
    expect(seen).not.toContain('result')
    await session.close()
  })

  it('waits for cooperative cleanup on close, even before ready', async () => {
    const session = open()
    const sending = session.send({ inputId, prompt: 'before-ready' })
    const [result] = await Promise.all([sending, session.close()])
    expect(result.received).toEqual(expected)
    expect(result.input.status).toBe('stopped')
    await expect(session.history()).rejects.toMatchObject({ code: 'CLOSED' })
  })

  it('arms a bounded wait only after cancellation if the CLI never becomes ready', async () => {
    const session = open()
    const activity = Promise.withResolvers()
    session.subscribe(() => { activity.resolve() })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const sending = session.send({ inputId, prompt: 'never-ready' })
      await Promise.race([activity.promise, sending])
      expect(vi.getTimerCount()).toBe(0)
      expect(session.cancel(inputId)).toBe(true)
      vi.advanceTimersByTime(9999)
      expect(vi.getTimerCount()).toBe(1)
      vi.advanceTimersByTime(1)
      await expect(sending).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
      await session.close()
    }
  })

  it('gives a late ready a full cleanup window and never treats turn/stopped as a final receipt', async () => {
    const session = open()
    const stopped = Promise.withResolvers()
    session.subscribe((event) => {
      if (event.type === 'turn/stopped') stopped.resolve()
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const sending = session.send({ inputId, prompt: 'no-final' })
      expect(session.cancel(inputId)).toBe(true)
      vi.advanceTimersByTime(9000) // Before the real child can report ready.
      await Promise.race([stopped.promise, sending])
      vi.advanceTimersByTime(9999)
      expect(vi.getTimerCount()).toBe(1)
      vi.advanceTimersByTime(1)
      await expect(sending).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
      await session.close()
    }
  })
})
