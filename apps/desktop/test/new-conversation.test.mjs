import { execFileSync } from 'node:child_process'
import { mkdir, mkdtempDisposable, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { fixture as gitFixture } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'
import { sideSessionId } from '../src/side-session.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY

async function testRoot() {
  const scratch = await mkdtempDisposable(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-new-conversation-'),
  )
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await scratch.remove()
  })
  const settings = path.join(scratch.path, 'settings')
  await mkdir(settings)
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  return scratch.path
}

async function desktop(root, workspace) {
  const home = path.join(root, 'state')
  const openLocalRunner = async () => ({ shell: 'powershell', run: vi.fn() })
  const host = await createDesktopHost({ workspace, home, runtime, openLocalRunner }, () => {})
  onTestFinished(() => host.close())

  async function openBlank({ sessionId }, source) {
    expect(sessionId).toMatch(/\S/)
    const view = await host.request('open', { sessionId })
    expect(view).toMatchObject({
      sessionId,
      birth: expect.any(String),
      headRevision: 0,
      inputCount: 0,
      events: [],
      pending: [],
      live: null,
      branch: null,
      fileSourceKind: source,
      writable: source === 'proposal',
      proposal: source === 'proposal' ? expect.stringMatching(/^refs\/ih-neo\/proposals\/.+/) : null,
      fullAccessEligible: true,
      fullAccessActive: false,
    })
    return view
  }

  async function expectOnlySessions(...views) {
    const ids = views.map((view) => view.sessionId).sort()
    expect(new Set(ids).size).toBe(ids.length)
    expect((await host.request('list')).map((row) => row.id).sort()).toEqual(ids)
    const files = await readdir(path.join(home, 'sessions'), { recursive: true })
    const journals = files.filter((file) => file.endsWith('.jsonl'))
    expect(journals.map((file) => path.basename(path.dirname(file))).sort()).toEqual(ids)
  }

  return {
    host,
    expectOnlySessions,
    createConversation: async () =>
      openBlank(await host.request('create'), 'workspace'),
    createProposal: async () => openBlank(await host.request('create', { mode: 'proposal' }), 'proposal'),
  }
}

async function gitDesktop() {
  const root = await testRoot()
  const { repo, head, git, localState } = await gitFixture(root)
  const original = await localState()
  return {
    ...(await desktop(root, repo)),
    head,
    async expectUnchanged() {
      expect(await localState()).toEqual(original)
      expect(git('for-each-ref', 'refs/ih-neo/')).toBe('')
    },
  }
}

it.skipIf(!runtime).each([
  ['plain', 'GIT_REPOSITORY_REQUIRED'],
  ['unborn', 'GIT_COMMIT_REQUIRED'],
  ['nested', 'GIT_ROOT_REQUIRED'],
])(
  'creates ordinary conversations in a %s folder and rejects explicit proposals without an extra journal',
  async (kind, code) => {
    const root = await testRoot()
    const parent = kind === 'nested' ? (await gitFixture(root)).repo : root
    const workspace = path.join(parent, 'project')
    await mkdir(workspace)
    if (kind === 'unborn') execFileSync('git', ['init', '-q'], { cwd: workspace, windowsHide: true })
    const { host, createConversation, expectOnlySessions } = await desktop(root, workspace)
    const first = await createConversation()
    await expect(host.request('create', { mode: 'proposal' })).rejects.toMatchObject({ code })
    const second = await createConversation()
    await expectOnlySessions(first, second)
  },
  20000,
)

it.skipIf(!runtime)(
  'reads working files and reviews only staged changes in an ordinary conversation at a Git root',
  async () => {
    const { host, head, createConversation, expectOnlySessions, expectUnchanged } = await gitDesktop()
    const first = await createConversation()
    const { sessionId, birth, selectionVersion } = first
    expect(await host.request('previewFile', { sessionId, path: 'local.txt' })).toMatchObject({
      source: 'workspace',
      content: 'working only\n',
    })
    const status = await host.request('review', { sessionId, gitView: 'status' })
    expect(status.text).toContain('MM local.txt')
    expect(status.entries).toContainEqual({ path: 'local.txt', display: 'MM local.txt' })
    const one = await host.request('review', { sessionId, gitView: 'unstaged', path: 'local.txt' })
    expect(one.text).toContain('+working only')
    expect(one.text).toContain('-staged only')
    expect(one.text).not.toContain('-base')
    await expect(host.request('review', { sessionId, gitView: 'status', path: 'local.txt' }))
      .rejects.toMatchObject({ code: 'INVALID_REVIEW' })
    await expect(host.request('review', { sessionId, gitView: 'unstaged', path: '../a' }))
      .rejects.toMatchObject({ code: 'INVALID_GIT_ARGUMENTS' })
    expect((await host.request('review', { sessionId, gitView: 'unstaged' })).text).toContain('+working only')
    await expect(host.request('review', { sessionId, gitView: 'commit' })).rejects.toMatchObject({
      code: 'INVALID_REVIEW',
    })
    const review = await host.request('review', { sessionId })
    expect(review).toMatchObject({
      source: 'index',
      revision: head,
      files: [{ path: 'local.txt', status: 'M' }],
    })
    const { diff } = await host.request('review', { sessionId, path: 'local.txt', version: review.version })
    expect(diff).toContain('-base\n+staged only')
    expect(diff).not.toContain('working only')

    await host.request('approval/native-full', { sessionId, birth, selectionVersion, policy: 'full-access' })
    expect((await host.request('open', { sessionId })).fullAccessActive).toBe(true)
    const second = await createConversation()
    await expectOnlySessions(first, second)
    await expectUnchanged()
  },
  20000,
)

it.skipIf(!runtime)(
  'creates independent proposals from HEAD only when explicitly requested',
  async () => {
    const { host, head, createProposal, expectOnlySessions, expectUnchanged } = await gitDesktop()
    const first = await createProposal()
    const { sessionId } = first
    expect(await host.request('previewFile', { sessionId, path: 'local.txt' })).toMatchObject({
      source: 'proposal',
      revision: head,
      content: 'base\n',
    })
    expect(await host.request('review', { sessionId })).toMatchObject({
      source: 'proposal',
      revision: head,
      files: [],
    })
    const second = await createProposal()
    expect(second.proposal).not.toBe(first.proposal)
    await expectOnlySessions(first, second)
    await expectUnchanged()
  },
  20000,
)

it.skipIf(!runtime)('navigates to a physical checkout with ordinary chat capabilities and no proposal ref', async () => {
  const root = await testRoot()
  const { repo, head, git, localState } = await gitFixture(root)
  const original = await localState()
  const { host, createConversation, createProposal } = await desktop(root, repo)
  const { sessionId } = await createConversation()
  const preview = () => host.request('worktree/preview', { sessionId })
  const create = (digest, extra) => host.request('worktree/create', { sessionId, digest, ...extra })
  const first = await preview()
  expect(first).toMatchObject({
    available: true, source: repo, head, changes: { paths: 1, staged: 1, unstaged: 1, untracked: 0 },
  })
  await expect(create(first.digest, { path: repo })).rejects.toMatchObject({ code: 'WORKTREE_CHANGED' })
  const second = await preview()
  await expect(create(first.digest)).rejects.toMatchObject({ code: 'WORKTREE_CHANGED' })
  await host.request('open', { sessionId })
  await expect(create(second.digest)).rejects.toMatchObject({ code: 'WORKTREE_CHANGED' })
  const plan = await preview()
  const made = await create(plan.digest)
  expect(made.path).toBe(plan.target)
  await expect(create(plan.digest)).rejects.toMatchObject({ code: 'WORKTREE_CHANGED' })
  const linked = await desktop(root, made.path)
  expect(await linked.host.request('bootstrap')).toMatchObject({ workspace: made.path, directoryId: made.directoryId })
  const chat = await linked.createConversation()
  expect(chat.workspaceEdits).toBe(true)
  const actual = await readFile(path.join(made.path, 'local.txt'), 'utf8')
  expect(actual.replaceAll('\r\n', '\n')).toBe('base\n')
  expect(await linked.host.request('previewFile', { sessionId: chat.sessionId, path: 'local.txt' }))
    .toMatchObject({ source: 'workspace', content: actual })
  for (const method of ['teammates/mode/read', 'ptc/mode/read'])
    expect(await linked.host.request(method, { sessionId: chat.sessionId })).toMatchObject({ eligible: true })
  expect(git('for-each-ref', 'refs/ih-neo/')).toBe('')
  expect(await localState()).toEqual(original)
  const isolated = await createProposal()
  await expect(host.request('worktree/preview', { sessionId: isolated.sessionId }))
    .rejects.toMatchObject({ code: 'WORKTREE_CHANGED' })
}, 50000)

it.skipIf(!runtime)('opens a plain folder without requiring Git or creating a worktree', async () => {
  const root = await testRoot()
  const folder = path.join(root, 'plain')
  await mkdir(folder)
  const { host, createConversation } = await desktop(root, folder)
  const { sessionId } = await createConversation()
  expect(await host.request('worktree/preview', { sessionId })).toEqual({ available: false, reason: 'folder' })
  expect(await readdir(folder)).toEqual([])
}, 15000)

it.skipIf(!runtime)('shares the real workspace without sharing the parent view, grant or selection lifetime', async () => {
  const { host, createConversation, expectOnlySessions } = await gitDesktop()
  const parent = await createConversation()
  const { sessionId, birth, selectionVersion } = parent
  await host.request('approval/native-full', {sessionId, birth, selectionVersion, policy:'full-access'})
  const side = { sessionId: sideSessionId(birth), parentId: sessionId, parentBirth: birth }
  await expect(host.request('side/open', { ...side, parentBirth: 'f'.repeat(64) }))
    .rejects.toHaveProperty('code', 'VIEW_REPLACED')
  const first = await host.request('side/open', side)
  expect(first).toMatchObject({ workspaceEdits: true, fullAccessActive: false, events: [] })
  expect(first.birth).toBeUndefined()
  await expectOnlySessions(parent)
  const refreshed = await host.request('side/open', side)
  await host.request('side/leave', {sessionId: side.sessionId, selectionVersion:first.selectionVersion})
  const child = await host.request('approval/native-full', {sessionId: side.sessionId,
    selectionVersion:refreshed.selectionVersion, policy:'full-access'})
  expect(child.birth).not.toBe(birth)
  await host.request('approval/reset', {sessionId:side.sessionId, birth:child.birth, policy:'ask-changes'})
  const current = await host.request('side/open', side)
  expect(current.fullAccessActive).toBe(false)
  await host.request('side/leave', {sessionId:side.sessionId, selectionVersion:current.selectionVersion})
  await expect(host.request('approval/native-full', {sessionId:side.sessionId, birth:child.birth,
    selectionVersion:current.selectionVersion,policy:'full-access'})).rejects.toMatchObject({code:'FULL_ACCESS_UNAVAILABLE'})
  expect((await host.request('open',{sessionId})).fullAccessActive).toBe(true)
  await createConversation()
  await expect(host.request('side/open', side)).rejects.toHaveProperty('code', 'VIEW_REPLACED')
}, 25000)
