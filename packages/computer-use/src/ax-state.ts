/** Only positive observations are encoded. Absence is not a negative answer. */
export const AX_STATES = Object.freeze([
  'checked',
  'unchecked',
  'mixed',
  'selected',
  'unselected',
  'expanded',
  'collapsed',
  'partially-expanded',
] as const)
export type AxState = (typeof AX_STATES)[number]

export function isAxState(value: unknown): value is AxState {
  return typeof value === 'string' && (AX_STATES as readonly string[]).includes(value)
}

/** Validate and canonicalize without preserving arbitrary provider fields. */
export function normalizeAxStates(raw: unknown): readonly AxState[] | undefined {
  if (!Array.isArray(raw) || !raw.length || raw.length > 3) return
  const seen = new Set<number>()
  const states: AxState[] = []
  for (const item of raw) {
    if (!isAxState(item)) return
    const group =
      item === 'checked' || item === 'unchecked' || item === 'mixed'
        ? 1
        : item === 'selected' || item === 'unselected'
          ? 2
          : 3
    if (seen.has(group)) return
    seen.add(group)
    states.push(item)
  }
  return Object.freeze(states.sort())
}
