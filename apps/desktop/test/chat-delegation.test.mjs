import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'

const leader = { profile: 'local', model: 'coordinator' }
const reader = { profile: 'local', model: 'reader' }
const other = { profile: 'local', model: 'alternate' }
const laterInput = {
  inputId: 'elsewhere',
  text: 'Check shipment 415 on this service.',
  selection: { profile: 'separate', model: leader.model },
  approval: 'ask-changes',
}
const source = '倉庫 A → 倉庫 B\n'
const task = {
  id: 'route',
  role: 'architect',
  brief: 'Trace the transfer route.',
  files: ['route.txt'],
  dependsOn: [],
}
const tool = 'start_team'
const progress = 'I have started the route check.'
const marker = 'ROUTE-83'
const finding = marker + '\nThe transfer goes from A to B.'
const synthesis = 'The verified destination is B.'
const wait = { timeout: 8000, interval: 20 }

function messageText({ content }) {
  return typeof content === 'string' ? content : content.map((block) => block.text).join('')
}

async function fixture(approval, teamEnabled = true) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-chat-team-'))
  onTestFinished(() => root.remove())
  const workspace = join(root.path, 'workspace')
  const config = join(root.path, 'settings')
  const home = join(root.path, 'state')
  await mkdir(workspace)
  await mkdir(config)
  await writeFile(join(workspace, task.files[0]), source)

  // Keep the two HTTP replies independent so either side can finish first.
  const main = []
  const workers = []
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 17, completion_tokens: 4 }),
    handleTool({ body, offered, result }) {
      const gate = Promise.withResolvers()
      const history = body.messages.filter((m) => m.content && ['user', 'assistant'].includes(m.role))
      const packet = {
        model: body.model,
        history: history.map(messageText),
        offered,
        result,
        reply: gate.resolve,
      }
      if (body.model === reader.model) workers.push(packet)
      else main.push(packet)
      return gate.promise
    },
  })
  onTestFinished(() => peer.close())
  // Keep the model name identical across providers. Observe every message role on the second wire.
  const elsewhere = []
  const separate = await startLocalModels({
    handleTool({ body: { model, messages } }) {
      const gate = Promise.withResolvers()
      elsewhere.push({ model, messages, reply: gate.resolve })
      return gate.promise
    },
  })
  onTestFinished(() => separate.close())
  const local = {
    displayName: 'Loopback',
    protocol: 'openai-completions',
    apiKeyEnv: 'NEO_CHAT_TEAM_FIXTURE',
    models: [leader, reader, other].map(({ model }) => ({ id: model, name: model })),
  }
  async function configure(baseURL) {
    const providers = {
      local: { ...local, baseURL },
      separate: { ...local, baseURL: separate.baseUrl },
    }
    await writeFile(join(config, 'settings.json'), JSON.stringify({ llm: { providers } }))
  }
  await configure(peer.baseUrl)
  onTestFinished(() => vi.unstubAllEnvs())
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubEnv('IH_NEO_BASE_URL', '')
  vi.stubEnv('IH_NEO_MODEL', '')
  vi.stubEnv('IH_NEO_API_KEY', '')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('NEO_CHAT_TEAM_FIXTURE', 'synthetic')

  const notices = []
  const connect = () =>
    createDesktopHost(
      {
        workspace,
        home,
        runtime: process.env.IH_AUDIT_GATEWAY,
        ...(approval === 'full-access' && {
          openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
        }),
      },
      (event) => notices.push(event),
    )
  let host = await connect()
  onTestFinished(async () => {
    for (const packet of [...main, ...workers, ...elsewhere]) packet.reply({ text: 'Finished.' })
    await host.close()
  })
  await host.request('settings/save-role-model', { revision: 0, role: task.role, selection: reader })
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const request = (kind, params) => host.request(kind, { sessionId, ...params })
  const preview = (assignment = task) =>
    request('team/preview', {
      definition: { id: 'card-preview', leader, tasks: [assignment] },
    })
  async function reopen() {
    await host.close()
    host = await connect()
    return request('open')
  }
  const records = (type) =>
    notices
      .filter((e) => e.sessionId === sessionId && e.type === 'committed' && e.record.fact.type === type)
      .map((e) => e.record)
  const facts = (type) => records(type).map((r) => r.fact)
  const pendingCard = (name, previous) =>
    notices.find(
      (e) =>
        e.sessionId === sessionId &&
        e.type === 'approval/pending' &&
        e.item?.tool === name &&
        e.item.token !== previous,
    )?.item
  const card = (name, previous) => vi.waitUntil(() => pendingCard(name, previous), wait)
  let index = 0
  function nextMain() {
    const next = index++
    return vi.waitUntil(() => main[next], wait)
  }
  async function answer(packet, inputId, text) {
    packet.reply({ text })
    await vi.waitFor(() => {
      expect(facts('turn/end').find((f) => f.inputId === inputId)?.answer).toBe(text)
    }, wait)
  }
  async function finishElsewhere() {
    const packet = await vi.waitUntil(() => elsewhere[0], wait)
    await answer(packet, laterInput.inputId, 'Checked shipment 415.')
    expect(elsewhere).toHaveLength(1)
    const { model, messages } = packet
    expect(model).toBe(laterInput.selection.model)
    expect(messages.at(-1).role).toBe('user')
    expect(messageText(messages.at(-1))).toContain(laterInput.text)
    return messages.filter((m) => m.content).map(messageText)
  }
  async function sendElsewhere() {
    await request('submit', laterInput)
    return finishElsewhere()
  }
  async function moveEndpoint() {
    await configure(separate.baseUrl)
    const { rows } = await request('settings/providers')
    expect(rows.find((p) => p.id === leader.profile)?.url).toBe(new URL(separate.baseUrl).href)
  }

  const opened = await request('open')
  if (teamEnabled) await request('teammates/mode', { enabled: true })
  expect(opened).toMatchObject({
    inputCount: 0,
    jobs: [],
    writable: false,
    fileSourceKind: 'workspace',
  })
  if (approval === 'full-access')
    await request('approval/native-full', {
      birth: opened.birth,
      selectionVersion: opened.selectionVersion,
      policy: approval,
    })
  const seed = { inputId: 'main', text: 'Delegate a check of shipment 413.', selection: leader, approval }
  await request('submit', seed)
  const first = await nextMain()
  expect(first.model).toBe(leader.model)
  expect(first.history).toContain(seed.text)
  expect(first.offered).toContain('tool_search')
  expect(first.offered).not.toContain(tool)
  first.reply({ tool: 'tool_search', id: 'discover', args: { names: [tool] } })
  if (approval === 'ask-all') {
    const discovery = await card('tool_search')
    expect(discovery).toMatchObject({ effect: 'read', callId: 'discover', inputId: seed.inputId })
    await request('approval/decide', { token: discovery.token, decision: 'allow' })
  }
  const found = await nextMain()
  expect(found.result.id).toBe('discover')
  const names = JSON.parse(found.result.content).items.map((item) => item.name)
  expect(names).toEqual(teamEnabled && approval !== 'scoped' ? [tool] : [])
  expect(found.offered.includes(tool)).toBe(teamEnabled && approval !== 'scoped')
  return {
    workspace,
    sessionId,
    seed,
    request,
    reopen,
    records,
    facts,
    notices,
    card,
    main,
    workers,
    nextMain,
    answer,
    found,
    elsewhere,
    sendElsewhere,
    finishElsewhere,
    moveEndpoint,
    pendingCard,
    preview,
  }
}

async function propose(approval) {
  const f = await fixture(approval)
  const { request, sessionId, seed, found, records, workers } = f
  found.reply({ tool, id: 'delegate', args: { tasks: [task] } })
  const item = await f.card(tool)
  const parentCall = {
    inputId: seed.inputId,
    start: records('turn/start')[0].revision,
    request: records('tool/request').at(-1).revision,
    callId: 'delegate',
  }
  expect(item).toMatchObject({
    ...parentCall,
    sessionId,
    tool,
    effect: 'execute',
    repeatable: false,
    source: {
      workspace: f.workspace,
      proposalRef: null,
      parentModel: leader,
      policy: approval,
      confirmEachCall: true,
    },
  })
  expect(JSON.parse(item.argumentsJson)).toEqual({ tasks: [task] })
  expect(item.source.modelWork).toEqual({
    kind: 'team',
    ...leader,
    tasks: [
      {
        ...task,
        files: [
          { path: task.files[0], bytes: Buffer.byteLength(source), version: expect.stringMatching(/\S/) },
        ],
        protocol: 'openai-compatible',
        selection: reader,
      },
    ],
  })
  expect(workers).toEqual([])
  expect(await request('team/list')).toEqual([])
  const decide = (decision, repeat) => request('approval/decide', { token: item.token, decision, repeat })
  return { ...f, item, parentCall, decide, birth: item.source.birth }
}

async function launch(approval = 'ask-changes') {
  const f = await propose(approval)
  const { request, nextMain, workers, facts, notices, parentCall, birth } = f
  await f.decide('allow')
  // The child cannot finish until the test has seen the parent's acknowledgement.
  const ack = await nextMain()
  expect(ack.result.id).toBe(parentCall.callId)
  const accepted = JSON.parse(ack.result.content)
  expect(accepted).toEqual({
    teamId: expect.stringMatching(/\S/),
    status: 'accepted',
    tasks: [{ id: task.id, role: task.role }],
  })
  const { teamId } = accepted
  expect(facts('tool/approval').at(-1)).toMatchObject({ ...parentCall, decision: 'allow' })
  expect(facts('tool/result').at(-1)).toMatchObject({ ...parentCall, outputPreview: ack.result.content })
  const worker = await vi.waitUntil(() => workers[0], wait)
  expect(worker.offered).toEqual([])
  expect(worker.history).toHaveLength(1)
  expect(JSON.parse(worker.history[0])).toMatchObject({
    brief: task.brief,
    files: [{ path: task.files[0], content: source }],
    handoff: { dependencies: [] },
  })
  expect(worker.history[0]).not.toContain(f.seed.text)
  const teams = await request('team/list')
  expect(teams).toMatchObject([
    {
      id: teamId,
      birth,
      phase: 'active',
      running: true,
      sourceRevision: null,
      tasks: [{ ...task, permission: 'read', selection: reader, status: 'claimed', attempt: 1 }],
    },
  ])
  const { jobId } = teams[0].tasks[0]
  const job = () => request('job', { id: jobId })
  expect(await job()).toMatchObject({
    id: jobId,
    birth,
    status: 'running',
    trigger: 'approved-tool',
    parentCall,
    binding: reader,
    sources: f.item.source.modelWork.tasks[0].files,
  })

  const reportId = 'team-report:' + teamId
  async function settled(after = 0) {
    const end = await vi.waitUntil(
      () =>
        notices.find(
          (e) =>
            e.type === 'team/changed' &&
            e.sessionId === f.sessionId &&
            e.id === teamId &&
            !e.running &&
            e.revision > after,
        ),
      wait,
    )
    const teams = await request('team/list')
    expect(teams).toMatchObject([{ id: teamId, revision: end.revision, running: false }])
    return teams[0]
  }
  async function finishWorker() {
    worker.reply({ text: finding })
    const done = await settled()
    expect(done).toMatchObject({
      id: teamId,
      phase: 'completed',
      running: false,
      tasks: [{ jobId, status: 'completed', attempt: 1, receipt: { evidence: expect.stringMatching(/\S/) } }],
    })
    expect(await job()).toMatchObject({
      status: 'completed',
      parentCall,
      result: { text: finding },
      receipt: { sha256: expect.any(String) },
    })
    expect(workers).toHaveLength(1)
    // Wait for any routing decision so an incorrect delivery fails with the actual event.
    const event = await vi.waitUntil(
      () =>
        notices.find((e) => {
          if (e.sessionId !== f.sessionId) return false
          if (e.type === 'team/report-held') return e.teamId === teamId
          const fact = e.record?.fact
          return fact?.steerId === reportId || fact?.inputId === reportId
        }),
      wait,
    )
    return { done, delivery: event.record?.fact ?? event }
  }
  const report = {
    teamId,
    results: [{ id: task.id, role: task.role, brief: task.brief, jobId, content: finding }],
  }
  return { ...f, ack, settled, finishWorker, reportId, report, jobId }
}

async function expectSynthesis(f, admission) {
  expect(JSON.parse(admission.text.trimEnd().split('\n').at(-1))).toEqual(f.report)
  const packet = await f.nextMain()
  expect(packet.model).toBe(leader.model)
  expect(packet.history).toContain(f.seed.text)
  expect(packet.history).toContain(progress)
  expect(packet.history.at(-1)).toContain(admission.text)
  expect(packet.history.join('\n').split(admission.text)).toHaveLength(2)
  await f.answer(packet, admission.inputId, synthesis)
  expect(f.main).toHaveLength(4)
  expect(f.workers).toHaveLength(1)
}

async function expectNoJobs(f) {
  expect(f.workers).toEqual([])
  expect(await f.request('team/list')).toEqual([])
  expect((await f.request('open')).jobs).toEqual([])
  expect(await f.request('usage/requests', { purpose: 'review' })).toMatchObject({
    totalRequests: 0,
    unconfirmedJobs: 0,
    rows: [],
  })
}

async function requestReview(f) {
  const target = { id: f.report.teamId, role: task.role, selection: other }
  const preview = await f.request('team/preview-model', target)
  expect(preview).toMatchObject({ ...target, tasks: [{ id: task.id, status: 'claimed', from: reader }] })
  return f.request('team/change-model', { ...target, digest: preview.digest, leader, approval: 'scoped' })
}

it('accepts the configured read-only role from a confirmed parent without lending it any local commands', async () => {
  const f = await fixture('full-access')
  expect(f.found.offered).toContain('run_local_command')
  f.found.reply({ tool, id: 'team-once', args: { tasks: [task] } })
  const accepted = await f.nextMain()
  expect(JSON.parse(accepted.result.content)).toMatchObject({
    status: 'accepted',
    tasks: [{ id: task.id, role: task.role }],
  })
  const worker = await vi.waitUntil(() => f.workers[0], wait)
  expect(worker.model).toBe(reader.model)
  expect(worker.offered).toEqual([])
  expect(f.notices.filter((e) => e.type === 'approval/pending' && e.item)).toHaveLength(0)
  expect(f.records('tool/approval').at(-1).approvalOrigin).toBe('host')
  await f.answer(accepted, f.seed.inputId, progress)
  worker.reply({ text: finding })
  const delivery = await f.nextMain()
  expect(delivery.offered).not.toContain('run_local_command')
  expect(delivery.history.join(' ')).toContain(marker)
  const next = f.facts('input/admitted').at(-1)
  await f.answer(delivery, next.inputId, synthesis)
  expect(f.workers).toHaveLength(1)
}, 30000)

it('does not offer either live coworkers or deferred delegation with Team off', async () => {
  const f = await fixture('ask-changes', false)
  for (const name of ['start_team', 'subagent', 'team_task_create', 'send_message', 'wait_agent'])
    expect(f.found.offered).not.toContain(name)
  await f.answer(f.found, f.seed.inputId, 'Team is disabled.')
  await expectNoJobs(f)
}, 30000)

it('keeps paid delegation out of scoped chat discovery', async () => {
  const f = await fixture('scoped')
  await f.answer(f.found, f.seed.inputId, 'No delegation available.')
  expect(f.notices.filter((e) => e.type === 'approval/pending')).toEqual([])
  expect(f.main).toHaveLength(2)
  await expectNoJobs(f)
}, 30000)

it('requires a one-time decision and sends no child request on denial', async () => {
  const f = await propose('ask-changes')
  await expect(f.decide('allow', 'session')).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
  await f.decide('deny')
  const followup = await f.nextMain()
  expect(followup.result.id).toBe(f.parentCall.callId)
  await f.answer(followup, f.seed.inputId, 'Delegation declined.')
  expect(f.facts('tool/approval')).toMatchObject([{ ...f.parentCall, decision: 'deny' }])
  expect(f.facts('tool/result').at(-1)).toMatchObject({ ...f.parentCall, errorCode: 'TOOL_APPROVAL_DENIED' })
  expect(f.main).toHaveLength(3)
  await expectNoJobs(f)
}, 30000)

it.each(['before', 'after'])(
  'blocks a changed leader endpoint %s preview for an inherited role',
  async (when) => {
    const f = await fixture('ask-changes')
    const inherited = { ...task, role: 'test_engineer' }
    const plan = await f.preview(inherited)
    expect(plan.roles[inherited.role]).toMatchObject({ selectionSource: 'leader', selection: leader })
    if (when === 'before') await f.moveEndpoint()
    f.found.reply({ tool, id: 'delegate', args: { tasks: [inherited] } })
    // A stale route can be rejected during preparation, before there is a card to approve.
    const result = () => f.facts('tool/result').find((r) => r.callId === 'delegate')
    const pending = await vi.waitUntil(() => f.pendingCard(tool) ?? result(), wait)
    if (when === 'after') {
      expect(pending.tool).toBe(tool)
      await f.moveEndpoint()
    }
    if (pending.tool === tool) {
      expect
        .soft(pending.source.modelWork)
        .toMatchObject({ tasks: [{ role: inherited.role, selection: leader }] })
      await f.request('approval/decide', { token: pending.token, decision: 'allow' })
    }
    const blocked = await vi.waitUntil(result, wait)
    // Acceptance can precede the outbound HTTP request. Observe any erroneous dispatch before checking.
    if (!blocked.errorCode) await vi.waitUntil(() => f.elsewhere.length || f.workers.length, wait)
    expect(
      f.elsewhere.map(({ model, messages }) => ({
        model,
        includesFile: messages.some((m) => m.content && messageText(m).includes(JSON.stringify(source))),
      })),
    ).toEqual([])
    expect(blocked.errorCode).toMatch(/\S/)
    expect(blocked.errorCode).not.toMatch(/OUTCOME_UNKNOWN/)
    expect(blocked.outputPreview).not.toContain('"accepted"')
    const refusal = await f.nextMain()
    expect(refusal.result.id).toBe('delegate')
    await f.answer(refusal, f.seed.inputId, 'The endpoint changed.')
    await expectNoJobs(f)
  },
  30000,
)

it('rejects a same-size source change between preview and approval before dispatch', async () => {
  const f = await propose('ask-changes')
  await writeFile(join(f.workspace, task.files[0]), source.replace('B', 'C'))
  await f.decide('allow')
  const blocked = await vi.waitUntil(
    () => f.facts('tool/result').find((result) => result.callId === f.parentCall.callId),
    wait,
  )
  expect(f.facts('tool/approval')).toMatchObject([{ ...f.parentCall, decision: 'allow' }])
  expect(blocked).toMatchObject({ ...f.parentCall, errorCode: 'TEAM_CHANGED' })
  expect(JSON.parse(blocked.outputPreview)).toMatchObject({ status: 'rejected', errorCode: 'TEAM_CHANGED' })
  expect(blocked.outputPreview).not.toContain('"accepted"')
  await expectNoJobs(f)
}, 30000)

it('finishes a stale delegation and drains the queued input without an outcome acknowledgement', async () => {
  const f = await propose('ask-changes')
  const later = { ...f.seed, inputId: 'next', text: 'Check shipment 414 instead.' }
  const queued = await f.request('submit', later)
  expect(queued.status).toBe('queued')
  await writeFile(join(f.workspace, task.files[0]), source.replace('B', 'C'))
  await f.decide('allow')
  const result = await vi.waitUntil(
    () => f.facts('tool/result').find((r) => r.callId === f.parentCall.callId),
    wait,
  )
  expect(result).toMatchObject({ ...f.parentCall, errorCode: 'TEAM_CHANGED' })
  expect(JSON.parse(result.outputPreview)).toMatchObject({ status: 'rejected', errorCode: result.errorCode })
  const refusal = await f.nextMain()
  expect(refusal.result.id).toBe(f.parentCall.callId)
  expect(refusal.result.content).toContain(result.errorCode + ': ' + result.outputPreview)
  await f.answer(refusal, f.seed.inputId, 'The source changed. Please request a new check.')
  const next = await f.nextMain()
  expect(next.history.at(-1)).toContain(later.text)
  await f.answer(next, later.inputId, 'Shipment 414 is ready.')
  const ids = [f.seed.inputId, later.inputId]
  for (const type of ['input/admitted', 'turn/start', 'turn/end'])
    expect(f.facts(type).map((r) => r.inputId)).toEqual(ids)
  await expectNoJobs(f)
  expect(await f.reopen()).toMatchObject({ completedCount: 2, pending: [] })
  expect(await f.request('submit', f.seed)).toMatchObject({ status: 'completed' })
  expect(await f.request('resumeQueue', { inputId: later.inputId, admitted: queued.admitted })).toMatchObject(
    { status: 'completed' },
  )
  expect(f.main).toHaveLength(4)
  await expectNoJobs(f)
}, 30000)

it('shows the exact planned file version again after a same-size edit and renewed approval', async () => {
  const f = await propose('ask-changes')
  const original = await f.preview()
  await writeFile(join(f.workspace, task.files[0]), source.replace('B', 'C'))
  const changed = await f.preview()
  expect(changed.digest).not.toBe(original.digest)
  const { inputId, start } = f.parentCall
  await f.request('approval/change', {
    birth: f.birth,
    inputId,
    start,
    expectedRevision: start,
    policy: 'ask-all',
  })
  const renewed = await f.card(tool, f.item.token)
  expect(renewed).toMatchObject({
    ...f.parentCall,
    argumentsJson: f.item.argumentsJson,
    source: { policy: 'ask-all' },
  })
  expect(renewed.token).not.toBe(f.item.token)
  expect(changed.tasks[0].sources[0].version).not.toBe(original.tasks[0].sources[0].version)
  for (const [card, plan] of [
    [f.item, original],
    [renewed, changed],
  ]) {
    const [{ path, bytes, version }] = plan.tasks[0].sources
    expect(version).toMatch(/\S/)
    expect({ path, bytes }).toEqual({ path: task.files[0], bytes: Buffer.byteLength(source) })
    expect.soft(card.source.modelWork.tasks[0].files).toEqual([{ path, bytes, version }])
  }
  await expect(f.decide('allow')).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
  await f.request('approval/decide', { token: renewed.token, decision: 'deny' })
  await f.answer(await f.nextMain(), inputId, 'No delegation.')
  await expectNoJobs(f)
}, 30000)

it('returns one verified result to the idle leader and reopens without another dispatch or charge', async () => {
  const f = await launch()
  await f.answer(f.ack, f.seed.inputId, progress)
  const { done, delivery } = await f.finishWorker()
  expect(delivery).toMatchObject({
    type: 'input/admitted',
    inputId: f.reportId,
    binding: leader,
    approval: 'ask-all',
  })
  await expectSynthesis(f, delivery)
  expect(f.facts('steer/admitted')).toEqual([])
  const inputIds = [f.seed.inputId, f.reportId]
  for (const type of ['input/admitted', 'turn/start', 'turn/end'])
    expect(f.facts(type).map((fact) => fact.inputId)).toEqual(inputIds)

  const usage = await f.request('usage/requests')
  expect(usage).toMatchObject({ totalRequests: 5, unconfirmedJobs: 0 })
  expect(usage.rows.filter((r) => r.purpose === 'review')).toMatchObject([
    {
      inputId: f.jobId,
      ...reader,
      outcome: 'end',
      attempts: [{ attempt: 1, input: 17, output: 4 }],
    },
  ])
  const cold = await f.reopen()
  expect(cold).toMatchObject({
    birth: f.birth,
    inputCount: 2,
    completedCount: 2,
    pending: [],
    jobs: [{ id: f.jobId, status: 'completed' }],
  })
  expect(cold.events.filter((r) => r.fact.type === 'input/admitted').map((r) => r.fact.inputId)).toEqual(
    inputIds,
  )
  expect(cold.events.at(-1).fact).toMatchObject({ type: 'turn/end', inputId: f.reportId, answer: synthesis })
  expect(await f.request('submit', f.seed)).toMatchObject({ status: 'completed' })
  expect(await f.request('team/resume', { id: done.id, command: { revision: done.revision } })).toEqual(done)
  expect((await f.request('open')).headRevision).toBe(cold.headRevision)
  expect(await f.request('usage/requests')).toEqual(usage)
  expect(f.main).toHaveLength(4)
  expect(f.workers).toHaveLength(1)
}, 30000)

it.each(['live', 'reopened'])(
  'holds one report for an explicit operator retry in a %s session',
  async (state) => {
    const f = await launch()
    const id = f.report.teamId
    const resume = (command) => f.request('team/resume', { id, command })
    const held = () => f.notices.filter((e) => e.type === 'team/report-held' && e.sessionId === f.sessionId)
    await f.answer(f.ack, f.seed.inputId, progress)
    f.workers[0].reply({ text: ' ' })
    const blocked = await f.settled()
    expect(blocked).toMatchObject({
      phase: 'blocked',
      tasks: [{ jobId: f.jobId, status: 'failed', attempt: 1, operationId: expect.stringMatching(/\S/) }],
    })
    const {
      revision,
      tasks: [failed],
    } = blocked
    if (state === 'reopened') await f.reopen()
    // A revision alone must neither spend another request nor issue a completion notice.
    expect(await resume({ revision })).toEqual(blocked)
    expect(f.workers).toHaveLength(1)
    expect(held()).toEqual([])
    await resume({ revision, operationId: failed.operationId })
    const retry = await vi.waitUntil(() => f.workers[1], wait)
    expect(retry.history).toEqual(f.workers[0].history)
    expect(held()).toEqual([])
    retry.reply({ text: finding })
    const done = await f.settled(revision)
    const [completed] = done.tasks
    expect(completed.jobId).not.toBe(f.jobId)
    expect(completed.operationId).not.toBe(failed.operationId)
    expect(await f.request('job', { id: f.jobId })).toMatchObject({
      trigger: 'approved-tool',
      parentCall: f.parentCall,
    })
    const retriedJob = await f.request('job', { id: completed.jobId })
    expect(retriedJob).toMatchObject({
      trigger: 'operator',
      status: 'completed',
      result: { text: finding },
    })
    expect(retriedJob.parentCall).toBeUndefined()
    expect(done).toMatchObject({
      phase: 'completed',
      tasks: [{ id: task.id, status: 'completed', attempt: 2, selection: reader }],
    })
    expect(held()).toMatchObject([{ teamId: id, birth: f.birth }])
    const sameView = await f.request('open')
    expect(sameView.heldReports).toEqual([id])
    expect(held()[0].sequence).toBeLessThanOrEqual(sameView.sequence)
    expect(await resume({ revision: done.revision })).toEqual(done)
    await f.reopen()
    expect(await resume({ revision: done.revision })).toEqual(done)
    const usage = await f.request('usage/requests', { purpose: 'review' })
    expect(usage).toMatchObject({ totalRequests: 2, unconfirmedJobs: 0 })
    expect(usage.rows.map((r) => r.inputId).sort()).toEqual([f.jobId, completed.jobId].sort())
    expect(held()).toHaveLength(1)
    expect(f.facts('tool/approval')).toMatchObject([{ ...f.parentCall, decision: 'allow' }])
    expect(f.facts('input/admitted').map((r) => r.inputId)).toEqual([f.seed.inputId])
    expect(f.facts('steer/admitted')).toEqual([])
    expect(f.main).toHaveLength(3)
    expect(f.workers).toHaveLength(2)
    expect(f.elsewhere).toEqual([])
  },
  30000,
)

it('steers the original active turn exactly once when the approved reader finishes first', async () => {
  const f = await launch('ask-all')
  const { delivery: steer } = await f.finishWorker()
  const identity = { inputId: f.seed.inputId, start: f.parentCall.start }
  expect(steer).toMatchObject({ type: 'steer/admitted', ...identity, steerId: f.reportId })
  const receipt = () => f.request('controlReceipt', { kind: 'steer', id: f.reportId })
  expect(await receipt()).toMatchObject({ ...identity, status: 'pending' })
  f.ack.reply({ text: progress })
  await expectSynthesis(f, steer)
  expect(await receipt()).toMatchObject({ ...identity, status: 'applied' })
  expect(f.facts('steer/applied')).toMatchObject([{ ...identity, steerIds: [f.reportId] }])
  for (const type of ['input/admitted', 'turn/start', 'steer/admitted', 'turn/end'])
    expect(f.facts(type).map((fact) => fact.inputId)).toEqual([f.seed.inputId])
}, 30000)

it.each(['queued', 'active', 'completed'])(
  'holds the report for a later %s input on another model',
  async (state) => {
    const f = await launch()
    const queued = state === 'queued'
    if (!queued) await f.answer(f.ack, f.seed.inputId, progress)
    const later = {
      inputId: 'later',
      selection: other,
      text: 'Check a different shipment.',
      approval: 'ask-changes',
    }
    const admitted = await f.request('submit', later)
    if (queued) expect(admitted.status).toBe('queued')
    const finish = (packet) => f.answer(packet, later.inputId, 'Finished the other shipment.')
    const current = queued ? undefined : await f.nextMain()
    if (state === 'completed') await finish(current)
    const { delivery } = await f.finishWorker()
    if (queued) f.ack.reply({ text: progress })
    const packet = current ?? (await f.nextMain())
    expect({
      delivery: delivery.type,
      model: packet.model,
      receivedReport: packet.history.some((s) => s.includes(marker)),
    }).toEqual({ delivery: 'team/report-held', model: other.model, receivedReport: false })
    expect(packet.history.at(-1)).toContain(later.text)
    if (state !== 'completed') await finish(packet)
    expect(f.facts('steer/admitted')).toEqual([])
    expect(f.facts('input/admitted').map((i) => i.inputId)).toEqual([f.seed.inputId, later.inputId])
    expect(f.main.map((p) => p.model)).toEqual([leader.model, leader.model, leader.model, other.model])
    expect(f.workers).toHaveLength(1)
  },
  30000,
)

it.each(['queued', 'active', 'completed'])(
  'refuses review by the old leader while input B is %s',
  async (state) => {
    const f = await launch()
    if (state !== 'queued') await f.answer(f.ack, f.seed.inputId, progress)
    const receipt = await f.request('submit', laterInput)
    if (state === 'queued') expect(receipt.status).toBe('queued')
    if (state === 'active') await vi.waitUntil(() => f.elsewhere[0], wait)
    if (state === 'completed') await f.finishElsewhere()
    const review = await requestReview(f)
    expect.soft(review).toEqual({ changed: 0, review: 'unavailable' })
    // Drain an incorrectly admitted review to observe its actual destination and history.
    if (state === 'completed' && review.review === 'requested') {
      const admitted = f.facts('input/admitted').at(-1)
      await f.answer(await f.nextMain(), admitted.inputId, 'Keep the original reader.')
    }
    expect(await f.request('job', { id: f.jobId })).toMatchObject({ status: 'running', binding: reader })
    expect(await f.request('team/list')).toMatchObject([
      {
        changes: [],
        tasks: [{ jobId: f.jobId, status: 'claimed', attempt: 1, selection: reader }],
      },
    ])
    const { delivery } = await f.finishWorker()
    expect(delivery.type).toBe('team/report-held')
    expect(f.facts('steer/admitted')).toEqual([])
    if (state === 'queued') await f.answer(f.ack, f.seed.inputId, progress)
    if (state !== 'completed') await f.finishElsewhere()
    expect.soft(f.main.some((p) => p.history.some((s) => s.includes(laterInput.text)))).toBe(false)
    expect.soft(f.facts('input/admitted').map((r) => r.inputId)).toEqual([f.seed.inputId, laterInput.inputId])
    expect(f.elsewhere).toHaveLength(1)
    expect(f.main).toHaveLength(3)
  },
  30000,
)

it('refuses review by A after B finishes with a cancelled A input at the end of the queue', async () => {
  const f = await launch()
  await f.answer(f.ack, f.seed.inputId, progress)
  await f.request('submit', laterInput)
  await vi.waitUntil(() => f.elsewhere[0], wait)
  const queued = { ...f.seed, inputId: 'cancelled-a', text: 'Check shipment 416 on the original service.' }
  expect(await f.request('submit', queued)).toMatchObject({ status: 'queued' })
  expect(await f.request('cancel', { inputId: queued.inputId })).toMatchObject({ status: 'cancelled' })
  await f.finishElsewhere()

  const review = await requestReview(f)
  expect.soft(review).toEqual({ changed: 0, review: 'unavailable' })
  if (review.review === 'requested') {
    const admitted = f.facts('input/admitted').at(-1)
    await f.answer(await f.nextMain(), admitted.inputId, 'Keep the original reader.')
  }
  expect(await f.request('team/list')).toMatchObject([
    {
      changes: [],
      tasks: [{ jobId: f.jobId, status: 'claimed', attempt: 1, selection: reader }],
    },
  ])
  expect((await f.finishWorker()).delivery.type).toBe('team/report-held')
  expect(f.facts('steer/admitted')).toEqual([])
  expect.soft(f.facts('turn/start').map((r) => r.inputId)).toEqual([f.seed.inputId, laterInput.inputId])
  expect.soft(f.main.some((p) => p.history.some((s) => s.includes(laterInput.text)))).toBe(false)
  expect(f.main).toHaveLength(3)
}, 30000)

it.each(['idle', 'active'])(
  'sends the report once to the %s leader and hides it on provider switch',
  async (state) => {
    const f = await launch()
    if (state === 'idle') await f.answer(f.ack, f.seed.inputId, progress)
    const { delivery } = await f.finishWorker()
    expect(delivery.type).toBe(state === 'idle' ? 'input/admitted' : 'steer/admitted')
    if (state === 'active') f.ack.reply({ text: progress })
    await expectSynthesis(f, delivery)
    const raw = delivery.text.trimEnd().split('\n').at(-1)
    await f.reopen()
    const history = await f.sendElsewhere()
    expect(
      f.main
        .flatMap((p) => p.history)
        .join('\n')
        .split(raw),
    ).toHaveLength(2)
    expect(history).toContain(f.seed.text)
    expect(history).toContain(synthesis)
    if (state === 'idle') expect(history).toContain(progress)
    expect(history.join('\n')).not.toContain(raw)
  },
  30000,
)

async function beginReview(state) {
  const f = await launch()
  let current = f.ack
  if (state !== 'active') await f.answer(f.ack, f.seed.inputId, progress)
  if (state === 'active follow-up') {
    // Open this turn after the job exists so read_job is available when the review steers it.
    const update = { ...f.seed, inputId: 'update', text: 'How is the route check going?' }
    await f.request('submit', update)
    current = await f.nextMain()
    expect(current.history.at(-1)).toContain(update.text)
  }
  expect(await requestReview(f)).toEqual({ changed: 0, review: 'requested' })
  const control = f.facts(state === 'idle' ? 'input/admitted' : 'steer/admitted').at(-1)
  expect(control.steerId ?? control.inputId).toMatch(/^team-review:/)
  if (state !== 'idle') current.reply({ text: progress })
  const review = await f.nextMain()
  expect(review.model).toBe(leader.model)
  expect(review.history.at(-1)).toContain(control.text)
  const raw = control.text.trimEnd().split('\n').at(-1)
  const data = JSON.parse(raw)
  expect(data).toMatchObject({
    teamId: f.report.teamId,
    assignments: [
      { jobId: f.jobId, current: reader, requested: other, requestId: expect.stringMatching(/\S/) },
    ],
  })
  return { f, control, review, raw, data }
}

it.each(['idle', 'active'])(
  'keeps the %s leader’s review ticket out of another provider’s history',
  async (state) => {
    const { f, control, review, raw, data } = await beginReview(state)
    const answer = 'The original reader will continue.'
    await f.answer(review, control.inputId, answer)
    const later = { ...f.seed, inputId: 'note', text: 'Save my note: {"requestId":"shipment-414"}' }
    await f.request('submit', later)
    await f.answer(await f.nextMain(), later.inputId, 'Note saved.')
    const { delivery } = await f.finishWorker()
    expect(delivery.type).toBe('team/report-held')
    await f.reopen()
    const history = await f.sendElsewhere()
    expect(history).toContain(answer)
    expect(history).toContain(later.text)
    expect(history).toContain('Note saved.')
    expect.soft(history.join('\n')).not.toContain(raw)
    expect(JSON.stringify(f.elsewhere[0].messages)).not.toContain(data.assignments[0].requestId)
  },
  30000,
)

async function expectReviewHidden(f, data, result) {
  // Tool arguments can be in assistant.tool_calls even when content is null.
  const [{ messages }] = f.elsewhere
  const wire = JSON.stringify(messages)
  const [{ requestId, jobId }] = data.assignments
  expect({
    teamId: wire.includes(data.teamId),
    requestId: wire.includes(requestId),
    jobId: wire.includes(jobId),
    toolResult: wire.includes(JSON.stringify(result.content).slice(1, -1)),
    workerText: wire.includes(marker),
  }).toEqual({ teamId: false, requestId: false, jobId: false, toolResult: false, workerText: false })

  // The next model gets neither half of these exchanges. The operator can still read both originals.
  const { events, birth } = await f.reopen()
  for (const { id, content } of [f.ack.result, result]) {
    expect(messages.some((m) => m.tool_calls?.some((c) => c.id === id) || m.tool_call_id === id)).toBe(false)
    const saved = events.find(({ fact }) => fact.type === 'tool/result' && fact.callId === id)
    expect(saved?.outputRef).toEqual(expect.any(String))
    const page = await f.request('outputs/page', {
      birth,
      readerId: 'review-evidence',
      query: { kind: 'read', ref: saved.outputRef },
    })
    expect(page).toMatchObject({ kind: 'read', record: { callId: id }, text: content })
  }
}

it.each(['idle', 'active'])(
  'hides the %s leader’s keep decision and result after a provider switch',
  async (state) => {
    const { f, control, review, data } = await beginReview(state)
    const tool = 'decide_role_model'
    const [assignment] = data.assignments
    expect(review.offered).toContain('tool_search')
    review.reply({ tool: 'tool_search', id: 'find-decision', args: { names: [tool] } })
    const found = await f.nextMain()
    expect(found.result.id).toBe('find-decision')
    expect(found.offered).toContain(tool)
    const args = {
      teamId: data.teamId,
      requestId: assignment.requestId,
      decision: 'keep',
      reason: 'Nearly done.',
    }
    found.reply({ tool, id: 'keep-reader', args })
    if (state === 'active') {
      const card = await f.card(tool)
      expect(card).toMatchObject({ inputId: control.inputId, callId: 'keep-reader' })
      await f.request('approval/decide', { token: card.token, decision: 'allow' })
    }
    const decided = await f.nextMain()
    expect(decided.result.id).toBe('keep-reader')
    expect(JSON.parse(decided.result.content)).toEqual({ task: task.id, status: 'continuing' })
    const answer = 'The current reader is finishing the check.'
    await f.answer(decided, control.inputId, answer)
    const history = await f.sendElsewhere()
    expect(history).toContain(f.seed.text)
    expect(history).toContain(answer)
    expect((await f.finishWorker()).delivery.type).toBe('team/report-held')
    await expectReviewHidden(f, data, decided.result)
  },
  30000,
)

it.each(['idle', 'active follow-up'])(
  'hides read_job during an %s review from the next provider',
  async (state) => {
    const { f, control, review, data } = await beginReview(state)
    const [assignment] = data.assignments
    expect(review.offered).toContain('read_job')
    expect((await f.finishWorker()).delivery.type).toBe('team/report-held')
    review.reply({ tool: 'read_job', id: 'review-evidence', args: { id: assignment.jobId } })
    const evidence = await f.nextMain()
    expect(evidence.result.id).toBe('review-evidence')
    expect(JSON.parse(evidence.result.content)).toMatchObject({
      id: f.jobId,
      status: 'completed',
      result: { text: finding },
    })
    const answer = 'The reader finished during the review.'
    await f.answer(evidence, control.inputId, answer)
    const history = await f.sendElsewhere()
    expect(history).toContain(f.seed.text)
    expect(history).toContain(answer)
    await expectReviewHidden(f, data, evidence.result)
  },
  30000,
)
