import { execFileSync } from 'node:child_process'
import { mkdir, mkdtempDisposable, readdir } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { fixture as gitFixture } from '../../../audit/atomic-patch-fixture.mjs'
import { createDesktopHost } from '../src/host.mjs'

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
      openBlank(await host.request('create', { mode: 'workspace' }), 'workspace'),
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
    expect((await host.request('review', { sessionId, gitView: 'status' })).text).toContain('MM local.txt')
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
