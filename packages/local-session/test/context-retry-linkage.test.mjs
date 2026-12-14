import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { modelInputParts } from '@ih-neo/contracts'
import { sameInputCoordinate, usageId } from '@ih-neo/model-usage'
import { cacheContinuity, comparisonReceiptHash } from '../src/cache-continuity.mjs'
import { turnInputDetails, workspaceInputMeter } from '../src/input-meter.mjs'
import { openRuntime } from '../src/runtime-modules.mjs'
import { modelUsageStore } from '../src/usage-store.mjs'

const birth = 'a'.repeat(64)
const scope = 'fixture'
const sessionId = 'session'
const signal = new AbortController().signal
const route = { model: 'fixture', protocol: 'openai-responses', fingerprint: 'b'.repeat(64) }
const runtime = process.env.IH_AUDIT_GATEWAY ?? process.env.IH_NEO_RUNTIME
const rootCoordinate = { inputId: 'turn', start: 2, step: 2 }
const recoveryCoordinate = { ...rootCoordinate, contextRetry: 1 }
const nextCoordinate = { ...rootCoordinate, step: 3 }
const messages = [{ role: 'user', content: 'Fixture request.' }]
const request = (c) => ({ sessionId, ...c, signal, purpose: 'turn', messages })
const report = { inputTokenSemantics: 'includes-cache', inputTokens: 84, outputTokens: 5 }
const receipt = (c, extra) => ({
  version: 1,
  sessionId,
  ...c,
  purpose: 'turn',
  outcome: 'end',
  attempts: [report],
  ...extra,
})
const failed = receipt(rootCoordinate, { outcome: 'failed', attempts: [{}] })
const recovered = receipt(recoveryCoordinate)
const sha = (s) => createHash('sha256').update(s).digest('hex')

it.skipIf(!runtime)(
  'keeps the same vault series through original and recovery, and restores the exact physical receipt after reopening',
  async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'neo-recovery-linkage-'))
    const load = await openRuntime(runtime)
    const storage = await load('session-commit-log')
    const ledger = modelUsageStore(storage, path.join(directory, 'usage'), sessionId, birth, () => {})
    const hosts = [],
      slots = new Map(),
      checked = []
    t.onTestFinished(async () => {
      for (const host of hosts) await host.close()
      await ledger.close()
      await load.close()
      await rm(directory, { recursive: true, force: true })
    })
    const vault = {
      async provision() {},
      async seriesKey(generation) {
        return Uint8Array.from(Buffer.from(generation, 'hex'))
      },
      async read(_generation, series) {
        return slots.get(series)
      },
      async replace(_generation, series, bytes) {
        slots.set(series, Buffer.from(bytes))
      },
      async close() {},
    }
    async function host() {
      const value = cacheContinuity({
        storage,
        root: path.join(directory, 'comparison'),
        scope,
        vault,
        assertWorkspace: async () => {},
        async verifyReceipt({ previous, current, proof }) {
          checked.push({ previous, current, proof })
          let matched = false
          await ledger.read((r) => {
            if (sameInputCoordinate(r, previous) && comparisonReceiptHash(r) === proof) matched = true
          })
          return matched
        },
      })
      hosts.push(value)
      await value.prime()
      return value
    }
    async function settle(ticket, r) {
      const saved = { ...r, inputComparison: await ticket.comparison }
      await ledger.record(saved)
      await ticket.confirm(saved)
      return saved
    }
    const firstHost = await host()
    await firstHost.edit({ action: 'enable', expected: 0 }, signal)
    const original = await settle(firstHost.begin(birth, route, request(rootCoordinate)), failed)
    const series = sha(JSON.stringify(['cache-comparison/v1', scope, sessionId, birth, 'turn']))
    expect(JSON.parse(slots.get(series)).coordinate).toEqual(rootCoordinate)
    expect(usageId(original)).toBe(JSON.stringify(['turn', 2, 2, 'turn']))
    await firstHost.close()

    const secondHost = await host()
    const recovery = await settle(secondHost.begin(birth, route, request(recoveryCoordinate)), recovered)
    expect(recovery.inputComparison).toMatchObject({
      previous: rootCoordinate,
      checkpoint: { state: 'restored' },
    })
    expect(checked[0]).toEqual({
      previous: rootCoordinate,
      current: recoveryCoordinate,
      proof: comparisonReceiptHash(original),
    })
    expect(JSON.parse(slots.get(series)).coordinate).toEqual(recoveryCoordinate)
    expect(slots.size).toBe(1)
    await secondHost.close()

    const thirdHost = await host()
    const stale = thirdHost.begin(birth, route, request(rootCoordinate))
    expect((await stale.comparison).checkpoint.state).toBe('out-of-order')
    await stale.confirm(original)
    const next = await settle(thirdHost.begin(birth, route, request(nextCoordinate)), receipt(nextCoordinate))
    expect(next.inputComparison).toMatchObject({
      previous: recoveryCoordinate,
      checkpoint: { state: 'restored' },
    })
    expect(checked[1]).toEqual({
      previous: recoveryCoordinate,
      current: nextCoordinate,
      proof: comparisonReceiptHash(recovery),
    })

    const retryNext = { ...nextCoordinate, contextRetry: 1 }
    const mismatch = thirdHost.begin(birth, route, request(retryNext))
    expect((await mismatch.comparison).checkpoint.state).toBe('continued')
    await mismatch.confirm(next)
    expect(JSON.parse(slots.get(series))).toMatchObject({ phase: 'pending', coordinate: retryNext })
  },
)

it('keeps selected and confirmed meter details for both calls at the same logical coordinate', () => {
  const notices = []
  const reading = turnInputDetails((event) => notices.push(event), route)
  reading.deliver('selected', ['turn', 2, 2], { selected: 'original' })
  reading.deliver('selected', ['turn', 2, 2, 1], { selected: 'recovery' })
  reading.deliver('confirmed', ['turn', 2, 2, 1], { outcome: 'end' })
  reading.deliver('confirmed', ['turn', 2, 2], { outcome: 'failed' })
  expect(reading.take({ ...rootCoordinate, step: undefined })).toEqual({ outcome: 'failed' })
  expect(reading.take(recoveryCoordinate)).toEqual({ outcome: 'end' })
  expect(reading.take(recoveryCoordinate)).toBeUndefined()
  expect(notices[0]).not.toHaveProperty('contextRetry')
  expect(notices[1]).toMatchObject({ contextRetry: 1, meter: { selected: 'recovery' } })
})

const estimate = (size) => ({
  coverage: 'complete',
  bodyBytes: size,
  components: Object.fromEntries(modelInputParts.map((key) => [key, key === 'visibleText' ? size : 0])),
})
const comparison = (previous) => ({
  previous,
  version: 1,
  messages: 2,
  previousMessages: 1,
  commonMessages: 1,
  tools: 0,
  instructionsChanged: false,
  toolsChanged: false,
  route: 'same',
})
function meterFixture() {
  const meter = workspaceInputMeter(),
    metrics = []
  const tap = (c, size, previous) =>
    meter.tap(
      { comparison: previous && comparison(previous) },
      {
        birth,
        route,
        request: request(c),
        measurement: estimate(size),
        deliver: (phase, coord, measurement) =>
          metrics.push({ phase, coord, measurement: structuredClone(measurement) }),
      },
    )
  return { tap, metrics }
}

it.each([rootCoordinate, recoveryCoordinate])(
  'calibrates later metrics only with the exact successful recovery predecessor %j',
  (previous) => {
    const { tap, metrics } = meterFixture()
    tap(rootCoordinate, 60).confirm(failed)
    expect(metrics.at(-1).measurement).toMatchObject({ outcome: 'failed', reportedTotals: { input: null } })
    expect(metrics.at(-1).measurement.comparison).toBeUndefined()
    const retry = tap(recoveryCoordinate, 35, rootCoordinate)
    expect(metrics.at(-1)).toMatchObject({ phase: 'selected', coord: ['turn', 2, 2, 1] })
    expect(metrics.at(-1).measurement.projection).toBeUndefined()
    retry.confirm(recovered)
    expect(metrics.at(-1).measurement.comparison).toMatchObject({ estimated: 35, reported: 84 })
    tap(nextCoordinate, 40, previous)
    if (previous.contextRetry === 1) {
      expect(metrics.at(-1).measurement.projection).toMatchObject({
        previous: recoveryCoordinate,
        estimatedInputTokens: 89,
        available: 'before-dispatch',
      })
    } else expect(metrics.at(-1).measurement.projection).toBeUndefined()
  },
)

it('leaves a retry meter unconfirmed when handed the original receipt and never installs that receipt as a calibration anchor', () => {
  const { tap, metrics } = meterFixture()
  tap(recoveryCoordinate, 35).confirm(receipt(rootCoordinate))
  expect(metrics.at(-1)).toMatchObject({ phase: 'unconfirmed', coord: ['turn', 2, 2, 1] })
  expect(metrics.at(-1).measurement.reportedTotals).toBeUndefined()
  tap(nextCoordinate, 40, recoveryCoordinate)
  expect(metrics.at(-1).measurement.projection).toBeUndefined()
})
