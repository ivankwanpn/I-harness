// The parent kills this disposable process at a real commit boundary. No product fault switch is installed.
import path from 'node:path'
import { openGitProposal } from '@ih-neo/git-workspace'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { workspaceDeliveries } from '../packages/local-session/src/deliveries.mjs'

const [workspace, home, id, cut] = process.argv.slice(2),
  ws = await localWorkspace(workspace, { home, runtime: process.env.IH_AUDIT_GATEWAY })
const native = await ws.load('session-commit-log')
async function pause() {
  process.on('message', () => {})
  process.send({ cut })
  await new Promise(() => {})
}
function intercept(log) {
  if (log.mode !== 'write') return log
  return {
    ...log,
    async append(input) {
      const state = input.ops?.find((op) => op.kind === 'meta')?.patch?.['delivery:' + id]
      if (state?.phase === 'settled' && cut === 'after-worktree') await pause()
      const record = await log.append(input)
      if (state?.phase === 'issued' && cut === 'before-worktree') await pause()
      return record
    },
  }
}
const storage = {
  ...native,
  openCommitLog: async (...args) => intercept(await native.openCommitLog(...args)),
  createCommitLog: async (...args) => intercept(await native.createCommitLog(...args)),
}
const svc = workspaceDeliveries({
  storage,
  root: path.join(ws.root, '.deliveries', ws.directoryId),
  directoryId: ws.directoryId,
  async source(sessionId) {
    return withResource(await ws.location(sessionId).read(), (log) =>
      openGitProposal(workspace, log.header().proposal),
    )
  },
})
await svc.confirm('patch', { all: true, confirm: id })
throw Error('Cut was never reached')
