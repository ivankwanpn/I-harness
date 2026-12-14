import { describe, expect, it } from 'vitest'
import {
  changePluginRegistry,
  createPluginRegistry,
  getPluginGrant,
  inspectPluginRegistry,
  PluginRegistryError,
} from '@ih-neo/plugin-registry'

const workspaceId = 'workspace-a'
const release = {
  pluginId: 'formatter',
  sourceId: 'host:tools/formatter',
  sourceRevision: 'git:' + 'a'.repeat(40),
  version: '1.0.0',
  contentSha256: 'b'.repeat(64),
  capabilities: ['files.read', 'files.write'],
}

function change(state, operation) {
  return changePluginRegistry(state, {
    workspaceId,
    expectedRevision: state.revision,
    ...operation,
  })
}

const read = { action: 'approve', expected: release, capabilities: ['files.read'] }
const add = { action: 'add', release }
const pending = () => change(createPluginRegistry(workspaceId), add).state
const approved = () => change(pending(), read).state

function rejects(run, code) {
  expect(run).toThrow(expect.objectContaining({ name: 'PluginRegistryError', code }))
}

describe('workspace plugin registry', () => {
  it('starts without authority and binds only the selected scope to the entire reviewed release', () => {
    const empty = createPluginRegistry(workspaceId)
    expect(inspectPluginRegistry(empty, workspaceId)).toEqual({
      version: 1, workspaceId, revision: 0, entries: [],
    })
    const { state } = change(empty, add)
    expect(empty.entries).toEqual([])
    expect(state.revision).toBe(1)
    expect(state.entries).toEqual([{ status: 'pending', release, grant: null }])
    expect(getPluginGrant(state, workspaceId, release)).toBeNull()

    const accepted = change(state, read).state
    expect(accepted.entries[0].status).toBe('approved')
    expect(accepted.revision).toBe(2)
    const restored = JSON.parse(JSON.stringify(accepted))
    expect(getPluginGrant(restored, workspaceId, release)).toEqual({
      workspaceId, release, capabilities: ['files.read'],
    })
    expect(getPluginGrant(restored, workspaceId, { ...release, sourceId: 'host:other' })).toBeNull()
    expect(getPluginGrant(restored, workspaceId, { ...release, version: '1.0.1' })).toBeNull()
    expect(getPluginGrant(restored, workspaceId, { ...release, contentSha256: 'd'.repeat(64) })).toBeNull()
    expect(getPluginGrant(restored, workspaceId, { ...release, capabilities: ['files.read'] })).toBeNull()
  })

  it('previews the exact changes, revokes even retained capabilities, then accepts a new review', () => {
    const state = approved()
    const next = {
      ...release,
      sourceRevision: 'sha256:' + 'c'.repeat(64),
      version: '2.0.0',
      contentSha256: 'd'.repeat(64),
      capabilities: ['files.read', 'format'],
    }
    const proposal = change(state, { action: 'update', expected: release, release: next })
    expect(proposal.diff).toEqual({
      previous: state.entries[0],
      current: { status: 'pending', release: next, grant: null },
      sourceRevisionChanged: true,
      versionChanged: true,
      contentChanged: true,
      addedCapabilities: ['format'],
      removedCapabilities: ['files.write'],
      revokedCapabilities: ['files.read'],
    })
    expect(getPluginGrant(state, workspaceId, release)).toBeTruthy()
    expect(getPluginGrant(proposal.state, workspaceId, release)).toBeNull()
    expect(getPluginGrant(proposal.state, workspaceId, next)).toBeNull()
    rejects(() => change(proposal.state, read), 'stale-release')
    const reviewed = change(proposal.state, { ...read, expected: next }).state
    expect(getPluginGrant(reviewed, workspaceId, next)?.release).toEqual(next)
  })

  it.each([
    { version: '1.0.1' },
    { sourceRevision: 'git:' + 'f'.repeat(64) },
    { contentSha256: 'd'.repeat(64) },
    { capabilities: ['files.read'] },
    { capabilities: [...release.capabilities, 'format'] },
  ])('invalidates a grant after just one release change %o', changeSet => {
    const state = approved()
    const next = { ...release, ...changeSet }
    expect(getPluginGrant(state, workspaceId, next)).toBeNull()
    const update = change(state, { action: 'update', expected: release, release: next })
    expect(update.diff.revokedCapabilities).toEqual(['files.read'])
    expect(update.state.entries[0].status).toBe('pending')
    rejects(() => change(update.state, read), 'stale-release')
  })

  it('keeps grants on a no-op update, ignoring only digest case and capability order', () => {
    const state = approved()
    const same = {
      ...release, contentSha256: release.contentSha256.toUpperCase(),
      capabilities: [...release.capabilities].reverse(),
    }
    const result = change(state, { action: 'update', expected: release, release: same })
    expect(result.state).toEqual(state)
    expect(result.diff.revokedCapabilities).toEqual([])
    expect(getPluginGrant(state, workspaceId, same)).toEqual(state.entries[0].grant)
  })

  it('replaces scope, disables, requires fresh approval, and prevents replay after removal and re-add', () => {
    const original = approved()
    const replaced = change(original, { ...read, capabilities: ['files.write'] })
    expect(replaced.diff.revokedCapabilities).toEqual(['files.read'])
    const disabled = change(replaced.state, { action: 'disable', expected: release })
    expect(disabled.diff.revokedCapabilities).toEqual(['files.write'])
    expect(disabled.state.entries[0]).toEqual({ release, status: 'disabled', grant: null })
    expect(getPluginGrant(disabled.state, workspaceId, release)).toBeNull()
    const renewed = change(disabled.state, read).state
    const removed = change(renewed, { action: 'remove', expected: release })
    expect(removed.diff.revokedCapabilities).toEqual(['files.read'])
    expect(removed.state.entries).toEqual([])
    expect(getPluginGrant(removed.state, workspaceId, release)).toBeNull()
    rejects(() => change(removed.state, read), 'unknown-plugin')
    const again = change(removed.state, add).state
    rejects(() => change(again, { ...read, expectedRevision: 1 }), 'stale-revision')
    expect(getPluginGrant(again, workspaceId, release)).toBeNull()
  })

  it('keeps independent approvals and their complete provenance for identical IDs from different sources', () => {
    const other = { ...release, sourceId: 'host:other', sourceRevision: 'git:' + 'e'.repeat(40) }
    const both = change(approved(), { ...add, release: other }).state
    expect(getPluginGrant(both, workspaceId, other)).toBeNull()
    const reviewed = change(both, { ...read, expected: other, capabilities: ['files.write'] }).state
    rejects(() => change(reviewed, add), 'duplicate-plugin')
    rejects(() => change(reviewed, { action: 'update', expected: release, release: other }), 'identity-mismatch')
    const updated = change(reviewed, {
      action: 'update', expected: release, release: { ...release, version: '2.0.0' },
    }).state
    expect(getPluginGrant(updated, workspaceId, other)).toEqual({
      workspaceId, release: other, capabilities: ['files.write'],
    })
  })

  it('checks workspace on reads and checks both workspace and revision on every change', () => {
    const state = approved()
    const other = 'workspace-b'
    rejects(() => inspectPluginRegistry(state, other), 'workspace-mismatch')
    rejects(() => getPluginGrant(state, other, release), 'workspace-mismatch')
    for (const operation of [
      add, read, { action: 'update', expected: release, release },
      { action: 'disable', expected: release }, { action: 'remove', expected: release },
    ]) {
      rejects(() => change(state, { ...operation, workspaceId: other }), 'workspace-mismatch')
      rejects(() => change(state, { ...operation, expectedRevision: 1 }), 'stale-revision')
      if (operation.expected) {
        const expected = { ...release, contentSha256: '0'.repeat(64) }
        rejects(() => change(state, { ...operation, expected }), 'stale-release')
      }
    }
  })
})

describe('restored revision bounds', () => {
  const disable = { action: 'disable', expected: release }
  const remove = { action: 'remove', expected: release }

  it.each([
    ['approved', read],
    ['disabled', disable],
  ])('requires an add and a decision for a single %s entry', (status, operation) => {
    const state = change(pending(), operation).state
    expect(state.revision).toBe(2)
    expect(inspectPluginRegistry(state, workspaceId).entries[0].status).toBe(status)
    rejects(() => inspectPluginRegistry({ ...state, revision: 1 }, workspaceId), 'invalid-registry')
  })

  it('sums the minimum for pending, approved and disabled rows before any lookup or change', () => {
    const second = { ...release, pluginId: 'second' }
    const third = { ...release, pluginId: 'third' }
    let state = change(approved(), { ...add, release: second }).state
    state = change(state, { ...add, release: third }).state
    state = change(state, { ...disable, expected: third }).state
    expect(state.revision).toBe(5)
    const restored = JSON.parse(JSON.stringify(state))
    expect(inspectPluginRegistry(restored, workspaceId)).toEqual(state)
    for (const revision of [3, 4]) {
      const invalid = { ...restored, revision }
      rejects(() => inspectPluginRegistry(invalid, workspaceId), 'invalid-registry')
      rejects(() => getPluginGrant(invalid, workspaceId, release), 'invalid-registry')
      rejects(() => change(invalid, remove), 'invalid-registry')
    }
  })

  it('allows higher revisions after repeated decisions, updates and removals', () => {
    const repeated = change(change(pending(), disable).state, disable).state
    const next = { ...release, version: '2.0.0' }
    const updated = change(repeated, { action: 'update', expected: release, release: next }).state
    expect(inspectPluginRegistry(updated, workspaceId)).toMatchObject({
      revision: 4, entries: [{ status: 'pending' }],
    })
    const unchanged = change(updated, { action: 'update', expected: next, release: next }).state
    expect(unchanged.revision).toBe(4)
    const removed = change(unchanged, { ...remove, expected: next }).state
    expect(inspectPluginRegistry(removed, workspaceId)).toMatchObject({ revision: 5, entries: [] })
  })

  it('allows an empty registry at creation and after removal, never after only one action', () => {
    const empty = createPluginRegistry(workspaceId)
    expect(inspectPluginRegistry(empty, workspaceId).revision).toBe(0)
    const removed = change(pending(), remove).state
    expect(inspectPluginRegistry(removed, workspaceId)).toMatchObject({ revision: 2, entries: [] })
    rejects(() => inspectPluginRegistry({ ...empty, revision: 1 }, workspaceId), 'invalid-registry')
  })
})

describe('invalid inputs and restored snapshots', () => {
  it('rejects implied grants and ambiguous operations', () => {
    const state = pending()
    const decision = Object.assign(Object.create({ capabilities: ['files.read'] }), {
      workspaceId, expectedRevision: state.revision, action: 'approve', expected: release,
    })
    rejects(() => changePluginRegistry(state, decision), 'invalid-operation')
    rejects(() => change(state, { ...read, release: { ...release, version: '2.0.0' } }), 'invalid-operation')
  })

  it('rejects display metadata, text imports, trust flags, floating sources and incomplete pins', () => {
    const empty = createPluginRegistry(workspaceId)
    for (const candidate of [
      { name: 'formatter', author: 'publisher', trusted: true },
      { scope: 'skill-text', plugin: 'formatter', sha256: release.contentSha256 },
      { ...release, enabled: true },
      { ...release, pluginId: '' },
      { ...release, sourceId: '' },
      { ...release, sourceRevision: 'git:main' },
      { ...release, sourceRevision: 'sha256:' + 'a'.repeat(40) },
      { ...release, version: '^1.0.0' },
      { ...release, contentSha256: 'b'.repeat(63) },
      { ...release, contentSha256: 'x'.repeat(64) },
    ]) {
      rejects(() => change(empty, { ...add, release: candidate }), 'invalid-release')
    }
    expect(empty.entries).toEqual([])
  })

  it('requires explicit, nonempty, unique selections from the host capability list', () => {
    const state = pending()
    for (const capabilities of [
      true, null, undefined, [], 'files.read', ['files.*'], ['files.read', 'files.read'],
      ['files.read', 'format'], ['Files.read'], [' files.read'], [{ label: 'files.read' }], new Array(1),
    ]) {
      rejects(() => change(state, { ...read, capabilities }), 'invalid-scope')
    }
    for (const capabilities of [true, ['*'], ['read', 'read']]) {
      rejects(() => change(state, { ...add, release: { ...release, capabilities } }), 'invalid-scope')
    }
    expect(getPluginGrant(state, workspaceId, release)).toBeNull()
  })

  it('rejects invalid workspace, revision, action and malformed stored data', () => {
    const state = approved()
    const [entry] = state.entries
    for (const id of [' ', null, undefined, 'workspace-a\n']) {
      rejects(() => createPluginRegistry(id), 'invalid-workspace')
    }
    for (const revision of [-1, undefined, 2.5, Number.MAX_SAFE_INTEGER + 1]) {
      rejects(() => change(state, { ...read, expectedRevision: revision }), 'invalid-operation')
    }
    rejects(() => change(state, { action: 'enable', trusted: true }), 'invalid-operation')
    rejects(() => change({ ...state, revision: Number.MAX_SAFE_INTEGER }, read), 'revision-overflow')
    for (const invalid of [
      null,
      { ...state, version: 2 },
      { ...state, revision: 0 },
      { ...state, entries: [entry, entry] },
      { ...state, entries: [{ ...entry, status: 'disabled' }] },
      { ...state, entries: [{ ...entry, grant: true }] },
      { ...state, entries: [{ ...entry, grant: { ...entry.grant, workspaceId: 'workspace-b' } }] },
      { ...state, entries: [{ ...entry, release: { ...release, capabilities: ['files.read'] } }] },
    ]) {
      rejects(() => getPluginGrant(invalid, workspaceId, release), 'invalid-registry')
    }
    const copied = JSON.parse(JSON.stringify(state))
    copied.entries[0].release.contentSha256 = '9'.repeat(64)
    expect(() => inspectPluginRegistry(copied, workspaceId)).toThrow(PluginRegistryError)
  })

  it('does not retain caller-owned arrays or leak writable approvals', () => {
    const candidate = structuredClone(release)
    const selected = ['files.read']
    const state = change(createPluginRegistry(workspaceId), { ...add, release: candidate }).state
    const accepted = change(state, { ...read, capabilities: selected }).state
    candidate.capabilities.push('format')
    selected.push('files.write')
    const grant = getPluginGrant(accepted, workspaceId, release)
    expect(grant.capabilities).toEqual(['files.read'])
    expect(grant.release).toEqual(release)
    expect(() => grant.capabilities.push('files.write')).toThrow(TypeError)
    expect(() => accepted.entries[0].release.capabilities.pop()).toThrow(TypeError)
  })
})
