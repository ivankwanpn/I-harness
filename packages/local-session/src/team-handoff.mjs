import { buildTeamHandoff, parseTeamVerdict } from '@ih-neo/agent-team'
import { sameRoute, routeProof } from './auto-summary-plan.mjs'
import { operatorJobId } from './jobs.mjs'
import { teamDigest, teamOperation, teamChanged, parentCallFor, targetFor } from './team-ledger.mjs'

// A completed job is the only source of handoff text. A model cannot supply
// another child's job id, choose the reviewer, authorize a file or mark approval.
function check(job, row, task) {
  const { spec } = row
  const parentCall = parentCallFor(row, task)
  if (
    !job ||
    job.sessionId !== spec.sessionId ||
    job.birth !== spec.birth ||
    job.operationId !== teamOperation(task) ||
    task.workers.at(-1) !== teamDigest([task.operationId, job.requestDigest]) ||
    job.brief !== task.brief ||
    (spec.revision && job.revision !== spec.revision) ||
    (job.sources?.length ?? 0) !== spec.sources[task.id].length ||
    spec.sources[task.id].some(
      (s, i) =>
        s.path !== job.sources[i].path ||
        s.version !== job.sources[i].version ||
        s.offset !== job.sources[i].offset ||
        s.bytes !== job.sources[i].bytes,
    ) ||
    job.id !== operatorJobId(spec.sessionId, spec.birth, teamOperation(task)) ||
    job.trigger !== (parentCall ? 'approved-tool' : 'operator') ||
    (parentCall ? teamDigest(job.parentCall ?? null) !== teamDigest(parentCall) : job.parentCall !== undefined) ||
    job.kind !== 'review' ||
    (job.purpose === 'coding') !== (task.permission === 'propose') ||
    !sameRoute(routeProof(job), targetFor(row, task).route)
  )
    throw teamChanged()
}
function evidence(job) {
  if (!job.receipt?.sha256) throw teamChanged()
  return teamDigest([job.id, job.receipt.sha256])
}

export async function handoffFor(row, task, jobs) {
  const { spec, state } = row
  const dependencies = []
  for (const id of task.dependsOn) {
    const previous = state.tasks.find((t) => t.id === id)
    if (previous?.status !== 'completed' || !previous.receipt?.evidence) throw teamChanged()
    const job = await jobs.lookup(spec.sessionId, spec.birth, teamOperation(previous))
    check(job, row, previous)
    if (
      job.status !== 'completed' ||
      job.stopRequested ||
      job.lastObservedStatus ||
      evidence(job) !== previous.receipt.evidence
    )
      throw teamChanged()
    let text = job.result.text
    if (previous.permission === 'propose') {
      const proposal = job.result.suggestion
      if (!proposal || !job.result.codingRequest?.edits || job.revision !== spec.revision) throw teamChanged()
      if (task.permission === 'review' && !proposal.files.every((f) => task.files.includes(f)))
        throw teamChanged()
      // The worker sees the proposed replacements against the pinned originals.
      // The private child ref and apply digest stay on this host.
      text = JSON.stringify({
        brief: previous.brief,
        revision: job.revision,
        proposal: proposal.revision,
        files: proposal.files,
        ...(task.permission === 'review' && { edits: job.result.codingRequest.edits }),
      })
    }
    dependencies.push({ id, evidence: previous.receipt.evidence, text })
  }
  return buildTeamHandoff({
    rolePrompt: spec.roles[task.role].promptPrefix,
    permission: task.permission,
    dependencies,
    ...(task.diagnosis && { diagnosis: task.diagnosis }),
  })
}

export function outcomeFor(row, task, job) {
  const event = { type: 'receipt', operationId: task.operationId }
  if (
    !job ||
    !['completed', 'failed', 'stopped', 'incomplete'].includes(job.status) ||
    job.lastObservedStatus
  )
    return { event: { ...event, status: 'unknown' }, issue: 'TEAM_JOB_UNCONFIRMED' }
  check(job, row, task)
  if (job.status !== 'completed' || job.stopRequested) {
    if (job.stopRequested && job.status !== 'stopped')
      return { event: { ...event, status: 'unknown' }, issue: 'TEAM_JOB_UNCONFIRMED' }
    const stopped = job.status === 'stopped'
    return {
      event: { ...event, status: stopped ? 'stopped' : 'failed' },
      issue: job.code ?? (stopped ? 'TEAM_STOPPED' : 'TEAM_CHILD_FAILED'),
    }
  }
  const done = { ...event, status: 'completed', evidence: evidence(job) }
  if (task.permission === 'propose') {
    const files = job.result?.suggestion?.files
    if (
      !files?.length ||
      !job.result.codingRequest?.edits ||
      job.revision !== row.spec.revision ||
      !files.every((path) => task.files.includes(path))
    )
      throw teamChanged()
    return { event: { ...done, proposedFiles: files } }
  }
  if (task.permission === 'review') {
    const ids = task.dependsOn.map((id) => row.state.tasks.find((item) => item.id === id)?.receipt?.evidence)
    let verdict
    try {
      verdict = parseTeamVerdict(job.result?.text, ids)
    } catch {
      return { event: { ...event, status: 'failed' }, issue: 'TEAM_REVIEW_INVALID' }
    }
    if (verdict.verdict === 'reject')
      return { event: { ...done, status: 'rejected' }, issue: 'TEAM_REVIEW_REJECTED' }
    return { event: { ...done, approved: true } }
  }
  if (!job.result?.text?.trim()) return { event: { ...event, status: 'failed' }, issue: 'TEAM_EMPTY_RESULT' }
  return { event: done }
}

export function teamMayApply(rows, job) {
  for (const row of rows) {
    const task = row.state.tasks.find((t) => teamOperation(t) === job.operationId)
    if (!task) continue
    check(job, row, task)
    if (
      task.permission !== 'propose' ||
      task.status !== 'completed' ||
      row.state.phase !== 'completed' ||
      task.receipt.evidence !== evidence(job)
    )
      return false
    const reviews = row.state.tasks.filter((t) => t.permission === 'review' && t.dependsOn.includes(task.id))
    if (row.state.policy.requireReview && !reviews.length) return false
    return reviews.every((r) => r.status === 'completed' && r.receipt?.approved === true)
  }
  return false
}
