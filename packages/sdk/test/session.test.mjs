import { getEventListeners } from 'node:events'
import { describe, expect, it } from 'vitest'
import { createSession, SdkError } from '@ih-neo/sdk'

const scope = { sessionId: 'desk', workspace: 'project' }
const common = ['--workspace=project', '--session=desk']
const message = { inputId: 'a', prompt: '  --json\n🌐  ' }
const event = (type, extra) => ({ sessionId: 'desk', inputId: 'a', type, ...extra })
const receipt = (fields = { status: 'completed', answer: '整段' }) =>
  event('result', { input: { inputId: 'a', ...fields } })
const chunk = event('assistant/chunk', { start: 2, step: 2, text: '片段💡' })
const line = (record) => JSON.stringify(record) + '\n'
const open = (transport) => createSession({ ...scope, transport })
const ok = { exitCode: 0 }

describe('one handle per selected session', () => {
  it('decodes one byte at a time, including CRLF and an unterminated last line, with no implicit sends', async () => {
    const calls = []
    const records = [event('input/admitted', { revision: 1 }), chunk, event('turn/end', { revision: 3 }), receipt()]
    const session = open(async ({ args, stdin, stdout }) => {
      calls.push({ args, stdin })
      const bytes = Buffer.from(records.map((r) => JSON.stringify(r)).join('\r\n'))
      for (const byte of bytes) await stdout(Uint8Array.of(byte))
      return ok
    })
    const seen = []
    const remove = session.subscribe((e) => seen.push(e))
    expect(calls).toHaveLength(0)
    expect(await session.send({ ...message, profile: 'route', model: 'm' })).toEqual(receipt())
    expect(seen).toEqual(records)
    expect(calls).toEqual([{
      args: ['ask', ...common, '--stream-json', '--input-id=a', '--ih-profile=route', '--model=m'],
      stdin: message.prompt,
    }])
    remove()
    remove()
    await session.send(message)
    expect(seen).toEqual(records)
    expect(calls).toHaveLength(2)
    await session.close()
  })

  it('reopens without ask, reads the CLI pages, passes the cursor back and keeps usage extensions', async () => {
    const cursor = '2.' + 'b'.repeat(64)
    const earlier = { revision: 1, fact: { type: 'input/admitted', inputId: 'a', text: '早' } }
    const latest = { revision: 2, fact: { type: 'turn/start', inputId: 'a' } }
    const pages = [
      { headRevision: 2, events: [latest], nextBefore: cursor },
      { headRevision: 3, events: [earlier], nextBefore: null },
      { events: [earlier, latest] },
      { usage: { attempts: 0, totalTokens: null, models: [] }, pricing: { missing: 1 } },
    ]
    const calls = []
    const first = open(async ({ stdout }) => {
      await stdout(Buffer.from(line(receipt())))
      return ok
    })
    await first.send(message)
    await first.close()
    const session = open(async ({ args, stdin, stdout }) => {
      const record = pages[calls.length]
      calls.push({ args, stdin })
      const bytes = Buffer.from(JSON.stringify({ sessionId: 'desk', ...record }, null, 2))
      for (let i = 0; i < bytes.length; i += 5) await stdout(bytes.subarray(i, i + 5))
      return ok
    })
    const page = await session.history({ limit: 1 })
    expect(page).toMatchObject(pages[0])
    expect(await session.history({ before: page.nextBefore })).toMatchObject(pages[1])
    expect(await session.history()).toMatchObject(pages[2])
    expect(await session.usage()).toMatchObject(pages[3])
    const history = ['history', ...common, '--json', '--events']
    expect(calls).toEqual([
      { args: [...history, '--limit=1'], stdin: undefined },
      { args: [...history, '--before=' + cursor], stdin: undefined },
      { args: history, stdin: undefined },
      { args: ['usage', ...common, '--json'], stdin: undefined },
    ])
    await session.close()
  })

  it('applies backpressure, detaches broken subscribers and publishes the result only after close', async () => {
    const started = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const flushed = Promise.withResolvers()
    const exit = Promise.withResolvers()
    const count = 4000
    let delivered = 0, broken = 0, writes = 0
    const session = open(async ({ stdout }) => {
      await stdout(Buffer.from(line(chunk).repeat(count) + line(receipt())))
      writes++
      flushed.resolve()
      return exit.promise
    })
    session.subscribe(() => { broken++; throw Error('observer failed') })
    session.subscribe(async () => { broken++; throw Error('async observer failed') })
    session.subscribe((event) => {
      delivered++
      if (delivered === 1) {
        started.resolve()
        return resume.promise
      }
    })
    const sending = session.send(message)
    await started.promise
    expect([delivered, writes]).toEqual([1, 0])
    resume.resolve()
    await flushed.promise
    expect([delivered, broken, writes]).toEqual([count, 2, 1])
    exit.resolve(ok)
    expect(await sending).toEqual(receipt())
    expect(delivered).toBe(count + 1)
    await session.close()
  })

  it('rejects bad inputs and pre-cancelled signals before any invocation', async () => {
    let calls = 0
    const session = open(async () => { calls++; return ok })
    for (const bad of [{ inputId: '' }, { prompt: ' ' }, { prompt: '\ud800' }, { model: 'm\0' }]) {
      await expect(session.send({ ...message, ...bad })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    }
    for (const bad of [{ limit: 257 }, { limit: 0 }, { limit: 2.5 }, { before: '' }]) {
      await expect(session.history(bad)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    }
    const signal = AbortSignal.abort('untrusted reason')
    await expect(session.send({ ...message, signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    await expect(session.usage({ signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(calls).toBe(0)
    await session.close()
  })
})

describe('cancellation and lifetime', () => {
  it('does not accept a late cancel while delivering the final receipt to other subscribers', async () => {
    const session = open(async ({ stdout }) => {
      await stdout(Buffer.from(line(receipt())))
      return ok
    })
    const seen = []
    session.subscribe((e) => { seen.push(session.cancel(e.inputId)) })
    session.subscribe((e) => { seen.push(e.type) })
    await session.send(message)
    expect(seen).toEqual([false, 'result'])
    await session.close()
  })

  it('allows a passive read during a send, refuses overlap and cancels only the selected input', async () => {
    const started = Promise.withResolvers()
    let calls = 0
    const session = open(async ({ args, signal, stdout }) => {
      calls++
      if (args[0] === 'history') {
        await stdout(Buffer.from(line({ sessionId: 'desk', events: [] })))
        return ok
      }
      if (calls === 1) {
        started.resolve()
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        await stdout(Buffer.from(line(receipt({ status: 'stopped' }))))
        return { exitCode: 130 }
      }
      await stdout(Buffer.from(line(receipt())))
      return ok
    })
    const sending = session.send(message)
    await started.promise
    await expect(session.send({ ...message, inputId: 'b' })).rejects.toMatchObject({ code: 'BUSY' })
    expect((await session.history()).events).toEqual([])
    expect(session.cancel('b')).toBe(false)
    expect(session.cancel('a')).toBe(true)
    expect(session.cancel('a')).toBe(false)
    expect((await sending).input.status).toBe('stopped')
    expect(await session.send(message)).toEqual(receipt())
    expect(calls).toBe(3)
    await session.close()
  })

  it('releases a stalled observer on abort and removes the caller signal listener', async () => {
    const controller = new AbortController()
    const started = Promise.withResolvers()
    const session = open(async ({ stdout, signal }) => {
      await stdout(Buffer.from(line(chunk)))
      signal.throwIfAborted()
      return ok
    })
    session.subscribe(() => { started.resolve(); return new Promise(() => {}) })
    const sending = session.send({ ...message, signal: controller.signal })
    await started.promise
    controller.abort('synthetic')
    await expect(sending).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    await session.close()
  })

  it('closes all invocations, waits for their cleanup and refuses later work', async () => {
    const release = Promise.withResolvers()
    const stopped = []
    const session = open(async ({ args, signal }) => {
      signal.addEventListener('abort', () => stopped.push(args[0]), { once: true })
      await release.promise
      throw Error('private transport details')
    })
    const work = Promise.allSettled([session.send(message), session.usage(), session.history()])
    let closed = false
    const closing = session.close().then(() => { closed = true })
    await Promise.resolve()
    expect(closed).toBe(false)
    expect(stopped).toEqual(['ask', 'usage', 'history'])
    release.resolve()
    await Promise.all([closing, session.close()])
    const [ask, ...reads] = await work
    expect(ask).toMatchObject({ status: 'rejected', reason: { code: 'TURN_OUTCOME_UNKNOWN' } })
    for (const outcome of reads) {
      expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'CANCELLED' } })
    }
    expect(() => session.subscribe(() => {})).toThrow(SdkError)
    await expect(session.history()).rejects.toMatchObject({ code: 'CLOSED' })
    await expect(session.send(message)).rejects.toMatchObject({ code: 'CLOSED' })
  })
})

describe('receipts, incomplete output and refusals', () => {
  it.each([
    [{ status: 'failed', code: 'MODEL_TRUNCATED' }, 1],
    [{ status: 'interrupted' }, 1],
    [{ status: 'stopped' }, 130],
    [{ status: 'cancelled' }, 130],
  ])('retains a confirmed %j receipt with exit %s', async (input, exitCode) => {
    const session = open(async ({ stdout }) => {
      await stdout(Buffer.from(line(chunk) + line(receipt(input))))
      return { exitCode }
    })
    const seen = []
    session.subscribe((e) => seen.push(e))
    expect(await session.send(message)).toEqual(receipt(input))
    expect(seen).toEqual([chunk, receipt(input)])
    await session.close()
  })

  it.each([
    ['only partial answer', '', 0, 'MISSING_RESULT'],
    ['nonzero exit', '', 1, 'CLI_EXIT'],
    ['signal exit', '', null, 'CLI_EXIT'],
    ['inconsistent exit', line(receipt()), 1, 'CLI_EXIT'],
    ['failure with exit zero', line(receipt({ status: 'failed', code: 'FAIL' })), 0, 'CLI_EXIT'],
    ['duplicate result', line(receipt()).repeat(2), 0, 'INVALID_OUTPUT'],
    ['events after result', line(receipt()) + line(chunk), 0, 'INVALID_OUTPUT'],
    ['truncated JSON', '{"private":', 0, 'INVALID_OUTPUT'],
    ['invalid UTF-8', Buffer.from(line({ ...chunk, text: 'ÿ' }), 'latin1'), 0, 'INVALID_OUTPUT'],
    ['wrong session', line({ ...chunk, sessionId: 'elsewhere' }), 0, 'INVALID_OUTPUT'],
    ['wrong input', line({ ...chunk, inputId: 'b' }), 0, 'INVALID_OUTPUT'],
    ['wrong receipt', line(receipt({ inputId: 'b', status: 'cancelled' })), 130, 'INVALID_OUTPUT'],
    ['invalid chunk', line({ ...chunk, text: 3 }), 0, 'INVALID_OUTPUT'],
    ['missing answer', line(receipt({ status: 'completed' })), 0, 'INVALID_OUTPUT'],
    ['unsettled receipt', line(receipt({ status: 'started' })), 0, 'INVALID_OUTPUT'],
  ])('fails once on %s, retaining only live progress', async (_, suffix, exitCode, code) => {
    let calls = 0
    const session = open(async ({ stdout }) => {
      calls++
      await stdout(Buffer.from(line(chunk)))
      await stdout(Buffer.from(suffix))
      return { exitCode }
    })
    const seen = []
    session.subscribe((value) => seen.push(value))
    await expect(session.send(message)).rejects.toMatchObject({ name: 'SdkError', code })
    expect(seen).toEqual([chunk])
    expect(calls).toBe(1)
    await session.close()
  })

  it('bounds an unfinished record across writes', async () => {
    const session = open(async ({ stdout }) => {
      const part = Buffer.alloc(1024 * 1024, 32)
      for (let i = 0; i < 9; i++) await stdout(part)
      return ok
    })
    await expect(session.send(message)).rejects.toMatchObject({ code: 'OUTPUT_LIMIT' })
    await session.close()
  })

  it('does not resubmit after a transport loss or expose its error', async () => {
    let calls = 0
    const session = open(async ({ stdout }) => {
      calls++
      await stdout(Buffer.from(line(receipt())))
      throw Error('synthetic detail')
    })
    const failure = await session.send(message).catch((e) => e)
    expect(failure).toMatchObject({ code: 'TRANSPORT', message: 'TRANSPORT' })
    expect(failure.cause).toBeUndefined()
    expect(calls).toBe(1)
    await session.close()
  })

  it.each([
    ['history', { sessionId: 'other', events: [] }],
    ['history', { sessionId: 'desk', events: [{}] }],
    ['history', { sessionId: 'desk', events: [], nextBefore: 3 }],
    ['usage', { sessionId: 'desk', usage: null }],
    ['usage', { sessionId: 'desk', usage: { attempts: -1 } }],
    ['usage', { sessionId: 'desk', usage: { attempts: 1, totalTokens: 'unavailable' } }],
  ])('refuses invalid %s documents', async (op, record) => {
    const session = open(async ({ stdout }) => {
      await stdout(Buffer.from(line(record)))
      return ok
    })
    await expect(session[op]()).rejects.toMatchObject({ code: 'INVALID_OUTPUT' })
    await session.close()
  })
})
