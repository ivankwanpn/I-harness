import { expect, it } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { meteredModel } from '@ih-neo/model-usage'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { cacheContinuity, comparisonReceiptHash } from '../src/cache-continuity.mjs'
const native = process.env.IH_AUDIT_GATEWAY,
  signal = new AbortController().signal,
  birth = 'b'.repeat(64)
const route = { model: 'book', profile: null, fingerprint: '1'.repeat(64), protocol: 'fixture' }
async function fixture(fn) {
  const root = await fs.mkdtemp(path.join(process.env.IH_NEO_TEST_ROOT ?? os.tmpdir(), 'cache-policy-'))
  await withResource(
    await localWorkspace(root, { home: path.join(root, 'home'), runtime: native }),
    async (ws) => {
      const keys = new Set(),
        slots = new Map(),
        source = new Map(),
        hosts = []
      const vault = {
        async provision(g) {
          keys.add(g)
        },
        async seriesKey(g) {
          if (!keys.has(g)) throw Error('gone')
          return Uint8Array.from(Buffer.from(g, 'hex'))
        },
        async read(g, s) {
          if (!keys.has(g)) throw Error('gone')
          return slots.get(g + s)
        },
        async replace(g, s, b) {
          if (!keys.has(g)) throw Error('gone')
          slots.set(g + s, new Uint8Array(b))
        },
        async discard(g) {
          if (vault.failErase) throw Error('unavailable')
          keys.delete(g)
          for (const k of slots.keys()) if (k.startsWith(g)) slots.delete(k)
        },
        close() {},
      }
      const storage = await ws.load('session-commit-log')
      function host(verify = ({ proof, previous }) => source.get(previous.inputId) === proof) {
        const h = cacheContinuity({
          storage,
          root: path.join(root, 'policy'),
          scope: ws.sessionScope,
          assertWorkspace: ws.assertWorkspace ?? (async () => {}),
          verifyReceipt: verify,
          vault,
        })
        hosts.push(h)
        return h
      }
      function start(h, n, overrides = {}, scope = birth) {
        const req = {
          sessionId: 's',
          inputId: 'q' + n,
          start: n,
          step: n,
          purpose: 'turn',
          signal,
          messages: [{ role: 'user', content: 'sample ' + n }],
          ...overrides,
        }
        const t = h.begin(scope, route, req)
        return {
          t,
          async commit() {
            const r = {
              version: 1,
              sessionId: req.sessionId,
              inputId: req.inputId,
              start: req.start,
              step: req.step,
              purpose: req.purpose,
              outcome: 'end',
              attempts: [{ inputTokens: 70, cacheReadTokens: 0, inputTokenSemantics: 'includes-cache' }],
              inputComparison: await t.comparison,
            }
            source.set(r.inputId, comparisonReceiptHash(r))
            await t.confirm?.(r)
            return r.inputComparison
          },
        }
      }
      const config = async (h, action) => h.edit({ action, expected: (await h.status()).revision }, signal)
      try {
        await fn({ vault, keys, slots, source, host, start, config })
      } finally {
        for (const h of hosts) await h.close()
      }
    },
  )
}
it.skipIf(!native)(
  'preserves memory-only use; cold comparison requires the original receipt, rejects stale order and distinguishes unanswered reservations',
  async () =>
    fixture(async ({ host, start, source, slots, config }) => {
      const a = host()
      await a.prime()
      expect((await start(a, 1).commit()).checkpoint).toBeUndefined()
      await config(a, 'disable')
      expect((await start(a, 2).commit()).previous.inputId).toBe('q1')
      expect(slots.size).toBe(0)
      await config(a, 'enable')
      expect((await start(a, 3).commit()).checkpoint.state).toBe('first')
      const b = host()
      await b.prime()
      expect((await start(b, 4).commit()).checkpoint.state).toBe('restored')
      expect((await start(b, 4).commit()).checkpoint.state).toBe('out-of-order')
      source.delete('q4')
      const c = host()
      await c.prime()
      const notVerified = await start(c, 5).commit()
      expect(notVerified.checkpoint.state).toBe('unconfirmed')
      expect(notVerified.previous).toBeUndefined()
      const lost = start(c, 6)
      await lost.t.comparison
      lost.t.abandon()
      const d = host()
      await d.prime()
      expect((await start(d, 7).commit()).checkpoint.state).toBe('unconfirmed')
      expect((await start(d, 8).commit()).checkpoint.state).toBe('continued')
      expect(slots.size).toBe(1)
    }),
)
it.skipIf(!native)(
  'revokes in-flight writers in other hosts, rotates series and keeps erasure retryable without restoring consent',
  async () =>
    fixture(async ({ host, start, keys, slots, config, vault }) => {
      const a = host(),
        b = host()
      await config(a, 'enable')
      await b.prime()
      const late = start(b, 1)
      await late.t.comparison
      const saved = await b.status()
      await config(a, 'clear')
      await expect(b.edit({ action: 'enable', expected: saved.revision }, signal)).rejects.toMatchObject({
        code: 'CACHE_PREFERENCE_CHANGED',
      })
      await late.commit()
      expect(slots.size).toBe(0)
      expect((await start(a, 2).commit()).checkpoint.state).toBe('first')
      vault.failErase = true
      expect(await config(b, 'disable')).toMatchObject({ enabled: false, cleanupPending: true })
      await a.prime()
      expect((await start(a, 3).commit()).checkpoint).toBeUndefined()
      vault.failErase = false
      expect((await config(b, 'clear')).cleanupPending).toBeUndefined()
      expect(keys.size).toBe(0)
      expect(slots.size).toBe(0)
    }),
)
it.skipIf(!native)(
  'keeps the newer dispatch on late confirmation and isolates births and auxiliary purposes',
  async () =>
    fixture(async ({ host, start, slots, config }) => {
      const a = host()
      await config(a, 'enable')
      const early = start(a, 4)
      await early.t.comparison
      const later = start(a, 5)
      expect((await later.commit()).checkpoint.state).toBe('unconfirmed')
      await early.commit()
      expect((await start(a, 6).commit()).previous.inputId).toBe('q5')
      for (const purpose of ['review', 'summary', 'aside']) {
        expect((await start(a, 1, { purpose }).commit()).checkpoint.state).toBe('first')
        const b = host()
        await b.prime()
        expect(
          (await start(b, 1, { purpose, inputId: 'another-' + purpose }).commit()).checkpoint.state,
        ).toBe('restored')
      }
      expect((await start(a, 7, {}, 'c'.repeat(64)).commit()).checkpoint.state).toBe('first')
      expect(slots.size).toBe(5)
    }),
)
it.skipIf(!native)(
  'reports unavailable diagnostics separately when the private slot is corrupt or unreadable',
  async () =>
    fixture(async ({ host, start, slots, config }) => {
      const a = host()
      await config(a, 'enable')
      await start(a, 1).commit()
      const key = [...slots.keys()][0]
      slots.set(key, Buffer.from('corrupt'))
      const b = host()
      await b.prime()
      expect((await start(b, 2).commit()).checkpoint.state).toBe('unavailable')
      expect(Buffer.from(slots.get(key)).toString()).toBe('corrupt')
      await config(b, 'clear')
      expect((await start(b, 3).commit()).checkpoint.state).toBe('first')
    }),
)

it.skipIf(!native)(
  'lets a fast model finish while protection is delayed and confirms only the actual receipt as the next cold baseline',
  async () =>
    fixture(async ({ host, start, source, config, vault }) => {
      const a = host()
      await config(a, 'enable')
      const unlock = Promise.withResolvers(),
        entered = Promise.withResolvers(),
        original = vault.seriesKey.bind(vault)
      vault.seriesKey = async (...args) => {
        entered.resolve()
        await unlock.promise
        return original(...args)
      }
      let calls = 0,
        recorded
      const model = meteredModel(
        {
          async generate(r) {
            calls++
            r.onUsage({
              attempt: 1,
              usage: { inputTokens: 50, cacheReadTokens: 0, inputTokenSemantics: 'includes-cache' },
            })
            return { type: 'end' }
          },
        },
        {
          observationWaitMs: 1,
          beginSelectedInput: (r) => a.begin(birth, route, r),
          record: (r) => {
            recorded = r
            source.set(r.inputId, comparisonReceiptHash(r))
          },
          recordError: (e) => {
            throw e
          },
        },
      )
      const run = model.generate(
        {
          sessionId: 's',
          inputId: 'q1',
          start: 1,
          step: 1,
          purpose: 'turn',
          signal,
          messages: [{ role: 'user', content: 'quick reply' }],
        },
        () => {},
      )
      try {
        await entered.promise
        expect(await run).toEqual({ type: 'end' })
        expect(calls).toBe(1)
        expect(recorded.inputComparison.checkpoint.state).toBe('unavailable')
        expect(recorded.attempts[0].cacheReadTokens).toBe(0)
      } finally {
        unlock.resolve()
      }
      await a.close()
      const b = host()
      await b.prime()
      const next = await start(b, 2).commit()
      expect(next.previous.inputId).toBe('q1')
      expect(next.checkpoint.state).toBe('restored')
    }),
)
