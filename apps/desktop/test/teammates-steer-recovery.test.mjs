import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtempDisposable, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '@ih-neo/test-support'
import { groupActivities } from '../../../baseline/packages/desktop/src/renderer/session/activity-groups.ts'
import { workStages } from '../../../baseline/packages/desktop/src/renderer/session/work-stages.ts'
import { createDesktopHost } from '../src/host.mjs'
import { earlierPage, initialView, timelineRows } from '../src/view.mjs'
import { checkUsage } from './fixtures/team-check-report.mjs'
import { startWorkspaceWorker } from './fixtures/workspace-worker.mjs'

// Report actual tool entry, not just a durable request. The test never
// replaces the handler, its signal, the underlying service, or its result.
const observeTeam = `
  import { registerHooks } from 'node:module'
  registerHooks({
    resolve(specifier, context, next) {
      const found = next(specifier, context)
      if (specifier !== '@ih-neo/local-session' || !context.parentURL?.endsWith('/desktop/src/host.mjs')) return found
      const url = JSON.stringify(found.url)
      const code = 'import * as local from ' + url + '; export * from ' + url + ';' +
        'export function createTeammatesTools(...args) {' +
        '  return local.createTeammatesTools(...args).map(tool => ({...tool, execute(args, ctx) {' +
        '    const run = tool.execute(args, ctx);' +
        '    process.send({event:{type:"test/entered", name:tool.definition.name, callId:ctx.callId}});' +
        '    return run;' +
        '  }}));' +
        '}'
      return { url: 'data:text/javascript;base64,' + Buffer.from(code).toString('base64'), shortCircuit: true }
    },
  })
`

const check = `
  import { appendFileSync, existsSync, readFileSync } from 'node:fs'
  import { setTimeout as delay } from 'node:timers/promises'
  import assert from 'node:assert/strict'
  appendFileSync('executions', 'started\\n')
  const deadline = Date.now() + 30000
  while (!existsSync('release') && Date.now() < deadline) await delay(30)
  assert.equal(readFileSync('release', 'utf8'), '42')
  appendFileSync('executions', 'finished\\n')
`

// The child reads the marker as soon as it exists. A direct write can make
// an empty file visible between open and write, failing the check spuriously.
async function publishRelease(workspace, write = writeFile) {
  const staged = path.join(workspace, 'release.tmp')
  await write(staged, '42')
  await rename(staged, path.join(workspace, 'release'))
}

it('keeps the release marker invisible until its contents are complete', async () => {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-steer-marker-'))
  onTestFinished(() => scratch.remove())
  const marker = path.join(scratch.path, 'release')
  await publishRelease(scratch.path, async (file, content) => {
    await writeFile(file, '')
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await writeFile(file, content)
  })
  expect(await readFile(marker, 'utf8')).toBe('42')
})

const initial = 'Run the check, then add a task and ask the checker to start it.'
const redirect = 'Leave the check running. Do not add a task or send more work. Report progress once, then wait for me.'
const progress = 'The existing check is still running. No follow-up was assigned.'
const job = 'Run the unit check once.'
const done = 'The original check completed.'
const lookup = 'Read back the original checker receipt without assigning any work.'
const newTask = 'Give checker a new and unrelated acknowledgement task.'
const newInstruction = 'Acknowledge this new assignment without running any tests.'
const newAnswer = 'I received the new assignment.'
const tool = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })

// The standard local model fixture emits one call per batch. This loopback
// endpoint deliberately returns a wait and two subsequent actions together.
async function model(targets) {
  const requests = [], errors = []
  const nextReport = Promise.withResolvers()
  function reply(body) {
    const last = body.messages.at(-1)
    const offered = body.tools?.map(t => t.function.name) ?? []
    const request = { messages: body.messages, offered, last }
    requests.push(request)
    const ptc = offered.includes('run_code')
    if (last.content === initial) {
      const spawn = { role: 'test_engineer', name: 'checker', description: 'Check shared work', prompt: job }
      return [ptc ? tool('start', 'run_code', { code: 'inspect(await tools.subagent(' + JSON.stringify(spawn) + '))' })
        : tool('start', 'subagent', spawn)]
    }
    if (last.content === job) return [tool('check', 'run_workspace_check', { checkId: 'unit' })]
    if (last.tool_call_id === 'check') return done
    if (last.tool_call_id === 'start' && ptc) return [tool('wait', 'run_code', { code: [
      'try { await tools.wait_agent(' + JSON.stringify({ targets, timeoutMs: 60000 }) + ') } catch {}',
      'try { await tools.team_task_create({ title: "Obsolete task" }) } catch {}',
      'try { await tools.send_message({ target: "checker", message: "Start the obsolete task" }) } catch {}',
      'inspect({count:3})',
    ].join('\n') })]
    if (last.tool_call_id === 'start') return [
      tool('wait', 'wait_agent', { targets, timeoutMs: 60000 }),
      tool('stale-task', 'team_task_create', { title: 'Obsolete task' }),
      tool('stale-message', 'send_message', { target: 'checker', message: 'Start the obsolete task' }),
    ]
    if (last.content === redirect) return progress
    if (last.content === lookup) return [tool('roster', 'list_agents', {})]
    if (last.tool_call_id === 'roster') {
      const member = JSON.parse(last.content).agents.find(a => a.name === 'checker')
      return JSON.parse(member.lastReceipt.summary).answer
    }
    if (last.content === newTask)
      return [tool('fresh', 'send_message', { target: 'checker', message: newInstruction })]
    if (last.tool_call_id === 'fresh') return 'New assignment sent.'
    if (last.content === newInstruction) return nextReport.promise
    if (last.content?.includes(newAnswer)) return 'New result received.'
    // An uninvited notification turn would let the model try the old task
    // again even though the original batch's tail has already been stopped.
    if (last.tool_call_id === 'follow-up') return 'Recorded the completion.'
    if (last.content?.includes(done) && ptc)
      return [tool('follow-up', 'run_code', { code: 'await tools.team_task_create({title:"Obsolete task"})' })]
    if (last.content?.includes(done)) return offered.includes('team_task_create')
      ? [tool('follow-up', 'team_task_create', { title: 'Obsolete task' })] : 'Recorded the completion.'
    throw Error('Unexpected model request ' + (last.tool_call_id ?? last.role))
  }
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) throw Error('Unexpected route')
      const parts = []
      for await (const part of req) parts.push(part)
      const result = await reply(JSON.parse(Buffer.concat(parts).toString()))
      const calls = Array.isArray(result)
      if (calls && result.some(c => !requests.at(-1).offered.includes(c.function.name))) throw Error('Tool not offered')
      const delta = calls ? { tool_calls: result.map((c, index) => ({ index, ...c })) } : { content: result }
      const send = frame => res.write('data: ' + JSON.stringify(frame) + '\n\n')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      send({ choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: calls ? 'tool_calls' : 'stop' }], usage: checkUsage })
      res.end('data: [DONE]\n\n')
    } catch (error) {
      errors.push(error.message)
      res.writeHead(400).end(error.message)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { requests, errors, baseURL: 'http://127.0.0.1:' + server.address().port,
    finishNewTask: () => nextReport.resolve(newAnswer),
    async close() {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}

it.each([
  { scenario: 'named child', targets: ['checker'] },
  { scenario: 'all children', targets: [] },
  { scenario: 'PTC wait', targets: ['checker'], ptc: true },
])('yields a Team wait ($scenario) to one human redirect and keeps the original check', async ({ targets, ptc }) => {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-steer-wait-'))
  const workspace = path.join(scratch.path, 'project')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'unit.mjs'), check)
  const release = () => publishRelease(workspace)
  const runs = () => readFile(path.join(workspace, 'executions'), 'utf8')
  const peer = await model(targets)
  const workers = []
  let worker, send, sessionId
  onTestFinished(async () => {
    await release()
    peer.finishNewTask()
    for (const { child, exited } of workers) {
      if (child.connected) child.send({ kind: 'shutdown-all' })
      await exited
    }
    await peer.close()
    await scratch.remove()
  })
  const rpc = (kind, args = {}) => send(kind, { sessionId, ...args })
  const launch = async () => {
    worker = startWorkspaceWorker(scratch.path, {
      IH_NEO_BASE_URL: peer.baseURL, IH_NEO_PROTOCOL: 'chat', IH_NEO_MODEL: 'ledger', IH_NEO_API_KEY: 'synthetic',
      NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(observeTeam).toString('base64'),
    })
    workers.push(worker)
    send = worker.client(randomUUID())
    const workspaceChecks = { roles: ['test_engineer'], acknowledgeUnconfinedPreview: true, checks: [{
      id: 'unit', title: 'Test-only local unit check', argv: ['node', 'unit.mjs'], timeoutMs: 35000,
    }] }
    await send('init', { workspace, workspaceChecks })
    sessionId ??= (await send('create', { mode: 'workspace' })).sessionId
    return rpc('open')
  }
  const stop = async () => {
    worker.child.send({ kind: 'shutdown-all' })
    expect(await worker.exited).toEqual([0, null])
  }
  const events = () => worker.events.map(m => m.event)
  const records = type => events().map(e => e.record).filter(r => r?.fact.type === type)
  const entered = () => events().filter(e => e.type === 'test/entered').map(e => e.name)
  const until = async read => {
    let value, failed
    await vi.waitFor(async () => {
      failed = events().find(e => ['fault', 'teammates/lifecycle-error'].includes(e.type) || e.record?.fact.type === 'turn/failed')
      if (!failed && !peer.errors.length) expect(value = await read()).toBeTruthy()
    }, { timeout: 12000, interval: 60 })
    expect({ failed, errors: peer.errors }).toEqual({ failed: undefined, errors: [] })
    return value
  }
  const checker = async () => {
    const roster = await rpc('teammates/quarantine/read')
    expect(roster.supported, roster.reasonCode).toBe(true)
    return roster.agents.find(a => a.name === 'checker')
  }
  const { birth } = await launch()
  await rpc('teammates/mode', { enabled: true })
  if (ptc) await rpc('ptc/mode', { enabled: true })
  await rpc('submit', { inputId: 'lead', text: initial, mode: 'workspace', approval: 'ask-changes' })
  const grant = await until(() => events().find(e => e.item?.token)?.item)
  await rpc('approval/decide', { token: grant.token, decision: 'allow', repeat: 'once' })
  const { requestId } = await until(() => events().find(e => e.type === 'workspace-check/pending'))
  const visit = 'synthetic'
  const { request, checkDigest } = await rpc('workspace-check/pending', { requestId, birth, visit })
  expect(request).toMatchObject({ checkId: 'unit', cwd: await realpath(workspace), argv: [process.execPath, 'unit.mjs'] })
  await rpc('workspace-check/confirm', { requestId, birth, visit, checkDigest, decision: 'allow' })
  await until(() => entered().includes('wait_agent'))
  await until(async () => (await runs()) === 'started\n')
  const active = await checker()
  expect(active).toMatchObject({ status: 'running', lastReceipt: null })
  const output = JSON.parse(peer.requests.find(p => p.last.tool_call_id === 'start').last.content)
  const spawn = ptc ? output.value : output
  expect(active.activeTurnId).toEqual(expect.any(String))
  expect(spawn).toMatchObject({ accepted: true, member: {
    id: active.id, parentId: sessionId, name: 'checker', role: 'test_engineer', status: 'running',
    activeTurnId: active.activeTurnId, lastReceipt: null,
  } })
  const before = peer.requests.length
  expect(before).toBe(3)
  const start = records('turn/start')[0].revision
  const direction = { steerId: 'change', ifStartedAt: start, text: redirect, attemptBirth: birth }
  const issue = () => rpc('steer', direction)
  const [first, duplicate] = await Promise.all([issue(), issue()])
  expect(first).toMatchObject({ inputId: 'lead', start, status: 'pending' })
  expect(duplicate).toMatchObject({ inputId: 'lead', start, steerId: 'change', text: redirect })
  const answer = await until(() => records('turn/end').find(e => e.fact.inputId === 'lead'))
  expect(answer.fact.answer).toBe(progress)
  const next = peer.requests[before]
  expect(next.last).toMatchObject({ role: 'user', content: redirect })
  expect(next.messages.filter(m => m.content === redirect)).toHaveLength(1)
  expect(next.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id))
    .toEqual(ptc ? ['start', 'wait'] : ['start', 'wait', 'stale-task', 'stale-message'])
  expect(records('steer/admitted').map(r => r.fact)).toMatchObject([
    { steerId: 'change', inputId: 'lead', start, text: redirect, origin: { kind: 'human' } },
  ])
  expect(records('steer/applied').map(r => r.fact.steerIds)).toEqual([['change']])
  const results = records('tool/result').map(r => [r.fact.callId, r.fact.errorCode])
  if (ptc) {
    const output = JSON.parse(next.messages.find(m => m.tool_call_id === 'wait').content)
    expect(output.value).toEqual({ count: 3 })
    expect(output.calls.map(c => c.tool)).toEqual(['wait_agent', 'team_task_create', 'send_message'])
  } else expect(results).toEqual([['start', undefined], ['wait', 'TOOL_WAIT_INTERRUPTED'],
    ['stale-task', 'TOOL_CANCELLED_BEFORE_DISPATCH'], ['stale-message', 'TOOL_CANCELLED_BEFORE_DISPATCH']])
  expect(entered()).toEqual(['subagent', 'wait_agent'])
  expect((await rpc('team-board/read')).tasks).toEqual([])
  expect(await runs()).toBe('started\n')
  expect(await checker()).toMatchObject({ id: active.id, activeTurnId: active.activeTurnId, status: 'running' })
  await delay(350)
  expect(peer.requests).toHaveLength(before + 1)
  expect((await rpc('teammates/usage', { birth })).usage.knownTotalTokens).toBe(120)
  await release()
  const receipt = await until(async () => (await checker()).lastReceipt)
  expect(await checker()).toMatchObject({ id: active.id, parentId: sessionId, status: 'idle', lastReceipt: receipt })
  expect(receipt).toMatchObject({ turnId: active.activeTurnId, status: 'completed' })
  expect(JSON.parse(receipt.summary)).toMatchObject({
    answer: done, verification: { scope: 'turn', omitted: 0,
      checks: [{ tool: 'run_workspace_check', id: 'unit', status: 'passed', exitCode: 0 }] },
  })
  const notice = await until(() => records('input/admitted').find(e => e.fact.origin?.purpose === 'teammate'))
  expect(notice.fact.text).toBe(receipt.summary)
  const terminal = await until(() => [...records('input/cancelled'), ...records('turn/end')]
    .find(e => e.fact.inputId === notice.fact.inputId))
  const current = await rpc('open')
  const notices = peer.requests.filter(p => p.last.content?.includes(done))
  const summary = (await rpc('teammates/usage', { birth })).usage
  const work = await rpc('teammates/activity', { birth, memberId: active.id })
  const evidence = { targets, ptc: !!ptc, before, redirected: peer.requests[before].last.content === redirect,
    results, entered: entered(), calls: peer.requests.length, notices: notices.length,
    taskCount: (await rpc('team-board/read')).tasks.length,
    followUpResult: records('tool/result').filter(r => r.fact.callId === 'follow-up').map(r => r.fact.errorCode ?? 'success'),
    noticeSawRedirect: notices.map(n => n.messages.some(m => m.content === redirect)),
    noticeTerminal: terminal.fact.type, newLeadTurns: records('turn/start').length - 1,
    noticeTools: notices.map(n => n.offered.filter(t =>
      ['send_message', 'subagent', 'team_task_create'].includes(t))),
    childTurns: work.turns, childCalls: work.calls, tokens: summary.knownTotalTokens,
    pending: current.pending.length, executions: (await runs()).trim().split('\n') }
  expect(work).toMatchObject({ turns: 1, calls: [{ name: 'run_workspace_check', state: 'completed' }] })
  expect(await runs()).toBe('started\nfinished\n')
  expect((await rpc('team-board/read')).tasks).toEqual([])
  expect(terminal.fact.type).toBe('input/cancelled')
  expect(current.pending).toEqual([])
  expect(records('turn/start')).toHaveLength(1)
  expect(records('input/cancelled')).toHaveLength(1)
  expect(summary).toMatchObject({ attempts: 5, knownTotalTokens: 150, complete: true })
  expect(peer.requests).toHaveLength(5)
  expect(notices).toEqual([])
  expect(entered()).toEqual(['subagent', 'wait_agent'])
  expect(peer.errors).toEqual([])
  const count = peer.requests.length
  await stop()
  const cold = await launch()
  expect(cold.birth).toBe(birth)
  expect(cold.pending).toEqual([])
  const row = timelineRows(cold.events).find(row => row.id === 'teammate-report:' + notice.revision)
  expect(row.detail ?? row.text).toContain(done)
  expect(row.detail ?? row.text).toContain('unit')
  expect((await checker()).lastReceipt).toEqual(receipt)
  expect(await issue()).toMatchObject({ inputId: 'lead', start, status: 'applied' })
  expect(peer.requests).toHaveLength(count)
  if (ptc) await rpc('ptc/mode', { enabled: false })
  await rpc('submit', { inputId: 'lookup', text: lookup, mode: 'workspace', approval: 'ask-changes' })
  const replay = await until(() => records('turn/end').find(e => e.fact.inputId === 'lookup'))
  expect(replay.fact.answer).toBe(done)
  expect(entered()).toEqual(['list_agents'])
  const read = JSON.parse(peer.requests.at(-1).last.content)
  expect(read.agents.find(a => a.id === active.id)).toMatchObject({ parentId: sessionId, lastReceipt: receipt })
  expect((await rpc('team-board/read')).tasks).toEqual([])
  expect(peer.requests).toHaveLength(count + 2)
  const afterRead = (await rpc('teammates/usage', { birth })).usage
  expect(afterRead).toMatchObject({ attempts: 7, knownTotalTokens: 210 })

  // An explicitly authorized later turn on this same agent must retain
  // its own notification even though the earlier wait was interrupted.
  await rpc('submit', { inputId: 'future', text: newTask, mode: 'workspace', approval: 'ask-changes' })
  const fresh = await until(() => events().find(e => e.item?.callId === 'fresh')?.item)
  await rpc('approval/decide', { token: fresh.token, decision: 'allow', repeat: 'once' })
  await until(() => records('turn/end').find(e => e.fact.inputId === 'future'))
  const assigned = await checker()
  expect(assigned).toMatchObject({ id: active.id, name: active.name, status: 'running', activeTurnId: expect.any(String) })
  expect(assigned.activeTurnId).not.toBe(active.activeTurnId)
  peer.finishNewTask()
  const later = await until(() => records('input/admitted').find(e => e.fact.origin?.purpose === 'teammate'))
  expect(later.fact.inputId).not.toBe(notice.fact.inputId)
  const end = await until(() => [...records('input/cancelled'), ...records('turn/end')]
    .find(e => e.fact.inputId === later.fact.inputId))
  expect(end.fact).toMatchObject({ type: 'turn/end', answer: 'New result received.' })
  expect((await checker()).lastReceipt).toMatchObject({
    turnId: assigned.activeTurnId, summary: later.fact.text, status: 'completed',
  })
  expect(records('input/cancelled')).toHaveLength(0)
  const newWakes = peer.requests.filter(r => r.last.content?.includes(newAnswer))
  expect(newWakes).toHaveLength(1)
  expect(entered()).toEqual(['list_agents', 'send_message'])
  expect(peer.requests).toHaveLength(count + 6)
  expect(await runs()).toBe('started\nfinished\n')
  const afterTask = (await rpc('teammates/usage', { birth })).usage
  expect(afterTask).toMatchObject({ attempts: 11, knownTotalTokens: 330, complete: true })
  expect(peer.errors).toEqual([])
  await stop()
  console.info('R11-Team ' + JSON.stringify({ ...evidence, afterReadTokens: afterRead.knownTotalTokens,
    newWakes: newWakes.length, newTurn: assigned.activeTurnId !== active.activeTurnId,
    afterTaskTokens: afterTask.knownTotalTokens }))
}, 70000)

it('keeps 19 completions and 10 progress reports in one lead stage across a detached cut and cold paging', async () => {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-team-cut-'))
  onTestFinished(() => scratch.remove())
  const workspace = path.join(scratch.path, 'project'), home = path.join(scratch.path, 'home')
  await mkdir(workspace)
  const sessionId = 'review', lead = 'primary'
  const progress = Array.from({ length: 10 }, (_, i) => ({
    inputId: 'teammate:teammate-report-' + i.toString(16).padStart(32, '0'),
    text: JSON.stringify({ kind: 'progress', name: 'reviewer', message: 'Update ' + i }),
  }))
  const completions = Array.from({ length: 19 }, (_, i) => ({
    inputId: 'teammate:~tm-c-' + i.toString(16).padStart(24, '0'),
    text: JSON.stringify({ status: 'completed', answer: 'Result ' + i }),
  }))
  const reports = [...progress, ...completions]
  const before = reports.slice(0, 3), after = reports.slice(3)
  const ids = reports.map(r => r.inputId), requests = []
  // Submit at actual model boundaries. The second tool forces a fresh cut;
  // only the next batch of reports is carried by the detached view.
  const read = {
    effect: 'read',
    definition: { name: 'sample', description: 'Read a sample', inputSchema: {
      type: 'object', properties: { part: { type: 'integer' } }, additionalProperties: false,
    } },
    async execute({ part }) { return { content: part === 2 ? 'x'.repeat(24000) : 'small' } },
  }
  let submit
  const model = {
    binding: { version: 1, model: 'fixture', profile: null, fingerprint: 'd'.repeat(64) },
    protocol: 'chat', activeContextReset: 'request-scope',
    generate() { throw Error('unexpected unprepared dispatch') },
    async prepare(req) {
      const bodyBytes = Buffer.byteLength(JSON.stringify(req.messages))
      return {
        // Match the adapter's paired capacity fields. An undefined basis
        // cannot round-trip through the presentation journal.
        measurement: {
          coverage: 'complete', bodyBytes, estimatedInputTokens: Math.ceil(bodyBytes / 4),
          inputCeilingTokens: 3500, ceilingBasis: 'input-limit',
        },
        async generate(emit) {
          const part = requests.push(req)
          if (part >= 4 || req.inputId !== lead) { emit('Finished'); return { type: 'end' } }
          const arrivals = part === 1 ? before : part === 3 ? after : []
          for (const { inputId, text } of arrivals) await submit(inputId, text, { kind: 'host', purpose: 'teammate' })
          return { type: 'tools', calls: [{ id: 'read-' + part, name: 'sample', argumentsJson: JSON.stringify({ part }) }] }
        },
      }
    },
  }
  await withResource(await localWorkspace(workspace, { home, ptc: false }), async ws => {
    const loc = ws.location(sessionId, { workspaceEdits: true })
    await withResource(await loc.writer(false), async log => {
      const notices = []
      const options = {
        teamNoticeId: 'desktop-team:' + sessionId, operatorTools: () => [read], maxRequestBytes: 14000,
        onPresentation: event => notices.push(event),
      }
      await withResource(await loc.execute(log, model, options), async actor => {
        submit = (id, text, origin) => actor.submit(id, text, model, true, undefined, undefined,
          'ask-changes', undefined, undefined, false, origin)
        await submit(lead, 'Review.', { kind: 'human' })
        expect(await actor.session.settled(lead)).toMatchObject({ status: 'completed' })
        expect(notices.filter(n => n.type === 'model/presentation-unconfirmed')).toEqual([])
        const readings = notices.filter(n => n.type === 'model/presentation').map(n => n.reading)
        expect(readings).toMatchObject(['tools', 'tools', 'tools', 'end'].map(outcome => ({
          inputId: lead, status: 'completed', basis: 'input-limit', inputMeter: { attempts: 1, outcome },
        })))
        const retired = await Promise.all(ids.map(id => actor.session.settled(id)))
        expect(retired.map(r => r.status)).toEqual(Array(29).fill('cancelled'))
        expect(requests.map(r => r.inputId)).toEqual(Array(4).fill(lead))
        const cut = requests[2].activeContext
        expect(requests[1].activeContext).toBeUndefined()
        expect(cut).toMatchObject({ mode: 'detached', step: requests[2].step })
        expect(requests[3].activeContext).toEqual(cut)
        for (const [request, batch] of [[requests[1], before], [requests[3], after]])
          expect(request.messages.slice(-batch.length).map(m => m.content)).toEqual(batch.map(r => r.text))
        const history = openTextEventHistory(log)
        expect(history.inputs.filter(i => i.start).map(i => i.inputId)).toEqual([lead])
        expect(history.steering.filter(s => s.status === 'applied').map(s => s.steerId)).toEqual(ids)
        const live = actor.retiredTeamReports(history)
        for (const report of reports) expect(live.get(report.inputId)).toEqual({ text: report.text, parent: lead })
      })
    })
  })

  // Reopen through the desktop host, not a fixture supplying report parents.
  const config = { workspace, home, openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }) }
  await withResource(await createDesktopHost(config, () => {}), async host => {
    const cold = initialView(await host.request('open', { sessionId }))
    expect(cold.records).toHaveLength(64)
    expect(cold.records[0].revision).toBeGreaterThan(1)
    expect(cold.pending).toEqual([])
    const full = earlierPage(cold, await host.request('older', { sessionId, before: cold.nextBefore }))
    expect(full.records[0].revision).toBe(1)
    const admissions = new Map(full.records.filter(r => r.fact.type === 'input/admitted')
      .map(r => [r.fact.inputId, r.revision]))
    const reportIds = ids.map(id => 'teammate-report:' + admissions.get(id))
    for (const view of [cold, full]) {
      const items = groupActivities(timelineRows(view.records, view.steering))
      const collapsed = workStages(items, new Map())
      expect(collapsed.filter(r => r.kind === 'work-stage')).toMatchObject([{ id: 'work:' + lead }])
      expect(collapsed.some(r => r.id.startsWith('teammate-report:'))).toBe(false)
      const expanded = workStages(items, new Map([['work:' + lead, true]]))
      const rows = expanded.filter(r => r.label === 'team')
      expect(rows).toHaveLength(29)
      expect(rows.map(r => r.inputId)).toEqual(ids)
      expect(rows.map(r => r.id)).toEqual(reportIds)
      expect(rows.every(r => r.turn?.id === lead)).toBe(true)
    }
    expect(full.records.filter(r => r.fact.type === 'turn/start')).toHaveLength(1)
    expect(requests).toHaveLength(4)
  })
}, 60000)

// Identical summaries must not couple two different child turns. Finish
// the unrelated child first so its ordinary notification races the stop.
it.each([false, true])('stopping a targeted Team wait retains the other notification (PTC %s)', async ptc => {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-team-targets-'))
  const workspace = path.join(scratch.path, 'project')
  await mkdir(workspace)
  const gates = { alpha: Promise.withResolvers(), beta: Promise.withResolvers() }
  const calls = [], errors = []
  const report = 'Both reviews had the same result.'
  const peer = await startLocalModels({
    usage: () => checkUsage,
    onError: error => errors.push(error.message),
    handleTool({ body, result }) {
      const prompt = body.messages.at(-1).content
      if (Object.hasOwn(gates, prompt)) return gates[prompt].promise
      if (prompt?.includes(report)) {
        calls.push('notice')
        return { text: 'Received.' }
      }
      const id = !result ? 'alpha' : result.id === 'alpha' ? 'beta' : 'wait'
      const name = id === 'wait' ? 'wait_agent' : 'subagent'
      const args = id === 'wait' ? { targets: ['alpha'], timeoutMs: 60000 } :
        { role: 'reviewer', name: id, prompt: id, description: 'Review ' + id }
      calls.push(id)
      return ptc ? { id, tool: 'run_code', args: { code: 'inspect(await tools.' + name + '(' + JSON.stringify(args) + '))' } }
        : { id, tool: name, args }
    },
  })
  const worker = startWorkspaceWorker(scratch.path, {
    IH_NEO_BASE_URL: peer.baseUrl, IH_NEO_PROTOCOL: 'chat', IH_NEO_MODEL: 'ledger', IH_NEO_API_KEY: 'synthetic',
    NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(observeTeam).toString('base64'),
  })
  onTestFinished(async () => {
    for (const gate of Object.values(gates)) gate.resolve({ text: report })
    if (worker.child.connected) worker.child.send({ kind: 'shutdown-all' })
    await worker.exited
    await peer.close()
    await scratch.remove()
  })
  const send = worker.client(randomUUID())
  await send('init', { workspace })
  const { sessionId } = await send('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => send(kind, { sessionId, ...params })
  await rpc('open')
  await rpc('teammates/mode', { enabled: true })
  if (ptc) await rpc('ptc/mode', { enabled: true })
  const until = async read => {
    let value
    await vi.waitFor(async () => {
      if (!errors.length) expect(value = await read(), calls.join(',')).toBeTruthy()
    }, { timeout: 15000, interval: 50 })
    expect(errors).toEqual([])
    return value
  }
  const events = () => worker.events.map(m => m.event)
  const facts = () => events().flatMap(e => e.record ? [e.record.fact] : [])
  const notices = () => facts().filter(f => f.type === 'input/admitted' && f.origin?.purpose === 'teammate')
  const agents = async () => (await rpc('teammates/quarantine/read')).agents.filter(a => !a.isRoot)
  await rpc('submit', { inputId: 'lead', text: 'Wait for alpha only.', mode: 'workspace', approval: 'ask-changes' })
  for (let i = 0; i < 2; i++) {
    const item = await until(() => events().filter(e => e.item?.token)[i]?.item)
    await rpc('approval/decide', { token: item.token, decision: 'allow', repeat: 'once' })
  }
  await until(() => events().some(e => e.type === 'test/entered' && e.name === 'wait_agent'))
  const running = await agents()
  expect(running.map(a => a.name).sort()).toEqual(['alpha', 'beta'])
  expect(running.every(a => a.status === 'running' && a.activeTurnId)).toBe(true)
  expect(await rpc('cancel', { inputId: 'lead' })).toMatchObject({ status: 'stopped' })
  const completed = async (name, index, type) => {
    gates[name].resolve({ text: report })
    const notice = await until(() => notices()[index])
    const event = await until(() => facts().find(f => f.inputId === notice.inputId &&
      ['turn/end', 'input/cancelled'].includes(f.type)))
    expect(event.type).toBe(type)
    const prior = running.find(a => a.name === name)
    expect((await agents()).find(a => a.id === prior.id).lastReceipt).toMatchObject({
      turnId: prior.activeTurnId, status: 'completed', summary: notice.text,
    })
    return notice
  }
  const beta = await completed('beta', 0, 'turn/end')
  const alpha = await completed('alpha', 1, 'input/cancelled')
  expect(alpha.text).toBe(beta.text)
  expect(alpha.inputId).not.toBe(beta.inputId)
  expect(calls).toEqual(['alpha', 'beta', 'wait', 'notice'])
  const restored = await rpc('open')
  expect(restored.pending).toEqual([])
  const stoppedReport = restored.events.find(r =>
    r.fact.type === 'input/cancelled' && r.fact.inputId === alpha.inputId)
  expect(stoppedReport).toMatchObject({ teammateReportOnly: true, teammateReportText: alpha.text })
  expect(peer.calls).toHaveLength(6)
}, 60000)
