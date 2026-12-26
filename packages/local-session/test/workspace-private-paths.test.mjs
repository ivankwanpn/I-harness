import { link, mkdir, mkdtempDisposable, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { readTextJournal } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { searchFileIndex, workspaceFileReader } from '@ih-neo/workspace-tools'

const signal = new AbortController().signal
const denied = { code: 'WORKSPACE_PATH_DENIED' }
const locationError = { code: 'COMMAND_OUTPUT_LOCATION_INVALID' }
const sessionId = 'visible'
const secret = 'PRIVATE_FIXTURE_DATA'
const sample = 'regular/notes.txt'

async function fixture() {
  const temp = await mkdtempDisposable(path.join(tmpdir(), 'neo-private-paths-'))
  const base = await realpath(temp.path)
  const workspace = path.join(base, 'project')
  const file = name => path.join(workspace, name)
  await mkdir(file('regular'), { recursive: true })
  await writeFile(file(sample), 'visible fixture')
  const settings = path.join(base, 'config')
  vi.stubEnv('IH_CONFIG_DIR', settings)
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await temp.remove()
  })
  return { workspace, base, file, settings }
}

async function queryTools(ws, paths) {
  const loc = ws.location(sessionId, { workspaceEdits: true })
  const call = (id, name, args) => ({ id, name, argumentsJson: JSON.stringify(args) })
  const calls = [
    ...paths.map((path, i) => call('private-' + i, 'read_file', { path })),
    call('public', 'read_file', { path: sample }),
    call('list', 'find_files', { query: '' }),
    call('matches', 'search_text', { pattern: 'fixture', caseSensitive: false }),
  ]
  let sent = false
  const model = {
    async generate(request, emit) {
      if (!sent) {
        sent = true
        expect(request.tools.map(t => t.name)).not.toContain('list_directory')
        return { type: 'tools', calls }
      }
      expect(JSON.stringify(request.messages)).not.toContain(secret)
      emit('Done')
      return { type: 'end' }
    },
  }
  return withResource(await loc.writer(false), async log => {
    await withResource(await loc.execute(log, model), async active => {
      await active.submit('review', 'Check project files.', model, true)
      expect((await active.session.settled('review')).status).toBe('completed')
    })
    return Object.fromEntries(readTextJournal(log)
      .filter(r => r.fact.type === 'tool/result').map(r => [r.fact.callId, r.fact]))
  })
}

it('excludes other sessions, prior command output and configuration from the mounted tools and workers', async () => {
  const { workspace, file } = await fixture()
  const home = file('state')
  vi.stubEnv('IH_CONFIG_DIR', file('settings'))
  const paths = ['state/sessions/other/journal.txt', 'state/managed-command-output/runs/prior/out.txt',
    'settings/settings.json']
  for (const name of paths) {
    await mkdir(path.dirname(file(name)), { recursive: true })
    await writeFile(file(name), JSON.stringify({ fake: secret }))
  }
  await mkdir(file('state-sibling'))
  await writeFile(file('state-sibling/note.txt'), 'ordinary')
  await symlink(home, file('shortcut'), process.platform === 'win32' ? 'junction' : 'dir')
  await link(file(paths[2]), file('alias.txt'))
  await withResource(await localWorkspace(workspace, { home, managedCommands: true }), async ws => {
    expect(ws.workspaceCommandTools()).toEqual([])
    const tools = Object.fromEntries(ws.workspaceChatTools().map(t => [t.definition.name, t]))
    expect(tools.read_git_changes).toBeUndefined()
    const blocked = [...paths, 'regular/../state/sessions/other/journal.txt', 'shortcut/sessions/other/journal.txt', 'alias.txt']
    if (process.platform === 'win32') blocked.push('SeTtInGs\\settings.json')
    const results = await queryTools(ws, blocked)
    for (const [i, name] of blocked.entries()) {
      expect(results['private-' + i], name).toMatchObject({ errorCode: denied.code })
      await expect(ws.previewFile(sessionId, false, undefined, { path: name }, signal)).rejects.toMatchObject(denied)
    }
    expect(JSON.parse(results.public.content).content).toBe('visible fixture')
    const names = JSON.parse(results.list.content).items.map(row => row.path)
    expect(names).toEqual(['regular/', 'state-sibling/'])
    expect(JSON.parse(results.matches.content).matches.map(hit => hit.path)).toEqual([sample])
    const index = await ws.filePickerIndex(sessionId, false, signal)
    expect((await searchFileIndex(index, { query: 'state/' }, signal)).items).toEqual([])
    await withResource(ws.backgroundJobs(), async jobs => {
      const job = await ws.relatedCode.start(sessionId, 'private-search', { text: 'fixture' }, jobs)
      expect(await jobs.join(sessionId, job.id)).toMatchObject({ status: 'completed' })
      const page = await ws.relatedCode.page(sessionId, { id: job.id }, jobs)
      expect(page.hits.map(hit => hit.path)).toEqual([sample])
    })
    const read = await workspaceFileReader(workspace)
    for (const name of paths) {
      const { version } = await read({ path: name }, signal)
      expect(await tools.edit_workspace_file.execute({
        path: name, version, oldText: secret, newText: 'replaced',
      }, { signal })).toMatchObject({ errorCode: denied.code })
      expect(await readFile(file(name), 'utf8')).toContain(secret)
    }
    for (const name of ['state/sessions/a.txt', 'settings/config.txt', 'shortcut/new.txt']) {
      expect(await tools.create_workspace_file.execute({ path: name, content: 'x' }, { signal }))
        .toMatchObject({ errorCode: denied.code })
      await expect(stat(file(name))).rejects.toMatchObject({ code: 'ENOENT' })
    }
    const { version } = JSON.parse(results.public.content)
    expect(await tools.edit_workspace_file.execute({
      path: sample, version, oldText: 'visible', newText: 'edited',
    }, { signal })).not.toHaveProperty('errorCode')
    expect(await readFile(file(sample), 'utf8')).toBe('edited fixture')
    await expect(ws.location('proposal', { propose: true }).writer(false)).rejects.toMatchObject(locationError)
  })
  for (const root of [home, file('state/sessions/other'), file('settings')])
    await expect(localWorkspace(root, { home })).rejects.toMatchObject(locationError)
})

it('protects an existing private output directory reached through a link outside the project', async () => {
  const { workspace, file, base } = await fixture()
  const home = path.join(base, 'home')
  await mkdir(home)
  await mkdir(file('prior-output'))
  await symlink(file('prior-output'), path.join(home, 'managed-command-output'),
    process.platform === 'win32' ? 'junction' : 'dir')
  await writeFile(file('prior-output/older.txt'), secret)
  await withResource(await localWorkspace(workspace, { home, managedCommands: true }), async ws => {
    expect(ws.managedCommandIssue).toBe(locationError.code)
    expect(ws.workspaceCommandTools()).toEqual([])
    await expect(ws.previewRecordedFile(null, { path: 'prior-output/older.txt' }, signal)).rejects.toMatchObject(denied)
    expect((await ws.searchText(sessionId, false, undefined, { pattern: secret }, signal)).matches).toEqual([])
  })
})

it('keeps a linked checkout usable without granting access to the parent worktree store', async () => {
  const { base } = await fixture()
  const home = path.join(base, 'home')
  const trees = path.join(home, 'worktrees')
  const checkout = path.join(trees, 'project (worktree 1)')
  await mkdir(checkout, { recursive: true })
  await expect(localWorkspace(trees, { home })).rejects.toMatchObject(locationError)
  await expect(localWorkspace(checkout, { home })).rejects.toMatchObject(locationError)
  // A linked worktree stores a .git file. No Git commands are needed for a file preview.
  await writeFile(path.join(checkout, '.git'), 'gitdir: fixture\n')
  await writeFile(path.join(checkout, 'normal.txt'), 'normal')
  await withResource(await localWorkspace(checkout, { home, managedCommands: true }), async ws => {
    expect(ws.managedCommandIssue).toBeUndefined()
    expect(ws.workspaceCommandTools()).toHaveLength(1)
    await expect(ws.previewRecordedFile(null, { path: 'normal.txt' }, signal))
      .resolves.toMatchObject({ content: 'normal' })
  })
})

it.each([true, false])('protects configuration alone before it is created below a linked parent (commands %s)', async managedCommands => {
  const { workspace, base, file } = await fixture()
  const alias = path.join(base, 'alias')
  await symlink(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
  vi.stubEnv('IH_CONFIG_DIR', path.join(alias, 'nested', 'config'))
  await withResource(await localWorkspace(workspace, { home: path.join(base, 'state'), managedCommands }), async ws => {
    expect(ws.managedCommandIssue).toBe(locationError.code)
    expect(ws.workspaceCommandTools()).toEqual([])
    const create = ws.workspaceChatTools().find(t => t.definition.name === 'create_workspace_file')
    const name = 'nested/config/settings.json'
    expect(await create.execute({ path: name, content: 'x' }, { signal })).toMatchObject({ errorCode: denied.code })
    await expect(stat(file('nested'))).rejects.toMatchObject({ code: 'ENOENT' })
    await mkdir(file('nested/config'), { recursive: true })
    await writeFile(file(name), secret)
    await expect(ws.previewRecordedFile(null, { path: name }, signal)).rejects.toMatchObject(denied)
    expect((await ws.searchText(sessionId, false, undefined, { pattern: secret }, signal)).matches).toEqual([])
    expect(await create.execute({ path: 'nested/visible.txt', content: 'public' }, { signal })).not.toHaveProperty('errorCode')
  })
})
