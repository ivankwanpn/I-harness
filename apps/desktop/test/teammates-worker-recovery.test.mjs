import { randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { startWorkspaceWorker } from './fixtures/workspace-worker.mjs'

const source = 'export const graceDays = 5\n'
const edit = { path: 'invoice.mjs', oldText: 'graceDays = 5', newText: 'graceDays = 7' }
const call = (id, tool, args) => ({ id, tool, args })
const task = (id, taskId, action, expectedRevision) =>
  call(id, 'team_task_update', { taskId, expectedRevision, action })
const wait = name => call('wait-' + name, 'wait_agent', { targets: [name], timeoutMs: 15000 })
const spawn = (name, role, prompt) => call('start-' + name, 'subagent', { name, role, description: name, prompt })
const payload = result => JSON.parse(result.content)
const receipt = text => JSON.parse(text).agents[0].lastReceipt
const report = text => JSON.parse(receipt(text).summary).answer

// Only the model endpoint is scripted. In particular, the editor must learn
// the pinned version from the restored tool output, never from test state.
async function model(hold) {
  const steps = []
  const results = new Map()
  const errors = []
  const peer = await startLocalModels({
    onError: error => errors.push(error.message),
    handleTool({ body, result, offered }) {
      const prompt = body.messages.at(-1).content
      if (result) results.set(result.id, result.content)
      let next
      if (!result) {
        if (prompt === 'Start the invoice change')
          next = call('plan', 'team_task_create', { title: 'Inspect invoice' })
        else if (prompt === 'Continue the invoice change')
          next = call('roster', 'list_agents', {})
        else if (prompt === 'Inspect invoice.mjs for task-1')
          next = task('claim-source', 'task-1', 'claim', 1)
        else if (prompt.startsWith('Apply task-2 at version ')) {
          next = task('claim-dependent', 'task-2', 'claim', 1)
        } else if (prompt === 'Keep this queued') return { text: 'Received queued input' }
        else if (hold && prompt.includes('Inspected version ') && !offered.includes('subagent') &&
          body.messages.some(m => m.role === 'system' && m.content.includes('This turn cannot delegate')))
          return { text: 'Notification received' }
        else throw Error('Unexpected wake')
      } else switch (result.id) {
        case 'plan':
          next = call('dependent', 'team_task_create', {
            title: 'Change grace period', dependsOn: [payload(result).task.id], writeScopes: [edit.path],
          })
          break
        case 'dependent': next = spawn('reader', 'reviewer', 'Inspect invoice.mjs for task-1'); break
        case 'claim-source': next = call('source', 'read_file', { path: edit.path }); break
        case 'source': next = task('finish-source', 'task-1', 'complete', 2); break
        case 'finish-source': {
          const prior = body.messages.find(m => m.tool_call_id === 'source')
          return { text: 'Inspected version ' + JSON.parse(prior.content).version }
        }
        case 'start-reader': next = wait('reader'); break
        case 'wait-reader':
          if (hold) return hold.promise
          next = spawn('editor', 'implementer', 'Apply task-2 at version ' + report(result.content).split(' ').at(-1))
          break
        case 'roster': next = call('restored-tasks', 'team_task_list', {}); break
        case 'restored-tasks': next = call('lookup', 'tool_search', { names: ['read_saved_output'] }); break
        case 'lookup':
          next = call('locate', 'read_saved_output', { kind: 'list', inputId: 'before', tool: 'wait_agent' })
          break
        case 'locate':
          next = call('recover', 'read_saved_output', { kind: 'read', ref: payload(result).rows[0].ref, limit: 16000 })
          break
        case 'recover': {
          const version = report(payload(result).text).split(' ').at(-1)
          next = spawn('editor', 'implementer', 'Apply task-2 at version ' + version)
          break
        }
        case 'start-editor': next = wait('editor'); break
        case 'claim-dependent': {
          const prior = body.messages.findLast(m => m.role === 'user')
          const version = prior.content.split(' ').at(-1)
          next = call('apply', 'edit_workspace_file', { ...edit, version })
          break
        }
        case 'apply': {
          const stale = result.content.includes('FILE_CHANGED')
          next = task(stale ? 'release-dependent' : 'finish-dependent', 'task-2', stale ? 'release' : 'complete', 2)
          break
        }
        case 'finish-dependent': return { text: 'Applied' }
        case 'release-dependent': return { text: 'Version changed' }
        case 'wait-editor': return { text: report(result.content) }
        default: throw Error('Unexpected result ' + result.id)
      }
      steps.push(next.id)
      if (!offered.includes(next.tool)) throw Error('Unavailable ' + next.tool)
      return next
    },
  })
  return { peer, steps, results, errors }
}

it.skipIf(!process.env.IH_AUDIT_GATEWAY).each([
  { scenario: 'unchanged source and queued user input', human: true },
  { scenario: 'external source change', changed: true },
  { scenario: 'no committed response to the report', unread: true },
])('keeps prerequisite evidence across a killed Desktop worker ($scenario)', async ({ changed, human, unread }) => {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-team-workflow-'))
  const workspace = path.join(scratch.path, 'invoices')
  const file = path.join(workspace, edit.path)
  const external = source + '// edited outside Neo\n'
  const hold = unread && Promise.withResolvers()
  const { peer, steps, results, errors } = await model(hold)
  const workers = []
  onTestFinished(async () => {
    for (const { child, exited } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await exited
    }
    hold?.resolve({ text: 'Closed' })
    await peer.close()
    await scratch.remove()
  })
  await mkdir(workspace)
  await writeFile(file, source)
  let active, send, sessionId
  const rpc = (kind, params = {}) => send(kind, { sessionId, ...params })
  const board = () => rpc('team-board/read')
  const roster = async () => (await rpc('teammates/quarantine/read')).agents.filter(a => !a.isRoot)
  const launch = async () => {
    active = startWorkspaceWorker(scratch.path, {
      IH_NEO_BASE_URL: peer.baseUrl, IH_NEO_PROTOCOL: 'chat', IH_NEO_MODEL: 'ledger', IH_NEO_API_KEY: 'synthetic',
    })
    workers.push(active)
    send = active.client(randomUUID())
    await send('init', { workspace })
    sessionId ??= (await send('create', { mode: 'workspace' })).sessionId
    return rpc('open')
  }
  const stop = async () => {
    active.child.send({ kind: 'shutdown-all' })
    expect(await active.exited).toEqual([0, null])
  }
  const until = async (read, label) => {
    let value
    let failure
    await vi.waitFor(async () => {
      failure = active.events.find(m => ['fault', 'teammates/lifecycle-error'].includes(m.event.type) ||
        m.event.record?.fact.type === 'turn/failed')
      if (failure || errors.length) return
      value = await read()
      expect(value, label + ' after ' + steps.join(',')).toBeTruthy()
    }, { timeout: 15000, interval: 60 })
    expect({ failure, errors }, label + ' after ' + steps.join(',')).toEqual({ failure: undefined, errors: [] })
    return value
  }
  const pending = (id) => until(() => active.events.find(m => m.event.item?.callId === id)?.event.item, id)
  const decide = (item) => rpc('approval/decide', { token: item.token, decision: 'allow', repeat: 'once' })
  const submit = (inputId, text) => rpc('submit', { inputId, text, approval: 'ask-changes', mode: 'workspace' })
  const output = async ref => {
    const page = await rpc('outputs/page', { birth, readerId: 'handoff', query: { kind: 'read', ref, limit: 16000 } })
    await rpc('outputs/close', { readerId: 'handoff' })
    expect(page.nextOffset).toBeNull()
    return page.text
  }

  const { birth } = await launch()
  await rpc('teammates/mode', { enabled: true })
  await submit('before', 'Start the invoice change')
  const first = await pending('start-reader')
  expect((await board()).tasks[1]).toMatchObject({ status: 'pending', blockedBy: ['task-1'], ready: false })
  await decide(first)
  const stale = !unread && await pending('start-editor')
  if (unread) await until(() => results.has('wait-reader'), 'result without a committed response')
  const queuedMessage = human && await submit('next', 'Keep this queued')
  await until(async () => (await rpc('open')).pending.some(i => i.origin?.purpose === 'teammate'), 'enqueued')
  const prior = await board()
  expect(prior.tasks).toMatchObject([
    { id: 'task-1', status: 'completed', ownerName: 'reader' },
    { id: 'task-2', status: 'pending', blockedBy: ['task-1'], ready: true },
  ])
  const [reader] = await roster()
  const version = JSON.parse(results.get('source')).version
  expect(version).toMatch(/^[a-f0-9]{64}$/)
  const ref = active.events.find(m => m.event.record?.fact.callId === 'wait-reader').event.record.outputRef
  expect(ref).toMatch(/^ro1\./)
  const original = await output(ref)
  expect(receipt(original)).toEqual(reader.lastReceipt)
  expect(report(original)).toBe('Inspected version ' + version)
  const atCrash = peer.calls.length

  // Only terminate the worker we forked, before authorizing the dependent agent.
  expect(active.child.kill('SIGKILL')).toBe(true)
  expect((await active.exited)[1]).toBe('SIGKILL')
  hold?.resolve({ text: 'Closed' })
  if (changed) await writeFile(file, external)
  const reopened = await launch()
  expect(reopened.birth).toBe(birth)
  expect(reopened.unconfirmed).toMatchObject({ inputId: 'before' })
  expect(await board()).toEqual(prior)
  expect(await roster()).toMatchObject([{ id: reader.id, lastReceipt: reader.lastReceipt }])
  expect(await output(ref)).toBe(original)
  if (stale) await expect(decide(stale)).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
  expect(peer.calls).toHaveLength(atCrash)
  const queued = reopened.pending.filter(i => i.status === 'queued' && i.origin?.purpose === 'teammate')
  expect(queued).toHaveLength(1)
  const { inputId, start } = reopened.unconfirmed
  await rpc('acknowledge', { inputId, start })
  const acknowledged = await rpc('open')
  expect(acknowledged.unconfirmed).toBeNull()
  expect(peer.calls).toHaveLength(atCrash)
  const remaining = unread ? queued[0] : queuedMessage
  expect(acknowledged.dormantQueue).toBe(!!remaining)
  expect(acknowledged.pending).toMatchObject(remaining ? [remaining] : [])
  if (remaining) {
    const { inputId, admitted } = remaining
    await rpc('resumeQueue', { inputId, admitted })
    const receipt = await until(() => active.events.map(m => m.event.record?.fact)
      .find(f => f?.inputId === inputId && f.type === 'turn/end'), 'explicit resume')
    expect(receipt.answer).toBe(unread ? 'Notification received' : 'Received queued input')
    expect(peer.calls).toHaveLength(atCrash + 1)
    expect(await board()).toEqual(prior)
    expect((await rpc('open')).pending).toEqual([])
  }
  if (unread) {
    await stop()
    return
  }
  await submit('after', 'Continue the invoice change')
  const fresh = await pending('start-editor')
  expect(fresh.token).not.toBe(stale.token)
  await expect(decide(stale)).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
  expect((await rpc('open')).approval).toMatchObject({ token: fresh.token, callId: 'start-editor' })
  expect(JSON.parse(fresh.argumentsJson).prompt).toContain(version)
  expect(JSON.parse(results.get('locate')).rows[0].ref).toBe(ref)
  expect(JSON.parse(results.get('recover')).text).toBe(original)
  expect(JSON.parse(results.get('restored-tasks')).tasks).toEqual(prior.tasks)
  expect(JSON.parse(results.get('roster')).agents.find(a => a.id === reader.id).lastReceipt).toEqual(reader.lastReceipt)
  await decide(fresh)
  const final = await until(() => active.events.map(m => m.event.record?.fact)
    .find(f => f?.inputId === 'after' && f.type === 'turn/end'), 'dependent result')
  expect(final.answer).toBe(changed ? 'Version changed' : 'Applied')
  if (changed) expect(results.get('apply')).toContain('FILE_CHANGED')
  const expected = changed ? external : source.replace(edit.oldText, edit.newText)
  expect(await readFile(file, 'utf8')).toBe(expected)
  const completed = await board()
  expect(completed.tasks[0]).toEqual(prior.tasks[0])
  expect(completed.tasks[1]).toMatchObject({
    status: changed ? 'pending' : 'completed', blockedBy: ['task-1'],
  })
  for (const once of ['start-reader', 'claim-source', 'source', 'finish-source', 'claim-dependent', 'apply'])
    expect(steps.filter(id => id === once)).toHaveLength(1)
  expect(steps.filter(id => id === 'start-editor')).toHaveLength(2)
  await stop()

  const count = peer.calls.length
  const last = await launch()
  expect(last.unconfirmed).toBeNull()
  expect(await board()).toEqual(completed)
  expect(await output(ref)).toBe(original)
  expect(await readFile(file, 'utf8')).toBe(expected)
  expect(peer.calls).toHaveLength(count)
  expect(errors).toEqual([])
  expect(workers.flatMap(w => w.events).filter(m => m.event.type === 'teammates/lifecycle-error')).toEqual([])
  await stop()
}, 75000)
