import { execFileSync } from 'node:child_process'
import { mkdir, mkdtempDisposable, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const sessionId = 'harbor-planning'
const file = 'quay.mjs'
const original = 'export const pier = "HEAD_EAST"'
const proposed = 'export const pier = "PROPOSED_NORTH"'
const parentText = proposed + '\nexport const berths = 6\n'
const edit = { file: 1, oldText: 'berths = 6', newText: 'berths = 9' }
const validReply = JSON.stringify({ edits: [edit] })
const selection = { profile: null, model: 'quay-editor' }

// Establish an actual proposal ahead of HEAD using a normal session turn.
async function seed(config, base) {
  const input = [
    '*** Begin Patch',
    '*** Update File: ' + file,
    '@@',
    '-' + original,
    '+' + proposed,
    '*** End Patch',
  ].join('\n')
  const model = {
    async generate({ messages }, emit) {
      if (!messages.some((m) => m.role === 'tool')) {
        const argumentsJson = JSON.stringify({ revision: base, input })
        return { type: 'tools', calls: [{ id: 'move-pier', name: 'apply_patch', argumentsJson }] }
      }
      emit('The relocation is in the parent proposal.')
      return { type: 'end' }
    },
  }
  return withResource(await localWorkspace(config.workspace, config), async (ws) => {
    const loc = ws.location(sessionId, { propose: true })
    return withResource(await loc.writer(false), async (log) =>
      withResource(await loc.execute(log, model, { maxToolCalls: 1 }), async (run) => {
        await run.submit('relocate', 'Move the pier north. PARENT_ONLY_TIDE_TABLE')
        expect(await run.session.settled('relocate')).toMatchObject({ status: 'completed' })
        return run.proposal.status()
      }),
    )
  })
}

async function fixture() {
  const root = await realpath(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir())
  const scratch = await mkdtempDisposable(path.join(root, 'neo-child-'))
  let host, peer
  onTestFinished(async () => {
    try {
      await host?.close()
    } finally {
      try {
        await peer?.close()
      } finally {
        vi.unstubAllEnvs()
        await scratch.remove()
      }
    }
  })
  const workspace = path.join(scratch.path, 'repo')
  const home = path.join(scratch.path, 'state')
  const settings = path.join(scratch.path, 'settings')
  await mkdir(workspace)
  await mkdir(settings)
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_HOME', home)
  const config = { workspace, home, runtime, propose: true }
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=Harbor Fixture',
        '-c',
        'user.email=harbor@example.invalid',
        ...args,
      ],
      {
        cwd: workspace,
        windowsHide: true,
        encoding: 'utf8',
        timeout: 15000,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: scratch.path,
          USERPROFILE: scratch.path,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
        },
      },
    ).trimEnd()
  const put = (name, body) => writeFile(path.join(workspace, name), body)
  const read = (name) => readFile(path.join(workspace, name))
  git('init', '-q', '--template=', '--initial-branch=harbor')
  await put(file, original + '\nexport const berths = 6\n')
  await put('cargo.txt', 'UNSELECTED_CARGO_813\n')
  await put('.env.local', 'SYNTHETIC_ONLY=HARBOR_MARKER\n')
  git('add', '--', file, 'cargo.txt', '.env.local')
  const base = git('commit-tree', git('write-tree'), '-m', 'Harbor plan')
  git('update-ref', 'HEAD', base)
  await put(file, 'STAGED_SOUTH\n')
  git('add', '--', file)
  await put(file, 'WORKTREE_WEST\n')
  await put('arrivals.txt', 'UNTRACKED_ARRIVALS\n')
  const snapshot = async () => {
    const names = (await readdir(workspace)).filter((name) => name !== '.git').sort()
    return {
      head: git('rev-parse', 'HEAD'),
      branch: git('symbolic-ref', 'HEAD'),
      index: await read('.git/index'),
      names,
      contents: await Promise.all(names.map(read)),
    }
  }
  const before = await snapshot()
  const { ref, revision } = await seed(config, base)
  expect(git('rev-parse', revision + '^')).toBe(base)
  expect(git('show', revision + ':' + file) + '\n').toBe(parentText)
  async function preserved(tip = revision) {
    expect(git('rev-parse', ref)).toBe(tip)
    expect(await snapshot()).toEqual(before)
  }

  const packets = []
  let reply = validReply
  peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 186, completion_tokens: 29 }),
    handleTool({ body, offered }) {
      packets.push({ body, offered })
      return { text: reply }
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', 'harbor-parent')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-harbor')
  const req = (method, params = {}) => host.request(method, { sessionId, ...params })
  const reopen = async () => {
    await host?.close()
    host = await createDesktopHost(config, () => {})
    expect(await req('open')).toMatchObject({ proposal: ref, writable: true })
  }
  await reopen()
  expect((await req('model-work/context')).revision).toBe(revision)
  await preserved()
  const request = {
    kind: 'review',
    purpose: 'coding',
    selection,
    files: [file],
    revision,
    brief: 'Increase berth capacity to nine.',
    operationId: 'capacity',
  }
  const start = (overrides = {}) => req('model-work/start', { request: { ...request, ...overrides } })
  const finish = (id) =>
    vi.waitUntil(
      async () => {
        const job = await req('job', { id })
        if (['completed', 'failed', 'stopped', 'incomplete', 'unconfirmed'].includes(job.status)) return job
      },
      { timeout: 15000 },
    )
  return {
    req,
    start,
    finish,
    reopen,
    git,
    revision,
    request,
    preserved,
    peer,
    packets,
    respond: (text) => {
      reply = text
    },
  }
}

it.runIf(runtime)(
  'isolates selected proposal text, reviews its exact Git diff and adopts it only once across restarts',
  async () => {
    const { req, start, finish, reopen, git, revision, request, preserved, peer, packets } = await fixture()
    const gate = peer.holdNextEnd(15000)
    let id
    try {
      const accepted = await start()
      id = accepted.id
      await vi.waitFor(() => expect(packets).toHaveLength(1), { timeout: 10000 })
      const { body, offered } = packets[0]
      expect(body.model).toBe(selection.model)
      expect(offered).toEqual([])
      expect(JSON.parse(body.messages.at(-1).content)).toEqual({
        brief: request.brief,
        files: [{ file: 1, path: file, text: parentText }],
      })
      const sent = JSON.stringify(body)
      for (const marker of [
        'cargo.txt',
        'UNSELECTED_CARGO_813',
        'HARBOR_MARKER',
        'PARENT_ONLY_TIDE_TABLE',
        'HEAD_EAST',
        'STAGED_SOUTH',
        'WORKTREE_WEST',
        'UNTRACKED_ARRIVALS',
      ])
        expect(sent).not.toContain(marker)
      expect(await start()).toMatchObject({ id, status: 'running' })
      await expect(start({ files: ['cargo.txt'] })).rejects.toMatchObject({ code: 'JOB_IDENTITY_MISMATCH' })
      await preserved()
      expect(gate.expired()).toBe(false)
    } finally {
      gate.release()
    }
    const job = await finish(id)
    expect(job).toMatchObject({
      id,
      kind: 'review',
      purpose: 'coding',
      trigger: 'operator',
      status: 'completed',
      revision,
      binding: { model: selection.model },
      usageReceipt: { model: selection.model, attempts: [{ inputTokens: 186, outputTokens: 29 }] },
      result: { suggestion: { revision: expect.any(String), files: [file] } },
    })
    const target = job.result.suggestion.revision
    const lookup = await req('model-work/lookup', { operationId: request.operationId })
    expect(lookup.id).toBe(id)
    expect(lookup).not.toHaveProperty('childProposal')
    expect(lookup.result).not.toHaveProperty('codingRequest')
    expect(target).not.toBe(revision)
    expect(git('show', '-s', '--format=%P', target)).toBe(revision)
    expect(git('diff', '--name-only', revision, target)).toBe(file)
    expect(git('show', target + ':' + file) + '\n').toBe(parentText.replace(edit.oldText, edit.newText))
    await preserved()
    const preview = await req('coding/preview', { id })
    expect(preview).toMatchObject({
      revision,
      target,
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      files: [{ path: file, status: 'M' }],
    })
    expect(preview.applied).toBeFalsy()
    expect(preview.stale).toBeFalsy()
    const confirm = { id, digest: preview.digest }
    const detail = await req('coding/detail', { ...confirm, path: file })
    expect(detail.diff).toBe(git('diff', '--full-index', revision, target, '--', file) + '\n')
    await preserved()

    await reopen()
    expect(await start()).toMatchObject({ id, status: 'completed' })
    expect((await req('job', { id })).result.suggestion).toEqual(job.result.suggestion)
    expect(await req('coding/preview', { id })).toEqual(preview)
    await preserved()
    const receipt = await req('coding/apply', confirm)
    expect(receipt).toMatchObject({
      base: revision,
      revision: expect.any(String),
      operation: expect.any(String),
      changes: [
        {
          path: file,
          before: git('rev-parse', revision + ':' + file),
          after: git('rev-parse', target + ':' + file),
        },
      ],
    })
    const tip = receipt.revision
    expect(git('show', '-s', '--format=%P %T', tip)).toBe(
      revision + ' ' + git('rev-parse', target + '^{tree}'),
    )
    await preserved(tip)
    expect(await req('coding/apply', confirm)).toEqual(receipt)
    await reopen()
    expect(await req('coding/preview', { id })).toMatchObject({ applied: tip })
    expect(await req('coding/apply', confirm)).toEqual(receipt)
    await preserved(tip)
    expect(packets).toHaveLength(1)
  },
  60000,
)

it.runIf(runtime)(
  'binds approval to the current session, write permission, job digest and unchanged parent',
  async () => {
    const { req, start, finish, respond, preserved, packets } = await fixture()
    const { id } = await start()
    expect(await finish(id)).toMatchObject({ status: 'completed' })
    const { digest } = await req('coding/preview', { id })
    const confirm = { id, digest }
    const unavailable = { code: 'CODING_SUGGESTION_UNAVAILABLE' }
    const changed = { code: 'CODING_SUGGESTION_CHANGED' }
    const disabled = { code: 'PROPOSAL_WRITES_DISABLED' }
    await expect(req('coding/detail', { ...confirm, path: 'cargo.txt' })).rejects.toMatchObject(unavailable)
    await req('mode', { mode: 'read' })
    await expect(start({ operationId: 'forbidden' })).rejects.toMatchObject(disabled)
    await expect(req('coding/apply', confirm)).rejects.toMatchObject(disabled)
    await preserved()
    await req('mode', { mode: 'proposal' })
    const other = await req('create', { mode: 'proposal' })
    await req('open', other)
    await expect(req('coding/apply', confirm)).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
    await expect(req('coding/preview', { ...other, id })).rejects.toMatchObject(unavailable)
    await expect(req('coding/apply', { ...other, ...confirm })).rejects.toMatchObject(unavailable)
    await req('open')
    await preserved()

    // The second suggestion leaves the first one's match intact. Its parent revision still expires.
    respond(JSON.stringify({ edits: [{ file: 1, oldText: 'PROPOSED_NORTH', newText: 'UPPER_PIER' }] }))
    const second = await start({ operationId: 'rename', brief: 'Rename the proposed pier.' })
    expect(await finish(second.id)).toMatchObject({ status: 'completed' })
    const otherPreview = await req('coding/preview', { id: second.id })
    expect(otherPreview.digest).not.toBe(digest)
    const swapped = { id, digest: otherPreview.digest }
    await expect(req('coding/detail', { ...swapped, path: file })).rejects.toMatchObject(changed)
    await expect(req('coding/apply', swapped)).rejects.toMatchObject(changed)
    await preserved()
    const applied = await req('coding/apply', { id: second.id, digest: otherPreview.digest })
    expect(await req('coding/preview', { id })).toMatchObject({ stale: true })
    await expect(req('coding/apply', confirm)).rejects.toMatchObject(changed)
    await expect(start({ operationId: 'stale-new-request' })).rejects.toMatchObject({
      code: 'REVIEW_SOURCE_CHANGED',
    })
    await preserved(applied.revision)
    expect(packets).toHaveLength(2)
  },
  60000,
)

it.runIf(runtime)(
  'rejects unsafe selections before dispatch and never promotes an invalid or read-only answer',
  async () => {
    const { req, start, finish, respond, preserved, packets, git } = await fixture()
    for (const [overrides, code] of [
      [{ files: [] }, 'INVALID_REVIEW_SOURCE'],
      [{ revision: undefined }, 'INVALID_REVIEW_SOURCE'],
      [{ files: [{ path: file, offset: 1 }] }, 'CODING_WHOLE_FILES_REQUIRED'],
      [{ files: [file, '.env.local'] }, 'CODING_SENSITIVE_SOURCE'],
      [{ brief: 'Do not send -----BEGIN PRIVATE KEY----- in a request' }, 'CODING_SENSITIVE_SOURCE'],
      [{ tools: ['read_file'] }, 'INVALID_MODEL_WORK'],
    ]) {
      await expect(start(overrides)).rejects.toMatchObject({ code })
    }
    expect(packets).toEqual([])
    const refs = () => git('for-each-ref', '--format=%(refname) %(objectname)')
    const before = refs()
    for (const [operationId, reply] of [
      ['broken-json', '{"edits":'],
      ['outside-selection', JSON.stringify({ edits: [edit, { ...edit, file: 2 }] })],
      ['ambiguous', JSON.stringify({ edits: [{ ...edit, oldText: 'export const' }] })],
    ]) {
      respond(reply)
      const { id } = await start({ operationId })
      const job = await finish(id)
      expect(job).toMatchObject({ status: 'failed', code: 'CODING_EDITS_INVALID' })
      expect(job.result.suggestion).toBeUndefined()
      await expect(req('coding/preview', { id })).rejects.toMatchObject({
        code: 'CODING_SUGGESTION_UNAVAILABLE',
      })
      expect(refs()).toBe(before)
      await preserved()
    }

    respond(validReply)
    const review = await start({ operationId: 'read-only', purpose: undefined })
    expect(await finish(review.id)).toMatchObject({ status: 'completed', result: { text: validReply } })
    await expect(req('coding/preview', { id: review.id })).rejects.toMatchObject({
      code: 'CODING_SUGGESTION_UNAVAILABLE',
    })
    expect(refs()).toBe(before)
    expect(packets).toHaveLength(4)
    await preserved()
  },
  60000,
)
