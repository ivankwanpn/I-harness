import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

const sessionId = 'labels'
const teamId = 'inventory'
const parentInputId = 'review-model-change'
const original = { profile: 'west', model: 'cedar', reasoningEffort: 'high' }
const replacement = { profile: 'east', model: 'birch', reasoningEffort: 'low' }
const red = { id: 'red', role: 'reader', brief: 'Count red labels.', files: ['red.txt'], dependsOn: [] }
const blue = { id: 'blue', role: 'reader', brief: 'Count blue labels.', files: ['blue.txt'], dependsOn: [] }
const review = {
  id: 'total', role: 'reviewer', brief: 'Check the total of five labels.', files: [], dependsOn: [red.id, blue.id],
}
const plan = {
  id: teamId,
  leader: original,
  roles: {
    reader: { description: 'Count the labels in the selected file.' },
    reviewer: { description: 'Verify the total using both counts.' },
  },
  accessByRole: { reviewer: 'review' },
  policy: { concurrency: 2, requireReview: true },
  tasks: [red, blue, review],
}
const expired = { code: 'TEAM_DECISION_EXPIRED' }

async function fixture() {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-team-change-'))
  onTestFinished(() => root.remove())
  const project = join(root.path, 'project')
  const config = join(root.path, 'config')
  await mkdir(project)
  await mkdir(config)
  await writeFile(join(project, 'red.txt'), 'Two red labels.')
  await writeFile(join(project, 'blue.txt'), 'Three blue labels.')

  const readers = Promise.withResolvers()
  const packets = []
  const events = []
  async function peer(profile) {
    const server = await startLocalModels({
      usage: (protocol) =>
        protocol === 'chat' ? { prompt_tokens: 13, completion_tokens: 3 } : { input_tokens: 29, output_tokens: 7 },
      async handleTool({ protocol, body }) {
        const { content } = (body.messages ?? body.input).findLast((m) => m.role === 'user')
        const data = JSON.parse(typeof content === 'string' ? content : content.map((b) => b.text).join(''))
        const reasoningEffort = protocol === 'chat' ? body.reasoning_effort : body.reasoning?.effort
        packets.push({ profile, protocol, model: body.model, reasoningEffort, data })
        if (data.brief === review.brief) {
          const evidence = data.handoff.dependencies.map((d) => d.evidence)
          return { text: JSON.stringify({ verdict: 'approve', summary: 'Two plus three is five.', evidence }) }
        }
        // Both original requests stay in flight. A replacement can finish independently.
        if (profile === original.profile) await readers.promise
        return { text: profile + ' counted ' + data.files[0].content }
      },
    })
    onTestFinished(() => server.close())
    return server
  }
  const west = await peer('west')
  const east = await peer('east')
  onTestFinished(() => readers.resolve())
  const providers = {
    west: {
      displayName: 'West', protocol: 'openai-completions', baseURL: west.baseUrl,
      apiKeyEnv: 'CHANGE_WEST', models: [{ id: 'cedar', name: 'Cedar' }],
    },
    east: {
      displayName: 'East', protocol: 'openai-responses', baseURL: east.baseUrl,
      apiKeyEnv: 'CHANGE_EAST', models: [{ id: 'birch', name: 'Birch' }],
    },
  }
  await writeFile(join(config, 'settings.json'), JSON.stringify({ llm: { providers } }))
  const refs = { CHANGE_WEST: 'synthetic-west', CHANGE_EAST: 'synthetic-east' }
  await writeFile(join(config, 'credentials.json'), JSON.stringify({ refs }))
  onTestFinished(() => vi.unstubAllEnvs())
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_BASE_URL', '')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', '')
  vi.stubEnv('IH_NEO_API_KEY', '')

  const options = { home: join(root.path, 'state'), runtime: process.env.IH_AUDIT_GATEWAY }
  async function open(run) {
    const ws = await localWorkspace(project, options)
    return withResource(ws, () =>
      withResource(ws.backgroundJobs((job) => events.push(job)), (jobs) => run(ws, jobs)),
    )
  }
  async function start(ws, jobs) {
    const writer = await ws.location(sessionId).writer(false)
    await writer.close()
    const { digest } = await ws.teams.preview(sessionId, plan, ws.load.signal)
    await ws.teams.start(sessionId, plan, digest, jobs, ws.load.signal)
    await vi.waitFor(() => expect(packets).toHaveLength(2), { timeout: 10000 })
    expect(packets.map((p) => p.data.brief).sort()).toEqual([blue.brief, red.brief])
    const state = await ws.teams.status(sessionId, teamId, jobs)
    expect(state.tasks.map((t) => t.status)).toEqual(['claimed', 'claimed', 'pending'])
    for (const task of state.tasks) expect(task.selection).toEqual(original)
    return state
  }
  return { open, start, packets, events, west, east, release: readers.resolve }
}

async function preview(ws, jobs, role, tasks) {
  const request = { role, selection: replacement }
  const next = await ws.teams.previewModel(sessionId, teamId, request, jobs, ws.load.signal)
  expect(next).toMatchObject({
    ...request, digest: expect.stringMatching(/\S/),
    tasks: tasks.map(({ id, status, operationId }) => ({ id, status, operationId, from: original, attempt: 1 })),
  })
  return next
}

async function askParent(ws, jobs, state, inputId = parentInputId) {
  const readers = state.tasks.slice(0, 2)
  const next = await preview(ws, jobs, 'reader', readers)
  const change = await ws.teams.changeModel(sessionId, teamId, next, jobs, ws.load.signal)
  expect(change).toMatchObject({
    changed: 0,
    decisions: readers.map(({ id, operationId }) => ({ taskId: id, operationId })),
  })
  const message = await ws.teams.bindModelReview(sessionId, teamId, change.decisions, inputId)
  const data = JSON.parse(message.trimEnd().split('\n').at(-1))
  expect(data).toMatchObject({
    teamId,
    assignments: readers.map(({ id, jobId, files }) => ({
      requestId: expect.stringMatching(/\S/), task: id, role: 'reader', jobId, files,
      current: original, requested: replacement, status: 'running', requestSent: true,
    })),
  })
  const [first, second] = data.assignments
  expect(first.requestId).not.toBe(second.requestId)
  expect(await ws.teams.status(sessionId, teamId, jobs)).toMatchObject({
    revision: state.revision, tasks: state.tasks,
    changes: readers.map(({ operationId }) => ({ operationId, requested: replacement, decided: false })),
  })
  return Object.fromEntries(data.assignments.map(({ task, requestId }) => [task, requestId]))
}

function decide(ws, requestId, decision, inputId = parentInputId) {
  const reason = decision === 'keep' ? 'Finish the original count.' : 'Restart this count on the selected route.'
  const ctx = { sessionId, inputId, signal: ws.load.signal }
  return ws.teams.modelDecision(teamId, { requestId, decision, reason }, ctx)
}

function waitForTask(ws, jobs, task, status) {
  return vi.waitUntil(async () => {
    const state = await ws.teams.status(sessionId, teamId, jobs)
    return state.tasks.some((t) => t.id === task.id && t.status === status) && state
  }, { timeout: 10000 })
}

async function expectOriginalJobs(f, jobs, state) {
  expect(f.west.calls).toEqual(['chat', 'chat'])
  expect(f.east.calls).toEqual([])
  expect(await jobs.list(sessionId)).toHaveLength(2)
  for (const { jobId } of state.tasks.slice(0, 2)) {
    const job = await jobs.get(sessionId, jobId)
    expect(job).toMatchObject({ status: 'running', binding: original, owned: true })
    expect(job.stopRequested).not.toBe(true)
  }
}

async function expectRoutes(f, ws, jobs, expected) {
  const page = await ws.usageRequests(sessionId)
  expect(page).toMatchObject({ totalRequests: expected.length, unconfirmedJobs: 0 })
  const ids = expected.map(([task]) => task.jobId).sort()
  expect(new Set(ids).size).toBe(expected.length)
  expect(page.rows.map((row) => row.inputId).sort()).toEqual(ids)
  expect((await jobs.list(sessionId)).map((job) => job.id).sort()).toEqual(ids)
  expect(f.west.calls.length + f.east.calls.length).toBe(expected.length)
  expect(f.packets).toHaveLength(expected.length)
  for (const [task, binding, outcome = 'end'] of expected) {
    const chat = binding.profile === 'west'
    const protocol = chat ? 'openai-compatible' : 'openai-responses'
    expect(f.packets).toContainEqual(expect.objectContaining({
      ...binding, protocol: chat ? 'chat' : 'responses', data: expect.objectContaining({ brief: task.brief }),
    }))
    const job = await jobs.get(sessionId, task.jobId, true)
    expect(job).toMatchObject({ brief: task.brief, binding, protocol, receipt: { sha256: expect.any(String) } })
    const usage = page.rows.find((row) => row.inputId === task.jobId)
    expect(usage).toMatchObject({
      profile: binding.profile, model: binding.model, protocol, purpose: 'review', outcome,
      attempts: [outcome === 'stopped'
        ? { attempt: 1, state: 'missing' }
        : { attempt: 1, input: chat ? 13 : 29, output: chat ? 3 : 7 }],
    })
  }
}

async function expectReplay(f, done, expected) {
  await f.open(async (ws, jobs) => {
    expect(await ws.teams.status(sessionId, teamId, jobs)).toEqual(done)
    const resumed = await ws.teams.resume(sessionId, teamId, { revision: done.revision }, jobs, ws.load.signal)
    expect(resumed).toEqual(done)
    await expectRoutes(f, ws, jobs, expected)
  })
}

function expectReview(f, done, blueProfile) {
  expect(done).toMatchObject({
    phase: 'completed',
    tasks: [
      { status: 'completed' }, { status: 'completed' },
      { status: 'completed', permission: 'review', attempt: 1, receipt: { approved: true } },
    ],
  })
  const [first, second] = done.tasks
  expect(f.packets.at(-1).data).toMatchObject({
    brief: review.brief,
    handoff: { dependencies: [
      { id: red.id, evidence: first.receipt.evidence, text: 'west counted Two red labels.' },
      { id: blue.id, evidence: second.receipt.evidence, text: blueProfile + ' counted Three blue labels.' },
    ] },
  })
}

it('rebinds a pending reviewer without dispatching it before both original receipts', async () => {
  const f = await fixture()
  const done = await f.open(async (ws, jobs) => {
    const state = await f.start(ws, jobs)
    const [first, second, waiting] = state.tasks
    const next = await preview(ws, jobs, 'reviewer', [waiting])
    const change = (request) => ws.teams.changeModel(sessionId, teamId, request, jobs, ws.load.signal)
    await expect(change({ ...next, role: 'reader' })).rejects.toMatchObject({ code: 'TEAM_CHANGED' })
    const selection = { profile: replacement.profile, model: replacement.model }
    await expect(change({ ...next, selection })).rejects.toMatchObject({ code: 'TEAM_CHANGED' })
    expect(await ws.teams.status(sessionId, teamId, jobs)).toEqual(state)
    expect(await change(next)).toEqual({ changed: 1, decisions: [] })
    const pending = await ws.teams.status(sessionId, teamId, jobs)
    expect(pending.tasks.slice(0, 2)).toEqual([first, second])
    const reviewer = pending.tasks[2]
    expect(reviewer).toMatchObject({
      ...review, status: 'pending', attempt: 1, permission: 'review',
      selection: replacement, selectionSource: 'change', protocol: 'openai-responses',
    })
    expect(reviewer.operationId).not.toBe(waiting.operationId)
    expect(reviewer).not.toHaveProperty('jobId')
    await expectOriginalJobs(f, jobs, state)
    f.release()
    const result = await ws.teams.join(sessionId, teamId, jobs)
    expectReview(f, result, 'west')
    expect(result.tasks[2]).toMatchObject({ operationId: reviewer.operationId, selection: replacement })
    return result
  })
  await expectReplay(f, done, [[done.tasks[0], original], [done.tasks[1], original], [done.tasks[2], replacement]])
}, 30000)

it.each(['keep', 'no reply'])('continues the original jobs after %s and rejects a late reassign', async (choice) => {
  const f = await fixture()
  await f.open(async (ws, jobs) => {
    const state = await f.start(ws, jobs)
    const [first, second] = state.tasks
    const { red: requestId } = await askParent(ws, jobs, state)
    await expectOriginalJobs(f, jobs, state)
    // A running child's own input cannot answer a request bound to the parent turn.
    await expect(decide(ws, requestId, 'reassign', second.jobId)).rejects.toMatchObject(expired)
    if (choice === 'keep') {
      const ctx = { sessionId, inputId: parentInputId, signal: ws.load.signal }
      await expect(ws.teams.modelDecision(teamId, { requestId, decision: 'reassign', reason: ' ' }, ctx))
        .rejects.toMatchObject(expired)
      expect(await decide(ws, requestId, 'keep')).toMatchObject({ task: red.id, status: 'continuing' })
      await expect(decide(ws, requestId, 'reassign')).rejects.toMatchObject(expired)
    }
    await ws.teams.endModelReview(sessionId, parentInputId)
    await expect(decide(ws, requestId, 'reassign')).rejects.toMatchObject(expired)
    expect(await ws.teams.status(sessionId, teamId, jobs)).toMatchObject({
      revision: state.revision, tasks: state.tasks, changes: [],
    })
    await expectOriginalJobs(f, jobs, state)
    f.release()
    const done = await ws.teams.join(sessionId, teamId, jobs)
    expectReview(f, done, 'west')
    expect(done.tasks.slice(0, 2).map((t) => t.jobId)).toEqual([first.jobId, second.jobId])
    for (const [index, task] of done.tasks.entries()) {
      expect(task).toMatchObject({ operationId: state.tasks[index].operationId, attempt: 1, selection: original })
    }
    await expectRoutes(f, ws, jobs, done.tasks.map((task) => [task, original]))
  })
}, 30000)

it('waits for the stopped receipt and reassigns only the chosen reader, once across reopen', async () => {
  const f = await fixture()
  const { done, target } = await f.open(async (ws, jobs) => {
    const state = await f.start(ws, jobs)
    const [sibling, target, reviewer] = state.tasks
    const { blue: obsolete } = await askParent(ws, jobs, state, 'previous-input')
    const { blue: requestId } = await askParent(ws, jobs, state)
    expect(requestId).not.toBe(obsolete)
    await expect(decide(ws, obsolete, 'reassign', 'previous-input')).rejects.toMatchObject(expired)
    await expect(decide(ws, requestId, 'reassign', 'previous-input')).rejects.toMatchObject(expired)
    await expectOriginalJobs(f, jobs, state)

    const receipts = []
    const unsubscribe = ws.teams.subscribe((id, team) => {
      if (id === sessionId && team.id === teamId) receipts.push(team.tasks[1].receipt)
    })
    try {
      expect(await decide(ws, requestId, 'reassign')).toMatchObject({ task: blue.id, status: 'awaiting-stop' })
      await expect(decide(ws, requestId, 'reassign')).rejects.toMatchObject(expired)
      const current = await waitForTask(ws, jobs, blue, 'completed')
      const restarted = current.tasks[1]
      expect(restarted).toMatchObject({ ...blue, attempt: 2, selection: replacement, selectionSource: 'change' })
      expect(restarted.operationId).not.toBe(target.operationId)
      expect(restarted.jobId).not.toBe(target.jobId)
      expect(current.tasks[0]).toEqual(sibling)
      expect(current.tasks[2]).toEqual(reviewer)
      expect(await jobs.get(sessionId, sibling.jobId)).toMatchObject({ status: 'running', binding: original })
      expect(await jobs.get(sessionId, target.jobId, true)).toMatchObject({
        status: 'stopped', stopRequested: true, receipt: { sha256: expect.any(String) },
      })
      const stopped = f.events.findIndex((e) => e.id === target.jobId && e.status === 'stopped')
      expect(stopped).toBeGreaterThanOrEqual(0)
      expect(f.events.findIndex((e) => e.id === restarted.jobId && e.status === 'accepted')).toBeGreaterThan(stopped)
      expect(receipts).toContainEqual(expect.objectContaining({ operationId: target.operationId, status: 'stopped' }))
      expect(f.packets[2].data).toMatchObject({
        brief: blue.brief, files: [{ path: 'blue.txt', content: 'Three blue labels.' }],
      })
    } finally {
      unsubscribe()
      f.release()
    }
    const done = await ws.teams.join(sessionId, teamId, jobs)
    expectReview(f, done, 'east')
    expect(done.tasks[0]).toMatchObject({ jobId: sibling.jobId, attempt: 1, selection: original })
    expect(done.tasks[2]).toMatchObject({ operationId: reviewer.operationId, selection: original })
    return { done, target }
  })
  await expectReplay(f, done, [
    [target, original, 'stopped'], [done.tasks[0], original], [done.tasks[1], replacement], [done.tasks[2], original],
  ])
}, 30000)

it('never treats an unconfirmed stop as permission to dispatch again, even on resume', async () => {
  const f = await fixture()
  const blocked = await f.open(async (ws, jobs) => {
    // Lose only the worker's final report after the real loopback request was cancelled.
    // The Job host still writes the dispatch, usage, stop request and terminal record.
    const { start } = jobs
    const spy = vi.spyOn(jobs, 'start').mockImplementation((origin, run, signal) => {
      if (origin.brief !== red.brief) return start(origin, run, signal)
      return start(origin, async (...args) => {
        const report = await run(...args)
        if (report.status === 'stopped') throw Object.assign(Error('Lost worker report'), { code: 'REPORT_LOST' })
        return report
      }, signal)
    })
    const state = await f.start(ws, jobs).finally(() => spy.mockRestore())
    const [first, second, reviewer] = state.tasks
    const { red: requestId } = await askParent(ws, jobs, state)
    expect(await decide(ws, requestId, 'reassign')).toMatchObject({ task: red.id, status: 'awaiting-stop' })
    expect(await jobs.join(sessionId, first.jobId)).toMatchObject({
      status: 'unconfirmed', stopRequested: true, code: 'REPORT_LOST',
    })
    await waitForTask(ws, jobs, red, 'unknown')
    await preview(ws, jobs, 'reader', [second])
    await expect(decide(ws, requestId, 'reassign')).rejects.toMatchObject(expired)
    f.release()
    const done = await ws.teams.join(sessionId, teamId, jobs)
    expect(done).toMatchObject({
      phase: 'blocked',
      tasks: [
        { operationId: first.operationId, jobId: first.jobId, selection: original, status: 'unknown',
          attempt: 1, code: 'TEAM_JOB_UNCONFIRMED' },
        { jobId: second.jobId, status: 'completed' },
        reviewer,
      ],
    })
    return done
  })
  await expectReplay(f, blocked, [[blocked.tasks[0], original, 'stopped'], [blocked.tasks[1], original]])
}, 30000)
