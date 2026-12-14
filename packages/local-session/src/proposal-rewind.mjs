import { openGitProposal } from '@ih-neo/git-workspace'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { localFailure, withResource } from './resource.mjs'

// Only an explicit operator action can move a proposal. Hold the existing session writer through
// publication so a turn in another host cannot start from a superseded proposal.
export function operatorProposal(workspace, location, assertWorkspace) {
  async function run(sessionId, write, signal, fn) {
    signal.throwIfAborted()
    await assertWorkspace()
    const loc = location(sessionId)
    return withResource(write ? await loc.writer(true) : await loc.read(), async (log) => {
      const binding = log.header().proposal
      if (!binding) throw localFailure('NO_PROPOSAL', '請選擇已建立的 Git 提案會話。')
      if (write) {
        if (await loc.priorReadOnly(log).restricted())
          throw localFailure('PROPOSAL_WRITES_DISABLED', '請先在原會話明確啟用提案編輯。')
        if (openTextEventHistory(log).inputs.some((i) => i.status === 'started' || i.status === 'queued'))
          throw localFailure('SESSION_BUSY', '請等待目前的提案工作結束後再變更提案。')
      }
      const proposal = await openGitProposal(workspace, binding)
      signal.throwIfAborted()
      return fn(proposal, log)
    })
  }
  return run
}
export function proposalRewind(run) {
  return {
    /** @param {string} sessionId @param {{revision?:string,target?:string}} request @param {AbortSignal} signal
     * @returns {Promise<import('@ih-neo/git-workspace').ProposalRewindPreview>} */
    preview(sessionId, request, signal) {
      return run(sessionId, false, signal, async (p) =>
        p.previewRewind(
          {
            revision: request.revision ?? (await p.status()).revision,
            target: request.target,
          },
          signal,
        ),
      )
    },
    /** @param {string} sessionId @param {import('@ih-neo/git-workspace').ProposalRewindReviewRequest} request @param {AbortSignal} signal
     * @returns {Promise<import('@ih-neo/git-workspace').ProposalRewindReview>} */
    detail(sessionId, request, signal) {
      return run(sessionId, false, signal, (p) => p.reviewRewind(request, signal))
    },
    /** @param {string} sessionId @param {import('@ih-neo/git-workspace').ProposalRewindConfirmation} request @param {AbortSignal} signal
     * @returns {Promise<import('@ih-neo/git-workspace').ProposalRewindReceipt>} */
    apply(sessionId, request, signal) {
      return run(sessionId, true, signal, (p) => p.applyRewind(request, signal))
    },
  }
}
