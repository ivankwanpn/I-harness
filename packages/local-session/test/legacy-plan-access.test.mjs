import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { replaySessionPlan } from '@ih-neo/session-plan'
import * as legacy from '../src/plan-mode.mjs'

const { legacyPlanAccess } = legacy
const id = 'history'
const birth = 'b'.repeat(64)
const header = { kind: 'ih-neo/session-plan', schema: 1, sessionId: id, birth }
const content = { goal: 'Old goal', steps: ['  First step  ', 'Second step'], notes: 'Old notes' }
const begin = { type: 'begin' }
const propose = { type: 'propose', actor: 'model', content }
const reject = { type: 'reject', revision: 'old-2', feedback: 'Keep this feedback.' }
const approve = { type: 'approve', revision: 'old-2' }

class Missing extends Error {}

function record(seq, ops) {
  const row = { seq, entries: [], ops }
  return { ...row, digest: createHash('sha256').update(JSON.stringify(row)).digest('hex') }
}

function event(version, command) {
  return {
    schemaVersion: 1,
    version,
    command: {
      sessionId: id,
      operationId: 'old-' + version,
      expectedVersion: version - 1,
      actor: 'operator',
      ...command,
    },
  }
}

const eventOp = (value) => ({ kind: 'meta', patch: { value } })

async function fixture(commands, { present = true, savedHeader = header } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'legacy-plan-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const directory = path.join(root, birth)
  if (present) await mkdir(directory)
  const rows = [
    record(1, [{ kind: 'header', value: savedHeader }]),
    ...commands.map((command, i) => record(i + 2, [eventOp(event(i + 1, command))])),
  ]
  const close = vi.fn()
  const append = vi.fn(async (build) => {
    const { ops } = build({ lastRecord: rows.at(-1) })
    const saved = record(rows.length + 1, ops)
    rows.push(saved)
    return saved
  })
  const openCommitLog = vi.fn(async (options, mode) => {
    expect(options).toMatchObject({ root: directory, sessionId: 'plan' })
    if (mode === 'write') options.preflightWrite({ header: savedHeader })
    return { header: () => savedHeader, records: () => rows.slice(), append, close }
  })
  const storage = { CommitLogNotFoundError: Missing, openCommitLog, createCommitLog: vi.fn() }
  const access = (authorize) => legacyPlanAccess(storage, root, id, birth, authorize)
  return { access, directory, rows, storage, openCommitLog, append, close }
}

it('exports only the legacy access factory and keeps fresh lookups passive', async () => {
  const { access, directory, storage } = await fixture([], { present: false })
  const authorize = vi.fn(() => true)
  const guard = access(authorize)
  expect(Object.keys(legacy)).toEqual(['legacyPlanAccess'])
  expect(Object.keys(guard).sort()).toEqual(['release', 'restricted'])
  expect(await guard.restricted()).toBe(false)
  expect(await guard.restricted()).toBe(false)
  expect(await guard.release()).toBe(false)
  expect(storage.openCommitLog).not.toHaveBeenCalled()
  expect(storage.createCommitLog).not.toHaveBeenCalled()
  expect(authorize).not.toHaveBeenCalled()
  await expect(lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
  await mkdir(directory)
  storage.openCommitLog.mockRejectedValueOnce(new Missing())
  expect(await guard.restricted()).toBe(true)
})

it.each([
  ['planning', [begin]],
  ['review', [begin, propose]],
  ['rejected', [begin, propose, reject]],
])('releases %s by appending one operator abandon and preserving the entire prefix', async (_, commands) => {
  const { access, rows, openCommitLog, append, close } = await fixture(commands)
  const authorize = vi.fn(() => true)
  const guard = access(authorize)
  const prefix = structuredClone(rows)
  expect(await guard.restricted()).toBe(true)
  expect(await guard.release()).toBe(true)
  expect(rows.slice(0, -1)).toEqual(prefix)
  expect(rows.at(-1).ops).toEqual([
    eventOp({
      schemaVersion: 1,
      version: commands.length + 1,
      command: {
        type: 'abandon',
        actor: 'operator',
        sessionId: id,
        operationId: expect.any(String),
        expectedVersion: commands.length,
      },
    }),
  ])
  const state = replaySessionPlan(
    id,
    rows.slice(1).map((row) => row.ops[0].patch.value),
  )
  expect(state.phase).toBe('abandoned')
  expect(state.plan?.content).toEqual(commands.length > 1 ? content : undefined)
  expect(await access().restricted()).toBe(false)
  expect(await guard.release()).toBe(false)
  expect(authorize).toHaveBeenCalledTimes(2)
  expect(append).toHaveBeenCalledTimes(1)
  expect(close).toHaveBeenCalledTimes(openCommitLog.mock.calls.length)
})

it.each([
  ['idle', []],
  ['approved', [begin, propose, approve]],
  ['ended', [begin, propose, approve, { type: 'end' }]],
  ['abandoned', [begin, { type: 'abandon' }]],
])('leaves %s alone', async (_, commands) => {
  const { access, rows, openCommitLog } = await fixture(commands)
  const authorize = vi.fn(() => true)
  const guard = access(authorize)
  const prefix = structuredClone(rows)
  expect(await guard.restricted()).toBe(false)
  expect(await guard.release()).toBe(false)
  expect(rows).toEqual(prefix)
  expect(authorize).not.toHaveBeenCalled()
  expect(openCommitLog.mock.calls.map(([, mode]) => mode)).toEqual(['read', 'read'])
})

it('requires a positive authorization and checks it again before appending', async () => {
  const { access, append, close, openCommitLog } = await fixture([begin])
  for (const authorize of [undefined, () => false, () => {}]) {
    await expect(access(authorize).release()).rejects.toMatchObject({ code: 'LEGACY_PLAN_RELEASE_DENIED' })
  }
  expect(openCommitLog.mock.calls.map(([, mode]) => mode)).toEqual(['read', 'read', 'read'])
  const revoked = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false)
  await expect(access(revoked).release()).rejects.toMatchObject({ code: 'LEGACY_PLAN_RELEASE_DENIED' })
  expect(append).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledTimes(openCommitLog.mock.calls.length)
  expect(await access().restricted()).toBe(true)
})

it('uses the replayed plan version even when a historical event occupies multiple rows', async () => {
  const { access, rows } = await fixture([begin])
  rows.push(record(3, rows[1].ops))
  expect(await access(() => true).release()).toBe(true)
  expect(rows.at(-1)).toMatchObject({
    seq: 4,
    ops: [eventOp({ version: 2, command: { type: 'abandon', expectedVersion: 1 } })],
  })
})

it.each(['advance', 'replace'])('refuses a stale release when the journal changes by %s', async (change) => {
  const { access, rows } = await fixture([begin, propose])
  const authorize = vi
    .fn(() => true)
    .mockImplementationOnce(() => {
      if (change === 'advance') rows.push(record(4, [eventOp(event(3, reject))]))
      else rows[2] = record(3, [eventOp(event(2, { ...propose, content: { steps: ['Replacement'] } }))])
      return true
    })
  const guard = access(authorize)
  await expect(guard.release()).rejects.toMatchObject({ code: 'LEGACY_PLAN_CHANGED' })
  expect(rows).toHaveLength(change === 'advance' ? 4 : 3)
  expect(rows.at(-1).ops[0].patch.value.command.type).toBe(change === 'advance' ? 'reject' : 'propose')
  expect(await guard.restricted()).toBe(true)
})

it.each(['header', 'event', 'row', 'missing generation', 'storage error', 'torn tail'])(
  'keeps an unreadable or unknown journal restricted (%s)',
  async (problem) => {
    const savedHeader = problem === 'header' ? { ...header, schema: 2 } : header
    const { access, directory, rows, openCommitLog, append } = await fixture([begin, propose, approve], {
      savedHeader,
    })
    if (problem === 'event')
      rows.push(record(5, [eventOp({ ...event(4, { type: 'end' }), schemaVersion: 2 })]))
    if (problem === 'row') rows.push(record(5, [{ kind: 'meta', patch: { unknown: true } }]))
    if (problem === 'missing generation') openCommitLog.mockRejectedValue(new Missing())
    if (problem === 'storage error') openCommitLog.mockRejectedValue(new Error('Storage unavailable'))
    if (problem === 'torn tail') {
      const generation = path.join(directory, 'torn.jsonl')
      await writeFile(generation, '{}\n{"partial":')
      openCommitLog.mockImplementation(({ io }) => io.readFile(generation))
    }
    const authorize = vi.fn(() => true)
    const guard = access(authorize)
    const prefix = structuredClone(rows)
    expect(await guard.restricted()).toBe(true)
    await expect(guard.release()).rejects.toThrow()
    expect(rows).toEqual(prefix)
    expect(openCommitLog.mock.calls.map(([, mode]) => mode)).toEqual(['read', 'read'])
    expect(authorize).not.toHaveBeenCalled()
    expect(append).not.toHaveBeenCalled()
  },
)
