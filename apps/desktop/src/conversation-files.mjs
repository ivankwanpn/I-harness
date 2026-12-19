// One conversation UI, one actual file source. A proposal ref, if explicitly
// bound by a host, identifies an isolated Git tree. It never grants disk access.
// "writable" on the wire covers only the proposal. Ordinary work on disk has a
// separate, per-call approval path. Never infer one from absence of the other.
export function conversationFiles(view) {
  const snapshot = !!view?.proposal || view?.fileSourceKind === 'proposal'
  const editDirectory = !snapshot && view?.workspaceEdits === true && !view.priorReadOnly
  const editSnapshot = snapshot && view?.writable === true && !view.priorReadOnly
  return {
    snapshot,
    editDirectory,
    editSnapshot,
    // The wire value pins the intended write destination across delivery
    // retries. A journal and the host's approval policy still have final say.
    writeTarget: editDirectory ? 'workspace' : editSnapshot ? 'proposal' : 'read',
  }
}
