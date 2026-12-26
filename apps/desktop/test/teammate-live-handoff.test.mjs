import { mkdir, mkdtempDisposable, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'

afterEach(() => vi.unstubAllEnvs())

const previous = 'Delegate the independent review, then check the old file.'
const current = 'Read the two current files and incorporate any review already delivered.'
const afterReopen = 'Acknowledge this new message without calling any tools.'
const assignment = name => 'Review fixture for ' + name
const answer = name => 'Findings from ' + name + ': ' + 'Checked the inputs. '.repeat(26) + 'End of report ' + name
const read = (id, file) => ({ id, tool: 'read_file', args: { path: file } })
const completion = id => id?.startsWith('teammate:~tm-c-')

async function teamFixture(names, lead) {
  const temp = await mkdtempDisposable(path.join(tmpdir(), 'neo-live-team-'))
  const workspace = path.join(temp.path, 'work'), home = path.join(temp.path, 'state')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'first.txt'), 'First input')
  await writeFile(path.join(workspace, 'second.txt'), 'Second input')
  const releaseChildren = Promise.withResolvers(), releaseLead = Promise.withResolvers()
  const started = [], requests = [], facts = [], errors = []
  const failure = new Error('Synthetic failure after a confirmed delegation')
  const spawn = name => ({ tool: 'subagent', id: 'start-' + name,
    args: { name, role: 'reviewer', description: 'Independent review', prompt: assignment(name) } })
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 24, completion_tokens: 6 }),
    onError(error) { if (error !== failure) errors.push(error.message) },
    async handleTool({ body, result }) {
      const last = body.messages.at(-1)
      const child = names.find(name => last.content === assignment(name))
      if (child) {
        started.push(child)
        await releaseChildren.promise
        return { text: answer(child) }
      }
      requests.push(body.messages)
      if (last.content === afterReopen) return { text: 'Reopened.' }
      if (last.content === previous) return spawn(names[0])
      return lead({ body, last, result, releaseLead, failure, spawn })
    },
  })
  const config = path.join(temp.path, 'config')
  await mkdir(config)
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  const open = () => createDesktopHost({
    workspace, home, openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
  }, notice => {
    if (notice.record?.fact) facts.push(notice.record.fact)
    if (notice.type === 'teammates/lifecycle-error') errors.push(notice.code)
  })
  let host
  onTestFinished(async () => {
    releaseChildren.resolve()
    releaseLead.resolve()
    await host?.close()
    await peer.close()
    await temp.remove()
  })
  host = await open()
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const rpc = (kind, args = {}) => host.request(kind, { sessionId, ...args })
  const history = async () => withResource(await localWorkspace(workspace, { home }), async ws =>
    withResource(await ws.location(sessionId).read(), log => openTextEventHistory(log)))
  const opened = await rpc('open')
  await rpc('approval/native-full', { birth: opened.birth, selectionVersion: opened.selectionVersion, policy: 'full-access' })
  await rpc('teammates/mode', { enabled: true })
  const submit = (inputId, text) => rpc('submit', { inputId, text, mode: 'workspace', approval: 'full-access' })
  const until = assertion => vi.waitFor(assertion, { timeout: 15000 })
  return { workspace, releaseChildren, releaseLead, started, requests, facts, errors, sessionId,
    rpc, history, opened, submit, until,
    async reopen() { await host.close(); host = await open() },
    async close() { await host.close(); host = undefined },
  }
}

it('retains an applied read-only assignment when the report wakes the lead after a separate status question', async () => {
  const instruction = '不要修改任何檔案，請分兩個回合唯讀審查架構，再提交書面分析。'
  const question = '目前進度怎麼樣？'
  const f = await teamFixture(['alpha'], async ({ last, result, releaseLead }) => {
    if (result?.id === 'start-alpha' && last.role === 'tool') {
      await releaseLead.promise
      return { text: 'Delegated.' }
    }
    if (last.content === instruction) return { text: 'I will review without editing.' }
    if (last.content === question) return { text: 'Waiting for the review.' }
    if (last.role === 'user' && last.content.includes('End of report alpha'))
      return { tool: 'create_workspace_file', id: 'write-after-report', args: { path: 'blocked.txt', content: 'forbidden' } }
    return { text: 'Review complete.' }
  })
  const ended = inputId => f.until(() => expect(f.facts.some(fact =>
    fact.type === 'turn/end' && fact.inputId === inputId)).toBe(true))
  await f.submit('owner', previous)
  await f.until(() => {
    expect(f.started).toEqual(['alpha'])
    expect(f.requests.at(-1).at(-1).tool_call_id).toBe('start-alpha')
  })
  await f.rpc('steer', { steerId: 'read-only', text: instruction })
  f.releaseLead.resolve()
  await ended('owner')
  expect(f.facts).toContainEqual(expect.objectContaining({
    type: 'steer/applied', inputId: 'owner', steerIds: ['read-only'],
  }))
  await f.submit('question', question)
  await ended('question')
  f.releaseChildren.resolve()
  await f.until(() => expect(f.facts.some(fact => fact.type === 'turn/end' && completion(fact.inputId))).toBe(true))
  const snapshot = await f.history()
  expect(snapshot.inputs.map(i => i.status)).toEqual(['completed', 'completed', 'completed'])
  const report = snapshot.inputs.at(-1)
  expect(report.origin).toEqual({ kind: 'host', purpose: 'teammate' })
  const write = snapshot.page().events.find(({ fact }) => fact.type === 'tool/result' &&
    fact.inputId === report.inputId && fact.callId === 'write-after-report')
  expect(write).toBeDefined()
  expect((await readdir(f.workspace)).toSorted()).toEqual(['first.txt', 'second.txt'])
  expect(write.fact.errorCode).toBe('TOOL_EFFECT_UNRESOLVED')
  expect(f.errors).toEqual([])
}, 50000)

it.each([[1, false], [2, false], [1, true]])(
  'delivers %i late report(s) inside the next human turn after failure (PTC excerpt %s)', async (count, excerpt) => {
  const names = ['alpha', 'beta'].slice(0, count)
  const { releaseChildren, releaseLead, started, requests, facts, errors, sessionId, rpc, history,
    opened, submit, until, reopen, close } = await teamFixture(names, async ({ body, last, result, releaseLead, failure, spawn }) => {
      const index = names.findIndex(name => result?.id === 'start-' + name)
      if (index >= 0) return names[index + 1] ? spawn(names[index + 1]) : read('old-read', 'absent.txt')
      // A real failed read and a failed upstream request leave recovery evidence.
      if (result?.id === 'old-read') throw failure
      if (last.content === current) return excerpt
        ? { tool: 'run_code', id: 'first-read', args: { code: 'return await tools.read_file({path:"first.txt"})' } }
        : read('first-read', 'first.txt')
      if (result?.id === 'first-read') {
        await releaseLead.promise
        // The host knows the full wait result. The model only saw 400 characters.
        if (excerpt) return { tool: 'run_code', id: 'second-read', args: { code: [
          'const file = await tools.read_file({path:"second.txt"})',
          'const review = await tools.wait_agent({targets:["alpha"]})',
          'inspect({file:file.content, snippet:review.agents[0].lastReceipt.summary.slice(0,400)})',
        ].join('\n') } }
        return read('second-read', 'second.txt')
      }
      if (body.messages.some(m => m.tool_call_id === 'second-read')) return { text: 'Reviewed both files.' }
      return { text: 'Unexpected separate wake.' }
    })
  await submit('previous', previous)
  await until(() => expect(facts.some(f => f.type === 'turn/failed' && f.inputId === 'previous')).toBe(true))
  if (excerpt) await rpc('ptc/mode', { enabled: true })
  await submit('current', current)
  // No sleeps determine delivery. The lead is waiting on the second model
  // request, and every child is waiting on its first and only response.
  await until(() => {
    expect(started.toSorted()).toEqual(names)
    expect(requests.at(-1).at(-1).tool_call_id).toBe('first-read')
  })
  const leadSteps = requests.slice(-2)
  expect(leadSteps[0].at(-1).content).toBe(current)
  expect(JSON.stringify(leadSteps[0])).toContain('Local interruption record.')
  const before = requests.length
  releaseChildren.resolve()
  const notices = () => facts.filter(f => f.type === 'input/admitted' && completion(f.inputId))
  await until(() => expect(notices()).toHaveLength(count))
  expect(requests).toHaveLength(before)
  releaseLead.resolve()
  await until(() => {
    expect(facts.some(f => f.inputId === 'current' && f.type === 'turn/end')).toBe(true)
    for (const item of notices())
      expect(facts.some(f => f.inputId === item.inputId && ['input/cancelled', 'turn/start'].includes(f.type))).toBe(true)
  })
  const final = requests[before]
  const result = final.findIndex(m => m.tool_call_id === 'second-read')
  expect(result).toBeGreaterThan(0)
  const output = JSON.parse(final[result].content)
  expect(excerpt ? output.value.file : output.content).toBe('Second input')
  const snapshot = await history()
  const mail = snapshot.inputs.filter(input => completion(input.inputId))
  expect(mail).toHaveLength(count)
  expect(mail.map(input => JSON.parse(input.text).answer).toSorted()).toEqual(names.map(answer))
  if (excerpt) {
    expect(output.value.snippet).toBe(mail[0].text.slice(0, 400))
    expect(final[result].content).not.toContain('End of report alpha')
  }
  const ids = mail.map(input => input.inputId)
  for (const input of mail) {
    expect(input).toMatchObject({ origin: { kind: 'host', purpose: 'teammate' }, status: 'cancelled' })
    expect(final.slice(result + 1).filter(m => m.role === 'user' && m.content === input.text)).toHaveLength(1)
  }
  expect(requests).toHaveLength(before + 1)
  const events = snapshot.page().events
  const turn = snapshot.inputs.find(input => input.inputId === 'current')
  const inTurn = events.filter(({ fact }) => fact.inputId === turn.inputId)
  const second = inTurn.find(({ fact }) => fact.type === 'tool/result' && fact.callId === 'second-read')
  expect(inTurn.flatMap(({ fact }) => fact.calls?.map(c => c.name) ?? []))
    .toEqual(excerpt ? ['run_code', 'run_code'] : ['read_file', 'read_file'])
  expect(inTurn.filter(({ fact }) => fact.type === 'steer/admitted').map(({ fact }) => fact))
    .toMatchObject(mail.map(input => ({ steerId: input.inputId, text: input.text, origin: input.origin, start: turn.start })))
  expect(inTurn.filter(({ fact }) => fact.type === 'steer/applied').map(({ fact }) => fact)).toEqual([
    { type: 'steer/applied', inputId: 'current', start: turn.start, after: second.revision, steerIds: ids },
  ])
  expect(snapshot.inputs.map(input => input.status)).toEqual(['failed', 'completed', ...names.map(() => 'cancelled')])
  await reopen()
  expect(await rpc('open')).toMatchObject({ sessionId, birth: opened.birth })
  expect((await rpc('teammates/quarantine/read')).supported).toBe(true)
  expect((await history()).headRevision).toBe(snapshot.headRevision)
  expect(requests).toHaveLength(before + 1)
  // The host opens its team dispatcher lazily on the next real submission.
  await rpc('submit', { inputId: 'fresh', text: afterReopen, mode: 'workspace', approval: 'ask-changes' })
  await until(() => expect(facts.some(f => f.inputId === 'fresh' && f.type === 'turn/end')).toBe(true))
  await close()
  const replayed = await history()
  expect(replayed.inputs.map(i => i.inputId)).toEqual([...snapshot.inputs.map(i => i.inputId), 'fresh'])
  expect(replayed.inputs.at(-1).answer).toBe('Reopened.')
  expect(replayed.steering).toEqual(snapshot.steering)
  expect(requests).toHaveLength(before + 2)
  expect(requests.at(-1).at(-1).content).toBe(afterReopen)
  expect(started.toSorted()).toEqual(names)
  expect(errors).toEqual([])
}, 50000)
