import { expect, it } from 'vitest'
import { createUsageSummary, mergeModelUsage, meteredModel } from '@ih-neo/model-usage'

const context = {
  sessionId: 's',
  inputId: 'q',
  start: 2,
  step: 4,
  messages: [],
  signal: new AbortController().signal,
}
const row = (step, attempts) => ({
  version: 1,
  sessionId: 's',
  inputId: 'q',
  start: 2,
  step,
  purpose: 'turn',
  outcome: 'end',
  attempts,
})
it('excludes a physical attempt whose reported cumulative cached tokens fall from 800 to 100', () => {
  const first = mergeModelUsage(
    {},
    { inputTokens: 1000, inputTokenSemantics: 'includes-cache', cacheReadTokens: 800 },
  )
  const second = mergeModelUsage(first, { cacheReadTokens: 100 })
  const sum = createUsageSummary()
  sum.add(row(2, [mergeModelUsage(second, { outputTokens: 20 })]))
  expect(sum.snapshot()).toMatchObject({
    attempts: 1,
    invalidAttempts: 1,
    comparableAttempts: 0,
    cacheHitRate: null,
    comparableCacheReadTokens: null,
    comparableInputTokens: null,
  })
})
it('derives misses and full totals within a single attempt before combining reports', () => {
  const summary = createUsageSummary()
  summary.add(row(2, [{ inputTokens: 1000, inputTokenSemantics: 'includes-cache' }]))
  summary.add(row(3, [{ outputTokens: 50, cacheReadTokens: 40 }]))
  expect(summary.snapshot()).toMatchObject({
    knownInputTokens: 1000,
    inputReports: 1,
    outputTokens: 50,
    outputReports: 1,
    cacheReadTokens: 40,
    cacheMissTokens: null,
    comparableAttempts: 0,
    totalTokens: null,
    totalReports: 0,
  })
  summary.add(
    row(4, [
      {
        inputTokens: 100,
        cacheReadTokens: 20,
        cacheCreationTokens: 30,
        outputTokens: 2,
        inputTokenSemantics: 'includes-cache',
      },
    ]),
  )
  expect(summary.snapshot()).toMatchObject({
    knownInputTokens: 1100,
    outputTokens: 52,
    cacheReadTokens: 60,
    cacheMissTokens: 80,
    cacheWriteTokens: 30,
    totalTokens: 102,
    totalReports: 1,
    comparableAttempts: 1,
  })
  summary.add(row(5, [{ inputTokens: 30, cacheCreationTokens: 15, inputTokenSemantics: 'excludes-cache' }]))
  expect(summary.snapshot()).toMatchObject({
    cacheMissTokens: 125,
    cacheMissReports: 2,
    knownInputTokens: 1100,
    comparableInputTokens: 100,
    comparableCacheReadTokens: 20,
    comparableAttempts: 1,
    cacheHitRate: 0.2,
  })
})

it('weights comparable input tokens, preserves missing and zero, and accounts for cache writes exactly once', () => {
  const sum = createUsageSummary()
  expect(sum.snapshot()).toMatchObject({ attempts: 0, cacheReadTokens: null, cacheHitRate: null })
  sum.add(row(2, [{ inputTokenSemantics: 'includes-cache', inputTokens: 1000, cacheReadTokens: 800 }]))
  sum.add(
    row(3, [
      { inputTokenSemantics: 'excludes-cache', inputTokens: 60, cacheReadTokens: 0, cacheCreationTokens: 40 },
    ]),
  )
  sum.add(row(4, [{}, { inputTokenSemantics: 'excludes-cache', inputTokens: 10, cacheReadTokens: 8 }]))
  sum.add(row(5, [{ inputTokenSemantics: 'includes-cache', inputTokens: 10, cacheReadTokens: 11 }]))
  expect(sum.snapshot()).toMatchObject({
    attempts: 5,
    comparableAttempts: 2,
    reportedAttempts: 4,
    invalidAttempts: 1,
    comparableInputTokens: 1100,
    comparableCacheReadTokens: 800,
    cacheHitRate: 800 / 1100,
    cacheReadTokens: 808,
    cacheWriteTokens: 40,
  })
  const miss = createUsageSummary()
  miss.add(row(2, [{ inputTokenSemantics: 'includes-cache', inputTokens: 900, cacheReadTokens: 0 }]))
  expect(miss.snapshot().cacheHitRate).toBe(0)
  expect(mergeModelUsage({ outputTokens: 10 }, { outputTokens: 9 })).toMatchObject({
    measurementValidity: 'invalid',
  })
})

it('groups cache hits by profile, model and protocol and weights only comparable inputs', () => {
  const summary = createUsageSummary()
  const base = { profile: 'east', model: 'alpha', protocol: 'openai-compatible' }
  const otherProfile = { ...base, profile: 'west' }
  const otherModel = { ...base, model: 'beta' }
  const otherProtocol = { ...base, protocol: 'openai-responses' }
  const add = (step, route, usage) =>
    summary.add({ ...row(step, [{ inputTokenSemantics: 'includes-cache', ...usage }]), ...route })

  add(2, base, { inputTokens: 100, cacheReadTokens: 80 })
  add(3, otherProfile, { inputTokens: 200, cacheReadTokens: 150 })
  add(4, otherModel, { inputTokens: 500, cacheReadTokens: 0 })
  add(5, otherProtocol, { inputTokens: 600 })
  add(6, base, { inputTokens: 200, cacheReadTokens: 40 })

  const { models, ...totals } = summary.snapshot()
  expect(models).toHaveLength(4)
  const expectRoute = (route, counts) =>
    expect(models).toContainEqual(expect.objectContaining({ ...route, ...counts }))
  expectRoute(base, { steps: 2, comparableInputTokens: 300, cacheReadTokens: 120, cacheHitRate: 120 / 300 })
  expectRoute(otherProfile, { comparableInputTokens: 200, cacheReadTokens: 150, cacheHitRate: 150 / 200 })
  expectRoute(otherModel, { comparableInputTokens: 500, cacheReadTokens: 0, cacheHitRate: 0 })
  expectRoute(otherProtocol, { comparableInputTokens: null, cacheReadTokens: null, cacheHitRate: null })
  expect(totals).toMatchObject({
    attempts: 5,
    comparableAttempts: 4,
    knownInputTokens: 1600,
    comparableInputTokens: 1000,
    comparableCacheReadTokens: 270,
    cacheReadTokens: 270,
    cacheHitRate: 270 / 1000,
  })
})

it('records physical attempts only on issue and merges cumulative frames even when a later retry fails', async () => {
  const saved = []
  const model = meteredModel(
    {
      async generate() {
        throw Error('use prepare')
      },
      async prepare(req) {
        return {
          measurement: { coverage: 'unknown' },
          async generate() {
            req.onUsage({
              attempt: 1,
              usage: { inputTokens: 100, cacheReadTokens: 70, inputTokenSemantics: 'includes-cache' },
            })
            req.onUsage({ attempt: 1, usage: { inputTokens: 100, outputTokens: 2 } })
            req.onUsage({ attempt: 2 })
            req.onUsage({
              attempt: 2,
              usage: { inputTokens: 80, cacheReadTokens: 0, inputTokenSemantics: 'includes-cache' },
            })
            throw Error('provider ended early')
          },
        }
      },
    },
    {
      model: 'm',
      record: (r) => saved.push(r),
      recordError: () => {
        throw Error('unexpected')
      },
    },
  )
  await model.prepare(context)
  const chosen = await model.prepare(context)
  expect(saved).toEqual([])
  await expect(chosen.generate(() => {})).rejects.toThrow('provider ended early')
  expect(saved).toHaveLength(1)
  expect(saved[0]).toMatchObject({
    outcome: 'failed',
    attempts: [
      { inputTokens: 100, cacheReadTokens: 70, outputTokens: 2 },
      { inputTokens: 80, cacheReadTokens: 0 },
    ],
  })
  const summary = createUsageSummary()
  summary.add(saved[0])
  expect(summary.snapshot().cacheHitRate).toBe(70 / 180)
})
