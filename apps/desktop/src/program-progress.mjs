// A dispatch is a transient hint about the latest inner action, never a
// receipt. Keep one slot per outstanding program, including on a live reopen.
// The host and renderer advance those slots from the same committed records.
export function toolProgress(live, { revision, fact }) {
  if (!live || live.inputId !== fact.inputId || live.start !== fact.start) return live
  if (fact.type === 'tool/request') {
    const programs = fact.calls.filter(call => call.name === 'run_code')
      .map(call => ({ request: revision, callId: call.id }))
    const next = { ...live, text: '', phase: 'tool' }
    if (programs.length) next.programs = programs
    else delete next.programs
    return next
  }
  if (!live.programs || fact.type !== 'tool/result') return live
  const programs = live.programs.filter(item => item.request !== fact.request || item.callId !== fact.callId)
  if (programs.length === live.programs.length) return live
  const next = { ...live }
  if (programs.length) next.programs = programs
  else delete next.programs
  return next
}

export function programDispatched(live, { inputId, start, request, callId, index, tool }) {
  if (!live?.programs || live.inputId !== inputId || live.start !== start ||
      !Number.isSafeInteger(index) || index < 1 || !tool || typeof tool !== 'string') return live
  const slot = live.programs.findIndex(item => item.request === request && item.callId === callId)
  if (slot < 0 || index <= (live.programs[slot].index ?? 0)) return live
  return { ...live, programs: live.programs.with(slot, { request, callId, tool, index }) }
}
