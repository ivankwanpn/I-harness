import { createHash } from 'node:crypto'
import { prepareWorkspaceRestore } from '@ih-neo/workspace-tools'
import { featureJournal } from './feature-journal.mjs'
import { localFailure, withResource } from './resource.mjs'
import { canRestoreStep, inversePreview, workspaceTurnEdits } from './workspace-turn-changes.mjs'
import { isWorkspaceSession } from './workspace-access.mjs'

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const id = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const changed = () => localFailure('RESTORE_FILE_CHANGED', '檔案已變更，為保留後續修改，本次沒有復原。')
const invalid = () => localFailure('INVALID_RESTORE', '請重新選取要復原的檔案。')
const already = () => localFailure('ALREADY_RESTORED', '這個檔案的本回合編輯已經復原。')
const uncertain = () => localFailure('RESTORE_UNCONFIRMED', '無法確認復原結果。請先核對工作目錄，避免重複操作。')
const unsupported = () => localFailure('RESTORE_UNAVAILABLE', '紀錄不足以安全復原這份檔案。')

function validate(request, write) {
  const keys = ['birth', 'inputId', 'start', 'path', 'version']
  if (write) keys.push('digest')
  if (!request || Object.keys(request).length !== keys.length ||
      !keys.every((k) => Object.hasOwn(request, k)) ||
      !id(request.birth) || !id(request.version) || (write && !id(request.digest)) ||
      !Number.isSafeInteger(request.start) || request.start < 1 ||
      typeof request.inputId !== 'string' || !request.inputId ||
      typeof request.path !== 'string' || !request.path) throw invalid()
}

function mapFailure(error) {
  if (['ENOENT', 'ENOTDIR', 'FILE_NOT_FOUND', 'FILE_CHANGED'].includes(error?.code)) return changed()
  if (error?.code === 'NO_CHANGE') return localFailure('NO_CHANGE', '檔案內容與修改前相同。')
  if (error?.code === 'FILE_BUSY') return localFailure('FILE_BUSY', '檔案正由其他工作修改，請稍後再試。')
  return localFailure('RESTORE_UNAVAILABLE', '無法安全復原這份檔案，請檢查路徑與寫入權限。')
}

// The only accepted input is a pointer into an existing session. Source,
// replacement and versions all come from committed direct or nested tool receipts.
export function workspaceRestores({ storage, root, location, assertWorkspace, workspace, identity }) {
  function ledger(sessionId, birth) {
    const header = { kind: 'ih-neo/workspace-restores', schema: 1, sessionId, birth }
    return featureJournal(storage, root, hash(header), header)
  }
  function contains(rows, payload, request) {
    const files = new Set()
    for (const row of rows) {
      const entry = payload(row)
      if (!entry || !id(entry.digest) || !id(entry.version) ||
          !['remove', 'restore'].includes(entry.action) || typeof entry.path !== 'string') throw unsupported()
      if (entry.start === request.start && entry.inputId === request.inputId && entry.version === request.version)
        files.add(entry.path)
    }
    return files
  }
  function completed(request) {
    return ledger(request.sessionId, request.birth).read((rows, payload) => contains(rows, payload, request))
  }
  async function run(sessionId, query, write, signal) {
    validate(query, write)
    const request = { ...query, sessionId }
    const { path, start, inputId, birth, version } = request
    const journal = ledger(sessionId, birth)
    const loc = location(sessionId)
    await assertWorkspace()
    signal.throwIfAborted()
    let dispatched = false
    try {
      return await withResource(write ? await loc.writer(true) : await loc.read(), async (log) => {
        if (!isWorkspaceSession(log.header()) || log.records()[0]?.digest !== birth ||
            await loc.priorReadOnly(log).restricted()) throw invalid()
        const turn = await workspaceTurnEdits(log, request, false, signal)
        if (turn.version !== version) throw invalid()
        if (turn.history.inputs.some((input) => ['started', 'queued'].includes(input.status)))
          throw localFailure('SESSION_BUSY', '請等對話中的工作結束後再復原。')
        const steps = turn.steps.filter((step) => step.path === path)
        if (!steps.length || !steps.every(canRestoreStep)) throw unsupported()
        if ((await completed(request)).has(path)) throw already()
        const plan = await prepareWorkspaceRestore(workspace, identity, path, steps, signal).catch((error) => {
          signal.throwIfAborted()
          throw mapFailure(error)
        })
        const digest = hash(['workspace-restore/1', sessionId, birth, start, inputId, version, path, plan.digest])
        const { action, currentBytes, restoredBytes } = plan
        const preview = inversePreview(steps, path)
        if (!write) return { ...preview, digest, path, action, currentBytes, restoredBytes, edits: steps.length }
        if (query.digest !== digest || preview.truncated) throw invalid()
        // Own the writer and local receipt stream before touching disk. If
        // receipt publication fails, surface uncertainty and do not replay.
        await journal.change(async (rows, payload) => {
          if (contains(rows, payload, request).has(path)) throw already()
          await assertWorkspace()
          signal.throwIfAborted()
          dispatched = true
          const result = await plan.apply(plan.digest, signal)
          if (result.errorCode) {
            if (result.outcomeUnknown) throw uncertain()
            dispatched = false
            throw mapFailure({ code: result.errorCode })
          }
          return { start, inputId, path, version, digest, action }
        })
        return { path, digest, action, restored: true }
      })
    } catch (error) {
      if (dispatched) throw uncertain()
      throw error
    }
  }
  return {
    completed,
    preview: (sessionId, query, signal) => run(sessionId, query, false, signal),
    apply: (sessionId, query, signal) => run(sessionId, query, true, signal),
  }
}
