import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createDesktopHost } from '../../apps/desktop/src/host.mjs'
import { setModelRuntimeFactoryForTest } from '../../packages/local-session/src/model-runtime-host.mjs'

const native = process.env.IH_AUDIT_GATEWAY
const sessionId = 'main'
const selection = { profile: 'goal-fixture-profile', model: 'goal-fixture-model' }
const mutation = 'record_fixture_receipt'
const mutationId = 'dispatch-mutation'
const siblingId = 'blocked-sibling'
const reportId = 'goal-report'
const uncertain = 'TOOL_TIMEOUT_OUTCOME_UNKNOWN'
const runId = 'start-fixture-goal'
const rawOutput = JSON.stringify({ status: 'outcome-unknown', cleanup: 'unconfirmed' })
const charge = { inputTokens: 16, outputTokens: 4, cacheReadTokens: 4, inputTokenSemantics: 'includes-cache' }

const call = (id, name, args) => ({ type: 'tool_call', call: { id, name, args } })
const isCommit = (notice, type) => notice.type === 'committed' && notice.record.fact.type === type
const until = (action, timeout = 8000) => vi.waitFor(action, { timeout, interval: 20 })

async function fixture(t, scenario) {
  const scratchRoot =
    process.env.IH_GOAL_OUTCOME_TEST_ROOT ?? process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir()
  const scratch = await mkdtemp(path.join(scratchRoot, 'neo-goal-uncertain-'))
  const workspace = path.join(scratch, 'proposal')
  const home = path.join(scratch, 'state')
  const effectFile = path.join(scratch, 'synthetic-service-receipt.txt')
  const release = Promise.withResolvers()
  const notices = []
  const requests = []
  const mutations = []
  let host
  t.onTestFinished(async () => {
    release.resolve()
    try {
      await host?.close()
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  })
  await mkdir(workspace)
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Neo QA',
        '-c',
        'user.email=fixture@local.invalid',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=' + path.join(scratch, 'no-hooks'),
        ...args,
      ],
      { cwd: workspace, windowsHide: true, stdio: 'pipe' },
    )
  git('init', '--quiet', '--template=')
  await writeFile(path.join(workspace, 'goal.txt'), 'A synthetic proposal for the goal driver.\n')
  git('add', '--', 'goal.txt')
  git('commit', '--quiet', '-m', 'Fixture proposal')

  const provider = {
    async *stream(request) {
      const lastUser = request.messages.findLast(m => m.role === 'user')?.content
      const round = Number(/generated goal round (\d+)/.exec(lastUser ?? '')?.[1])
      const tools = request.tools.map(tool => tool.name)
      const result = request.messages.at(-1)
      const last = result.role === 'tool' ? result.toolCallId : null
      requests.push({ round, tools, last, messages: request.messages, signal: request.signal })
      yield { type: 'usage', usage: charge }
      const report = () => call(reportId + '-' + round, 'report_goal_round', {
        status: 'blocked', reason: 'An independent check of the service is still required.',
      })
      if (round === 1 && requests.length === 1) {
        yield call(mutationId, mutation, { receipt: 'fixture-only' })
        yield call(siblingId, mutation, { receipt: 'sibling-must-not-run' })
      } else if (round === 1 && last === siblingId) {
        if (scenario === 'stop') {
          // Let the operator pause during the original owner's verification.
          await release.promise
          request.signal.throwIfAborted()
          throw Error('The stopped goal cannot continue.')
        } else if (scenario === 'retry') {
          yield call('repeat-mutation', mutation, { receipt: 'fixture-only' })
        } else {
          yield call('lookup', 'tool_search', { names: ['read_saved_output'] })
        }
      } else if (round === 1 && last === 'lookup') {
        yield call('locate', 'read_saved_output', { kind: 'list', tool: mutation })
      } else if (round === 1 && last === 'locate') {
        const row = JSON.parse(result.content).rows.find(r => r.callId === mutationId)
        yield call('inspect', 'read_saved_output', { kind: 'read', ref: row.ref })
      } else if (round === 1 && ['inspect', 'repeat-mutation'].includes(last)) {
        yield report()
      } else if (round === 2 && last === null) {
        // A fresh run ticket allows the next round, never a repeat of a
        // still-unresolved write. The independent report can go through.
        yield call('cold-repeat', mutation, { receipt: 'fixture-only' })
        yield report()
      } else if (last === reportId + '-' + round) {
        yield { type: 'text/chunk', text: 'The write is still unconfirmed. No change was repeated.' }
      } else {
        throw Error('Unexpected synthetic dispatch for round ' + round + ' after ' + last)
      }
      yield { type: 'end' }
    },
  }
  const restoreRuntime = setModelRuntimeFactoryForTest(async () => ({
    async resolveModel() {
      return {
        status: 'ready',
        binding: {
          client: provider,
          providerId: selection.profile,
          modelId: selection.model,
          protocol: 'openai-compatible',
          contextMetadata: { identityCoverage: 'complete', bindingConfigFingerprint: 'd'.repeat(64) },
        },
      }
    },
    async directory() {
      return [{ id: selection.profile, configured: true, models: [{ id: selection.model }] }]
    },
  }))
  t.onTestFinished(restoreRuntime)
  const toolPackages = [
    {
      id: 'uncertain-goal-fixture',
      tools: [
        {
          effect: 'write',
          confirmEachCall: true,
          timeoutMs: 250,
          definition: {
            name: mutation,
            description: 'Write to the synthetic local service',
            inputSchema: { type: 'object' },
          },
        },
      ],
      mount() {
        return {
          async execute(_name, args, context, operation) {
            mutations.push({ callId: context.callId, operation })
            await appendFile(effectFile, args.receipt + '\n')
            // Simulate a dispatched mutation whose external outcome cannot be confirmed.
            return {
              errorCode: uncertain,
              outcomeUnknown: true,
              content: rawOutput,
            }
          },
        }
      },
    },
  ]
  const openHost = () =>
    createDesktopHost({ workspace, home, propose: true, ...selection, toolPackages }, (notice) =>
      notices.push(notice),
    )
  host = await openHost()
  const request = (name, args) => host.request(name, { sessionId, ...args })
  const open = () => request('open')
  const readRun = () => request('goal-run/read')
  const latestGoal = () => request('goal/read')
  const arm = async (operationId, resume) => ({
    operationId, expected: (await latestGoal()).ref, selection, mode: 'proposal', approval: 'ask-changes',
    ...(resume && { resume: { runId: resume.runId, version: resume.version } }),
  })
  const start = ticket => request('goal-run/start', { request: ticket })
  const facts = type => notices.filter(n => isCommit(n, type)).map(n => n.record.fact)
  const approvals = () => notices.filter(n => n.type === 'approval/pending' && n.item)
  async function enterUncertainTurn() {
    await open()
    await request('goal/edit', {
      command: {
        type: 'create', actor: 'user', commandId: 'new-fixture-goal', expected: null,
        objective: 'Record the fixture receipt once.',
      },
    })
    const started = await start(await arm(runId))
    expect(started.runId).toBe(runId)
    const approval = await until(() => {
      expect(requests[0]?.tools).toContain(mutation)
      const item = approvals().find(n => n.item.tool === mutation)?.item
      expect(item).toMatchObject({ callId: mutationId })
      return item
    })
    expect(mutations).toHaveLength(0)
    await request('approval/decide', { token: approval.token, decision: 'allow' })
    const original = await until(() => {
      const result = notices.find(n => isCommit(n, 'tool/result') && n.record.fact.callId === mutationId)
      expect(result?.record.fact).toMatchObject({ errorCode: uncertain, outputPreview: rawOutput })
      expect(requests.length, JSON.stringify(facts('turn/failed'))).toBeGreaterThanOrEqual(2)
      return result.record
    })
    const { inputId, start: claim } = original.fact
    expect(facts('tool/request')[0]).toMatchObject({
      inputId, start: claim, calls: [
        { id: mutationId, name: mutation, argumentsPreview: '{"receipt":"fixture-only"}' },
        { id: siblingId, name: mutation, argumentsPreview: '{"receipt":"sibling-must-not-run"}' },
      ],
    })
    const warning = 'An earlier tool call did not return a confirmed result.'
    const replies = requests[1].messages.filter(m => m.role === 'tool')
    expect(requests[1].messages.filter(m => m.content?.includes(warning))).toEqual([replies[0]])
    expect(replies.map(m => [m.toolCallId, m.content])).toEqual([
      [mutationId, expect.stringContaining(uncertain + ': ')],
      [siblingId, expect.stringContaining('TOOL_CANCELLED_BEFORE_DISPATCH')],
    ])
    const json = replies[0].content.slice(replies[0].content.indexOf('{'))
    expect(JSON.parse(json)).toEqual({
      ...JSON.parse(rawOutput), modelContext: { recovery: expect.stringContaining(warning) },
      errorCode: uncertain,
      guidance: {
        nextAction: 'verify_effect', retrySameRequest: false,
        message: 'Check the original result and current state before any further action.',
      },
    })
    expect(original.outputRef).toMatch(/^ro1\./)
    return { inputId, claim, ref: original.outputRef, started }
  }
  const checkEvidence = async (original, rounds) => {
    const view = await open()
    expect(view.unconfirmed).toBeNull()
    expect(view.pending).toEqual([])
    const output = await request('outputs/page', {
      birth: view.birth,
      readerId: 'goal-reconciliation',
      query: { kind: 'read', ref: original.ref },
    })
    await request('outputs/close', { readerId: 'goal-reconciliation' })
    expect(output).toMatchObject({ kind: 'read', text: rawOutput, record: {
      callId: mutationId, tool: mutation, inputId: original.inputId, start: original.claim,
      status: 'error', exact: true, errorCode: uncertain,
    } })
    expect(mutations.map(m => m.callId)).toEqual([mutationId])
    expect(mutations[0].operation.aborted).toBe(false)
    expect(approvals().map(n => n.item.callId)).toEqual([mutationId])
    expect(await readFile(effectFile, 'utf8')).toBe('fixture-only\n')
    const results = facts('tool/result')
    expect(results.filter(r => r.callId === mutationId)).toHaveLength(1)
    expect(results.find(r => r.callId === siblingId)?.errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
    expect(facts('turn/interrupted')).toEqual([])
    expect(requests.map(r => r.round)).toEqual(rounds)
    const run = await readRun()
    expect(run).toMatchObject({
      runId, goalId: original.started.goalId, owned: false, round: rounds.at(-1),
      usage: { attempts: rounds.length, knownTokens: rounds.length * 20 },
    })
    expect(run.waitingFor ?? null).toBeNull()
    expect(await latestGoal()).toMatchObject({
      ref: { id: run.goalId }, status: 'active', usedTokens: rounds.length * 20,
    })
    const paid = await request('usage/requests')
    expect(paid.totalRequests).toBe(rounds.length)
    expect(paid.rows).toHaveLength(rounds.length)
    const turns = facts('turn/start').map(f => f.inputId)
    expect(paid.rows.map(r => r.inputId).sort()).toEqual(rounds.map(n => turns[n - 1]).sort())
    expect(paid.rows.every(r => r.attempts.length === 1 && r.totals.total === 20)).toBe(true)
    console.info('goal-unknown ' + JSON.stringify({ scenario, round: run.round, runId: run.runId,
      phase: run.phase, model: requests.length, tokens: run.usage.knownTokens, approvals: approvals().length,
      executed: mutations.length, held: results.filter(f => f.errorCode).map(f => f.errorCode) }))
    return run
  }
  return {
    enterUncertainTurn, readRun, arm, start, checkEvidence, requests, facts,
    release, pause: () => request('goal-run/pause', { runId }),
    async blocked(round) {
      return until(async () => {
        const run = await readRun()
        expect(run, JSON.stringify(requests.map(p => [p.round, p.last]))).toMatchObject({
          runId, phase: 'blocked', round, owned: false, code: 'GOAL_STEP_BLOCKED',
        })
        return run
      })
    },
    async reopen() {
      await host.close()
      host = await openHost()
      return open()
    },
  }
}

it.skipIf(!native)('lets the original goal round inspect the uncertain write and report without replay', async t => {
  const f = await fixture(t, 'read')
  const original = await f.enterUncertainTurn()
  await f.blocked(1)
  expect(f.requests.map(p => p.last)).toEqual([null, siblingId, 'lookup', 'locate', 'inspect', reportId + '-1'])
  const page = JSON.parse(f.requests[4].messages.at(-1).content)
  expect(page).toMatchObject({ kind: 'read', text: rawOutput, record: {
    callId: mutationId, ref: original.ref, errorCode: uncertain,
  } })
  expect(f.facts('turn/end')).toMatchObject([{ inputId: original.inputId, start: original.claim }])
  await f.checkEvidence(original, [1, 1, 1, 1, 1, 1])
}, 30000)

it.skipIf(!native)('keeps a stopped verification and its receipt passive across a cold goal reopen', async t => {
  const f = await fixture(t, 'stop')
  const original = await f.enterUncertainTurn()
  const stopping = f.pause()
  try { await until(() => expect(f.requests[1].signal.aborted).toBe(true)) }
  finally { f.release.resolve() }
  const paused = await stopping
  expect(paused).toMatchObject({ runId, phase: 'paused', code: 'GOAL_OPERATOR_STOP', owned: false })
  expect(f.facts('turn/stopped')).toMatchObject([{ inputId: original.inputId, start: original.claim }])
  await f.checkEvidence(original, [1, 1])
  const cold = await f.reopen()
  expect(cold.unconfirmed).toBeNull()
  expect((await f.checkEvidence(original, [1, 1])).version).toBe(paused.version)
}, 30000)

it.skipIf(!native)('blocks retry and stale goal tickets and resumes the same run exactly once with the latest version', async t => {
  const f = await fixture(t, 'retry')
  const original = await f.enterUncertainTurn()
  const blocked = await f.blocked(1)
  expect(f.requests.map(p => p.last)).toEqual([null, siblingId, 'repeat-mutation', reportId + '-1'])
  expect(f.facts('tool/result').find(f => f.callId === 'repeat-mutation')?.errorCode).toBe('TOOL_EFFECT_UNRESOLVED')
  expect(f.requests[2].messages.at(-1).content).toContain('TOOL_EFFECT_UNRESOLVED')
  await f.checkEvidence(original, [1, 1, 1, 1])
  await f.reopen()
  expect((await f.readRun()).version).toBe(blocked.version)
  const stale = await f.arm('premature-resume', blocked)
  const paused = await f.pause()
  expect(paused.version).toBeGreaterThan(blocked.version)
  await expect(f.start(stale)).rejects.toMatchObject({ code: 'GOAL_RESUME_REQUIRED' })
  await f.checkEvidence(original, [1, 1, 1, 1])
  const resume = await f.arm('explicit-resume', await f.readRun())
  expect((await f.start(resume)).runId).toBe(blocked.runId)
  await f.blocked(2)
  expect((await f.start(resume)).runId).toBe(blocked.runId)
  await f.reopen()
  const inputs = f.facts('turn/start').map(f => f.inputId)
  expect(inputs).toHaveLength(2)
  expect(new Set(inputs).size).toBe(2)
  expect(inputs[0]).toBe(original.inputId)
  expect(f.facts('turn/end').map(f => f.inputId)).toEqual(inputs)
  expect(f.facts('tool/result').filter(r => r.inputId === inputs[1]).map(r => [r.callId, r.errorCode]))
    .toEqual([['cold-repeat', 'TOOL_EFFECT_UNRESOLVED'], [reportId + '-2', undefined]])
  const handoff = f.requests[4].messages.findLast(m => m.content?.startsWith('Local interruption record.'))
  const evidence = JSON.parse(handoff.content.split('\n').at(-1))
  expect(evidence.inputId).toBe(original.inputId)
  expect(evidence.receipts.find(r => r.callId === mutationId)).toMatchObject({
    state: 'unknown', ref: original.ref, error: uncertain,
  })
  expect(evidence.receipts.find(r => r.callId === siblingId)?.state).toBe('not-started')
  await f.checkEvidence(original, [1, 1, 1, 1, 2, 2])
}, 30000)
