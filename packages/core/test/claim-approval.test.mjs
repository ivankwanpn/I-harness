import { expect, it, onTestFinished, vi } from 'vitest'
import { completedTextTurns, openTextSession, replayTextHistory } from '@ih-neo/core'

const end = { type: 'end' }
const batch = (...names) => ({
  type: 'tools',
  calls: names.map((name) => ({ id: name, name, argumentsJson: '{}' })),
})
const tool = (name, requiredApprovalPolicy, options = {}) => ({
  definition: { name, description: name, inputSchema: { type: 'object' } },
  effect: 'read',
  requiredApprovalPolicy,
  execute: vi.fn(async () => ({ content: name })),
  ...options,
})
const names = (request) => request.tools.map((t) => t.name)
const change = (session, policy) => {
  const { inputId, start, revision } = session.approvalState()
  return session.setApproval(inputId, start, revision, policy)
}

function memory(...prefix) {
  const records = prefix.map((fact, index) => ({ revision: index + 1, fact }))
  const listeners = new Set()
  return {
    sessionId: 'fixture',
    supportsToolFacts: true,
    records,
    facts: (type) => records.map((r) => r.fact).filter((f) => f.type === type),
    read: async () => structuredClone(records),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async append(after, fact) {
      if (records.length !== after) throw Error('Unexpected revision')
      const record = { revision: after + 1, fact: structuredClone(fact) }
      records.push(record)
      for (const listener of listeners) listener(record)
      return record
    },
  }
}

async function open({ journal = memory(), generate = vi.fn(async () => end), ...options }) {
  const session = await openTextSession(journal, { generate }, options)
  onTestFinished(() => session.close())
  return { session, journal, generate }
}

function discoveryClaims(openToolDiscovery) {
  return openToolDiscovery.mock.calls.map(([live, policy, restrictConfirmedTools]) =>
    [live, policy, restrictConfirmedTools()])
}

it('reads the host policy at queue claim and keeps the original admission and first step', async () => {
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const journal = memory()
  let policy
  const claimApproval = vi.fn(() => policy)
  const openToolDiscovery = vi.fn()
  const requestApproval = vi.fn(async () => 'allow')
  const read = tool('read', 'ask-all', { requiresLiveAdmission: false })
  const live = tool('live', 'ask-all')
  const old = tool('old', 'full-access', { requiresLiveAdmission: false })
  const generate = vi.fn(async (req) => {
    if (req.inputId === 'first') {
      started.resolve()
      return finish.promise
    }
    return req.step === req.start ? batch('read', 'live', 'old') : end
  })
  const { session } = await open({
    journal,
    generate,
    claimApproval,
    openToolDiscovery,
    requestApproval,
    tools: [read, live, old],
  })
  await session.submit('first', 'first')
  await started.promise
  try {
    await session.submit('next', 'queued', { approval: 'full-access', allowLiveTools: false })
    await session.submit('skip', 'cancelled')
    expect((await session.cancel('skip')).status).toBe('cancelled')
    expect(claimApproval).toHaveBeenCalledOnce()
    policy = 'ask-all'
  } finally {
    finish.resolve(end)
  }
  expect(await session.settled('next')).toMatchObject({ status: 'completed', approval: 'full-access' })
  const { start } = session.input('next')
  expect(claimApproval.mock.calls).toEqual([
    [{ sessionId: 'fixture', inputId: 'first', start: 2, policy: 'scoped', fresh: true }],
    [{ sessionId: 'fixture', inputId: 'next', start, policy: 'full-access', fresh: true }],
  ])
  expect(journal.facts('input/admitted')[1]).toEqual({
    type: 'input/admitted',
    inputId: 'next',
    text: 'queued',
    approval: 'full-access',
  })
  expect(journal.records[start - 1].fact).toEqual({ type: 'turn/start', inputId: 'next' })
  expect(journal.facts('turn/approval-policy')).toEqual([
    { type: 'turn/approval-policy', inputId: 'next', start, previousRevision: start, policy },
  ])
  expect(discoveryClaims(openToolDiscovery)).toEqual([
    [true, 'scoped', false],
    [false, policy, false],
  ])
  const first = generate.mock.calls[1][0]
  expect(first).toMatchObject({ start, step: start, approval: policy })
  expect(first.tools).toEqual([read.definition])
  expect(read.execute).toHaveBeenCalledOnce()
  expect(live.execute).not.toHaveBeenCalled()
  expect(old.execute).not.toHaveBeenCalled()
  expect(requestApproval).toHaveBeenCalledOnce()
  expect(requestApproval.mock.calls[0][3]).toMatchObject({ policy, revision: start + 1 })
  expect(journal.facts('tool/result').map((f) => f.errorCode)).toEqual([
    undefined,
    'TOOL_UNAVAILABLE',
    'TOOL_UNAVAILABLE',
  ])
  expect(completedTextTurns(journal.records)[1].revisions).not.toContain(start + 1)
  expect(replayTextHistory(journal.records)).toEqual(session.snapshot())
  expect((await session.submit('next', 'queued', { approval: 'full-access' })).start).toBe(start)
  expect(claimApproval).toHaveBeenCalledTimes(2)
})

it('checks a cold queue before restoring its model without granting live or per-call tools', async () => {
  const binding = { version: 1, profile: 'synthetic', model: 'fixture', fingerprint: '1'.repeat(64) }
  const journal = memory({ type: 'input/admitted', inputId: 'cold', text: 'queued', binding })
  const claimApproval = vi.fn(() => 'full-access')
  const openToolDiscovery = vi.fn()
  const read = tool('read', 'full-access', { requiresLiveAdmission: false })
  const live = tool('live', 'full-access')
  const confirm = tool('confirm', 'full-access', { requiresLiveAdmission: false, confirmEachCall: true })
  const restored = vi
    .fn()
    .mockResolvedValueOnce(batch('live', 'confirm', 'read'))
    .mockResolvedValue(end)
  const restoreModel = vi.fn(async () => ({ generate: restored }))
  const { session, generate } = await open({
    journal,
    claimApproval,
    restoreModel,
    openToolDiscovery,
    tools: [live, confirm, read],
    requestApproval: async () => 'allow',
  })
  expect((await session.settled('cold')).status).toBe('completed')
  expect(claimApproval.mock.calls).toEqual([
    [{ sessionId: 'fixture', inputId: 'cold', start: 2, policy: 'scoped', fresh: false }],
  ])
  expect(discoveryClaims(openToolDiscovery)).toEqual([[false, 'full-access', true]])
  expect(restoreModel.mock.calls[0][0]).toEqual(binding)
  expect(generate).not.toHaveBeenCalled()
  expect(restored.mock.calls[0][0]).toMatchObject({ step: 2, start: 2, approval: 'full-access' })
  expect(restored.mock.calls.map(([req]) => names(req))).toEqual([['read'], ['read']])
  expect(journal.facts('tool/result').map((f) => f.errorCode)).toEqual([
    'TOOL_UNAVAILABLE',
    'TOOL_APPROVAL_UNAVAILABLE',
    undefined,
  ])
  expect(live.execute).not.toHaveBeenCalled()
  expect(confirm.execute).not.toHaveBeenCalled()
  expect(read.execute).toHaveBeenCalledOnce()
  expect(replayTextHistory(journal.records)).toEqual(session.snapshot())
})

it('opens full-access tools on the next step and closes them again under scoped', async () => {
  const scoped = tool('local', 'scoped')
  const full = tool('full', 'full-access')
  const confirm = tool('confirm', 'full-access', { confirmEachCall: true })
  const fallback = tool('common')
  const requestApproval = vi.fn(async () => 'allow')
  const generate = vi
    .fn()
    .mockResolvedValueOnce(batch('full', 'local'))
    .mockResolvedValueOnce(batch('full', 'confirm'))
    .mockResolvedValueOnce(batch('full', 'common'))
    .mockResolvedValue(end)
  const { session, journal } = await open({
    generate,
    requestApproval,
    claimApproval: ({ policy }) => policy,
    tools: [scoped, full, confirm, fallback],
  })
  let step = 0
  session.subscribe(({ record }) => {
    if (record?.fact.type !== 'tool/request') return
    step++
    if (step === 1) return change(session, 'full-access')
    if (step === 3) return change(session, 'scoped')
  })
  await session.submit('switch', 'switch')
  expect((await session.settled('switch')).status).toBe('completed')
  expect(journal.facts('turn/approval-policy').map((f) => f.policy)).toEqual(['full-access', 'scoped'])
  expect(generate.mock.calls.map(([req]) => names(req))).toEqual([
    ['local', 'common'],
    ['full', 'common'],
    ['full', 'common'],
    ['local', 'common'],
  ])
  expect(journal.facts('tool/result').map((f) => f.errorCode)).toEqual([
    'TOOL_UNAVAILABLE',
    'TOOL_UNAVAILABLE',
    undefined,
    'TOOL_APPROVAL_UNAVAILABLE',
    'TOOL_UNAVAILABLE',
    undefined,
  ])
  expect(requestApproval.mock.calls.map(([call, , , info]) => [call.name, info.policy])).toEqual([
    ['full', 'full-access'],
  ])
  expect(full.execute).toHaveBeenCalledOnce()
  expect(scoped.execute).not.toHaveBeenCalled()
  expect(confirm.execute).not.toHaveBeenCalled()
  expect(fallback.execute).toHaveBeenCalledOnce()
  expect(journal.facts('tool/approval').map((f) => f.source)).toEqual(['responder', 'policy'])
  expect(replayTextHistory(journal.records)).toEqual(session.snapshot())
})

it.each([
  ['full-access', 'scoped'],
  ['full-access', 'ask-all'],
  ['ask-all', 'full-access'],
])('revokes a pending %s call without handing it to %s', async (from, to) => {
  const pending = Promise.withResolvers()
  const old = Promise.withResolvers()
  const restricted = tool('restricted', from)
  const requestApproval = vi.fn((call, ctx, effect, info, signal) => {
    pending.resolve(signal)
    return old.promise
  })
  const { session, generate, journal } = await open({
    generate: vi.fn().mockResolvedValueOnce(batch('restricted')).mockResolvedValue(end),
    requestApproval,
    tools: [restricted, tool('replacement', to)],
  })
  await session.submit('pending', 'pending', { approval: from })
  const signal = await pending.promise
  try {
    await change(session, to)
    expect(signal.aborted).toBe(true)
  } finally {
    old.resolve('allow')
  }
  expect((await session.settled('pending')).status).toBe('completed')
  expect(requestApproval).toHaveBeenCalledOnce()
  expect(restricted.execute).not.toHaveBeenCalled()
  expect(journal.facts('turn/approval-policy')[0].call).toEqual({
    phase: 'pending',
    request: 3,
    callId: 'restricted',
  })
  expect(journal.facts('tool/approval')).toEqual([])
  expect(journal.facts('tool/result')[0].errorCode).toBe('TOOL_UNAVAILABLE')
  expect(generate.mock.calls.map(([req]) => [req.approval, names(req)])).toEqual([
    [from, ['restricted']],
    [to, ['replacement']],
  ])
  expect(replayTextHistory(journal.records)).toEqual(session.snapshot())
})

it('discards a stale preparation and rechecks deferred tools with the current policy', async () => {
  const discover = tool('discover')
  const selected = tool('selected', 'delegate')
  const full = tool('full', 'full-access')
  const prepared = []
  const sent = []
  const model = {
    generate: vi.fn(),
    async prepare(req) {
      prepared.push([req.approval, names(req)])
      if (prepared.length === 2) await change(session, 'delegate')
      return {
        measurement: { coverage: 'unknown' },
        async generate() {
          sent.push([req.approval, names(req)])
          return sent.length === 1 ? batch('discover') : end
        },
      }
    },
  }
  const session = await openTextSession(memory(), model, {
    claimApproval: () => 'full-access',
    tools: [full],
    openToolDiscovery: () => ({ tool: discover, takeSelected: () => [selected] }),
    requestApproval: async () => 'allow',
  })
  onTestFinished(() => session.close())
  await session.submit('prepare', 'prepare', { approval: 'ask-all' })
  expect((await session.settled('prepare')).status).toBe('completed')
  expect(prepared).toEqual([
    ['full-access', ['full', 'discover']],
    ['full-access', ['full', 'discover']],
    ['delegate', ['discover', 'selected']],
  ])
  expect(sent).toEqual([prepared[0], prepared[2]])
  expect(discover.execute).toHaveBeenCalledOnce()
})

it('does not lend a new grant to an outstanding reply issued under a prior grant of the same mode', async () => {
  const sent = Promise.withResolvers()
  const delayed = Promise.withResolvers()
  const full = tool('full', 'full-access')
  const requestApproval = vi.fn(async () => 'allow')
  const { session, journal } = await open({
    tools: [full],
    requestApproval,
    generate: vi
      .fn()
      .mockImplementationOnce(() => {
        sent.resolve()
        return delayed.promise
      })
      .mockResolvedValueOnce(batch('full'))
      .mockResolvedValue(end),
  })
  await session.submit('rotate', 'rotate', { approval: 'full-access' })
  await sent.promise
  try {
    await change(session, 'ask-all')
    await change(session, 'full-access')
  } finally {
    delayed.resolve(batch('full'))
  }
  expect((await session.settled('rotate')).status).toBe('completed')
  expect(full.execute).toHaveBeenCalledOnce()
  expect(requestApproval).toHaveBeenCalledOnce()
  expect(journal.facts('tool/result').map((f) => f.errorCode)).toEqual(['TOOL_UNAVAILABLE', undefined])
  expect(replayTextHistory(journal.records)).toEqual(session.snapshot())
})

it('keeps a revoked policy-specific call unavailable even if the host switches back immediately', async () => {
  const pending = Promise.withResolvers()
  const old = Promise.withResolvers()
  const full = tool('full', 'full-access')
  const requestApproval = vi.fn(() => {
    pending.resolve()
    return old.promise
  })
  const { session, journal } = await open({
    tools: [full],
    requestApproval,
    generate: vi.fn().mockResolvedValueOnce(batch('full')).mockResolvedValue(end),
  })
  session.subscribe(({ record }) => {
    if (record?.fact.type === 'turn/approval-policy' && record.fact.policy === 'ask-all')
      return change(session, 'full-access')
  })
  await session.submit('a', 'a', { approval: 'full-access' })
  await pending.promise
  await change(session, 'ask-all')
  old.resolve('allow')
  expect((await session.settled('a')).status).toBe('completed')
  expect(journal.facts('turn/approval-policy').map((f) => f.policy)).toEqual(['ask-all', 'full-access'])
  expect(requestApproval).toHaveBeenCalledOnce()
  expect(full.execute).not.toHaveBeenCalled()
  expect(journal.facts('tool/result')[0]).toMatchObject({
    errorCode: 'TOOL_UNAVAILABLE',
    content:
      'Tool full is unavailable after the approval mode changed. The next step lists the tools that are available now; retry only if it still appears.',
  })
  expect(replayTextHistory(journal.records)).toEqual(session.snapshot())
})

function failClaim() {
  throw Error('host decision unavailable')
}

it.each([
  ['throws', failClaim, 'CLAIM_APPROVAL_FAILED'],
  ['returns null', () => null, 'INVALID_APPROVAL_POLICY'],
  ['returns an unknown policy', () => 'unrecognized', 'INVALID_APPROVAL_POLICY'],
  ['returns a promise', async () => 'full-access', 'INVALID_APPROVAL_POLICY'],
  ['rejects asynchronously', async () => failClaim(), 'INVALID_APPROVAL_POLICY'],
])('fails only the affected turn when the claim hook %s', async (_, fail, code) => {
  const openToolDiscovery = vi.fn()
  const { session, journal, generate } = await open({
    claimApproval: ({ inputId }) => (inputId === 'bad' ? fail() : undefined),
    openToolDiscovery,
  })
  await Promise.all([
    session.submit('bad', 'bad', { approval: 'full-access' }),
    session.submit('ok', 'ok', { approval: 'ask-all' }),
  ])
  expect(await session.settled('bad')).toMatchObject({ status: 'failed', component: 'session', code })
  expect((await session.settled('ok')).status).toBe('completed')
  expect(discoveryClaims(openToolDiscovery)).toEqual([[true, 'ask-all', false]])
  expect(generate.mock.calls.map(([req]) => req.inputId)).toEqual(['ok'])
  expect(journal.facts('turn/approval-policy')).toEqual([])
  expect(replayTextHistory(journal.records)).toEqual(session.snapshot())
})

it('refuses a policy change on a text-only journal', async () => {
  const journal = memory()
  journal.supportsToolFacts = false
  const { session, generate } = await open({ journal, claimApproval: () => 'ask-all' })
  await session.submit('a', 'a')
  expect(await session.settled('a')).toMatchObject({
    status: 'failed',
    code: 'JOURNAL_TOOL_SUPPORT_REQUIRED',
  })
  expect(generate).not.toHaveBeenCalled()
  expect(journal.facts('turn/approval-policy')).toEqual([])
})

it('rejects invalid host settings before admission', async () => {
  const journal = memory()
  const model = { generate: vi.fn() }
  for (const invalid of ['unknown', null, false]) {
    await expect(openTextSession(journal, model, { tools: [tool('bad', invalid)] })).rejects.toThrow()
    await expect(openTextSession(journal, model, { claimApproval: invalid })).rejects.toMatchObject({
      code: 'INVALID_CLAIM_APPROVAL',
    })
  }
  expect(journal.records).toEqual([])
})

it.each(['continue', 'cancel', 'drain', 'close', 'lost receipt', 'close with lost receipt'])(
  'holds dispatch until the claim policy receipt arrives during %s',
  async (action) => {
    const journal = memory()
    const append = journal.append
    const waiting = Promise.withResolvers()
    const release = Promise.withResolvers()
    const lost = action.includes('lost receipt')
    journal.append = async (after, fact) => {
      const receipt = await append(after, fact)
      if (fact.type === 'turn/approval-policy') {
        waiting.resolve()
        await release.promise
        if (lost) throw Error('lost policy receipt')
      }
      return receipt
    }
    const queue = new AbortController()
    const claimApproval = vi.fn(() => 'scoped')
    const openToolDiscovery = vi.fn()
    const generate = vi.fn(async () => end)
    const session = await openTextSession(
      journal,
      { generate },
      { queueSignal: queue.signal, claimApproval, openToolDiscovery },
    )
    try {
      await session.submit('a', 'a', { approval: 'full-access' })
      await waiting.promise
      expect(session.approvalState()).toBeUndefined()
      expect(session.unconfirmedTurn).toBeUndefined()
      expect(generate).not.toHaveBeenCalled()
      expect(openToolDiscovery).not.toHaveBeenCalled()
      if (action === 'drain') queue.abort()
      const result = action.startsWith('close')
        ? session.close()
        : action === 'cancel'
          ? session.cancel('a')
          : session.settled('a')
      release.resolve()
      if (lost) {
        await expect(result).rejects.toMatchObject({ code: 'APPEND_FAILED' })
        expect(journal.facts('turn/stopped')).toEqual([])
      } else {
        await result
        expect(session.input('a').status).toBe(action === 'continue' ? 'completed' : 'stopped')
        expect(replayTextHistory(journal.records)).toEqual(session.snapshot())
      }
      if (action === 'continue') {
        expect(discoveryClaims(openToolDiscovery)).toEqual([[true, 'scoped', true]])
        expect(generate).toHaveBeenCalledOnce()
        expect(generate.mock.calls[0][0]).toMatchObject({ step: 2, start: 2, approval: 'scoped' })
      } else {
        expect(generate).not.toHaveBeenCalled()
        expect(openToolDiscovery).not.toHaveBeenCalled()
      }
    } finally {
      release.resolve()
      if (action !== 'close with lost receipt') await session.close()
    }
    const cold = await open({ journal, claimApproval })
    expect(cold.session.unconfirmedTurn).toBe(lost ? 'a' : undefined)
    expect(claimApproval).toHaveBeenCalledOnce()
    expect(cold.generate).not.toHaveBeenCalled()
    if (lost) {
      expect((await cold.session.acknowledgeInterruption('a', 2)).status).toBe('interrupted')
      expect(replayTextHistory(journal.records)).toEqual(cold.session.snapshot())
    }
  },
)

it('says which approval mode a missing tool needs instead of calling it broken', async () => {
  const local = tool('local', 'full-access')
  const common = tool('common')
  const generate = vi.fn().mockResolvedValueOnce(batch('local')).mockResolvedValue(end)
  const { session, journal } = await open({
    generate,
    requestApproval: async () => 'allow',
    claimApproval: ({ policy }) => policy,
    tools: [local, common],
  })
  await session.submit('run', 'run', { approval: 'ask-changes' })
  expect((await session.settled('run')).status).toBe('completed')
  expect(generate.mock.calls[0][0].tools.map((definition) => definition.name)).toEqual(['common'])
  expect(journal.facts('tool/result')).toMatchObject([
    {
      errorCode: 'TOOL_UNAVAILABLE',
      content:
        'Tool local requires the "full-access" approval mode, but the current mode is "ask-changes". Ask the operator to switch the approval mode or use another tool.',
    },
  ])
  expect(local.execute).not.toHaveBeenCalled()
})
