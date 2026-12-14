import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// A read-only comparison of the original wire clients and usage aggregator. Credentials and all I/O are fixtures.
const [kind, base] = process.argv.slice(2)
assert.ok(['source', 'installed'].includes(kind) && path.isAbsolute(base))
const installed = kind === 'installed'
const from = createRequire(path.join(base, installed ? 'cli/package.json' : 'packages/provider/package.json'))
const entry = (name) =>
  installed ? from.resolve('@i-harness/' + name) : path.join(base, 'packages', name, 'src/index.ts')
const load = (name) => import(pathToFileURL(entry(name)).href)
const statsEntry = entry('usage-stats')
// Direct the same synthetic observations to the reducer used by the default Desktop statistics page.
const { queryUsageObservations } = await import(
  pathToFileURL(path.join(path.dirname(statsEntry), 'observation-query' + path.extname(statsEntry))).href
)
const [
  { createOpenAICompatibleClient },
  { createOpenAIClient },
  { createGeminiClient },
  { aggregateUsage },
  { mergeUsageReport, hasConflictingUsage },
] = await Promise.all(
  ['llm-openai-compatible', 'llm-openai', 'llm-gemini', 'usage-stats', 'llm-seam'].map(load),
)
const packets = []
let wire, updates
const fetchFixture = async (_url, init) => {
  const headers = new Headers(init.headers)
  packets.push({
    body: JSON.parse(init.body),
    thread: headers.get('thread-id'),
    session: headers.get('session-id'),
    turn: headers.get('x-codex-turn-state'),
  })
  const usage = (reads) => ({
    prompt_tokens: 1000,
    prompt_cache_hit_tokens: reads,
    prompt_cache_miss_tokens: 1000 - reads,
    completion_tokens: 20,
  })
  let frames
  if (wire === 'chat')
    frames = [
      ...updates.map((n) => ({ choices: [], usage: usage(n) })),
      { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] },
      '[DONE]',
    ]
  if (wire === 'responses')
    frames = [
      { type: 'response.output_text.delta', delta: 'ok' },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 800 }, output_tokens: 20 },
        },
      },
    ]
  if (wire === 'gemini')
    frames = [
      {
        candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      },
    ]
  assert.ok(frames)
  return new Response(
    frames.map((x) => 'data: ' + (typeof x === 'string' ? x : JSON.stringify(x)) + '\n\n').join(''),
    {
      headers: {
        'content-type': 'text/event-stream',
        'x-codex-turn-state': 'fixture-turn-' + packets.length,
      },
    },
  )
}
const originalFetch = globalThis.fetch
globalThis.fetch = fetchFixture
const session = 'synthetic-session',
  key = 'ih_' + createHash('sha256').update(session).digest('hex').slice(0, 48)
const scope = () => Object.freeze({ sessionId: session, turnId: crypto.randomUUID() })
const request = {
  messages: [{ role: 'user', content: 'read' }],
  tools: [],
  baseInstructions: 'stable rules',
  systemPrompt: 'stable rules\n\ntodo A',
  promptCache: { key },
  requestScope: scope(),
}
const config = {
  model: 'fixture',
  apiKey: 'synthetic',
  baseUrl: 'https://fixture.invalid',
  fetch: fetchFixture,
  promptCache: { mode: 'automatic' },
}
async function send(protocol, client, req, readCounts = [800]) {
  wire = protocol
  updates = readCounts
  const n = packets.length,
    usage = {},
    readings = []
  let ended = false
  for await (const e of client.stream(req)) {
    if (e.type === 'error') throw e.error
    if (e.type === 'usage') {
      readings.push(e.usage.cacheReadTokens)
      mergeUsageReport(usage, e.usage)
    }
    if (e.type === 'end') ended = true
  }
  assert.equal(ended, true)
  assert.equal(packets.length, n + 1)
  return { packet: packets[n], usage, readings }
}
try {
  const chat = createOpenAICompatibleClient(config)
  const one = await send('chat', chat, request)
  const two = await send('chat', chat, { ...request, systemPrompt: 'stable rules\n\ntodo B' })
  const conflict = await send('chat', chat, request, [800, 100])
  const responses = await send('responses', createOpenAIClient(config), request)
  const auth = { accessToken: 'offline-fixture', accountId: 'fixture' }
  const subscription = createOpenAIClient({
    codexSubscription: true,
    resolveCodexAuth: async () => auth,
    model: 'gpt-6.2-astra',
  })
  const subA = (await send('responses', subscription, request)).packet
  const subB = (await send('responses', subscription, { ...request, systemPrompt: 'stable rules\n\ntodo B' }))
    .packet
  const subC = (await send('responses', subscription, { ...request, requestScope: scope() })).packet
  const explicit = {}
  for (const spelling of ['cachedContent', 'cached_content']) {
    const gemini = createGeminiClient({
      ...config,
      model: 'gemini-2.5-flash',
      options: { [spelling]: 'cachedContents/fixture' },
    })
    const { packet } = await send('gemini', gemini, {
      ...request,
      baseInstructions: '',
      systemPrompt: '',
      promptCache: { mode: 'off' },
    })
    explicit[spelling] =
      Object.hasOwn(packet.body, 'cachedContent') || Object.hasOwn(packet.body, 'cached_content')
  }
  const row = {
    id: 'one',
    startedAt: 1,
    durationMs: 1,
    workspace: 'fixture',
    billing: 'api',
    providerId: 'fixture',
    modelId: 'model',
    status: 'completed',
  }
  const query = { start: 0, end: 10, timeZone: 'UTC' },
    price = {
      providerId: row.providerId,
      modelId: row.modelId,
      inputPerMillion: 1,
      cacheReadPerMillion: 0.1,
      cacheCreationPerMillion: 0,
      outputPerMillion: 2,
      source: 'synthetic',
      updatedAt: 0,
    }
  const snapshot = aggregateUsage(
    [
      { ...row, ...one.usage },
      { ...row, id: 'two', inputTokens: 8000, inputTokenSemantics: 'includes-cache' },
      { ...row, id: 'three', inputTokens: 1000, cacheReadTokens: 0, inputTokenSemantics: 'includes-cache' },
    ],
    query,
    [price],
  )
  const backwards = aggregateUsage([{ ...row, ...conflict.usage }], query)
  const owner = { ownerSessionId: 'fixture-session', actionId: 'request' },
    attempt = { attemptId: 'transport' },
    candidate = {
      semanticId: 'a'.repeat(64),
      payloadId: 'b'.repeat(64),
      payloadKind: 'http-json-body',
      incarnation: 'live',
    },
    attribution = {
      providerId: row.providerId,
      modelId: row.modelId,
      workspace: row.workspace,
      billing: row.billing,
    }
  const observations = []
  function observe(source, fields) {
    const seq = observations.length + 1
    observations.push({
      kind: 'usage-observation',
      version: 1,
      source,
      observationId: 'row-' + seq,
      observedAt: seq,
      observation: { ...owner, ...(source === 'journal-fact' && { factSeq: seq }), ...fields },
    })
  }
  observe('journal-fact', {
    type: 'action-open',
    purpose: 'main',
    origin: { kind: 'input', seq: 0 },
    startedAt: 1,
    expiresAt: 100,
  })
  observe('journal-fact', { type: 'action-bind', executionDomain: 'physical' })
  observe('journal-fact', {
    type: 'attempt-reserve',
    ...attempt,
    ...candidate,
    ordinal: 1,
    lane: 'main',
    cause: 'initial',
  })
  observe('live-owner', { type: 'handoff', ...attempt, ...candidate, sendId: 's', rebind: 0, attribution })
  const usageFact = { type: 'usage-snapshot', ...attempt, ...attribution, sendId: 's', validity: 'valid' }
  for (const [i, read] of conflict.readings.entries())
    observe('live-owner', {
      ...usageFact,
      snapshotOrdinal: i + 1,
      terminalCoverage: 'partial',
      inputTokens: 1000,
      outputTokens: 20,
      cacheReadTokens: read,
      inputTokenSemantics: 'includes-cache',
    })
  observe('live-owner', { ...usageFact, snapshotOrdinal: 3, terminalCoverage: 'complete' })
  const desktop = queryUsageObservations(
    { observations, legacyRecords: [], prices: [price], warnings: [], observationNamespace: 'present' },
    query,
    'observations',
  )
  const sendRow = desktop.rows.find((r) => r.kind === 'send')
  assert.ok(sendRow)
  const output = {
    chatAutomaticHasBodyKey: Object.hasOwn(one.packet.body, 'prompt_cache_key'),
    responsesAutomaticHasBodyKey: responses.packet.body.prompt_cache_key === key,
    chatFirstSystemChanged: one.packet.body.messages[0].content !== two.packet.body.messages[0].content,
    subscription: {
      sameBodyKey:
        subA.body.prompt_cache_key === key &&
        subB.body.prompt_cache_key === key &&
        subC.body.prompt_cache_key === key,
      rootAffinityMatchesKey: subA.session === key,
      threadMatchesScope: subA.thread === session,
      sameTurnSticky: subA.turn === null && subB.turn !== null,
      newTurnClear: subC.turn === null,
      developerPrefixStable:
        subA.body.input[0].role === 'developer' &&
        JSON.stringify(subA.body.input[0]) === JSON.stringify(subB.body.input[0]),
      store: subA.body.store,
    },
    explicitGeminiReferenceSentWithOff: explicit,
    decreasingCumulativeReads: {
      adapterReports: conflict.readings,
      consideredInvalid: hasConflictingUsage(conflict.usage),
      finalRead: conflict.usage.cacheReadTokens,
      displayRate: backwards.summary.cacheHitRate,
      desktopRate: desktop.summary.cacheHitRate,
      desktopCoverage: sendRow.value.coverage,
    },
    mixedCoverage: {
      requests: snapshot.summary.requests,
      comparable: snapshot.summary.cacheMeasuredRequests,
      weightedRate: snapshot.summary.cacheHitRate,
      costForHitMissAndOutput: snapshot.records.find((r) => r.id === 'one').estimatedCostUsd,
    },
    network: 'synthetic transport',
    personalCredentials: false,
  }
  assert.deepEqual(output.decreasingCumulativeReads.adapterReports, [800, 100])
  assert.deepEqual([output.mixedCoverage.comparable, output.mixedCoverage.weightedRate], [2, 0.4])
  console.log(JSON.stringify(output))
} finally {
  globalThis.fetch = originalFetch
}
