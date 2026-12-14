/** A scheduled summary is linked to an already completed input, without inventing a model tool call. */
export function jobParentInput(job) {
  return job?.trigger === 'automatic-summary' ? job.autoTurn?.inputId : job?.parentCall?.inputId
}
