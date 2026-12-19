import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createModelWork } from '../src/model-work.mjs'

const selection = { profile: 'fixture', model: 'economy' }
const args = { selection, brief: 'Review the ledger.' }
const call = { name: 'start_readonly_review', argumentsJson: JSON.stringify(args) }
const required = { code: 'MODEL_WORK_APPROVAL_REQUIRED' }
const changed = { code: 'MODEL_WORK_APPROVAL_CHANGED' }

function client(fingerprint = 'a'.repeat(64)) {
  return { binding: { ...selection, fingerprint }, protocol: 'fixture', generate: vi.fn() }
}
function owned(fingerprint) {
  // Host-selected SDK owners expose a non-enumerable disposer.
  return Object.defineProperty(client(fingerprint), 'dispose', { value: vi.fn(async () => {}) })
}
async function fixture() {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-approved-review-'))
  onTestFinished(() => root.remove())
  const turn = new AbortController()
  const ctx = {
    sessionId: 'ledger',
    inputId: 'parent',
    start: 2,
    request: 3,
    callId: 'review',
    signal: turn.signal,
  }
  const jobs = { prior: vi.fn(), start: vi.fn() }
  const resolveModel = vi.fn()
  const log = { records: () => [{ digest: 'c'.repeat(64) }], header: () => ({}), close: vi.fn() }
  const work = createModelWork({
    workspace: root.path,
    root: root.path,
    scope: 'test',
    location: () => ({ read: async () => log }),
    ownsJobs: (value) => value === jobs,
    resolveModel,
  })
  const tool = work.tools(ctx.sessionId, jobs, {}).find((t) => t.definition.name === call.name)
  return {
    resolveModel,
    jobs,
    turn,
    log,
    preview: (approvalSignal) => work.approval(call, ctx, { approvalSignal }),
    execute: (input = args) => tool.execute(input, ctx),
  }
}

it('releases the preview before a possible denial and never spends a revoked or mismatched grant', async () => {
  const { resolveModel, preview, execute, jobs } = await fixture()
  const question = new AbortController()
  const first = owned()
  const second = owned()
  resolveModel.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
  const shown = await preview(question.signal)
  expect(shown).not.toHaveProperty('client')
  expect(first.dispose).toHaveBeenCalledTimes(1) // denial need not send an abort
  question.abort()
  await expect(execute()).rejects.toMatchObject({ name: 'AbortError' })
  await preview()
  await expect(execute({ ...args, brief: 'Not approved.' })).rejects.toMatchObject(changed)
  await expect(execute()).rejects.toMatchObject(required)
  expect(second.dispose).toHaveBeenCalledTimes(1)
  expect(resolveModel).toHaveBeenCalledTimes(2)
  expect(jobs.start).not.toHaveBeenCalled()
})

it('never installs a grant if preview cleanup fails, even after an earlier successful preview', async () => {
  const { resolveModel, preview, execute, log } = await fixture()
  const retry = owned()
  resolveModel.mockResolvedValueOnce(client()).mockResolvedValueOnce(retry)
  await preview()
  log.close.mockRejectedValueOnce(new Error('close failed'))
  await expect(preview()).rejects.toThrow('close failed')
  await expect(execute()).rejects.toMatchObject(required)
  expect(retry.dispose).toHaveBeenCalledTimes(1)
})

it('checks the account again even for a subscription client with no disposable owner', async () => {
  const { resolveModel, preview, execute, jobs } = await fixture()
  const sub = { ...client(), billingKind: 'subscription' }
  const revoked = Object.assign(new Error('revoked'), { code: 'SUBSCRIPTION_CHANGED' })
  resolveModel.mockResolvedValueOnce(sub).mockRejectedValueOnce(revoked)
  await preview()
  await expect(execute()).rejects.toBe(revoked)
  await expect(execute()).rejects.toMatchObject(required)
  resolveModel.mockResolvedValueOnce(sub).mockResolvedValueOnce(client())
  await preview()
  await expect(execute()).rejects.toMatchObject(changed)
  expect(jobs.start).not.toHaveBeenCalled()
})

it('does not silently rebind a disposable route with missing or changed identity', async () => {
  const { resolveModel, preview, execute, jobs } = await fixture()
  const unknown = owned(null)
  const original = owned()
  const replacement = owned('b'.repeat(64))
  resolveModel
    .mockResolvedValueOnce(unknown)
    .mockResolvedValueOnce(original)
    .mockResolvedValueOnce(replacement)
  await expect(preview()).rejects.toMatchObject({ code: 'MODEL_BINDING_UNVERIFIABLE' })
  await expect(execute()).rejects.toMatchObject(required)
  await preview()
  await expect(execute()).rejects.toMatchObject(changed)
  await expect(execute()).rejects.toMatchObject(required)
  for (const c of [unknown, original, replacement]) expect(c.dispose).toHaveBeenCalledTimes(1)
  expect(jobs.start).not.toHaveBeenCalled()
})

it('keeps a resource-free connection without a replay fingerprint local to one approval', async () => {
  const { resolveModel, preview, execute, jobs } = await fixture()
  resolveModel.mockResolvedValueOnce(client(null))
  jobs.start.mockResolvedValue({ id: 'accepted' })
  expect(await preview()).toMatchObject({ fingerprint: null })
  await execute()
  await expect(execute()).rejects.toMatchObject(required)
  expect(resolveModel).toHaveBeenCalledTimes(1)
  expect(jobs.start).toHaveBeenCalledTimes(1)
})

it.each(['stop', 'duplicate', 'throw', 'stage'])('releases each approved owner once on %s', async (outcome) => {
  const { resolveModel, preview, execute, jobs, turn } = await fixture()
  const original = owned()
  const active = owned()
  resolveModel.mockResolvedValueOnce(original).mockImplementationOnce(async () => {
    if (outcome === 'stop') turn.abort()
    return active
  })
  await preview()
  const failure = new Error('launch failed')
  if (outcome === 'duplicate') jobs.start.mockResolvedValue({ id: 'existing' })
  if (outcome === 'throw') jobs.start.mockRejectedValue(failure)
  if (outcome === 'stage')
    jobs.start.mockImplementation((_origin, run) => run(turn.signal, () => Promise.reject(failure)))
  if (outcome === 'duplicate') await expect(execute()).resolves.toEqual({ content: '{"id":"existing"}' })
  else if (outcome === 'stop') {
    await expect(execute()).rejects.toMatchObject({ name: 'AbortError' })
    expect(jobs.start).not.toHaveBeenCalled()
  } else await expect(execute()).rejects.toBe(failure)
  expect(original.dispose).toHaveBeenCalledTimes(1)
  expect(active.dispose).toHaveBeenCalledTimes(1)
  expect(active.generate).not.toHaveBeenCalled()
  await expect(execute()).rejects.toMatchObject(required)
})
