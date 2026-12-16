const running = new Set(['accepted', 'preparing', 'running', 'output', 'draining'])

/**
 * Describe an in-progress context compaction for the conversation display.
 * A manual `/compact` is foreground even before its summary job is published;
 * other summary jobs keep running beside the conversation as background work.
 */
export function compactionStatus(jobs, manual = false, manualModel) {
  const active = (jobs ?? []).filter(
    (job) => job?.kind === 'summary' && running.has(job.status),
  )
  if (!manual && !active.length) return null
  const job =
    active.find((candidate) => candidate.trigger === 'operator') ??
    (manual ? undefined : active[0])
  const model = job?.binding?.model ?? (manual ? manualModel : undefined)
  return {
    background: !manual,
    ...(model ? { model } : {}),
    ...(active.some((candidate) => candidate.stopRequested) ? { stopping: true } : {}),
  }
}
