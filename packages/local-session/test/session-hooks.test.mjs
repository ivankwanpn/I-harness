import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createOperatorQuestions, localWorkspace, withResource } from '@ih-neo/local-session'

const sessionId = 'fixture-hook-session'
const prompt = 'Synthetic request about /fixture/private/document.txt'
const answer = 'Synthetic reply for the operator'
const model = {
  async generate(_request, emit) {
    emit(answer)
    return { type: 'end' }
  },
}

async function fixture() {
  const runtime = process.env.IH_AUDIT_GATEWAY
  if (!runtime) throw new Error('Session hook tests require IH_AUDIT_GATEWAY')
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-session-hooks-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await scratch.remove()
  })
  vi.stubEnv('IH_CONFIG_DIR', path.join(scratch.path, 'settings'))
  vi.stubEnv('IH_NEO_SEARCH_ENDPOINT', undefined)
  const project = path.join(scratch.path, 'project')
  await mkdir(project)
  const ws = await localWorkspace(project, { home: path.join(scratch.path, 'state'), runtime })
  onTestFinished(() => ws.close())
  const location = ws.location(sessionId)
  return async function run(
    {
      handlers,
      workspaceId = ws.sessionScope,
      events = ['turn/end', 'question/pending'],
      timeoutMs = 5000,
      existing = false,
      client = model,
      operatorQuestions,
    },
    check,
  ) {
    return withResource(await location.writer(existing), async (writer) => {
      const execution = await location.execute(writer, client, {
        operatorQuestions,
        notificationHooks: {
          handlers,
          grants: [{ name: 'notify', workspaceId, events }],
          timeoutMs,
        },
      })
      return withResource(execution, check)
    })
  }
}

async function completion(session, id) {
  expect(await session.settled(id)).toMatchObject({ status: 'completed', answer })
  const { fact, revision } = session.eventsAfter(0).at(-1)
  expect(fact).toMatchObject({ type: 'turn/end', inputId: id })
  return { type: 'turn/end', revision }
}

async function turn(execution, id) {
  await execution.submit(id, prompt)
  return completion(execution.session, id)
}

it('delivers only the live question and the committed outcome, without text, paths or IDs', async () => {
  const run = await fixture()
  const notify = vi.fn()
  const calls = [
    { id: 'find', name: 'tool_search', argumentsJson: JSON.stringify({ names: ['ask_user_questions'] }) },
    {
      id: 'ask',
      name: 'ask_user_questions',
      argumentsJson: JSON.stringify({
        questions: [{ id: 'file', label: 'File', question: 'Use /fixture/private/document.txt?' }],
      }),
    },
  ]
  const client = {
    async generate(request, emit) {
      if (calls.length) return { type: 'tools', calls: [calls.shift()] }
      return model.generate(request, emit)
    },
  }
  let hooks
  const waits = []
  const operatorQuestions = createOperatorQuestions((_id, item) => {
    waits.push(hooks.pending('question/pending', item !== null))
  })
  await run({ handlers: { notify }, client, operatorQuestions }, async (execution) => {
    hooks = execution.hooks
    expect(hooks?.pending).toBeTypeOf('function')
    const { session } = execution
    // Acknowledge the question result only. The execution owns turn notifications.
    const detach = session.subscribe(({ type, record }) => {
      if (type === 'committed' && record.fact.type === 'tool/result')
        operatorQuestions.committed(sessionId, record)
    })
    try {
      await execution.submit('fixture-question', prompt)
      const item = await vi.waitUntil(() => operatorQuestions.get(sessionId), { timeout: 3000 })
      operatorQuestions.touch(sessionId, item.token)
      expect(waits).toHaveLength(2)
      expect(await waits[0]).toStrictEqual([{ name: 'notify', status: 'completed' }])
      expect(await waits[1]).toStrictEqual([])
      expect(notify.mock.calls).toStrictEqual([[{ type: 'question/pending' }, expect.any(AbortSignal)]])
      await operatorQuestions.answer(sessionId, item.token, { requestId: item.requestId, status: 'dismissed' })
      expect(waits).toHaveLength(3)
      expect(await waits[2]).toStrictEqual([])
      const end = await completion(session, 'fixture-question')
      expect(notify.mock.calls).toStrictEqual([
        [{ type: 'question/pending' }, expect.any(AbortSignal)],
        [end, expect.any(AbortSignal)],
      ])
      for (const [event] of notify.mock.calls) expect(Object.isFrozen(event)).toBe(true)
    } finally {
      detach()
      operatorQuestions.close()
    }
  })
})

it('cancels in-flight delivery on close and observes only new turns when reopening the same journal', async () => {
  const run = await fixture()
  const notify = vi.fn(() => new Promise(() => {}))
  let previous, first
  await run({ handlers: { notify } }, async (execution) => {
    previous = execution.hooks
    first = await turn(execution, 'first')
    expect(notify.mock.calls).toStrictEqual([[first, expect.any(AbortSignal)]])
    expect(notify.mock.calls[0][1].aborted).toBe(false)
  })
  expect(notify.mock.calls[0][1].aborted).toBe(true)
  expect(await previous.pending('question/pending', true)).toStrictEqual([])
  const reopened = vi.fn()
  await run({ handlers: { notify: reopened }, existing: true }, async (execution) => {
    expect(execution.session.snapshot().revision).toBe(first.revision)
    expect(reopened).not.toHaveBeenCalled()
    const next = await turn(execution, 'second')
    expect(next.revision).toBeGreaterThan(first.revision)
    expect(reopened.mock.calls).toStrictEqual([[next, expect.any(AbortSignal)]])
  })
  expect(notify).toHaveBeenCalledTimes(1)
})

it('rejects a registration granted to another workspace at execute time', async () => {
  const run = await fixture()
  const notify = vi.fn()
  await expect(run({ handlers: { notify }, workspaceId: '0'.repeat(64) }, () => {})).rejects.toMatchObject({
    code: 'WORKSPACE_MISMATCH',
  })
  expect(notify).not.toHaveBeenCalled()
})

it('delivers only the granted event to the named handler', async () => {
  const run = await fixture()
  const notify = vi.fn()
  const ungranted = vi.fn()
  const client = {
    async generate(request, emit) {
      if (request.inputId === 'failed') throw new Error('Synthetic failure')
      return model.generate(request, emit)
    },
  }
  await run({ handlers: { ungranted, notify }, events: ['turn/failed'], client }, async (execution) => {
    expect(await execution.hooks.pending('question/pending', true)).toStrictEqual([])
    expect(await execution.hooks.pending('question/pending', false)).toStrictEqual([])
    await turn(execution, 'unselected')
    expect(notify).not.toHaveBeenCalled()
    await execution.submit('failed', prompt)
    expect(await execution.session.settled('failed')).toMatchObject({ status: 'failed', code: 'MODEL_FAILED' })
    const { revision } = execution.session.snapshot()
    expect(notify.mock.calls).toStrictEqual([[{ type: 'turn/failed', revision }, expect.any(AbortSignal)]])
  })
  expect(ungranted).not.toHaveBeenCalled()
})

it('isolates callback failures and timeouts from the current and subsequent turns', async () => {
  const run = await fixture()
  const notify = vi
    .fn()
    .mockImplementationOnce(() => {
      throw new Error('Synthetic notification failure')
    })
    .mockImplementationOnce(() => new Promise(() => {}))
  await run({ handlers: { notify }, timeoutMs: 25 }, async (execution) => {
    const first = await turn(execution, 'throw')
    const second = await turn(execution, 'timeout')
    expect(notify).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(notify.mock.calls[1][1].aborted).toBe(true))
    const third = await turn(execution, 'continue')
    expect(notify.mock.calls.map(([event]) => event)).toStrictEqual([first, second, third])
  })
})
