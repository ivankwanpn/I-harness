import { expect, it } from 'vitest'
import { describeCacheEvidence, describeUsageReceipt, readUsageReceipt } from '@ih-neo/model-usage'

const receipt = (attempts) => ({
  version: 1,
  sessionId: 'fixture-session',
  inputId: 'fixture-current-id',
  start: 5,
  step: 6,
  purpose: 'turn',
  outcome: 'end',
  model: 'fixture-model',
  profile: 'fixture-profile',
  protocol: 'fixture-protocol',
  attempts,
})

const detail = (attempts) => describeUsageReceipt(receipt(attempts))

const includes = (input, read) => ({
  inputTokenSemantics: 'includes-cache',
  inputTokens: input,
  ...(read !== undefined && { cacheReadTokens: read }),
})

const comparison = (fields = {}) => ({
  version: 1,
  messages: 4,
  tools: 1,
  previous: { inputId: 'fixture-previous-id', start: 2, step: 3 },
  previousMessages: 4,
  commonMessages: 4,
  instructionsChanged: false,
  toolsChanged: false,
  route: 'same',
  ...fields,
})

const unknownLocal = { prefix: 'unknown', changed: [], route: 'unknown' }

it('preserves a reported zero and leaves an unreported cache counter null', () => {
  expect(describeCacheEvidence(detail([includes(30, 0)]))).toEqual({
    provider: { status: 'no-hit', input: 30, cacheRead: 0, cacheMiss: 30, hitRate: 0 },
    local: unknownLocal,
  })
  expect(describeCacheEvidence(detail([includes(30)])).provider).toEqual({
    status: 'partial',
    input: 30,
    cacheRead: null,
    cacheMiss: null,
    hitRate: null,
  })
  expect(describeCacheEvidence(detail([includes(0, 0)])).provider).toEqual({
    status: 'no-input',
    input: 0,
    cacheRead: 0,
    cacheMiss: 0,
    hitRate: null,
  })
  expect(describeCacheEvidence(detail([includes(0)])).provider.status).toBe('partial')
  expect(describeCacheEvidence(detail([{ outputTokens: 4 }])).provider).toEqual({
    status: 'unknown',
    input: null,
    cacheRead: null,
    cacheMiss: null,
    hitRate: null,
  })
})

it('withholds a hit rate for a retry with missing usage and keeps measured counts', () => {
  expect(describeCacheEvidence(detail([{}, includes(80, 20)])).provider).toEqual({
    status: 'partial',
    input: 80,
    cacheRead: 20,
    cacheMiss: 60,
    hitRate: null,
  })
  expect(describeCacheEvidence(detail([includes(80), { cacheReadTokens: 20 }])).provider).toEqual({
    status: 'partial',
    input: 80,
    cacheRead: 20,
    cacheMiss: null,
    hitRate: null,
  })
})

it('uses normalized input for both provider conventions and weights combined attempts by input', () => {
  const exclusive = {
    inputTokenSemantics: 'excludes-cache',
    inputTokens: 30,
    cacheCreationTokens: 10,
    cacheReadTokens: 60,
  }
  const inclusive = { ...includes(100, 60), cacheCreationTokens: 10 }
  const normalized = { status: 'partial-hit', input: 100, cacheRead: 60, cacheMiss: 40, hitRate: 0.6 }
  expect(describeCacheEvidence(detail([exclusive])).provider).toEqual(normalized)
  expect(describeCacheEvidence(detail([inclusive])).provider).toEqual(normalized)
  expect(describeCacheEvidence(detail([exclusive, includes(20, 0)])).provider).toEqual({
    status: 'partial-hit',
    input: 120,
    cacheRead: 60,
    cacheMiss: 60,
    hitRate: 0.5,
  })
  expect(describeCacheEvidence(detail([{ ...exclusive, cacheReadTokens: undefined }])).provider).toEqual({
    status: 'partial',
    input: null,
    cacheRead: null,
    cacheMiss: 40,
    hitRate: null,
  })
})

it('retains available observations when a cache attempt is invalid or its input sum overflows', () => {
  const inconsistent = { ...includes(5, 4), cacheCreationTokens: 2 }
  expect(describeCacheEvidence(detail([inconsistent, includes(8, 4)])).provider).toEqual({
    status: 'invalid',
    input: 8,
    cacheRead: 4,
    cacheMiss: 4,
    hitRate: null,
  })
  const max = Number.MAX_SAFE_INTEGER
  expect(describeCacheEvidence(detail([includes(max, max), includes(1, 0)])).provider).toEqual({
    status: 'invalid',
    input: null,
    cacheRead: max,
    cacheMiss: 1,
    hitRate: null,
  })
})

it('reports identical inputs and zero hits independently', () => {
  expect(describeCacheEvidence(detail([includes(30, 0)]), comparison())).toEqual({
    provider: { status: 'no-hit', input: 30, cacheRead: 0, cacheMiss: 30, hitRate: 0 },
    local: { prefix: 'same', changed: [], route: 'same', stableEqualParts: 4, previousMessages: 4 },
  })
})

it('reports changed tools alongside provider cache hits', () => {
  expect(describeCacheEvidence(detail([includes(30, 30)]), comparison({ toolsChanged: true }))).toEqual({
    provider: { status: 'all-hit', input: 30, cacheRead: 30, cacheMiss: 0, hitRate: 1 },
    local: {
      prefix: 'diverged',
      changed: ['tools'],
      route: 'same',
      stableEqualParts: 4,
      previousMessages: 4,
    },
  })
})

it('distinguishes append and shortening from changes within the common range', () => {
  const unknownUsage = detail([{}])
  expect(describeCacheEvidence(unknownUsage, comparison({ messages: 5 })).local).toEqual({
    prefix: 'append',
    changed: [],
    route: 'same',
    stableEqualParts: 4,
    previousMessages: 4,
  })
  expect(describeCacheEvidence(unknownUsage, comparison({ messages: 2, commonMessages: 2 })).local).toEqual({
    prefix: 'shorter',
    changed: [],
    route: 'same',
    stableEqualParts: 2,
    previousMessages: 4,
  })
  expect(
    describeCacheEvidence(
      unknownUsage,
      comparison({
        messages: 5,
        commonMessages: 2,
        instructionsChanged: true,
        toolsChanged: true,
        route: 'changed',
      }),
    ).local,
  ).toEqual({
    prefix: 'diverged',
    changed: ['instructions', 'tools', 'messages', 'route'],
    route: 'changed',
    stableEqualParts: 2,
    previousMessages: 4,
  })
  expect(describeCacheEvidence(unknownUsage, comparison({ route: 'unknown' })).local).toEqual({
    prefix: 'same',
    changed: [],
    route: 'unknown',
    stableEqualParts: 4,
    previousMessages: 4,
  })
})

it('treats absent baselines and malformed comparisons as unknown without changing provider observations', () => {
  const usage = detail([includes(10, 5)])
  const expected = describeCacheEvidence(usage)
  for (const invalid of [
    null,
    { version: 1, messages: 4, tools: 1 },
    comparison({ version: 2 }),
    comparison({ commonMessages: 5 }),
    comparison({ instructionsChanged: 'fixture-text' }),
    comparison({ previous: { inputId: 'fixture-id', start: 4, step: 3 } }),
    comparison({ checkpoint: { state: 'restored', elapsedMs: -1 } }),
    comparison({ checkpoint: { state: 'first' } }),
    comparison({ checkpoint: { state: 'restored', secret: 'fixture-secret' } }),
    {
      get version() {
        throw Error('fixture error')
      },
    },
  ]) {
    expect(describeCacheEvidence(usage, invalid)).toEqual(expected)
  }
  expect(expected.local).toEqual(unknownLocal)
})

it('projects recovered comparison metadata from a persisted receipt', () => {
  const persisted = JSON.parse(
    JSON.stringify({
      ...receipt([includes(10, 5)]),
      inputComparison: comparison({
        messages: 6,
        checkpoint: { state: 'restored', elapsedMs: 45_000 },
      }),
    }),
  )
  const recovered = readUsageReceipt(persisted)
  expect(describeCacheEvidence(describeUsageReceipt(recovered), recovered.inputComparison)).toEqual({
    provider: { status: 'partial-hit', input: 10, cacheRead: 5, cacheMiss: 5, hitRate: 0.5 },
    local: {
      prefix: 'append',
      changed: [],
      route: 'same',
      stableEqualParts: 4,
      previousMessages: 4,
      checkpoint: { state: 'restored', elapsedMs: 45_000 },
    },
  })
})

it('preserves a checkpoint state without a baseline and accepts a measured zero gap', () => {
  const usage = detail([{}])
  const first = {
    version: 1,
    messages: 4,
    tools: 1,
    checkpoint: { state: 'unconfirmed' },
  }
  expect(describeCacheEvidence(usage, first).local).toEqual({
    ...unknownLocal,
    checkpoint: { state: 'unconfirmed' },
  })
  expect(
    describeCacheEvidence(usage, comparison({ checkpoint: { state: 'continued', elapsedMs: 0 } })).local
      .checkpoint,
  ).toEqual({ state: 'continued', elapsedMs: 0 })
})

it('projects only public counts and indicators from frozen inputs', () => {
  const usage = Object.freeze(detail([includes(10, 5)]))
  const fixture = comparison({
    request: 'fixture-private-request',
    schema: 'fixture-private-schema',
    secret: 'fixture-private-secret',
  })
  const metadata = Object.freeze({ ...fixture, previous: Object.freeze(fixture.previous) })
  expect(describeCacheEvidence(usage, metadata)).toEqual(describeCacheEvidence(usage, comparison()))
  expect(JSON.stringify(describeCacheEvidence(usage, metadata))).not.toContain('fixture')
})

it('keeps an unchanged or extended local prefix when only the model route changes', () => {
  for (const [messages, prefix] of [[4, 'same'], [6, 'append'], [3, 'shorter']]) {
    const local = describeCacheEvidence(
      detail([includes(30, 0)]),
      comparison({ messages, commonMessages: Math.min(4, messages), route: 'changed' }),
    ).local
    expect(local).toMatchObject({ prefix, changed: ['route'], route: 'changed' })
  }
})
