import path from 'node:path'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { replaySessionPlan, transitionSessionPlan, isSessionPlanReadOnly } from '@ih-neo/session-plan'
import { localFailure, withResource } from './resource.mjs'

const invalid = () => localFailure('LEGACY_PLAN_INVALID', '無法核對歷史計畫紀錄。')

const strictJournalIo = {
  ...fs,
  async readFile(file) {
    const bytes = await fs.readFile(file)
    // The commit log normally ignores or repairs a torn tail. Keep it intact and stay restricted.
    if (bytes.at(-1) !== 0x0a) throw invalid()
    return bytes
  },
  // The writer may collect orphaned sidecars on open. Preserve the legacy files.
  async rm() {},
}

function planEvent(row) {
  const [op] = row.ops
  if (
    row.entries.length ||
    row.ops.length !== 1 ||
    op?.kind !== 'meta' ||
    Object.keys(op.patch ?? {}).length !== 1 ||
    !Object.hasOwn(op.patch, 'value')
  )
    throw invalid()
  return op.patch.value
}

/**
 * The host supplies an authorizer that returns true only for the operator's explicit
 * choice to allow Git proposal edits in this session. A release only changes the legacy ledger.
 * @param {() => boolean | Promise<boolean>} [authorize]
 */
export function legacyPlanAccess(storage, root, id, birth, authorize) {
  if (typeof id !== 'string' || !id.trim() || typeof birth !== 'string' || !/^[0-9a-f]{64}$/.test(birth))
    throw invalid()
  const directory = path.join(root, birth)
  const header = { kind: 'ih-neo/session-plan', schema: 1, sessionId: id, birth }
  const checkHeader = (actual) => {
    if (!isDeepStrictEqual(actual, header)) throw invalid()
  }
  const options = {
    root: directory,
    sessionId: 'plan',
    io: strictJournalIo,
    lease: { deadlineMs: 1500 },
    preflightWrite: (view) => checkHeader(view.header),
  }

  async function read() {
    // New sessions have no birth directory in the legacy plan store.
    let metadata
    try {
      metadata = await fs.lstat(directory)
    } catch (cause) {
      if (cause.code === 'ENOENT') return
      throw cause
    }
    if (!metadata.isDirectory()) throw invalid()
    return withResource(await storage.openCommitLog(options, 'read'), (log) => {
      checkHeader(log.header())
      const [genesis, ...rows] = log.records()
      if (genesis?.entries.length !== 0 || genesis.ops.length !== 1 || genesis.ops[0]?.kind !== 'header')
        throw invalid()
      checkHeader(genesis.ops[0].value)
      return { state: replaySessionPlan(id, rows.map(planEvent)), tail: rows.at(-1) ?? genesis }
    })
  }

  async function restricted() {
    try {
      const snapshot = await read()
      return snapshot ? isSessionPlanReadOnly(snapshot.state) : false
    } catch {
      return true
    }
  }

  async function assertAuthorized() {
    if ((await authorize?.()) !== true)
      throw localFailure('LEGACY_PLAN_RELEASE_DENIED', '請先由操作員選擇「允許編輯 Git 提案」。')
  }

  async function release() {
    const snapshot = await read()
    if (!snapshot || !isSessionPlanReadOnly(snapshot.state)) return false
    await assertAuthorized()
    const next = transitionSessionPlan(snapshot.state, {
      type: 'abandon',
      actor: 'operator',
      sessionId: id,
      operationId: 'legacy-release-' + randomUUID(),
      expectedVersion: snapshot.state.version,
    })
    if (next.kind !== 'applied') throw invalid()
    const { tail } = snapshot
    return withResource(await storage.openCommitLog(options, 'write'), async (log) => {
      checkHeader(log.header())
      await assertAuthorized()
      await log.append(({ lastRecord }) => {
        if (lastRecord.seq !== tail.seq || lastRecord.digest !== tail.digest)
          throw localFailure('LEGACY_PLAN_CHANGED', '歷史計畫紀錄已變更，請重新確認。')
        return { ops: [{ kind: 'meta', patch: { value: next.event } }] }
      })
      return true
    })
  }

  return { restricted, release }
}
