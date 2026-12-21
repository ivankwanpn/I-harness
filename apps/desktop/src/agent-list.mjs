import { agentTab } from './agent-tab.mjs'
import { roleName, roles } from './team-labels.mjs'

// Live agents can edit or execute approved checks. The separate proposal
// roles retain their existing task-oriented labels.
const liveRoles = {
  architect: '架構師', implementer: '開發工程師', test_engineer: '測試工程師',
  reviewer: '審查員', diagnostician: '診斷工程師',
}

// Project the same row in both floating lists. Building the list is passive.
// An unstarted assignment and its running/completed job share the same tab.
export function listedAgents(view, data) {
  if (!view?.birth) return []
  const rows = []
  const assigned = new Set()
  const birth = view.birth
  if (data?.birth === birth && data.sessionId === view.sessionId) {
    for (const member of data.members ?? []) {
      const key = agentTab(birth, 'member', member.id)
      if (!key) continue
      const role = Object.hasOwn(liveRoles, member.role) ? liveRoles[member.role] : member.role
      rows.push({
        key, name: member.name || role, role, member, description: member.description,
        selection: member.selection,
        reported: member.status === 'idle' && member.lastReceipt?.status === 'completed' && !!member.lastReceipt.summary,
        status: member.status === 'idle' ? (member.lastReceipt?.status ?? 'idle') : member.status,
      })
    }
    for (const team of data.teams ?? []) {
      if (team.birth !== birth) continue
      for (const task of team.tasks ?? []) {
        if (task.jobId) assigned.add(task.jobId)
        const key = agentTab(birth, 'assignment', task.operationId || task.id, team.id)
        if (!key) continue
        rows.push({
          key, team, task, name: roleName(team, task.role), description: task.brief,
          selection: task.selection ?? team.roles?.[task.role]?.selection,
          status: team.phase === 'active' && !team.running && task.status === 'claimed' ? 'unknown' : task.status,
        })
      }
    }
  }
  for (const job of view.jobs ?? []) {
    if (job.kind !== 'review' || !['operator', 'approved-tool'].includes(job.trigger) ||
        assigned.has(job.id) || job.operationId?.startsWith('team-v1-')) continue
    const key = agentTab(birth, 'review', job.id)
    if (key) rows.push({
      key, job, name: job.title || roles.reviewer, selection: job.binding, status: job.status,
      description: job.brief, role: roles.reviewer,
    })
  }
  return rows
}
