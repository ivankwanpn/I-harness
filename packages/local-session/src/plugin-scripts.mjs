import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { parsePluginManifest, pluginScriptLocation } from '@ih-neo/extension-market'
import {
  changePluginRegistry,
  createPluginRegistry,
  getPluginGrant,
  pluginContentSha256,
} from '@ih-neo/plugin-registry'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'

// Manual, offline checks of an exact entry in an exact project snapshot.
// This journal is unrelated to imports of skill text and to trusted built-in tools.
const permission = 'node.offline.readonly'
const sourceId = (entry) => 'proposal:' + createHash('sha256').update(entry).digest('hex')
const changed = () => localFailure('PLUGIN_SELECTION_CHANGED', '外掛版本或核准狀態已變更，請重新預覽。')
const invalid = () => localFailure('PLUGIN_SOURCE_INVALID', '無法核對外掛清單、版本或完整的提交內容。')
const key = (r) => JSON.stringify([r.sourceId, r.pluginId])
const match = (state, release) => state.entries.find((e) => key(e.release) === key(release))
const maxContentBytes = 16 * 1024 ** 2

async function identify(source, location, signal) {
  const { entry, packageRoot, manifestPath } = location
  const prefix = packageRoot === '.' ? '' : packageRoot + '/'
  const paths = [...source.files].filter((p) => p.startsWith(prefix))
  let bytes = 0
  for (const name of paths) {
    const n = source.metadata(name)?.size
    if (!Number.isSafeInteger(n) || n < 0) throw invalid()
    bytes += n
    if (bytes > maxContentBytes)
      throw localFailure('PLUGIN_SNAPSHOT_TOO_LARGE', '外掛目錄超過 16 MiB，無法完整核對本次腳本。')
  }
  const files = []
  let active, offset, manifest
  await source.visit(
    paths,
    {
      done: () => false,
      begin(name, oid, size) {
        signal.throwIfAborted()
        const meta = source.metadata(name)
        if (active || name !== paths[files.length] || oid !== meta?.oid || size !== meta.size) throw invalid()
        active = { path: name.slice(prefix.length), bytes: Buffer.alloc(size) }
        offset = 0
        if (name === manifestPath) manifest = active.bytes
      },
      data(chunk) {
        if (!active || offset + chunk.length > active.bytes.length) throw invalid()
        active.bytes.set(chunk, offset)
        offset += chunk.length
      },
      end() {
        if (!active || offset !== active.bytes.length) throw invalid()
        files.push(active)
        active = undefined
      },
    },
    signal,
  )
  signal.throwIfAborted()
  if (!manifest || active || files.length !== paths.length) throw invalid()
  const revision = 'git:' + source.revision
  const parsed = parsePluginManifest({
    sourceId: sourceId(entry),
    revision,
    path: manifestPath,
    bytes: manifest,
  })
  if (parsed.packageRoot !== packageRoot || !parsed.version) throw invalid()
  const release = {
    pluginId: parsed.name,
    sourceId: sourceId(entry),
    sourceRevision: revision,
    version: parsed.version,
    contentSha256: pluginContentSha256(files),
    capabilities: [permission],
  }
  return { entry, manifestPath, release, fileCount: paths.length, bytes }
}

export function pluginScripts(storage, root, workspaceId, authorize) {
  const journal = featureJournal(storage, root, workspaceId, {
    kind: 'ih-neo/plugin-scripts',
    schema: 1,
    workspaceId,
  })
  function apply(view, row) {
    const { action, entry, release, expectedRevision } = row
    let state = view.state
    if (
      expectedRevision !== state.revision ||
      release.sourceId !== sourceId(entry) ||
      !isDeepStrictEqual(release.capabilities, [permission])
    )
      throw changed()
    const change = (operation) => {
      state = changePluginRegistry(state, {
        ...operation,
        workspaceId,
        expectedRevision: state.revision,
      }).state
    }
    const prior = match(state, release)
    if (action === 'approve') {
      if (!prior) change({ action: 'add', release })
      else if (!isDeepStrictEqual(prior.release, release))
        change({ action: 'update', expected: prior.release, release })
      change({ action: 'approve', expected: release, capabilities: [permission] })
      view.paths.set(key(release), entry)
    } else if (action === 'disable' || action === 'remove') {
      change({ action, expected: release })
      if (action === 'remove') view.paths.delete(key(release))
    } else throw changed()
    // Keep the last transition of this entry, including removal. A new approval
    // of identical bytes must never restore a revoked launch from an older view.
    view.versions.set(key(release), state.revision)
    view.state = state
  }
  function fold(rows, decode) {
    const view = { state: createPluginRegistry(workspaceId), paths: new Map(), versions: new Map() }
    try {
      for (const row of rows) apply(view, decode(row))
    } catch {
      throw localFailure('PLUGIN_JOURNAL_INVALID', '無法核對此外掛的授權紀錄。')
    }
    return view
  }
  async function list() {
    await authorize()
    const { state, paths } = await journal.read(fold)
    return {
      revision: state.revision,
      entries: state.entries.map(({ release, status }) => ({
        release,
        status,
        entry: paths.get(key(release)),
      })),
    }
  }
  async function describe(source, entry, signal) {
    // Most project commands have no plugin manifest. Leave their exact
    // request and receipt unchanged, without opening a registry.
    if (!/(?:^|\/)skills\/[^/]+\/scripts\/[^/]+\.mjs$/.test(entry)) return
    let info
    try {
      const location = pluginScriptLocation(entry, source.files)
      if (!location) return
      info = await identify(source, location, signal)
    } catch (e) {
      signal.throwIfAborted()
      if (e.publicMessage) throw e
      throw invalid()
    }
    const { state, versions } = await journal.read(fold)
    const prior = match(state, info.release)
    let grant
    try {
      grant = getPluginGrant(state, workspaceId, info.release)
    } catch {
      throw invalid()
    }
    const status = grant?.capabilities.includes(permission)
      ? 'approved'
      : !prior
        ? 'unapproved'
        : isDeepStrictEqual(prior.release, info.release)
          ? prior.status
          : 'changed'
    return {
      ...info,
      status,
      expectedRevision: versions.get(key(info.release)) ?? 0,
      ...(status === 'changed' && { previous: prior.release }),
    }
  }
  async function save(row) {
    await journal.change((rows, decode) => {
      const view = fold(rows, decode)
      try {
        apply(view, row)
      } catch {
        throw changed()
      }
      return row
    }, authorize)
  }
  async function approve(info, check) {
    if (!info || info.status === 'approved') throw changed()
    const { entry, release, expectedRevision } = info
    let confirmed
    await journal.change(
      (rows, decode) => {
        const view = fold(rows, decode)
        if ((view.versions.get(key(release)) ?? 0) !== expectedRevision) throw changed()
        const row = { action: 'approve', entry, release, expectedRevision: view.state.revision }
        apply(view, row)
        confirmed = { ...info, status: 'approved', expectedRevision: view.state.revision }
        delete confirmed.previous
        return row
      },
      async () => {
        await authorize()
        await check()
      },
    )
    // No fallible second preview after the grant was committed. This is the
    // exact state acknowledged by the journal, not a claim it remains current.
    return confirmed
  }
  async function revoke({ action, expectedRevision, sourceId: source, pluginId }) {
    if (!['remove', 'disable'].includes(action)) throw changed()
    const view = await list()
    const target = view.entries.find((r) => r.release.sourceId === source && r.release.pluginId === pluginId)
    if (view.revision !== expectedRevision || !target) throw changed()
    await save({ action, entry: target.entry, release: target.release, expectedRevision })
  }
  function verify(info, { state, versions }) {
    if (
      versions.get(key(info.release)) !== info.expectedRevision ||
      !getPluginGrant(state, workspaceId, info.release)?.capabilities.includes(permission)
    )
      throw changed()
  }
  async function requireGrant(info) {
    if (info.status !== 'approved')
      throw localFailure('PLUGIN_APPROVAL_REQUIRED', '請先核准此外掛腳本的確切版本。')
    await authorize()
    verify(info, await journal.read(fold))
  }
  async function launch(info, check, begin) {
    let running
    try {
      // Serialize the handoff, not the lifetime. A revoke that wins the
      // writer first blocks this command. Later revocation affects future jobs.
      await journal.change(async (rows, decode) => {
        verify(info, fold(rows, decode))
        await check()
        running = Promise.resolve(begin())
        void running.catch(() => {})
      }, authorize)
    } catch (error) {
      if (running) await running.catch(() => {})
      throw error
    }
    return running
  }
  return { list, describe, approve, revoke, requireGrant, launch }
}
