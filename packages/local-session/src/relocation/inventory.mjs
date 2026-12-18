import path from 'node:path'
import fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { localFailure, withResource } from '../resource.mjs'
import { readTextJournal } from '@ih-neo/commit-log-journal'
import { replayTextHistory } from '@ih-neo/core'
import { completedInputs } from '../completed-inputs.mjs'
import {
  assertRetryPrefix,
  extendRetryUsage,
  readRetryUsage,
  readUsageReceipt,
  usageId,
} from '@ih-neo/model-usage'
import { operatorJobId } from '../jobs.mjs'
import { linkedJobUsage, matchesJobUsage } from './receipt-bindings.mjs'
import { replaySessionGoalV3, transitionSessionGoalV3 } from '@ih-neo/session-goal'

export const digest = (data) => createHash('sha256').update(data).digest('hex')
export const hashFields = (values) => digest(JSON.stringify(values))
export const hex = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
export const fail = (code, message) => {
  throw localFailure(code, message)
}
export async function fileHash(file) {
  const stat = await fs.lstat(file)
  if (!stat.isFile()) fail('TRANSFER_INVALID_FILE', '搬移來源必須是普通檔案。')
  const h = createHash('sha256')
  for await (const bytes of createReadStream(file)) h.update(bytes)
  return h.digest('hex')
}
export async function identity(dir) {
  const folder = await fs.realpath(dir),
    stat = await fs.stat(folder, { bigint: true })
  if (!stat.isDirectory()) fail('TRANSFER_INVALID_DIRECTORY', '需要實體目錄。')
  const name = process.platform === 'win32' ? folder.toLowerCase() : folder
  return { folder, name, key: digest(name), directoryId: digest(stat.dev + ':' + stat.ino) }
}
export const snapshotKinds = new Set([
  'sessions',
  'usage',
  'goals',
  'goals-v3',
  'goal-runs',
  'model-presentation',
  'history-summaries',
])
export const ordinaryUsageKind = 'ih-neo/model-usage'
export const recoveryUsageKind = 'ih-neo/model-usage-recovery'
export const retryUsageKind = 'ih-neo/model-usage-retries'
export const usageKinds = Object.freeze([retryUsageKind, ordinaryUsageKind, recoveryUsageKind])
export function usageLedgerRoot(work, kind) {
  const root = path.join('usage', work.key, work.directoryId)
  if (kind === retryUsageKind) return path.join(root, '.retry-attempts')
  return kind === recoveryUsageKind ? path.join(root, '.context-recovery') : root
}

// The retry log spans both kinds of request. Fold it first, independent of directory order.
export function matchesUsageLedgers(ledgers, sessionId, birth) {
  const pending = new Map()
  return usageKinds.every(
    (kind) => !ledgers.has(kind) || matchesUsageLedger(ledgers.get(kind), kind, sessionId, birth, pending),
  )
}

/** Check that both the header and native receipt rows belong to this physical ledger. */
export function matchesUsageLedger(row, kind, sessionId, birth, pending = new Map()) {
  const h = row.header
  if (h.kind !== kind || h.schema !== 1 || h.sessionId !== sessionId || h.birth !== birth) return false
  const progress = kind === retryUsageKind
  const field = progress ? 'modelRetryUsage' : 'modelUsage'
  const genesis = row.records[0]
  if (genesis?.entries.length || genesis?.ops.length !== 1) return false
  if (progress && !isDeepStrictEqual(h, { kind, schema: 1, sessionId, birth })) return false
  const contextRetry = kind === recoveryUsageKind ? 1 : undefined
  const seen = new Set()
  for (const record of row.records.slice(1)) {
    const op = record.ops[0]
    if (
      record.entries.length ||
      record.ops.length !== 1 ||
      op?.kind !== 'meta' ||
      !op.patch ||
      Object.keys(op.patch).length !== 1 ||
      !Object.hasOwn(op.patch, field)
    )
      return false
    try {
      const raw = op.patch[field]
      const item = progress ? readRetryUsage(raw) : readUsageReceipt(raw)
      if (item.sessionId !== sessionId) return false
      const key = usageId(item)
      if (progress) {
        // Copying keeps the source ops intact. Reject data the retry decoder would strip.
        if (!isDeepStrictEqual(op, { kind: 'meta', patch: { modelRetryUsage: item } })) return false
        pending.set(key, extendRetryUsage(pending.get(key), item))
        continue
      }
      if (item.outcome === 'retry-pending' || item.contextRetry !== contextRetry || seen.has(key))
        return false
      if (pending.has(key)) assertRetryPrefix(pending.get(key), raw)
      seen.add(key)
    } catch {
      return false
    }
  }
  return true
}

export async function filesIn(dir, relative = '') {
  const files = []
  for (const e of await fs.readdir(path.join(dir, relative), { withFileTypes: true })) {
    const name = path.join(relative, e.name)
    if (e.name === '.i-harness-locks') continue
    if (e.isDirectory()) files.push(...(await filesIn(dir, name)))
    else if (e.isFile()) files.push(name)
    else fail('TRANSFER_UNSUPPORTED_ENTRY', '來源含無法按原樣核對的檔案類型。')
  }
  return files
}
/**
 * A v3 goal journal is a meta-only feature journal at
 * goals-v3/<workspaceKey>/<directoryId>/<birth>/ holding canonical v3 events.
 * Validate the exact header and every row with the same rules as the durable
 * store before archiving or publishing it as a supported state row.
 */
function matchesGoalV3(row, sessionId, birth) {
  if (
    !isDeepStrictEqual(row.header, {
      kind: 'ih-neo/session-goal-v3',
      schema: 1,
      sessionId,
      birth,
    })
  )
    return false
  const events = []
  for (const record of row.records.slice(1)) {
    const op = record.ops[0]
    if (
      record.entries.length !== 0 ||
      record.ops.length !== 1 ||
      op?.kind !== 'meta' ||
      !op.patch ||
      typeof op.patch !== 'object' ||
      Array.isArray(op.patch) ||
      Object.keys(op.patch).length !== 1 ||
      !Object.hasOwn(op.patch, 'value')
    )
      return false
    events.push(op.patch.value)
  }
  try {
    let state = replaySessionGoalV3(sessionId)
    const replayed = replaySessionGoalV3(sessionId, events)
    for (let index = 0; index < events.length; index++) {
      const event = events[index]
      if (!event || typeof event !== 'object' || Array.isArray(event)) return false
      const next = transitionSessionGoalV3(state, event.command)
      if (
        next.kind !== 'applied' ||
        next.event.seq !== index + 1 ||
        !isDeepStrictEqual(next.event, event)
      )
        return false
      state = next.state
    }
    return isDeepStrictEqual(state.goal, replayed.goal)
  } catch {
    return false
  }
}
export async function collectSnapshot({ storage, home, work, sessionId, lockRoot }) {
  const mainRel = path.join(
    'sessions',
    work.key,
    sessionId,
    'session.v' + storage.COMMIT_LOG_GENERATION + '.jsonl',
  )
  const descriptors = await filesIn(home)
  if (!descriptors.includes(mainRel))
    fail('TRANSFER_SESSION_NOT_FOUND', '這份快照不含指定工作區與會話的原始日誌。')
  const read = async (rel) => {
    const file = path.join(home, rel),
      id = path.basename(path.dirname(file)),
      root = path.dirname(path.dirname(file)),
      locator = { root, sessionId: id, lockRoot }
    const sha256 = await fileHash(file)
    const value = await withResource(await storage.openCommitLog(locator, 'read'), (log) => ({
      header: log.header(),
      records: log.records(),
      ...(rel === mainRel && { facts: readTextJournal(log) }),
    }))
    if ((await fileHash(file)) !== sha256) fail('TRANSFER_SOURCE_CHANGED', '讀取期間來源已變動。')
    return { file, rel, id, root, locator, sha256, ...value }
  }
  const main = await read(mainRel),
    h = main.header,
    birth = main.records[0].digest,
    last = main.records.at(-1)
  if (
    h.kind !== 'ih-neo/text-session' ||
    ![2, 3, 4].includes(h.schema) ||
    h.sessionId !== sessionId ||
    h.directoryId !== work.directoryId ||
    h.workspace !== work.name ||
    Object.hasOwn(h, 'fork') ||
    !h.proposal
  )
    fail('TRANSFER_UNSUPPORTED_SESSION', '此搬移入口適用於具 Git 提案的原生 Neo 根會話。')
  const state = replayTextHistory(main.facts)
  const pending = new Set(),
    refs = new Map(),
    inputs = new Set()
  for (const { fact: f } of main.facts) {
    if (f.type === 'input/admitted') {
      pending.add(f.inputId)
      inputs.add(f.inputId)
    }
    if (f.type === 'input/admitted' || f.type === 'tool/result') {
      for (const im of f.images ?? []) {
        if (!hex(im.sha256)) fail('TRANSFER_INVALID_IMAGE', '圖片引用格式不符。')
        refs.set(im.sha256, im)
      }
    }
    if (['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted', 'input/cancelled'].includes(f.type))
      pending.delete(f.inputId)
  }
  if (pending.size || state.live || state.pending?.length)
    fail('TRANSFER_ACTIVE_SESSION', '請在送出中的回合結束後再搬移。')
  const rows = [],
    usageLedgers = new Map(),
    blobs = [],
    inputLocators = new Set([...inputs].map((input) => hashFields([sessionId, birth, input])))
  for (const rel of descriptors) {
    if (rel === mainRel) continue
    const parts = rel.split(path.sep),
      [area, key] = parts
    if (!snapshotKinds.has(area) || key !== work.key)
      fail(
        'TRANSFER_UNSUPPORTED_SCOPE',
        '需要只包含指定 Neo 會話的快照。其他工作區、設定與權限資料不會複製。',
      )
    if (
      area === 'sessions' &&
      parts[2] === '.images' &&
      parts[3] === work.directoryId &&
      parts[4] === digest(sessionId) &&
      parts.length === 6
    ) {
      const sum = parts[5].replace(/\.bin$/, '')
      if (!refs.has(sum) || parts[5] !== sum + '.bin')
        fail('TRANSFER_UNKNOWN_IMAGE', '來源有未被此會話引用的附件。')
      blobs.push({ sum, file: path.join(home, rel), rel })
      continue
    }
    if (parts.at(-1) !== 'session.v' + storage.COMMIT_LOG_GENERATION + '.jsonl')
      fail('TRANSFER_UNSUPPORTED_STATE', '快照有尚未支援的檔案，已保留原檔。')
    const id = parts.at(-2)
    const usageKind =
      area === 'usage' &&
      usageKinds.find((kind) => path.join(...parts.slice(0, -2)) === usageLedgerRoot(work, kind))
    if (area === 'sessions') {
      if (
        parts.length !== 8 ||
        parts[2] !== '.jobs' ||
        parts[3] !== work.directoryId ||
        parts[4] !== digest(sessionId) ||
        parts[5] !== 'models' ||
        !hex(id)
      )
        fail('TRANSFER_UNSUPPORTED_STATE', '此會話包含尚未支援的工作或其他會話。')
    } else if (
      parts[2] !== work.directoryId ||
      !(
        (usageKind && id === hashFields([sessionId, birth])) ||
        (area === 'goals' && parts.length === 5 && id === birth) ||
        (area === 'goals-v3' && parts.length === 5 && id === birth) ||
        (area === 'goal-runs' && parts.length === 5 && hex(id)) ||
        (area === 'model-presentation' && parts.length === 5 && inputLocators.has(id)) ||
        (area === 'history-summaries' &&
          parts.length === 7 &&
          parts[3] === 'automatic' &&
          parts[4] === birth &&
          id === hashFields([sessionId, birth])) ||
        (area === 'history-summaries' &&
          parts.length === 6 &&
          parts[3] === birth &&
          (hex(id) || id === 'selection'))
      )
    )
      fail('TRANSFER_UNSUPPORTED_STATE', '台帳位置不屬於指定會話，未進行搬移。')
    const row = await read(rel),
      header = row.header
    if (area === 'sessions') {
      const o = header.origin,
        e = row.records.at(-1).ops[0]?.patch?.neoJob
      if (
        header.kind !== 'ih-neo/background-job' ||
        !['summary', 'review'].includes(o?.kind) ||
        o.birth !== birth ||
        o.sessionId !== sessionId ||
        header.id !== id ||
        operatorJobId(sessionId, birth, o.operationId) !== id ||
        e?.type !== 'settled' ||
        !['completed', 'failed', 'stopped'].includes(e.status)
      )
        fail('TRANSFER_ACTIVE_JOB', '只搬移身分可核對且已結束的模型工作。')
      if (!matchesJobUsage(row)) fail('TRANSFER_STATE_MISMATCH', '背景用量與原始模型工作或重試紀錄不符。')
    } else if (usageKind) {
      usageLedgers.set(usageKind, row)
    } else {
      const allowed = {
        goals: ['session-goal'],
        'goals-v3': ['session-goal-v3'],
        'goal-runs': ['goal-run'],
        'model-presentation': ['model-presentation'],
        'history-summaries': ['history-summary', 'summary-selection', 'auto-summary-control'],
      }
      if (
        header.sessionId !== sessionId ||
        header.birth !== birth ||
        !allowed[area].includes(header.kind.replace(/^ih-neo\//, ''))
      )
        fail('TRANSFER_STATE_MISMATCH', '台帳身分與這個會話不符。')
      if (header.kind === 'ih-neo/auto-summary-control') {
        const state =
          row.records.length > 1
            ? row.records.at(-1).ops[0]?.patch?.value
            : { pending: null, enabled: false, policyVersion: 0 }
        if (
          parts[3] !== 'automatic' ||
          !state ||
          typeof state.enabled !== 'boolean' ||
          !Number.isSafeInteger(state.policyVersion) ||
          state.pending !== null
        )
          fail('TRANSFER_ACTIVE_JOB', '自動摘要仍在交接或無法核對，請先核對原工作再搬移。')
      } else if (parts[3] === 'automatic') fail('TRANSFER_STATE_MISMATCH', '無法核對原自動摘要設定。')
      if (area === 'goals-v3' && !matchesGoalV3(row, sessionId, birth))
        fail('TRANSFER_STATE_MISMATCH', '目標 v3 日誌與這個會話或規範列不符。')
      if (area === 'goal-runs') {
        const e = row.records.at(-1).ops[0]?.patch?.goalRun
        if (
          hashFields([header.workspace, sessionId, birth]) !== id ||
          e?.type !== 'phase' ||
          !['complete', 'abandoned', 'stopped', 'cancelled'].includes(e.phase)
        )
          fail('TRANSFER_ACTIVE_GOAL', '未結束的自主目標不能隨搬移取得新工作區的執行權。')
      }
      if (area === 'model-presentation' && id !== hashFields([sessionId, birth, header.inputId]))
        fail('TRANSFER_STATE_MISMATCH', '顯示紀錄的輸入無法核對。')
    }
    rows.push(row)
  }
  if (!linkedJobUsage(rows) || !matchesUsageLedgers(usageLedgers, sessionId, birth))
    fail('TRANSFER_STATE_MISMATCH', '用量台帳與這個會話或實際呼叫不符。')
  return {
    main,
    rows,
    blobs,
    refs,
    birth,
    descriptors: descriptors.toSorted(),
    head: last.digest,
    turns: completedInputs(main.facts),
    inputs: inputs.size,
  }
}
