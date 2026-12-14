import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { isProxy, isUint8Array } from 'node:util/types'

/** Host-verified identity, snapshot and complete plugin content. */
export interface PluginRelease {
  readonly pluginId: string
  readonly sourceId: string
  readonly sourceRevision: string
  readonly version: string
  readonly contentSha256: string
  readonly capabilities: readonly string[]
}

export interface PluginGrant {
  readonly workspaceId: string
  readonly release: PluginRelease
  readonly capabilities: readonly string[]
}

export type PluginEntry =
  | { readonly release: PluginRelease; readonly status: 'pending' | 'disabled'; readonly grant: null }
  | { readonly release: PluginRelease; readonly status: 'approved'; readonly grant: PluginGrant }

export interface PluginRegistry {
  readonly version: 1
  readonly workspaceId: string
  readonly revision: number
  readonly entries: readonly PluginEntry[]
}

export type PluginOperation = {
  readonly workspaceId: string
  readonly expectedRevision: number
} & (
  | { readonly action: 'add'; readonly release: PluginRelease }
  | { readonly action: 'approve'; readonly expected: PluginRelease; readonly capabilities: readonly string[] }
  | { readonly action: 'update'; readonly expected: PluginRelease; readonly release: PluginRelease }
  | { readonly action: 'disable' | 'remove'; readonly expected: PluginRelease }
)

export interface PluginChange {
  readonly state: PluginRegistry
  readonly diff: {
    readonly previous: PluginEntry | null
    readonly current: PluginEntry | null
    readonly sourceRevisionChanged: boolean
    readonly versionChanged: boolean
    readonly contentChanged: boolean
    readonly addedCapabilities: readonly string[]
    readonly removedCapabilities: readonly string[]
    readonly revokedCapabilities: readonly string[]
  }
}

type ErrorCode =
  | 'invalid-workspace'
  | 'invalid-registry'
  | 'invalid-release'
  | 'invalid-content'
  | 'invalid-scope'
  | 'invalid-operation'
  | 'workspace-mismatch'
  | 'stale-revision'
  | 'stale-release'
  | 'duplicate-plugin'
  | 'unknown-plugin'
  | 'identity-mismatch'
  | 'revision-overflow'

export class PluginRegistryError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode) {
    super(code)
    this.name = 'PluginRegistryError'
    this.code = code
  }
}

function fail(code: ErrorCode): never {
  throw new PluginRegistryError(code)
}

function hasFields(value: unknown, ...keys: string[]): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  return Reflect.ownKeys(value).length === keys.length && keys.every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key)
    return field?.enumerable && Object.hasOwn(field, 'value')
  })
}

// A file occupies its name permanently. Directories may recur only with the same spelling.
type Directory = Map<string, { name: string; children: Directory } | null>
const windowsDevice = /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i

function registerPath(directory: Directory, path: string) {
  const parts = path.split('/')
  for (const [i, name] of parts.entries()) {
    const normalized = name.normalize('NFKC')
    if (
      !normalized || normalized.trim() !== normalized || normalized.endsWith('.') ||
      /[<>:"/\\|?*\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(normalized) || windowsDevice.test(normalized)
    ) fail('invalid-content')

    // Fold only for collision detection. The digest binds the original UTF-8 spelling.
    const key = normalized.toLowerCase().toUpperCase().normalize('NFKC')
    const prior = directory.get(key)
    if (i === parts.length - 1) {
      if (prior !== undefined) fail('invalid-content')
      directory.set(key, null)
    } else {
      if (prior === null || (prior && prior.name !== name)) fail('invalid-content')
      const child = prior ?? { name, children: new Map() }
      directory.set(key, child)
      directory = child.children
    }
  }
}

/** Hash the host's complete, verified set of regular files without resolving or loading anything. */
export function pluginContentSha256(files: readonly { path: string; bytes: Uint8Array }[]): string {
  if (isProxy(files) || !Array.isArray(files) || !files.length) fail('invalid-content')
  const root: Directory = new Map()
  const entries: { path: Buffer; bytes: Uint8Array }[] = []
  for (let i = 0; i < files.length; i++) {
    const slot = Object.getOwnPropertyDescriptor(files, i)
    if (!slot || !Object.hasOwn(slot, 'value') || isProxy(slot.value) || !hasFields(slot.value, 'path', 'bytes')) {
      fail('invalid-content')
    }
    const { path, bytes } = slot.value
    if (typeof path !== 'string' || !isUint8Array(bytes)) fail('invalid-content')
    registerPath(root, path)
    entries.push({ path: Buffer.from(path, 'utf8'), bytes })
  }
  entries.sort((a, b) => Buffer.compare(a.path, b.path))

  const hash = createHash('sha256').update('ih-neo/plugin-content/v1\0')
  const size = Buffer.alloc(8)
  function writeSize(value: number) {
    size.writeBigUInt64BE(BigInt(value))
    hash.update(size)
  }
  writeSize(entries.length)
  for (const { path, bytes } of entries) {
    writeSize(path.length)
    hash.update(path)
    // Take only the supplied view, including its intrinsic length even on a subclass.
    let content: Uint8Array
    try {
      content = new Uint8Array(bytes)
    } catch {
      fail('invalid-content')
    }
    writeSize(content.byteLength)
    hash.update(content)
  }
  return hash.digest('hex')
}

function checkWorkspace(workspaceId: string) {
  if (
    typeof workspaceId !== 'string' || !workspaceId || workspaceId.trim() !== workspaceId ||
    /[\u0000-\u001f\u007f]/u.test(workspaceId)
  ) fail('invalid-workspace')
}

function scope(input: readonly string[]): readonly string[] {
  if (!Array.isArray(input)) fail('invalid-scope')
  const ids = [...input]
  if (
    ids.some(id => typeof id !== 'string' || !/^[a-zA-Z][a-zA-Z0-9._:/-]*$/.test(id)) ||
    new Set(ids).size !== ids.length
  ) fail('invalid-scope')
  return Object.freeze(ids.sort())
}

function readRelease(input: PluginRelease): PluginRelease {
  if (!hasFields(input, 'pluginId', 'sourceId', 'sourceRevision', 'version', 'contentSha256', 'capabilities')) {
    fail('invalid-release')
  }
  const { pluginId, sourceId, sourceRevision, version, contentSha256 } = input
  if (
    typeof pluginId !== 'string' || !/^@?[a-z0-9][a-z0-9._:/-]{0,255}$/i.test(pluginId) ||
    typeof sourceId !== 'string' || !/^[a-z0-9][a-z0-9._:/-]{0,255}$/i.test(sourceId) ||
    typeof sourceRevision !== 'string' || !/^(git:[a-f0-9]{40}|(git|sha256):[a-f0-9]{64})$/i.test(sourceRevision) ||
    typeof version !== 'string' || !/^[a-z0-9][a-z0-9._+-]*$/i.test(version) ||
    typeof contentSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(contentSha256)
  ) fail('invalid-release')
  return Object.freeze({
    pluginId,
    sourceId,
    sourceRevision: sourceRevision.toLowerCase(),
    version,
    contentSha256: contentSha256.toLowerCase(),
    capabilities: scope(input.capabilities),
  })
}

function samePlugin(left: PluginRelease, right: PluginRelease): boolean {
  return left.pluginId === right.pluginId && left.sourceId === right.sourceId
}

function sameRelease(left: PluginRelease, right: PluginRelease): boolean {
  return samePlugin(left, right) &&
    left.sourceRevision === right.sourceRevision &&
    left.version === right.version &&
    left.contentSha256 === right.contentSha256 &&
    left.capabilities.length === right.capabilities.length &&
    left.capabilities.every((id, i) => id === right.capabilities[i])
}

function approve(workspaceId: string, release: PluginRelease, selected: readonly string[]): PluginEntry {
  const capabilities = scope(selected)
  const available = new Set(release.capabilities)
  if (!capabilities.length || capabilities.some(id => !available.has(id))) fail('invalid-scope')
  const grant = Object.freeze({ workspaceId, release, capabilities })
  return Object.freeze({ status: 'approved', release, grant })
}

function readEntry(workspaceId: string, entry: PluginEntry): PluginEntry {
  if (!hasFields(entry, 'release', 'status', 'grant')) fail('invalid-registry')
  const { status, grant } = entry
  const release = readRelease(entry.release)
  if (status === 'approved') {
    // Check the recorded decision against the current release before reconstructing it.
    if (
      !hasFields(grant, 'workspaceId', 'release', 'capabilities') ||
      grant.workspaceId !== workspaceId ||
      !sameRelease(release, readRelease(grant.release))
    ) fail('invalid-registry')
    return approve(workspaceId, release, grant.capabilities)
  }
  if ((status !== 'pending' && status !== 'disabled') || grant !== null) fail('invalid-registry')
  return Object.freeze({ status, release, grant: null })
}

function snapshot(workspaceId: string, revision: number, entries: PluginEntry[]): PluginRegistry {
  return Object.freeze({ version: 1, workspaceId, revision, entries: Object.freeze(entries) })
}

export function createPluginRegistry(workspaceId: string): PluginRegistry {
  checkWorkspace(workspaceId)
  return snapshot(workspaceId, 0, [])
}

/** Validate a host-owned JSON snapshot and return an immutable workspace view. */
export function inspectPluginRegistry(state: PluginRegistry, workspaceId: string): PluginRegistry {
  checkWorkspace(workspaceId)
  if (
    !hasFields(state, 'version', 'workspaceId', 'revision', 'entries') ||
    state.version !== 1 || !Number.isSafeInteger(state.revision) ||
    !Array.isArray(state.entries) || state.revision < state.entries.length
  ) fail('invalid-registry')
  if (state.workspaceId !== workspaceId) fail('workspace-mismatch')

  // The first change can only add a pending entry. Emptying the registry takes a removal too.
  if (state.revision === 1 && state.entries.length === 0) fail('invalid-registry')
  let minimumRevision = state.entries.length
  const entries: PluginEntry[] = []
  const seen = new Set<string>()
  for (const item of state.entries) {
    const entry = readEntry(workspaceId, item)
    // Each approval or disable requires its own action after that entry's add.
    if (entry.status !== 'pending') minimumRevision += 1
    const key = entry.release.sourceId + '\0' + entry.release.pluginId
    if (seen.has(key)) fail('invalid-registry')
    seen.add(key)
    entries.push(entry)
  }
  if (state.revision < minimumRevision) fail('invalid-registry')
  return snapshot(workspaceId, state.revision, entries)
}

/** Look up an exact release freshly resolved by the host. A grant carries no executable binding. */
export function getPluginGrant(
  state: PluginRegistry,
  workspaceId: string,
  release: PluginRelease,
): PluginGrant | null {
  const { entries } = inspectPluginRegistry(state, workspaceId)
  const current = readRelease(release)
  return entries.find(entry => sameRelease(entry.release, current))?.grant ?? null
}

function difference(before: readonly string[], after: readonly string[]) {
  const excluded = new Set(after)
  return Object.freeze(before.filter(id => !excluded.has(id)))
}

function diff(previous: PluginEntry | null, current: PluginEntry | null): PluginChange['diff'] {
  const before = previous?.release
  const after = current?.release
  return Object.freeze({
    previous,
    current,
    sourceRevisionChanged: !!before && !!after && before.sourceRevision !== after.sourceRevision,
    versionChanged: !!before && !!after && before.version !== after.version,
    contentChanged: !!before && !!after && before.contentSha256 !== after.contentSha256,
    addedCapabilities: difference(after?.capabilities ?? [], before?.capabilities ?? []),
    removedCapabilities: difference(before?.capabilities ?? [], after?.capabilities ?? []),
    revokedCapabilities: difference(previous?.grant?.capabilities ?? [], current?.grant?.capabilities ?? []),
  })
}

const operationFields = {
  add: ['release'],
  approve: ['expected', 'capabilities'],
  update: ['expected', 'release'],
  disable: ['expected'],
  remove: ['expected'],
} as const

/** Propose one change. The host commits only while the stored revision still matches. */
export function changePluginRegistry(input: PluginRegistry, operation: PluginOperation): PluginChange {
  if (
    typeof operation?.action !== 'string' || !Object.hasOwn(operationFields, operation.action) ||
    !hasFields(operation, 'action', 'workspaceId', 'expectedRevision', ...operationFields[operation.action]) ||
    !Number.isSafeInteger(operation.expectedRevision) || operation.expectedRevision < 0
  ) fail('invalid-operation')
  const state = inspectPluginRegistry(input, operation.workspaceId)
  if (state.revision !== operation.expectedRevision) fail('stale-revision')

  const { action } = operation
  const target = readRelease(action === 'add' ? operation.release : operation.expected)
  const previous = state.entries.find(entry => samePlugin(entry.release, target)) ?? null
  let current: PluginEntry | null
  if (action === 'add') {
    if (previous) fail('duplicate-plugin')
    current = Object.freeze({ status: 'pending', release: target, grant: null })
  } else {
    if (!previous) fail('unknown-plugin')
    const { release } = previous
    if (!sameRelease(release, target)) fail('stale-release')
    switch (action) {
      case 'approve':
        current = approve(state.workspaceId, release, operation.capabilities)
        break
      case 'update': {
        const next = readRelease(operation.release)
        if (!samePlugin(release, next)) fail('identity-mismatch')
        if (sameRelease(release, next)) return { state, diff: diff(previous, previous) }
        current = Object.freeze({ status: 'pending', release: next, grant: null })
        break
      }
      case 'disable':
        current = Object.freeze({ status: 'disabled', release, grant: null })
        break
      case 'remove':
        current = null
        break
    }
  }

  if (state.revision === Number.MAX_SAFE_INTEGER) fail('revision-overflow')
  const entries = [...state.entries]
  if (previous) entries.splice(entries.indexOf(previous), 1, ...(current ? [current] : []))
  else if (current) entries.push(current)
  return {
    state: snapshot(state.workspaceId, state.revision + 1, entries),
    diff: diff(previous, current),
  }
}
