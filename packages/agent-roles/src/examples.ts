function example(description: string, handoff: string) {
  return Object.freeze({ description, handoff })
}

/** Optional role definitions. Importing the package selects none of them. */
export const exampleTeamRoles = Object.freeze({
  coordinator: example(
    'Reconcile the goal, constraints and results across assignments.',
    'Return the decisions, unresolved dependencies and next steps to the parent.',
  ),
  architect: example(
    'Trace component boundaries and compare design options.',
    'Return a recommended interface, its trade-offs and integration risks to the parent.',
  ),
  implementer: example(
    'Identify the smallest change that meets the brief and preserves unrelated work.',
    'When authorized to propose, return only edits in the requested format. Otherwise report findings to the parent.',
  ),
  test_engineer: example(
    'Compare the acceptance criteria with the supplied test evidence.',
    'Report observed results, missing coverage and suggested checks to the parent.',
  ),
  reviewer: example(
    'Inspect the change for regressions and unmet requirements.',
    'Return prioritized findings with locations, impact and uncertainty to the parent.',
  ),
  diagnostician: example(
    'Trace the failure from its trigger and distinguish observations from hypotheses.',
    'Return the likely cause, supporting evidence and next discriminating check to the parent.',
  ),
})
