import { EventEmitter, on } from 'node:events'
import { mkdir, mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { toolJournalHeader } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { fixture as gitFixture, startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const writes = ['edit_workspace_file', 'create_workspace_file']
const read = { tool: 'read_file', id: 'read', args: { path: 'local.txt' } }
const create = { tool: 'create_workspace_file', id: 'create', args: { path: 'new.txt', content: '新增\n' } }
const edit = (version) => ({
  tool: 'edit_workspace_file',
  id: 'edit',
  args: { path: 'local.txt', version, oldText: 'working', newText: 'edited' },
})
const facts = (view, type) => view.events.map((e) => e.fact).filter((fact) => fact.type === type)

// A pre-existing main journal with no workspace edit capability, even before its first input.
async function legacyMain({ workspace, home }) {
  await withResource(await localWorkspace(workspace, { home, runtime }), async (ws) => {
    const storage = ws.storage
    const header = {
      ...toolJournalHeader('main'),
      workspace: process.platform === 'win32' ? ws.workspace.toLowerCase() : ws.workspace,
      directoryId: ws.directoryId,
    }
    await mkdir(ws.root, { recursive: true })
    const writer = await storage.createCommitLog({ root: ws.root, sessionId: 'main' }, { header })
    await writer.close()
  })
}

async function fixture({ git = false, entry = 'workspace' } = {}) {
  const root = await mkdtempDisposable(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-workspace-chat-'),
  )
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await root.remove()
  })
  const home = path.join(root.path, 'state')
  const settings = path.join(root.path, 'settings')
  await mkdir(settings)
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubEnv('IH_NEO_SEARCH_ENDPOINT', undefined)
  for (const key of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) vi.stubEnv(key, undefined)
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  vi.stubEnv('GIT_CEILING_DIRECTORIES', root.path)
  const repo = git && (await gitFixture(root.path))
  const workspace = repo ? repo.repo : path.join(root.path, 'workspace')
  const file = (name) => path.join(workspace, name)
  if (!repo) {
    await mkdir(workspace)
    await writeFile(file('local.txt'), 'working only\n')
  }
  async function gitState() {
    if (!repo) return (await readdir(workspace)).includes('.git')
    return {
      head: repo.git('rev-parse', 'HEAD'),
      branch: repo.git('symbolic-ref', 'HEAD'),
      index: await readFile(file('.git/index')),
      refs: repo.git('for-each-ref'),
    }
  }
  const before = await gitState()

  // One queue makes an unexpected automatic dispatch or an extra approval fail at the next step.
  const bus = new EventEmitter()
  const steps = on(bus, 'step', { signal: AbortSignal.timeout(20000) })
  const emit = (event) => bus.emit('step', event)
  async function next(type) {
    const [event] = (await steps.next()).value
    expect(event.type, event.code ?? event.item?.tool ?? event.result?.content).toBe(type)
    return event
  }
  let release
  const peer = await startLocalModels({
    handleTool({ offered, result }) {
      const gate = Promise.withResolvers()
      release = gate.resolve
      emit({ type: 'model', offered, result, reply: release })
      return gate.promise
    },
  })
  onTestFinished(() => peer.close())
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  const run = vi.fn()
  const config = { workspace, home, runtime, openLocalRunner: async () => ({ shell: 'powershell', run }) }
  if (entry === 'legacy') await legacyMain(config)
  const connect = () =>
    createDesktopHost(config, (event) => {
      if (event.type === 'fault' || (event.type === 'approval/pending' && event.item)) emit(event)
      if (event.type !== 'committed') return
      const { fact } = event.record
      if (['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(fact.type)) emit(fact)
    })
  let host = await connect()
  onTestFinished(async () => {
    release?.({ text: 'Stopped.' })
    await steps.return()
    await host.close()
  })
  const existingId = entry === 'main' || entry === 'legacy'
  const { sessionId } = existingId ? { sessionId: 'main' } : await host.request('create', { mode: entry })
  expect(sessionId).toMatch(/\S/)
  const request = (kind, params) => host.request(kind, { sessionId, ...params })
  async function open() {
    const view = await request('open')
    expect(view).toMatchObject({
      sessionId,
      fileSourceKind: 'workspace',
      proposal: null,
      fullAccessEligible: true,
      fullAccessActive: false,
    })
    if (entry === 'workspace' || entry === 'main') expect(view.workspaceEdits).toBe(true)
    else expect(view.workspaceEdits).toBeFalsy()
    expect(await gitState()).toEqual(before)
    return view
  }
  const blank = await open()
  expect(blank).toMatchObject({ headRevision: 0, inputCount: 0, events: [] })
  if (entry === 'main') {
    expect(blank.birth).toBeUndefined()
    expect(await host.request('list')).toEqual([])
  } else expect(blank.birth).toEqual(expect.any(String))

  async function model(callId) {
    const step = await next('model')
    expect(step.result?.id).toBe(callId)
    expect(step.offered).toContain('read_file')
    for (const tool of ['run_local_command', 'edit_file', 'create_file', 'apply_patch'])
      expect(step.offered).not.toContain(tool)
    return step
  }
  async function submit(inputId, approval = 'ask-changes', mode = 'workspace') {
    await request('submit', { inputId, text: 'Update the workspace notes.', mode, approval })
    return model()
  }
  async function pending(step, call, policy = 'ask-changes') {
    expect(step.offered).toContain(call.tool)
    step.reply(call)
    const { item } = await next('approval/pending')
    expect(item).toMatchObject({
      sessionId,
      callId: call.id,
      tool: call.tool,
      effect: call.tool === 'read_file' ? 'read' : 'write',
      source: { policy, proposalRef: null },
    })
    if (item.effect === 'write') expect(item.source.workspaceEdits).toBe(true)
    expect(JSON.parse(item.argumentsJson)).toEqual(call.args)
    return item
  }
  async function decide(item, decision) {
    await request('approval/decide', { token: item.token, decision })
    return model(item.callId)
  }
  async function denyThenAllow(step, call, unchanged) {
    const denied = await pending(step, { ...call, id: 'denied' })
    await unchanged()
    const retry = await decide(denied, 'deny')
    expect(retry.result.content).toContain('TOOL_APPROVAL_DENIED')
    await unchanged()
    const approved = await pending(retry, call)
    expect(approved.token).not.toBe(denied.token)
    await unchanged()
    return decide(approved, 'allow')
  }
  async function finish(step) {
    step.reply({ text: 'Done.' })
    await next('turn/end')
    const saved = await open()
    expect(saved.approval).toBeNull()
    expect(run).not.toHaveBeenCalled()
    return saved
  }
  async function reopen(propose = false) {
    await host.close()
    config.propose = propose
    host = await connect()
    return open()
  }
  return { file, request, submit, model, pending, decide, denyThenAllow, finish, reopen }
}

it.skipIf(!runtime)(
  'retains the ordinary workspace tools if saving a goal creates the session first',
  async () => {
    const f = await fixture({ entry: 'main' })
    await f.request('goal/edit', {
      command: {
        type: 'create',
        actor: 'user',
        commandId: 'goal-first',
        expected: null,
        objective: 'Inspect the notes.',
      },
    })
    await f.reopen()
    const first = await f.submit('after-goal')
    expect(first.offered).toEqual(expect.arrayContaining([...writes, 'read_git_changes']))
    await f.finish(first)
  },
)

it.skipIf(!runtime)('keeps an ordinary chat independent of --propose on restart', async () => {
  const f = await fixture()
  const { birth, selectionVersion } = await f.reopen(true)
  await expect(
    f.request('approval/native-full', { birth, selectionVersion, policy: 'full-access' }),
  ).resolves.toMatchObject({ birth, policy: 'full-access' })
  expect(await f.request('open')).toMatchObject({
    fileSourceKind: 'workspace',
    workspaceEdits: true,
    fullAccessActive: true,
    proposal: null,
  })
})

it.skipIf(!runtime).each([false, true])(
  'offers Git inspection only on request and never initializes or changes the index (Git root %s)',
  async (git) => {
    const f = await fixture({ git })
    let step = await f.submit('inspect')
    for (const view of ['status', 'staged', 'unstaged']) {
      expect(step.offered).toContain('read_git_changes')
      step.reply({ tool: 'read_git_changes', id: view, args: { view, path: 'local.txt' } })
      step = await f.model(view)
      const data = JSON.parse(step.result.content)
      if (!git) expect(data).toMatchObject({ available: false, reason: 'GIT_REPOSITORY_REQUIRED' })
      else if (view === 'status') expect(data.text).toContain('MM local.txt')
      else if (view === 'staged') expect(data.text).toContain('-base\n+staged only')
      else expect(data.text).toContain('-staged only\n+working only')
    }
    step.reply({ tool: 'read_git_changes', id: 'bad', args: { view: 'status', path: '../outside' } })
    step = await f.model('bad')
    expect(step.result.content).toContain('INVALID_GIT_ARGUMENTS')
    await f.finish(step)
  },
  30000,
)

function versionFrom(step) {
  const page = JSON.parse(step.result.content)
  expect(page).toMatchObject({
    path: 'local.txt',
    content: 'working only\n',
    version: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  return page.version
}

it.skipIf(!runtime).each([false, true])(
  'asks before creating a file in a new workspace chat and leaves Git untouched (Git root %s)',
  async (git) => {
    const f = await fixture({ git })
    const first = await f.submit('notes')
    expect(first.offered).toEqual(expect.arrayContaining(writes))
    const target = f.file(create.args.path)
    const done = await f.denyThenAllow(first, create, () =>
      expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' }),
    )
    expect(await readFile(target, 'utf8')).toBe(create.args.content)
    const saved = await f.finish(done)
    expect(facts(saved, 'tool/approval')).toMatchObject([
      { callId: 'denied', decision: 'deny' },
      { callId: 'create', decision: 'allow' },
    ])
    expect(facts(saved, 'tool/result').map((r) => r.errorCode)).toEqual(['TOOL_APPROVAL_DENIED', undefined])
    expect((await f.reopen()).birth).toBe(saved.birth)
  },
  30000,
)

it.skipIf(!runtime).each([false, true])(
  'edits the working copy in blank main without changing HEAD, index or refs (Git root %s)',
  async (git) => {
    const f = await fixture({ entry: 'main', git })
    const first = await f.submit('modify')
    expect(first.offered).toEqual(expect.arrayContaining(writes))
    first.reply(read)
    const page = await f.model(read.id)
    const call = edit(versionFrom(page))
    const target = f.file(call.args.path)
    const done = await f.denyThenAllow(page, call, () =>
      expect(readFile(target, 'utf8')).resolves.toBe('working only\n'),
    )
    expect(await readFile(target, 'utf8')).toBe('edited only\n')
    const saved = await f.finish(done)
    expect(facts(saved, 'tool/approval')).toMatchObject([
      { callId: 'denied', decision: 'deny' },
      { callId: 'edit', decision: 'allow' },
    ])
    expect(facts(saved, 'tool/result').map((r) => r.errorCode)).toEqual([
      undefined,
      'TOOL_APPROVAL_DENIED',
      undefined,
    ])
    expect((await f.reopen()).birth).toBe(saved.birth)
  },
  30000,
)

it.skipIf(!runtime)(
  'asks separately for read and edit under ask-all and preserves a competing change during approval',
  async () => {
    const f = await fixture()
    const first = await f.submit('check', 'ask-all')
    const page = await f.decide(await f.pending(first, read, 'ask-all'), 'allow')
    const item = await f.pending(page, edit(versionFrom(page)), 'ask-all')
    // The old text still matches. Only checking the read version can detect this edit.
    const other = 'working only\nanother change\n'
    await writeFile(f.file('local.txt'), other)
    const done = await f.decide(item, 'allow')
    expect(done.result.content).toContain('FILE_CHANGED')
    expect(done.result.content).toContain('+another change')
    expect(await readFile(f.file('local.txt'), 'utf8')).toBe(other)
    const saved = await f.finish(done)
    expect(facts(saved, 'tool/approval')).toMatchObject([
      { callId: 'read', decision: 'allow' },
      { callId: 'edit', decision: 'allow' },
    ])
    expect(facts(saved, 'tool/result').at(-1)).toMatchObject({ callId: 'edit', errorCode: 'FILE_CHANGED' })
  },
  30000,
)

it.skipIf(!runtime)(
  'allows a scoped read but cannot silently write or acquire full access',
  async () => {
    const f = await fixture()
    const first = await f.submit('inspect', 'scoped')
    for (const tool of writes) expect(first.offered).not.toContain(tool)
    first.reply(read)
    const page = await f.model(read.id)
    const call = edit(versionFrom(page))
    page.reply(call)
    const saved = await f.finish(await f.model(call.id))
    expect(facts(saved, 'tool/approval')).toEqual([])
    expect(facts(saved, 'tool/result')).toMatchObject([
      { callId: 'read' },
      { callId: 'edit', errorCode: 'TOOL_APPROVAL_UNAVAILABLE' },
    ])
    expect(await readFile(f.file('local.txt'), 'utf8')).toBe('working only\n')
    const unconfirmed = { inputId: 'unconfirmed', text: 'Write.', mode: 'workspace', approval: 'full-access' }
    await expect(f.request('submit', unconfirmed)).rejects.toMatchObject({ code: 'FULL_ACCESS_UNAVAILABLE' })
  },
  30000,
)

it.skipIf(!runtime)(
  'revokes a pending workspace write when switching to scoped and refuses a late approval',
  async () => {
    const f = await fixture()
    const inputId = 'revoke'
    const item = await f.pending(await f.submit(inputId), create)
    await f.request('approval/change', {
      birth: item.source.birth,
      inputId,
      start: item.start,
      expectedRevision: item.start,
      policy: 'scoped',
    })
    const late = f.request('approval/decide', { token: item.token, decision: 'allow' })
    await expect(late).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
    const done = await f.model(create.id)
    for (const tool of writes) expect(done.offered).not.toContain(tool)
    const saved = await f.finish(done)
    expect(facts(saved, 'tool/approval')).toEqual([])
    expect(facts(saved, 'tool/result')).toMatchObject([
      { callId: 'create', errorCode: 'TOOL_APPROVAL_UNAVAILABLE' },
    ])
    await expect(readFile(f.file(create.args.path))).rejects.toMatchObject({ code: 'ENOENT' })
  },
  30000,
)

it.skipIf(!runtime).each([
  ['workspace', 'read'],
  ['read', 'read'],
  ['read', 'workspace'],
  ['legacy', 'workspace'],
])(
  'keeps workspace writes out of a %s session submitted in %s mode',
  async (entry, mode) => {
    const f = await fixture({ entry })
    if (mode === 'workspace') {
      const prior = await f.finish(await f.submit('previous', 'ask-changes', 'read'))
      expect((await f.reopen()).birth).toBe(prior.birth)
    }
    const step = await f.submit('attempt', 'ask-changes', mode)
    for (const tool of writes) expect(step.offered).not.toContain(tool)
    step.reply(read)
    const page = await f.model(read.id)
    // Even a well-formed call with a real version must fail if it was never granted.
    const call = edit(versionFrom(page))
    page.reply(call)
    const rejected = await f.model(call.id)
    rejected.reply(create)
    const saved = await f.finish(await f.model(create.id))
    expect(facts(saved, 'tool/result')).toMatchObject([
      { callId: 'read' },
      { callId: 'edit', errorCode: 'TOOL_UNAVAILABLE' },
      { callId: 'create', errorCode: 'TOOL_UNAVAILABLE' },
    ])
    expect(facts(saved, 'tool/approval')).toEqual([])
    expect(await readFile(f.file('local.txt'), 'utf8')).toBe('working only\n')
    await expect(readFile(f.file(create.args.path))).rejects.toMatchObject({ code: 'ENOENT' })
  },
  30000,
)

it.skipIf(!runtime)(
  'reviews a workspace turn from its recorded edits, live while running and after the turn ends',
  async () => {
    const f = await fixture()
    const step = await f.submit('modify')
    step.reply(read)
    const page = await f.model(read.id)
    const call = edit(versionFrom(page))
    const nextStep = await f.denyThenAllow(page, call, async () => {})

    const opened = await f.request('open')
    const turnStart = opened.events.find(
      (record) => record.fact.type === 'turn/start' && record.fact.inputId === 'modify',
    )
    const query = { birth: opened.birth, start: turnStart.revision, inputId: 'modify' }
    const shown = opened.events.find(
      (record) => record.fact.type === 'tool/result' && record.fact.callId === 'edit',
    )
    expect(shown.change).toEqual({
      path: 'local.txt',
      status: 'M',
      added: 1,
      deleted: 1,
      hunks: [
        {
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          lines: [
            { kind: 'delete', text: 'working' },
            { kind: 'add', text: 'edited' },
          ],
        },
      ],
    })
    expect(shown.durationMs).toEqual(expect.any(Number))
    expect(shown.durationMs).toBeGreaterThanOrEqual(0)
    const liveReview = await f.request('turn/changes-live', query)
    expect(liveReview).toMatchObject({
      source: 'workspace',
      canRewind: false,
      statistics: { files: 1, insertions: 1, deletions: 1, binary: 0 },
      files: [{ path: 'local.txt', status: 'M', insertions: 1, deletions: 1 }],
    })
    const liveDetail = await f.request('turn/changes-live', {
      ...query,
      path: 'local.txt',
      version: liveReview.version,
    })
    expect(liveDetail).toMatchObject({ path: 'local.txt', version: liveReview.version })
    expect(liveDetail.diff).toContain('-working')
    expect(liveDetail.diff).toContain('+edited')

    const saved = await f.finish(nextStep)
    const reopened = saved.events.find(
      (record) => record.fact.type === 'tool/result' && record.fact.callId === 'edit',
    )
    expect(reopened.change).toEqual(shown.change)
    const summary = await f.request('turn/changes', query)
    expect(summary).toMatchObject({
      source: 'workspace',
      canRewind: false,
      statistics: { files: 1, insertions: 1, deletions: 1, binary: 0 },
    })
    expect(summary.version).toBe(liveReview.version)
    const detail = await f.request('turn/changes', {
      ...query,
      path: 'local.txt',
      version: summary.version,
    })
    expect(detail.diff).toContain('-working')
    expect(detail.diff).toContain('+edited')
  },
  30000,
)

async function editedTurn(f, addFile = false) {
  const inputId = 'restore'
  const first = await f.submit(inputId)
  first.reply(read)
  const page = await f.model(read.id)
  const edited = await f.decide(await f.pending(page, edit(versionFrom(page))), 'allow')
  const saved = await f.finish(addFile ? await f.decide(await f.pending(edited, create), 'allow') : edited)
  const start = saved.events.find((r) => r.fact.type === 'turn/start').revision
  const anchor = { birth: saved.birth, start, inputId }
  const review = await f.request('turn/changes', anchor)
  expect(review.files.find((x) => x.path === read.args.path)?.restore).toBe('preview')
  const file = (path = read.args.path) => ({ ...anchor, version: review.version, path })
  return { anchor, file }
}

it.skipIf(!runtime).each([false, true])(
  'restores one verified file without resetting the worktree, index or sibling edits (git=%s)',
  async (git) => {
    const f = await fixture({ git })
    const { anchor, file } = await editedTurn(f, true)
    const disk = () => readFile(f.file('local.txt'), 'utf8')
    const created = () => readFile(f.file(create.args.path), 'utf8')
    expect(await disk()).toBe('edited only\n')
    const query = file()
    const preview = await f.request('turn/restore-preview', query)
    expect(preview).toMatchObject({ path: 'local.txt', action: 'restore', edits: 1, truncated: false })
    expect(preview.diff).toContain('-edited')
    expect(preview.diff).toContain('+working')
    const apply = { ...query, digest: preview.digest }
    await expect(f.request('turn/restore-file', { ...apply, digest: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'INVALID_RESTORE' })
    await f.reopen()
    await expect(f.request('turn/restore-file', apply)).rejects.toMatchObject({ code: 'INVALID_RESTORE' })
    await expect(f.request('turn/restore-preview', { ...query, content: 'other' }))
      .rejects.toMatchObject({ code: 'INVALID_RESTORE' })
    expect(await disk()).toBe('edited only\n')
    expect(await f.request('turn/restore-preview', query)).toEqual(preview)
    const restored = await f.request('turn/restore-file', apply)
    expect(restored).toEqual({ path: 'local.txt', action: 'restore', restored: true, digest: preview.digest })
    expect(await disk()).toBe('working only\n')
    expect(await created()).toBe(create.args.content)
    await f.reopen()
    const review = await f.request('turn/changes', anchor)
    expect(review.files.find((x) => x.path === read.args.path)?.restore).toBe('restored')
    expect(review.files.find((x) => x.path === create.args.path)?.restore).toBe('preview')
    await expect(f.request('turn/restore-preview', query)).rejects.toMatchObject({ code: 'ALREADY_RESTORED' })
    const newFile = file(create.args.path)
    const remove = await f.request('turn/restore-preview', newFile)
    expect(remove).toMatchObject({ action: 'remove', path: 'new.txt' })
    expect(remove.diff).toContain('-新增')
    await f.request('turn/restore-file', { ...newFile, digest: remove.digest })
    await expect(created()).rejects.toMatchObject({ code: 'ENOENT' })
    await f.reopen()
    expect((await f.request('turn/changes', anchor)).files.every((x) => x.restore === 'restored')).toBe(true)
    expect(await disk()).toBe('working only\n')
  },
  30000,
)

it.skipIf(!runtime)('keeps an intervening manual edit even after a valid restore preview', async () => {
  const f = await fixture()
  const { file } = await editedTurn(f)
  const query = file()
  const { digest } = await f.request('turn/restore-preview', query)
  await writeFile(f.file('local.txt'), 'manual edit\n')
  await expect(f.request('turn/restore-file', { ...query, digest }))
    .rejects.toMatchObject({ code: 'RESTORE_FILE_CHANGED' })
  await expect(f.request('turn/restore-preview', query)).rejects.toMatchObject({ code: 'RESTORE_FILE_CHANGED' })
  expect(await readFile(f.file('local.txt'), 'utf8')).toBe('manual edit\n')
}, 30000)
