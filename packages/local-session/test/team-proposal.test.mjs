import { execFileSync } from 'node:child_process'
import { mkdir, mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openGitProposal } from '@ih-neo/git-workspace'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

const sessionId = 'timetable'
const path = 'route.txt'
const original = 'PARENT_ROUTE\nstop=amber-41\nseats=17\n'
const stop = { id: 'stop', role: 'planner', brief: 'Move the stop.', files: [path], dependsOn: [] }
const seats = { ...stop, id: 'seats', role: 'allocator', brief: 'Increase seating.' }
const changes = {
  stop: { line: 2, oldText: 'stop=amber-41', newText: 'stop=indigo-57' },
  seats: { line: 3, oldText: 'seats=17', newText: 'seats=26' },
}
const check = {
  id: 'inspect',
  role: 'inspector',
  brief: 'Verify the timetable changes.',
  files: [path],
  dependsOn: [stop.id],
}
const editor = { profile: 'draft', model: 'pencil' }
const reviewer = { profile: 'audit', model: 'loupe' }
const team = {
  id: 'route-team',
  leader: editor,
  roles: {
    planner: { description: 'Suggest the new stop.' },
    inspector: { description: 'Independently inspect the requested edits.', handoff: 'Cite every proposal.' },
  },
  accessByRole: { planner: 'propose', inspector: 'review' },
  overrides: { inspector: reviewer },
  policy: { concurrency: 2, requireReview: true },
  tasks: [stop, check],
}

async function repository(root) {
  const project = join(root, 'project')
  await mkdir(project)
  const runGit = (...args) =>
    execFileSync(
      'git',
      [
        '--no-optional-locks', '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null',
        '-c', 'user.name=Route Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
      ],
      {
        cwd: project,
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
    )
  const git = (...args) => runGit(...args).trimEnd()
  const contentsAt = (revision) => runGit('cat-file', 'blob', revision + ':' + path)
  git('init', '-q', '--template=', '--initial-branch=fixture')
  await writeFile(join(project, path), original.replace('PARENT_ROUTE', 'HEAD_ROUTE'))
  git('add', '--', path)
  const head = git('commit-tree', git('write-tree'), '-m', 'Initial route')
  git('update-ref', 'HEAD', head)
  await writeFile(join(project, path), 'STAGED_ROUTE\n')
  git('add', '--', path)
  await writeFile(join(project, path), 'WORKTREE_ROUTE\n')
  await writeFile(join(project, 'local.txt'), 'UNTRACKED_ROUTE\n')

  const snapshot = async () => {
    const names = (await readdir(project)).filter((name) => name !== '.git').sort()
    return {
      head: git('rev-parse', 'HEAD'),
      branch: git('symbolic-ref', 'HEAD'),
      index: await readFile(join(project, '.git', 'index')),
      names,
      contents: await Promise.all(names.map((name) => readFile(join(project, name)))),
    }
  }
  const before = await snapshot()
  // All four sources (HEAD, index, worktree and parent proposal) have different contents.
  async function seed(ws) {
    const binding = await withResource(
      await ws.location(sessionId, { propose: true }).writer(false),
      (log) => log.header().proposal,
    )
    const parent = await openGitProposal(project, binding)
    const edit = parent.tools(true).find((tool) => tool.definition.name === 'edit_file')
    const result = await edit.execute(
      {
        path, revision: head, version: git('rev-parse', head + ':' + path),
        oldText: 'HEAD_ROUTE', newText: 'PARENT_ROUTE',
      },
      { sessionId, inputId: 'seed', callId: 'route', start: 1, request: 1, signal: ws.load.signal },
    )
    expect(result.errorCode).toBeUndefined()
    const revision = git('rev-parse', binding.ref)
    expect(contentsAt(revision)).toBe(original)
    return {
      revision,
      version: git('rev-parse', revision + ':' + path),
      async preserved(tip = revision) {
        expect(git('rev-parse', binding.ref)).toBe(tip)
        expect(await snapshot()).toEqual(before)
      },
    }
  }
  return { project, git, seed, contentsAt }
}

async function fixture(mode = 'approve') {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-team-proposal-'))
  onTestFinished(() => root.remove())
  const repo = await repository(root.path)
  const config = join(root.path, 'config')
  await mkdir(config)
  const packets = []
  const providers = {}
  async function peer({ profile, model }, answer) {
    const server = await startLocalModels({
      usage: () => ({ prompt_tokens: 31, completion_tokens: 12 }),
      handleTool({ body, offered }) {
        const data = JSON.parse(body.messages.findLast((m) => m.role === 'user').content)
        const system = body.messages
          .filter((m) => ['system', 'developer'].includes(m.role))
          .map((m) => m.content)
          .join('\n')
        packets.push({ profile, model: body.model, offered, data, system })
        return { text: JSON.stringify(answer(data)) }
      },
    })
    onTestFinished(() => server.close())
    providers[profile] = {
      displayName: profile, protocol: 'openai-completions', baseURL: server.baseUrl,
      apiKeyEnv: 'TEAM_FIXTURE', models: [{ id: model, name: model }],
    }
    return server
  }
  await peer(editor, ({ brief }) => {
    const { oldText, newText } = changes[brief === stop.brief ? stop.id : seats.id]
    const edits = [{ file: 1, oldText, newText }]
    if (mode === 'self-approve') return { edits, verdict: 'approve', summary: 'I approve my edit.', evidence: [] }
    return { edits }
  })
  const audit = await peer(reviewer, ({ handoff }) => {
    const evidence = handoff.dependencies.map((d) => d.evidence)
    if (mode === 'wrong') evidence[0] = '0'.repeat(64)
    return { verdict: mode === 'reject' ? 'reject' : 'approve', summary: 'Checked the route.', evidence }
  })
  await writeFile(join(config, 'settings.json'), JSON.stringify({ llm: { providers } }))
  await writeFile(join(config, 'credentials.json'), JSON.stringify({ refs: { TEAM_FIXTURE: 'synthetic-route' } }))
  onTestFinished(() => vi.unstubAllEnvs())
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_BASE_URL', '')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', '')
  vi.stubEnv('IH_NEO_API_KEY', '')
  const options = { home: join(root.path, 'state'), runtime: process.env.IH_AUDIT_GATEWAY }
  async function open(run) {
    return withResource(await localWorkspace(repo.project, options), (ws) =>
      withResource(ws.backgroundJobs(), (jobs) => run(ws, jobs, ws.load.signal)),
    )
  }
  return { ...repo, packets, audit, open }
}

async function start(ws, jobs, plan = team) {
  const preview = await ws.teams.preview(sessionId, plan, ws.load.signal)
  expect(preview.roles.planner).toMatchObject({ access: 'proposal-only', selection: editor })
  expect(preview.roles.inspector).toMatchObject({ access: 'read-only', selection: reviewer })
  const submit = () => ws.teams.start(sessionId, plan, preview.digest, jobs, ws.load.signal)
  expect(await submit()).toMatchObject({ id: plan.id, phase: 'active' })
  return submit
}

async function expectHandoff(f, parent, jobs, tasks) {
  const { revision, version } = parent
  const audit = f.packets.at(-1)
  expect(f.packets).toHaveLength(tasks.length + 1)
  expect(audit).toMatchObject({
    ...reviewer, offered: [],
    data: { brief: check.brief, revision, files: [{ path, version, content: original }] },
  })
  expect(audit.system).toContain(team.roles.inspector.description)
  expect(audit.system).toContain(team.roles.inspector.handoff)
  expect(audit.system).not.toContain(team.roles.planner.description)
  const dependencies = audit.data.handoff.dependencies
  expect(dependencies).toHaveLength(tasks.length)
  expect(new Set(dependencies.map((d) => d.evidence)).size).toBe(tasks.length)
  for (const [index, task] of tasks.entries()) {
    const { id, jobId, operationId, receipt } = task
    const { line, oldText, newText } = changes[id]
    const brief = id === stop.id ? stop.brief : seats.brief
    expect(task).toMatchObject({
      permission: 'propose', status: 'completed', attempt: 1,
      receipt: { status: 'completed', operationId, proposedFiles: [path], evidence: expect.stringMatching(/\S/) },
    })
    expect(f.packets[index]).toMatchObject({
      ...editor, offered: [],
      data: { brief, files: [{ file: 1, path, text: original }], handoff: { dependencies: [] } },
    })
    const job = await jobs.get(sessionId, jobId, true)
    expect(job).toMatchObject({
      id: jobId, status: 'completed', purpose: 'coding', binding: editor, revision,
      receipt: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
      result: { suggestion: { files: [path], count: 1 } },
    })
    const target = job.result.suggestion.revision
    expect(f.git('show', '-s', '--format=%P', target)).toBe(revision)
    expect(f.contentsAt(target)).toBe(original.replace(oldText, newText))
    const dependency = dependencies[index]
    expect(dependency).toEqual({ id, evidence: receipt.evidence, text: expect.any(String) })
    // Check the actual edit against the fixture and Git, independent of the job's summary.
    const edit = { line, column: 1, endLine: line, endColumn: oldText.length + 1, oldText, newText }
    expect(JSON.parse(dependency.text)).toEqual({
      brief, revision, proposal: target, files: [path],
      edits: { revision, files: [{ path, version, edits: [edit] }] },
    })
    for (const value of [brief, oldText, newText, receipt.evidence, target]) expect(audit.system).not.toContain(value)
  }
}

it('holds the exact child edit for independent review, then requires a single operator adoption', async () => {
  const f = await fixture()
  const gate = f.audit.holdNextEnd(30000)
  const { proof, receipt, parent } = await f.open(async (ws, jobs, signal) => {
    const parent = await f.seed(ws)
    const submit = await start(ws, jobs)
    let proof, target
    try {
      await vi.waitFor(() => expect(f.audit.calls).toHaveLength(1), { timeout: 20000 })
      const pending = await ws.teams.status(sessionId, team.id, jobs)
      expect(pending.phase).toBe('active')
      const [draft, review] = pending.tasks
      expect(review).toMatchObject({ permission: 'review', status: 'claimed', dependsOn: [stop.id] })
      expect(review.jobId).not.toBe(draft.jobId)
      expect(review.operationId).not.toBe(draft.operationId)
      await expectHandoff(f, parent, jobs, [draft])
      const id = draft.jobId
      const preview = await ws.coding.preview(sessionId, { id }, jobs, signal)
      target = (await jobs.get(sessionId, id, true)).result.suggestion.revision
      expect(preview).toMatchObject({
        revision: parent.revision, target, files: [{ path, status: 'M' }],
        teamReviewRequired: true, digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      })
      expect(JSON.stringify(f.packets)).not.toContain(preview.digest)
      proof = { id, digest: preview.digest }
      await expect(ws.coding.apply(sessionId, proof, jobs, signal)).rejects.toMatchObject({
        code: 'TEAM_REVIEW_REQUIRED',
      })
      await expect(submit()).rejects.toMatchObject({ code: 'TEAM_EXISTS' })
      await parent.preserved()
      expect(gate.expired()).toBe(false)
    } finally {
      gate.release()
    }
    const done = await ws.teams.join(sessionId, team.id, jobs)
    expect(done).toMatchObject({
      phase: 'completed',
      tasks: [
        { jobId: proof.id, status: 'completed' },
        { status: 'completed', receipt: { approved: true } },
      ],
    })
    const review = await jobs.get(sessionId, done.tasks[1].jobId, true)
    expect(review).toMatchObject({ status: 'completed', binding: reviewer })
    expect(JSON.parse(review.result.text)).toMatchObject({
      verdict: 'approve', evidence: [done.tasks[0].receipt.evidence],
    })
    const ready = await ws.coding.preview(sessionId, { id: proof.id }, jobs, signal)
    expect(ready).toMatchObject({ target, digest: proof.digest, revision: parent.revision })
    expect(ready.teamReviewRequired).toBeFalsy()
    expect(ready.applied).toBeUndefined()
    expect(ready.stale).toBeFalsy()
    await parent.preserved()
    const receipt = await ws.coding.apply(sessionId, proof, jobs, signal)
    expect(receipt).toMatchObject({
      base: parent.revision, operation: expect.stringMatching(/\S/),
      changes: [{ path, before: parent.version, after: f.git('rev-parse', target + ':' + path) }],
    })
    expect(f.git('show', '-s', '--format=%P %T', receipt.revision)).toBe(
      parent.revision + ' ' + f.git('rev-parse', target + '^{tree}'),
    )
    expect(await ws.coding.apply(sessionId, proof, jobs, signal)).toEqual(receipt)
    await parent.preserved(receipt.revision)
    return { proof, receipt, parent }
  })
  await f.open(async (ws, jobs, signal) => {
    expect(await ws.coding.preview(sessionId, { id: proof.id }, jobs, signal)).toMatchObject({
      applied: receipt.revision,
    })
    expect(await ws.coding.apply(sessionId, proof, jobs, signal)).toEqual(receipt)
    await parent.preserved(receipt.revision)
    expect(await jobs.list(sessionId)).toHaveLength(2)
    expect(await ws.usageRequests(sessionId)).toMatchObject({ totalRequests: 2, unconfirmedJobs: 0 })
    expect(f.packets).toHaveLength(2)
  })
}, 60000)

it.each([
  ['reject', 'rejected', 'TEAM_REVIEW_REJECTED'],
  ['wrong', 'failed', 'TEAM_REVIEW_INVALID'],
])('keeps the parent locked after a %s review result', async (mode, status, code) => {
  const f = await fixture(mode)
  await f.open(async (ws, jobs, signal) => {
    const parent = await f.seed(ws)
    await start(ws, jobs)
    const result = await ws.teams.join(sessionId, team.id, jobs)
    expect(result.phase).toBe('blocked')
    const [draft, review] = result.tasks
    await expectHandoff(f, parent, jobs, [draft])
    expect(review).toMatchObject({ status, code, receipt: { status, operationId: review.operationId } })
    expect(review.receipt).not.toHaveProperty('approved')
    expect(await jobs.get(sessionId, review.jobId, true)).toMatchObject({ status: 'completed', binding: reviewer })
    const id = draft.jobId
    const preview = await ws.coding.preview(sessionId, { id }, jobs, signal)
    expect(preview.teamReviewRequired).toBe(true)
    await expect(ws.coding.apply(sessionId, { id, digest: preview.digest }, jobs, signal))
      .rejects.toMatchObject({ code: 'TEAM_REVIEW_REQUIRED' })
    await parent.preserved()
  })
}, 60000)

it('serializes claims on one path and refuses a reviewed sibling after the parent advances', async () => {
  const f = await fixture()
  const plan = {
    ...team,
    roles: { ...team.roles, allocator: { description: 'Suggest a seating adjustment.' } },
    accessByRole: { ...team.accessByRole, allocator: 'propose' },
    tasks: [stop, seats, { ...check, dependsOn: [stop.id, seats.id] }],
  }
  await f.open(async (ws, jobs, signal) => {
    const parent = await f.seed(ws)
    const states = []
    // Capture even short-lived claims between requests, without a polling interval.
    const unsubscribe = ws.teams.subscribe((session, state) => {
      if (session === sessionId && state.id === plan.id) states.push(state.tasks.slice(0, 2).map((t) => t.status))
    })
    let result
    try {
      await start(ws, jobs, plan)
      result = await ws.teams.join(sessionId, plan.id, jobs)
    } finally {
      unsubscribe()
    }
    expect(result.phase).toBe('completed')
    expect(states).toContainEqual(['claimed', 'pending'])
    expect(states).toContainEqual(['completed', 'claimed'])
    expect(states).not.toContainEqual(['claimed', 'claimed'])
    const [first, second, review] = result.tasks
    expect(review.receipt.approved).toBe(true)
    await expectHandoff(f, parent, jobs, [first, second])
    const confirm = async ({ jobId: id }) => {
      const preview = await ws.coding.preview(sessionId, { id }, jobs, signal)
      expect(preview.revision).toBe(parent.revision)
      expect(preview.teamReviewRequired).toBeFalsy()
      expect(preview.stale).toBeFalsy()
      return { id, digest: preview.digest }
    }
    const a = await confirm(first)
    const b = await confirm(second)
    expect(a.digest).not.toBe(b.digest)
    const changed = { code: 'CODING_SUGGESTION_CHANGED' }
    await expect(ws.coding.apply(sessionId, { ...a, digest: b.digest }, jobs, signal)).rejects.toMatchObject(changed)
    await parent.preserved()
    // The first edit still matches its line exactly. Only the parent revision has expired.
    const receipt = await ws.coding.apply(sessionId, b, jobs, signal)
    expect(f.contentsAt(receipt.revision)).toBe(
      original.replace(changes.seats.oldText, changes.seats.newText),
    )
    expect(await ws.coding.preview(sessionId, { id: a.id }, jobs, signal)).toMatchObject({ stale: true })
    await expect(ws.coding.apply(sessionId, a, jobs, signal)).rejects.toMatchObject(changed)
    await parent.preserved(receipt.revision)
  })
}, 60000)

it('rejects a proposer attaching its own verdict to a valid edit', async () => {
  const f = await fixture('self-approve')
  await f.open(async (ws, jobs, signal) => {
    const parent = await f.seed(ws)
    await start(ws, jobs)
    const result = await ws.teams.join(sessionId, team.id, jobs)
    expect(result).toMatchObject({
      phase: 'blocked',
      tasks: [{ status: 'failed', code: 'CODING_EDITS_INVALID' }, { status: 'pending' }],
    })
    expect(result.tasks[1]).not.toHaveProperty('jobId')
    expect(f.packets).toMatchObject([{ ...editor, offered: [] }])
    const id = result.tasks[0].jobId
    await expect(ws.coding.preview(sessionId, { id }, jobs, signal)).rejects.toMatchObject({
      code: 'CODING_SUGGESTION_UNAVAILABLE',
    })
    await parent.preserved()
  })
}, 60000)

it('requires the review to cover every proposal and its selected file before dispatch', async () => {
  const f = await fixture()
  await f.open(async (ws, jobs, signal) => {
    const parent = await f.seed(ws)
    const blind = { ...team, tasks: [stop, { ...check, files: [] }] }
    await expect(ws.teams.preview(sessionId, blind, signal)).rejects.toMatchObject({ code: 'INVALID_TEAM' })
    const uncovered = { ...team, tasks: [stop, { ...seats, role: stop.role }, check] }
    await expect(ws.teams.preview(sessionId, uncovered, signal)).rejects.toMatchObject({ code: 'INVALID_TEAM' })
    expect(await jobs.list(sessionId)).toEqual([])
    expect(f.packets).toEqual([])
    await parent.preserved()
  })
}, 30000)
