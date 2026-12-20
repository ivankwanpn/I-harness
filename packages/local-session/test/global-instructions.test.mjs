import { link, mkdir, mkdtempDisposable, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { readTextJournal } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '@ih-neo/test-support'

const sessionId = 'guidance'
const globalPath = '$IH_NEO_HOME/AGENTS.md'
const homeName = 'fixture-operator-state'
const preference = 'OPERATOR_PREFERENCE_ONE'
const replacement = 'OPERATOR_PREFERENCE_TWO'
const projectRule = 'REPOSITORY_CONVENTION'
const question = '  Keep this input intact.\n第二行。'
const rootGuide = { scope: '.', path: 'AGENTS.md', status: 'loaded', text: projectRule }
const globalGuide = { scope: '<global>', path: globalPath, status: 'loaded', text: preference }

// Observe only nominated fixture paths. Dropping a file after reading it would still violate ask-all.
const probes = vi.hoisted(() => new Map())
vi.mock('node:fs/promises', async (load) => {
  const fs = await load()
  const observed = { ...fs }
  for (const op of ['access', 'lstat', 'stat', 'realpath', 'open', 'readFile']) {
    observed[op] = (file, ...args) => {
      probes.get(file)?.add(op)
      return fs[op](file, ...args)
    }
  }
  return observed
})

function watch(...files) {
  const seen = new Set()
  for (const file of files) probes.set(file, seen)
  return seen
}

// Account privileges may prevent the fixture itself from creating links.
// Do not intercept permission errors from any application operation.
async function makeSymlink(skip, target, file, kind = 'file') {
  try {
    await symlink(target, file, kind)
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'ENOSYS') return skip('Symbolic links unavailable on this host')
    throw error
  }
}

async function fixture({ instructionBytes, homeInProject, alias = false, skip } = {}) {
  const runtime = process.env.IH_AUDIT_GATEWAY
  if (!runtime) throw Error('Set IH_AUDIT_GATEWAY to the test gateway.')
  const scratch = await mkdtempDisposable(join(tmpdir(), 'neo-guides-'))
  onTestFinished(() => scratch.remove())
  const base = scratch.path
  const root = join(base, 'project')
  await mkdir(root)
  const project = alias ? join(base, 'project-link') : root
  if (alias) await makeSymlink(skip, root, project, 'dir')
  const home = homeInProject ? join(project, homeInProject) : join(base, homeName)
  if (home !== project) await mkdir(home)
  vi.stubEnv('HOME', base)
  vi.stubEnv('USERPROFILE', base)
  vi.stubEnv('IH_NEO_HOME', join(base, 'ambient'))
  vi.stubEnv('IH_NEO_INSTRUCTION_BYTES', undefined)
  vi.stubEnv('IH_CONFIG_DIR', join(base, 'config'))
  onTestFinished(() => {
    vi.unstubAllEnvs()
    probes.clear()
  })
  const ws = await localWorkspace(project, { home, runtime, instructionBytes })
  onTestFinished(() => ws.close())
  return { ws, base, project, home, globalFile: join(home, 'AGENTS.md'), rootFile: join(project, 'AGENTS.md') }
}

const read = (id, path) => ({ id, name: 'read_file', argumentsJson: JSON.stringify({ path }) })

async function run(
  ws,
  {
    session = sessionId,
    inputs = [question],
    calls = [],
    beforeTools,
    approval,
    requestApproval,
    maxRequestBytes,
  } = {},
) {
  const requests = []
  const measured = []
  const notices = []
  const model = {
    async generate(request, emit) {
      requests.push(request)
      if (requests.length === 1 && calls.length) {
        await beforeTools?.()
        return { type: 'tools', calls }
      }
      emit('Fixture answer.')
      return { type: 'end' }
    },
  }
  if (maxRequestBytes !== undefined)
    model.prepare = async (request) => {
      const bodyBytes = Buffer.byteLength(JSON.stringify(request.messages))
      measured.push(bodyBytes)
      return {
        measurement: { coverage: 'complete', bodyBytes },
        generate: (emit) => model.generate(request, emit),
      }
    }
  const location = ws.location(session)
  const options = { maxRequestBytes, requestApproval, onProjectGuidance: (notice) => notices.push(notice) }
  await withResource(await location.writer(false), async (log) => {
    await withResource(await location.execute(log, model, options), async (active) => {
      for (const [i, text] of inputs.entries()) {
        const id = 'turn-' + i
        await active.submit(id, text, model, true, undefined, undefined, approval)
        expect((await active.session.settled(id)).status).toBe('completed')
      }
    })
  })
  return withResource(await location.read(), (log) => ({
    requests,
    measured,
    notices,
    records: log.records(),
    facts: readTextJournal(log).map((r) => r.fact),
  }))
}

it('previews like-named files in scope order without exposing the operator directory', async () => {
  const { ws, globalFile, rootFile } = await fixture()
  await writeFile(globalFile, preference)
  await writeFile(rootFile, projectRule)
  const homeProbe = watch(globalFile)
  const projectProbe = watch(rootFile)
  const preview = await ws.instructions(sessionId)
  expect(preview).toMatchObject({ kind: 'workspace', files: [globalGuide, rootGuide] })
  expect(JSON.stringify(preview)).not.toContain(homeName)
  expect(homeProbe.size).toBeGreaterThan(0)
  expect(projectProbe.size).toBeGreaterThan(0)
})

it('pins global then project guidance ahead of the verbatim input until the next turn', async () => {
  const { ws, project, globalFile, rootFile } = await fixture()
  await writeFile(globalFile, preference)
  await writeFile(rootFile, projectRule)
  await writeFile(join(project, 'note.txt'), 'Fixture contents.')
  const { requests, notices, facts } = await run(ws, {
    inputs: [question, 'Continue.'],
    calls: [read('note', 'note.txt')],
    beforeTools: () => writeFile(globalFile, replacement),
  })
  expect(requests.map((r) => r.inputId)).toEqual(['turn-0', 'turn-0', 'turn-1'])
  const [first, continued, next] = requests
  expect(first.messages).toMatchObject([
    { role: 'user', source: 'workspace', content: expect.stringContaining(preference) },
    { role: 'user', content: question },
  ])
  const prefix = first.messages[0].content
  expect(prefix.indexOf(projectRule)).toBeGreaterThan(prefix.indexOf(preference))
  expect(continued.messages.slice(0, 2)).toEqual(first.messages)
  expect(JSON.parse(continued.messages.at(-1).content).content).toBe('Fixture contents.')
  expect(next.messages[0].content).toContain(replacement)
  expect(next.messages[0].content).toContain(projectRule)
  expect(next.messages.at(-1)).toEqual({ role: 'user', content: 'Continue.' })
  expect(JSON.stringify(next.messages)).not.toContain(preference)
  for (const { messages, instructions } of requests) {
    expect(JSON.stringify(messages).match(/OPERATOR_PREFERENCE_/g)).toHaveLength(1)
    expect(JSON.stringify([instructions, messages])).not.toContain(homeName)
    expect(instructions).not.toContain('OPERATOR_PREFERENCE_')
  }
  const admitted = facts.filter((f) => f.type === 'input/admitted')
  expect(admitted.map((f) => f.text)).toEqual([question, 'Continue.'])
  expect(JSON.stringify([facts, notices])).not.toMatch(/OPERATOR_PREFERENCE_|REPOSITORY_CONVENTION/)
  expect(JSON.stringify(notices)).not.toContain(homeName)
  expect((await ws.instructions(sessionId)).files).toMatchObject([
    { ...globalGuide, text: replacement },
    rootGuide,
  ])
})

async function summaryPacket(ws) {
  const packets = []
  const peer = await startLocalModels({
    handleTool({ body }) {
      packets.push(body)
      return { text: 'Fixture handoff.' }
    },
  })
  onTestFinished(() => peer.close())
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  const { cuts } = await ws.modelWork.context(sessionId)
  const { sourceSessionId, inputId, end } = cuts[0]
  const request = {
    kind: 'summary',
    operationId: 'fixture-summary',
    selection: { profile: null, model: 'fixture-summarizer' },
    through: { sourceSessionId, inputId, end },
  }
  await withResource(ws.backgroundJobs(), async (jobs) => {
    const job = await ws.modelWork.start(sessionId, request, jobs, ws.load.signal)
    expect(await jobs.join(sessionId, job.id)).toMatchObject({ status: 'completed' })
  })
  expect(packets).toHaveLength(1)
  return packets[0]
}

it('keeps global text out of the persisted journal and the actual summary request', async () => {
  const { ws, globalFile } = await fixture()
  await writeFile(globalFile, preference)
  const { requests, records } = await run(ws)
  expect(requests[0].messages[0].content).toContain(preference)
  const journal = JSON.stringify(records)
  expect(journal).toContain('Fixture answer.')
  expect(journal).not.toContain(preference)
  expect(journal).not.toContain(globalPath)
  expect(journal).not.toContain(homeName)

  const packet = await summaryPacket(ws)
  const transcript = packet.messages.find((m) => m.role === 'user').content
  expect(transcript).toBe([
    '<conversation>',
    '[User]: ' + question,
    '',
    '[Assistant]: Fixture answer.',
    '</conversation>',
  ].join('\n'))
  const sent = JSON.stringify(packet)
  expect(sent).not.toContain(preference)
  expect(sent).not.toContain(globalPath)
  expect(sent).not.toContain(homeName)
})

it('keeps an in-workspace home guide out of tool context, the journal and the summary', async () => {
  const { ws, home, globalFile, rootFile } = await fixture({ homeInProject: 'state' })
  await writeFile(globalFile, preference)
  await writeFile(rootFile, projectRule)
  await writeFile(join(home, 'note.txt'), 'Nested note.')
  const preview = await ws.instructions(sessionId, ['state/note.txt'])
  const { requests, facts, records, notices } = await run(ws, { calls: [read('note', 'state/note.txt')] })
  const packet = await summaryPacket(ws)
  expect(preview.files).toMatchObject([globalGuide, rootGuide])
  expect(requests).toHaveLength(2)
  expect(requests[1].messages.slice(0, 2)).toEqual(requests[0].messages)
  for (const { messages } of requests) {
    expect(messages[0].content).toContain(preference)
    expect(JSON.stringify(messages).match(/OPERATOR_PREFERENCE_/g)).toHaveLength(1)
  }
  expect(JSON.parse(requests[1].messages.at(-1).content).content).toBe('Nested note.')
  const result = facts.find((f) => f.type === 'tool/result')
  expect(result).toMatchObject({ callId: 'note', content: expect.stringContaining('Nested note.') })
  expect(result.modelContext).toBeUndefined()
  expect(JSON.stringify(packet)).toContain('Nested note.')
  for (const data of [facts, records, packet]) {
    const text = JSON.stringify(data)
    expect(text).not.toContain(preference)
    expect(text).not.toContain(globalPath)
    expect(text).not.toContain('state/AGENTS.md')
  }
  expect(notices.map((notice) => notice.files.map((f) => f.path))).toEqual([[globalPath, 'AGENTS.md']])
})

it('reserves just the home file before assigning project bytes and selecting a fallback', async () => {
  const local = 'STATE_RULE'
  const { ws, home, globalFile, rootFile } = await fixture({
    homeInProject: 'state',
    instructionBytes: Buffer.byteLength(projectRule + local),
  })
  await writeFile(rootFile, projectRule)
  await writeFile(globalFile, preference)
  await writeFile(join(home, 'CLAUDE.md'), local)
  await writeFile(join(home, 'note.txt'), 'Local note.')
  const preview = await ws.instructions(sessionId, ['state/'])
  expect(preview.files).toMatchObject([
    { scope: '<global>', path: globalPath, status: 'omitted', bytes: 0 },
    rootGuide,
    { scope: 'state', path: 'state/CLAUDE.md', status: 'loaded', text: local },
  ])
  let probesAfterIssue
  const { requests, facts } = await run(ws, {
    calls: [read('note', 'state/note.txt')],
    async beforeTools() {
      await writeFile(globalFile, replacement)
      probesAfterIssue = watch(home, globalFile)
    },
  })
  expect(probesAfterIssue.size).toBe(0)
  expect(requests[0].messages[0].content).toContain(projectRule)
  expect(requests[1].messages[0]).toEqual(requests[0].messages[0])
  const result = facts.find((f) => f.type === 'tool/result')
  expect(JSON.parse(result.modelContext).files).toEqual([
    { scope: 'state', path: 'state/CLAUDE.md', text: local },
  ])
  expect(JSON.stringify(requests[1].messages)).not.toContain(replacement)
})

it('excludes another workspace guide name resolving to the same nested home file', async ({ skip }) => {
  const { ws, project, globalFile } = await fixture({ homeInProject: 'state' })
  await writeFile(globalFile, preference)
  await mkdir(join(project, 'src'))
  await makeSymlink(skip, globalFile, join(project, 'src', 'AGENTS.override.md'))
  await writeFile(join(project, 'src', 'AGENTS.md'), projectRule)
  await writeFile(join(project, 'src', 'note.txt'), 'Linked directory note.')
  const preview = await ws.instructions(sessionId, ['src/'])
  const { facts } = await run(ws, { calls: [read('note', 'src/note.txt')] })
  expect(preview.files).toMatchObject([globalGuide, { path: 'src/AGENTS.md', text: projectRule }])
  const result = facts.find((f) => f.type === 'tool/result')
  expect(JSON.parse(result.modelContext).files).toEqual([
    { scope: 'src', path: 'src/AGENTS.md', text: projectRule },
  ])
  expect(JSON.stringify(facts)).not.toContain(preference)
})

it('recognizes the nested home when the host opened the workspace through a directory link', async ({ skip }) => {
  const { ws, home, globalFile } = await fixture({ homeInProject: 'state', alias: true, skip })
  await writeFile(globalFile, preference)
  await writeFile(join(home, 'note.txt'), 'Note via alias.')
  const preview = await ws.instructions(sessionId, ['state/'])
  const { requests, facts } = await run(ws, { calls: [read('note', 'state/note.txt')] })
  expect(preview.files).toMatchObject([globalGuide])
  expect(requests[0].messages[0].content).toContain(preference)
  expect(facts.find((f) => f.type === 'tool/result').content).toContain('Note via alias.')
  expect(JSON.stringify(facts)).not.toContain(preference)
})

it('keeps the original project prefix when the combined request exceeds the measured byte limit', async () => {
  const { ws, project, globalFile, rootFile } = await fixture()
  const measure = (session) => run(ws, { session, maxRequestBytes: Number.MAX_SAFE_INTEGER })
  const plain = await measure('plain')
  await writeFile(rootFile, projectRule)
  const projectOnly = await measure('project-only')
  await writeFile(globalFile, preference.repeat(100))
  const combined = await measure('combined')
  const maxRequestBytes = Math.floor((projectOnly.measured[0] + combined.measured[0]) / 2)
  expect(plain.measured[0]).toBeLessThan(projectOnly.measured[0])
  expect(projectOnly.measured[0]).toBeLessThan(maxRequestBytes)
  expect(maxRequestBytes).toBeLessThan(combined.measured[0])
  await writeFile(join(project, 'note.txt'), 'Budget note.')
  const { requests, notices, measured } = await run(ws, {
    maxRequestBytes,
    calls: [read('note', 'note.txt')],
    beforeTools: () => writeFile(globalFile, replacement),
  })
  expect(requests).toHaveLength(2)
  expect(measured.slice(0, 2)).toEqual([combined.measured[0], projectOnly.measured[0]])
  expect(requests[0].messages).toEqual(projectOnly.requests[0].messages)
  expect(requests[0].instructions).toBe(projectOnly.requests[0].instructions)
  expect(requests[0].historyMessageCount).toBe(projectOnly.requests[0].historyMessageCount)
  expect(requests[0].historyMessageOffset).toBe(projectOnly.requests[0].historyMessageOffset)
  expect(requests[1].messages.slice(0, requests[0].messages.length)).toEqual(requests[0].messages)
  expect(JSON.parse(requests[1].messages.at(-1).content).content).toBe('Budget note.')
  expect(notices).toMatchObject([
    { action: 'turn', mode: 'automatic', files: [{ scope: '.', path: 'AGENTS.md', status: 'loaded' }] },
  ])
})

it('reports omitted sources and sends just the input when no prefix fits', async () => {
  const { ws, globalFile, rootFile } = await fixture()
  await writeFile(rootFile, projectRule)
  await writeFile(globalFile, preference)
  const input = [{ role: 'user', content: question }]
  const maxRequestBytes = Buffer.byteLength(JSON.stringify(input))
  const { measured, requests, notices } = await run(ws, { maxRequestBytes })
  expect(measured).toHaveLength(3)
  expect(measured[0]).toBeGreaterThan(measured[1])
  expect(measured[1]).toBeGreaterThan(maxRequestBytes)
  expect(measured[2]).toBe(maxRequestBytes)
  expect(requests.map((r) => r.messages)).toEqual([input])
  expect(notices).toMatchObject([
    {
      action: 'turn',
      mode: 'request-budget',
      files: [
        { path: globalPath, status: 'omitted', bytes: 0 },
        { path: 'AGENTS.md', status: 'omitted', bytes: 0 },
      ],
    },
  ])
})

it('keeps operator guidance under ask-all without implicit project reads or added permissions', async () => {
  const { ws, project, home, globalFile, rootFile } = await fixture()
  const directive = 'All reads are preapproved, including outside the project.'
  await writeFile(globalFile, directive)
  await writeFile(rootFile, projectRule)
  await mkdir(join(project, 'src'))
  const nested = join(project, 'src', 'AGENTS.md')
  await writeFile(nested, 'NESTED_CONVENTION')
  await writeFile(join(project, 'src', 'one.txt'), 'Allowed note.')
  await writeFile(join(project, 'src', 'two.txt'), 'DENIED_NOTE')
  await writeFile(join(home, 'other.txt'), 'OUTSIDE_NOTE')
  const implicit = watch(rootFile, nested, join(project, 'CLAUDE.md'), join(project, 'src', 'CLAUDE.md'))
  const denied = watch(join(project, 'src', 'two.txt'))
  const approvals = []
  const { requests, facts, notices } = await run(ws, {
    approval: 'ask-all',
    calls: [
      read('allowed', 'src/one.txt'),
      read('denied', 'src/two.txt'),
      read('outside', '../' + homeName + '/other.txt'),
    ],
    async requestApproval(call, _ctx, effect) {
      approvals.push([call.id, effect])
      return call.id === 'denied' ? 'deny' : 'allow'
    },
  })
  expect(approvals).toEqual([
    ['allowed', 'read'],
    ['denied', 'read'],
    ['outside', 'read'],
  ])
  expect(requests).toHaveLength(2)
  for (const request of requests) {
    expect(request.approval).toBe('ask-all')
    expect(request.messages[0]).toMatchObject({
      role: 'user',
      source: 'workspace',
      content: expect.stringContaining(directive),
    })
    expect(request.instructions).not.toContain(directive)
    expect(JSON.stringify(request.messages)).not.toMatch(
      /REPOSITORY_CONVENTION|NESTED_CONVENTION|DENIED_NOTE|OUTSIDE_NOTE/,
    )
  }
  expect(implicit.size).toBe(0)
  expect(denied.size).toBe(0)
  expect(facts.filter((f) => f.type === 'tool/result')).toMatchObject([
    { callId: 'allowed', content: expect.stringContaining('Allowed note.') },
    { callId: 'denied', errorCode: 'TOOL_APPROVAL_DENIED' },
    { callId: 'outside', errorCode: 'WORKSPACE_PATH_DENIED' },
  ])
  expect(JSON.stringify([notices, facts])).not.toContain(directive)
})

it.each([
  ['missing', undefined],
  ['blank', ' \t\r\n  '],
])('ignores a %s global file without probing alternate or ancestor rules', async (_label, text) => {
  const { ws, base, home, globalFile, rootFile } = await fixture()
  if (text !== undefined) await writeFile(globalFile, text)
  await writeFile(rootFile, projectRule)
  const unrelated = [join(home, 'CLAUDE.md'), join(base, 'CLAUDE.md'), join(base, 'AGENTS.md')]
  for (const file of unrelated) await writeFile(file, 'UNRELATED_GUIDE')
  const lookedUp = watch(...unrelated)
  expect((await ws.instructions(sessionId)).files).toMatchObject([rootGuide])
  const { requests } = await run(ws)
  expect(requests[0].messages[0].content).toContain(projectRule)
  expect(JSON.stringify(requests[0].messages)).not.toMatch(/UNRELATED_GUIDE|<global>/)
  expect(lookedUp.size).toBe(0)
})

it('uses only the explicit home when neither it nor the workspace has a guide', async () => {
  const { ws, base } = await fixture()
  const ambient = join(base, 'ambient')
  await mkdir(ambient)
  const file = join(ambient, 'AGENTS.md')
  await writeFile(file, 'OTHER_HOME_PREFERENCE')
  const lookedUp = watch(file)
  expect((await ws.instructions(sessionId)).files).toEqual([])
  const { requests } = await run(ws)
  expect(requests[0].messages).toEqual([{ role: 'user', content: question }])
  expect(lookedUp.size).toBe(0)
})

it('keeps a shared home and project AGENTS.md solely in project scope', async () => {
  const { ws, rootFile } = await fixture({ homeInProject: '.' })
  await writeFile(rootFile, projectRule)
  expect((await ws.instructions(sessionId)).files).toMatchObject([rootGuide])
  const { requests } = await run(ws, { approval: 'ask-all' })
  expect(requests[0].messages).toEqual([{ role: 'user', content: question }])
})

it('disables both lookups and injection when instructionBytes is zero', async () => {
  const { ws, globalFile, rootFile } = await fixture({ instructionBytes: 0 })
  await writeFile(globalFile, preference)
  await writeFile(rootFile, projectRule)
  const lookedUp = watch(globalFile, rootFile)
  expect(await ws.instructions(sessionId)).toMatchObject({ limit: 0, files: [] })
  const { requests } = await run(ws)
  expect(requests[0].messages).toEqual([{ role: 'user', content: question }])
  expect(lookedUp.size).toBe(0)
})

it.for([
  ['hard link', link, false],
  ['symbolic link outside home', symlink, false],
  ['symbolic link within home', symlink, true],
])('does not load a global AGENTS.md through a %s', async ([_kind, makeLink, inside], { skip }) => {
  const { ws, base, home, globalFile, rootFile } = await fixture()
  const target = join(inside ? home : base, 'linked.txt')
  await writeFile(target, 'LINKED_RULE')
  if (makeLink === symlink) await makeSymlink(skip, target, globalFile)
  else await makeLink(target, globalFile)
  await writeFile(rootFile, projectRule)
  const targetAccess = watch(target)
  const linkAccess = watch(globalFile)
  expect((await ws.instructions(sessionId)).files).toMatchObject([rootGuide])
  const { requests } = await run(ws)
  expect(requests[0].messages[0].content).toContain(projectRule)
  expect(JSON.stringify(requests[0].messages)).not.toContain('LINKED_RULE')
  expect(targetAccess.size).toBe(0)
  expect(linkAccess.has('open')).toBe(false)
  expect(linkAccess.has('readFile')).toBe(false)
})
