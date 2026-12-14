import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { it, expect, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '../../audit/local-model-server.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)(
  'shares one summary generation across concurrent requests while the foreground continues normally',
  async () => {
    const f = await setup(),
      a = new AbortController(),
      jobs = f.ws.backgroundJobs()
    const gate = f.peer.holdNextEnd(15000)
    try {
      await f.create('ledger')
      const { cuts } = await f.ws.modelWork.context('ledger')
      const { sourceSessionId, inputId, end } = cuts[0]
      const request = {
        kind: 'summary',
        selection: { profile: null, model: 'economy' },
        through: { sourceSessionId, inputId, end },
      }
      const first = await f.ws.modelWork.start('ledger', { ...request, operationId: 'first' }, jobs, a.signal)
      await f.arrived.promise
      const second = await f.ws.modelWork.start(
        'ledger',
        { ...request, operationId: 'second' },
        jobs,
        a.signal,
      )
      expect(await jobs.join('ledger', second.id)).toMatchObject({
        status: 'incomplete',
        result: { status: 'reserved', originalJob: first.id },
      })
      const loc = f.ws.location('ledger')
      await withResource(await loc.writer(true), async (log) => {
        await withResource(
          await loc.execute(log, {
            async generate(_req, emit) {
              emit('Foreground finished')
              return { type: 'end' }
            },
          }),
          async (ex) => {
            await ex.session.submit('normal', 'Report progress')
            expect((await ex.session.settled('normal')).answer).toBe('Foreground finished')
          },
        )
      })
      expect(gate.expired()).toBe(false)
      expect((await jobs.get('ledger', first.id)).status).toBe('running')
      gate.release()
      expect((await jobs.join('ledger', first.id)).status).toBe('completed')
      expect(f.packets).toHaveLength(1)
    } finally {
      gate.release()
      await jobs.close()
      await f.ws.close()
      await f.peer.close()
      vi.unstubAllEnvs()
    }
  },
  20000,
)
async function setup() {
  const folder = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-model-work-'))
  const workspace = path.join(folder, 'project'),
    home = path.join(folder, 'state')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'accounts.txt'), 'April closes on day 30.\n')
  await writeFile(path.join(workspace, 'unselected.txt'), 'PRIVATE_UNSELECTED_REFERENCE')
  const packets = [],
    arrived = Promise.withResolvers()
  const peer = await startLocalModels({
    usage: () => ({
      prompt_tokens: 300,
      prompt_tokens_details: { cached_tokens: 200 },
      completion_tokens: 20,
    }),
    handleTool({ body }) {
      packets.push(body)
      arrived.resolve(body)
      return {
        text:
          JSON.stringify(body).includes('canonical') ||
          body.messages.some((m) => String(m.content).includes('completed conversation'))
            ? 'April was reconciled.'
            : 'The selected ledger closes on day 30.',
      }
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', 'parent')
  vi.stubEnv('IH_NEO_API_KEY', 'fixture')
  const ws = await localWorkspace(workspace, { home, runtime })
  const create = async (id) => {
    const loc = ws.location(id)
    await withResource(await loc.writer(false), async (log) => {
      await withResource(
        await loc.execute(log, {
          async generate(_req, emit) {
            emit('Original checks. ' + 'A settled line. '.repeat(140))
            return { type: 'end' }
          },
        }),
        async (ex) => {
          for (const i of ['one', 'two']) {
            await ex.session.submit(i, 'Reconcile ' + i)
            await ex.session.settled(i)
          }
        },
      )
    })
  }
  return {
    ws,
    home,
    workspace,
    peer,
    packets,
    arrived,
    create,
    open: () => localWorkspace(workspace, { home, runtime }),
  }
}
it.skipIf(!runtime).each(['after completion', 'while running'])(
  'counts another host’s manual review once in the same execution when first seen %s',
  async (firstSeen) => {
    const f = await setup(),
      loc = f.ws.location('ledger'),
      other = await f.open(),
      jobs = other.backgroundJobs(),
      notices = [],
      snapshots = []
    const gate = firstSeen === 'while running' ? f.peer.holdNextEnd(15000) : undefined
    const foreground = {
      binding: { version: 1, profile: null, model: 'parent', fingerprint: null },
      protocol: 'openai-responses',
      async generate(req, emit) {
        req.onUsage({
          attempt: 1,
          usage: {
            inputTokens: 10,
            cacheReadTokens: 4,
            outputTokens: 2,
            inputTokenSemantics: 'includes-cache',
          },
        })
        emit('Done')
        return { type: 'end' }
      },
    }
    try {
      await withResource(await loc.writer(false), async (log) => {
        const active = await loc.execute(log, foreground, { onModelUsage: (notice) => notices.push(notice) })
        await withResource(active, async (ex) => {
          async function turn(inputId, reviewed = false) {
            await ex.submit(inputId, 'Continue')
            expect((await ex.session.settled(inputId)).answer).toBe('Done')
            const n = snapshots.length + 1
            expect(notices).toHaveLength(n)
            expect(notices.at(-1)).toMatchObject({ type: 'model/usage', inputId })
            const stored = await loc.usage(log)
            const models = [
              {
                model: 'parent',
                steps: n,
                attempts: n,
                knownInputTokens: 10 * n,
                cacheReadTokens: 4 * n,
                outputTokens: 2 * n,
              },
            ]
            if (reviewed)
              models.push({
                model: 'reviewer',
                steps: 1,
                attempts: 1,
                knownInputTokens: 300,
                cacheReadTokens: 200,
                outputTokens: 20,
              })
            expect(stored).toMatchObject({
              steps: n + (reviewed ? 1 : 0),
              totalTokens: 12 * n + (reviewed ? 320 : 0),
              models,
            })
            snapshots.push(stored)
          }
          await turn('before')
          const job = await other.modelWork.start(
            'ledger',
            {
              kind: 'review',
              operationId: 'cross-host',
              selection: { profile: null, model: 'reviewer' },
              brief: 'Inspect the month end.',
              files: ['accounts.txt'],
            },
            jobs,
            new AbortController().signal,
          )
          const finished = jobs.join('ledger', job.id)
          if (gate) {
            await Promise.race([f.arrived.promise, finished])
            expect((await f.ws.usageStatistics()).modelWork).toEqual({ receipts: 0, unconfirmed: 1 })
            await turn('pending')
            expect(gate.expired()).toBe(false)
            gate.release()
          }
          expect(await finished).toMatchObject({
            status: 'completed',
            trigger: 'operator',
            usageReceipt: { purpose: 'review', model: 'reviewer' },
          })
          await turn('after', true)
          await turn('again', true)
        })
      })
      await jobs.close()
      await other.close()
      await f.ws.close()
      await withResource(await f.open(), async (cold) => {
        const reopened = cold.location('ledger')
        await withResource(await reopened.read(), async (log) => {
          expect(await reopened.usage(log)).toEqual(snapshots.at(-1))
        })
      })
      expect(f.packets).toHaveLength(1)
      expect(notices.map((notice) => notice.summary)).toEqual(snapshots)
    } finally {
      gate?.release()
      await jobs.close()
      await other.close()
      await f.ws.close()
      await f.peer.close()
      vi.unstubAllEnvs()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'cancels only the selected paid job, accepts its terminal receipt offline and leaves missing token counts unknown',
  async () => {
    const f = await setup(),
      jobs = f.ws.backgroundJobs(),
      signal = new AbortController().signal
    const gate = f.peer.holdNextEnd(12000)
    try {
      await f.create('ledger')
      const request = {
        kind: 'review',
        operationId: 'one-range',
        selection: { profile: null, model: 'economy' },
        brief: 'Check four letters.',
        files: [{ path: 'accounts.txt', offset: 6, maxBytes: 6 }],
      }
      await expect(
        f.ws.modelWork.start('ledger', { ...request, includeEverything: true }, jobs, signal),
      ).rejects.toMatchObject({ code: 'INVALID_MODEL_WORK' })
      const accepted = await f.ws.modelWork.start('ledger', request, jobs, signal)
      const packet = await f.arrived.promise
      const data = JSON.parse(packet.messages.at(-1).content)
      expect(data.files[0]).toMatchObject({ content: 'closes', offset: 6, bytes: 6 })
      await jobs.cancel('ledger', accepted.id)
      const stopped = await jobs.join('ledger', accepted.id)
      expect(stopped).toMatchObject({
        status: 'stopped',
        stopRequested: true,
        modelDispatch: true,
        usageReceipt: { outcome: 'stopped' },
      })
      expect(stopped.usageReceipt.attempts.every((a) => a.inputTokens === undefined)).toBe(true)
      expect(gate.expired()).toBe(false)
      gate.release()
      await jobs.close()
      await f.ws.close()
      await withResource(await f.open(), async (ws) => {
        const reader = ws.backgroundJobs()
        try {
          expect(await ws.modelWork.lookup('ledger', request.operationId, reader)).toMatchObject({
            id: accepted.id,
            status: 'stopped',
            owned: false,
          })
          const report = await ws.usageStatistics()
          expect(report.usage.models.find((m) => m.model === 'economy')).toMatchObject({
            knownInputTokens: null,
            cacheReadTokens: null,
          })
        } finally {
          await reader.close()
        }
      })
      expect(f.packets).toHaveLength(1)
    } finally {
      gate.release()
      await jobs.close()
      await f.ws.close()
      await f.peer.close()
      vi.unstubAllEnvs()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'runs a child on its exact model and files, joins duplicate operator submissions and restores its original usage offline',
  async () => {
    const f = await setup(),
      signals = new AbortController(),
      jobs = f.ws.backgroundJobs()
    const request = {
      kind: 'review',
      operationId: 'april-1',
      selection: { profile: null, model: 'reviewer' },
      brief: 'Inspect the month end.',
      files: ['accounts.txt'],
    }
    try {
      await f.create('ledger')
      const [a, b] = await Promise.all([
        f.ws.modelWork.start('ledger', request, jobs, signals.signal),
        f.ws.modelWork.start('ledger', request, jobs, signals.signal),
      ])
      expect(a.id).toBe(b.id)
      const finished = await jobs.join('ledger', a.id)
      expect(finished).toMatchObject({
        status: 'completed',
        binding: { model: 'reviewer' },
        result: { text: 'The selected ledger closes on day 30.' },
        usageReceipt: {
          model: 'reviewer',
          purpose: 'review',
          attempts: [{ inputTokens: 300, cacheReadTokens: 200 }],
        },
      })
      expect(f.packets).toHaveLength(1)
      expect(JSON.stringify(f.packets[0])).toContain('April closes on day')
      expect(JSON.stringify(f.packets[0])).not.toContain('PRIVATE_UNSELECTED_REFERENCE')
      expect(f.packets[0].tools ?? []).toHaveLength(0)
      await jobs.close()
      await f.ws.close()
      await writeFile(path.join(f.workspace, 'accounts.txt'), 'Changed after completion.')
      vi.stubEnv('IH_NEO_BASE_URL', '')
      vi.stubEnv('IH_NEO_MODEL', '')
      await withResource(await f.open(), async (cold) => {
        const j = cold.backgroundJobs()
        try {
          expect(await cold.modelWork.start('ledger', request, j, signals.signal)).toMatchObject({
            id: a.id,
            status: 'completed',
            owned: false,
          })
          await expect(
            cold.modelWork.start(
              'ledger',
              { ...request, selection: { profile: null, model: 'another' } },
              j,
              signals.signal,
            ),
          ).rejects.toMatchObject({ code: 'JOB_IDENTITY_MISMATCH' })
          const report = await cold.usageStatistics()
          expect(report.usage.models.find((m) => m.model === 'reviewer')).toMatchObject({
            knownInputTokens: 300,
            outputTokens: 20,
            cacheReadTokens: 200,
          })
          expect(report.modelWork).toEqual({ receipts: 1, unconfirmed: 0 })
        } finally {
          await j.close()
        }
      })
      expect(f.packets).toHaveLength(1)
    } finally {
      await jobs.close()
      await f.ws.close()
      await f.peer.close()
      vi.unstubAllEnvs()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'reuses a verified summary at the same cut, applies it to a later turn and retains the recent verbatim suffix',
  async () => {
    const f = await setup(),
      a = new AbortController(),
      jobs = f.ws.backgroundJobs()
    try {
      await f.create('ledger')
      const context = await f.ws.modelWork.context('ledger', undefined, a.signal)
      const { sourceSessionId, inputId, end } = context.cuts.find((t) => t.inputId === 'one')
      const req = {
        kind: 'summary',
        operationId: 'summarize-1',
        through: { sourceSessionId, inputId, end },
        selection: { profile: null, model: 'summarizer' },
      }
      const first = await f.ws.modelWork.start('ledger', req, jobs, a.signal)
      const r = await jobs.join('ledger', first.id)
      expect(r).toMatchObject({
        status: 'completed',
        result: { status: 'published', summary: { source: { turnCount: 1 } } },
        usageReceipt: { purpose: 'summary' },
      })
      const other = await f.ws.modelWork.start(
        'ledger',
        { ...req, operationId: 'summarize-2' },
        jobs,
        a.signal,
      )
      const cached = await jobs.join('ledger', other.id)
      expect(cached).toMatchObject({
        status: 'completed',
        result: { status: 'cached', originalJob: first.id },
      })
      expect(cached.usageReceipt).toBeUndefined()
      expect(f.packets).toHaveLength(1)
      expect(JSON.stringify(f.packets[0])).toContain('Reconcile one')
      expect(JSON.stringify(f.packets[0])).not.toContain('Reconcile two')
      await f.ws.modelWork.select('ledger', context.selected.version, r.result.summary.key)
      const loc = f.ws.location('ledger')
      let actual
      await withResource(await loc.writer(true), async (log) => {
        const before = log.records().map((r) => r.digest)
        await withResource(
          await loc.execute(log, {
            async generate(req, emit) {
              actual = req
              emit('continued')
              return { type: 'end' }
            },
          }),
          async (ex) => {
            await ex.session.submit('again', 'Continue working')
            await ex.session.settled('again')
          },
        )
        expect(
          log
            .records()
            .slice(0, before.length)
            .map((r) => r.digest),
        ).toEqual(before)
      })
      expect(actual.historyWindow.summary.key).toBe(r.result.summary.key)
      expect(actual.messages.some((m) => m.content === 'Reconcile two')).toBe(true)
      expect(actual.messages.some((m) => m.content === 'Reconcile one')).toBe(false)
      expect(actual.tools.map((t) => t.name)).toContain('read_history')
      expect((await f.ws.usageStatistics()).modelWork).toEqual({ receipts: 1, unconfirmed: 0 })
    } finally {
      await jobs.close()
      await f.ws.close()
      await f.peer.close()
      vi.unstubAllEnvs()
    }
  },
  20000,
)
