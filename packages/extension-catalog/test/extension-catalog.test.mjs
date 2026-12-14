import { describe, expect, it } from 'vitest'
import {
  createExtensionCatalog,
  createExtensionPreferences,
  ExtensionCatalogError,
} from '@ih-neo/extension-catalog'

const workspaceId = 'repo-a'
const newWorkspace = () => createExtensionPreferences(workspaceId)
const operation = (action, bundleId, expectedRevision = 0, operationId = 'op-1') => ({
  workspaceId,
  operationId,
  expectedRevision,
  bundleId,
  action,
})

const metadata = [
  { id: 'reports', kind: 'optional', requires: ['format', 'base'] },
  { id: 'host', kind: 'core' },
  { id: 'preview', kind: 'optional', conflictsWith: ['format'] },
  { id: 'base', kind: 'required', requires: ['host'] },
  { id: 'format', kind: 'optional', requires: ['base'] },
]

function applied(catalog, preferences, request) {
  const result = catalog.change(preferences, request)
  expect(result.kind).toBe('applied')
  return result
}

describe('workspace selection', () => {
  it('lists installed bundles with default, protected and dependency information', () => {
    const catalog = createExtensionCatalog(metadata)
    const view = catalog.inspect(newWorkspace())
    expect(view.snapshot).toEqual({ workspaceId, revision: 0, bundleIds: ['base', 'host'] })
    expect(view.entries.map(({ id, enabled, reason }) => [id, enabled, reason])).toEqual([
      ['base', true, 'required'],
      ['format', false, 'default-off'],
      ['host', true, 'core'],
      ['preview', false, 'default-off'],
      ['reports', false, 'default-off'],
    ])
    expect(view.entries.find((entry) => entry.id === 'reports')).toMatchObject({
      requires: ['base', 'format'],
      disabledDependencies: ['format'],
    })
    expect(createExtensionCatalog([...metadata].reverse()).inspect(newWorkspace())).toEqual(view)
  })

  it('requires explicit enablement of each dependency and rejects disabling a bundle in use', () => {
    const catalog = createExtensionCatalog(metadata)
    const preferences = newWorkspace()
    const request = operation('enable', 'reports')
    expect(catalog.change(preferences, request)).toEqual({
      kind: 'rejected',
      reason: { code: 'dependency-disabled', bundleId: 'reports', relatedBundleIds: ['format'] },
    })
    const format = applied(catalog, preferences, operation('enable', 'format', 0, 'format-on'))
    expect(format.snapshot.bundleIds).toEqual(['base', 'format', 'host'])
    const reports = applied(catalog, format.preferences, { ...request, expectedRevision: 1 })
    expect(reports.snapshot.bundleIds).toEqual(['base', 'format', 'host', 'reports'])
    expect(catalog.change(reports.preferences, operation('disable', 'format', 2, 'format-off'))).toEqual({
      kind: 'rejected',
      reason: { code: 'required-by-enabled', bundleId: 'format', relatedBundleIds: ['reports'] },
    })
    const reportsOff = applied(
      catalog,
      reports.preferences,
      operation('disable', 'reports', 2, 'reports-off'),
    )
    const formatOff = applied(
      catalog,
      reportsOff.preferences,
      operation('disable', 'format', 3, 'format-off'),
    )
    expect(formatOff.snapshot.bundleIds).toEqual(['base', 'host'])
    expect(
      catalog.inspect(formatOff.preferences).entries.find((entry) => entry.id === 'format'),
    ).toMatchObject({ enabled: false, reason: 'operator-disabled' })
    expect(preferences.operations).toEqual([])
  })

  it('treats conflict declarations symmetrically and reports the active blocker', () => {
    const catalog = createExtensionCatalog(metadata)
    for (const [first, next] of [
      ['format', 'preview'],
      ['preview', 'format'],
    ]) {
      const { preferences } = applied(catalog, newWorkspace(), operation('enable', first))
      expect(catalog.inspect(preferences).entries.find((entry) => entry.id === next)).toMatchObject({
        conflictsWith: [first],
        enabledConflicts: [first],
      })
      expect(catalog.change(preferences, operation('enable', next, 1, 'op-2'))).toEqual({
        kind: 'rejected',
        reason: { code: 'bundle-conflict', bundleId: next, relatedBundleIds: [first] },
      })
    }
  })

  it('protects core and required bundles and rejects unknown targets', () => {
    const catalog = createExtensionCatalog(metadata)
    const preferences = newWorkspace()
    for (const bundleId of ['base', 'host']) {
      expect(catalog.change(preferences, operation('disable', bundleId))).toEqual({
        kind: 'rejected',
        reason: { code: 'protected-bundle', bundleId },
      })
    }
    expect(catalog.change(preferences, operation('enable', 'absent'))).toEqual({
      kind: 'rejected',
      reason: { code: 'unknown-bundle', bundleId: 'absent' },
    })
  })

  it('checks revision and workspace and deduplicates an accepted payload after later writes', () => {
    const catalog = createExtensionCatalog(metadata)
    const request = operation('enable', 'format')
    const enabled = applied(catalog, newWorkspace(), request)
    const disabled = applied(catalog, enabled.preferences, operation('disable', 'format', 1, 'op-2'))
    const restored = JSON.parse(JSON.stringify(disabled.preferences))
    expect(catalog.change(restored, request)).toEqual({ kind: 'duplicate', revision: 1 })
    for (const change of [{ action: 'disable' }, { bundleId: 'preview' }, { expectedRevision: 2 }]) {
      expect(catalog.change(restored, { ...request, ...change })).toEqual({
        kind: 'rejected',
        reason: { code: 'operation-id-conflict' },
      })
    }
    expect(catalog.change(restored, operation('enable', 'preview', 1, 'op-3'))).toEqual({
      kind: 'rejected',
      reason: { code: 'stale-revision', currentRevision: 2 },
    })
    expect(catalog.change(createExtensionPreferences('repo-b'), request)).toEqual({
      kind: 'rejected',
      reason: { code: 'workspace-mismatch' },
    })
    expect(catalog.change(restored, { ...request, expectedRevision: NaN })).toEqual({
      kind: 'rejected',
      reason: { code: 'invalid-operation' },
    })
  })

  it('records repeated explicit intent and detaches a running session snapshot', () => {
    const links = ['base']
    const definitions = [...metadata, { id: '__proto__', kind: 'optional', requires: links }]
    const catalog = createExtensionCatalog(definitions)
    links.push('absent')
    definitions.length = 0
    const request = operation('enable', '__proto__', 0, '__proto__')
    const first = applied(catalog, newWorkspace(), request)
    request.bundleId = 'preview'
    expect(first.preferences.operations[0].bundleId).toBe('__proto__')
    const running = catalog.inspect(first.preferences).snapshot
    const repeated = applied(catalog, first.preferences, operation('enable', '__proto__', 1, 'repeat'))
    expect(repeated.snapshot).toEqual({ ...running, revision: 2 })
    const later = applied(catalog, repeated.preferences, operation('disable', '__proto__', 2, 'turn-off'))
    expect(later.snapshot.bundleIds).toEqual(['base', 'host'])
    expect(running).toEqual({ workspaceId, revision: 1, bundleIds: ['__proto__', 'base', 'host'] })
    expect(Object.isFrozen(running)).toBe(true)
    expect(Object.isFrozen(running.bundleIds)).toBe(true)
  })
})

describe('validation', () => {
  it.each([
    [
      'duplicate-bundle',
      [
        { id: 'a', kind: 'optional' },
        { id: 'a', kind: 'optional' },
      ],
    ],
    ['unknown-dependency', [{ id: 'a', kind: 'optional', requires: ['gone'] }]],
    ['unknown-conflict', [{ id: 'a', kind: 'optional', conflictsWith: ['gone'] }]],
    ['invalid-metadata', [{ id: 'a', kind: 'optional', requires: 'b' }]],
    ['invalid-metadata', [{ id: 'a', kind: 'optional', requires: ['a'] }]],
    ['invalid-metadata', [{ id: 'a', kind: 'optional', conflictsWith: ['a'] }]],
    [
      'dependency-cycle',
      [
        { id: 'a', kind: 'optional', requires: ['b'] },
        { id: 'b', kind: 'optional', requires: ['a'] },
      ],
    ],
    [
      'protected-dependency',
      [
        { id: 'a', kind: 'required', requires: ['b'] },
        { id: 'b', kind: 'optional' },
      ],
    ],
    [
      'bundle-conflict',
      [
        { id: 'a', kind: 'core', conflictsWith: ['b'] },
        { id: 'b', kind: 'required' },
      ],
    ],
  ])('fails clearly on %s', (code, definitions) => {
    expect(() => createExtensionCatalog(definitions)).toThrow(ExtensionCatalogError)
    expect(() => createExtensionCatalog(definitions)).toThrow(expect.objectContaining({ code }))
  })

  it('rejects corrupt stored revisions, duplicate IDs, and wrong workspace records', () => {
    const catalog = createExtensionCatalog(metadata)
    for (const operations of [
      [operation('enable', 'format', 1)],
      [operation('enable', 'format'), operation('disable', 'format', 1)],
      [{ ...operation('enable', 'format'), workspaceId: 'repo-b' }],
      [{ ...operation('enable', 'format'), action: 'toggle' }],
    ]) {
      expect(() => catalog.inspect({ version: 1, workspaceId, operations })).toThrow(
        expect.objectContaining({ code: 'invalid-preferences' }),
      )
    }
  })

  it('validates the current selection against changed inventory and keeps old revisions when a disabled bundle is removed', () => {
    const catalog = createExtensionCatalog(metadata)
    const enabled = applied(catalog, newWorkspace(), operation('enable', 'preview'))
    const removed = createExtensionCatalog(metadata.filter((bundle) => bundle.id !== 'preview'))
    expect(() => removed.inspect(enabled.preferences)).toThrow(
      expect.objectContaining({ code: 'unknown-bundle', bundleId: 'preview' }),
    )
    const disabled = applied(catalog, enabled.preferences, operation('disable', 'preview', 1, 'op-2'))
    expect(removed.inspect(disabled.preferences).snapshot).toEqual(disabled.snapshot)

    const format = applied(catalog, newWorkspace(), operation('enable', 'format'))
    const updated = createExtensionCatalog(
      metadata.map((bundle) => (bundle.id === 'format' ? { ...bundle, requires: ['preview'] } : bundle)),
    )
    expect(() => updated.inspect(format.preferences)).toThrow(
      expect.objectContaining({
        code: 'dependency-disabled',
        bundleId: 'format',
        relatedBundleIds: ['preview'],
      }),
    )
    const conflicting = createExtensionCatalog(
      metadata.map((bundle) => (bundle.id === 'format' ? { ...bundle, conflictsWith: ['base'] } : bundle)),
    )
    expect(() => conflicting.inspect(format.preferences)).toThrow(
      expect.objectContaining({
        code: 'bundle-conflict',
        relatedBundleIds: ['format'],
      }),
    )
  })

  it('uses the current host protection when an optional bundle becomes required', () => {
    const catalog = createExtensionCatalog(metadata)
    const disabled = applied(catalog, newWorkspace(), operation('disable', 'preview'))
    const promoted = createExtensionCatalog(
      metadata.map((bundle) => (bundle.id === 'preview' ? { ...bundle, kind: 'required' } : bundle)),
    )
    expect(
      promoted.inspect(disabled.preferences).entries.find((entry) => entry.id === 'preview'),
    ).toMatchObject({ kind: 'required', enabled: true, reason: 'required' })
  })
})
