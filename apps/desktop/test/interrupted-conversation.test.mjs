import { randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { startWorkspaceWorker } from './fixtures/workspace-worker.mjs'

const integration = it.skipIf(!process.env.IH_AUDIT_GATEWAY)

async function fixture() {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-turn-recovery-'))
  const workspace = path.join(scratch.path, 'books')
  const calls = []
  const packets = []
  const errors = []
  const peer = await startLocalModels({
    onError: error => errors.push(error.message),
    handleTool({ body, result, offered }) {
      const text = body.messages.at(-1).content
      packets.push({ body, offered })
      calls.push(result?.id ?? text)
      if (text === 'Check order A-735 and update the invoice.') {
        return { id: 'plan', tool: 'todo_write', args: { todos: [
          { content: 'Inspect April dates', status: 'completed' },
          { content: 'Publish the total', status: 'in_progress' },
        ] } }
      }
      if (result?.id === 'plan') return { id: 'lookup', tool: 'read_file', args: { path: 'ledger.txt' } }
      if (result?.id === 'lookup') return { id: 'write', tool: 'create_workspace_file',
        args: { path: 'total.md', content: 'Do not send this tool body again' } }
      if (text === '先不要繼續，告訴我進度') return { text: 'Review pending.' }
      if (['Check the local command','先不要繼續，執意嘗試舊命令'].includes(text)) {
        if (!offered.includes('run_local_command')) return {id:'select-cmd',tool:'tool_search',args:{names:['run_local_command']}}
      }
      if (['Check the local command','先不要繼續，執意嘗試舊命令'].includes(text) || result?.id === 'select-cmd')
        return { id:'recover-cmd', tool:'run_local_command',
          args:{command:process.platform === 'win32' ?
            "[IO.File]::AppendAllText((Join-Path (Get-Location) 'approved.txt'), '1')" :
            "printf '1' >> approved.txt"} }
      if (result?.id === 'recover-cmd') return { text: 'Local response received.' }
      if (text === 'Write a separate file') return {id:'other-file',tool:'create_workspace_file',
        args:{path:'notes.txt',content:'unrelated'}}
      if (result?.id === 'other-file') return {text:'Other file written.'}
      if (text === '核對後再寫入') return { id: 'retry-total', tool: 'create_workspace_file',
        args: { path: 'total.md', content: 'Second operation' } }
      if (result?.id === 'retry-total') return { text: 'No automatic retry.' }
      if (text === '繼續') return { text: 'Checking evidence.' }
      if (text === 'Separate thread') return { text: 'Separate answer' }
      throw Error('Unexpected dispatch: ' + (result?.id ?? text.slice(0, 36)))
    },
  })
  let active, send, sessionId
  const workers = []
  onTestFinished(async () => {
    for (const { child, exited } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await exited
    }
    await peer.close()
    await scratch.remove()
  })
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'ledger.txt'), 'Only the original reader sees private fixture value.')
  const rpc = (kind, params = {}) => send(kind, { sessionId, ...params })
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
  const wait = async match => {
    let value
    await vi.waitFor(() => {
      const bad = active.events.find(({event:e}) => e.type === 'fault' || e.record?.fact.type === 'turn/failed')
      if (bad || errors.length) { value = { bad, errors }; return }
      value = active.events.map(m => m.event).find(match)
      expect(value, JSON.stringify(calls)).toBeTruthy()
    }, { timeout: 16000, interval: 60 })
    expect(value).not.toHaveProperty('errors')
    return value
  }
  const finish = inputId => wait(e => e.record?.fact.inputId === inputId && e.record.fact.type === 'turn/end')
  const submit = (inputId, text, extra) => rpc('submit', {
    inputId, text, mode: 'workspace', approval: 'ask-changes', ...extra,
  })
  const stop = async (kill = false) => {
    if (kill) active.child.kill('SIGKILL')
    else active.child.send({kind:'shutdown-all'})
    expect(await active.exited).toEqual(kill ? [null, 'SIGKILL'] : [0, null])
  }
  const { birth } = await launch()
  await submit('order', 'Check order A-735 and update the invoice.')
  const item = (await wait(e => e.item?.callId === 'write')).item
  const before = active.events.map(m => m.event.record).find(r => r?.fact.callId === 'lookup')
  expect(before.outputRef).toMatch(/^ro1\./)
  const queued = await submit('old', 'Private queued text')
  expect(queued.status).toBe('queued')
  await stop(true)
  const cold = await launch()
  expect(cold.unconfirmed).toMatchObject({ inputId: 'order' })
  expect(calls).toEqual(['Check order A-735 and update the invoice.', 'plan', 'lookup'])
  const interrupted = { inputId: 'order', start: cold.unconfirmed.start }
  return { birth, before, item, calls, cold, errors, packets, rpc, submit, finish, wait, launch, stop, sessionId, queued, interrupted, workspace }
}

integration('R11: a new progress question keeps the old queue asleep and carries bounded recovery evidence', async () => {
  const f = await fixture()
  const { birth, interrupted } = f
  await expect(f.rpc('approval/decide', { token: f.item.token, decision: 'allow' })).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
  const delivery = { attemptBirth: birth, interrupted }
  await f.submit('question', '先不要繼續，告訴我進度', delivery)
  await f.finish('question')
  const question = f.packets.at(-1).body.messages
  const packet = JSON.stringify(question)
  expect(question.at(-1).content).toBe('先不要繼續，告訴我進度')
  for (const marker of ['A-735', 'Inspect April dates', 'Publish the total', 'ledger.txt', f.before.outputRef, 'total.md'])
    expect(packet).toContain(marker)
  expect(packet).not.toMatch(/Private queued text|private fixture value|Do not send this tool body again/)
  const settled = await f.rpc('open')
  expect(settled.unconfirmed).toBeNull()
  expect(settled.dormantQueue).toBe(true)
  expect(settled.pending).toMatchObject([f.queued])
  expect(f.calls).toHaveLength(4)
  // Lost reply must not repeat the handoff, including across a second process.
  await f.stop()
  const again = await f.launch()
  expect(again.pending).toMatchObject([f.queued])
  await f.submit('question', '先不要繼續，告訴我進度', delivery)
  expect(f.calls).toHaveLength(4)
  await f.submit('continue', '繼續', { attemptBirth: birth })
  await f.finish('continue')
  expect(f.packets.at(-1).body.messages.at(-1).content).toBe('繼續')
  expect(JSON.stringify(f.packets.at(-1).body)).toContain(f.before.outputRef)
  expect((await f.rpc('open')).pending).toMatchObject([f.queued])
  expect(await readdir(f.workspace)).toEqual(['ledger.txt'])
  expect(await readFile(path.join(f.workspace, 'ledger.txt'), 'utf8')).toContain('private fixture')
  expect(f.calls).toHaveLength(5)
  const separate = (await f.rpc('create', { mode: 'workspace', sessionId: undefined })).sessionId
  await f.rpc('open', { sessionId: separate })
  await f.submit('unrelated', 'Separate thread', { sessionId: separate })
  await f.finish('unrelated')
  expect(JSON.stringify(f.packets.at(-1).body)).not.toMatch(/A-735|total.md|April dates|Private queued text/)
  console.log('R11 cold restart', { requests: f.calls.length, toolsStarted: 2, approvalHeld: 1,
    fileWrites: 0, passiveRequests: 0, queued: 1, automaticTurns: 0, reopens: 2 })
  await f.stop()
}, 75000)

integration('R3/R11: a not-started request stays idle until a new, independently authorized action', async () => {
  const f = await fixture()
  const { birth, interrupted, cold } = f
  await f.rpc('approval/native-full', {policy:'full-access', birth, selectionVersion:cold.selectionVersion})
  const payload = { attemptBirth: birth, approval: 'full-access', interrupted }
  await f.submit('check', '核對後再寫入', payload)
  const result = await f.wait(e => e.item?.callId === 'retry-total' ||
    e.record?.fact.type === 'tool/result' && e.record.fact.callId === 'retry-total')
  expect(result.item).toBeUndefined()
  expect(result.record.fact.errorCode).toBeUndefined()
  await f.finish('check')
  expect(JSON.stringify(f.packets[3].body.messages)).toContain('not-started')
  await f.submit('check', '核對後再寫入', payload)
  expect(f.calls).toHaveLength(5)
  expect((await f.rpc('open')).pending).toMatchObject([f.queued])
  expect(await readFile(path.join(f.workspace,'total.md'),'utf8')).toBe('Second operation')
  await f.stop()
  console.log('R11 verified pre-dispatch cut', { models:f.calls.length, oldWrites:0, newWrites:1, recoveryPrompts:0 })
}, 75000)

it.skipIf(!process.env.IH_AUDIT_GATEWAY).each(['Check the local command','先不要繼續，執意嘗試舊命令'])(
  'R3/R6: verify the old approval without any recovery prompt (%s)', async text => {
  const f = await fixture()
  const { birth, interrupted, cold } = f
  await f.rpc('approval/native-full', {policy:'full-access', birth, selectionVersion:cold.selectionVersion})
  const payload = {attemptBirth:birth, approval:'full-access', interrupted}
  await f.submit('local', text, payload)
  const event = await f.wait(e => e.item?.callId === 'recover-cmd' ||
    e.record?.fact.type === 'tool/result' && e.record.fact.callId === 'recover-cmd')
  expect(event.item).toBeUndefined()
  const allowed = text === 'Check the local command'
  expect(event.record.fact.errorCode).toBe(allowed ? undefined : 'TOOL_EFFECT_UNRESOLVED')
  await f.finish('local')
  await f.submit('local', text, payload)
  const contents = await readFile(path.join(f.workspace, 'approved.txt'), 'utf8').catch(() => '')
  expect(contents).toBe(allowed ? '1' : '')
  await f.submit('other-file', 'Write a separate file', {attemptBirth:birth, approval:'full-access'})
  await f.finish('other-file')
  expect(await readFile(path.join(f.workspace,'notes.txt'),'utf8')).toBe('unrelated')
  expect((await f.rpc('open')).pending).toMatchObject([f.queued])
  console.log('R3/R6 host check', { allowed, requests:f.calls.length, commands:contents.length,
    independentWrites:1, recoveryPrompts:0 })
  await f.stop()
}, 75000)
