export type BundleKind = 'core' | 'required' | 'optional'

export interface ExtensionBundle {
  readonly defaultEnabled?: boolean
  readonly id: string
  readonly kind: BundleKind
  readonly requires?: readonly string[]
  readonly conflictsWith?: readonly string[]
}

export interface ExtensionOperation {
  readonly workspaceId: string
  readonly operationId: string
  readonly expectedRevision: number
  readonly bundleId: string
  readonly action: 'enable' | 'disable'
}

export interface ExtensionPreferences {
  readonly version: 1
  readonly workspaceId: string
  readonly operations: readonly ExtensionOperation[]
}

export interface ExtensionSnapshot {
  readonly workspaceId: string
  readonly revision: number
  readonly bundleIds: readonly string[]
}

export type ExtensionReason =
  | 'core'
  | 'required'
  | 'operator-enabled'
  | 'operator-disabled'
  | 'default-off'
  | 'default-on'

export interface ExtensionEntry {
  readonly id: string
  readonly kind: BundleKind
  readonly enabled: boolean
  readonly reason: ExtensionReason
  readonly requires: readonly string[]
  readonly conflictsWith: readonly string[]
  readonly disabledDependencies: readonly string[]
  readonly enabledConflicts: readonly string[]
}

export interface ExtensionView {
  readonly entries: readonly ExtensionEntry[]
  readonly snapshot: ExtensionSnapshot
}

type SelectionErrorCode = 'dependency-disabled' | 'bundle-conflict'

export type ExtensionRejection =
  | { readonly code: 'invalid-operation' | 'workspace-mismatch' | 'operation-id-conflict' }
  | { readonly code: 'stale-revision'; readonly currentRevision: number }
  | { readonly code: 'unknown-bundle' | 'protected-bundle'; readonly bundleId: string }
  | {
      readonly code: SelectionErrorCode | 'required-by-enabled'
      readonly bundleId: string
      readonly relatedBundleIds: readonly string[]
    }

export type ExtensionChange =
  | {
      readonly kind: 'applied'
      readonly preferences: ExtensionPreferences
      readonly snapshot: ExtensionSnapshot
    }
  | { readonly kind: 'duplicate'; readonly revision: number }
  | { readonly kind: 'rejected'; readonly reason: ExtensionRejection }

export interface ExtensionCatalog {
  inspect(preferences: ExtensionPreferences): ExtensionView
  change(preferences: ExtensionPreferences, operation: ExtensionOperation): ExtensionChange
}

type CatalogErrorCode =
  | 'invalid-metadata'
  | 'duplicate-bundle'
  | 'unknown-dependency'
  | 'unknown-conflict'
  | 'dependency-cycle'
  | 'protected-dependency'
  | 'invalid-preferences'
  | 'unknown-bundle'
  | SelectionErrorCode

export class ExtensionCatalogError extends Error {
  readonly code: CatalogErrorCode
  readonly bundleId?: string
  readonly relatedBundleIds: readonly string[]
  constructor(
    code: CatalogErrorCode,
    message: string,
    bundleId?: string,
    relatedBundleIds: readonly string[] = [],
  ) {
    super(message)
    this.code = code
    this.bundleId = bundleId
    this.relatedBundleIds = relatedBundleIds
    this.name = 'ExtensionCatalogError'
  }
}

type Bundle = Required<Omit<ExtensionBundle, 'defaultEnabled'>> & { readonly defaultEnabled?: boolean }

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function readLinks(value: readonly string[] | undefined, bundleId: string, field: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw new ExtensionCatalogError(
      'invalid-metadata',
      `${bundleId} must declare ${field} as an array`,
      bundleId,
    )
  }
  const links = new Set<string>()
  for (const id of value) {
    if (!isId(id) || id === bundleId || links.has(id)) {
      throw new ExtensionCatalogError(
        'invalid-metadata',
        `Invalid or repeated ${field} ID on ${bundleId}`,
        bundleId,
      )
    }
    links.add(id)
  }
  return [...links].sort()
}

function requireAcyclic(
  bundles: ReadonlyMap<string, Bundle>,
  dependents: ReadonlyMap<string, readonly string[]>,
) {
  const remaining = new Map<string, number>()
  const ready: string[] = []
  for (const bundle of bundles.values()) {
    remaining.set(bundle.id, bundle.requires.length)
    if (bundle.requires.length === 0) ready.push(bundle.id)
  }
  for (const id of ready) {
    remaining.delete(id)
    for (const dependent of dependents.get(id) ?? []) {
      const count = (remaining.get(dependent) ?? 0) - 1
      remaining.set(dependent, count)
      if (count === 0) ready.push(dependent)
    }
  }
  if (remaining.size > 0) {
    const blockedIds = [...remaining.keys()]
    throw new ExtensionCatalogError(
      'dependency-cycle',
      `Dependency cycle blocks: ${blockedIds.join(', ')}`,
      undefined,
      blockedIds,
    )
  }
}

function readMetadata(metadata: readonly ExtensionBundle[]) {
  if (!Array.isArray(metadata))
    throw new ExtensionCatalogError('invalid-metadata', 'Expected bundle metadata array')
  const definitions = new Map<string, Bundle>()
  for (const bundle of metadata as readonly ExtensionBundle[]) {
    if (!bundle || !isId(bundle.id) || !['core', 'required', 'optional'].includes(bundle.kind)) {
      throw new ExtensionCatalogError('invalid-metadata', 'Each bundle needs a valid ID and kind')
    }
    if (definitions.has(bundle.id)) {
      throw new ExtensionCatalogError('duplicate-bundle', `Repeated bundle ID: ${bundle.id}`, bundle.id)
    }
    definitions.set(bundle.id, {
      ...(bundle.defaultEnabled === true && { defaultEnabled: true }),
      id: bundle.id,
      kind: bundle.kind,
      requires: Object.freeze(readLinks(bundle.requires, bundle.id, 'requires')),
      conflictsWith: readLinks(bundle.conflictsWith, bundle.id, 'conflictsWith'),
    })
  }
  const ids = [...definitions.keys()].sort()
  const bundles = new Map<string, Bundle>()
  const dependents = new Map(ids.map((id) => [id, new Set<string>()]))
  const conflicts = new Map(ids.map((id) => [id, new Set<string>()]))
  for (const id of ids) {
    const bundle = definitions.get(id)!
    for (const dependencyId of bundle.requires) {
      const dependency = definitions.get(dependencyId)
      if (!dependency) {
        throw new ExtensionCatalogError(
          'unknown-dependency',
          `${id} requires unknown bundle ${dependencyId}`,
          id,
          [dependencyId],
        )
      }
      if (bundle.kind !== 'optional' && dependency.kind === 'optional') {
        throw new ExtensionCatalogError(
          'protected-dependency',
          `Protected bundle ${id} requires optional bundle ${dependencyId}`,
          id,
          [dependencyId],
        )
      }
      dependents.get(dependencyId)!.add(id)
    }
    for (const conflictId of bundle.conflictsWith) {
      if (!definitions.has(conflictId)) {
        throw new ExtensionCatalogError(
          'unknown-conflict',
          `${id} conflicts with unknown bundle ${conflictId}`,
          id,
          [conflictId],
        )
      }
      conflicts.get(id)!.add(conflictId)
      conflicts.get(conflictId)!.add(id)
    }
  }
  for (const id of ids) {
    bundles.set(id, { ...definitions.get(id)!, conflictsWith: Object.freeze([...conflicts.get(id)!].sort()) })
  }
  const dependentsById = new Map(ids.map((id) => [id, [...dependents.get(id)!]]))
  requireAcyclic(bundles, dependentsById)
  return { bundles, dependents: dependentsById }
}

function parseOperation(value: unknown): ExtensionOperation | undefined {
  if (!value || typeof value !== 'object') return
  const { workspaceId, operationId, expectedRevision, bundleId, action } = value as ExtensionOperation
  if (
    !isId(workspaceId) ||
    !isId(operationId) ||
    !isId(bundleId) ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0 ||
    (action !== 'enable' && action !== 'disable')
  )
    return
  return Object.freeze({ workspaceId, operationId, expectedRevision, bundleId, action })
}

function readPreferences(preferences: ExtensionPreferences) {
  if (
    !preferences ||
    preferences.version !== 1 ||
    !isId(preferences.workspaceId) ||
    !Array.isArray(preferences.operations)
  ) {
    throw new ExtensionCatalogError('invalid-preferences', 'Expected version 1 preferences for a workspace')
  }
  const operations: ExtensionOperation[] = []
  const receipts = new Map<string, ExtensionOperation>()
  const selections = new Map<string, ExtensionOperation['action']>()
  for (const value of preferences.operations) {
    const operation = parseOperation(value)
    if (
      !operation ||
      operation.workspaceId !== preferences.workspaceId ||
      operation.expectedRevision !== operations.length ||
      receipts.has(operation.operationId)
    ) {
      throw new ExtensionCatalogError(
        'invalid-preferences',
        `Invalid operation at revision ${operations.length + 1}`,
      )
    }
    operations.push(operation)
    receipts.set(operation.operationId, operation)
    selections.set(operation.bundleId, operation.action)
  }
  return { workspaceId: preferences.workspaceId, operations, receipts, selections }
}

function blockers(bundle: Bundle, enabled: ReadonlySet<string>) {
  return {
    disabledDependencies: Object.freeze(bundle.requires.filter((id) => !enabled.has(id))),
    enabledConflicts: Object.freeze(bundle.conflictsWith.filter((id) => enabled.has(id))),
  }
}

function enableRejection(bundle: Bundle, enabled: ReadonlySet<string>) {
  const { disabledDependencies, enabledConflicts } = blockers(bundle, enabled)
  const bundleId = bundle.id
  if (disabledDependencies.length) {
    return { code: 'dependency-disabled', bundleId, relatedBundleIds: disabledDependencies } as const
  }
  if (enabledConflicts.length) {
    return { code: 'bundle-conflict', bundleId, relatedBundleIds: enabledConflicts } as const
  }
}

function requireValidSelection(bundles: ReadonlyMap<string, Bundle>, enabled: ReadonlySet<string>) {
  for (const id of enabled) {
    const bundle = bundles.get(id)
    if (!bundle) throw new ExtensionCatalogError('unknown-bundle', `Selected bundle is absent: ${id}`, id)
    const failure = enableRejection(bundle, enabled)
    if (failure) {
      const description =
        failure.code === 'dependency-disabled' ? 'requires enabled bundles' : 'conflicts with'
      throw new ExtensionCatalogError(
        failure.code,
        `${id} ${description}: ${failure.relatedBundleIds.join(', ')}`,
        id,
        failure.relatedBundleIds,
      )
    }
  }
}

function snapshot(workspaceId: string, revision: number, enabled: ReadonlySet<string>): ExtensionSnapshot {
  return Object.freeze({ workspaceId, revision, bundleIds: Object.freeze([...enabled].sort()) })
}

function entry(
  bundle: Bundle,
  enabled: ReadonlySet<string>,
  selection?: ExtensionOperation['action'],
): ExtensionEntry {
  const reason =
    bundle.kind !== 'optional'
      ? bundle.kind
      : selection === 'enable'
        ? 'operator-enabled'
        : selection === 'disable'
          ? 'operator-disabled'
          : bundle.defaultEnabled
            ? 'default-on'
            : 'default-off'
  return Object.freeze({ ...bundle, enabled: enabled.has(bundle.id), reason, ...blockers(bundle, enabled) })
}

function rejected(reason: ExtensionRejection): ExtensionChange {
  return { kind: 'rejected', reason }
}

export function createExtensionPreferences(workspaceId: string): ExtensionPreferences {
  if (!isId(workspaceId))
    throw new ExtensionCatalogError('invalid-preferences', 'Expected a valid workspace ID')
  return Object.freeze({ version: 1, workspaceId, operations: Object.freeze([]) })
}

export function createExtensionCatalog(metadata: readonly ExtensionBundle[]): ExtensionCatalog {
  const { bundles, dependents } = readMetadata(metadata)
  const protectedIds = [...bundles.values()]
    .filter((bundle) => bundle.kind !== 'optional')
    .map((bundle) => bundle.id)
  requireValidSelection(
    bundles,
    new Set([...protectedIds, ...[...bundles.values()].filter((b) => b.defaultEnabled).map((b) => b.id)]),
  )

  function project(preferences: ExtensionPreferences) {
    const state = readPreferences(preferences)
    const enabled = new Set(protectedIds)
    for (const bundle of bundles.values()) if (bundle.defaultEnabled) enabled.add(bundle.id)
    for (const [id, action] of state.selections) {
      if (action === 'enable') enabled.add(id)
      else if (!protectedIds.includes(id)) enabled.delete(id)
    }
    requireValidSelection(bundles, enabled)
    return { ...state, enabled }
  }

  return Object.freeze({
    inspect(preferences: ExtensionPreferences): ExtensionView {
      const { workspaceId, operations, selections, enabled } = project(preferences)
      const entries = [...bundles.values()].map((bundle) => entry(bundle, enabled, selections.get(bundle.id)))
      return Object.freeze({
        entries: Object.freeze(entries),
        snapshot: snapshot(workspaceId, operations.length, enabled),
      })
    },

    change(preferences: ExtensionPreferences, input: ExtensionOperation): ExtensionChange {
      const { workspaceId, operations, receipts, enabled } = project(preferences)
      const operation = parseOperation(input)
      if (!operation) return rejected({ code: 'invalid-operation' })
      if (operation.workspaceId !== workspaceId) return rejected({ code: 'workspace-mismatch' })
      const { bundleId, action, operationId, expectedRevision } = operation
      const accepted = receipts.get(operationId)
      if (accepted) {
        if (
          accepted.bundleId !== bundleId ||
          accepted.action !== action ||
          accepted.expectedRevision !== expectedRevision
        ) {
          return rejected({ code: 'operation-id-conflict' })
        }
        return { kind: 'duplicate', revision: accepted.expectedRevision + 1 }
      }
      if (expectedRevision !== operations.length) {
        return rejected({ code: 'stale-revision', currentRevision: operations.length })
      }
      const bundle = bundles.get(bundleId)
      if (!bundle) return rejected({ code: 'unknown-bundle', bundleId })
      if (bundle.kind !== 'optional') return rejected({ code: 'protected-bundle', bundleId })
      if (action === 'enable') {
        const failure = enableRejection(bundle, enabled)
        if (failure) return rejected(failure)
        enabled.add(bundleId)
      } else {
        const relatedBundleIds = dependents.get(bundleId)!.filter((id) => enabled.has(id))
        if (relatedBundleIds.length) {
          return rejected({
            code: 'required-by-enabled',
            bundleId,
            relatedBundleIds: Object.freeze(relatedBundleIds),
          })
        }
        enabled.delete(bundleId)
      }
      operations.push(operation)
      return {
        kind: 'applied',
        preferences: Object.freeze({ version: 1, workspaceId, operations: Object.freeze(operations) }),
        snapshot: snapshot(workspaceId, operations.length, enabled),
      }
    },
  })
}
