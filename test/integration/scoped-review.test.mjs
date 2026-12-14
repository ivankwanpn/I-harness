import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '../../audit/local-model-server.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const it = test.skipIf(!runtime)
const sessionId = 'ledger'
const prefix = 'key=LEFT_BOUNDARY\n📁 '
const selected = 'key=ORIGINAL_π'
const suffix = '\nkey=RIGHT_BOUNDARY'
const original = prefix + selected + suffix
const offset = Buffer.byteLength(prefix)
const bytes = Buffer.byteLength(selected)
const file = { path: 'ledger.txt', offset, maxBytes: bytes }
const review = {
  kind: 'review',
  selection: { profile: null, model: 'reviewer' },
  operationId: 'inspect-key',
  brief: 'Check the selected entry.',
  files: [file],
}
const answer = 'The selected entry is valid.'

async function fixture(reply) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-scoped-review-'))
  onTestFinished(() => root.remove())
  const workspace = join(root.path, 'project')
  const home = join(root.path, 'state')
  await mkdir(workspace)
  const filename = join(workspace, file.path)
  await writeFile(filename, original)
  const packets = []
  const peer = await startLocalModels({
    usage() {
      const step = packets.length + 1
      return {
        prompt_tokens: 100 * step,
        prompt_tokens_details: { cached_tokens: 10 * step },
        completion_tokens: step,
      }
    },
    handleTool({ body, offered, result }) {
      const step = packets.push({ body, offered, result })
      return reply({ step, body, result, filename })
    },
  })
  onTestFinished(() => peer.close())
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', 'parent')
  vi.stubEnv('IH_NEO_API_KEY', 'fixture')
  onTestFinished(() => vi.unstubAllEnvs())

  async function open(run) {
    return withResource(await localWorkspace(workspace, { home, runtime }), (ws) =>
      withResource(ws.backgroundJobs(), (jobs) => {
        const start = (request) => ws.modelWork.start(sessionId, request, jobs, ws.load.signal)
        return run({ ws, jobs, start })
      }),
    )
  }
  return { open, packets }
}

const input = (body) => JSON.parse(body.messages.find((m) => m.role === 'user').content)
const readFirst = (body) => ({ tool: 'review_read', args: { id: input(body).files[0].id }, id: 'read' })

it('keeps a single inline review without tools when maxModelAttempts is omitted', async () => {
  const { open, packets } = await fixture(() => ({ text: answer }))
  await open(async ({ jobs, start }) => {
    const job = await start(review)
    expect(await jobs.join(sessionId, job.id)).toMatchObject({
      status: 'completed',
      result: { text: answer },
    })
  })
  expect(packets).toHaveLength(1)
  expect(packets[0].offered).toEqual([])
  expect(input(packets[0].body).files).toMatchObject([{ content: selected, offset, bytes }])
})

it('rejects invalid limits and ineligible work before dispatch', async () => {
  const { open, packets } = await fixture(() => ({ text: answer }))
  const request = { ...review, maxModelAttempts: 2 }
  await open(async ({ start }) => {
    for (const invalid of [
      { ...request, maxModelAttempts: 1 },
      { ...request, maxModelAttempts: 2.5 },
      { ...request, maxModelAttempts: '2' },
      { ...request, files: [] },
      { ...request, purpose: 'coding', revision: 'a'.repeat(40) },
      {
        kind: 'summary',
        operationId: 'summarize',
        selection: review.selection,
        through: { sourceSessionId: sessionId, inputId: 'turn', end: 2 },
        maxModelAttempts: 2,
      },
    ]) {
      await expect(start(invalid)).rejects.toMatchObject({ code: expect.stringMatching(/^INVALID_/) })
    }
  })
  expect(packets).toHaveLength(0)
})

it('searches and reads the original grant after replacement, then asks only for a conclusion', async () => {
  const request = { ...review, maxModelAttempts: 3 }
  const { open, packets } = await fixture(async ({ step, result, filename }) => {
    if (step === 1) {
      // Keep the byte coordinates valid but remove the only in-range search hit.
      await writeFile(filename, prefix + 'alt=REPLACED_β' + suffix)
      return { tool: 'review_search', args: { query: 'key=' }, id: 'search' }
    }
    if (step === 2) {
      const hit = JSON.parse(result.content).matches[0]
      return { tool: 'review_read', args: { id: hit.id, offset: hit.offset, maxBytes: 256 }, id: 'read' }
    }
    return { text: answer }
  })
  const job = await open(async ({ jobs, start }) => {
    const accepted = await start(request)
    return jobs.join(sessionId, accepted.id)
  })
  expect(job).toMatchObject({ status: 'completed', trigger: 'operator', result: { text: answer } })
  expect(packets).toHaveLength(3)
  const [first, second, last] = packets
  const data = input(first.body)
  expect(data).toEqual({
    brief: review.brief,
    source: 'workspace',
    files: [
      {
        id: expect.stringMatching(/\S/),
        source: {
          path: file.path,
          version: expect.stringMatching(/\S/),
          offset,
          bytes,
          totalBytes: Buffer.byteLength(original),
        },
      },
    ],
  })
  const { id, source } = data.files[0]
  expect(job.result.sources).toEqual([source])
  for (const packet of packets) expect(packet.body.model).toBe(review.selection.model)
  for (const packet of [first, second]) {
    expect(packet.offered.toSorted()).toEqual(['review_read', 'review_search'])
    expect(JSON.stringify(packet.body)).not.toContain('ORIGINAL')
  }
  expect(second.result.id).toBe('search')
  expect(JSON.parse(second.result.content)).toEqual({ matches: [{ id, offset, bytes: 4 }] })
  expect(last.result.id).toBe('read')
  expect(JSON.parse(last.result.content)).toEqual({ id, offset, bytes, content: selected })
  expect(last.offered).toEqual([])
  expect(JSON.stringify(packets)).not.toMatch(/LEFT_BOUNDARY|RIGHT_BOUNDARY|REPLACED/)

  await open(async ({ ws, start }) => {
    const page = await ws.usageRequests(sessionId)
    expect(page).toMatchObject({ totalRequests: 3, unconfirmedJobs: 0 })
    expect(page.rows.toSorted((a, b) => a.step - b.step)).toMatchObject(
      [1, 2, 3].map((step) => ({
        inputId: job.id,
        start: 1,
        step,
        purpose: 'review',
        origin: 'operator',
        model: review.selection.model,
        outcome: step === 3 ? 'end' : 'tools',
        attempts: [{ attempt: 1, input: 100 * step, cacheRead: 10 * step, output: step }],
      })),
    )
    expect(await start(request)).toMatchObject({ id: job.id, status: 'completed', owned: false })
    const usage = {
      steps: 3,
      attempts: 3,
      reportedAttempts: 3,
      knownInputTokens: 600,
      cacheReadTokens: 60,
      cacheMissTokens: 540,
      outputTokens: 6,
      totalTokens: 606,
    }
    const modelWork = { receipts: 3, unconfirmed: 0 }
    expect(await ws.usageStatistics()).toMatchObject({
      issues: 0,
      usage,
      modelWork,
      sessions: [{ sessionId, usage, modelWork }],
    })
    const loc = ws.location(sessionId)
    expect(await withResource(await loc.read(), (log) => loc.usage(log))).toMatchObject(usage)
  })
  expect(packets).toHaveLength(3)
})

it('refuses a third request and binds the two-attempt limit to the replayed operation', async () => {
  const request = { ...review, maxModelAttempts: 2 }
  const { open, packets } = await fixture(({ step, body }) => {
    if (step === 1) return readFirst(body)
    // A provider can still send a tool call even though this last request offers no tools.
    if (step === 2) return { tool: 'review_search', args: { query: 'key=' }, id: 'again' }
    return { text: answer }
  })
  const job = await open(async ({ jobs, start }) => {
    const accepted = await start(request)
    return jobs.join(sessionId, accepted.id)
  })
  expect(packets).toHaveLength(2)
  expect(packets[1].offered).toEqual([])
  expect(JSON.parse(packets[1].result.content)).toMatchObject({ content: selected })
  expect(job.status).toBe('failed')
  expect(job.result?.text).toBeUndefined()
  await open(async ({ start }) => {
    expect(await start(request)).toMatchObject({ id: job.id, status: 'failed', owned: false })
    await expect(start({ ...request, maxModelAttempts: 3 })).rejects.toMatchObject({
      code: 'JOB_IDENTITY_MISMATCH',
    })
  })
  expect(packets).toHaveLength(2)
})

it('stops during step two without following a late tool call', async () => {
  const arrived = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { open, packets } = await fixture(async ({ step, body }) => {
    if (step === 1) return readFirst(body)
    if (step === 2) {
      arrived.resolve()
      await release.promise
      return { tool: 'review_search', args: { query: 'key=' }, id: 'late' }
    }
    return { text: answer }
  })
  await open(async ({ jobs, start }) => {
    const job = await start({ ...review, maxModelAttempts: 3 })
    const finished = jobs.join(sessionId, job.id)
    try {
      await Promise.race([arrived.promise, finished])
      expect(packets).toHaveLength(2)
      expect(packets[1].offered).toContain('review_search')
      await jobs.cancel(sessionId, job.id)
    } finally {
      release.resolve()
    }
    expect(await finished).toMatchObject({ status: 'stopped', stopRequested: true })
  })
  expect(packets).toHaveLength(2)
})
