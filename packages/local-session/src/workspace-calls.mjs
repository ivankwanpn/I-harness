import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CallHierarchyDocumentsRequired } from '@ih-neo/language-service'
import { queryPosition } from './reference-locations.mjs'
import { localFailure } from './resource.mjs'

const changed = () => localFailure('LSP_CALLS_CHANGED', '呼叫階層的來源已變更，請重新選取符號。')

// Preserve the original object. Two overloads can have identical visible fields, even when
// their opaque server data differs. Forget old choices when the document is replaced.
export function workspaceCalls({ client, workspace, sync, docs, reader }) {
  const choices = new WeakMap()
  return async function calls(args, signal) {
    if (!client.capabilities.callHierarchy)
      throw localFailure('LSP_UNSUPPORTED', '這個語言服務沒有提供呼叫階層。')
    if (
      !args ||
      typeof args.path !== 'string' ||
      !['incoming', 'outgoing'].includes(args.direction) ||
      (args.rootKey !== undefined &&
        (typeof args.rootKey !== 'string' || !/^[0-9a-f]{64}$/.test(args.rootKey))) ||
      Object.keys(args).some(
        (k) =>
          !['instanceId', 'path', 'line', 'column', 'offset', 'version', 'direction', 'rootKey'].includes(k),
      )
    )
      throw localFailure('LSP_POSITION_INVALID', '請指定符號、方向與原始位置。')
    const doc = await sync(args.path, signal)
    if (args.version !== undefined && args.version !== doc.sourceVersion) throw changed()
    const at = queryPosition(doc.sourceIndex, args)
    const source = docs.get(doc.uri)
    if (source?.version !== doc.version) throw changed()
    const prior =
      args.rootKey &&
      choices.get(source)?.find((v) => v.offset === at.offset && v.keys.includes(args.rootKey))
    if (args.rootKey && !prior) throw changed()
    const pinned = new Map([[doc.uri, doc]])
    async function lookup(send) {
      try {
        return await send()
      } catch (e) {
        if (!(e instanceof CallHierarchyDocumentsRequired)) throw e
        for (const uri of e.uris) {
          const relative = path.relative(workspace, fileURLToPath(uri)).split(path.sep).join('/')
          const file = await sync(relative, signal)
          if (file.uri !== uri) throw changed()
          pinned.set(uri, file)
        }
        // A result with another set of missing documents is unstable. Do not spin on it.
        try {
          return await send()
        } catch (retry) {
          if (retry instanceof CallHierarchyDocumentsRequired) throw changed()
          throw retry
        }
      }
    }
    function location(item, range = item.selectionRange) {
      const file = docs.get(item.uri)
      if (
        !file ||
        file.version !== item.version ||
        (pinned.has(item.uri) && pinned.get(item.uri).version !== file.version)
      )
        throw changed()
      pinned.set(item.uri, file)
      const { start, end } = range
      return {
        path: file.path,
        version: file.sourceVersion,
        ...file.sourceIndex.range(
          {
            line: start.line + 1,
            column: start.character + 1,
            endLine: end.line + 1,
            endColumn: end.character + 1,
          },
          0,
        ),
      }
    }
    function symbol(item) {
      return {
        name: item.name,
        kind: item.kind,
        ...(item.detail && { detail: item.detail }),
        location: location(item),
      }
    }
    const items =
      prior?.items ??
      (await lookup(() =>
        client.prepareCallHierarchy(
          { uri: doc.uri, version: doc.version },
          { line: at.line - 1, character: at.column - 1 },
          signal,
        ),
      ))
    const keys = prior?.keys ?? items.map(() => randomBytes(32).toString('hex'))
    const roots = items.map((item, index) => ({ ...symbol(item), key: keys[index] }))
    const which =
      args.rootKey === undefined
        ? roots.length === 1
          ? 0
          : -1
        : roots.findIndex((r) => r.key === args.rootKey)
    if (args.rootKey !== undefined && which < 0) throw changed()
    const root = items[which]
    const incoming = args.direction === 'incoming'
    const replies = !root
      ? []
      : await lookup(() =>
          incoming ? client.incomingCalls(root, signal) : client.outgoingCalls(root, signal),
        )
    const calls = replies.map((r) => {
      const other = incoming ? r.from : r.to
      return { ...symbol(other), sites: r.fromRanges.map((v) => location(incoming ? other : root, v)) }
    })
    for (const [uri, file] of pinned) {
      try {
        await reader({ path: file.path, version: file.sourceVersion, offset: 0, maxBytes: 4 }, signal)
      } catch (e) {
        if (e.code !== 'FILE_CHANGED') throw e
        await sync(file.path, signal)
        throw changed()
      }
      if (docs.get(uri)?.version !== file.version) throw changed()
    }
    signal.throwIfAborted()
    if (!prior && items.length) {
      const recent = choices.get(source) ?? []
      // Only keep a few recent selections, not a growing history of server responses.
      choices.set(source, [{ offset: at.offset, keys, items }, ...recent.slice(0, 7)])
    }
    return {
      source: 'workspace',
      direction: args.direction,
      sourceVersion: doc.sourceVersion,
      roots,
      ...(root && { rootKey: roots[which].key }),
      calls,
    }
  }
}
