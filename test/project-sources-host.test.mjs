import { execFileSync } from 'node:child_process'
import { EventEmitter, on } from 'node:events'
import { mkdir, mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../apps/desktop/src/host.mjs'
import { projectNavigation } from '../apps/desktop/src/project-navigation.mjs'
import { startLocalModels } from '../audit/local-model-server.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY || path.resolve(import.meta.dirname, '../.tmp/gateway')
const file = 'same.txt'
const unavailable = 'PROJECT_SOURCE_UNAVAILABLE'
const sourceWrites = ['edit_source_file', 'create_source_file', 'apply_source_patch']

async function repository(root, name) {
  // Both the bookmark label and relative path collide. Only the source id distinguishes them.
  const workspace = path.join(root, name, 'repo')
  await mkdir(workspace, { recursive: true })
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
        'user.email=fixture@example.invalid',
        ...args,
      ],
      {
        cwd: workspace,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: root,
          USERPROFILE: root,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
        },
      },
    ).trimEnd()
  const original = name + ' original\n'
  const target = path.join(workspace, file)
  git('init', '-q', '--template=', '--initial-branch=fixture')
  await writeFile(target, original)
  git('add', '--', file)
  git('commit', '-qm', 'base')
  const head = git('rev-parse', 'HEAD')
  const index = () => readFile(path.join(workspace, '.git', 'index'))
  const before = await index()
  return {
    workspace,
    original,
    target,
    head,
    git,
    proposals: () => git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/ih-neo/proposals/'),
    async checkCheckout(content = original) {
      expect(await readFile(target, 'utf8')).toBe(content)
      expect(git('rev-parse', 'HEAD')).toBe(head)
      expect(await index()).toEqual(before)
    },
  }
}

async function fixture(mode = 'proposal') {
  const scratch = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'neo-project-sources-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await scratch.remove()
  })
  const root = scratch.path
  const home = path.join(root, 'state')
  const desktopHome = path.join(root, 'desktop')
  const settings = path.join(root, 'settings')
  await mkdir(settings)
  for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME']) vi.stubEnv(key, root)
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubEnv('IH_NEO_DESKTOP_HOME', desktopHome)
  vi.stubEnv('IH_NEO_SEARCH_ENDPOINT', undefined)
  const main = await repository(root, 'main')
  const other = await repository(root, 'other')
  const config = {
    runtime,
    home,
    desktopHome,
    workspace: main.workspace,
    deferred: true,
    propose: mode === 'proposal',
  }

  // Register the second native selection without creating a conversation in it.
  const otherId = await withResource(await localWorkspace(other.workspace, config), async (ws) => {
    await projectNavigation(await ws.load('session-commit-log'), desktopHome, ws).list()
    return ws.sessionScope
  })

  // Keep model calls, approval cards and committed outcomes in order. An extra prompt
  // or a tool executed before approval must fail at the very next observable step.
  const bus = new EventEmitter()
  const steps = on(bus, 'step', { signal: AbortSignal.timeout(75000) })
  async function next(type) {
    const [event] = (await steps.next()).value
    expect(event.type, event.code ?? event.errorCode).toBe(type)
    return event
  }
  let release
  const peer = await startLocalModels({
    handleTool({ offered, result }) {
      const { promise, resolve } = Promise.withResolvers()
      release = resolve
      bus.emit('step', { type: 'model', offered, result, reply: resolve })
      return promise
    },
  })
  onTestFinished(() => peer.close())
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  function observe(event) {
    if (event.type === 'fault' || (event.type === 'approval/pending' && event.item)) bus.emit('step', event)
    if (event.type !== 'committed') return
    const { fact } = event.record
    if (['tool/result', 'turn/end', 'turn/failed', 'turn/interrupted', 'turn/stopped'].includes(fact.type))
      bus.emit('step', fact)
  }
  let host = await createDesktopHost(config, observe)
  onTestFinished(async () => {
    release?.({ text: 'Stopped.' })
    await steps.return()
    await host.close()
  })
  const { sessionScope: mainId } = await host.request('bootstrap')
  async function save(project, folderIds) {
    const { revision } = await host.request('navigation/list')
    return host.request('projects/save', {
      draft: 'sources',
      command: { action: 'save', name: 'Pair', project, folderIds, primaryFolderId: mainId, revision },
    })
  }
  const saved = await save(null, [mainId, otherId])
  const remove = () => save(saved.projects[0].id, [mainId])
  const rejoin = async () => {
    await withResource(await localWorkspace(other.workspace, config), async (ws) => {
      await projectNavigation(await ws.load('session-commit-log'), desktopHome, ws).list()
    })
    return save(saved.projects[0].id, [mainId, otherId])
  }
  const { sessionId } = await host.request('create', { mode })
  const request = (kind, args) => host.request(kind, { sessionId, ...args })
  const opened = await request('open')
  expect(opened.writable).toBe(mode === 'proposal')
  async function reopen() {
    await host.close()
    host = await createDesktopHost(config, observe)
    return request('open')
  }

  let model
  let sequence = 0
  const inputId = 'inspect'
  async function start(inputMode) {
    await request('submit', {
      inputId,
      text: 'Inspect both copies of same.txt.',
      approval: 'ask-changes',
      mode: inputMode,
    })
    model = await next('model')
    return model.offered
  }
  async function tool(tool, args, { decision, beforeDecision, errorCode } = {}) {
    const id = 'call-' + ++sequence
    let card
    if (errorCode === 'TOOL_UNAVAILABLE') expect(model.offered).not.toContain(tool)
    else expect(model.offered).toContain(tool)
    model.reply({ tool, id, args })
    if (decision) {
      const { item } = await next('approval/pending')
      card = item.source
      const workspace = args.sourceId ? other.workspace : main.workspace
      expect(item).toMatchObject({
        sessionId,
        inputId,
        callId: id,
        tool,
        effect: 'write',
        source: { workspace, workspaceId: args.sourceId ?? mainId, policy: 'ask-changes' },
      })
      if (args.sourceId) {
        expect(card.projectSource).toMatchObject({
          id: args.sourceId,
          workspace,
          proposalRef: card.proposalRef,
        })
        if (mode === 'workspace') {
          expect(card.proposalRef).toBeNull()
          expect(card.workspaceEdits).toBe(true)
        } else expect(card.proposalRef).not.toBe(opened.proposal)
      } else expect(card.proposalRef).toBe(opened.proposal)
      expect(JSON.parse(item.argumentsJson)).toEqual(args)
      await beforeDecision?.()
      await request('approval/decide', { token: item.token, decision, repeat: 'once' })
    }
    const fact = await next('tool/result')
    expect(fact).toMatchObject({ callId: id, inputId })
    expect(fact.errorCode).toBe(errorCode)
    model = await next('model')
    expect(model.result.id).toBe(id)
    if (errorCode) return
    const result = JSON.parse(model.result.content)
    if (card && mode !== 'workspace') expect(result.ref).toBe(card.proposalRef)
    return result
  }
  async function finish() {
    model.reply({ text: 'Done.' })
    expect((await next('turn/end')).inputId).toBe(inputId)
  }
  async function discover() {
    const { sources } = await tool('list_project_sources', {})
    expect(sources).toEqual([
      {
        id: otherId,
        name: 'repo',
        source: mode === 'proposal' ? 'proposal' : 'workspace',
        writable: expect.any(Boolean),
      },
    ])
    return sources[0]
  }
  return { main, other, request, remove, rejoin, reopen, start, tool, finish, discover }
}

function edit({ path, revision, version, sourceId }, oldText, newText) {
  return { path, revision, version, oldText, newText, ...(sourceId && { sourceId }) }
}

it('edits only the approved live source and honors removal while approval is pending', async () => {
  const { main, other, remove, start, discover, tool, finish } = await fixture('workspace')
  await writeFile(other.target, 'unsaved in git\n')
  const offered = await start('workspace')
  expect(offered).toContain('edit_source_workspace_file')
  expect(offered).not.toContain('edit_source_file')
  const { id: sourceId, writable } = await discover()
  expect(writable).toBe(true)
  const read = () => tool('read_source_file', { sourceId, path: file })
  const page = await read()
  expect(page.content).toBe('unsaved in git\n')
  const args = { sourceId, path: file, version: page.version, oldText: 'unsaved', newText: 'updated' }
  await tool('edit_source_workspace_file', args, {
    decision: 'allow',
    beforeDecision: () => other.checkCheckout('unsaved in git\n'),
  })
  const updated = await read()
  expect(updated.content).toBe('updated in git\n')
  await tool(
    'edit_source_workspace_file',
    { ...args, oldText: 'updated', newText: 'revoked', version: updated.version },
    {
      decision: 'allow',
      beforeDecision: remove,
      errorCode: unavailable,
    },
  )
  await finish()
  await other.checkCheckout('updated in git\n')
  await main.checkCheckout()
  expect(other.proposals()).toBe('')
  expect(main.proposals()).toBe('')
}, 30000)

it('asks once per source edit and keeps an approved change on the selected Git ref only', async () => {
  const { main, other, request, start, discover, tool, finish } = await fixture()
  const offered = await start()
  expect(offered).toEqual(expect.arrayContaining(sourceWrites))
  const { id: sourceId, writable } = await discover()
  expect(writable).toBe(true)
  expect(await request('project/sources')).toMatchObject([
    { id: sourceId, workspace: other.workspace, available: true, writable: true },
  ])
  const args = { sourceId, path: file }
  const page = await tool('read_source_file', args)
  expect(page).toMatchObject({ ...args, source: 'proposal', content: other.original })
  const change = await tool('edit_source_file', edit(page, 'original', 'accepted'), {
    decision: 'allow',
    beforeDecision: () => expect(other.proposals()).toBe(''),
  })
  expect(change).toMatchObject({ ...args, source: 'proposal' })
  expect(other.git('show', change.ref + ':' + file)).toBe('other accepted')
  const approved = other.proposals()
  const updated = await tool('read_source_file', args)
  expect(updated).toMatchObject({ ...args, content: 'other accepted\n', revision: change.revision })
  await tool('edit_source_file', edit(updated, 'accepted', 'declined'), {
    decision: 'deny',
    errorCode: 'TOOL_APPROVAL_DENIED',
  })
  expect((await tool('read_file', { path: file })).content).toBe(main.original)
  await finish()
  expect(await request('approval/grants')).toEqual([])
  expect((await request('review')).files).toEqual([])
  expect(main.proposals()).toBe('')
  expect(other.proposals()).toBe(approved)
  await main.checkCheckout()
  await other.checkCheckout()
}, 90000)

it.each([
  ['a new read-only session', 'read'],
  ['a proposal switched to read-only', 'proposal'],
  ['a read-only input in a writable proposal', 'proposal', 'read'],
])(
  'blocks source writes for %s',
  async (_name, mode, inputMode) => {
    const { main, other, request, start, discover, tool, finish } = await fixture(mode)
    const local = 'other working tree\n'
    await writeFile(other.target, local)
    if (mode === 'proposal' && !inputMode)
      expect(await request('mode', { mode: 'read' })).toMatchObject({ writable: false })
    const offered = await start(inputMode)
    for (const name of sourceWrites) expect(offered).not.toContain(name)
    const { id: sourceId, writable } = await discover()
    const page = await tool('read_source_file', { sourceId, path: file })
    expect(page).toMatchObject({ sourceId, path: file, content: mode === 'read' ? local : other.original })
    if (mode === 'proposal') expect(page.revision).toBeTruthy()
    // A model can still send an unadvertised call. In the proposal case its pins are valid.
    await tool('edit_source_file', edit({ revision: other.head, ...page }, 'other', 'forbidden'), {
      errorCode: 'TOOL_UNAVAILABLE',
    })
    await finish()
    expect(main.proposals()).toBe('')
    expect(other.proposals()).toBe('')
    await main.checkCheckout()
    await other.checkCheckout(local)
    expect(writable, 'list_project_sources must reflect write access for this input').toBe(false)
  },
  90000,
)

it('rechecks membership while approval is pending and invalidates the retained delivery', async () => {
  const { main, other, remove, rejoin, reopen, request, start, discover, tool, finish } = await fixture()
  await start()
  const { id: sourceId, writable } = await discover()
  expect(writable).toBe(true)
  const args = { sourceId, path: file }
  const first = await tool('read_source_file', args)
  await tool('edit_source_file', edit(first, 'original', 'first'), { decision: 'allow' })
  const approved = other.proposals()
  const page = await tool('read_source_file', args)
  expect(page.content).toBe('other first\n')
  const { version } = await request('review', { sourceId })
  const dialog = 'before-removal'
  const preview = await request('delivery/preview', { sourceId, dialog, version, paths: [file] })
  expect(preview.canApply).toBe(true)
  const plan = { sourceId, dialog, confirm: preview.id, token: preview.token }
  await tool('edit_source_file', edit(page, 'first', 'revoked'), {
    decision: 'allow',
    beforeDecision: remove,
    errorCode: unavailable,
  })
  expect(await tool('list_project_sources', {})).toEqual({ sources: [] })
  await tool('read_source_file', args, { errorCode: unavailable })
  await tool('edit_source_file', edit(page, 'first', 'retry'), { errorCode: 'TOOL_APPROVAL_DENIED' })
  await finish()
  await expect(request('delivery/detail', { ...plan, path: file })).rejects.toMatchObject({
    code: unavailable,
  })
  await expect(request('delivery/confirm', plan)).rejects.toMatchObject({ code: unavailable })
  const afterRemoval = await reopen()
  const read = afterRemoval.events.find(
    (row) => row.source?.kind === 'read' && row.source?.sourceId === sourceId,
  )
  expect(read?.source?.sourceName).toBe('repo')
  await expect(request('source/open', { anchor: read.source.anchor, index: 0 })).resolves.toMatchObject({
    state: 'recorded',
    sourceId,
    code: unavailable,
    content: other.original,
  })
  expect(await request('project/sources')).toMatchObject([
    { id: sourceId, available: false, writable: false },
  ])
  await expect(request('review', { sourceId })).rejects.toMatchObject({ code: unavailable })
  await expect(request('delivery/receipt', { sourceId })).rejects.toMatchObject({ code: unavailable })
  await rejoin()
  await reopen()
  expect(await request('project/sources')).toMatchObject([
    { id: sourceId, available: false, writable: false },
  ])
  await expect(request('review', { sourceId })).rejects.toMatchObject({ code: unavailable })
  expect((await request('review')).files).toEqual([])
  expect(main.proposals()).toBe('')
  expect(other.proposals()).toBe(approved)
  await main.checkCheckout()
  await other.checkCheckout()
}, 90000)

it('separates reviews, preview tokens, receipts and originals for the same path after reopen', async () => {
  const { main, other, reopen, request, start, discover, tool, finish } = await fixture()
  await start()
  const { id: sourceId, writable } = await discover()
  expect(writable).toBe(true)
  const primary = await tool('read_file', { path: file })
  const secondary = await tool('read_source_file', { sourceId, path: file })
  const own = await tool('edit_file', edit(primary, 'original', 'primary'), { decision: 'allow' })
  const extra = await tool('edit_source_file', edit(secondary, 'original', 'selected'), { decision: 'allow' })
  await finish()
  const history = await reopen()
  expect(
    history.events.filter(({ fact }) => fact.type === 'tool/approval').map(({ fact }) => fact.decision),
  ).toEqual(['allow', 'allow'])
  const {
    revision: turnStart,
    fact: { inputId },
  } = history.events.find((row) => row.fact.type === 'turn/start')
  const anchor = { birth: history.birth, start: turnStart, inputId }
  const end = history.events.find((row) => row.fact.type === 'turn/end')
  expect(end.source.kind).toBe('turn')
  const reads = await request('source/list', { anchor: end.source.anchor })
  expect(reads.items.map((item) => item.path)).toEqual([file, file])
  const primaryRead = reads.items.find((item) => !item.sourceId)
  const linked = reads.items.find((item) => item.sourceId === sourceId)
  expect(linked).toMatchObject({ sourceName: 'repo', currentPath: null })
  for (const [item, content] of [
    [primaryRead, main.original],
    [linked, other.original],
  ]) {
    expect(
      await request('source/open', { anchor: end.source.anchor, receipt: item.receipt, index: item.index }),
    ).toMatchObject({ state: 'file', content })
  }
  const turn = await request('turn/changes', anchor)
  expect(turn).toMatchObject({ canRewind: false, statistics: { files: 2, insertions: 2, deletions: 2 } })
  expect(new Set(turn.files.map((row) => row.path)).size).toBe(2)
  const lines = []
  for (const { path } of turn.files) {
    const detail = await request('turn/changes', { ...anchor, path, version: turn.version })
    expect(detail).toMatchObject({ path, version: turn.version })
    lines.push(...detail.diff.split('\n').filter((line) => /^\+(main|other) /.test(line)))
  }
  expect(lines.sort()).toEqual(['+main primary', '+other selected'])
  const stats = await request('review', { statistics: true, includeSources: true })
  expect(stats).toMatchObject({
    statistics: { files: 1 },
    sources: [{ id: sourceId, statistics: { files: 1 } }],
  })
  expect(await request('project/sources')).toMatchObject([{ id: sourceId, workspace: other.workspace }])
  const a = await request('review')
  const b = await request('review', { sourceId })
  for (const review of [a, b])
    expect(review).toMatchObject({ source: 'proposal', files: [{ path: file, status: 'M' }] })
  expect(a.revision).toBe(main.git('rev-parse', own.ref))
  expect(b.revision).toBe(other.git('rev-parse', extra.ref))
  expect((await request('review', { version: a.version, path: file })).diff).toContain('+main primary')
  expect((await request('review', { sourceId, version: b.version, path: file })).diff).toContain(
    '+other selected',
  )
  await expect(request('review', { sourceId, version: a.version, path: file })).rejects.toMatchObject({
    code: 'REVIEW_CHANGED',
  })

  const selection = { dialog: 'pair', paths: [file] }
  const first = await request('delivery/preview', { ...selection, version: a.version })
  expect(first).toMatchObject({ workspace: main.workspace, ref: own.ref, canApply: true })
  const preview = await request('delivery/preview', { ...selection, version: b.version, sourceId })
  expect(preview).toMatchObject({ sourceId, workspace: other.workspace, ref: extra.ref, canApply: true })
  const plan = { dialog: selection.dialog, confirm: preview.id, token: preview.token }
  await expect(request('delivery/confirm', plan)).rejects.toMatchObject({ code: 'DELIVERY_PREVIEW_REQUIRED' })
  expect(await request('delivery/detail', { ...plan, sourceId, path: file })).toContain('+other selected')
  await main.checkCheckout()
  await other.checkCheckout()
  const receipt = await request('delivery/confirm', { ...plan, sourceId })
  expect(receipt).toMatchObject({ id: preview.id, status: 'applied', sourceId })
  await main.checkCheckout()
  await other.checkCheckout('other selected\n')

  await reopen()
  const id = receipt.id
  expect(await request('delivery/receipt', { id })).toBeNull()
  await expect(request('delivery/read-original', { id, path: file })).rejects.toMatchObject({
    code: 'DELIVERY_ORIGINAL_UNAVAILABLE',
  })
  expect(await request('delivery/receipt', { id, sourceId, observe: true })).toMatchObject({
    id,
    sourceId,
    receipt: receipt.receipt,
    current: [{ path: file, state: 'matches-result' }],
  })
  const original = await request('delivery/read-original', { id, sourceId, path: file })
  expect(Buffer.from(original, 'base64').toString('utf8')).toBe(other.original)
}, 90000)
