import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

const sessionId = 'inventory'
const stock = 'Blue crates remaining = 17'
const mismatch = { code: 'MODEL_WORK_OWNER_MISMATCH' }
const review = {
  kind: 'review',
  operationId: 'count-crates',
  selection: { profile: null, model: 'fixture-reviewer' },
  brief: 'Read back the selected stock count.',
  files: ['stock.txt'],
  maxModelAttempts: 2,
}
const start = (ws, jobs) => ws.modelWork.start(sessionId, review, jobs, ws.load.signal)

async function fixture() {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-model-owner-'))
  onTestFinished(() => root.remove())
  const options = { home: join(root.path, 'state'), runtime: process.env.IH_AUDIT_GATEWAY }
  const project = join(root.path, 'warehouse')
  await mkdir(project)
  await writeFile(join(project, review.files[0]), stock)
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 11, completion_tokens: 2 }),
    handleTool({ body, result }) {
      if (result) return { text: JSON.parse(result.content).content }
      const { files } = JSON.parse(body.messages.find((m) => m.role === 'user').content)
      return { tool: 'review_read', id: 'read-stock', args: { id: files[0].id } }
    },
  })
  onTestFinished(() => peer.close())
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  onTestFinished(() => vi.unstubAllEnvs())

  async function open(run, directory = project) {
    return withResource(await localWorkspace(directory, options), (ws) =>
      withResource(ws.backgroundJobs(), (jobs) => run(ws, jobs)),
    )
  }
  return { open, calls: peer.calls, other: join(root.path, 'other') }
}

async function createSession(ws) {
  const writer = await ws.location(sessionId).writer(false)
  await writer.close()
  return (await ws.modelWork.context(sessionId)).birth
}

async function expectEmpty(ws, jobs) {
  expect(await jobs.list(sessionId)).toEqual([])
  expect(await ws.usageRequests(sessionId)).toMatchObject({ totalRequests: 0, unconfirmedJobs: 0, rows: [] })
}

async function expectReplay(ws, jobs, original) {
  expect(await ws.modelWork.lookup(sessionId, review.operationId, jobs)).toMatchObject({
    id: original.id,
    status: 'completed',
    receipt: original.receipt,
    result: { text: stock },
  })
  const summary = { id: original.id, status: 'completed', modelSteps: 2, modelAttempts: 2 }
  expect(await start(ws, jobs)).toMatchObject(summary)
  expect(await jobs.list(sessionId)).toMatchObject([summary])
  const page = await ws.usageRequests(sessionId)
  expect(page).toMatchObject({ totalRequests: 2, unconfirmedJobs: 0 })
  const step = { inputId: original.id, purpose: 'review', attempts: [{ attempt: 1, input: 11, output: 2 }] }
  expect(page.rows.toSorted((a, b) => a.step - b.step)).toMatchObject([
    { ...step, step: 1, outcome: 'tools' },
    { ...step, step: 2, outcome: 'end' },
  ])
}

it('rejects foreign jobs before dispatch and counts one two-step review across replays', async () => {
  const { open, calls, other } = await fixture()
  await mkdir(other)
  const completed = await open(async (a, jobsA) => {
    const birthA = await createSession(a)
    await open(async (b, jobsB) => {
      expect(await createSession(b)).not.toBe(birthA)
      // Drain an incorrectly accepted job so a late dispatch cannot escape the request count.
      const [attempt] = await Promise.allSettled([start(a, jobsB)])
      if (attempt.status === 'fulfilled') await jobsB.join(sessionId, attempt.value.id)
      expect.soft(attempt).toMatchObject({ status: 'rejected', reason: mismatch })
      expect.soft(calls).toHaveLength(0)
      await expectEmpty(a, jobsA)
      await expectEmpty(b, jobsB)
      // B's normal list filters out a receipt that was written there with A's birth.
      expect.soft(await jobsB.list(sessionId, birthA)).toHaveLength(0)
    }, other)

    const accepted = await start(a, jobsA)
    const job = await jobsA.join(sessionId, accepted.id)
    expect(job).toMatchObject({
      status: 'completed',
      result: { text: stock },
      receipt: { sha256: expect.any(String) },
    })
    await expectReplay(a, jobsA, job)
    return job
  })
  await open((ws, jobs) => expectReplay(ws, jobs, completed))
  expect(calls).toEqual(['chat', 'chat'])
})

it('checks ownership before replay even when two hosts see the same stored job', async () => {
  const { open, calls } = await fixture()
  await open(async (owner, jobs) => {
    const accepted = await start(owner, jobs)
    const job = await jobs.join(sessionId, accepted.id)
    expect(job.status).toBe('completed')
    await open(async (peer, peerJobs) => {
      await expectReplay(peer, peerJobs, job)
      await expect(start(peer, jobs)).rejects.toMatchObject(mismatch)
    })
  })
  expect(calls).toEqual(['chat', 'chat'])
})
