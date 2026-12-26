import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'
import { startWorkspaceWorker } from './fixtures/workspace-worker.mjs'

const task = '跨輪讀取 timeline.mjs 和 timeline.test.mjs，確認版本未變。第一輪保存基線，下一輪核對後結案並回讀狀態。'
const finalAnswer = '兩個檔案的版本與內容都未變，目標已完成。'
const run = (id, code) => ({ id, tool: 'run_code', args: { code } })
const until = check => vi.waitFor(check, { timeout: 20000 })
const terminal = record => record?.fact.inputId?.startsWith('goal-v3-round:') &&
  ['turn/end', 'turn/failed', 'turn/interrupted', 'turn/stopped'].includes(record.fact.type)

it.each(['B', 'F', 'G', 'G-worker-exit'])('R13-%s keeps the verified goal and the actual Desktop reply outcome across reopen', async scenario => {
  const crash = scenario === 'G-worker-exit'
  const temp = await mkdtempDisposable(join(tmpdir(), 'neo-delivery-desktop-'))
  const workspace = join(temp.path, 'project'), home = join(temp.path, 'state'), settings = join(temp.path, 'config')
  await mkdir(workspace)
  await mkdir(settings)
  // Same synthetic files and byte counts as goal-v3-teammate-recovery.
  const names = ['timeline.mjs', 'timeline.test.mjs']
  const files = ['0'.repeat(1320), '1'.repeat(1403)]
  for (const [i, name] of names.entries()) await writeFile(join(workspace, name), files[i])
  const pages = 'await Promise.all(' + JSON.stringify(names) + '.map(path => tools.read_file({path, inline:true})))'
  const requests = [], records = [], errors = []
  const gate = Promise.withResolvers()
  const failure = new Error('Synthetic final response failure')
  let host, baseline, worker
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 24, completion_tokens: 6 }),
    onError(error) { if (error !== failure) errors.push(error.message) },
    async handleTool({ body, result, offered }) {
      const user = body.messages.findLast(m => m.role === 'user').content
      requests.push({ result, offered, user })
      if (!result && user === task && !baseline)
        return run('baseline', 'const created = await tools.create_goal(' + JSON.stringify({ objective: task }) +
          '); return {goal:created.goal, pages:' + pages + '}')
      if (result?.id === 'baseline') {
        baseline = JSON.parse(result.content).value
        return { text: '已保存基線。' }
      }
      if (!result && user.includes('Goal round 1') && requests.length === 3)
        return run('compare', 'return ' + pages)
      if (result?.id === 'compare') {
        const current = JSON.parse(result.content).value
        if (current.some((page, i) => page.version !== baseline.pages[i].version || page.content !== baseline.pages[i].content))
          throw Error('The recorded versions changed')
        const args = { action: 'complete', goal_id: baseline.goal.id, revision: baseline.goal.revision }
        return run('finish', 'await tools.update_goal(' + JSON.stringify(args) + '); return await tools.get_goal({})')
      }
      if (result?.id !== 'finish') throw Error('Unexpected model request')
      if (scenario === 'F' || crash) return gate.promise
      if (scenario === 'G') throw failure
      return { text: finalAnswer }
    },
  })
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_HOME', home)
  const env = { IH_NEO_BASE_URL: peer.baseUrl, IH_NEO_MODEL: 'fixture',
    IH_NEO_PROTOCOL: 'chat', IH_NEO_API_KEY: 'synthetic' }
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
  const observe = notice => {
    if (notice?.type === 'committed') records.push(notice.record)
  }
  async function open() {
    if (!crash) return createDesktopHost({ workspace, home }, observe)
    const owned = startWorkspaceWorker(temp.path, env)
    worker = owned
    owned.child.on('message', ({ event }) => observe(event))
    const request = owned.client(randomUUID())
    await request('init', { workspace })
    return { request, async close() {
      owned.child.send({ kind: 'shutdown-all' })
      expect(await owned.exited).toEqual([0, null])
      worker = undefined
    } }
  }
  onTestFinished(async () => {
    gate.resolve({ text: 'Late response' })
    if (worker) {
      if (worker.child.connected) worker.child.send({ kind: 'shutdown-all' })
      await worker.exited
    } else await host?.close()
    await peer.close()
    vi.unstubAllEnvs()
    await temp.remove()
  })
  host = await open()
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const rpc = (kind, args = {}) => host.request(kind, { sessionId, ...args })
  const { birth } = await rpc('open')
  await rpc('ptc/mode', { enabled: true })
  await rpc('submit', { inputId: 'human', text: task, mode: 'workspace', approval: 'ask-changes' })
  await until(() => expect(requests.length >= 5 || records.some(terminal), errors.join(' ')).toBe(true))
  expect(requests.map(r => r.result?.id)).toEqual([undefined, 'baseline', undefined, 'compare', 'finish'])
  expect(requests[2].offered).toEqual(['run_code'])
  expect(baseline.pages.map(p => [p.path, p.totalBytes])).toEqual([['timeline.mjs', 1320], ['timeline.test.mjs', 1403]])
  const round = records.find(r => r.fact.type === 'turn/start' && r.fact.inputId.startsWith('goal-v3-round:')).fact.inputId
  const delivered = JSON.parse(requests[4].result.content)
  const goal = { id: baseline.goal.id, phase: 'complete', revision: 2, roundsStarted: 1 }
  expect(delivered.calls).toMatchObject([
    { tool: 'update_goal', status: 'success', goal }, { tool: 'get_goal', status: 'success' },
  ])
  expect(delivered.value).toMatchObject({ activation: 'disarmed', goal })
  if (scenario === 'F') {
    // The final request has reached the peer. Explicit stop must win before it replies.
    expect(await rpc('cancel', { inputId: round })).toMatchObject({ status: 'stopped' })
    gate.resolve({ text: 'Late response' })
  }
  if (!crash) await until(() => expect(records.filter(terminal)).toHaveLength(1))
  const live = records.find(terminal)
  let state
  await until(async () => {
    state = await rpc('goal-v3/read')
    expect(state).toMatchObject({ activation: 'disarmed', goal: { id: goal.id, status: 'complete',
      revision: 2, maxGoalRounds: null, roundsStarted: 1, roundsClosed: crash ? 0 : 1, openRound: crash ? 1 : null } })
  })
  const proof = state.goal.completion.evidence.map(value => JSON.parse(value))
  expect(proof.map(p => p.sha256)).toEqual(files.map(text => createHash('sha256').update(text).digest('hex')))
  expect(proof.map(p => p.version)).toEqual(baseline.pages.map(p => p.version))
  if (crash) {
    // The peer has received the closing tool receipt and has sent no answer.
    // Terminate only this fixture's fork. Do not run shutdown or forge an end fact.
    expect(live).toBeUndefined()
    expect(worker.child.kill('SIGKILL')).toBe(true)
    expect(await worker.exited).toEqual([null, 'SIGKILL'])
    host = worker = undefined
    gate.resolve({ text: 'Late response' })
  } else await host.close()
  host = await open()
  const reopened = await rpc('open')
  expect(reopened.birth).toBe(birth)
  expect(reopened.events.filter(terminal)).toHaveLength(crash ? 0 : 1)
  if (crash) {
    expect(reopened.unconfirmed).toMatchObject({ inputId: round, status: 'started', goalReplyMissing: 'complete' })
    const passive = await rpc('open')
    expect(passive.headRevision).toBe(reopened.headRevision)
    expect(passive.unconfirmed).toEqual(reopened.unconfirmed)
  }
  expect((await rpc('goal-v3/read')).goal).toEqual(state.goal)
  await host.close()
  host = undefined
  const history = await withResource(await localWorkspace(workspace, { home }), async ws =>
    withResource(await ws.location(sessionId).read(), log => openTextEventHistory(log)))
  expect(history.inputs.map(i => i.inputId)).toEqual(['human', round])
  expect(history.inputs[1].origin).toEqual({ kind: 'goal', goalId: goal.id, revision: 1, round: 1 })
  expect(history.inputs[1].answer).toBe(scenario === 'B' ? finalAnswer : undefined)
  const results = history.page().events.filter(({ fact }) => fact.type === 'tool/result' && fact.callId === 'finish')
  expect(results).toHaveLength(1)
  const batch = JSON.parse(results[0].fact.content)
  expect(batch).toMatchObject({ status: 'completed', partial: false, calls: [
    { tool: 'update_goal', outcome: { kind: 'success', value: delivered.value } },
    { tool: 'get_goal', outcome: { kind: 'success', value: delivered.value } },
  ] })
  const owner = ref => history.entryAt(Number(ref.anchor.split('.')[0])).record.fact.inputId
  for (const item of proof) expect([owner(item.baseline), owner(item.read)]).toEqual(['human', round])
  expect(requests).toHaveLength(5)
  expect(errors).toEqual([])
  if (crash) {
    expect(history.inputs[1].status).toBe('started')
    expect(history.headRevision).toBe(reopened.headRevision)
    return
  }
  const expected = { B: 'turn/end', F: 'turn/stopped', G: 'turn/failed' }[scenario]
  const replay = reopened.events.find(terminal)
  for (const record of [live, replay]) {
    expect(record.fact).toMatchObject({ type: expected, inputId: round })
    if (scenario === 'F') expect(record.fact.stopSource).toBe('operator')
  }
  expect([live.goalReplyMissing, replay.goalReplyMissing])
    .toEqual(scenario === 'G' ? ['complete', 'complete'] : [undefined, undefined])
}, 60000)
