import { it, expect, vi, afterEach } from 'vitest'
import { mkdir, mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '@ih-neo/test-support'

const runtime = process.env.IH_AUDIT_GATEWAY
afterEach(() => vi.unstubAllEnvs())
async function seed(work, home, count, prefix) {
  await withResource(await localWorkspace(work, { home, runtime }), async (ws) => {
    const loc = ws.location('billing'),
      old = await loc.read(true)
    const existed = !!old
    if (old) await old.close()
    await withResource(await loc.writer(existed), async (log) => {
      for (let i = 0; i < count; i++) {
        const id = prefix + '-' + i,
          start = log.records().length + 1
        for (const f of [
          {
            type: 'input/admitted',
            inputId: id,
            text: prefix + ' ' + i + ' 記下這筆決定 ' + ('原始證據' + i + ' ').repeat(55),
          },
          { type: 'turn/start', inputId: id },
          { type: 'turn/end', inputId: id, start, answer: 'Changed the invoice calculation for ' + id + '.' },
        ]) {
          await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact: f } }] })
        }
      }
    })
  })
}
async function rig() {
  const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'auto-summary-')),
    work = path.join(root, 'books'),
    home = path.join(root, 'state')
  await mkdir(work)
  const events = [],
    calls = [],
    started = Promise.withResolvers(),
    allow = Promise.withResolvers()
  let held = true
  const peer = await startLocalModels({
    usage: () => ({
      prompt_tokens: 2048,
      prompt_tokens_details: { cached_tokens: 1536 },
      completion_tokens: 25,
    }),
    async handleTool({ body }) {
      const txt = JSON.stringify(body.messages),
        summary = txt.includes('Maintain an accurate historical handoff')
      calls.push({ summary, body })
      if (summary) {
        started.resolve()
        if (held) {
          held = false
          await allow.promise
        }
        return { text: 'Latest verified handoff kept in its original working language.' }
      }
      return { text: 'An ordinary foreground question was answered.' }
    },
  })
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-automatic-only')
  await seed(work, home, 12, 'ORIGINAL')
  const open = () =>
    createDesktopHost({ runtime, workspace: work, home, historyBytes: 4096 }, (e) => events.push(e))
  let host = await open()
  const req = (k, p = {}) => host.request(k, { sessionId: 'billing', ...p })
  await req('open')
  const send = async (id) => {
    await req('submit', { inputId: id, text: 'Question ' + id })
    await vi.waitFor(
      () =>
        expect(events.some((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === id)).toBe(
          true,
        ),
      { timeout: 12000 },
    )
  }
  const status = () => req('context/automatic')
  return {
    work,
    home,
    events,
    calls,
    req,
    send,
    status,
    started,
    allow,
    enable: async () =>
      req('context/configure-automatic', {
        version: (await status()).policyVersion,
        selection: { profile: null, model: 'fixture' },
      }),
    switchOff: async () =>
      req('context/configure-automatic', { version: (await status()).policyVersion, selection: null }),
    async reopen() {
      await host.close()
      host = await open()
      await req('open')
    },
    async close() {
      allow.resolve()
      await host.close()
      await peer.close()
    },
  }
}
it.skipIf(!runtime)(
  'charges no automatic work by default and uses a confirmed increment without delaying a normal foreground turn',
  async () => {
    const f = await rig()
    try {
      await f.send('off')
      expect(f.calls.filter((c) => c.summary)).toHaveLength(0)
      expect(await f.status()).toMatchObject({ enabled: false, policyVersion: 0 })
      await f.enable()
      await f.send('begin')
      await vi.waitFor(() => expect(f.calls.filter((c) => c.summary)).toHaveLength(1), { timeout: 12000 })
      expect(await f.status()).toMatchObject({
        enabled: true,
        pending: { dispatchClaimed: true, pressure: { localHistory: true } },
      })
      await f.send('front-while-summary')
      expect((await f.req('model-work/context')).selected.summary).toBeNull()
      f.allow.resolve()
      await vi.waitFor(async () => expect((await f.status()).lastSettled?.status).toBe('applied'), {
        timeout: 12000,
      })
      const first = (await f.status()).lastSettled,
        selection = (await f.req('model-work/context')).selected
      expect(selection.summary.text).toContain('Latest verified')
      expect(first.receipt.summaryKey).toBe(selection.summary.key)
      expect(f.events.filter(e => e.type === 'context/selection')).toHaveLength(1)
      expect(await f.req('open')).toMatchObject({ contextPending: true, lastReported: null })
      await f.send('after')
      expect(JSON.stringify(f.calls.filter((c) => !c.summary).at(-1).body.messages)).toContain(
        selection.summary.text,
      )
      expect(f.calls.filter((c) => c.summary)).toHaveLength(1)
      await f.reopen()
      expect((await f.req('model-work/context')).selected.summary.key).toBe(selection.summary.key)
      const reopened = await f.req('open')
      expect(reopened.lastReading.historyBudget).toMatchObject({ source: 'summary', summaryKey: selection.summary.key })
      expect(reopened.contextPending).toBe(reopened.lastReading.quality !== 'reported')
      await seed(f.work, f.home, 10, 'NEW-SUFFIX')
      await f.send('advance')
      await vi.waitFor(
        async () =>
          expect((await f.status()).lastSettled?.receipt?.selectionVersion).toBeGreaterThan(
            first.receipt.selectionVersion,
          ),
        { timeout: 15000 },
      )
      const second = (await f.status()).lastSettled,
        wire = f.calls.filter((c) => c.summary).at(-1).body.messages
      expect(f.calls.filter((c) => c.summary)).toHaveLength(2)
      expect(JSON.stringify(wire)).toContain(selection.summary.text)
      expect(JSON.stringify(wire)).not.toContain('ORIGINAL 0 記下這筆決定')
      const before = f.calls.length
      await f.req('context/reconcile')
      await f.req('context/reconcile')
      await f.req('context/restore-automatic', { operationId: second.intent.operationId })
      expect((await f.req('model-work/context')).selected.summary.key).toBe(selection.summary.key)
      expect(f.calls.length).toBe(before)
    } finally {
      await f.close()
    }
  },
  65000,
)
it.skipIf(!runtime).each(['disable', 'manual'])(
  'respects a later %s decision while generation is in flight',
  async (mode) => {
    const f = await rig()
    try {
      await f.enable()
      await f.send('begin')
      await vi.waitFor(() => expect(f.calls.filter((c) => c.summary)).toHaveLength(1), { timeout: 10000 })
      if (mode === 'disable') await f.switchOff()
      else await f.req('model-work/select', { version: 0, key: null })
      f.allow.resolve()
      await vi.waitFor(
        async () =>
          expect((await f.status()).lastSettled?.status).toBe(mode === 'disable' ? 'disabled' : 'superseded'),
        { timeout: 14000 },
      )
      expect((await f.req('model-work/context')).selected.summary).toBeNull()
      if (mode === 'manual') {
        const status = await f.status()
        expect(status.selectionConflict).toMatchObject({
          jobId: status.jobEvidence.id,
          expectedVersion: 0,
          successorVersion: 1,
          observedVersion: 1,
          wasSelectedAtSuccessor: false,
        })
        expect(status.jobEvidence.reported.input).toBe(2048)
      }
      await f.reopen()
      if (mode === 'manual') expect((await f.status()).selectionConflict?.wasSelectedAtSuccessor).toBe(false)
      await f.req('context/reconcile')
      expect(f.calls.filter((c) => c.summary)).toHaveLength(1)
    } finally {
      await f.close()
    }
  },
  40000,
)
