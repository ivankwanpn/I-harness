import { expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { decodeTurnFact, openTextSession, replayTextHistory } from '@ih-neo/core'

it('limits revived queued inputs to capabilities explicitly available at cold admission', async () => {
  const j = journal([{ revision: 1, fact: { type: 'input/admitted', inputId: 'old', text: 'original' } }])
  const writer = {
    definition: { ...def, name: 'edit_file' },
    execute: vi.fn(async () => ({ content: 'edited' })),
  }
  const reader = { ...tool(async () => ({ content: 'read' })), requiresLiveAdmission: false }
  const advertised = []
  const model = {
    async generate(r, onText) {
      advertised.push(r.tools.map((t) => t.name))
      if (r.messages.at(-1).role === 'tool') {
        onText('finished')
        return completion
      }
      return { type: 'tools', calls: [call('single', 'src/file', 'edit_file')] }
    },
  }
  const s = await openTextSession(j.store, model, { tools: [reader, writer] })
  try {
    expect((await s.settled('old')).status).toBe('completed')
    expect(advertised[0]).toEqual(['read_file'])
    expect(writer.execute).not.toHaveBeenCalled()
    expect(j.data.find((r) => r.fact.type === 'tool/result').fact.errorCode).toBe('TOOL_UNAVAILABLE')
    await s.submit('old', 'original')
    expect(writer.execute).not.toHaveBeenCalled()
    await s.submit('fresh', 'new authority')
    await s.settled('fresh')
    expect(advertised[2]).toEqual(['read_file', 'edit_file'])
    expect(writer.execute).toHaveBeenCalledOnce()
  } finally {
    await s.close()
  }
})

function journal(prefix = []) {
  const data = structuredClone(prefix),
    listeners = new Set()
  const push = (r) => {
    for (const fn of listeners) fn(r)
  }
  const store = {
    sessionId: 's',
    supportsToolFacts: true,
    read: vi.fn(async () => data.slice()),
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    append: vi.fn(async (after, fact) => {
      if (after !== data.length) throw Error('wrong revision')
      const record = { revision: after + 1, fact: structuredClone(fact) }
      data.push(record)
      push(record)
      push(structuredClone(record))
      return record
    }),
  }
  return { data, store, push }
}
const call = (id, path = 'file.ts', name = 'read_file') => ({
  id,
  name,
  argumentsJson: JSON.stringify({ path }),
})
const def = {
  name: 'read_file',
  description: 'read a workspace file',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
}
const tool = (run) => ({ definition: def, execute: vi.fn(run) })
const completion = { type: 'end' }

it('binds only the filtered catalog at each step and keeps private results out of later turns', async () => {
  const j = journal()
  const seen = []
  const bodies = []
  const issued = new WeakSet()
  const read = { ...tool(async (_, ctx) => {
    bodies.push([ctx.callId, ctx.outerCallId, ctx.nestedCall])
    return { content: 'local intermediate result' }
  }), effect: 'read', concurrencySafe: true }
  const edit = {
    definition: { ...def, name: 'edit_file' }, effect: 'write', confirmEachCall: true,
    execute: vi.fn((_, ctx) => ({ content: issued.has(ctx) ? 'edited' : 'not bound' })),
  }
  const model = {
    async generate(r, emit) {
      expect(r.tools.map(t => t.name)).toEqual(['program'])
      expect(JSON.stringify(r.messages)).not.toContain('local intermediate result')
      if (r.messages.at(-1).role === 'user') {
        return { type: 'tools', calls: [call('outer', 'path', 'program')] }
      }
      emit('ok')
      return completion
    },
  }
  const approvals = []
  const s = await openTextSession(j.store, model, {
    tools: [read, edit],
    nestedToolCalls: true,
    requestApproval: async (call, ctx) => {
      issued.add(ctx)
      approvals.push([call.name, ctx.outerCallId])
      return 'allow'
    },
    completedContext: {
      inputText: () => undefined,
      toolResultText: (call, result) => call.name === 'program' && result.content.includes('local intermediate')
        ? 'result length only' : undefined,
    },
    toolEntry(bindings) {
      return {
        definition: { ...def, name: 'program' }, effect: 'read',
        async execute(_, context) {
          const result = await context.invokeNestedTool(call('nested-read'))
          const attempt = await context.invokeNestedTool(call('nested-write', 'src/x', 'edit_file'))
          const recurse = await context.invokeNestedTool(call('nested-program', 'src/x', 'program'))
          seen.push([bindings.map(b => [b.definition.name, b.concurrencySafe]), attempt.errorCode, recurse.errorCode])
          return result
        },
      }
    },
  })
  try {
    await s.submit('limited', 'one')
    expect((await s.settled('limited')).answer).toBe('ok')
    expect(edit.execute).not.toHaveBeenCalled()
    await s.submit('writer', 'two', { approval: 'ask-changes' })
    expect((await s.settled('writer')).answer).toBe('ok')
    expect(seen).toEqual([
      [[['read_file', true]], 'TOOL_UNAVAILABLE', 'TOOL_UNAVAILABLE'],
      [[['read_file', true], ['edit_file', false]], undefined, 'TOOL_UNAVAILABLE'],
    ])
    expect(approvals).toEqual([['edit_file', 'outer']])
    expect(issued.has(edit.execute.mock.calls[0][1])).toBe(true)
    expect(edit.execute).toHaveBeenCalledOnce()
    expect(bodies).toEqual(Array(2).fill(['nested-read', 'outer', true]))
    expect(j.data.filter(r => r.fact.type === 'tool/result').map(r => r.fact.content))
      .toEqual(['local intermediate result', 'local intermediate result'])
  } finally { await s.close() }
})

it('a projected program never leaves a second directly dispatchable route to the bound tools', async () => {
  const j = journal()
  const original = tool(async () => ({ content: 'must not run' }))
  const host = vi.fn(async () => ({ content: 'entry' }))
  const s = await openTextSession(j.store, {
    async generate(r, emit) {
      expect(r.tools.map(t => t.name)).toEqual(['program'])
      if (r.messages.at(-1).role === 'user') return { type: 'tools', calls: [call('direct')] }
      emit('done')
      return completion
    },
  }, {
    tools: [original], nestedToolCalls: true,
    toolEntry: () => ({ definition: { ...def, name: 'program' }, execute: host }),
  })
  try {
    await s.submit('attempt', 'one')
    await s.settled('attempt')
    expect(original.execute).not.toHaveBeenCalled()
    expect(host).not.toHaveBeenCalled()
    expect(j.data.find(r => r.fact.type === 'tool/result').fact.errorCode).toBe('TOOL_UNAVAILABLE')
  } finally { await s.close() }
})

it('exposes a discovered tool only on the next model step and resets selection for another input', async () => {
  const j = journal(),
    observed = [],
    execute = vi.fn(async () => ({ content: 'selected result' }))
  const hidden = { definition: { ...def, name: 'selected_tool' }, execute }
  const model = {
    async generate(r, emit) {
      observed.push([r.inputId, r.tools.map((t) => t.name)])
      const last = r.messages.at(-1)
      if (r.inputId === 'second') {
        emit('fresh')
        return completion
      }
      if (last.role === 'user')
        return {
          type: 'tools',
          calls: [call('select', 'tool', 'tool_search'), call('early', 'tool', 'selected_tool')],
        }
      if (last.callId === 'early') return { type: 'tools', calls: [call('allowed', 'tool', 'selected_tool')] }
      emit(last.content)
      return completion
    },
  }
  const s = await openTextSession(j.store, model, {
    openToolDiscovery: () => {
      let next = []
      return {
        tool: {
          definition: { ...def, name: 'tool_search' },
          execute: () => {
            next = [hidden]
            return { content: 'found' }
          },
        },
        takeSelected() {
          const result = next
          next = []
          return result
        },
      }
    },
  })
  try {
    await s.submit('first', 'choose')
    expect((await s.settled('first')).answer).toBe('selected result')
    await s.submit('second', 'another input')
    await s.settled('second')
    expect(execute).toHaveBeenCalledTimes(1)
    expect(
      j.data.find((r) => r.fact.type === 'tool/result' && r.fact.callId === 'early').fact.errorCode,
    ).toBe('TOOL_UNAVAILABLE')
    expect(observed).toEqual([
      ['first', ['tool_search']],
      ['first', ['tool_search', 'selected_tool']],
      ['first', ['tool_search', 'selected_tool']],
      ['second', ['tool_search']],
    ])
  } finally {
    await s.close()
  }
})
it('stops a pending decision independently of a delayed responder and ignores its eventual allow', async () => {
  const j = journal(),
    entered = Promise.withResolvers(),
    delayed = Promise.withResolvers()
  const handler = tool(async () => ({ content: 'unexpected' }))
  const s = await openTextSession(
    j.store,
    {
      async generate() {
        return { type: 'tools', calls: [call('request')] }
      },
    },
    {
      tools: [handler],
      requestApproval: () => {
        entered.resolve()
        return delayed.promise
      },
    },
  )
  try {
    await s.submit('i', 'stop', { approval: 'ask-all' })
    await entered.promise
    expect((await s.cancel('i')).status).toBe('stopped')
    delayed.resolve('allow')
    await s.close()
    expect(handler.execute).not.toHaveBeenCalled()
    expect(j.data.some((r) => r.fact.type === 'tool/approval')).toBe(false)
  } finally {
    delayed.resolve('deny')
    await s.close()
  }
})
it('commits each decision before its one effect and never asks for an unavailable capability', async () => {
  const j = journal(),
    effects = [],
    decisions = []
  const worker = tool(async ({ path }, { callId }) => {
    expect(j.data.at(-1).fact).toMatchObject({ type: 'tool/approval', callId, decision: 'allow' })
    effects.push(path)
    return { content: 'done' }
  })
  const model = {
    async generate(r) {
      return r.messages.at(-1).role === 'tool'
        ? completion
        : {
            type: 'tools',
            calls: [call('gone', 'not offered', 'absent'), call('first', 'one'), call('second', 'two')],
          }
    },
  }
  const session = await openTextSession(j.store, model, {
    tools: [worker],
    requestApproval: async (c, ctx, effect) => {
      expect(ctx.request).toBe(3)
      expect(effect).toBe('unclassified')
      decisions.push(c.id)
      return c.id === 'first' ? 'allow' : 'deny'
    },
  })
  try {
    await session.submit('a', 'batch', { approval: 'ask-changes' })
    await session.settled('a')
    expect(effects).toEqual(['one'])
    expect(decisions).toEqual(['first', 'second'])
    expect(j.data.filter((r) => r.fact.type === 'tool/result').map((r) => r.fact.errorCode)).toEqual([
      'TOOL_UNAVAILABLE',
      undefined,
      'TOOL_APPROVAL_DENIED',
    ])
    expect((await session.submit('a', 'batch')).approval).toBe('ask-changes')
    await expect(session.submit('a', 'batch', { approval: 'scoped' })).rejects.toMatchObject({
      code: 'INPUT_ID_CONFLICT',
    })
    expect(replayTextHistory(j.data).inputs[0].status).toBe('completed')
  } finally {
    await session.close()
  }
})
it('preserves queued approval on a cold writer without a responder or a live write grant', async () => {
  const j = journal([
    { revision: 1, fact: { type: 'input/admitted', inputId: 'a', text: 'cold', approval: 'ask-all' } },
  ])
  const handler = {
    ...tool(async () => ({ content: 'unexpected' })),
    requiresLiveAdmission: false,
    effect: 'read',
  }
  const session = await openTextSession(
    j.store,
    {
      async generate(r) {
        return r.messages.at(-1).role === 'tool' ? completion : { type: 'tools', calls: [call('c')] }
      },
    },
    { tools: [handler] },
  )
  try {
    await session.settled('a')
    expect(handler.execute).not.toHaveBeenCalled()
    expect(j.data.find((r) => r.fact.type === 'tool/result').fact.errorCode).toBe('TOOL_APPROVAL_UNAVAILABLE')
    expect(j.data.some((r) => r.fact.type === 'tool/approval')).toBe(false)
  } finally {
    await session.close()
  }
})
it('requires a durable approval receipt even after the human allowed a call', async () => {
  const j = journal(),
    append = j.store.append.getMockImplementation()
  j.store.append.mockImplementation((rev, fact) => {
    if (fact.type === 'tool/approval') throw Error('simulated journal write refusal')
    return append(rev, fact)
  })
  const handler = tool(async () => ({ content: 'not dispatched' }))
  const s = await openTextSession(
    j.store,
    {
      async generate() {
        return { type: 'tools', calls: [call('c')] }
      },
    },
    { tools: [handler], requestApproval: async () => 'allow' },
  )
  await s.submit('a', 'durable', { approval: 'ask-all' })
  await expect(s.settled('a')).rejects.toMatchObject({ code: 'APPEND_FAILED' })
  expect(handler.execute).not.toHaveBeenCalled()
  await s.close().catch(() => {})
  const reopened = await openTextSession(j.store, {
    async generate() {
      throw Error('Cold open must not dispatch')
    },
  })
  try {
    expect(reopened.unconfirmedTurn).toBe('a')
  } finally {
    await reopened.close()
  }
})
it('answers and cancels separate questions while the same OS shell is alive, then applies steering after its result', async () => {
  const j = journal(),
    started = Promise.withResolvers(),
    reply = Promise.withResolvers(),
    sideWaiting = Promise.withResolvers()
  const calls = [],
    commits = []
  let child, childExit, toolSignal, secondSignal
  const shell = tool(async (_args, ctx) => {
    toolSignal = ctx.signal
    const win = process.platform === 'win32'
    child = spawn(win ? process.env.ComSpec || 'cmd.exe' : '/bin/sh', win ? ['/d', '/q'] : ['-s'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    childExit = once(child, 'close')
    let output = ''
    child.stdout.on('data', (b) => {
      output += b.toString()
      if (output.includes('IH_RUNNING')) started.resolve()
    })
    child.stdin.write(win ? '@echo off\r\necho IH_RUNNING\r\n' : "printf 'IH_RUNNING\\n'\n")
    ctx.signal.addEventListener('abort', () => child.kill(), { once: true })
    const [code] = await childExit
    if (code !== 0 || !output.includes('IH_FINISHED')) throw Error('Incomplete fixture shell')
    return { content: 'native shell completed' }
  })
  const model = {
    async generate(r, emit) {
      if (r.purpose === 'aside') {
        expect(r.tools).toEqual([])
        expect(r.continuation).toBeUndefined()
        const data = JSON.parse(r.messages[0].content)
        expect(data.foreground.awaitingToolResult.callId).toBe('shell')
        if (data.question === 'cancel only me') {
          secondSignal = r.signal
          sideWaiting.resolve()
          return new Promise((_resolve, reject) =>
            r.signal.addEventListener('abort', () => reject(r.signal.reason), { once: true }),
          )
        }
        emit('The tool has not returned.')
        return completion
      }
      calls.push(r.messages.map((m) => m.content))
      if (calls.length === 1) return { type: 'tools', calls: [call('shell')] }
      emit('main completed')
      return completion
    },
  }
  const s = await openTextSession(j.store, model, { tools: [shell] })
  s.subscribe((n) => {
    if (n.type === 'committed') {
      commits.push(n.record.fact.type)
      if (n.record.fact.type === 'aside/end') reply.resolve()
    }
  })
  try {
    await s.submit('main', 'run the shell')
    await Promise.race([
      started.promise,
      s.settled('main').then(() => {
        throw Error('Shell did not start')
      }),
    ])
    const pid = child.pid
    expect(pid).toBeGreaterThan(0)
    await s.steer('direction', 'after shell, use this direction')
    await s.submit('next', 'separate future turn')
    const receipt = await s.aside('progress', 'what is still running?')
    await reply.promise
    expect(receipt.inputId).toBe('main')
    expect(s.asideState('progress')).toMatchObject({
      status: 'completed',
      answer: 'The tool has not returned.',
    })
    expect(child.exitCode).toBeNull()
    expect(process.kill(pid, 0)).toBe(true)
    expect(s.input('main').status).toBe('started')
    expect(s.input('next').status).toBe('queued')
    await s.aside('other', 'cancel only me')
    await sideWaiting.promise
    await s.cancelAside('other')
    expect(secondSignal.aborted).toBe(true)
    expect(toolSignal.aborted).toBe(false)
    expect(child.pid).toBe(pid)
    expect(child.exitCode).toBeNull()
    child.stdin.end(
      process.platform === 'win32'
        ? 'echo IH_FINISHED\r\nexit /b 0\r\n'
        : "printf 'IH_FINISHED\\n'\nexit 0\n",
    )
    await s.settled('main')
    await s.settled('next')
    expect(shell.execute).toHaveBeenCalledOnce()
    expect(commits.indexOf('aside/end')).toBeLessThan(commits.indexOf('tool/result'))
    expect(commits.indexOf('tool/result')).toBeLessThan(commits.indexOf('steer/applied'))
    expect(calls[1].at(-1)).toBe('after shell, use this direction')
    expect(JSON.stringify(calls)).not.toContain('what is still running?')
    expect(JSON.stringify(calls)).not.toContain('The tool has not returned.')
    expect(replayTextHistory(j.data)).toEqual(s.snapshot())
  } finally {
    if (child && child.exitCode === null) child.kill()
    await s.close()
  }
}, 20000)
it('applies original steering to its exact live turn before the separate FIFO input and deduplicates a lost reply', async () => {
  const j = journal(),
    entered = Promise.withResolvers(),
    finish = Promise.withResolvers()
  const calls = []
  const model = {
    async generate(request, emit) {
      calls.push({ id: request.inputId, messages: request.messages.map((m) => [m.role, m.content]) })
      if (calls.length === 1) {
        entered.resolve()
        await finish.promise
        emit('initial answer')
        return completion
      }
      emit(request.inputId === 'a' ? 'revised answer' : 'queued answer')
      return completion
    },
  }
  const s = await openTextSession(j.store, model)
  try {
    await expect(s.steer('early', 'keep as draft')).rejects.toMatchObject({ code: 'STEER_TARGET_CLOSED' })
    await s.submit('a', 'original')
    await entered.promise
    const start = s.input('a').start
    await s.submit('b', 'independent')
    const x = await s.steer('x', 'change scope')
    expect(x).toMatchObject({ inputId: 'a', start, status: 'pending' })
    expect(await s.steer('x', 'change scope')).toEqual(x)
    await expect(s.steer('x', 'different')).rejects.toMatchObject({ code: 'STEER_ID_CONFLICT' })
    await s.steer('skip', 'omit this')
    expect((await s.cancelSteer('skip')).status).toBe('cancelled')
    await s.steer('y', 'retain this')
    expect(calls).toHaveLength(1)
    finish.resolve()
    expect((await s.settled('a')).answer).toBe('revised answer')
    await s.settled('b')
    expect(calls.map((c) => c.id)).toEqual(['a', 'a', 'b'])
    expect(calls[1].messages).toEqual([
      ['user', 'original'],
      ['assistant', 'initial answer'],
      ['user', 'change scope'],
      ['user', 'retain this'],
    ])
    expect(calls[2].messages.at(-1)).toEqual(['user', 'independent'])
    expect((await s.steer('x', 'change scope')).status).toBe('applied')
    await expect(s.cancelSteer('x')).rejects.toMatchObject({ code: 'STEER_ALREADY_APPLIED' })
    expect(s.snapshot()).toEqual(replayTextHistory(j.data))
    expect(j.data.filter((r) => r.fact.type === 'turn/start')).toHaveLength(2)
  } finally {
    finish.resolve()
    await s.close()
  }
})

it('finishes an already committed tool batch with its original continuation before applying a steer', async () => {
  const j = journal(),
    entered = Promise.withResolvers(),
    proceed = Promise.withResolvers(),
    token = {}
  const reader = tool(async (_args, ctx) => {
    if (ctx.callId === 'first') {
      entered.resolve()
      await proceed.promise
    }
    return { content: ctx.callId }
  })
  let continued
  const model = {
    async generate(r, emit) {
      if (!r.continuation)
        return { type: 'tools', calls: [call('first'), call('second')], continuation: token }
      continued = r
      emit('used the change')
      return completion
    },
  }
  const s = await openTextSession(j.store, model, { tools: [reader] })
  try {
    await s.submit('a', 'initial')
    await entered.promise
    await s.steer('x', 'new detail')
    proceed.resolve()
    await s.settled('a')
    expect(continued.continuation).toBe(token)
    expect(continued.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user'])
    expect(continued.messages.at(-1).content).toBe('new detail')
    expect(j.data.map((r) => r.fact.type)).toEqual([
      'input/admitted',
      'turn/start',
      'tool/request',
      'steer/admitted',
      'tool/result',
      'tool/result',
      'steer/applied',
      'turn/end',
    ])
    expect(reader.execute).toHaveBeenCalledTimes(2)
  } finally {
    proceed.resolve()
    await s.close()
  }
})

it('retains an unapplied steer on Stop and never feeds it to the following input', async () => {
  const j = journal(),
    entered = Promise.withResolvers(),
    seen = []
  const model = {
    async generate(r, emit) {
      seen.push(r.messages.map((m) => m.content))
      if (r.inputId === 'a')
        return new Promise((_resolve, reject) => {
          r.signal.addEventListener('abort', () => reject(r.signal.reason), { once: true })
          entered.resolve()
        })
      emit('new')
      return completion
    },
  }
  const s = await openTextSession(j.store, model)
  try {
    await s.submit('a', 'first')
    await entered.promise
    await s.steer('pending', 'kept original')
    await s.submit('b', 'next')
    await s.cancel('a')
    await s.settled('b')
    expect(seen).toEqual([['first'], ['next']])
    expect((await s.steer('pending', 'kept original')).status).toBe('unapplied')
    expect(replayTextHistory(j.data).steering[0]).toMatchObject({
      text: 'kept original',
      status: 'unapplied',
    })
    await expect(s.steer('late', 'keep as draft')).rejects.toMatchObject({ code: 'STEER_TARGET_CLOSED' })
  } finally {
    await s.close()
  }
})
it('can finish a side question after the original foreground was stopped without reviving it', async () => {
  const j = journal(),
    mainReady = Promise.withResolvers(),
    sideReady = Promise.withResolvers(),
    answer = Promise.withResolvers(),
    done = Promise.withResolvers()
  let sideSignal
  const s = await openTextSession(j.store, {
    async generate(r, emit) {
      if (r.purpose === 'aside') {
        sideSignal = r.signal
        sideReady.resolve()
        await answer.promise
        emit('separate result')
        return completion
      }
      return new Promise((_ok, reject) => {
        r.signal.addEventListener('abort', () => reject(r.signal.reason), { once: true })
        mainReady.resolve()
      })
    },
  })
  s.subscribe((n) => {
    if (n.type === 'committed' && n.record.fact.type === 'aside/end') done.resolve()
  })
  try {
    await s.submit('a', 'work')
    await mainReady.promise
    await s.aside('q', 'status')
    await sideReady.promise
    await s.cancel('a')
    expect(sideSignal.aborted).toBe(false)
    expect(s.hasActiveAsides).toBe(true)
    answer.resolve()
    await done.promise
    expect(s.asideState('q')).toMatchObject({ status: 'completed', answer: 'separate result' })
    expect(s.input('a').status).toBe('stopped')
    expect(s.snapshot().messages).toEqual([])
    expect(replayTextHistory(j.data).asides[0].answer).toBe('separate result')
  } finally {
    answer.resolve()
    await s.close()
  }
})
it('refuses an ID-free steer caught behind a closing original turn instead of applying it to the next one', async () => {
  const j = journal(),
    beforeEnd = Promise.withResolvers(),
    allowEnd = Promise.withResolvers()
  const append = j.store.append.getMockImplementation(),
    seen = []
  j.store.append.mockImplementation(async (after, fact) => {
    if (fact.type === 'turn/end' && fact.inputId === 'a') {
      beforeEnd.resolve()
      await allowEnd.promise
    }
    return append(after, fact)
  })
  const s = await openTextSession(j.store, {
    async generate(r, emit) {
      seen.push(r.messages.map((m) => m.content))
      emit('answer')
      return completion
    },
  })
  try {
    await s.submit('a', 'original')
    await beforeEnd.promise
    const next = s.submit('b', 'next')
    const stale = s.steer('late', 'do not retarget')
    const rejection = expect(stale).rejects.toMatchObject({ code: 'STEER_TARGET_CLOSED' })
    allowEnd.resolve()
    await next
    await rejection
    await s.settled('b')
    expect(JSON.stringify(seen)).not.toContain('do not retarget')
    expect(j.data.some((r) => r.fact.type === 'steer/admitted')).toBe(false)
  } finally {
    allowEnd.resolve()
    await s.close()
  }
})
it('does not repeat a model effect after a persisted steer boundary loses its write acknowledgement', async () => {
  const j = journal(),
    entered = Promise.withResolvers(),
    release = Promise.withResolvers()
  const append = j.store.append.getMockImplementation()
  j.store.append.mockImplementation(async (after, fact) => {
    const r = await append(after, fact)
    if (fact.type === 'steer/applied') throw Error('lost boundary receipt')
    return r
  })
  const model = {
    generate: vi.fn(async (_r, emit) => {
      entered.resolve()
      await release.promise
      emit('previous output')
      return completion
    }),
  }
  const s = await openTextSession(j.store, model)
  try {
    await s.submit('a', 'original')
    await entered.promise
    await s.steer('update', 'change direction')
    const done = s.settled('a')
    release.resolve()
    await expect(done).rejects.toMatchObject({ component: 'journal' })
    expect(model.generate).toHaveBeenCalledOnce()
  } finally {
    release.resolve()
    await s.close()
  }
  const cold = await openTextSession(j.store, model)
  try {
    expect(cold.unconfirmedTurn).toBe('a')
    expect(cold.steerState('update').status).toBe('applied')
    expect(model.generate).toHaveBeenCalledOnce()
  } finally {
    await cold.close()
  }
})
it('selects a frozen completed prefix once per claim and preserves the active exchange and original revisions', async () => {
  const j = journal([
    { revision: 1, fact: { type: 'input/admitted', inputId: 'a', text: 'first' } },
    { revision: 2, fact: { type: 'turn/start', inputId: 'a' } },
    { revision: 3, fact: { type: 'input/admitted', inputId: 'b', text: 'discarded' } },
    { revision: 4, fact: { type: 'turn/end', inputId: 'a', start: 2, answer: 'yes' } },
    { revision: 5, fact: { type: 'turn/start', inputId: 'b' } },
    { revision: 6, fact: { type: 'turn/failed', inputId: 'b', start: 5, code: 'FAILED' } },
  ])
  const selected = [],
    observed = [],
    notices = []
  const recall = {
    ...tool(async () => ({ content: 'historical data' })),
    definition: { ...def, name: 'history_sample' },
  }
  const state = {
    completedTurns: 1,
    includedTurns: 0,
    dialogueOnlyTurns: 0,
    fullBytes: 80,
    selectedBytes: 2,
    budgetBytes: 2,
    firstTurnEnd: 4,
    throughRevision: 4,
  }
  const model = {
    async generate(request, emit) {
      observed.push(request)
      if (request.messages.at(-1).role === 'user')
        return { type: 'tools', calls: [call('lookup', 'x', 'history_sample')], continuation: state }
      emit('finished')
      return completion
    },
  }
  const s = await openTextSession(j.store, model, {
    selectHistory: (turns, current) => {
      selected.push({ turns, current })
      return { messages: [], tools: [recall], window: state }
    },
  })
  try {
    s.subscribe((n) => notices.push(n))
    await s.submit('now', 'current message')
    expect((await s.settled('now')).status).toBe('completed')
    expect(selected).toHaveLength(1)
    expect(selected[0].turns.map((t) => [t.inputId, t.revisions])).toEqual([['a', [1, 4]]])
    expect(Object.isFrozen(selected[0].turns[0].messages)).toBe(true)
    expect(observed[0].messages).toEqual([{ role: 'user', content: 'current message' }])
    expect(observed[1].messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool'])
    expect(observed[1].continuation).toBe(state)
    expect(observed[1].historyWindow).toBe(observed[0].historyWindow)
    expect(notices.filter((n) => n.type === 'context/window')).toHaveLength(1)
    expect(recall.execute).toHaveBeenCalledOnce()
    expect(s.snapshot().messages[0].content).toBe('first')
  } finally {
    await s.close()
  }
})
it('fails explicitly when selecting history fails, and does not issue a provider request after Stop during selection', async () => {
  const gate = Promise.withResolvers(),
    arrived = Promise.withResolvers(),
    aborted = Promise.withResolvers(),
    j = journal(),
    model = { generate: vi.fn() }
  const s = await openTextSession(j.store, model, {
    selectHistory: async (_turns, current) => {
      if (current.inputId === 'bad')
        throw Object.assign(Error('history policy failed'), { code: 'HISTORY_INVALID' })
      current.signal.addEventListener('abort', () => aborted.resolve(), { once: true })
      arrived.resolve()
      await gate.promise
    },
  })
  try {
    await s.submit('bad', 'first')
    expect(await s.settled('bad')).toMatchObject({
      status: 'failed',
      component: 'session',
      code: 'HISTORY_INVALID',
    })
    await s.submit('stop', 'second')
    await arrived.promise
    const cancelling = s.cancel('stop')
    await aborted.promise
    gate.resolve()
    expect((await cancelling).status).toBe('stopped')
    expect(model.generate).not.toHaveBeenCalled()
  } finally {
    gate.resolve()
    await s.close()
  }
})
it('ties live progress to its dispatch receipt, deduplicates phases and ignores stale callbacks', async () => {
  const j = journal(),
    notices = [],
    callbacks = []
  const reader = tool(async () => ({ content: 'read' }))
  const model = {
    async generate(req, onText) {
      callbacks.push(req.onActivity)
      if (callbacks.length === 1) {
        req.onActivity('receiving')
        req.onActivity('reasoning')
        req.onActivity('reasoning')
        req.onActivity('private string from a wrong adapter')
        return { type: 'tools', calls: [call('read')] }
      }
      callbacks[0]('quiet')
      req.onActivity('receiving')
      onText('done')
      return completion
    },
  }
  const s = await openTextSession(j.store, model, { tools: [reader] })
  try {
    s.subscribe((notice) => notices.push(notice))
    await s.submit('ask', 'Read.')
    expect((await s.settled('ask')).status).toBe('completed')
    callbacks[1]('quiet')
    expect(notices.filter((n) => n.type === 'model/activity').map((n) => [n.step, n.phase])).toEqual([
      [2, 'requesting'],
      [2, 'receiving'],
      [2, 'reasoning'],
      [4, 'requesting'],
      [4, 'receiving'],
    ])
    expect(notices.find((n) => n.type === 'assistant/chunk')).toMatchObject({
      inputId: 'ask',
      start: 2,
      step: 4,
      text: 'done',
    })
    expect(s.eventsAfter(0).map((r) => r.fact.type)).toEqual([
      'input/admitted',
      'turn/start',
      'tool/request',
      'tool/result',
      'turn/end',
    ])
    await s.submit('ask', 'Read.')
    expect(callbacks).toHaveLength(2)
  } finally {
    await s.close()
  }
})
it('executes each durable call once, commits results in order and reuses the entire exchange as model context', async () => {
  const j = journal(),
    a = call('a'),
    b = call('b', 'lib.ts'),
    contexts = []
  const reader = tool(async (args, ctx) => {
    expect(j.data.at(-1).fact.type).toBe(ctx.callId === 'a' ? 'tool/request' : 'tool/result')
    return { content: 'contents ' + args.path }
  })
  const model = {
    generate: vi.fn(async (req, emit) => {
      contexts.push(req.messages)
      if (req.messages.at(-1).role === 'user' && req.inputId === 'ask') {
        expect(req.tools.map((x) => x.name)).toEqual(['read_file'])
        emit('Looking.')
        return { type: 'tools', calls: [a, b] }
      }
      emit('done')
      return completion
    }),
  }
  const s = await openTextSession(j.store, model, { tools: [reader] })
  try {
    await Promise.all([s.submit('ask', 'inspect'), s.submit('ask', 'inspect')])
    expect((await s.settled('ask')).answer).toBe('done')
    const msgs = [
      { role: 'user', content: 'inspect' },
      { role: 'assistant', content: 'Looking.', toolCalls: [a, b] },
      { role: 'tool', callId: 'a', content: 'contents file.ts' },
      { role: 'tool', callId: 'b', content: 'contents lib.ts' },
    ]
    expect(contexts[1]).toEqual(msgs)
    expect(s.snapshot().messages).toEqual([...msgs, { role: 'assistant', content: 'done' }])
    expect(s.eventsAfter(2).map((r) => r.fact.type)).toEqual([
      'tool/request',
      'tool/result',
      'tool/result',
      'turn/end',
    ])
    expect(reader.execute).toHaveBeenCalledTimes(2)
    expect(replayTextHistory(j.data)).toEqual(s.snapshot())
    await s.submit('next', 'next')
    await s.settled('next')
    expect(contexts[2]).toEqual([
      ...msgs,
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'next' },
    ])
    expect(j.store.read).toHaveBeenCalledTimes(1)
  } finally {
    await s.close()
  }
})
it('returns an unavailable capability to the model and isolates genuine tool failures', async () => {
  const j = journal(),
    primary = Object.assign(Error('reader close failed'), { code: 'READER_CLOSE_FAILED' })
  const reader = tool(async () => {
    throw primary
  })
  const model = {
    async generate(r, emit) {
      if (r.messages.at(-1).role === 'tool') {
        expect(r.messages.at(-1).isError).toBe(true)
        emit('unavailable')
        return completion
      }
      return {
        type: 'tools',
        calls: [call('one', 'x', r.inputId === 'unknown' ? 'not_registered' : 'read_file')],
      }
    },
  }
  const s = await openTextSession(j.store, model, { tools: [reader] }),
    faults = []
  s.subscribe((e) => {
    if (e.type === 'fault') faults.push(e.error)
  })
  try {
    await s.submit('unknown', 'ask')
    expect((await s.settled('unknown')).answer).toBe('unavailable')
    expect(reader.execute).not.toHaveBeenCalled()
    expect(j.data.find((r) => r.fact.type === 'tool/result').fact.errorCode).toBe('TOOL_UNAVAILABLE')
    await s.submit('failure', 'again')
    expect(await s.settled('failure')).toMatchObject({
      status: 'failed',
      code: 'READER_CLOSE_FAILED',
      component: 'tool',
    })
    expect(faults[0].cause).toBe(primary)
    expect(replayTextHistory(j.data).inputs[1].component).toBe('tool')
  } finally {
    await s.close()
  }
})
it('refuses a tool-enabled open on a text-only journal before reading or appending', async () => {
  const j = journal()
  j.store.supportsToolFacts = false
  await expect(
    openTextSession(
      j.store,
      {
        async generate() {
          return completion
        },
      },
      { tools: [tool(async () => ({ content: 'a' }))] },
    ),
  ).rejects.toMatchObject({ code: 'JOURNAL_TOOL_SUPPORT_REQUIRED' })
  expect(j.store.read).not.toHaveBeenCalled()
  expect(j.data).toEqual([])
})
it('finishes a long turn by default and can stop a later long turn at its original request', async () => {
  const j = journal()
  const reader = tool(async () => ({ content: 'read' }))
  const waiting = Promise.withResolvers()
  const issued = new Map()
  const model = {
    async generate(request, onText) {
      const id = request.inputId
      const count = issued.get(id) ?? 0
      const target = id === 'complete' ? 80 : 64
      if (count < target) {
        expect(request.tools.map((t) => t.name)).toEqual(['read_file'])
        issued.set(id, count + 1)
        return { type: 'tools', calls: [call(id + count)] }
      }
      if (id === 'complete') {
        onText('finished eighty reads')
        return completion
      }
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
        waiting.resolve()
      })
    },
  }
  const s = await openTextSession(j.store, model, { tools: [reader] })
  try {
    await s.submit('complete', 'read all')
    expect(await s.settled('complete')).toMatchObject({ status: 'completed', answer: 'finished eighty reads' })
    await s.submit('stop', 'read until stopped')
    await waiting.promise
    await s.cancel('stop')
    expect(await s.settled('stop')).toMatchObject({ status: 'stopped' })
    expect(reader.execute).toHaveBeenCalledTimes(144)
    expect(j.data.filter((r) => r.fact.type === 'tool/result')).toHaveLength(144)
  } finally {
    await s.close()
  }
})

it('keeps a committed excerpt identical through native continuation, with the original result intact offline', async () => {
  const j = journal(),
    handle = Object.freeze({}),
    original = '原始輸出'.repeat(5000)
  const source = tool(async () => ({ content: original, errorCode: 'SOURCE_DIAGNOSTIC' }))
  const pages = tool(async () => ({ content: 'page' }))
  pages.definition = { ...def, name: 'read_tool_result' }
  let firstView,
    owner,
    count = 0
  const model = {
    async generate(request, emit) {
      count++
      if (count === 1) {
        expect(request.tools.map((t) => t.name)).toEqual(['read_file'])
        return { type: 'tools', calls: [call('one')], continuation: handle }
      }
      expect(request.continuation).toBe(handle)
      if (count === 2) {
        firstView = request.messages.at(-1)
        expect(firstView).toMatchObject({
          content: 'excerpt',
          callId: 'one',
          isError: true,
          errorCode: 'SOURCE_DIAGNOSTIC',
        })
        expect(request.tools.map((t) => t.name)).toEqual(['read_file', 'read_tool_result'])
        return { type: 'tools', calls: [call('two', 'unused', 'read_tool_result')], continuation: handle }
      }
      expect(request.messages[2]).toBe(firstView)
      expect(request.messages.at(-1).content).toBe('page')
      emit('finished')
      return completion
    },
  }
  const s = await openTextSession(j.store, model, {
    tools: [source],
    openToolResultPages(claim) {
      owner = claim
      return { reader: pages, present: (_rev, name) => (name === 'read_file' ? 'excerpt' : undefined) }
    },
  })
  try {
    await s.submit('i', 'inspect')
    expect((await s.settled('i')).answer).toBe('finished')
    expect(owner.isActive()).toBe(false)
    expect(s.snapshot().messages.find((m) => m.callId === 'one').content).toBe(original)
    expect(replayTextHistory(j.data).messages.find((m) => m.callId === 'one').content).toBe(original)
    expect(source.execute).toHaveBeenCalledOnce()
  } finally {
    await s.close()
  }
})

it('passes the full last result when the caller explicitly exhausted its tool allowance', async () => {
  const original = 'full'.repeat(8000)
  const source = tool(async () => ({ content: original }))
  const openPages = vi.fn(() => {
    throw Error('No reader is available on a text-only last step')
  })
  const model = {
    async generate(request, emit) {
      if (request.messages.at(-1).role === 'user') return { type: 'tools', calls: [call('one')] }
      expect(request.tools).toEqual([])
      expect(request.messages.at(-1).content).toBe(original)
      emit('done')
      return completion
    },
  }
  const s = await openTextSession(journal().store, model, {
    tools: [source],
    maxToolCalls: 1,
    openToolResultPages: openPages,
  })
  try {
    await s.submit('i', 'inspect')
    expect((await s.settled('i')).answer).toBe('done')
    expect(openPages).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})

it('bounds calls across multiple model steps before issuing the over-budget batch', async () => {
  const j = journal(),
    reader = tool(async () => ({ content: 'ok' })),
    model = { generate: vi.fn(async () => ({ type: 'tools', calls: [call('repeated')] })) }
  const s = await openTextSession(j.store, model, { tools: [reader], maxToolCalls: 1 })
  try {
    await s.submit('i', 'ask')
    expect(await s.settled('i')).toMatchObject({
      status: 'failed',
      code: 'TOOL_CALL_LIMIT',
      component: 'session',
    })
    expect(reader.execute).toHaveBeenCalledTimes(1)
    expect(model.generate).toHaveBeenCalledTimes(2)
    expect(model.generate.mock.calls[1][0].tools).toEqual([])
    expect(j.data.filter((r) => r.fact.type === 'tool/request')).toHaveLength(1)
  } finally {
    await s.close()
  }
})
it.each(['tool/request', 'tool/result'])(
  'does not issue an effect after a lost %s receipt or on subsequent replay',
  async (type) => {
    const j = journal(),
      append = j.store.append.getMockImplementation(),
      reader = tool(async () => ({ content: 'known' }))
    const model = { generate: vi.fn(async () => ({ type: 'tools', calls: [call('a')] })) }
    j.store.append.mockImplementation(async (after, fact) => {
      const r = await append(after, fact)
      if (fact.type === type) throw Error('lost reply')
      return r
    })
    const s = await openTextSession(j.store, model, { tools: [reader] })
    await s.submit('i', 'ask')
    await expect(s.settled('i')).rejects.toMatchObject({ component: 'journal' })
    await s.close()
    const reopened = await openTextSession(j.store, model, { tools: [reader] })
    try {
      expect(reopened.unconfirmedTurn).toBe('i')
      expect(j.data.at(-1).fact.type).toBe(type)
      expect(model.generate).toHaveBeenCalledTimes(1)
      expect(reader.execute).toHaveBeenCalledTimes(type === 'tool/result' ? 1 : 0)
      await reopened.acknowledgeInterruption('i', 2)
      expect((await reopened.submit('i', 'ask')).status).toBe('interrupted')
    } finally {
      await reopened.close()
    }
  },
)
it.each(['cancel', 'close'])(
  'drains an issued tool on %s and preserves its actual result without another model call',
  async (operation) => {
    const j = journal(),
      began = Promise.withResolvers(),
      release = Promise.withResolvers(),
      aborted = Promise.withResolvers()
    const reader = tool(async (args, ctx) => {
      ctx.signal.addEventListener('abort', () => aborted.resolve(), { once: true })
      began.resolve()
      await release.promise
      return { content: 'actually completed' }
    })
    const model = { generate: vi.fn(async () => ({ type: 'tools', calls: [call('first'), call('never')] })) }
    const s = await openTextSession(j.store, model, { tools: [reader] })
    try {
      await s.submit('i', 'ask')
      await began.promise
      const stopping = operation === 'cancel' ? s.cancel('i') : s.close()
      await aborted.promise
      expect(j.data.at(-1).fact.type).toBe('tool/request')
      release.resolve()
      await stopping
      expect(reader.execute).toHaveBeenCalledTimes(1)
      expect(model.generate).toHaveBeenCalledTimes(1)
      expect(j.data.filter((r) => r.fact.type === 'tool/result').map((r) => r.fact.content)).toEqual([
        'actually completed',
      ])
      expect(j.data.at(-1).fact.type).toBe(operation === 'cancel' ? 'turn/stopped' : 'tool/result')
    } finally {
      release.resolve()
      await s.close()
    }
  },
)
it('records explicit cancellation as turn/stopped when the provider rejects with a distinct AbortError', async () => {
  const j = journal(), started = Promise.withResolvers()
  const model = {
    generate: vi.fn(async (request) => {
      started.resolve()
      await new Promise((_, reject) => {
        request.signal.addEventListener('abort', () => {
          // Provider/transport wrappers may create a new AbortError rather than throwing signal.reason itself.
          reject(Object.assign(new Error('provider transport aborted'), { name: 'AbortError', code: 'ABORTED' }))
        }, { once: true })
      })
    }),
  }
  const s = await openTextSession(j.store, model)
  try {
    await s.submit('i', 'ask')
    await started.promise
    await s.cancel('i')
    expect(j.data.at(-1).fact.type).toBe('turn/stopped')
    expect(j.data.some((record) => record.fact.type === 'turn/failed')).toBe(false)
  } finally {
    await s.close()
  }
})

it.each([{ name: 'AbortError' }, { code: 'ABORTED' }])(
  'closes a streaming provider with a wrapped abort but leaves the original claim for recovery',
  async (shape) => {
    const j = journal(), started = Promise.withResolvers()
    const model = { generate: vi.fn(async (request) => {
      started.resolve()
      return new Promise((_, reject) => request.signal.addEventListener('abort',
        () => reject(Object.assign(Error('transport stopped'), shape)), { once: true }))
    }) }
    const s = await openTextSession(j.store, model)
    await s.submit('i', 'ask')
    await started.promise
    await s.close()
    expect(j.data.map((r) => r.fact.type)).toEqual(['input/admitted', 'turn/start'])
    const again = await openTextSession(j.store, model)
    try {
      expect(again.unconfirmedTurn).toBe('i')
      expect(model.generate).toHaveBeenCalledOnce()
    } finally {
      await again.close()
    }
  },
)

it('still reports an unrelated transport error during close', async () => {
  const j = journal(), started = Promise.withResolvers()
  const s = await openTextSession(j.store, { async generate(request) {
    started.resolve()
    return new Promise((_, reject) => request.signal.addEventListener('abort',
      () => reject(Object.assign(Error('bad response'), { code: 'SERVER' })), { once: true }))
  } })
  await s.submit('i', 'ask')
  await started.promise
  await expect(s.close()).rejects.toMatchObject({ component: 'model', code: 'SERVER' })
})

it('keeps missing, out-of-order and duplicate tool results out of replay', () => {
  const j = [
    { revision: 1, fact: { type: 'input/admitted', inputId: 'i', text: 'a' } },
    { revision: 2, fact: { type: 'turn/start', inputId: 'i' } },
    {
      revision: 3,
      fact: { type: 'tool/request', inputId: 'i', start: 2, text: '', calls: [call('a'), call('b')] },
    },
  ]
  const res = { type: 'tool/result', inputId: 'i', start: 2, request: 3, callId: 'a', content: 'a' }
  for (const fact of [
    { ...res, request: 2 },
    { ...res, callId: 'b' },
    { type: 'turn/end', inputId: 'i', start: 2, answer: 'early' },
  ])
    expect(() => replayTextHistory([...j, { revision: 4, fact }])).toThrow()
  expect(() => replayTextHistory([...j, { revision: 4, fact: res }, { revision: 5, fact: res }])).toThrow()
  expect(() => decodeTurnFact({ ...j[2].fact, calls: [call('a'), call('a')] })).toThrow()
})
