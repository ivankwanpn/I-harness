import path from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startLanguageService } from '@ih-neo/language-service'
import { indexSourceText, workspaceFileReader } from '@ih-neo/workspace-tools'
import { queryPosition } from './reference-locations.mjs'
import { localFailure } from './resource.mjs'
import { waitForDefinition } from './definition-wait.mjs'
import { workspaceCalls } from './workspace-calls.mjs'

// The upstream TS server can answer a cold project query from its open-file-only syntax server.
// Apply its documented semantic-server setting only to a recognized launch with no operator override.
export function languageInitialization(profile) {
  const executable = path
    .basename(profile.executable ?? '')
    .toLowerCase()
    .replace(/\.(exe|cmd)$/, '')
  const entry = String(profile.args?.[0] ?? '').replaceAll('\\', '/')
  const official =
    executable === 'typescript-language-server' ||
    (executable === 'node' && /(?:^|\/)typescript-language-server\/lib\/cli\.mjs$/.test(entry))
  const options = profile.initializationOptions
  if (
    !official ||
    (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) ||
    (options?.tsserver !== undefined &&
      (options.tsserver === null ||
        typeof options.tsserver !== 'object' ||
        Array.isArray(options.tsserver) ||
        Object.hasOwn(options.tsserver, 'useSyntaxServer')))
  )
    return options
  return { ...options, tsserver: { ...options?.tsserver, useSyntaxServer: 'never' } }
}

export async function connectWorkspaceLanguage(
  owner,
  profile,
  { workspace, identity, assertWorkspace },
  signal,
  notify,
) {
  const { createProtocolConnection } = await import('vscode-languageserver-protocol/node')
  const reader = await workspaceFileReader(workspace, identity, { physical: true })
  const rootUri = pathToFileURL(workspace).href
  const docs = new Map(),
    diagnostics = new Map(),
    syncing = new Map()
  async function authorizeDocument(uri, signal) {
    signal.throwIfAborted()
    await assertWorkspace()
    try {
      const filename = fileURLToPath(uri),
        relative = path.relative(workspace, filename)
      if (
        !relative ||
        relative === '..' ||
        relative.startsWith('..' + path.sep) ||
        path.isAbsolute(relative) ||
        relative.split(path.sep).some((p) => p.toLowerCase() === '.git')
      )
        return false
      const actual = await realpath(filename)
      return path.relative(filename, actual) === '' && (await stat(actual)).isFile()
    } catch (e) {
      if (['ENOENT', 'ENOTDIR', 'ERR_INVALID_FILE_URL_PATH', 'ERR_INVALID_URL'].includes(e.code)) return false
      throw e
    }
  }
  const client = await startLanguageService({
    workspace: { rootUri, authorizeDocument },
    transport: createProtocolConnection(owner.child.stdout, owner.child.stdin),
    initializationOptions: languageInitialization(profile),
    signal,
  })
  const publication = client.onDiagnostics((result) => {
    const current = docs.get(result.uri)
    if (!current || current.version !== result.version) return
    diagnostics.set(result.uri, {
      path: current.path,
      version: current.version,
      sourceVersion: current.sourceVersion,
      items: result.diagnostics,
    })
    notify()
  })
  function nameFor(relative) {
    if (
      typeof relative !== 'string' ||
      relative.split('/').some((p) => !p || p === '.' || p === '..' || /[\\:\x00-\x1f]/.test(p))
    )
      throw localFailure('LSP_SCOPE_DENIED', '請指定工作區內的相對檔案路徑。')
    return pathToFileURL(path.join(workspace, ...relative.split('/'))).href
  }
  function sync(relative, signal) {
    const uri = nameFor(relative)
    const previous = syncing.get(uri) ?? Promise.resolve()
    const operation = previous
      .catch(() => {})
      .then(async () => {
        if (!(await authorizeDocument(uri, signal)))
          throw localFailure('LSP_SCOPE_DENIED', '無法授權這份工作區檔案。')
        let page = await reader({ path: relative, offset: 0, maxBytes: 65536 }, signal)
        const known = docs.get(uri),
          sourceVersion = page.version
        if (known?.sourceVersion === sourceVersion) return { uri, ...known }
        const chunks = [page.content]
        while (page.nextOffset !== undefined) {
          page = await reader(
            { path: relative, offset: page.nextOffset, maxBytes: 65536, version: sourceVersion },
            signal,
          )
          chunks.push(page.content)
        }
        const text = chunks.join('')
        const version = (known?.version ?? 0) + 1,
          entry = { path: relative, version, sourceVersion, sourceIndex: indexSourceText(text) }
        // A peer can publish diagnostics as soon as it observes the notification.
        docs.set(uri, entry)
        diagnostics.delete(uri)
        try {
          if (known) await client.changeDocument({ uri, version }, [{ text }], signal)
          else await client.openDocument({ uri, version, text, languageId: profile.languageId }, signal)
        } catch (cause) {
          if (known) docs.set(uri, known)
          else docs.delete(uri)
          throw cause
        }
        return { uri, ...entry }
      })
    syncing.set(uri, operation)
    const release = () => {
      if (syncing.get(uri) === operation) syncing.delete(uri)
    }
    void operation.then(release, release)
    return operation
  }
  async function definition(relative, line, column, signal, timeoutMs) {
    if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1)
      throw localFailure('LSP_POSITION_INVALID', '行與欄從 1 開始。')
    const doc = await sync(relative, signal)
    const values = await waitForDefinition(
      (operation) =>
        client.definition(
          { uri: doc.uri, version: doc.version },
          { line: line - 1, character: column - 1 },
          operation,
        ),
      signal,
      timeoutMs,
    )
    await reader({ path: relative, offset: 0, maxBytes: 4, version: doc.sourceVersion }, signal)
    const locations = []
    for (const v of values) {
      const target = path.relative(workspace, fileURLToPath(v.uri)).split(path.sep).join('/')
      const page = await reader({ path: target, offset: 0, maxBytes: 4 }, signal)
      locations.push({
        path: target,
        version: page.version,
        line: v.range.start.line + 1,
        column: v.range.start.character + 1,
        endLine: v.range.end.line + 1,
        endColumn: v.range.end.character + 1,
      })
    }
    return { path: relative, source: 'workspace', sourceVersion: doc.sourceVersion, locations }
  }
  async function references(args, signal) {
    if (!client.capabilities.references) throw localFailure('LSP_UNSUPPORTED', '這個語言服務未提供符號引用。')
    const doc = await sync(args.path, signal)
    if (args.version !== undefined && args.version !== doc.sourceVersion)
      throw localFailure('FILE_CHANGED', '選取的檔案已經變更。')
    const at = queryPosition(doc.sourceIndex, args)
    const query = {
      path: args.path,
      version: doc.sourceVersion,
      ...at,
      includeDeclaration: args.includeDeclaration ?? false,
      instanceId: args.instanceId,
    }
    const lookup = () =>
      client.references(
        { uri: doc.uri, version: doc.version },
        { line: at.line - 1, character: at.column - 1 },
        { includeDeclaration: query.includeDeclaration },
        signal,
      )
    const pinned = new Map([[doc.uri, doc]])
    const discover = await lookup()
    for (const { uri } of discover) {
      if (pinned.has(uri)) continue
      pinned.set(
        uri,
        await sync(path.relative(workspace, fileURLToPath(uri)).split(path.sep).join('/'), signal),
      )
    }
    // Only record coordinates produced while the server had the exact target texts open.
    const reply = pinned.size > 1 ? await lookup() : discover
    const changed = () => localFailure('LSP_REFERENCES_CHANGED', '查詢期間來源或目標已變更，請重新選取。')
    const matches = reply.map(({ uri, range: { start, end } }) => {
      const file = pinned.get(uri)
      if (!file) throw changed()
      return {
        path: file.path,
        version: file.sourceVersion,
        ...file.sourceIndex.range({
          line: start.line + 1,
          column: start.character + 1,
          endLine: end.line + 1,
          endColumn: end.character + 1,
        }),
      }
    })
    for (const [uri, file] of pinned) {
      await reader({ path: file.path, offset: 0, maxBytes: 4, version: file.sourceVersion }, signal)
      if (docs.get(uri)?.version !== file.version) throw changed()
    }
    signal.throwIfAborted()
    matches.sort(
      (a, b) =>
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
        a.offset - b.offset ||
        a.matchBytes - b.matchBytes,
    )
    return { source: 'workspace', engine: 'lsp', query, matches }
  }
  async function locate(hit, signal) {
    const { path: relative, version, line, column, endLine, endColumn } = hit
    nameFor(relative)
    if (
      typeof version !== 'string' ||
      ![line, column, endLine, endColumn].every((n) => Number.isSafeInteger(n) && n >= 1)
    )
      throw localFailure('LSP_POSITION_INVALID', '無法核對來源位置。')
    const chunks = []
    let offset = 0
    do {
      const page = await reader({ path: relative, version, offset, maxBytes: 65536 }, signal)
      chunks.push(page.content)
      offset = page.nextOffset
    } while (offset !== undefined)
    const text = chunks.join(''),
      starts = [0]
    for (const e of text.matchAll(/\r\n|\r|\n/g)) starts.push(e.index + e[0].length)
    const pos = (row, col) => {
      const start = starts[row - 1],
        end = starts[row] ?? text.length
      if (start === undefined || col - 1 > text.slice(start, end).replace(/[\r\n]+$/, '').length)
        throw localFailure('LSP_POSITION_INVALID', '定義位置超出該版本的檔案。')
      const index = start + col - 1
      if (index > start && /[\uDC00-\uDFFF]/u.test(text[index] ?? ''))
        throw localFailure('LSP_POSITION_INVALID', '定義位置落在字元中間。')
      return index
    }
    const first = pos(line, column),
      last = pos(endLine, endColumn)
    if (last < first) throw localFailure('LSP_POSITION_INVALID', '定義終點早於起點。')
    return {
      path: relative,
      version,
      line,
      column,
      offset: Buffer.byteLength(text.slice(0, first)),
      lineOffset: Buffer.byteLength(text.slice(0, starts[line - 1])),
      matchBytes: Buffer.byteLength(text.slice(first, last)),
    }
  }
  return {
    client,
    sync,
    definition,
    references,
    calls: workspaceCalls({ client, workspace, sync, docs, reader }),
    locate,
    diagnostics,
    async close() {
      publication.dispose()
      await client.close()
    },
  }
}
