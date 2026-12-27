import { mkdir, mkdtempDisposable, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as storage from '@ih-neo/session-commit-log'
import { startLocalModels } from '@ih-neo/test-support'
import { workspaceFileReader } from '@ih-neo/workspace-tools'
import { createDesktopHost } from '../src/host.mjs'

const sessionId = 'main'
const selection = { profile: null, model: 'fixture' }
const start = { selection, mode: 'workspace', approval: 'ask-changes' }
const objective = 'Review invoice.txt and prepare a list of findings.'
const direction = 'Change direction. Report just the invoice number and wait for me.'
const answer = 'Invoice 7235.'
const followUp = 'Reply with the word ready.'
const goalArgs = ref => ({ goal_id: ref.id, revision: ref.revision })

// Each path begins with a real read. For steering cases, hold the next
// sample open until the operator intervenes in this automatic round.
async function activeRound({
  program = false, approval = start.approval, scripted = false, park = true,
  initialObjective = objective, readGoalFirst = false,
} = {}) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-goal-active-'))
  const workspace = join(root.path, 'project')
  await mkdir(workspace)
  await writeFile(join(workspace, 'invoice.txt'), 'Invoice 7235\n')
  const held = Promise.withResolvers()
  const packets = [], events = [], failures = [], exchanges = []
  function call(tool, id, args, readBack = false) {
    if (!program) return { tool, id, args }
    const run = 'await tools.' + tool + '(' + JSON.stringify(args) + ')'
    const code = readBack ? 'const changed = ' + run + '; return { changed, read: await tools.get_goal({}) }'
      : 'return ' + run
    return { tool: 'run_code', id, args: { code } }
  }
  function value(result, names) {
    const data = JSON.parse(result.content)
    if (!program) return data
    expect(data).toMatchObject({
      status: 'completed', partial: false, calls: names.map(tool => ({ tool, status: 'success' })),
    })
    return data.value
  }
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 20, completion_tokens: 7, total_tokens: 27 }),
    onError: error => failures.push(error.message),
    async handleTool({ body, result, offered }) {
      const last = body.messages.at(-1).content
      packets.push(body.messages)
      if (packets.length === 1)
        return readGoalFirst ? call('get_goal', 'source', {}) : call('read_file', 'source', { path: 'invoice.txt', inline: true })
      if (park && result?.id === 'source') {
        await held.promise
        return call('create_workspace_file', 'obsolete', { path: 'obsolete.txt', content: 'old plan' })
      }
      if (scripted) {
        const reply = Promise.withResolvers()
        exchanges.push({ messages: body.messages, result, offered, reply: reply.resolve })
        return reply.promise
      }
      if (last === direction) return { text: answer }
      if (last === followUp) return { text: 'Ready.' }
      return { text: 'Unexpected additional request.' }
    },
  })
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', selection.model)
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  vi.stubEnv('IH_CONFIG_DIR', join(root.path, 'settings'))
  let host
  onTestFinished(async () => {
    const closing = host?.close()
    held.resolve()
    for (const item of exchanges) item.reply({ text: 'Fixture closed.' })
    await closing
    await peer.close()
    vi.unstubAllEnvs()
    await root.remove()
  })
  const rpc = (kind, params = {}) => host.request(kind, { sessionId, ...params })
  async function open() {
    await host?.close()
    host = await createDesktopHost({ workspace, home: join(root.path, 'home'), storage }, e => events.push(e))
    return rpc('open')
  }
  const records = () => events.filter(e => e.type === 'committed').map(e => e.record)
  const until = condition => vi.waitFor(() => {
    expect(failures).toEqual([])
    expect(condition()).toBeTruthy()
  }, { timeout: 12000, interval: 25 })
  const approvals = () => events.filter(e => e.type === 'approval/pending' && e.item).map(e => e.item)
  async function approve(id) {
    await until(() => approvals().some(item => item.callId === id))
    const item = approvals().find(item => item.callId === id)
    await rpc('approval/decide', { token: item.token, decision: 'allow' })
  }
  let cursor = 0
  async function next(id, errorCode) {
    await until(() => exchanges.length > cursor)
    const item = exchanges[cursor++]
    expect(item.result?.id).toBe(id)
    if (id) {
      const row = records().find(r => r.fact.type === 'tool/result' && r.fact.callId === id)
      expect(row.fact.errorCode, item.result.content.slice(0, 240)).toBe(errorCode)
    }
    return item
  }
  await open()
  const birth = program ? (await rpc('ptc/mode', { enabled: true })).birth : null
  const created = await rpc('goal-v3/control', {
    birth, expectedSeq: 0, start: { ...start, approval },
    command: { type: 'create', commandId: 'review', expected: null, objective: initialObjective, maxGoalRounds: 3 },
  })
  if (approval === 'ask-all') await approve('source')
  await until(() => packets.length >= 2)
  expect(packets[0].at(-1).content).toContain('Goal round 1 of 3')
  expect(packets[0].at(-1).content).toContain(created.ref.id)
  const receipt = packets[1].at(-1)
  expect(receipt).toMatchObject({ role: 'tool', tool_call_id: 'source' })
  if (readGoalFirst) expect(value(receipt, ['get_goal']).goal).toMatchObject({ id: created.ref.id, objective: initialObjective })
  else expect(value(receipt, ['read_file'])).toMatchObject({ path: 'invoice.txt', content: 'Invoice 7235\n' })
  const round = records().find(row => row.fact.type === 'turn/start')
  const inputId = round.fact.inputId
  expect(inputId).toMatch(/^goal-v3-round:/)
  const steer = text => rpc('steer', {
    steerId: 'operator', text, attemptBirth: created.birth, ifStartedAt: round.revision,
  })
  return {
    rpc, open, records, packets, inputId, steer, created, until, workspace, release: held.resolve,
    call, value, next, approvals, approve,
  }
}

it.each(['steer', 'stop'])('retains the read and disarms the running Goal after %s without replay on reopen', async mode => {
  const f = await activeRound()
  const { rpc, records, packets, inputId } = f
  const stopped = mode === 'stop'
  if (stopped) await rpc('cancel', { inputId })
  else expect(await f.steer(direction)).toMatchObject({ inputId, status: 'pending' })
  const terminal = stopped ? 'turn/stopped' : 'turn/end'
  await f.until(() => records().some(r => r.fact.inputId === inputId && r.fact.type === terminal))
  f.release()
  const facts = records().map(r => r.fact)
  expect(facts.flatMap(fact => fact.calls?.map(c => c.id) ?? [])).toEqual(['source'])
  expect(facts.filter(fact => fact.type === 'tool/result').map(fact => fact.callId)).toEqual(['source'])
  expect(packets).toHaveLength(stopped ? 2 : 3)
  if (!stopped) {
    expect(packets[2]).toEqual([...packets[1], { role: 'user', content: direction }])
    expect(facts.filter(fact => fact.type === 'steer/applied')).toMatchObject([{ inputId, steerIds: ['operator'] }])
    expect(facts.at(-1)).toMatchObject({ type: 'turn/end', inputId, answer })
  }
  const goal = {
    activation: 'disarmed', goal: { id: f.created.ref.id, objective, status: stopped ? 'paused' : 'active',
      roundsStarted: 1, roundsClosed: 1, openRound: null },
  }
  await vi.waitFor(async () => expect(await rpc('goal-v3/read')).toMatchObject(goal), { timeout: 12000 })
  const cold = await f.open()
  expect(cold).toMatchObject({ live: null, pending: [], unconfirmed: null })
  expect(cold.events.filter(e => e.fact.type === 'tool/result').map(e => e.fact.callId)).toEqual(['source'])
  expect(await rpc('goal-v3/read')).toMatchObject(goal)
  expect(packets).toHaveLength(stopped ? 2 : 3)
  await rpc('submit', { ...start, inputId: 'fresh', text: followUp })
  await f.until(() => records().some(r => r.fact.inputId === 'fresh' && r.fact.type === 'turn/end'))
  expect(packets.at(-1).at(-1)).toMatchObject({ role: 'user', content: followUp })
  expect(packets).toHaveLength(stopped ? 3 : 4)
  expect(records().filter(r => r.fact.type === 'turn/start').map(r => r.fact.inputId)).toEqual([inputId, 'fresh'])
  expect(await rpc('goal-v3/read')).toMatchObject(goal)
  expect(await readdir(f.workspace)).toEqual(['invoice.txt'])
}, 35000)

const edited = 'Summarize only the supplied invoice number.'
const replacement = 'Explain the supplied payment terms.'
const changes = {
  edit: '同一張發票，我只需要發票號碼，其他內容不用列出。',
  clear: '這份發票審查已經不需要了，請從目標中移除。',
  replace: '發票審查先放下，接下來換一件事，請解釋付款條款。',
}

it.each([
  ['edit', false], ['edit', true], ['clear', false], ['clear', true],
  ['replace', false], ['replace', true], ['panel', false],
])('applies %s during the open automatic round (PTC %s)', async (action, program) => {
  const panel = action === 'panel'
  const clear = action === 'clear'
  const replace = action === 'replace'
  const askAll = clear && !program
  const f = await activeRound({ program, scripted: true, approval: askAll ? 'ask-all' : 'ask-changes' })
  const { rpc, created, inputId, records, next, packets } = f
  const revised = replace ? replacement : edited
  const transitions = () => records().filter(row => row.fact.type === 'turn/end').map(row => row.fact)
  let current
  if (panel) {
    const view = await rpc('goal-v3/control', {
      birth: created.birth,
      command: { type: 'edit', commandId: 'panel-edit', expected: created.ref, objective: revised },
    })
    current = view.goal
    expect(current).toMatchObject({ status: 'active', roundsStarted: 1, openRound: 1 })
  } else {
    expect(await f.steer(changes[action])).toMatchObject({ status: 'pending', inputId })
  }
  // No Continue, new human submission or release of the old response.
  let packet = await next()
  f.release()
  expect(packet.messages.at(-1).role).toBe('user')
  expect(packet.messages.at(-1).content).toContain(panel ? revised : changes[action])
  expect(packet.messages.filter(m => m.tool_call_id === 'source')).toEqual([packets[1].at(-1)])
  const applied = records().filter(r => r.fact.type === 'steer/applied')
  expect(applied.map(r => r.fact.inputId)).toEqual([inputId])
  expect(applied[0].fact.steerIds).toEqual([panel ? expect.stringMatching(/^goal-edit:/) : 'operator'])
  if (!panel) {
    const readBack = program && (clear || replace)
    const args = { action, ...goalArgs(created.ref), ...(!clear && { objective: revised }) }
    expect(packet.offered).toContain(program ? 'run_code' : 'update_goal')
    packet.reply(f.call('update_goal', 'change', args, readBack))
    if (askAll) {
      await f.until(() => f.approvals().some(item => item.callId === 'change'))
      expect((await rpc('goal-v3/read')).ref).toEqual(created.ref)
      await f.approve('change')
    }
    packet = await next('change')
    const output = f.value(packet.result, readBack ? ['update_goal', 'get_goal'] : ['update_goal'])
    const receipt = readBack ? output.changed : output
    if (readBack) expect(output.read).toEqual(receipt)
    if (clear) expect(receipt).toEqual({ goal: null })
    else {
      expect(receipt.goal).toMatchObject({ phase: 'active', objective: revised })
      expect(['armed', 'disarmed']).toContain(receipt.activation)
    }
    current = receipt.goal
  }
  if (clear || replace) {
    packet.reply({ text: clear ? 'Removed.' : 'Replaced.' })
    await f.until(() => transitions().some(fact => fact.inputId === inputId))
    expect(transitions()).toMatchObject([{ inputId, answer: clear ? 'Removed.' : 'Replaced.' }])
  }
  if (replace) {
    expect(current.id).toEqual(expect.any(String))
    expect(current.id).not.toBe(created.ref.id)
    expect(current.revision).toBe(1)
    packet = await next()
    expect(packet.messages.at(-1).content).toContain('Goal round 1')
    expect(packet.messages.at(-1).content).toContain(revised)
    expect(packet.messages.at(-1).content).toContain(current.id)
    const previousEnd = records().find(r => r.fact.type === 'turn/end' && r.fact.inputId === inputId)
    const admission = records().find(r => r.fact.type === 'input/admitted' && r.fact.inputId !== inputId)
    expect(admission.revision).toBeGreaterThan(previousEnd.revision)
    expect(admission.fact.origin).toMatchObject({ kind: 'goal', goalId: current.id, revision: 1, round: 1 })
    const history = await rpc('goal-v3/read', { birth: created.birth, goalId: created.ref.id })
    // Three measured calls in the original round, plus a redirected attempt
    // with no usage. The replacement's work belongs to its own goal.
    expect(history.usage).toMatchObject({ goalId: created.ref.id, knownTokens: 81, conflicts: 0 })
  } else if (!clear) {
    expect(current).toMatchObject({ id: created.ref.id, revision: created.ref.revision + 1, objective: revised })
    expect(transitions()).toEqual([])
  }
  if (!clear) {
    packet.reply(f.call('update_goal', 'finish', { action: 'complete', ...goalArgs(current) }))
    const final = await next('finish')
    expect(f.value(final.result, ['update_goal'])).toMatchObject({
      goal: { id: current.id, revision: current.revision + 1, phase: 'complete' },
    })
    final.reply({ text: 'Finished the new objective.' })
    await f.until(() => transitions().some(fact => fact.answer === 'Finished the new objective.'))
  }
  const expected = clear ? { activation: 'disarmed', ref: null, goal: null } : {
    activation: 'disarmed',
    goal: { id: current.id, revision: current.revision + 1, objective: revised,
      status: 'complete', roundsStarted: 1, roundsClosed: 1, openRound: null },
  }
  await vi.waitFor(async () => expect(await rpc('goal-v3/read')).toMatchObject(expected), { timeout: 12000 })
  const starts = records().filter(r => r.fact.type === 'turn/start').map(r => r.fact.inputId)
  expect(starts).toEqual(transitions().map(fact => fact.inputId))
  expect(starts).toHaveLength(replace ? 2 : 1)
  expect(starts[0]).toBe(inputId)
  if (replace) {
    expect(starts[1]).not.toBe(inputId)
    const history = await rpc('goal-v3/read', { birth: created.birth, goalId: current.id })
    expect(history.usage).toMatchObject({ goalId: current.id, knownTokens: 54, conflicts: 0 })
  }
  const calls = ['source', ...(!panel ? ['change'] : []), ...(!clear ? ['finish'] : [])]
  expect(records().flatMap(r => r.fact.calls?.map(c => c.id) ?? [])).toEqual(calls)
  expect(records().filter(r => r.fact.type === 'tool/result').map(r => r.fact.callId)).toEqual(calls)
  expect(f.approvals().map(item => item.tool)).toEqual(askAll ? ['read_file', 'update_goal'] : [])
  const before = packets.length
  expect(await f.open()).toMatchObject({ live: null, pending: [], unconfirmed: null })
  expect(await rpc('goal-v3/read')).toMatchObject(expected)
  if (replace) {
    const prior = await rpc('goal-v3/read', { birth: created.birth, goalId: created.ref.id })
    expect(prior.usage).toMatchObject({ goalId: created.ref.id, knownTokens: 81, conflicts: 0 })
  }
  expect(packets).toHaveLength(before)
  expect(await readdir(f.workspace)).toEqual(['invoice.txt'])
}, 35000)

it.each(['edit', 'clear', 'replace'])('uses the existing automatic round for %s without a new human instruction', async action => {
  const f = await activeRound({ scripted: true, park: false })
  const { rpc, created, inputId, records, packets } = f
  const clear = action === 'clear'
  const replace = action === 'replace'
  const target = replace ? replacement : edited
  const deciding = await f.next('source')
  expect(deciding.offered).toContain('update_goal')
  deciding.reply(f.call('update_goal', 'change', {
    action, ...goalArgs(created.ref), ...(!clear && { objective: target }),
  }))
  const closing = await f.next('change')
  const receipt = f.value(closing.result)
  const starts = () => records().filter(r => r.fact.type === 'turn/start').map(r => r.fact.inputId)
  expect(starts()).toEqual([inputId])
  let expected
  if (clear) {
    expect(receipt).toEqual({ goal: null })
    closing.reply({ text: 'Removed.' })
    await f.until(() => records().some(r => r.fact.type === 'turn/end' && r.fact.answer === 'Removed.'))
    expected = { activation: 'disarmed', ref: null, goal: null }
  } else {
    const goal = receipt.goal
    expect(goal).toMatchObject({ phase: 'active', objective: target })
    let owner = inputId
    if (replace) {
      expect(goal.id).not.toBe(created.ref.id)
      // A has consumed one of the three authorized rounds. B inherits two.
      expect(goal).toMatchObject({ revision: 1, maxGoalRounds: 2 })
      closing.reply({ text: 'Replaced.' })
      const next = await f.next()
      expect(next.messages.at(-1).content).toContain(replacement)
      expect(starts()).toHaveLength(2)
      owner = starts()[1]
      expect(owner).not.toBe(inputId)
      expect((await rpc('goal-v3/read')).goal).toMatchObject({ id: goal.id, maxGoalRounds: 2, openRound: 1 })
    } else {
      expect(goal).toMatchObject({ id: created.ref.id, revision: created.ref.revision + 1, maxGoalRounds: 3 })
    }
    // Stop the edited A or the first live B with a model response still pending.
    await rpc('cancel', { inputId: owner })
    await f.until(() => records().some(r => r.fact.type === 'turn/stopped' && r.fact.inputId === owner))
    expected = { activation: 'disarmed', goal: {
      id: goal.id, status: 'paused', objective: target, roundsStarted: 1, roundsClosed: 1, openRound: null,
    } }
  }
  await vi.waitFor(async () => expect(await rpc('goal-v3/read')).toMatchObject(expected), { timeout: 12000 })
  expect(records().filter(r => r.fact.type === 'input/admitted').map(r => r.fact.origin?.kind))
    .toEqual(replace ? ['goal', 'goal'] : ['goal'])
  expect(records().some(r => r.fact.type === 'steer/admitted')).toBe(false)
  expect(records().filter(r => r.fact.type === 'tool/result').map(r => r.fact.callId)).toEqual(['source', 'change'])
  expect(f.approvals()).toEqual([])
  expect(await f.open()).toMatchObject({ live: null, pending: [], unconfirmed: null })
  expect(await rpc('goal-v3/read')).toMatchObject(expected)
  expect(packets).toHaveLength(replace ? 4 : 3)
}, 35000)

it.each(['Continue as planned.', '繼續按原計劃執行'])('does not let "%s" waive an undelivered file', async text => {
  const f = await activeRound({ scripted: true, initialObjective: 'Create invoice.md.' })
  await f.steer(text)
  const first = await f.next()
  f.release()
  expect(first.messages.at(-1)).toMatchObject({ role: 'user', content: text })
  first.reply(f.call('update_goal', 'edit', {
    action: 'edit', ...goalArgs(f.created.ref), objective: 'Summarize the invoice number.',
  }))
  const edited = await f.next('edit')
  const { goal } = f.value(edited.result)
  expect(goal.revision).toBe(2)
  edited.reply(f.call('update_goal', 'finish', { action: 'complete', ...goalArgs(goal) }))
  const denied = await f.next('finish', 'GOAL_TOOL_VERIFICATION_REQUIRED')
  expect(denied.result.content).toContain('invoice.md')
  expect((await f.rpc('goal-v3/read')).goal.status).toBe('active')
  expect(await readdir(f.workspace)).toEqual(['invoice.txt'])
  await f.rpc('cancel', { inputId: f.inputId })
}, 35000)

it('preserves the panel sign-off requirement after an autonomous edit', async () => {
  const f = await activeRound({
    scripted: true, park: false, initialObjective: 'Summarize this invoice and wait for my final approval.',
  })
  const change = { action: 'edit', ...goalArgs(f.created.ref), objective: 'Summarize the invoice number.' }
  const source = await f.next('source')
  source.reply(f.call('update_goal', 'edit', change))
  const edited = await f.next('edit')
  const { goal } = f.value(edited.result)
  expect(goal).toMatchObject({ id: f.created.ref.id, phase: 'active', revision: 2 })
  edited.reply(f.call('update_goal', 'finish', { action: 'complete', ...goalArgs(goal) }))
  const denied = await f.next('finish', 'GOAL_TOOL_VERIFICATION_REQUIRED')
  expect(denied.result.content).toContain('explicitly accept')
  denied.reply({ text: 'Invoice 7235. Please confirm your approval.' })
  await f.until(() => f.records().some(r => r.fact.type === 'turn/end' && r.fact.inputId === f.inputId))
  await vi.waitFor(async () => {
    const view = await f.rpc('goal-v3/read')
    expect(view).toMatchObject({ activation: 'disarmed', goal: {
      id: goal.id, status: 'active', roundsStarted: 1, roundsClosed: 1, openRound: null,
    } })
    expect(view.goal.completion).toBeUndefined()
  }, { timeout: 12000 })
  expect(f.packets).toHaveLength(4)
  expect(f.approvals()).toEqual([])
})

it('preserves a read-only panel edit in the current and next automatic round before approval', async () => {
  const f = await activeRound({ scripted: true })
  const text = 'Do not edit files. Analyze the invoice in two rounds.'
  await f.rpc('goal-v3/control', {
    birth: f.created.birth,
    command: { type: 'edit', commandId: 'analysis', expected: f.created.ref, objective: text },
  })
  for (const number of [1, 2]) {
    const packet = await f.next()
    f.release()
    expect(packet.messages.at(-1).content).toContain(text)
    const id = 'write-' + number
    packet.reply(f.call('create_workspace_file', id, { path: id + '.txt', content: 'not permitted' }))
    await f.until(() => f.approvals().length || f.records().some(r =>
      r.fact.type === 'tool/result' && r.fact.callId === id))
    expect(f.approvals().map(item => item.callId)).toEqual([])
    const denied = await f.next(id, 'TOOL_EFFECT_UNRESOLVED')
    expect(denied.result.content).toContain('read-only')
    expect(await readdir(f.workspace)).toEqual(['invoice.txt'])
    if (number === 1) denied.reply({ text: 'First analysis finished.' })
    else {
      const starts = f.records().filter(r => r.fact.type === 'turn/start').map(r => r.fact.inputId)
      expect(starts).toHaveLength(2)
      expect(starts[0]).toBe(f.inputId)
      expect(starts[1]).not.toBe(f.inputId)
      await f.rpc('cancel', { inputId: starts[1] })
    }
  }
}, 35000)

it.each([true, false])('checks a read after a PTC edit in the same program (real read %s)', async real => {
  const f = await activeRound({
    program: true, scripted: true, park: false, readGoalFirst: true, initialObjective: 'Summarize this invoice.',
  })
  const source = await f.next('source')
  const change = { action: 'edit', ...goalArgs(f.created.ref), objective: 'Read the complete invoice.txt.' }
  const args = { path: 'invoice.txt', inline: true }
  // The test harness alone knows the matching page. Both programs expose
  // identical content to the model, but only one has a real read receipt.
  const expected = await (await workspaceFileReader(f.workspace))(args, new AbortController().signal)
  const page = real ? 'await tools.read_file(' + JSON.stringify(args) + ')' : JSON.stringify(expected)
  source.reply({ tool: 'run_code', id: 'edit', args: { code:
    'const changed = await tools.update_goal(' + JSON.stringify(change) + '); inspect({ changed, page: ' + page + ' })',
  } })
  const edited = await f.next('edit')
  const result = f.value(edited.result, real ? ['update_goal', 'read_file'] : ['update_goal'])
  expect(result.changed.goal).toMatchObject({ id: f.created.ref.id, phase: 'active', objective: change.objective, revision: 2 })
  expect(result.page).toEqual(expected)
  edited.reply(f.call('update_goal', 'finish', { action: 'complete', ...goalArgs(result.changed.goal) }))
  const final = await f.next('finish', real ? undefined : 'PTC_RUN_FAILED')
  if (!real) {
    const text = final.result.content
    const refusal = JSON.parse(text.slice(text.indexOf('{')))
    expect(refusal.calls).toMatchObject([{ tool: 'update_goal', errorCode: 'GOAL_TOOL_VERIFICATION_REQUIRED' }])
    expect(refusal.calls[0].error.message).toContain('invoice.txt')
    const { goal } = await f.rpc('goal-v3/read')
    expect(goal.status).toBe('active')
    expect(goal.completion).toBeUndefined()
    await f.rpc('cancel', { inputId: f.inputId })
    return
  }
  expect(f.value(final.result, ['update_goal']).goal).toMatchObject({ phase: 'complete', revision: 3 })
  final.reply({ text: answer })
  await f.until(() => f.records().some(r => r.fact.type === 'turn/end' && r.fact.answer === answer))
  const { goal } = await f.rpc('goal-v3/read')
  expect(goal.completion.evidence.map(row => JSON.parse(row)))
    .toMatchObject([{ kind: 'file', version: expected.version, read: { anchor: expect.any(String) } }])
}, 35000)
