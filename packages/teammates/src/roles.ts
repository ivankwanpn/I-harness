/**
 * Trusted role ceilings. These are abstract capability domains, not tool names
 * and never live grants. Effective capabilities are always the intersection of
 * the host's root-authorized ceiling, the role allowlist and runtime
 * availability, and the host still enforces its own approvals.
 */

export const TEAMMATE_CAPABILITIES = Object.freeze([
  'read',
  'search',
  'edit',
  'testExecute',
  'command',
  'delegate',
  'interrupt',
] as const)

export type TeammateCapability = (typeof TEAMMATE_CAPABILITIES)[number]

export const TEAMMATE_ROLES = Object.freeze([
  'coordinator',
  'architect',
  'implementer',
  'test_engineer',
  'reviewer',
  'diagnostician',
] as const)

export type TeammateRole = (typeof TEAMMATE_ROLES)[number]

export const CHILD_TEAMMATE_ROLES = Object.freeze([
  'architect',
  'implementer',
  'test_engineer',
  'reviewer',
  'diagnostician',
] as const)

export type ChildTeammateRole = (typeof CHILD_TEAMMATE_ROLES)[number]

export const ROOT_ROLE: TeammateRole = 'coordinator'
export const ROOT_NAME = 'lead'

export interface TeammateRoleDefinition {
  readonly role: TeammateRole
  /** True only for the five roles that may be spawned as children. */
  readonly spawnable: boolean
  /** Upper bound for this role. It does not grant anything by itself. */
  readonly allowlist: readonly TeammateCapability[]
}

const define = (
  role: TeammateRole,
  spawnable: boolean,
  allowlist: readonly TeammateCapability[],
): TeammateRoleDefinition =>
  Object.freeze({ role, spawnable, allowlist: Object.freeze([...allowlist]) })

export const TEAMMATE_ROLE_CATALOG: Readonly<Record<TeammateRole, TeammateRoleDefinition>> = Object.freeze({
  coordinator: define('coordinator', false, TEAMMATE_CAPABILITIES),
  architect: define('architect', true, ['read', 'search']),
  implementer: define('implementer', true, ['read', 'search', 'edit', 'testExecute', 'command']),
  // The test engineer must not alter product files; test execution is a ceiling
  // only until a host wires an approved test runner.
  test_engineer: define('test_engineer', true, ['read', 'search', 'testExecute']),
  reviewer: define('reviewer', true, ['read', 'search']),
  // Diagnostics may inspect and, once wired, run approved tests; no shell
  // command or edit ceiling is granted here.
  diagnostician: define('diagnostician', true, ['read', 'search', 'testExecute']),
})

export interface CapabilityDerivation {
  /** Any model- or caller-supplied text. Unknown roles fail closed to no capabilities. */
  readonly role: unknown
  /** Capabilities the host's root session explicitly authorizes. */
  readonly rootAuthorized: readonly TeammateCapability[]
  /** Capabilities available in the current host runtime. */
  readonly available: readonly TeammateCapability[]
}

function capabilitySet(values: unknown, label: string): ReadonlySet<TeammateCapability> {
  if (!Array.isArray(values)) throw new TypeError(`${label} must be an array`)
  const known = new Set<unknown>(TEAMMATE_CAPABILITIES)
  return new Set(values.filter((value): value is TeammateCapability => known.has(value)))
}

/**
 * Pure derivation: root-authorized ceiling ∩ trusted role allowlist ∩ available.
 * Unknown role text, prototype names and unknown capability names never grant.
 * The result follows the canonical TEAMMATE_CAPABILITIES order.
 */
export function deriveCapabilities(input: CapabilityDerivation): readonly TeammateCapability[] {
  if (!input || typeof input !== 'object') throw new TypeError('Capability derivation input is required')
  const role = input.role
  if (typeof role !== 'string' || !Object.hasOwn(TEAMMATE_ROLE_CATALOG, role)) return Object.freeze([])
  const definition = TEAMMATE_ROLE_CATALOG[role as TeammateRole]
  const rootAuthorized = capabilitySet(input.rootAuthorized, 'rootAuthorized')
  const available = capabilitySet(input.available, 'available')
  const allowlist = new Set(definition.allowlist)
  return Object.freeze(
    TEAMMATE_CAPABILITIES.filter(
      (capability) => rootAuthorized.has(capability) && allowlist.has(capability) && available.has(capability),
    ),
  )
}
