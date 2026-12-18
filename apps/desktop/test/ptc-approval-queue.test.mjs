import { expect, it, vi } from 'vitest'
import { toolApprovals } from '../src/tool-approvals.mjs'

const SESSION = 'session-a'
const SOURCE = Object.freeze({
  workspace: 'project-a',
  birth: 'birth-a',
  proposalRef: 'branch-a',
  policy: 'ask-all',
  modelWork: { model: 'economy', fingerprint: 'route-a', files: [{ path: 'a.txt', version: 'a' }] },
})

const nestedCall = (id, path = 'a.txt') => ({
  id,
  name: 'read_file',
  argumentsJson: JSON.stringify({ path }),
})

function context(signal, overrides = {}) {
  return {
    sessionId: SESSION,
    inputId: 'outer-input',
    start: 1,
    request: 1,
    signal,
    ...overrides,
  }
}

/** Observe a promise without ever leaving its rejection unhandled. */
function observe(promise) {
  const state = { status: 'pending' }
  promise.then(
    (value) => Object.assign(state, { status: 'fulfilled', value }),
    (error) => Object.assign(state, { status: 'rejected', error }),
  )
  return state
}

function fixture() {
  const events = []
  const shown = []
  const grantChanges = []
  const broker = toolApprovals(
    (id, item) => {
      events.push({ id, item })
      if (item) shown.push(item)
    },
    (id) => grantChanges.push(id),
  )
  return { broker, events, shown, grantChanges }
}

function askNested(broker, id, path = 'a.txt', controller = new AbortController(), options = { nested: true }) {
  const choice = broker.ask(nestedCall(id, path), context(controller.signal), 'read', SOURCE, () => {}, options)
  return { controller, choice }
}

it('presents concurrent nested approvals one at a time in FIFO order with fresh exact-argument cards', async () => {
  const { broker, events, shown, grantChanges } = fixture()
  const a = askNested(broker, 'ptc:run-a:c1', 'a.txt')
  const b = askNested(broker, 'ptc:run-a:c2', 'b.txt')
  const c = askNested(broker, 'ptc:run-a:c3', 'c.txt')
  const outcomes = [a, b, c].map((entry) => ({ choice: observe(entry.choice) }))

  // Only the first arrival is visible. Later nested calls wait without a card.
  expect(shown).toHaveLength(1)
  expect(shown[0]).toMatchObject({
    sessionId: SESSION,
    inputId: 'outer-input',
    callId: 'ptc:run-a:c1',
    tool: 'read_file',
    effect: 'read',
    repeatable: false,
  })
  expect(JSON.parse(shown[0].argumentsJson)).toEqual({ path: 'a.txt' })
  expect(broker.get(SESSION)).toBe(shown[0])
  expect(broker.sessions()).toEqual([SESSION])
  expect(outcomes.map((o) => o.choice.status)).toEqual(['pending', 'pending', 'pending'])
  expect(events).toHaveLength(1)

  // A waiting token is not addressable, and inventing tokens or repeating a
  // stale decision cannot settle the presented card or a waiting one.
  for (const token of ['not-a-token', shown[0].token + '-suffix', '']) {
    expect(() => broker.decide(SESSION, token, 'allow')).toThrow(
      expect.objectContaining({ code: 'APPROVAL_CLOSED' }),
    )
  }
  expect(() => broker.decide(SESSION, shown[0].token, 'maybe')).toThrow(
    expect.objectContaining({ code: 'INVALID_APPROVAL' }),
  )
  for (const repeat of ['session', 'always']) {
    expect(() => broker.decide(SESSION, shown[0].token, 'allow', repeat)).toThrow(
      expect.objectContaining({ code: 'APPROVAL_CLOSED' }),
    )
  }
  expect(broker.get(SESSION).token).toBe(shown[0].token)
  expect(outcomes.map((o) => o.choice.status)).toEqual(['pending', 'pending', 'pending'])

  // Allow the first call: its receipt is immediate (no durable fact), and the
  // next queued call appears with its own token, callId and exact arguments.
  const tokenA = shown[0].token
  const ackA = broker.decide(SESSION, shown[0].token, 'allow')
  expect(await a.choice).toBe('allow')
  expect(await ackA).toEqual({ token: shown[0].token, decision: 'allow' })
  expect(outcomes[0].choice).toEqual({ status: 'fulfilled', value: 'allow' })
  expect(outcomes[1].choice.status).toBe('pending')
  expect(shown).toHaveLength(2)
  expect(shown[1]).toMatchObject({ callId: 'ptc:run-a:c2', tool: 'read_file', repeatable: false })
  expect(shown[1].argumentsJson).toBe('{"path":"b.txt"}')
  expect(shown[1].token).not.toBe(shown[0].token)
  expect(broker.get(SESSION).token).toBe(shown[1].token)
  const tokenBShown = shown[1].token

  // Replaying the already-decided first card is only an idempotent receipt:
  // it neither shows nor decides the second card.
  expect(await broker.decide(SESSION, tokenA, 'allow')).toEqual({ token: tokenA, decision: 'allow' })
  expect(() => broker.decide(SESSION, tokenA, 'deny')).toThrow(
    expect.objectContaining({ code: 'APPROVAL_CLOSED' }),
  )
  expect(broker.get(SESSION).token).toBe(tokenBShown)
  expect(outcomes[1].choice.status).toBe('pending')

  // Deny the second call: it is catchable for that call only, and the third
  // queued call is presented fresh.
  const ackB = broker.decide(SESSION, tokenBShown, 'deny')
  expect(await b.choice).toBe('deny')
  expect(await ackB).toEqual({ token: tokenBShown, decision: 'deny' })
  expect(outcomes[2].choice.status).toBe('pending')
  expect(shown).toHaveLength(3)
  expect(shown[2]).toMatchObject({ callId: 'ptc:run-a:c3', tool: 'read_file', repeatable: false })
  expect(shown[2].argumentsJson).toBe('{"path":"c.txt"}')
  expect(shown[2].token).not.toBe(tokenBShown)
  expect(() => broker.decide(SESSION, tokenBShown, 'allow')).toThrow(
    expect.objectContaining({ code: 'APPROVAL_CLOSED' }),
  )
  expect(broker.get(SESSION).token).toBe(shown[2].token)

  // A session-wide repeat is never allowed for a nested call; it must not
  // close or consume the presented one.
  expect(() => broker.decide(SESSION, shown[2].token, 'allow', 'session')).toThrow(
    expect.objectContaining({ code: 'APPROVAL_CLOSED' }),
  )
  expect(broker.get(SESSION).token).toBe(shown[2].token)
  expect(outcomes[2].choice.status).toBe('pending')
  expect(await broker.decide(SESSION, shown[2].token, 'allow')).toEqual({
    token: shown[2].token,
    decision: 'allow',
  })
  expect(await c.choice).toBe('allow')
  expect(outcomes.map((o) => o.choice)).toEqual([
    { status: 'fulfilled', value: 'allow' },
    { status: 'fulfilled', value: 'deny' },
    { status: 'fulfilled', value: 'allow' },
  ])

  // One card per wave, fresh tokens and exact args. No grants are remembered
  // and the session is completely idle at the end.
  expect(new Set([tokenA, tokenBShown, shown[2].token]).size).toBe(3)
  expect(broker.get(SESSION)).toBeNull()
  expect(broker.sessions()).toEqual([])
  expect(broker.grants(SESSION, 'birth-a')).toEqual([])
  expect(grantChanges).toEqual([])
  expect(events.map((event) => event.item?.token ?? null)).toEqual([
    tokenA,
    tokenBShown,
    shown[2].token,
    null,
  ])
})

it('removes an aborted waiting nested request and promotes the next waiter when the presented one is cancelled', async () => {
  const { broker, events, shown } = fixture()
  const a = askNested(broker, 'ptc:run-b:c1', 'a.txt')
  const b = askNested(broker, 'ptc:run-b:c2', 'b.txt')
  const c = askNested(broker, 'ptc:run-b:c3', 'c.txt')
  const d = askNested(broker, 'ptc:run-b:c4', 'd.txt')
  const state = [a, b, c, d].map((entry) => ({
    choice: observe(entry.choice),
    receipt: null,
  }))
  expect(shown.map((card) => card.callId)).toEqual(['ptc:run-b:c1'])
  const tokenA = shown[0].token

  // Abort a queued (not presented) waiter: nothing about the active card
  // changes, its own call rejects with the abort reason, and its receipt closes.
  const timeout = new Error('nested call timed out')
  b.controller.abort(timeout)
  await Promise.resolve()
  expect(state[1].choice).toEqual({ status: 'rejected', error: timeout })
  expect(broker.get(SESSION).token).toBe(tokenA)
  expect(broker.sessions()).toEqual([SESSION])
  expect(events).toHaveLength(1)

  // The first decision advances directly from c1 to c3: the aborted c2 is
  // never presented and never blocks c3.
  expect(await broker.decide(SESSION, tokenA, 'allow')).toEqual({ token: tokenA, decision: 'allow' })
  expect(state[0].choice).toEqual({ status: 'fulfilled', value: 'allow' })
  expect(shown).toHaveLength(2)
  expect(shown[1].callId).toBe('ptc:run-b:c3')
  expect(shown[1].argumentsJson).toBe('{"path":"c.txt"}')
  const tokenC = shown[1].token
  expect(broker.get(SESSION).token).toBe(tokenC)
  expect(state[2].choice.status).toBe('pending')
  expect(state[3].choice.status).toBe('pending')

  // Abort the presented c3 while c4 is queued: c3 is removed and c4 becomes
  // the active card with its own fresh token, immediately after the abort.
  const cancel = new Error('nested call cancelled')
  c.controller.abort(cancel)
  await Promise.resolve()
  expect(state[2].choice).toEqual({ status: 'rejected', error: cancel })
  expect(shown).toHaveLength(3)
  expect(shown[2].callId).toBe('ptc:run-b:c4')
  expect(shown[2].argumentsJson).toBe('{"path":"d.txt"}')
  expect(shown[2].token).not.toBe(tokenC)
  const tokenD = shown[2].token
  expect(broker.get(SESSION).token).toBe(tokenD)
  // The cancelled card's token is stale and cannot touch the promoted card.
  expect(() => broker.decide(SESSION, tokenC, 'allow')).toThrow(
    expect.objectContaining({ code: 'APPROVAL_CLOSED' }),
  )
  expect(broker.get(SESSION).token).toBe(tokenD)
  expect(state[3].choice.status).toBe('pending')

  // Decide the promoted waiter; then every entry, listener and card is gone.
  expect(await broker.decide(SESSION, tokenD, 'deny')).toEqual({ token: tokenD, decision: 'deny' })
  expect(state[3].choice).toEqual({ status: 'fulfilled', value: 'deny' })
  expect(broker.get(SESSION)).toBeNull()
  expect(broker.sessions()).toEqual([])
  expect(broker.grants(SESSION, 'birth-a')).toEqual([])
  expect(events.map((event) => event.item?.callId ?? null)).toEqual([
    'ptc:run-b:c1',
    'ptc:run-b:c3',
    'ptc:run-b:c4',
    null,
  ])

  // A later call reuses the session cleanly and gets a brand-new card.
  const e = askNested(broker, 'ptc:run-b:c5', 'e.txt')
  expect(shown).toHaveLength(4)
  expect(shown[3].callId).toBe('ptc:run-b:c5')
  expect(shown[3].token).not.toBe(tokenD)
  expect(await broker.decide(SESSION, shown[3].token, 'allow')).toEqual({
    token: shown[3].token,
    decision: 'allow',
  })
  expect(await e.choice).toBe('allow')
  expect(broker.get(SESSION)).toBeNull()
})

it('closes every queued nested call when its runtime signal aborts, leaking no card or queue entry', async () => {
  const { broker, events, shown } = fixture()
  const a = askNested(broker, 'ptc:run-c:c1', 'a.txt')
  const b = askNested(broker, 'ptc:run-c:c2', 'b.txt')
  const c = askNested(broker, 'ptc:run-c:c3', 'c.txt')
  const outcomes = [a, b, c].map((entry) => ({ choice: observe(entry.choice) }))
  expect(shown.map((card) => card.callId)).toEqual(['ptc:run-c:c1'])
  const tokenA = shown[0].token

  // Runtime timeout/cancel aborts the shared run: first the presented call,
  // then its queued waiters (including a caller that aborts while queued).
  const timedOut = new Error('runtime timeout')
  a.controller.abort(timedOut)
  await Promise.resolve()
  // c1 abort hands the card to c2, which is still live; c2 abort hands it to
  // c3 before c3's own abort arrives. Each transition is immediate and the
  // final cleanup still leaves no card, queue entry or grant.
  expect(shown.map((card) => card.callId)).toEqual(['ptc:run-c:c1', 'ptc:run-c:c2'])
  const tokenB = shown[1].token
  b.controller.abort(timedOut)
  c.controller.abort(timedOut)
  await Promise.resolve()
  expect(outcomes.map((o) => o.choice)).toEqual([
    { status: 'rejected', error: timedOut },
    { status: 'rejected', error: timedOut },
    { status: 'rejected', error: timedOut },
  ])
  expect(broker.get(SESSION)).toBeNull()
  expect(broker.sessions()).toEqual([])
  expect(broker.grants(SESSION, 'birth-a')).toEqual([])
  expect(shown.map((card) => card.callId)).toEqual(['ptc:run-c:c1', 'ptc:run-c:c2', 'ptc:run-c:c3'])
  // Every issued token is closed, including the short-lived intermediate cards.
  for (const token of [tokenA, tokenB, shown[2].token]) {
    expect(() => broker.decide(SESSION, token, 'allow')).toThrow(
      expect.objectContaining({ code: 'APPROVAL_CLOSED' }),
    )
  }
  expect(events.at(-1)).toEqual({ id: SESSION, item: null })

  // An already-aborted signal cannot enqueue at all.
  const dead = new AbortController()
  const aborted = new Error('already aborted')
  dead.abort(aborted)
  expect(() => askNested(broker, 'ptc:run-c:c4', 'd.txt', dead)).toThrow(aborted)
  expect(broker.get(SESSION)).toBeNull()
  expect(shown.map((card) => card.callId)).toEqual(['ptc:run-c:c1', 'ptc:run-c:c2', 'ptc:run-c:c3'])

  // The next run is unaffected by the cancelled run's queue.
  const next = askNested(broker, 'ptc:run-d:c1', 'next.txt')
  expect(shown.at(-1).callId).toBe('ptc:run-d:c1')
  expect(shown.at(-1).token).not.toBe(tokenB)
  expect(await broker.decide(SESSION, shown.at(-1).token, 'allow')).toEqual({
    token: shown.at(-1).token,
    decision: 'allow',
  })
  expect(await next.choice).toBe('allow')
  expect(broker.get(SESSION)).toBeNull()
})

it('keeps top-level single-pending conflicts and durable one-shot receipts/grants unchanged around nested queues', async () => {
  const { broker, events, shown, grantChanges } = fixture()
  const topSignal = new AbortController().signal
  const topCall = (id = 'top-call') => ({
    id,
    name: 'read_file',
    argumentsJson: '{"path":"a.txt"}',
  })

  // Top-level pending: a nested call still conflicts instead of queueing.
  const topChoice = broker.ask(topCall(), context(topSignal, { inputId: 'top-input', start: 2, request: 2 }), 'read', SOURCE, () => {})
  const top = shown[0]
  expect(top).toMatchObject({ callId: 'top-call', repeatable: true, inputId: 'top-input' })
  expect(() => askNested(broker, 'ptc:run-e:c1')).toThrow(
    expect.objectContaining({ code: 'APPROVAL_CONFLICT' }),
  )
  expect(broker.get(SESSION).token).toBe(top.token)
  expect(events).toHaveLength(1)

  // A top-level decision still waits for its durable committed fact.
  const ack = broker.decide(SESSION, top.token, 'allow', 'session')
  let ackSettled = false
  void ack.then(() => {
    ackSettled = true
  })
  expect(await topChoice).toBe('allow')
  await Promise.resolve()
  expect(ackSettled).toBe(false)
  expect(broker.get(SESSION).token).toBe(top.token)
  // Even after the human chose allow, the durable exchange still occupies the
  // session: nested and second top-level asks conflict and are not queued.
  expect(() => askNested(broker, 'ptc:run-e:c2')).toThrow(
    expect.objectContaining({ code: 'APPROVAL_CONFLICT' }),
  )
  expect(() =>
    broker.ask(topCall('top-2'), context(topSignal, { inputId: 'top-2', start: 3, request: 3 }), 'read', SOURCE, () => {}),
  ).toThrow(expect.objectContaining({ code: 'APPROVAL_CONFLICT' }))
  broker.committed(SESSION, {
    revision: 7,
    fact: {
      type: 'tool/approval',
      inputId: 'top-input',
      start: 2,
      request: 2,
      callId: 'top-call',
      decision: 'allow',
    },
  })
  expect(await ack).toEqual({ token: top.token, decision: 'allow', revision: 7, repeat: 'session' })
  expect(broker.grants(SESSION, 'birth-a')).toHaveLength(1)
  expect(grantChanges).toEqual([SESSION])
  expect(broker.get(SESSION)).toBeNull()

  // The remembered grant belongs only to the top-level exchange: a nested call
  // for the same tool/arguments must still ask, and it creates no grant.
  const nested = askNested(broker, 'ptc:run-e:c3', 'a.txt')
  const nestedCard = shown.at(-1)
  expect(nestedCard).toMatchObject({ callId: 'ptc:run-e:c3', repeatable: false })
  expect(nestedCard.token).not.toBe(top.token)
  const queued = askNested(broker, 'ptc:run-e:c4', 'b.txt')
  // A top-level call cannot jump ahead of or queue behind nested waiters.
  expect(() =>
    broker.ask(topCall('top-3'), context(topSignal, { inputId: 'top-3', start: 4, request: 4 }), 'read', SOURCE, () => {}),
  ).toThrow(expect.objectContaining({ code: 'APPROVAL_CONFLICT' }))
  expect(broker.get(SESSION).token).toBe(nestedCard.token)
  expect(await broker.decide(SESSION, nestedCard.token, 'allow')).toEqual({
    token: nestedCard.token,
    decision: 'allow',
  })
  expect(await nested.choice).toBe('allow')
  const nextCard = shown.at(-1)
  expect(nextCard).toMatchObject({ callId: 'ptc:run-e:c4', repeatable: false })
  expect(await broker.decide(SESSION, nextCard.token, 'deny')).toEqual({
    token: nextCard.token,
    decision: 'deny',
  })
  expect(await queued.choice).toBe('deny')
  expect(broker.grants(SESSION, 'birth-a')).toHaveLength(1)
  expect(grantChanges).toEqual([SESSION])
  expect(broker.get(SESSION)).toBeNull()
  expect(broker.sessions()).toEqual([])
})

it('treats only the host-trusted nested option as nested: model arguments and ids cannot spoof direct-choice or a queue slot', async () => {
  const { broker, shown } = fixture()
  const spoofArgs = JSON.stringify({ path: 'a.txt', nested: true, nestedCall: true, ptc: { runId: 'run-x', callId: 'c1' } })
  const spoofCall = { id: 'ptc:run-x:c1', name: 'read_file', argumentsJson: spoofArgs }
  const signal = new AbortController().signal
  const ctx = context(signal)

  // No nested option: a model-chosen PTc-looking id and marker-shaped
  // arguments remain a normal durable, repeatable top-level exchange.
  const topChoice = broker.ask(spoofCall, ctx, 'read', SOURCE, () => {})
  const topCard = shown[0]
  expect(topCard).toMatchObject({ callId: 'ptc:run-x:c1', repeatable: true, argumentsJson: spoofArgs })
  const ack = broker.decide(SESSION, topCard.token, 'allow', 'session')
  expect(await topChoice).toBe('allow')
  let settled = false
  void ack.then(() => {
    settled = true
  })
  await Promise.resolve()
  expect(settled).toBe(false)
  expect(broker.get(SESSION).token).toBe(topCard.token)
  // A nested-market call cannot queue behind that top-level pending exchange.
  expect(() => askNested(broker, 'ptc:run-x:c2')).toThrow(
    expect.objectContaining({ code: 'APPROVAL_CONFLICT' }),
  )
  broker.committed(SESSION, {
    revision: 3,
    fact: {
      type: 'tool/approval',
      inputId: 'outer-input',
      start: 1,
      request: 1,
      callId: 'ptc:run-x:c1',
      decision: 'allow',
    },
  })
  expect(await ack).toMatchObject({ token: topCard.token, decision: 'allow', revision: 3, repeat: 'session' })
  expect(broker.grants(SESSION, 'birth-a')).toHaveLength(1)

  // Truthy non-boolean markers are not trusted either: each keeps top-level
  // repeatable/durable semantics and therefore conflicts with the current card.
  for (const [index, options] of [{ nested: 'true' }, { nested: 1 }, { nested: {} }].entries()) {
    const controller = new AbortController()
    const otherArgs = JSON.stringify({ path: `other-${index}.txt`, nested: true, nestedCall: true })
    const ask = broker.ask(
      { id: `spoof-${index}`, name: 'read_file', argumentsJson: otherArgs },
      context(controller.signal),
      'read',
      SOURCE,
      () => {},
      options,
    )
    const card = shown.at(-1)
    expect(card).toMatchObject({ repeatable: true })
    expect(() => askNested(broker, `ptc:run-y:c${index}`)).toThrow(
      expect.objectContaining({ code: 'APPROVAL_CONFLICT' }),
    )
    // Cancel the top-level attempt so it does not wait for a durable fact.
    controller.abort(new Error('cancelled test top-level'))
    await expect(ask).rejects.toThrow('cancelled test top-level')
    expect(broker.get(SESSION)).toBeNull()
  }

  // Only the explicit trusted boolean with core-created context gets nested
  // semantics; spoof-shaped arguments are still shown verbatim and never grant.
  const realNested = askNested(broker, 'ptc:run-x:c3', 'b.txt')
  const nestedCard = shown.at(-1)
  expect(nestedCard).toMatchObject({ callId: 'ptc:run-x:c3', repeatable: false })
  expect(JSON.parse(nestedCard.argumentsJson)).toEqual({ path: 'b.txt' })
  expect(() => broker.decide(SESSION, topCard.token, 'deny', 'session')).toThrow(
    expect.objectContaining({ code: 'APPROVAL_CLOSED' }),
  )
  expect(() => broker.decide(SESSION, topCard.token, 'allow')).toThrow(
    expect.objectContaining({ code: 'APPROVAL_CLOSED' }),
  )
  expect(await broker.decide(SESSION, nestedCard.token, 'allow')).toEqual({
    token: nestedCard.token,
    decision: 'allow',
  })
  expect(await realNested.choice).toBe('allow')
  expect(broker.grants(SESSION, 'birth-a')).toHaveLength(1)
  expect(broker.get(SESSION)).toBeNull()
})

it('binds nested decisions to the current approval revision and emits one-shot evidence without raw arguments', async () => {
  const { broker, shown, grantChanges } = fixture()
  const audits = []
  broker.committed(SESSION, {
    revision: 10,
    fact: { type: 'turn/start', inputId: 'outer-input', start: 10 },
  })
  broker.committed(SESSION, {
    revision: 11,
    fact: {
      type: 'turn/approval-policy',
      inputId: 'outer-input',
      start: 10,
      previousRevision: 10,
      policy: 'ask-all',
    },
  })
  // A real host asks for the enclosing run_code first; aborting this
  // registration-only top-level card leaves its host-observed call id bound as
  // the outer scope for the nested calls that follow.
  const outerController = new AbortController()
  const outer = observe(
    broker.ask(
      nestedCall('call_outer_ptc', 'outer.txt'),
      context(outerController.signal),
      'read',
      SOURCE,
      () => {},
    ),
  )
  expect(shown.at(-1)).toMatchObject({ callId: 'call_outer_ptc', repeatable: true })
  outerController.abort(new Error('registration only'))
  await Promise.resolve()
  expect(outer.status).toBe('rejected')
  expect(broker.get(SESSION)).toBeNull()
  const controller = new AbortController()
  const choice = broker.ask(
    nestedCall('ptc:run-evidence:c1', 'secret.txt'),
    context(controller.signal),
    'read',
    SOURCE,
    async (entry) => audits.push(entry),
    { nested: true },
  )
  const card = shown.at(-1)
  const receipt = await broker.decide(SESSION, card.token, 'allow')
  expect(receipt).toEqual({ token: card.token, decision: 'allow' })
  expect(Object.keys(receipt)).toEqual(['token', 'decision'])
  expect(receipt.evidence).toMatchObject({
    kind: 'nested-native-user',
    evidenceId: expect.stringMatching(/^nested:/),
    issuedAt: expect.any(Number),
    verdict: 'allow',
    binding: {
      version: 1,
      kind: 'nested-tool',
      requestId: expect.any(String),
      sessionId: SESSION,
      inputId: 'outer-input',
      start: 1,
      request: 1,
      outerCallId: 'call_outer_ptc',
      callId: 'ptc:run-evidence:c1',
      policyRevision: 'approval:11',
      startedAt: expect.any(Number),
      expiresAt: expect.any(Number),
      workspaceId: 'project-a',
      toolId: 'read_file',
      operationId: 'read_file',
      effectId: 'read',
      callDigest: expect.stringMatching(/^sha256:/),
      repeat: 'once',
    },
  })
  expect(await choice).toBe('allow')
  expect(audits).toHaveLength(1)
  expect(audits[0]).toMatchObject({
    kind: 'nested-one-shot-decision',
    decision: 'allow',
    evidenceId: receipt.evidence.evidenceId,
    issuedAt: receipt.evidence.issuedAt,
    binding: receipt.evidence.binding,
    repeat: 'once',
    inputId: 'outer-input',
    start: 1,
    request: 1,
    callId: 'ptc:run-evidence:c1',
  })
  expect(JSON.stringify(audits)).not.toContain('secret.txt')
  expect(broker.get(SESSION)).toBeNull()
  expect(broker.grants(SESSION, 'birth-a')).toEqual([])
  expect(grantChanges).toEqual([])

  // A policy revision switch invalidates a presented card instead of letting
  // an old-policy binding resolve against the new host state.
  const next = askNested(broker, 'ptc:run-evidence:c2', 'b.txt')
  const observed = observe(next.choice)
  const nextCard = shown.at(-1)
  broker.committed(SESSION, {
    revision: 12,
    fact: {
      type: 'turn/approval-policy',
      inputId: 'outer-input',
      start: 10,
      previousRevision: 11,
      policy: 'ask-changes',
    },
  })
  expect(() => broker.decide(SESSION, nextCard.token, 'allow')).toThrow(
    expect.objectContaining({ code: 'APPROVAL_CLOSED' }),
  )
  await Promise.resolve()
  expect(observed).toEqual({
    status: 'rejected',
    error: expect.objectContaining({ code: 'APPROVAL_CLOSED' }),
  })
  expect(broker.get(SESSION)).toBeNull()
  expect(broker.sessions()).toEqual([])
  expect(broker.grants(SESSION, 'birth-a')).toEqual([])
})

it('expires presented and queued nested bindings, rejects their tokens, and accepts a fresh call afterwards', async () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(1_000_000)
    const { broker, shown, grantChanges } = fixture()
    const a = askNested(broker, 'ptc:run-expiry:c1', 'a.txt')
    const b = askNested(broker, 'ptc:run-expiry:c2', 'b.txt')
    const states = [observe(a.choice), observe(b.choice)]
    const firstToken = shown[0].token
    expect(shown.map((card) => card.callId)).toEqual(['ptc:run-expiry:c1'])

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1)
    for (const state of states) {
      expect(state).toEqual({
        status: 'rejected',
        error: expect.objectContaining({ code: 'APPROVAL_CLOSED' }),
      })
    }
    expect(shown.map((card) => card.callId)).toEqual(['ptc:run-expiry:c1'])
    expect(broker.get(SESSION)).toBeNull()
    expect(broker.sessions()).toEqual([])
    expect(broker.grants(SESSION, 'birth-a')).toEqual([])
    expect(grantChanges).toEqual([])
    expect(() => broker.decide(SESSION, firstToken, 'allow')).toThrow(
      expect.objectContaining({ code: 'APPROVAL_CLOSED' }),
    )

    const fresh = askNested(broker, 'ptc:run-expiry:c3', 'c.txt')
    const freshCard = shown.at(-1)
    expect(freshCard.callId).toBe('ptc:run-expiry:c3')
    expect(freshCard.token).not.toBe(firstToken)
    expect(await broker.decide(SESSION, freshCard.token, 'deny')).toEqual({
      token: freshCard.token,
      decision: 'deny',
    })
    expect(await fresh.choice).toBe('deny')
    expect(broker.get(SESSION)).toBeNull()
    expect(broker.sessions()).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})
