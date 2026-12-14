import { mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { localFailure, withResource } from './resource.mjs'

const checkedId = (id) => {
  if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id))
    throw localFailure('INVALID_DELIVERY_ID', '請使用預覽或收據中的完整識別碼。')
  return id
}
const key = (id) => 'delivery:' + id
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
function find(log, sessionId, id, project) {
  if (id !== undefined) checkedId(id)
  const records = log.records()
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]
    for (const op of record.ops) {
      if (op.kind !== 'meta') continue
      for (const [name, row] of Object.entries(op.patch)) {
        if (
          !name.startsWith('delivery:') ||
          (id !== undefined && name !== key(id)) ||
          row?.sessionId !== sessionId ||
          row?.projectScope !== project?.projectScope ||
          row?.sourceId !== project?.sourceId
        )
          continue
        if (
          name !== key(row.id) ||
          (project && !project.matches(row)) ||
          !Array.isArray(row.files) ||
          !['issued', 'settled'].includes(row.phase) ||
          (row.status === 'applied' &&
            (row.phase !== 'settled' ||
              row.nativeExit !== 0 ||
              row.contextPreserved !== true ||
              row.observations?.length !== row.files.length ||
              !row.observations?.every((r) => r.state === 'matches-result')))
        )
          throw localFailure('DELIVERY_RECEIPT_INVALID', '套用結果與原始提交不符。')
        return { ...row, receipt: { sequence: record.seq, at: record.at, sha256: record.digest } }
      }
    }
  }
}
/** A separate workspace writer serializes human deliveries across Desktop and CLI. Reading a receipt issues no work. */
export function workspaceDeliveries({ storage, root, directoryId, source, project = undefined }) {
  const header = { kind: 'ih-neo/worktree-deliveries', version: 1, directoryId }
  const check = (h) => {
    if (h.kind !== header.kind || h.version !== 1 || h.directoryId !== directoryId)
      throw localFailure('DELIVERY_STORE_MISMATCH', '套用紀錄的工作區身分不符。')
  }
  const options = {
    root,
    sessionId: 'worktree',
    lease: { deadlineMs: 10000 },
    preflightWrite: (view) => check(view.header),
  }
  async function read(task) {
    let log
    try {
      log = await storage.openCommitLog(options, 'read')
    } catch (e) {
      if (e instanceof storage.CommitLogNotFoundError) return
      throw e
    }
    return withResource(log, (l) => {
      check(l.header())
      return task(l)
    })
  }
  async function writer() {
    await mkdir(root, { recursive: true })
    const existing = await read(() => true)
    if (!existing) {
      try {
        return await storage.createCommitLog(options, { header })
      } catch (e) {
        if (!(e instanceof storage.CommitLogConflictError)) throw e
      }
    }
    const log = await storage.openCommitLog(options, 'write')
    try {
      check(log.header())
      return log
    } catch (e) {
      return withResource(log, () => {
        throw e
      })
    }
  }
  async function get(sessionId, id, observe = false) {
    if (id !== undefined) checkedId(id)
    // Only project sources require live admission even for an offline receipt.
    const admitted = project && (await source(sessionId))
    const saved = await read((log) => find(log, sessionId, id, project))
    if (!saved || !observe) return saved ?? null
    try {
      const proposal = admitted ?? (await source(sessionId))
      const status = await proposal.status()
      if (status.ref !== saved.ref) throw localFailure('DELIVERY_STORE_MISMATCH', '此會話的提案已替換。')
      return { ...saved, current: await proposal.observeDelivery(saved.files) }
    } catch (e) {
      return { ...saved, observationCode: e.code ?? 'DELIVERY_OBSERVATION_FAILED' }
    }
  }
  async function planFor(sessionId, args, signal) {
    const proposal = await source(sessionId)
    const version = args.version ?? (await proposal.review({}, signal)).version
    const plan = await proposal.prepareDelivery({ version, paths: args.paths, all: args.all }, signal)
    if (project && !project.matches(plan.summary))
      return withResource(plan, () => {
        throw localFailure('DELIVERY_STORE_MISMATCH', '預覽的儲存庫或提案與所選來源不符。')
      })
    const identity = [directoryId, sessionId, plan.summary.id]
    if (project) identity.push(project.projectScope)
    return {
      ...plan,
      summary: {
        ...plan.summary,
        ...(project && {
          sourceId: project.sourceId,
          projectScope: project.projectScope,
          all: args.all === true,
        }),
        id: digest(JSON.stringify(identity)),
      },
    }
  }
  function sameSelection(saved, args) {
    if (
      (args.version && args.version !== saved.version) ||
      (args.paths &&
        JSON.stringify([...args.paths].sort()) !== JSON.stringify(saved.files.map((f) => f.path))) ||
      (args.all && !saved.all)
    )
      throw localFailure('DELIVERY_SELECTION_MISMATCH', '確認碼與選取的檔案或提案版本不符。')
  }
  return {
    get,
    prepare: planFor,
    async preview(sessionId, args, signal) {
      const plan = await planFor(sessionId, args, signal)
      return withResource(plan, async () => {
        const summary = plan.summary
        if (args.expected && args.expected !== summary.id)
          throw localFailure('DELIVERY_TARGET_CHANGED', '工作檔已改變，請重新預覽。')
        const file = args.detail ?? summary.files.find((f) => f.state === 'ready')?.path
        return { ...summary, ...(file && { detail: { path: file, diff: await plan.diff(file, signal) } }) }
      })
    },
    async confirm(sessionId, args, signal, prepared) {
      const id = checkedId(args.confirm),
        known = await get(sessionId, id)
      if (project && prepared) sameSelection(prepared.summary, args)
      if (known) sameSelection(known, args)
      if (known?.status === 'applied') return { ...known, replayed: true }
      let plan
      try {
        plan = prepared ?? (await planFor(sessionId, args, signal))
      } catch (e) {
        if (known && !signal?.aborted) return { ...(await get(sessionId, id, true)), replayed: true }
        throw e
      }
      const publish = async () => {
        if (
          plan.summary.projectScope !== project?.projectScope ||
          plan.summary.id !== id ||
          !plan.summary.canApply
        ) {
          const previous = await get(sessionId, id, true)
          if (previous) {
            sameSelection(previous, args)
            return { ...previous, replayed: true }
          }
          throw localFailure('DELIVERY_TARGET_CHANGED', '確認碼的來源或工作檔已改變，請重新預覽。')
        }
        const owned = await writer().catch((cause) => {
          if (cause.name === 'SessionLockConflictError')
            throw Object.assign(
              localFailure('DELIVERY_BUSY', '這個工作區正在結算另一筆套用。請先核對收據。'),
              { cause },
            )
          throw cause
        })
        return withResource(owned, async (log) => {
          if (project) await source(sessionId)
          const prior = find(log, sessionId, id, project)
          if (prior) sameSelection(prior, args)
          if (prior?.status === 'applied') return { ...prior, replayed: true }
          const row = {
            ...plan.summary,
            sessionId,
            all: args.all === true,
            attempt: (prior?.attempt ?? 0) + 1,
          }
          const outcome = await plan.publish(async (originals) => {
            const ops = []
            for (const image of originals) {
              const side = await log.writeSidecar(image.bytes)
              const expected = row.files.find((f) => f.path === image.path)?.before
              if (!expected || side.digest !== expected.sha256 || side.bytes !== expected.bytes)
                throw localFailure('DELIVERY_BACKUP_MISMATCH', '原工作檔保存收據不符。')
              ops.push({ kind: 'doc', key: id + ':before:' + digest(image.path), side })
            }
            signal?.throwIfAborted()
            ops.push({
              kind: 'meta',
              patch: { [key(id)]: { ...row, phase: 'issued', status: 'unconfirmed' } },
            })
            try {
              await log.append({ ops })
            } catch (cause) {
              throw Object.assign(
                localFailure(
                  'DELIVERY_PREPARE_UNCONFIRMED',
                  '未能核對原檔的保存收據，工作區寫入尚未派發。套用識別碼 ' + id,
                ),
                { cause },
              )
            }
            // The lease and original-file backup can both outlive the source grant.
            if (project) await source(sessionId)
          }, signal)
          const settled = { ...row, phase: 'settled', ...outcome }
          // JSON omits optional diagnostics. Native storage accepts only JSON-owned fields.
          const stored = JSON.parse(JSON.stringify(settled))
          try {
            await log.append({ ops: [{ kind: 'meta', patch: { [key(id)]: stored } }] })
          } catch (e) {
            throw Object.assign(
              localFailure('DELIVERY_RECEIPT_UNCONFIRMED', '工作區結果尚待核對，請查看套用收據 ' + id),
              { cause: e },
            )
          }
          return find(log, sessionId, id, project)
        })
      }
      if (prepared) return publish()
      let observed
      try {
        return await withResource(plan, async () => {
          observed = await publish()
          return observed
        })
      } catch (error) {
        if (observed) return { ...observed, cleanupCode: 'DELIVERY_TEMP_CLEANUP_FAILED' }
        throw error
      }
    },
    async original(sessionId, id, file) {
      checkedId(id)
      if (project) await source(sessionId)
      const bytes = await read(async (log) => {
        const saved = find(log, sessionId, id, project),
          entry = saved?.files.find((f) => f.path === file && f.state === 'ready')
        if (!entry?.before)
          throw localFailure('DELIVERY_ORIGINAL_UNAVAILABLE', '這份收據沒有該路徑的原檔內容。')
        const bound = log.view().documents.get(id + ':before:' + digest(file))
        if (bound?.digest !== entry.before.sha256 || bound.bytes !== entry.before.bytes)
          throw localFailure('DELIVERY_BACKUP_MISMATCH', '這份原檔副本未綁定到所選路徑與套用收據。')
        const bytes = Buffer.from(await log.readSidecar(entry.before.sha256))
        if (bytes.length !== entry.before.bytes || digest(bytes) !== entry.before.sha256)
          throw localFailure('DELIVERY_BACKUP_MISMATCH', '原工作檔的位元組與收據不符。')
        return bytes
      })
      if (!bytes) throw localFailure('DELIVERY_ORIGINAL_UNAVAILABLE', '找不到該套用收據。')
      return bytes
    },
  }
}
