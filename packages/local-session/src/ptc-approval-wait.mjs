/**
 * Correlate the host's human-approval callback with the exact PTC nested call
 * that is waiting for it. Registration happens only around the real
 * `invokeNestedTool` call for a brokered guest, and the host approval wrapper
 * additionally requires core's trusted `nestedCall` marker. A model-chosen
 * top-level call id that resembles a PTC id can therefore never pause a run.
 */
const active = new Map()

export function registerPtcApprovalWait(nestedCallId, beginPause) {
  active.set(nestedCallId, beginPause)
  return () => {
    if (active.get(nestedCallId) === beginPause) active.delete(nestedCallId)
  }
}

export async function withPtcApprovalWait(nestedCallId, task) {
  const beginPause = typeof nestedCallId === 'string' ? active.get(nestedCallId) : undefined
  if (beginPause === undefined) return await task()
  const release = beginPause()
  try {
    return await task()
  } finally {
    release()
  }
}
