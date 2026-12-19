import { localFailure } from '@ih-neo/local-session'

const stale = () => localFailure('WORKTREE_CHANGED', '工作位置或 Git 狀態已變更，請重新核對。')
const status = new Map([
  ['GIT_REPOSITORY_REQUIRED', 'folder'],
  ['GIT_ROOT_REQUIRED', 'subdirectory'],
  ['GIT_COMMIT_REQUIRED', 'unborn'],
  ['WORKTREE_UNSUPPORTED', 'unsupported'],
  ['WORKTREE_LOCATION', 'location'],
  ['GIT_OUTPUT_TOO_LARGE', 'large'],
])
const fail = (error) => {
  if (error.code === 'WORKTREE_UNCONFIRMED')
    throw localFailure(error.code, '無法確認工作樹是否完整。請先核對下方位置，避免重複建立。')
  if (error.code === 'WORKTREE_CHANGED' || error.code === 'EEXIST') throw stale()
  throw localFailure('WORKTREE_UNAVAILABLE', '無法建立工作樹，請檢查 Git 狀態與目錄權限。')
}

// Only a native navigation operation can take the resulting directory. All
// inputs besides the current view and its single-use preview digest stay local.
export function worktreeRequests(ws, selected, busy) {
  let pending
  return async (kind, id, params) => {
    const preview = kind === 'worktree/preview'
    if (Object.keys(params).some((key) => key !== 'sessionId' && (preview || key !== 'digest')))
      throw stale()
    const current = selected()
    const check = () => {
      if (!current || selected() !== current || current.id !== id || !current.workspaceEdits ||
          current.restrictedTools || current.fileSource?.proposal || current.fileReads.signal.aborted)
        throw stale()
    }
    check()
    await ws.assertWorkspace()
    check()
    const signal = current.fileReads.signal
    if (preview) {
      const ticket = {}
      pending = ticket
      let plan
      try {
        plan = await ws.prepareWorktree(signal)
      } catch (error) {
        check()
        if (pending !== ticket) throw stale()
        return { available: false, reason: status.get(error.code) ?? 'unavailable' }
      }
      check()
      if (pending !== ticket) throw stale()
      const { create, ...data } = plan
      pending = { current, digest: data.digest, create }
      return { available: true, ...data }
    }
    if (kind !== 'worktree/create' || !params.digest || pending?.current !== current ||
        pending.digest !== params.digest) throw stale()
    if (busy(id)) throw localFailure('SESSION_BUSY', '請等對話中的工作結束後再建立工作樹。')
    const { create } = pending
    pending = undefined
    return create(params.digest, signal).catch(fail)
  }
}
