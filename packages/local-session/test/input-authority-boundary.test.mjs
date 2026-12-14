import { once } from 'node:events'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openTextSession } from '@ih-neo/core'
import { goalRoundInputId } from '@ih-neo/session-goal'
import { protectGoalTools } from '../src/goal-run-model.mjs'
import { projectCommands } from '../src/project-commands.mjs'
import * as shell from '../src/shell-input.mjs'

const job = {
  sessionId: 'session',
  birth: 'birth',
  id: 'interactive',
  runId: 'process',
  kind: 'project_shell',
  owned: true,
  interactive: true,
  status: 'running',
}
const goalInput = goalRoundInputId({ birth: job.birth, runId: 'run', goalId: 'goal', round: 1 })
const active = { goal: { status: 'active' }, controlRevision: 1 }
const input = { jobId: job.id, runId: job.runId, text: 'line\n', eof: false }
const calls = [
  { id: 'stdin', name: 'write_project_input', argumentsJson: JSON.stringify(input) },
  { id: 'sibling', name: 'next_write', argumentsJson: '{}' },
]

function memoryJournal() {
  const records = []
  const listeners = new Set()
  return {
    sessionId: job.sessionId,
    supportsToolFacts: true,
    read: async () => structuredClone(records),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async append(after, fact) {
      if (after !== records.length) throw Error('Unexpected journal revision')
      const record = { revision: after + 1, fact: structuredClone(fact) }
      records.push(record)
      for (const listener of listeners) listener(record)
      return record
    },
    facts: (type) => records.map((r) => r.fact).filter((fact) => fact.type === type),
  }
}

function acknowledge({ requestId, text, eof }) {
  return { requestId, bytes: Buffer.byteLength(text), eof }
}

function fixture() {
  // Share the real channel with the supervisor double without starting a shell.
  const inputs = shell.shellInputs()
  const factory = vi.spyOn(shell, 'shellInputs').mockReturnValueOnce(inputs)
  const commands = projectCommands({ root: 'fixture', scope: 'test' })
  factory.mockRestore()
  const send = vi.fn(async (request) => acknowledge(request))
  const record = vi.fn(async () => {})
  const detach = inputs.attach(job, { runId: job.runId, send }, new AbortController().signal, record)
  onTestFinished(detach)

  const get = vi.fn(async () => job)
  const write = commands.tools(job.sessionId, { get }).find((t) => t.definition.name === 'write_project_input')
  const execute = vi.spyOn(write, 'execute')
  const sibling = vi.fn(async () => ({ content: 'done' }))
  const next = {
    definition: { name: 'next_write', description: 'Independent write', inputSchema: { type: 'object' } },
    effect: 'write',
    execute: sibling,
  }
  const state = vi.fn(async () => active)
  const owner = {
    permit: { inputId: goalInput, signal: new AbortController().signal },
    data: { state: { current: goalInput, phase: 'reserved', controlRevision: active.controlRevision } },
  }
  const tools = protectGoalTools([write, next], { local: () => owner }, job.sessionId, job.birth, { state })
  const journal = memoryJournal()
  const requestApproval = vi.fn(async () => 'allow')
  const generate = vi.fn(async () => ({ type: 'end' })).mockResolvedValueOnce({ type: 'tools', calls })
  async function open() {
    const session = await openTextSession(journal, { generate }, { tools, requestApproval })
    onTestFinished(() => session.close())
    return session
  }
  return { open, journal, generate, requestApproval, state, execute, get, send, record, sibling }
}

it('continues the batch after an authorized goal input has a confirmed receipt', async () => {
  const f = fixture()
  const session = await f.open()
  await session.submit(goalInput, 'Send input.', { approval: 'ask-all' })
  expect((await session.settled(goalInput)).status).toBe('completed')
  expect(f.send).toHaveBeenCalledOnce()
  expect(f.record).toHaveBeenCalledWith({ ...acknowledge(f.send.mock.calls[0][0]), confirmed: true })
  expect(f.sibling).toHaveBeenCalledOnce()
  expect(f.generate).toHaveBeenCalledTimes(2)
  expect(session.unconfirmedTurn).toBeUndefined()
})

it.each(['lost acknowledgement', 'failed receipt storage', 'cancel after send'])(
  'holds an unconfirmed write through reopen until acknowledgement (%s)',
  async (loss) => {
    const f = fixture()
    const sent = Promise.withResolvers()
    const reply = Promise.withResolvers()
    f.send.mockImplementationOnce((request) => {
      sent.resolve(request)
      return reply.promise
    })
    if (loss === 'failed receipt storage') f.record.mockRejectedValueOnce(Error('Receipt unavailable'))

    const session = await f.open()
    await session.submit('run', 'Send input.', { approval: 'ask-all' })
    const request = await sent.promise
    expect(request).toMatchObject({ text: input.text, eof: input.eof })
    const queued = await session.submit('next', 'Continue.')
    const held = { code: 'TURN_OUTCOME_UNKNOWN', inputId: 'run' }
    if (loss === 'lost acknowledgement') reply.reject(Error('No reply'))
    if (loss === 'failed receipt storage') reply.resolve(acknowledge(request))
    if (loss === 'cancel after send') {
      await expect(session.cancel('run')).rejects.toMatchObject(held)
      reply.resolve(acknowledge(request))
    }
    await expect(session.settled('run')).rejects.toMatchObject(held)
    expect(session.unconfirmedTurn).toBe('run')
    expect(f.record).toHaveBeenCalledOnce()
    expect(f.record).toHaveBeenCalledWith({
      ...acknowledge(request),
      confirmed: loss === 'failed receipt storage',
    })
    expect(f.journal.facts('tool/request')).toMatchObject([{ calls }])
    expect(f.journal.facts('tool/result')).toMatchObject([
      { inputId: 'run', callId: 'stdin', errorCode: 'PROCESS_INPUT_UNCONFIRMED' },
    ])
    await expect(session.submit('another', 'More.')).rejects.toMatchObject(held)
    await session.close()

    const reopened = await f.open()
    expect(reopened.unconfirmedTurn).toBe('run')
    expect(reopened.input('next').status).toBe('queued')
    await expect(reopened.resumeQueuedInput('next', queued.admitted)).rejects.toMatchObject(held)
    await expect(reopened.settled('run')).rejects.toMatchObject(held)
    expect(f.generate).toHaveBeenCalledOnce()
    const { start } = reopened.input('run')
    expect((await reopened.acknowledgeInterruption('run', start)).status).toBe('interrupted')
    expect((await reopened.settled('next')).status).toBe('completed')
    expect(f.generate.mock.calls.map(([r]) => r.inputId)).toEqual(['run', 'next'])
    expect(f.requestApproval).toHaveBeenCalledOnce()
    expect(f.execute).toHaveBeenCalledOnce()
    expect(f.send).toHaveBeenCalledOnce()
    expect(f.sibling).not.toHaveBeenCalled()
  },
)

it.each(['jobs.get', 'goal authorization'])(
  'stops during %s without dispatching or persisting an unknown outcome',
  async (stage) => {
    const f = fixture()
    const checking = Promise.withResolvers()
    const goal = stage === 'goal authorization'
    const inputId = goal ? goalInput : 'run'
    const lookup = goal ? f.state : f.get
    lookup.mockImplementationOnce(async () => {
      const [, { signal }] = f.requestApproval.mock.calls[0]
      checking.resolve()
      await once(signal, 'abort')
      return goal ? active : job
    })
    const session = await f.open()
    await session.submit(inputId, 'Send input.', { approval: 'ask-all' })
    await checking.promise
    expect((await session.cancel(inputId)).status).toBe('stopped')
    expect(session.unconfirmedTurn).toBeUndefined()
    expect(f.journal.facts('turn/stopped')).toMatchObject([{ inputId }])
    expect(f.journal.facts('tool/result')).toEqual([])
    expect(f.requestApproval).toHaveBeenCalledOnce()
    expect(f.state).toHaveBeenCalledTimes(goal ? 1 : 0)
    expect(f.execute).toHaveBeenCalledTimes(goal ? 0 : 1)
    expect(f.get).toHaveBeenCalledTimes(goal ? 0 : 1)
    expect(f.send).not.toHaveBeenCalled()
    expect(f.record).not.toHaveBeenCalled()
    expect(f.sibling).not.toHaveBeenCalled()
    await session.close()

    const reopened = await f.open()
    expect(reopened.unconfirmedTurn).toBeUndefined()
    expect((await reopened.settled(inputId)).status).toBe('stopped')
    await reopened.submit('next', 'Continue.')
    expect((await reopened.settled('next')).status).toBe('completed')
    expect(f.generate.mock.calls.map(([r]) => r.inputId)).toEqual([inputId, 'next'])
  },
)
