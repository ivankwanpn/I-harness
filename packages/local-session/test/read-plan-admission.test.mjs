import { setImmediate } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { readPlanTool } from '../src/read-plan.mjs'

const search = { id: 'hit', tool: 'search_text', args: { pattern: 'sample' } }
const path = 'sample.txt'
const hit = { content: JSON.stringify({ matches: [{ path }] }) }
const page = {
  id: 'page',
  tool: 'read_file',
  args: { path: { $ref: 'hit', path: ['matches', 0, 'path'] } },
}
const later = { id: 'later', tool: 'read_file', args: { path: 'other.txt' } }

function fixture() {
  const controller = new AbortController()
  const ctx = {
    sessionId: 'main',
    inputId: 'sample',
    start: 2,
    request: 5,
    callId: 'plan',
    signal: controller.signal,
  }
  const live = { inputId: ctx.inputId, start: ctx.start, revision: 4, policy: 'scoped' }
  const approval = vi.fn(() => live)
  const find = vi.fn(async () => hit)
  const read = vi.fn(async ({ path }) => ({ content: JSON.stringify({ path }) }))
  const readers = [
    { definition: { name: 'search_text' }, effect: 'read', execute: find },
    { definition: { name: 'read_file' }, effect: 'read', execute: read },
  ]
  function run(goalCheck) {
    return readPlanTool(readers, approval, goalCheck).execute({ steps: [search, page, later] }, ctx)
  }
  return { ctx, controller, live, approval, find, read, run }
}

function denied(output, id) {
  expect(output.errorCode).toBe('READ_PLAN_APPROVAL_REQUIRED')
  const report = JSON.parse(output.content)
  const step = { id, status: 'denied', code: 'APPROVAL_DENIED', dispatched: false }
  expect(report.status).toBe('denied')
  expect(report.steps).toMatchObject([
    id === 'hit' ? step : { id: 'hit', status: 'completed', dispatched: true },
    id === 'hit'
      ? { id: 'page', status: 'skipped', dispatched: false }
      : { ...step, resolvedArgs: { path } },
    { id: 'later', status: 'skipped', dispatched: false },
  ])
  expect(report.results).toEqual(id === 'hit' ? {} : { hit })
}

it.each(['scoped', 'ask-changes'])('checks the goal before each %s reader', async (policy) => {
  const { run, live, approval, ctx, find, read } = fixture()
  live.policy = policy
  approval.mockImplementation(() => ({ ...live }))
  const checks = []
  const output = await run(async (context) => {
    checks.push({ context, dispatched: find.mock.calls.length + read.mock.calls.length })
  })
  expect(output.errorCode).toBeUndefined()
  expect(JSON.parse(output.content).status).toBe('completed')
  expect(checks.map((check) => check.dispatched)).toEqual([0, 1, 2])
  for (const check of checks) expect(check.context).toBe(ctx)
  expect(find).toHaveBeenCalledWith(search.args, ctx)
  expect(read.mock.calls).toEqual([[{ path }, ctx], [later.args, ctx]])
})

it.each([
  { policy: 'ask-all' },
  { policy: 'delegate' },
  { policy: 'full-access' },
  { inputId: 'other' },
  { start: 1 },
  { revision: undefined },
])('rejects an invalid initial grant even if it is then restored (%o)', async (change) => {
  const { run, approval, live, find } = fixture()
  approval.mockReturnValueOnce({ ...live, ...change })
  denied(await run(), 'hit')
  expect(find).not.toHaveBeenCalled()
})

it.each([
  { policy: 'delegate' },
  { policy: 'full-access' },
  { policy: 'ask-changes' },
  { revision: 6 },
  { inputId: 'other' },
  { start: 3 },
])('stops before authorizing a dependent read when search changes the grant (%o)', async (change) => {
  const { run, live, find, read } = fixture()
  const check = vi.fn(async () => undefined)
  find.mockImplementationOnce(async () => {
    Object.assign(live, change)
    return hit
  })
  denied(await run(check), 'page')
  expect(check).toHaveBeenCalledTimes(1)
  expect(read).not.toHaveBeenCalled()
})

it('records a refusal if ask-all takes effect between the decision and the reader callback', async () => {
  const { run, live, find } = fixture()
  const pending = run()
  // The first decision is synchronous. Code mode resumes dispatch in a microtask.
  live.policy = 'ask-all'
  denied(await pending, 'hit')
  expect(find).not.toHaveBeenCalled()
})

it('dispatches synchronously with the final approval and keeps a real reader refusal', async () => {
  const { run, approval, live, read } = fixture()
  let checked = false
  approval.mockImplementation(() => {
    checked = true
    queueMicrotask(() => { checked = false })
    return live
  })
  const refusal = { content: 'Version changed.', errorCode: 'STALE_VERSION' }
  let atDispatch
  read.mockImplementationOnce(async () => {
    atDispatch = checked
    return refusal
  })
  const output = await run(async () => undefined)
  expect(atDispatch).toBe(true)
  expect(output.errorCode).toBe('READ_PLAN_FAILED')
  const report = JSON.parse(output.content)
  expect(report.steps[1]).toMatchObject({ status: 'failed', dispatched: true, code: refusal.errorCode })
  expect(report.results).toEqual({ hit, page: refusal })
  expect(read).toHaveBeenCalledOnce()
})

it.each([
  { errorCode: 'GOAL_RUN_INACTIVE', content: 'Goal stopped.' },
  { content: 'Goal stopped.' },
])('does not record a goal refusal as a reader reply (%o)', async (refusal) => {
  const { run, read } = fixture()
  const check = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(refusal)
  denied(await run(check), 'page')
  expect(read).not.toHaveBeenCalled()
})

it('rechecks the grant after awaiting the goal decision', async () => {
  const { run, live, find } = fixture()
  const decision = Promise.withResolvers()
  const pending = run(() => decision.promise)
  live.revision++
  decision.resolve()
  denied(await pending, 'hit')
  expect(find).not.toHaveBeenCalled()
})

it('cannot dispatch after cancellation during goal authorization', async () => {
  const { run, controller, find } = fixture()
  const decision = Promise.withResolvers()
  const check = vi.fn(() => decision.promise)
  const pending = run(check)
  const reason = new Error('Goal cancelled')
  controller.abort(reason)
  decision.resolve()
  await expect(pending).rejects.toBe(reason)
  expect(check).toHaveBeenCalledOnce()
  expect(find).not.toHaveBeenCalled()
})

it('waits for a dispatched reader to finish cleanup and preserves the original stop reason', async () => {
  const { run, controller, find, read } = fixture()
  const started = Promise.withResolvers()
  const cleanup = Promise.withResolvers()
  find.mockImplementationOnce(async (_, ctx) => {
    started.resolve()
    await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }))
    await cleanup.promise
    throw new Error('Reader closed')
  })
  const pending = run().catch((error) => error)
  await started.promise
  const reason = new Error('Stop the turn')
  controller.abort(reason)
  const first = await Promise.race([pending, setImmediate('cleaning')])
  cleanup.resolve()
  expect(await pending).toBe(reason)
  expect(first).toBe('cleaning')
  expect(read).not.toHaveBeenCalled()
})
