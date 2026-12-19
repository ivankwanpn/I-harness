import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'

const selection = { profile: null, model: 'fixture-compact' }
const summaryText = '## Goal\nKeep the synthetic ledger verified.'
const turnAnswer = (index) => `Verified ledger entry ${index} ` + 'evidence '.repeat(3500)

async function seed(ws, id, count, answer = turnAnswer, from = 0) {
  await withResource(await ws.location(id).writer(from > 0), async (log) => {
    for (let i = from; i < from + count; i++) {
      const inputId = `history-${i}`,
        start = log.records().length + 1
      for (const fact of [
        { type: 'input/admitted', inputId, text: `Inspect invoice ${i}` },
        { type: 'turn/start', inputId },
        { type: 'turn/end', inputId, start, answer: answer(i) },
      ])
        await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact: fact } }] })
    }
  })
}

async function rig() {
  const root = await mkdtemp(join(tmpdir(), 'neo-manual-compact-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const project = join(root, 'ledger')
  await mkdir(project)
  const requests = []
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 4096, completion_tokens: 32 }),
    handleTool({ body }) {
      requests.push(body)
      return { text: summaryText }
    },
  })
  onTestFinished(() => peer.close())
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-compact')
  onTestFinished(() => vi.unstubAllEnvs())
  const open = () =>
    localWorkspace(project, { home: join(root, 'state'), runtime: process.env.IH_AUDIT_GATEWAY })
  return { open, requests, peer }
}

it('binds each approved history prefix and its cache key to the connection shown before the wait', async () => {
  const { open, requests } = await rig()
  const next = await startLocalModels({ handleTool: () => ({ text: 'Second route summary.' }) })
  onTestFinished(() => next.close())
  await withResource(await open(), async (ws) => {
    await withResource(ws.backgroundJobs(), async (jobs) => {
      const sessionId = 'approved-summary'
      await seed(ws, sessionId, 2)
      const { label: _label, ...through } = (await ws.modelWork.context(sessionId)).cuts[0]
      const args = { selection, through }
      const call = { name: 'start_history_summary', argumentsJson: JSON.stringify(args) }
      const tool = ws.modelWork.tools(sessionId, jobs, {}).find((t) => t.definition.name === call.name)
      const first = { sessionId, inputId: 'parent', start: 8, request: 9, callId: 'one', signal: ws.load.signal }
      const launch = async (ctx) => {
        const { content } = await tool.execute(args, ctx)
        return jobs.join(sessionId, JSON.parse(content).id)
      }
      const preview = await ws.modelWork.approval(call, first, {})
      expect(preview).toMatchObject({ kind: 'summary', through, turnCount: 2 })
      await seed(ws, sessionId, 1, turnAnswer, 2)
      vi.stubEnv('IH_NEO_BASE_URL', next.baseUrl)
      const job = await launch(first)
      expect(job).toMatchObject({
        status: 'completed',
        trigger: 'approved-tool',
        revision: preview.sourceDigest,
        binding: { fingerprint: preview.fingerprint },
        result: { summary: { text: summaryText } },
      })
      expect(requests).toHaveLength(1)
      const sent = JSON.stringify(requests[0].messages)
      expect(sent).toContain('Verified ledger entry 1')
      expect(sent).not.toContain('Verified ledger entry 2')
      expect(next.calls).toEqual([])
      await expect(launch(first)).rejects.toMatchObject({ code: 'MODEL_WORK_APPROVAL_REQUIRED' })

      const second = { ...first, callId: 'two' }
      const changed = await ws.modelWork.approval(call, second, {})
      expect(changed.fingerprint).not.toBe(preview.fingerprint)
      const fresh = await launch(second)
      expect(fresh).toMatchObject({ status: 'completed', binding: { fingerprint: changed.fingerprint } })
      expect(fresh.summaryKey).not.toBe(job.summaryKey)
      expect(next.calls).toEqual(['chat'])
      expect(requests).toHaveLength(1)
    })
  })
})

it('compacts the older turns with the selected model, keeps the recent suffix and applies the checkpoint', async () => {
  const { open, requests, peer } = await rig()
  await withResource(await open(), async (ws) => {
    await withResource(ws.backgroundJobs(), async (jobs) => {
      const id = 'ledger'
      await seed(ws, id, 6)
      const result = await ws.modelWork.compact(
        id,
        { operationId: 'compact-ledger', selection, instructions: 'keep the ledger totals' },
        jobs,
        ws.load.signal,
      )
      expect(result).toMatchObject({
        status: 'completed',
        applied: true,
        coveredTurns: 6,
        summaryTurns: 6,
        text: summaryText,
      })
      expect(result.summaryKey).toMatch(/^history-summary\/v1\/[a-f0-9]{64}$/)
      expect(requests).toHaveLength(1)
      const wire = JSON.stringify(requests[0].messages)
      expect(wire).toContain('Hand off the completed conversation')
      expect(wire).toContain('Additional focus: keep the ledger totals')
      expect(wire).toContain('<conversation>')
      expect(wire).toContain('Verified ledger entry 0')
      expect(wire).toContain('Verified ledger entry 4')
      expect(wire).not.toContain('Verified ledger entry 5')
      expect(peer.calls).toEqual(['chat'])

      const selected = (await ws.modelWork.context(id)).selected
      expect(selected.version).toBe(1)
      expect(selected.summary).toMatchObject({
        key: result.summaryKey,
        text: summaryText,
        source: { turnCount: 6, messageCount: 11 },
      })

      const again = await ws.modelWork.compact(
        id,
        { operationId: 'compact-ledger-2', selection },
        jobs,
        ws.load.signal,
      )
      expect(again).toEqual({ status: 'nothing', reason: 'already-compacted' })
      expect(requests).toHaveLength(1)
    })
  })
})

it('reports nothing to compact for a short session and rejects blank or oversized instructions', async () => {
  const { open, requests } = await rig()
  await withResource(await open(), async (ws) => {
    await withResource(ws.backgroundJobs(), async (jobs) => {
      await seed(ws, 'tiny', 2, (index) => `Short answer ${index}`)
      const result = await ws.modelWork.compact(
        'tiny',
        { operationId: 'compact-tiny', selection },
        jobs,
        ws.load.signal,
      )
      expect(result).toEqual({ status: 'nothing', reason: 'too-small' })
      expect(requests).toHaveLength(0)

      await expect(
        ws.modelWork.compact(
          'tiny',
          { operationId: 'compact-blank', selection, instructions: '   ' },
          jobs,
          ws.load.signal,
        ),
      ).rejects.toMatchObject({ code: 'INVALID_MODEL_WORK' })
      await expect(
        ws.modelWork.compact(
          'tiny',
          { operationId: 'compact-long', selection, instructions: 'x'.repeat(2001) },
          jobs,
          ws.load.signal,
        ),
      ).rejects.toMatchObject({ code: 'INVALID_MODEL_WORK' })
      await expect(
        ws.modelWork.compact(
          'tiny',
          { operationId: 'compact-aborted', selection },
          jobs,
          AbortSignal.abort(),
        ),
      ).rejects.toThrow()
    })
  })
})

it('returns busy while another operator summary job is still running', async () => {
  const { open, requests, peer } = await rig()
  await withResource(await open(), async (ws) => {
    await withResource(ws.backgroundJobs(), async (jobs) => {
      const id = 'busy'
      await seed(ws, id, 6)
      const { label: _label, ...through } = (await ws.modelWork.context(id)).cuts[0]
      const held = peer.holdNextEnd(15000)
      const job = await ws.modelWork.start(
        id,
        { kind: 'summary', operationId: 'operator-busy', selection, through, maxSummaryBytes: 4096 },
        jobs,
        ws.load.signal,
      )
      await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 10000 })
      try {
        const result = await ws.modelWork.compact(
          id,
          { operationId: 'compact-during-busy', selection },
          jobs,
          ws.load.signal,
        )
        expect(result).toEqual({ status: 'busy', jobId: job.id })
        expect(requests).toHaveLength(1)
      } finally {
        held.release()
      }
      expect((await jobs.join(id, job.id)).status).toBe('completed')
    })
  })
})

it('extends the previous checkpoint when more turns arrived instead of replaying the summarized prefix', async () => {
  const { open, requests } = await rig()
  await withResource(await open(), async (ws) => {
    await withResource(ws.backgroundJobs(), async (jobs) => {
      const id = 'ledger-repeat'
      await seed(ws, id, 6)
      const first = await ws.modelWork.compact(
        id,
        { operationId: 'compact-repeat-1', selection },
        jobs,
        ws.load.signal,
      )
      expect(first).toMatchObject({ status: 'completed', applied: true, coveredTurns: 6 })
      await seed(ws, id, 3, turnAnswer, 6)
      const second = await ws.modelWork.compact(
        id,
        { operationId: 'compact-repeat-2', selection, instructions: 'keep the latest entries' },
        jobs,
        ws.load.signal,
      )
      expect(second).toMatchObject({
        status: 'completed',
        applied: true,
        coveredTurns: 9,
        summaryTurns: 9,
      })
      expect(requests).toHaveLength(2)
      const wire = JSON.stringify(requests[1].messages)
      expect(wire).toContain('<previous-summary>')
      expect(wire).toContain('Keep the synthetic ledger verified.')
      expect(wire).toContain('Verified ledger entry 5')
      expect(wire).toContain('Verified ledger entry 7')
      expect(wire).toContain('Additional focus: keep the latest entries')
      expect(wire).not.toContain('Verified ledger entry 0')
      expect(wire).not.toContain('Verified ledger entry 8')
      const selected = (await ws.modelWork.context(id)).selected
      expect(selected.summary).toMatchObject({
        key: second.summaryKey,
        source: { turnCount: 9, messageCount: 17 },
      })
    })
  })
})
