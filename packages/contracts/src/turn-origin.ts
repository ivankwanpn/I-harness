/**
 * Host-attested origin of one admitted input or steering message.
 *
 * This is an attribution label, not a capability. A missing origin on an
 * older journal means unknown/untrusted; it is never inferred to be human.
 */
export type TurnOrigin =
  | { readonly kind: 'human' }
  | {
      readonly kind: 'goal'
      readonly goalId: string
      readonly revision: number
      readonly round: number
    }
  | { readonly kind: 'host'; readonly purpose: string }

const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

const label = (value: unknown, max: number): value is string =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  value.length <= max &&
  !/[\u0000-\u001f]/.test(value)

const keys = (value: object, expected: readonly string[]): boolean => {
  const actual = Object.keys(value)
  return actual.length === expected.length && expected.every((key) => Object.hasOwn(value, key))
}

/** Validate and copy a caller-supplied origin. Throws on malformed or extended objects. */
export function copyTurnOrigin(value: unknown): TurnOrigin {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid turn origin')
  const origin = value as Record<string, unknown>
  if (origin.kind === 'human' && keys(value, ['kind'])) return Object.freeze({ kind: 'human' as const })
  if (
    origin.kind === 'goal' &&
    keys(value, ['kind', 'goalId', 'revision', 'round']) &&
    label(origin.goalId, 512) &&
    positive(origin.revision) &&
    positive(origin.round)
  )
    return Object.freeze({
      kind: 'goal' as const,
      goalId: origin.goalId,
      revision: origin.revision,
      round: origin.round,
    })
  if (origin.kind === 'host' && keys(value, ['kind', 'purpose']) && label(origin.purpose, 256))
    return Object.freeze({ kind: 'host' as const, purpose: origin.purpose })
  throw new TypeError('Invalid turn origin')
}

export function isTurnOrigin(value: unknown): value is TurnOrigin {
  try {
    copyTurnOrigin(value)
    return true
  } catch {
    return false
  }
}

export function sameTurnOrigin(a: TurnOrigin | undefined, b: TurnOrigin | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind) return false
  if (a.kind === 'goal' && b.kind === 'goal')
    return a.goalId === b.goalId && a.revision === b.revision && a.round === b.round
  if (a.kind === 'host' && b.kind === 'host') return a.purpose === b.purpose
  return a.kind === 'human' && b.kind === 'human'
}
