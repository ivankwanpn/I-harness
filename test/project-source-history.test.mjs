import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, realpath, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceReadTool } from '@ih-neo/workspace-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import { projectSourceHistory } from '../packages/local-session/src/project-source-history.mjs'
import { projectSourceTools, sourcePins } from '../packages/local-session/src/project-source-tools.mjs'
import { projectSources } from '../packages/local-session/src/project-sources.mjs'

const fromSession = createRequire(new URL('../packages/local-session/package.json', import.meta.url))
const { decodeRecordedSource, recordedExcerpt } = fromSession('@ih-neo/history-context')
const hash = (s) => createHash('sha256').update(s).digest('hex')
const signal = new AbortController().signal
const unavailable = { code: 'PROJECT_SOURCE_UNAVAILABLE' }
const path = 'same.txt'
const revision = 'a'.repeat(40)
const version = 'b'.repeat(40)
const args = { path, revision, version, offset: 4, maxBytes: 5 }
const page = { path, revision, version, offset: 4, content: 'A💡', nextOffset: 9, totalBytes: 12 }
const call = (name, input) => ({ name, argumentsJson: JSON.stringify(input) })

// Shared names, file paths, commits and blob IDs must not make two proposals interchangeable.
function fixture() {
  function folder(key) {
    const binding = {
      kind: 'git-proposal-v1',
      repositoryId: hash('repo-' + key),
      ref: 'refs/ih-neo/proposals/' + randomUUID(),
      base: 'c'.repeat(40),
    }
    return {
      id: hash(key),
      directoryId: hash('dir-' + key),
      name: 'shared',
      binding,
      proposal: { readRecordedFilePage: vi.fn(async () => page), readFilePage: vi.fn() },
    }
  }
  const main = folder('owner'),
    a = folder('a'),
    b = folder('b')
  const project = {
    version: 1,
    owner: main.id,
    projectId: randomUUID(),
    roots: [a, b].map(({ id, directoryId, name, binding }) => ({ id, directoryId, name, proposal: binding })),
  }
  const header = { directoryId: main.directoryId, proposal: main.binding, projectSources: project }
  const live = new Map([a, b].map((r) => [r.id, r]))
  const resolve = vi.fn(async (_, id) => {
    if (!live.has(id)) throw Error('removed')
    return live.get(id)
  })
  const history = projectSourceHistory(header, { resolve })
  function result(root, raw = page) {
    const data = { ...structuredClone(raw), source: 'proposal', sourceId: root.id, sourceName: root.name }
    sourcePins(project, root).encode(data)
    return data
  }
  const data = result(a)
  const input = { ...args, sourceId: a.id, version: data.version, revision: data.revision }
  const request = call('read_source_file', input)
  return { main, a, b, header, project, live, resolve, history, result, request, input, data }
}

it('decodes a proposal synchronously and rechecks it on every page, even after removal', async () => {
  const { a, b, header, live, resolve, history, request, data } = fixture()
  const content = JSON.stringify({ ...data, sourceName: 'untrusted/label' })
  const decoded = history.decode(request, content)
  expect(decoded).toEqual({
    tool: 'read_file',
    argumentsJson: JSON.stringify(args),
    content: JSON.stringify({ ...page, source: 'proposal' }),
    proposal: true,
    sourceId: a.id,
    sourceName: a.name,
  })
  expect(resolve).not.toHaveBeenCalled()
  await expect(history.read(decoded.sourceId, args, signal)).resolves.toEqual({ ...page, source: 'proposal' })
  expect(resolve).toHaveBeenCalledWith(header, a.id)
  expect(a.proposal.readRecordedFilePage).toHaveBeenCalledWith(args, signal)
  live.delete(a.id)
  await expect(history.read(a.id, args, signal)).rejects.toMatchObject(unavailable)
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(a.proposal.readFilePage).not.toHaveBeenCalled()
  expect(b.proposal.readRecordedFilePage).not.toHaveBeenCalled()
  const saved = decodeRecordedSource(history.decode(request, content))
  expect(recordedExcerpt(saved, { index: 0 })).toMatchObject({ text: page.content, offset: 4, bytes: 5 })
  expect(resolve).toHaveBeenCalledTimes(2)
})

it('rejects mismatched source, path, pins, native page coordinates and malformed records', () => {
  const { a, b, history, resolve, result, request, data, input } = fixture()
  const other = result(b)
  const content = JSON.stringify(data)
  for (const patch of [
    { sourceId: b.id },
    { sourceId: a.name },
    { path: 'other.txt' },
    { revision: other.revision },
    { version: other.version },
    { version: result(a, { ...page, version: 'f'.repeat(40) }).version },
    { offset: 0 },
  ])
    expect(history.decode(call(request.name, { ...input, ...patch }), content)).toBeUndefined()
  for (const patch of [
    { source: 'workspace' },
    { source: undefined },
    { sourceId: b.id },
    { revision: undefined },
    { revision },
    { version },
    { version: other.version },
    { nextOffset: 8 },
  ])
    expect(history.decode(request, JSON.stringify({ ...data, ...patch }))).toBeUndefined()
  expect(history.decode({ ...request, name: 'read_file' }, content)).toBeUndefined()
  expect(history.decode({ ...request, argumentsJson: '{' }, content)).toBeUndefined()
  expect(history.decode(request, 'null')).toBeUndefined()
  expect(history.decode(request, data)).toBeUndefined()
  expect(resolve).not.toHaveBeenCalled()
})

it('unpins request and result cursors and every search hit, rejecting a mixed page as a whole', () => {
  const { a, b, history, result, resolve } = fixture()
  const cursor = hash('query') + '.0.1.' + version
  const nextCursor = hash('query') + '.1.0.'
  const hit = { path, version, line: 2, column: 1, offset: 4, lineOffset: 4, matchBytes: 1, preview: 'A💡' }
  const matches = [hit, { ...hit, path: 'other.txt' }]
  const raw = { revision, matches, nextCursor }
  const data = result(a, raw)
  const other = result(b, raw)
  const request = (root) =>
    call('search_source_text', {
      sourceId: a.id,
      pattern: 'A',
      cursor: result(root, { nextCursor: cursor }).nextCursor,
    })
  const content = JSON.stringify(data)
  const decoded = history.decode(request(a), content)
  expect(decoded).toMatchObject({ tool: 'search_text', proposal: true, sourceId: a.id, sourceName: a.name })
  expect(JSON.parse(decoded.argumentsJson)).toEqual({ pattern: 'A', cursor })
  expect(JSON.parse(decoded.content)).toEqual({ ...raw, source: 'proposal' })
  expect(decodeRecordedSource(decoded)).toMatchObject({
    kind: 'search',
    items: matches.map((hit) => ({ ...hit, source: 'proposal', revision })),
    note: { pattern: 'A', continued: true },
  })
  expect(history.decode(request(b), content)).toBeUndefined()
  for (const patch of [
    { nextCursor },
    { nextCursor: other.nextCursor },
    { revision: other.revision },
    { matches: [data.matches[0], other.matches[1]] },
    { matches: [data.matches[0], { ...data.matches[1], path }] },
    { matches: [data.matches[0], { ...data.matches[1], line: 0 }] },
  ])
    expect(history.decode(request(a), JSON.stringify({ ...data, ...patch }))).toBeUndefined()
  const empty = result(a, { revision, matches: [], nextCursor: null })
  expect(decodeRecordedSource(history.decode(request(a), JSON.stringify(empty)))).toMatchObject({
    items: [],
    note: { empty: true, continued: false },
  })
  expect(resolve).not.toHaveBeenCalled()
})

it('keeps workspace search hits independent of the primary proposal', () => {
  const { header, project, resolve, data } = fixture()
  const root = { id: hash('plain'), directoryId: hash('plain-dir'), name: 'shared', membership: hash('m') }
  const saved = { ...project, roots: [...project.roots, root] }
  const history = projectSourceHistory({ ...header, projectSources: saved }, { resolve })
  const input = { sourceId: root.id, pattern: 'A' }
  const hit = {
    path,
    version: hash('plain-file'),
    line: 1,
    column: 1,
    offset: 0,
    lineOffset: 0,
    matchBytes: 1,
    preview: 'A',
  }
  const result = { sourceId: root.id, source: 'workspace', sourceName: root.name, matches: [{ ...hit }] }
  sourcePins(saved, root).encode(result)
  const content = JSON.stringify(result)
  const decoded = history.decode(call('search_source_text', input), content)
  expect(decoded).toMatchObject({ proposal: false, sourceId: root.id, sourceName: root.name })
  const source = decodeRecordedSource(decoded)
  expect(source.items).toEqual([{ ...hit, tool: 'search_text', index: 0, source: 'workspace' }])
  expect(recordedExcerpt(source, { index: 0 })).toMatchObject({ text: 'A', offset: null })
  const foreign = call('search_source_text', { ...input, revision: data.revision })
  expect(history.decode(foreign, content)).toBeUndefined()
  expect(resolve).not.toHaveBeenCalled()
})

it('rejects ambiguous journal identities and proposal aliases before consulting a resolver', async () => {
  const { main, a, b, header, project, resolve, request, data } = fixture()
  const [row] = project.roots
  for (const changed of [
    {},
    { ...header, proposal: undefined },
    { ...header, proposal: { ...main.binding, ref: a.binding.ref } },
    { ...header, proposal: { ...main.binding, repositoryId: a.binding.repositoryId } },
    { ...header, directoryId: a.directoryId },
    { ...header, projectSources: { ...project, owner: a.id } },
    { ...header, projectSources: { ...project, roots: [row, row] } },
    { ...header, projectSources: { ...project, roots: [row, { ...row, id: b.id }] } },
  ]) {
    const history = projectSourceHistory(changed, { resolve })
    expect(history.decode(request, JSON.stringify(data))).toBeUndefined()
    await expect(history.read(a.id, args, signal)).rejects.toMatchObject(unavailable)
  }
  expect(resolve).not.toHaveBeenCalled()
})

it('prevents proposal substitution, downgrade to a workspace and reads after cancellation', async () => {
  const { main, a, b, history, live, resolve } = fixture()
  for (const replacement of [
    main,
    { ...a, directoryId: b.directoryId },
    { ...a, binding: b.binding, proposal: b.proposal },
    { ...a, proposal: undefined },
    { ...a, proposal: undefined, binding: undefined },
  ]) {
    live.set(a.id, replacement)
    await expect(history.read(a.id, args, signal)).rejects.toMatchObject(unavailable)
  }
  const controller = new AbortController()
  resolve.mockImplementationOnce(async () => {
    controller.abort()
    return a
  })
  await expect(history.read(a.id, args, controller.signal)).rejects.toBe(controller.signal.reason)
  for (const root of [main, a, b]) expect(root.proposal.readRecordedFilePage).not.toHaveBeenCalled()
})

it('reads the workspace receipt from its live folder and keeps the excerpt on revocation', async () => {
  const temp = await mkdtempDisposable(join(tmpdir(), 'neo-source-history-'))
  onTestFinished(() => temp.remove())
  const base = await realpath(temp.path)
  const project = randomUUID()
  async function folder(key) {
    const directory = join(base, key)
    await mkdir(directory)
    const { dev, ino } = await stat(directory, { bigint: true })
    await writeFile(join(directory, path), key + ' content')
    return { project, id: hash(key), directoryId: hash(dev + ':' + ino), name: 'shared', path: directory }
  }
  const main = await folder('main'),
    extra = await folder('extra')
  const catalog = { id: project, primaryFolderId: main.id, folders: [main, extra] }
  const workspace = main.path
  const directoryId = main.directoryId
  const roots = projectSources({
    owner: main.id,
    directoryId,
    workspace,
    lookup: async () => catalog,
    assertWorkspace: async () => {},
  })
  const header = { workspace, directoryId, projectSources: await roots.capture({ proposal: false }) }
  const primary = [await workspaceReadTool(workspace)]
  const tools = await projectSourceTools({ roots, header, primary })
  const tool = tools.find((t) => t.definition.name === 'read_source_file')
  const input = { sourceId: extra.id, path, maxBytes: 5 }
  const { content } = await tool.execute(input, { signal })
  const history = projectSourceHistory(header, roots)
  const request = call(tool.definition.name, input)
  const decoded = history.decode(request, content)
  expect(decoded).toMatchObject({ sourceId: extra.id, sourceName: extra.name, proposal: false })
  const saved = decodeRecordedSource(decoded)
  const query = { path, version: saved.items[0].version, offset: saved.nextOffset }
  await expect(history.read(extra.id, query, signal)).resolves.toMatchObject({
    source: 'workspace',
    content: ' content',
    ...query,
  })
  await writeFile(join(extra.path, path), 'changed')
  await expect(history.read(extra.id, query, signal)).rejects.toMatchObject({ code: 'FILE_CHANGED' })
  catalog.folders = [main]
  await expect(history.read(extra.id, query, signal)).rejects.toMatchObject(unavailable)
  expect(decodeRecordedSource(history.decode(request, content)).content).toBe('extra')
})
