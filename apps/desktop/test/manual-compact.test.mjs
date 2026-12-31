import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '@ih-neo/test-support'

const runtime = process.env.IH_AUDIT_GATEWAY
const sessionId = 'billing'
const selection = { profile: null, model: 'fixture' }
const summaryText = '## Goal\nKeep the invoice reconcilable.'

afterEach(() => vi.unstubAllEnvs())

async function seed(work, home, count, answer) {
  await withResource(await localWorkspace(work, { home, runtime }), async (ws) => {
    await withResource(await ws.location(sessionId).writer(false), async (log) => {
      for (let i = 0; i < count; i++) {
        const inputId = `ledger-${i}`,
          start = log.records().length + 1
        for (const fact of [
          { type: 'input/admitted', inputId, text: `Review ledger ${i}` },
          { type: 'turn/start', inputId },
          {
            type: 'turn/end',
            inputId,
            start,
            answer: answer ? answer(i) : `Invoice ${i} ` + 'amounts '.repeat(3500),
          },
        ])
          await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact: fact } }] })
      }
    })
  })
}

async function rig({ count = 6, answer } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-desktop-compact-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const work = path.join(root, 'books'),
    home = path.join(root, 'state')
  await mkdir(work)
  const requests = [],
    events = []
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 2048, completion_tokens: 25 }),
    handleTool({ body }) {
      requests.push(body)
      return { text: summaryText }
    },
  })
  onTestFinished(() => peer.close())
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-desktop-compact')
  await seed(work, home, count, answer)
  const host = await createDesktopHost({ runtime, workspace: work, home }, (event) => events.push(event))
  await host.request('open', { sessionId })
  const req = (kind, params = {}) => host.request(kind, { sessionId, ...params })
  return {
    req,
    requests,
    events,
    peer,
    async close() {
      await host.close()
    },
  }
}

it.skipIf(!runtime)(
  'compacts older history through the desktop RPC with the selected model and applies the checkpoint',
  async () => {
    const f = await rig()
    try {
      const result = await f.req('model-work/compact', {
        request: { operationId: 'desktop-compact-1', selection, instructions: 'keep the totals' },
      })
      expect(result).toMatchObject({
        status: 'completed',
        applied: true,
        coveredTurns: 6,
        summaryTurns: 6,
        text: summaryText,
      })
      expect(result.summaryKey).toMatch(/^history-summary\/v1\/[a-f0-9]{64}$/)
      expect(f.requests).toHaveLength(1)
      const wire = JSON.stringify(f.requests[0].messages)
      expect(wire).toContain('Additional focus: keep the totals')
      expect(wire).toContain('Invoice 0')
      expect(wire).not.toContain('Invoice 5')
      const selected = (await f.req('model-work/context')).selected
      expect(selected.summary).toMatchObject({ key: result.summaryKey, text: summaryText })
      const changes = f.events.filter(e => e.type === 'context/selection')
      expect(changes).toHaveLength(1)
      expect(changes[0].selection).toEqual({ key: result.summaryKey, version: result.selectionVersion })
      expect(JSON.stringify(changes)).not.toContain(summaryText)
      expect(await f.req('open')).toMatchObject({ contextPending: true, lastReported: null,
        contextChoice: changes[0].selection })
      expect(f.requests).toHaveLength(1)
      const again = await f.req('model-work/compact', {
        request: { operationId: 'desktop-compact-2', selection },
      })
      expect(again).toEqual({ status: 'nothing', reason: 'already-compacted' })
      expect(f.requests).toHaveLength(1)
    } finally {
      await f.close()
    }
  },
  30000,
)

it.skipIf(!runtime)(
  'aborts an in-flight turn before compacting when the RPC is called directly',
  async () => {
    const f = await rig()
    const held = f.peer.holdNextEnd(15000)
    try {
      await f.req('submit', { inputId: 'live-question', text: 'Keep working on the invoice.' })
      await vi.waitFor(() => expect(f.requests).toHaveLength(1), { timeout: 10000 })
      const result = await f.req('model-work/compact', {
        request: { operationId: 'desktop-compact-live', selection },
      })
      expect(result).toMatchObject({ status: 'completed', applied: true, coveredTurns: 6 })
      expect(
        f.events.some(
          (event) =>
            event.record?.fact.type === 'turn/stopped' && event.record.fact.inputId === 'live-question',
        ),
      ).toBe(true)
      expect(f.requests).toHaveLength(2)
    } finally {
      held.release()
      await f.close()
    }
  },
  30000,
)

it.skipIf(!runtime)(
  'reports that older content is too small for a manual compact without calling the model',
  async () => {
    const f = await rig({ count: 2, answer: (index) => `Short answer ${index}` })
    try {
      const result = await f.req('model-work/compact', {
        request: { operationId: 'desktop-compact-short', selection },
      })
      expect(result).toEqual({ status: 'nothing', reason: 'too-small' })
      expect(f.requests).toHaveLength(0)
    } finally {
      await f.close()
    }
  },
  30000,
)
