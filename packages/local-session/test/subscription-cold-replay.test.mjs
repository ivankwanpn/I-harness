import { createHash } from 'node:crypto'
import { mkdir, mkdtempDisposable, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import * as checkpoints from '@ih-neo/cache-checkpoints'
import { readTextJournal } from '@ih-neo/commit-log-journal'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { createOpenAIClient } from '@ih-neo/model-openai-responses'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished, vi } from 'vitest'

const { createCheckpointVault } = checkpoints
const hash = (value) => createHash('sha256').update(value).digest('hex')
const account = 'synthetic-replay-account'
const token = 'synthetic-transport-only'
const failureDetail = 'synthetic-private-failure'
const session = 'replay-book'
const model = 'gpt-6.2-astra'
const profile = 'codex-sub-' + hash(account).slice(0, 16)
const fingerprint = hash('synthetic-selected-route')
const file = 'sample-ledger.txt'
const content = 'Synthetic quantity 314.'
const normalized = JSON.stringify({ path: file })
const original = JSON.stringify({ version: null, path: file, inline: null, offset: null, maxBytes: null })
const partial = JSON.stringify({ path: file, offset: null })
const call = (id, args = original, name = 'read_file') => ({
  type: 'function_call',
  call_id: id,
  namespace: 'ih',
  name,
  arguments: args,
})
const calls = ({ input }) => input.filter((item) => item.type === 'function_call')
const results = ({ input }) => input.filter((item) => item.type === 'function_call_output')
const user = (id) => ({ role: 'user', content: 'Check the fixture for ' + id + '.' })
const answer = (id) => ({ role: 'assistant', content: 'Checked ' + id + '.' })
const turn = (id, ...batches) => ({ id, batches, status: 'completed' })
const seed = turn('seed', [call('read-seed')])

function sse(output, number) {
  const events = [
    ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
    {
      type: 'response.completed',
      response: {
        id: 'resp_fixture_' + number,
        status: 'completed',
        output,
        usage: { input_tokens: 100, output_tokens: 3, total_tokens: 103 },
      },
    },
  ]
  return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function noPrivateOutput(value, batches) {
  const text = JSON.stringify(value)
  const privateArgs = batches
    .flat()
    .map((c) => c.arguments)
    .filter((args) => args.includes(':null'))
  for (const marker of [
    account,
    token,
    failureDetail,
    'subscription-shapes',
    'subscriptionShape',
    'subscriptionHistory',
    'originalArguments',
    '"slots":',
    ...privateArgs.flatMap((s) => [s, JSON.stringify(s).slice(1, -1)]),
  ]) {
    expect(text.includes(marker), 'private transport or replay data in public output').toBe(false)
  }
}

// The fixture starts after profile selection. Keep the real encoder even when varying route evidence.
function selectedClient(selection) {
  const { model: name = model, profile: id = profile, fingerprint: pin = fingerprint, ...route } = selection
  return {
    ...createOpenAIClient({
      model: name,
      apiKey: '',
      codexSubscription: true,
      resolveCodexAuth: async () => ({ accountId: account, accessToken: token }),
      // The fixture stubs global fetch per test; the Neo adapter only uses this
      // host-injected transport and never resolves process-global fetch itself.
      fetch: (input, init) => globalThis.fetch(input, init),
    }),
    binding: { version: 1, profile: id, model: name, fingerprint: pin },
    protocol: 'openai-responses',
    billingKind: 'subscription',
    ...route,
  }
}

function terminalReply(id, status, pending) {
  if (status === 'failed') return () => Response.json({ error: { message: failureDetail } }, { status: 400 })
  if (status === 'stopped')
    return (signal) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        pending.resolve()
      })
  return [
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      id: 'msg_' + id,
      content: [{ type: 'output_text', text: answer(id).content }],
    },
  ]
}

async function fixture() {
  const runtime = process.env.IH_AUDIT_GATEWAY
  if (!runtime) throw new Error('Set IH_AUDIT_GATEWAY to the fixture Gateway.')
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-sub-'))
  const project = join(root.path, 'workspace')
  const home = join(root.path, 'state')
  const shapes = join(home, 'subscription-shapes')
  onTestFinished(async () => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await root.remove()
  })
  await mkdir(project)
  await mkdir(home)
  await writeFile(join(project, file), content)
  for (const key of ['HOME', 'USERPROFILE', 'IH_NEO_HOME', 'IH_CONFIG_DIR', 'CODEX_HOME'])
    vi.stubEnv(key, home)
  vi.stubEnv('IH_NEO_PROMPT_CACHE', undefined)
  vi.stubEnv('IH_NEO_SEARCH_ENDPOINT', undefined)
  vi.stubEnv('NO_PROXY', '*')
  vi.stubEnv('no_proxy', '*')

  const bodies = []
  const replies = []
  const batches = []
  vi.stubGlobal('fetch', async (_url, init) => {
    // Count every dispatch, including rejected, aborted or unexpected requests. Never forward one.
    const index = bodies.push(null) - 1
    bodies[index] = JSON.parse(init.body)
    const next = replies.shift()
    if (!next) return new Response('Unexpected dispatch', { status: 400 })
    return typeof next === 'function' ? next(init.signal) : sse(next, index)
  })

  async function submit(actor, client, input) {
    const { id, status, blockedRead } = input
    const cancelOnRead = blockedRead && status === 'stopped'
    const count = bodies.length
    const pending = Promise.withResolvers()
    batches.push(...input.batches)
    if (!cancelOnRead) replies.push(...input.batches, terminalReply(id, status, pending))
    await actor.submit(id, user(id).content, client, true, undefined, undefined, 'ask-all')
    const settled = actor.session.settled(id)
    if (cancelOnRead) {
      expect(await Promise.race([blockedRead.started, settled])).toBe('reading')
      expect(await actor.session.cancel(id)).toMatchObject({ status: 'stopped' })
    } else if (status === 'stopped') {
      await Promise.race([pending.promise, settled])
      await actor.session.cancel(id)
    }
    const outcome = await settled
    blockedRead?.resume()
    noPrivateOutput(outcome, batches)
    expect(outcome.status, outcome.code).toBe(status)
    if (status === 'completed') expect(outcome.answer).toBe(answer(id).content)
    expect(bodies.length - count).toBe(cancelOnRead ? 0 : input.batches.length + 1)
    expect(replies).toHaveLength(0)
  }

  // Each run owns a new workspace, writer, actor and Gateway client. Only the synthetic files survive.
  let created = false
  async function run(turns, { route = {}, operatorTools, fork = false, routing, maxRequestBytes } = {}) {
    const before = bodies.length
    const approvals = []
    const notices = []
    const observe = (event) => notices.push(event)
    return withResource(await localWorkspace(project, { home, runtime }), async (ws) => {
      const gateway = selectedClient(route)
      // A host can also accept an already assembled adapter. Use that entry only to observe routing hooks.
      const client = routing
        ? { ...gateway, ...ihTextModel(gateway, '', undefined, { namespace: ws.sessionScope, ...routing }) }
        : gateway
      const ticket = fork && (await ws.forks.request(session))
      const id = fork ? ticket.operation.targetSessionId : session
      const loc = ws.location(id)
      const writer = fork ? (await ws.forks.open(ticket)).take() : await loc.writer(created)
      created = true
      return withResource(writer, async (log) => {
        const options = {
          operatorTools,
          maxRequestBytes,
          onPresentation: observe,
          onModelUsage: observe,
          async requestApproval(call) {
            approvals.push(structuredClone(call))
            return 'allow'
          },
        }
        await withResource(await loc.execute(log, client, options), async (actor) => {
          const detach = actor.session.subscribe(observe)
          try {
            for (const input of turns) {
              const chosen = input.route ? selectedClient(input.route) : client
              await submit(actor, chosen, input)
            }
          } finally {
            detach()
          }
        })
        const facts = readTextJournal(log).map(({ fact }) => fact)
        const display = await loc.display(
          log,
          turns.map((t) => t.id),
        )
        const usage = await ws.usageRequests(id)
        noPrivateOutput([log.records(), facts, approvals, notices, display, usage], batches)
        return { bodies: bodies.slice(before), approvals, facts, usage }
      })
    })
  }
  return { run, bodies, shapes }
}

it('sends the whole Responses prefix across turns and a cold reopen, with normalized public reads', async () => {
  const f = await fixture()
  const first = await f.run([seed, turn('warm')])
  const cold = await f.run([turn('cold')])
  const [start, live, warm, reopened] = f.bodies
  expect(f.bodies).toHaveLength(4)
  const publicCall = { id: 'read-seed', name: 'read_file', argumentsJson: normalized }
  expect(first.approvals).toStrictEqual([publicCall])
  expect(cold.approvals).toStrictEqual([])
  expect(cold.facts.filter((x) => x.type === 'tool/request').map((x) => x.calls)).toStrictEqual([
    [publicCall],
  ])
  const reads = cold.facts.filter((x) => x.type === 'tool/result')
  expect(reads).toHaveLength(1)
  expect(reads[0].errorCode).toBeUndefined()
  expect(JSON.parse(reads[0].content)).toMatchObject({ path: file, offset: 0, content })
  expect(cold.usage.rows).toHaveLength(4)
  for (const row of cold.usage.rows) expect(row.billingKind).toBe('subscription')

  expect(start.model).toBe(model)
  const definitions = start.tools.find((t) => t.name === 'ih').tools
  const read = definitions.find((t) => t.name === 'read_file')
  expect(read.parameters.properties.offset).toMatchObject({ type: ['integer', 'null'], minimum: 0 })
  expect(read.parameters.required.toSorted()).toStrictEqual([
    'inline',
    'maxBytes',
    'offset',
    'path',
    'version',
  ])
  expect(start.prompt_cache_key).toBeTruthy()
  for (const body of [live, warm, reopened]) {
    expect(body.tools).toStrictEqual(start.tools)
    expect(body.prompt_cache_key).toBe(start.prompt_cache_key)
  }
  expect(start.input).toStrictEqual([
    { role: 'developer', content: [{ type: 'input_text', text: expect.stringMatching(/\S/) }] },
    user('seed'),
  ])
  const result = { type: 'function_call_output', call_id: 'read-seed', output: reads[0].content }
  expect(live.input).toStrictEqual([...start.input, call('read-seed'), result])
  const expected = [...live.input, answer('seed'), user('warm')]
  expect.soft(warm.input).toStrictEqual(expected)
  expect(reopened.input).toStrictEqual([...expected, answer('warm'), user('cold')])
}, 20000)

it('keeps a cold read within the public packet budget without repeating the tool or the request', async () => {
  const f = await fixture()
  await f.run([seed])
  const live = f.bodies[1]
  const extra = call('read-next')
  const result = { ...results(live)[0], call_id: extra.call_id }
  const target = structuredClone(live)
  calls(target)[0].arguments = normalized
  target.input.push(answer('seed'), user('next'), extra, result)
  // Derive the ceiling from the actual encoder rather than a catalog snapshot.
  const maxRequestBytes = Buffer.byteLength(JSON.stringify(target))
  const {
    bodies: [first, chosen],
    approvals,
    facts,
    usage,
  } = await f.run([turn('next', [extra])], { maxRequestBytes })
  expect(calls(first)).toStrictEqual([call('read-seed')])
  expect(calls(chosen)).toStrictEqual([call('read-seed', normalized), extra])
  expect(Buffer.byteLength(JSON.stringify(chosen))).toBe(maxRequestBytes)
  expect(f.bodies).toHaveLength(4)
  expect(usage.rows).toHaveLength(4)
  expect(approvals).toStrictEqual([{ id: extra.call_id, name: 'read_file', argumentsJson: normalized }])
  expect(facts.filter((fact) => fact.type === 'tool/result')).toHaveLength(2)
}, 20000)

it('never fills omitted arguments, even with an identical schema and selected route', async () => {
  const f = await fixture()
  const plain = call('read-seed', normalized)
  await f.run([turn('seed', [plain]), turn('warm')])
  await f.run([turn('cold')])
  expect(f.bodies).toHaveLength(4)
  for (const body of f.bodies.slice(1)) expect(calls(body)).toStrictEqual([plain])
})

it('binds identical public calls to their exact batch, index and turn across reused IDs', async () => {
  const f = await fixture()
  const one = [call('plain', normalized), call('again')]
  const two = [call('again', partial)]
  const three = [call('again', normalized)]
  await f.run([turn('first', one, two), turn('second', three)])
  const {
    bodies: [cold],
    facts,
  } = await f.run([turn('cold')])
  expect(f.bodies).toHaveLength(6)
  const publicCalls = facts.filter((x) => x.type === 'tool/request').flatMap((x) => x.calls)
  expect(publicCalls).toStrictEqual(
    ['plain', 'again', 'again', 'again'].map((id) => ({
      id,
      name: 'read_file',
      argumentsJson: normalized,
    })),
  )
  const expected = [one[0], one[1], call('call_neo_1', partial), call('call_neo_2', normalized)]
  expect(calls(f.bodies[3])).toStrictEqual(expected.slice(0, 3))
  expect(results(cold).map((r) => r.call_id)).toStrictEqual(expected.map((c) => c.call_id))
  expect(calls(cold)).toStrictEqual(expected)
}, 20000)

it.each([
  ['a different fingerprint', { fingerprint: hash('other-route') }],
  ['a different named account', { profile: 'codex-sub-' + hash('second-account').slice(0, 16) }],
  ['a different model', { model: 'gpt-6.2-astra-fixture' }],
  ['no verified fingerprint', { fingerprint: null }],
  ['an API client', { billingKind: undefined }],
  ['another protocol', { protocol: 'openai-compatible' }],
])(
  'uses only public history after a cold switch to %s',
  async (_, route) => {
    const f = await fixture()
    await f.run([seed])
    await receipt(f.shapes)
    const {
      bodies: [next],
    } = await f.run([turn('changed')], { route })
    expect(f.bodies).toHaveLength(3)
    expect(calls(next).map((c) => [c.call_id, c.name, c.arguments])).toStrictEqual([
      ['read-seed', 'read_file', normalized],
    ])
    expect(results(next)).toHaveLength(1)
  },
  20000,
)

it.each([
  ['foreground', {}, true],
  ['subagent', { isSubagent: true }, false],
  ['disabled', { disabled: true }, false],
])('exposes history callbacks only to enabled foreground requests (%s)', async (_, flags, enabled) => {
  const f = await fixture()
  const history = { record: vi.fn(), lookup: vi.fn() }
  await f.run([seed, turn('follow')], { routing: { ...flags, subscriptionHistory: history } })
  expect(f.bodies).toHaveLength(3)
  if (enabled) {
    expect(history.record).toHaveBeenCalledExactlyOnceWith(
      { sessionId: session, inputId: 'seed', start: expect.any(Number), step: expect.any(Number) },
      [{ index: 0, shape: expect.objectContaining({ slots: expect.any(Array) }) }],
    )
    expect(history.lookup).toHaveBeenCalledWith({
      id: 'read-seed',
      name: 'read_file',
      argumentsJson: normalized,
    })
  } else {
    expect(history.record).not.toHaveBeenCalled()
    expect(history.lookup).not.toHaveBeenCalled()
  }
  // Even the enabled observer supplied no lookup evidence.
  expect(calls(f.bodies[2])).toStrictEqual([call('read-seed', normalized)])
})

it('checks the binding chosen by submit even while the original actor is still open', async () => {
  const f = await fixture()
  const switched = { ...turn('switch'), route: { fingerprint: hash('switch-in-place') } }
  await f.run([seed, switched])
  expect(f.bodies).toHaveLength(3)
  expect(calls(f.bodies[1])).toStrictEqual([call('read-seed')])
  expect(calls(f.bodies[2])).toStrictEqual([call('read-seed', normalized)])
})

it('does not borrow shape evidence for inherited fork messages', async () => {
  const f = await fixture()
  await f.run([seed])
  await receipt(f.shapes)
  const {
    bodies: [branch],
    approvals,
  } = await f.run([turn('branch')], { fork: true })
  expect(f.bodies).toHaveLength(3)
  expect(approvals).toHaveLength(0)
  expect(calls(branch)).toStrictEqual([call('read-seed', normalized)])
  expect(results(branch)).toStrictEqual(results(f.bodies[1]))
}, 20000)

it.each(['unchanged', 'changed', 'unavailable'])(
  'rechecks each tool independently on reopen (%s)',
  async (state) => {
    const f = await fixture()
    const executed = []
    const name = 'check_quantity'
    const originalArgs = '{"limit":null,"label":"sample"}'
    const clean = '{"label":"sample"}'
    const tool = (minimum) => ({
      effect: 'read',
      definition: {
        name,
        description: 'Check a synthetic label.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['label'],
          properties: { label: { type: 'string' }, limit: { type: 'integer', minimum } },
        },
      },
      execute(args) {
        executed.push(structuredClone(args))
        return { content: 'Checked the sample.' }
      },
    })
    const mixed = call('mixed', JSON.stringify({ offset: 0, version: null, path: file, inline: false }))
    const request = call('check-sample', originalArgs, name)
    const { approvals } = await f.run([turn('check', [mixed, request])], { operatorTools: () => [tool(0)] })
    expect(approvals).toStrictEqual([
      {
        id: 'mixed',
        name: 'read_file',
        argumentsJson: JSON.stringify({ offset: 0, path: file, inline: false }),
      },
      { id: 'check-sample', name, argumentsJson: clean },
    ])
    expect(executed).toStrictEqual([{ label: 'sample' }])
    expect(calls(f.bodies[1])).toStrictEqual([mixed, request])
    const minimum = state === 'changed' ? 1 : 0
    const {
      bodies: [cold],
    } = await f.run([turn('cold')], {
      operatorTools: () => (state === 'unavailable' ? [] : [tool(minimum)]),
    })
    const schema = cold.tools.find((t) => t.name === 'ih').tools.find((t) => t.name === name)
    if (state === 'unavailable') expect(schema).toBeUndefined()
    else expect(schema.parameters.properties.limit.minimum).toBe(minimum)
    expect(calls(cold)).toStrictEqual([
      mixed,
      state === 'unchanged' ? request : call('check-sample', clean, name),
    ])
    expect(executed).toHaveLength(1)
    expect(f.bodies).toHaveLength(3)
  },
  20000,
)

async function files(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
}

// Discover opaque vault coordinates only inside this test's disposable home.
async function receipt(directory) {
  const paths = (await files(directory)).filter((p) => /^s-[a-f0-9]{64}\.bin$/.test(basename(p)))
  expect(paths, 'encrypted subscription receipt for the single fixture batch').toHaveLength(1)
  const path = paths[0]
  const generation = basename(dirname(path))
  const scope = basename(dirname(dirname(path)))
  const series = basename(path).slice(2, -4)
  return { path, generation, scope, series }
}

it('persists only numeric positions and digests inside the home checkpoint vault', async () => {
  const f = await fixture()
  await f.run([seed])
  const { path, generation, scope, series } = await receipt(f.shapes)
  const encrypted = await readFile(path)
  const vault = createCheckpointVault({ directory: f.shapes, scope })
  await withResource(vault, async (store) => {
    const bytes = await store.read(generation, series)
    const plain = Buffer.from(bytes).toString('utf8')
    for (const marker of [
      account,
      token,
      profile,
      fingerprint,
      model,
      file,
      content,
      session,
      'read-seed',
      'read_file',
      'seed',
      user('seed').content,
      answer('seed').content,
      'maxBytes',
      'inline',
    ]) {
      expect(plain.includes(marker), 'raw data inside a receipt').toBe(false)
      expect(encrypted.includes(marker), 'raw data outside encryption').toBe(false)
    }
    expect(encrypted.includes('slots')).toBe(false)
    const shapes = []
    JSON.parse(plain, (key, value) => {
      if (typeof value === 'string') expect(/^[a-f0-9]{64}$/.test(value)).toBe(true)
      if (typeof value === 'number') expect(Number.isSafeInteger(value) && value >= 0).toBe(true)
      if (key === 'slots') shapes.push(value)
      return value
    })
    expect(shapes).toHaveLength(1)
    expect(shapes[0]).toHaveLength(4)
    for (const slot of shapes[0]) expect(slot).toStrictEqual([expect.any(Number), expect.any(Number)])
  })
  expect(f.bodies).toHaveLength(2)
}, 20000)

async function corruptReceipt(directory, { path, scope, generation, series }) {
  const bytes = await readFile(path)
  bytes[bytes.length - 1] ^= 1
  await writeFile(path, bytes)
  await withResource(createCheckpointVault({ directory, scope }), async (vault) => {
    await expect(vault.read(generation, series)).rejects.toMatchObject({ code: 'ERR_CHECKPOINT_VAULT' })
  })
}

it.each(['missing', 'corrupt'])(
  'falls back once without a paid retry when the cold receipt is %s',
  async (state) => {
    const f = await fixture()
    await f.run([seed])
    const saved = await receipt(f.shapes)
    if (state === 'missing') await unlink(saved.path)
    else await corruptReceipt(f.shapes, saved)
    const {
      bodies: [cold],
      usage,
    } = await f.run([turn('cold')])
    expect(f.bodies).toHaveLength(3)
    expect(usage.rows).toHaveLength(3)
    expect(calls(cold)).toStrictEqual([call('read-seed', normalized)])
    expect(results(cold)).toStrictEqual(results(f.bodies[1]))
  },
  20000,
)

it.each(['ciphertext', 'index'])(
  'rebuilds only new successful batches after corrupt %s on cold reopen',
  async (damage) => {
    const f = await fixture()
    await f.run([seed])
    const saved = await receipt(f.shapes)
    if (damage === 'ciphertext') await corruptReceipt(f.shapes, saved)
    else {
      const { scope, generation, series } = saved
      await withResource(createCheckpointVault({ directory: f.shapes, scope }), async (vault) => {
        await vault.replace(generation, series, Buffer.from('{"version":1,"rows":[null]}'))
      })
    }

    const old = call('read-seed', normalized)
    const fresh = call('read-fresh', partial)
    const {
      bodies: [fallback, live],
    } = await f.run([turn('fresh', [fresh])])
    expect(calls(fallback)).toStrictEqual([old])
    expect(results(fallback)).toStrictEqual(results(f.bodies[1]))
    expect(calls(live)).toStrictEqual([old, fresh])

    const {
      bodies: [cold],
      approvals,
      usage,
    } = await f.run([turn('cold')])
    expect(f.bodies).toHaveLength(5)
    expect(usage.rows).toHaveLength(5)
    expect(approvals).toHaveLength(0)
    expect(results(cold)).toStrictEqual(results(live))
    expect(calls(cold)).toStrictEqual([old, fresh])
  },
  20000,
)

// Stall only this fixture's history read until the turn settles. Closing the actor may drain pending I/O.
async function withBlockedRead(directory, run) {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let timer
  let expired = false
  function resume() {
    clearTimeout(timer)
    release.resolve()
  }
  const factory = vi.spyOn(checkpoints, 'createCheckpointVault').mockImplementation((options) => {
    const vault = createCheckpointVault(options)
    if (options.directory !== directory) return vault
    return {
      ...vault,
      read() {
        started.resolve('reading')
        timer ??= setTimeout(() => {
          expired = true
          release.resolve()
        }, 2000)
        return release.promise
      },
    }
  })
  try {
    const result = await run({ started: started.promise, resume })
    expect(expired, 'turn waited for the blocked subscription vault read').toBe(false)
    return result
  } finally {
    resume()
    factory.mockRestore()
  }
}

it('settles a cancellation during a cold vault read before dispatch or read completion', async () => {
  const f = await fixture()
  await f.run([seed])
  await receipt(f.shapes)
  const { facts, usage } = await withBlockedRead(f.shapes, (blockedRead) =>
    f.run([{ ...turn('cancel'), status: 'stopped', blockedRead }]),
  )
  expect(facts.at(-1)).toMatchObject({ type: 'turn/stopped', inputId: 'cancel' })
  expect(f.bodies).toHaveLength(2)
  expect(usage.rows).toHaveLength(2)
}, 20000)

it.each(['cancelled', 'late'])(
  'does not make the next matching route wait on a %s read or overwrite an unread index',
  async (kind) => {
    const f = await fixture()
    const route = { fingerprint: hash('second-valid-route') }
    await f.run([seed, { ...turn('different', [call('read-other')]), route }])
    const { path } = await receipt(f.shapes)
    const before = await readFile(path)
    const { bodies, approvals } = await withBlockedRead(f.shapes, (blockedRead) =>
      f.run([
        kind === 'cancelled'
          ? { ...turn('cancel'), status: 'stopped', blockedRead: { ...blockedRead, resume() {} } }
          : turn('timed'),
        { ...turn('later', [call('new-call')]), route },
      ]),
    )
    expect(bodies).toHaveLength(kind === 'cancelled' ? 2 : 3)
    expect(calls(bodies.at(-2))).toStrictEqual([
      call('read-seed', normalized),
      call('read-other', normalized),
    ])
    expect(approvals.map((c) => c.id)).toStrictEqual(['new-call'])
    expect((await readFile(path)).equals(before)).toBe(true)
    const {
      bodies: [reopened],
    } = await f.run([turn('check')])
    expect(calls(reopened)[0]).toStrictEqual(call('read-seed'))
  },
  20000,
)

it('completes a cold turn without waiting for the vault when no historical route matches', async () => {
  const f = await fixture()
  await f.run([seed])
  await receipt(f.shapes)
  const route = { fingerprint: hash('other-route') }
  const {
    bodies: [cold],
    usage,
  } = await withBlockedRead(f.shapes, (blockedRead) =>
    f.run([{ ...turn('changed'), blockedRead }], { route }),
  )
  expect(calls(cold)).toStrictEqual([call('read-seed', normalized)])
  expect(results(cold)).toStrictEqual(results(f.bodies[1]))
  expect(f.bodies).toHaveLength(3)
  expect(usage.rows).toHaveLength(3)
}, 20000)

it('does not retry or lose the committed turn if receipt storage is unavailable', async () => {
  const f = await fixture()
  await writeFile(f.shapes, failureDetail)
  await f.run([seed])
  const {
    bodies: [cold],
    usage,
  } = await f.run([turn('cold')])
  expect(calls(cold)).toStrictEqual([call('read-seed', normalized)])
  expect(results(cold)).toStrictEqual(results(f.bodies[1]))
  expect(await readFile(f.shapes, 'utf8')).toBe(failureDetail)
  expect(f.bodies).toHaveLength(3)
  expect(usage.rows).toHaveLength(3)
})

it.each([
  ['prompt cache off', {}, true],
  ['unnamed profile', { profile: null }],
  ['non-subscription profile', { profile: 'other-profile' }],
  ['uppercase account suffix', { profile: 'codex-sub-' + 'A'.repeat(16) }],
  ['short account suffix', { profile: 'codex-sub-' + 'a'.repeat(15) }],
  ['unverified binding', { fingerprint: null }],
])('keeps normalized public history and writes no receipts for %s', async (_, route, off) => {
  const f = await fixture()
  if (off) vi.stubEnv('IH_NEO_PROMPT_CACHE', 'off')
  await f.run([seed, turn('warm')], { route })
  expect(await files(f.shapes)).toStrictEqual([])
  await f.run([turn('cold')], { route })
  expect(await files(f.shapes)).toStrictEqual([])
  expect(f.bodies).toHaveLength(4)
  for (const body of f.bodies.slice(2)) expect(calls(body)).toStrictEqual([call('read-seed', normalized)])
})

it('ignores an existing receipt and does not replace it while prompt cache is off', async () => {
  const f = await fixture()
  await f.run([seed])
  const { path } = await receipt(f.shapes)
  const paths = await files(f.shapes)
  const before = hash(await readFile(path))
  vi.stubEnv('IH_NEO_PROMPT_CACHE', 'off')
  const {
    bodies: [cold],
  } = await f.run([turn('disabled', [call('disabled-read', partial)])])
  expect(calls(cold)).toStrictEqual([call('read-seed', normalized)])
  expect(await files(f.shapes)).toStrictEqual(paths)
  expect(hash(await readFile(path))).toBe(before)
  expect(f.bodies).toHaveLength(4)
}, 20000)

it.each(['stopped', 'failed'])(
  'does not publish the tool batch of a %s input or replay it for another input',
  async (status) => {
    const f = await fixture()
    const abandoned = { ...turn('abandoned', [call('reusable')]), status }
    const { facts } = await f.run([abandoned])
    expect(facts.some((x) => x.type === 'tool/result' && x.callId === 'reusable' && !x.errorCode)).toBe(true)
    expect(facts.at(-1).type).toBe('turn/' + status)
    expect(await files(f.shapes)).toStrictEqual([])
    const plain = call('reusable', normalized)
    await f.run([turn('retry', [plain])])
    const {
      bodies: [cold],
    } = await f.run([turn('cold')])
    expect(f.bodies).toHaveLength(5)
    expect(calls(f.bodies[2])).toStrictEqual([])
    expect(calls(cold)).toStrictEqual([plain])
    expect(cold.input).not.toContainEqual(user('abandoned'))
  },
  20000,
)
