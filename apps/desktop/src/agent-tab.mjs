// Navigation identity is independent of display names and of an assignment's
// eventual job id. Only locators are kept in the workbench's local tab list.
const safe = (value) => typeof value === 'string' && value.length > 0 &&
  value.length <= 320 && !/[\x00-\x1f\x7f]/.test(value)

export function agentTab(birth, type, id, team) {
  if (!safe(birth) || !safe(id)) return
  if (type === 'assignment' ? !safe(team) : !['member', 'review', 'task'].includes(type) || team !== undefined) return
  return 'agent:' + JSON.stringify([birth, type, id, ...(team ? [team] : [])])
}

export function agentAnchor(key) {
  if (typeof key !== 'string' || !key.startsWith('agent:') || key.length > 4096) return
  try {
    const [birth, type, id, team] = JSON.parse(key.slice(6))
    if (key === agentTab(birth, type, id, team)) return { birth, type, id, team }
  } catch {}
}
