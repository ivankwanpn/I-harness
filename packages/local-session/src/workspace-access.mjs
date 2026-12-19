/**
 * Classify the filesystem bound by the journal, independently of the user's
 * approval policy. A restricted preset or snapshot never gives the operator
 * ordinary disk tools. A linked Git worktree is an ordinary directory.
 * @param {{schema?:unknown, workspaceEdits?:unknown, proposal?:unknown, preset?:unknown}|null|undefined} header
 */
export function isWorkspaceSession(header) {
  return header?.schema === 4 && header.workspaceEdits === true &&
    header.proposal === undefined && header.preset === undefined
}
