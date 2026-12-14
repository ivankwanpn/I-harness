import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempDisposable, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openTextSession } from '@ih-neo/core'
import { newProposalBinding, openGitProposal, trackedAndUnignoredFiles } from '@ih-neo/git-workspace'
import {
  findFilesTool,
  searchContent,
  searchTextTool,
  workspaceEditTools,
  workspaceReadTool,
  workspaceSearchSource,
} from '@ih-neo/workspace-tools'
import { projectSourceTools, sourceApproval } from '../packages/local-session/src/project-source-tools.mjs'

const hash = (value) => createHash('sha256').update(value).digest('hex')
const owner = hash('primary')
const text = 'shared line\nshared again\n'
const context = () => ({
  sessionId: 'session',
  inputId: 'input',
  start: 1,
  request: 2,
  callId: randomUUID(),
  signal: new AbortController().signal,
})

async function folder(key) {
  const temp = await mkdtempDisposable(join(tmpdir(), 'neo-source-'))
  onTestFinished(() => temp.remove())
  const workspace = join(await realpath(temp.path), 'src')
  await mkdir(workspace)
  const identity = await stat(workspace, { bigint: true })
  const directoryId = hash(identity.dev + ':' + identity.ino)
  await writeFile(join(workspace, 'same.txt'), text)
  await writeFile(join(workspace, 'other.txt'), 'second file\n')
  return { id: hash(key), directoryId, name: 'src', workspace, identity }
}

async function repository(key) {
  const root = await folder(key)
  const file = (...parts) => join(root.workspace, ...parts)
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.autocrlf=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@localhost',
        ...args,
      ],
      {
        cwd: root.workspace,
        windowsHide: true,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TEMP: tmpdir(),
          TMP: tmpdir(),
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_AUTHOR_DATE: '2025-01-01T00:00:00Z',
          GIT_COMMITTER_DATE: '2025-01-01T00:00:00Z',
        },
      },
    )
  git('init', '-q')
  git('add', 'same.txt', 'other.txt')
  git('commit', '-qm', 'base')
  root.binding = await newProposalBinding(root.workspace)
  root.proposal = await openGitProposal(root.workspace, root.binding)
  await writeFile(file('same.txt'), 'dirty ' + key)
  const index = await readFile(file('.git', 'index'))
  return {
    ...root,
    async unchanged() {
      expect(await readFile(file('.git', 'index'))).toEqual(index)
      expect(await readFile(file('same.txt'), 'utf8')).toBe('dirty ' + key)
      await expect(stat(file('new.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    },
  }
}

async function session(sources, main) {
  const live = new Map(sources.map((r) => [r.id, r]))
  const template = sources.find((r) => r.proposal)
  const header = {
    ...(main && { workspaceEdits: true, directoryId: main.directoryId }),
    projectSources: {
      version: 1,
      owner,
      projectId: randomUUID(),
      roots: sources.map(({ id, directoryId, name, binding }) => ({
        id,
        directoryId,
        name,
        ...(binding && { proposal: binding }),
      })),
    },
  }
  if (template)
    header.proposal = {
      ...template.binding,
      ref: 'refs/ih-neo/proposals/' + randomUUID(),
      repositoryId: hash('primary repository'),
    }
  const roots = {
    list: vi.fn(async () =>
      [...live.values()].map(({ id, name, workspace, directoryId, binding }) => ({
        id,
        name,
        workspace,
        directoryId,
        available: true,
        writable: !!binding,
      })),
    ),
    resolve: vi.fn(async (_header, id) => {
      if (!live.has(id)) throw Error('Private catalog failure in ' + sources[0].workspace)
      return live.get(id)
    }),
  }
  const search = vi.fn((root, args, signal) =>
    searchContent(
      (s) =>
        root.proposal
          ? root.proposal.contentSource(s)
          : workspaceSearchSource(root.workspace, root.identity, trackedAndUnignoredFiles, s),
      args,
      signal,
    ),
  )
  const primary = [
    ...(template ? template.proposal.tools(true) : [await workspaceReadTool((main ?? sources[0]).workspace)]),
    findFilesTool(vi.fn()),
    searchTextTool(vi.fn()),
    ...(main ? workspaceEditTools(main.workspace, main.identity) : []),
  ]
  const primaryCall = vi.fn(() => {
    throw Error('Called the primary executor')
  })
  for (const tool of primary) tool.execute = primaryCall
  const mount = async (writable) => {
    const tools = await projectSourceTools({ roots, header, primary, writable, search })
    const get = (name) => tools.find((t) => t.definition.name === name)
    const run = (name, args, ctx = context()) => get(name).execute(args, ctx)
    const read = async (...args) => {
      const result = await run(...args)
      expect(result.errorCode, result.content).toBeUndefined()
      return JSON.parse(result.content)
    }
    const approval = (name, args, effect = 'write') =>
      sourceApproval(tools, roots, header, { name, argumentsJson: JSON.stringify(args) }, effect)
    return { tools, get, run, read, approval }
  }
  return { live, header, roots, search, primary, primaryCall, mount }
}

it('leaves single-root sessions alone without consulting the catalog', async () => {
  const list = vi.fn(),
    resolve = vi.fn()
  expect(await projectSourceTools({ header: {}, roots: { list, resolve } })).toEqual([])
  expect(list).not.toHaveBeenCalled()
  expect(resolve).not.toHaveBeenCalled()
})

it('dispatches working-tree reads and searches by pinned id, never by label or current folder', async () => {
  const a = await folder('left'),
    b = await folder('right')
  await writeFile(join(b.workspace, 'same.txt'), 'other source')
  const { live, roots, search, header, primaryCall, mount } = await session([a, b])
  const { tools, run, read } = await mount(true)
  expect(tools.map((t) => t.definition.name)).toEqual([
    'list_project_sources',
    'read_source_file',
    'find_source_files',
    'search_source_text',
  ])
  expect(roots.list).not.toHaveBeenCalled()
  expect(roots.resolve).not.toHaveBeenCalled()
  live.set(hash('added'), { ...b, id: hash('added') })
  const list = await read('list_project_sources', {})
  expect(list.sources).toEqual(
    [a, b].map(({ id, name }) => ({ id, name, source: 'workspace', writable: false })),
  )
  expect(roots.list).toHaveBeenCalledWith(header)
  for (const sourceId of [undefined, owner, a.name, hash('added')]) {
    expect((await run('read_source_file', { sourceId, path: 'same.txt' })).errorCode).toBeTruthy()
  }
  expect(roots.resolve).not.toHaveBeenCalled()
  const args = { sourceId: a.id, path: 'same.txt' }
  const page = await run('read_source_file', { ...args, maxBytes: 6, inline: true })
  expect(page.inline).toBe(true)
  const first = JSON.parse(page.content)
  expect(first).toMatchObject({ sourceId: a.id, sourceName: a.name, content: 'shared', nextOffset: 6 })
  expect((await read('read_source_file', { ...args, sourceId: b.id })).content).toBe('other source')
  const more = { ...args, offset: first.nextOffset, version: first.version }
  expect((await read('read_source_file', more)).content).toBe(text.slice(6))
  expect((await run('read_source_file', { ...more, sourceId: b.id })).errorCode).toBeTruthy()
  expect((await run('read_source_file', { ...args, path: '../outside' })).errorCode).toBe(
    'WORKSPACE_PATH_DENIED',
  )

  const ctx = context()
  const query = { sourceId: a.id, pattern: 'shared', limit: 1 }
  const hits = await read('search_source_text', query, ctx)
  expect(search).toHaveBeenCalledWith(a, { pattern: 'shared', limit: 1 }, ctx.signal)
  expect(hits.matches[0].version).toBe(first.version)
  const cursor = hits.nextCursor
  expect((await read('search_source_text', { ...query, cursor })).matches[0].line).toBe(2)
  expect((await run('search_source_text', { ...query, cursor, sourceId: b.id })).errorCode).toBeTruthy()
  const found = await read('find_source_files', { sourceId: a.id, limit: 1 })
  expect(found.nextCursor).toBeTruthy()
  expect((await read('find_source_files', { sourceId: a.id, cursor: found.nextCursor })).items).toEqual([
    { path: 'same.txt', kind: 'file' },
  ])
  expect(
    (await run('find_source_files', { sourceId: b.id, cursor: found.nextCursor })).errorCode,
  ).toBeTruthy()
  expect(primaryCall).not.toHaveBeenCalled()
}, 15000)

it('checks membership and directory identity at dispatch and hides private resolver failures', async () => {
  const a = await folder('before'),
    b = await folder('after')
  const { live, mount, roots } = await session([a, b])
  const { run, read } = await mount(false)
  const args = { sourceId: a.id, path: 'same.txt' }
  await read('read_source_file', args)
  for (const replacement of [b, { ...b, id: a.id }, { ...a, identity: b.identity }]) {
    live.set(a.id, replacement)
    expect((await run('read_source_file', args)).errorCode).toBe('PROJECT_SOURCE_UNAVAILABLE')
  }
  live.delete(a.id)
  const result = await run('read_source_file', args)
  expect(result.errorCode).toBe('PROJECT_SOURCE_UNAVAILABLE')
  expect(result.content).not.toContain(a.workspace)
  expect(roots.resolve).toHaveBeenCalledTimes(5)
  expect((await read('list_project_sources', {})).sources.map((s) => s.id)).toEqual([b.id])
  expect((await read('read_source_file', { ...args, sourceId: b.id })).content).toBe(text)
  const signal = AbortSignal.abort(Error('cancelled'))
  await expect(run('read_source_file', args, { ...context(), signal })).rejects.toBe(signal.reason)
})

const createWorkspace = 'create_source_workspace_file'
const editWorkspace = 'edit_source_workspace_file'

it('creates and edits only in the selected source workspace and returns reusable version pins', async () => {
  const main = await folder('primary'),
    a = await folder('left'),
    b = await folder('right')
  const { mount, primaryCall } = await session([a, b], main)
  const { tools, read, run, approval } = await mount(true)
  const writes = tools.filter((t) => t.effect === 'write')
  expect(writes.map((t) => t.definition.name)).toEqual([createWorkspace, editWorkspace])
  for (const tool of writes) {
    expect(tool).toMatchObject({ confirmEachCall: true, requiresLiveAdmission: true })
    expect(tool.definition.inputSchema.required).toContain('sourceId')
  }
  const ctx = { ...context(), liveAdmission: true }
  const list = await read('list_project_sources', {}, ctx)
  expect(list.sources).toEqual(
    [a, b].map(({ id, name }) => ({ id, name, source: 'workspace', writable: true })),
  )
  const source = { id: a.id, name: a.name, workspace: a.workspace, proposalRef: null }
  const file = { sourceId: a.id, path: 'same.txt' }
  expect(await approval('read_source_file', file, 'read')).toEqual(source)
  const first = await read('read_source_file', file)
  const other = await read('read_source_file', { ...file, sourceId: b.id })
  const change = { ...file, version: first.version, oldText: 'shared line', newText: 'edited' }
  for (const wrong of [
    { ...change, version: other.version },
    { ...change, version: hash('unscoped') },
    { ...change, path: 'other.txt' },
  ]) {
    expect(await approval(editWorkspace, wrong)).toBeNull()
    expect((await run(editWorkspace, wrong, ctx)).errorCode).toBe('STALE_PROJECT_SOURCE')
  }
  expect(await approval(editWorkspace, change)).toEqual({ ...source, workspaceEdits: true })
  const edited = await read(editWorkspace, change, ctx)
  expect(edited).toMatchObject({ ...file, source: 'workspace', sourceName: a.name })
  expect((await read('read_source_file', { ...file, version: edited.version })).content).toBe(
    'edited\nshared again\n',
  )
  expect((await run(editWorkspace, change, ctx)).errorCode).toBe('FILE_CHANGED')

  const create = { sourceId: a.id, path: 'new.txt', content: 'created' }
  expect(await approval(createWorkspace, create)).toEqual({ ...source, workspaceEdits: true })
  const created = await read(createWorkspace, create, ctx)
  expect(created).toMatchObject({ source: 'workspace', sourceId: a.id, path: create.path })
  const reopened = await mount(true)
  const page = await reopened.read('read_source_file', {
    sourceId: a.id,
    path: create.path,
    version: created.version,
  })
  expect(page.content).toBe(create.content)
  for (const root of [main, b]) {
    expect(await readFile(join(root.workspace, file.path), 'utf8')).toBe(text)
    await expect(stat(join(root.workspace, create.path))).rejects.toMatchObject({ code: 'ENOENT' })
  }
  expect(primaryCall).not.toHaveBeenCalled()
})

it('limits source workspace writes to live, confirmed native tools of new ordinary sessions', async () => {
  const main = await folder('primary'),
    a = await folder('source')
  const { header, primary, mount } = await session([a], main)
  const args = { sourceId: a.id, path: 'blocked.txt', content: 'denied' }
  const active = await mount(true)
  for (const cold of [context(), { ...context(), liveAdmission: false }]) {
    expect((await active.read('list_project_sources', {}, cold)).sources[0].writable).toBe(false)
    expect((await active.run(createWorkspace, args, cold)).errorCode).toBe('PROJECT_SOURCE_READ_ONLY')
  }
  expect(await active.approval('create_workspace_file', args)).toBeUndefined()
  expect(await active.approval('custom_' + createWorkspace, args)).toBeUndefined()
  expect(await active.approval(createWorkspace, args, 'read')).toBeUndefined()
  async function restricted(writable) {
    const { tools, read } = await mount(writable)
    expect(tools.every((tool) => tool.effect === 'read')).toBe(true)
    const list = await read('list_project_sources', {}, { ...context(), liveAdmission: true })
    expect(list.sources[0].writable).toBe(false)
  }
  for (const writable of [false, 'true']) await restricted(writable)
  for (const patch of [
    { workspaceEdits: undefined },
    { workspaceEdits: 'true' },
    { proposal: {} },
    { preset: {} },
  ]) {
    Object.assign(header, patch)
    await restricted(true)
    expect(await active.approval(createWorkspace, args)).toBeNull()
    Object.assign(header, { workspaceEdits: true, proposal: undefined, preset: undefined })
  }
  const [create, edit] = primary.splice(-2)
  primary.push(
    { ...create, definition: { ...create.definition, name: 'custom_create_workspace_file' } },
    { ...create, confirmEachCall: false },
    { ...edit, requiresLiveAdmission: false },
    { ...edit, effect: 'read' },
  )
  await restricted(true)
  await expect(stat(join(a.workspace, args.path))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('rejects source workspace substitutions at approval and again at dispatch', async () => {
  const a = await folder('granted'),
    b = await folder('unrelated')
  const { live, mount } = await session([a], await folder('primary'))
  const { approval, run } = await mount(true)
  const args = { sourceId: a.id, path: 'new.txt', content: 'blocked' }
  const ctx = { ...context(), liveAdmission: true }
  expect(await approval(createWorkspace, args)).toMatchObject({ workspaceEdits: true })
  live.set(b.id, b)
  expect(await approval(createWorkspace, { ...args, sourceId: b.id })).toBeNull()
  for (const replacement of [
    b,
    { ...b, id: a.id },
    { ...b, id: a.id, directoryId: a.directoryId },
    { ...a, workspace: '.' },
    { ...a, proposal: {} },
  ]) {
    live.set(a.id, replacement)
    expect(await approval(createWorkspace, args)).toBeNull()
    expect((await run(createWorkspace, args, ctx)).errorCode).toBe('PROJECT_SOURCE_UNAVAILABLE')
  }
  live.set(a.id, a)
  for (const path of ['../new.txt', join(b.workspace, args.path)]) {
    const outside = { ...args, path }
    expect(await approval(createWorkspace, outside)).toBeNull()
    expect((await run(createWorkspace, outside, ctx)).errorCode).toBe('WORKSPACE_PATH_DENIED')
  }
  for (const root of [a, b])
    await expect(stat(join(root.workspace, args.path))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('keeps proposal approvals distinct from source workspace permissions', async () => {
  const bound = await folder('proposal'),
    plain = await folder('plain')
  bound.binding = {
    kind: 'git-proposal-v1',
    base: 'a'.repeat(40),
    repositoryId: hash('repository'),
    ref: 'refs/ih-neo/proposals/' + randomUUID(),
  }
  bound.proposal = {
    tools: () => [
      { effect: 'write', definition: { name: 'create_file', inputSchema: { type: 'object', properties: {} } } },
    ],
  }
  const { mount } = await session([bound, plain], await folder('primary'))
  const { get, read, approval } = await mount(true)
  expect(get(createWorkspace)).toBeUndefined()
  expect(get(editWorkspace)).toBeUndefined()
  const list = await read('list_project_sources', {}, { ...context(), liveAdmission: true })
  expect(list.sources.map((s) => [s.source, s.writable])).toEqual([
    ['proposal', true],
    ['workspace', false],
  ])
  expect(await approval('create_source_file', { sourceId: plain.id })).toBeNull()
  expect(await approval('create_source_file', { sourceId: bound.id })).toEqual({
    id: bound.id,
    name: bound.name,
    workspace: bound.workspace,
    proposalRef: bound.binding.ref,
  })
})

it('isolates identical commits and writes only through the selected proposal', async () => {
  const a = await repository('A'),
    b = await repository('B'),
    plain = await folder('plain')
  expect(a.binding.repositoryId).not.toBe(b.binding.repositoryId)
  expect(a.binding.base).toBe(b.binding.base)
  const { live, primary, primaryCall, mount } = await session([a, b, plain])
  const edit = primary.find((t) => t.definition.name === 'edit_file')
  edit.confirmEachCall = true
  edit.requiredApprovalPolicy = 'ask-changes'
  const { tools, get, run, read } = await mount(true)
  expect(tools).toHaveLength(8)
  expect(get('edit_source_file')).toMatchObject({
    effect: 'write',
    requiresLiveAdmission: true,
    confirmEachCall: true,
    requiredApprovalPolicy: 'ask-changes',
  })
  expect(edit.definition.inputSchema.properties).not.toHaveProperty('sourceId')
  for (const tool of tools.slice(1)) {
    expect(tool.definition.inputSchema.required).toContain('sourceId')
    expect((await tool.execute({}, context())).errorCode).toBeTruthy()
  }
  for (const writable of [false, 'true']) {
    const restricted = await mount(writable)
    expect(restricted.tools.map((t) => t.effect)).toEqual(Array(5).fill('read'))
    expect((await restricted.read('list_project_sources', {})).sources.every((s) => !s.writable)).toBe(true)
  }
  const args = { sourceId: a.id, path: 'same.txt' }
  const first = await read('read_source_file', args)
  const other = await read('read_source_file', { ...args, sourceId: b.id })
  expect(first).toMatchObject({ content: text, source: 'proposal', sourceId: a.id })
  expect(other.content).toBe(text)
  expect(first.revision).not.toBe(other.revision)
  expect(first.version).not.toBe(other.version)
  const dir = await read('list_source_directory', { sourceId: a.id, limit: 1 })
  expect(dir.revision).toBe(first.revision)
  const files = await read('find_source_files', { sourceId: a.id, limit: 1 })
  expect(files.revision).toBe(first.revision)
  const hits = await read('search_source_text', { sourceId: a.id, pattern: 'shared' })
  expect(hits.revision).toBe(first.revision)
  expect(hits.matches[0].version).toBe(first.version)
  const create = { sourceId: a.id, path: 'new.txt', content: 'new\n', revision: dir.revision }
  const change = {
    ...args,
    revision: hits.revision,
    version: hits.matches[0].version,
    oldText: 'shared line',
    newText: 'edited',
  }
  const patch = {
    sourceId: a.id,
    revision: first.revision,
    versions: { 'same.txt': other.version },
    input: '*** Begin Patch\n*** Update File: same.txt\n@@\n-edited\n+patched\n*** End Patch',
  }
  expect((await run('create_source_file', { ...create, sourceId: plain.id })).errorCode).toBe(
    'PROJECT_SOURCE_READ_ONLY',
  )
  expect((await run('create_source_file', { ...create, sourceId: b.id })).errorCode).toBe(
    'STALE_PROJECT_SOURCE',
  )
  expect((await run('edit_source_file', { ...change, version: other.version })).errorCode).toBe(
    'STALE_PROJECT_SOURCE',
  )
  expect((await run('apply_source_patch', patch)).errorCode).toBe('STALE_PROJECT_SOURCE')
  live.set(a.id, { ...a, proposal: undefined, binding: undefined })
  expect((await run('read_source_file', args)).errorCode).toBe('PROJECT_SOURCE_UNAVAILABLE')
  expect((await run('edit_source_file', change)).errorCode).toBe('PROJECT_SOURCE_UNAVAILABLE')
  live.set(a.id, { ...a, proposal: b.proposal, binding: b.binding })
  expect((await run('edit_source_file', change)).errorCode).toBe('PROJECT_SOURCE_UNAVAILABLE')
  live.set(a.id, a)

  const edited = await read('edit_source_file', change)
  expect(edited.ref).toBe(a.binding.ref)
  expect((await run('create_source_file', create)).errorCode).toBe('STALE_PROPOSAL')
  const created = await read('create_source_file', { ...create, revision: edited.revision })
  expect(created.ref).toBe(a.binding.ref)
  const patched = await read('apply_source_patch', {
    ...patch,
    revision: created.revision,
    versions: { 'same.txt': edited.version },
  })
  expect(patched.parent).toBe(created.revision)
  expect(patched.changes[0].before.version).toBe(edited.version)
  const reopened = await mount(false)
  const final = await reopened.read('read_source_file', {
    ...args,
    revision: patched.revision,
    version: patched.changes[0].after.version,
  })
  expect(final.content).toBe('patched\nshared again\n')
  expect((await read('read_source_file', { ...args, sourceId: b.id })).content).toBe(text)
  expect((await b.proposal.status()).revision).toBe(b.binding.base)
  await a.unchanged()
  await b.unchanged()
  expect(primaryCall).not.toHaveBeenCalled()
}, 60000)

async function approvalResults(tools, calls, requestApproval) {
  const facts = []
  const journal = {
    sessionId: 'approval',
    supportsToolFacts: true,
    read: async () => [],
    subscribe: () => () => {},
    async append(after, fact) {
      expect(after).toBe(facts.length)
      facts.push(fact)
      return { revision: facts.length, fact }
    },
  }
  const model = {
    generate: async ({ step, start }) => (step === start ? { type: 'tools', calls } : { type: 'end' }),
  }
  const chat = await openTextSession(journal, model, { tools, requestApproval })
  onTestFinished(() => chat.close())
  await chat.submit('request', 'Create a file.', { approval: 'ask-changes' })
  expect((await chat.settled('request')).status).toBe('completed')
  return facts.filter((f) => f.type === 'tool/result').map((f) => f.errorCode)
}

it('confirms each source workspace write and rechecks a revocation during approval', async () => {
  const a = await folder('approval')
  const { live, roots, header, mount } = await session([a], await folder('primary'))
  const { tools, read } = await mount(true)
  const args = { sourceId: a.id, path: 'new.txt', content: 'blocked' }
  const calls = ['denied', 'revoked', 'retry'].map((id) => ({
    id,
    name: createWorkspace,
    argumentsJson: JSON.stringify(args),
  }))
  const decisions = []
  const results = await approvalResults(tools, calls, async (call, ctx, effect, info) => {
    const source = await sourceApproval(tools, roots, header, call, effect)
    if (!source) return 'deny'
    decisions.push({ id: call.id, source: source.id, live: ctx.liveAdmission, confirm: info.confirmEachCall })
    if (call.id === 'denied') return 'deny'
    live.delete(a.id)
    return 'allow'
  })
  expect(decisions).toEqual(
    ['denied', 'revoked'].map((id) => ({ id, source: a.id, live: true, confirm: true })),
  )
  expect(results).toEqual(['TOOL_APPROVAL_DENIED', 'PROJECT_SOURCE_UNAVAILABLE', 'TOOL_APPROVAL_DENIED'])
  expect(await read('list_project_sources', {})).toEqual({ sources: [] })
  await expect(stat(join(a.workspace, args.path))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('asks for the exact source write and rechecks a grant removed during approval', async () => {
  const a = await repository('approval')
  const { live, roots, mount } = await session([a])
  const { tools, read } = await mount(true)
  const { revision } = await read('list_source_directory', { sourceId: a.id })
  roots.resolve.mockClear()
  const args = { sourceId: a.id, revision, path: 'new.txt', content: 'proposal' }
  const calls = ['denied', 'revoked'].map((id) => ({
    id,
    name: 'create_source_file',
    argumentsJson: JSON.stringify(args),
  }))
  const decisions = []
  const results = await approvalResults(tools, calls, async (call, _ctx, effect) => {
    decisions.push({ call, effect })
    if (call.id === 'denied') return 'deny'
    live.delete(a.id)
    return 'allow'
  })
  expect(decisions).toEqual(calls.map((call) => ({ call, effect: 'write' })))
  expect(roots.resolve).toHaveBeenCalledTimes(1)
  expect(results).toEqual(['TOOL_APPROVAL_DENIED', 'PROJECT_SOURCE_UNAVAILABLE'])
  expect((await a.proposal.status()).revision).toBe(a.binding.base)
  await a.unchanged()
}, 30000)
