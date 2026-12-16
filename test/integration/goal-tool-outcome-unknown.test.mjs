import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { createDesktopHost } from '../../apps/desktop/src/host.mjs'

const native = process.env.IH_AUDIT_GATEWAY
const sessionId = 'main'
const selection = { profile: 'goal-fixture-profile', model: 'goal-fixture-model' }
const mutation = 'record_fixture_receipt'
const mutationId = 'dispatch-mutation'
const siblingId = 'blocked-sibling'
const reportId = 'manual-resume-report'
const uncertain = 'TOOL_TIMEOUT_OUTCOME_UNKNOWN'
const noReplay = 'GOAL_ORIGINAL_TURN_UNCONFIRMED'

const call = (id, name, args) => ({ type: 'tool_call', call: { id, name, args } })
const isCommit = (notice, type) => notice.type === 'committed' && notice.record.fact.type === type
const until = (action, timeout = 8000) => vi.waitFor(action, { timeout, interval: 20 })

async function fixture(t) {
  const scratchRoot =
    process.env.IH_GOAL_OUTCOME_TEST_ROOT ?? process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir()
  const scratch = await mkdtemp(path.join(scratchRoot, 'neo-goal-uncertain-'))
  const workspace = path.join(scratch, 'proposal')
  const home = path.join(scratch, 'state')
  const effectFile = path.join(scratch, 'synthetic-service-receipt.txt')
  const release = Promise.withResolvers()
  const producerSettled = Promise.withResolvers()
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
      const lastUser = request.messages.findLast((message) => message.role === 'user')?.content
      const round = Number(/generated goal round (\d+)/.exec(lastUser ?? '')?.[1])
      const tools = request.tools.map((tool) => tool.name)
      const results = request.messages
        .filter((message) => message.role === 'tool')
        .map((message) => message.toolCallId)
      requests.push({ round, tools, results })
      if (round === 1 && requests.length === 1) {
        if (tools.includes(mutation)) {
          yield call(mutationId, mutation, { receipt: 'fixture-only' })
          yield call(siblingId, mutation, { receipt: 'sibling-must-not-run' })
        }
      } else if (round === 2) {
        if (results.includes(reportId))
          yield { type: 'text/chunk', text: 'After reconciliation, this separate round is stopped.' }
        else
          yield call(reportId, 'report_goal_round', {
            status: 'blocked',
            reason: 'End the fixture after one explicit follow-up round.',
          })
      } else {
        throw Error('Unexpected synthetic dispatch for round ' + round)
      }
      yield { type: 'end' }
    },
  }
  const requireNative = createRequire(path.join(native, 'cli', 'package.json'))
  const runtime = {
    async load(entry) {
      if (entry === 'settings')
        return { resolveSettingsPath: () => path.join(scratch, 'synthetic-settings.json') }
      if (entry === 'provider-runtime/file')
        return {
          createFileProviderRuntime: () => ({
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
          }),
        }
      return import(pathToFileURL(requireNative.resolve('@i-harness/' + entry)).href)
    },
  }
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
              errorCode: 'TOOL_TIMEOUT_OUTCOME_UNKNOWN',
              outcomeUnknown: true,
              content: JSON.stringify({ status: 'outcome-unknown', cleanup: 'unconfirmed' }),
            }
          },
        }
      },
    },
  ]
  const openHost = () =>
    createDesktopHost({ workspace, home, runtime, propose: true, ...selection, toolPackages }, (notice) =>
      notices.push(notice),
    )
  host = await openHost()
  const request = (name, args) => host.request(name, { sessionId, ...args })
  const open = () => request('open')
  const readRun = () => request('goal-run/read')
  const latestGoal = () => request('goal/read')
  const start = async (operationId, resume) =>
    request('goal-run/start', {
      request: {
        operationId,
        expected: (await latestGoal()).ref,
        selection,
        mode: 'proposal',
        approval: 'ask-changes',
        ...(resume && { resume: { runId: resume.runId, version: resume.version } }),
      },
    })
  async function enterUncertainTurn() {
    await open()
    await request('goal/edit', {
      command: {
        type: 'create',
        actor: 'user',
        commandId: 'new-fixture-goal',
        expected: null,
        objective: 'Record the fixture receipt once.',
      },
    })
    await start('start-fixture-goal')
    const approval = await until(() => {
      expect(requests[0]?.tools).toContain(mutation)
      const item = notices.find(
        (event) => event.type === 'approval/pending' && event.item?.tool === mutation,
      )?.item
      expect(item).toBeDefined()
      return item
    })
    expect(mutations).toHaveLength(0)
    await request('approval/decide', { token: approval.token, decision: 'allow' })
    const receipt = await until(() => {
      const notice = notices.find(
        (event) => isCommit(event, 'tool/result') && event.record.fact.callId === mutationId,
      )
      expect(notice?.record.fact.errorCode).toBe(uncertain)
      expect(notices.some((event) => event.type === 'invalidated' && event.sequence > notice.sequence)).toBe(
        true,
      )
      return notice.record.fact
    })
    const view = await open()
    expect(view.unconfirmed).toMatchObject({
      inputId: receipt.inputId,
      start: receipt.start,
      tool: { name: mutation, callId: mutationId, ref: expect.stringMatching(/^ro1\./) },
    })
    const output = await request('outputs/page', {
      birth: view.birth,
      readerId: 'goal-reconciliation',
      query: { kind: 'read', ref: view.unconfirmed.tool.ref },
    })
    expect(output).toMatchObject({ kind: 'read', record: { callId: mutationId, errorCode: uncertain } })
    expect(JSON.parse(output.text)).toMatchObject({ status: 'outcome-unknown', cleanup: 'unconfirmed' })
    expect(mutations).toHaveLength(1)
    expect(mutations[0].operation.aborted).toBe(false)
    expect(requests).toHaveLength(1)
    expect(
      notices.some((event) =>
        ['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].some(
          (type) => isCommit(event, type) && event.record.fact.inputId === receipt.inputId,
        ),
      ),
    ).toBe(false)
    expect(await readFile(effectFile, 'utf8')).toBe('fixture-only\n')
    return receipt
  }
  return {
    enterUncertainTurn,
    open,
    request,
    readRun,
    start,
    notices,
    requests,
    mutations,
    async reopen() {
      await host.close()
      host = await openHost()
      return open()
    },
    async reconcile() {
      return readFile(effectFile, 'utf8')
    },
  }
}

it.skipIf(!native)(
  'blocks the live goal driver on wake when the approved mutation loses its outcome',
  async (t) => {
    const f = await fixture(t)
    const receipt = await f.enterUncertainTurn()
    await until(async () => {
      const run = await f.readRun()
      expect(f.requests).toHaveLength(1)
      expect(f.mutations).toHaveLength(1)
      expect(run).toMatchObject({ phase: 'blocked', code: noReplay, current: receipt.inputId, owned: false })
      expect(run.waitingFor ?? null).toBeNull()
    }, 1500)
  },
  20000,
)

it.skipIf(!native)(
  'acknowledges the reconciled original turn on a live host without waking a new goal round',
  async (t) => {
    const f = await fixture(t)
    const receipt = await f.enterUncertainTurn()
    expect(await f.reconcile()).toBe('fixture-only\n')
    const ack = { inputId: receipt.inputId, start: receipt.start }
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await f.request('acknowledge', ack)).toMatchObject({ status: 'interrupted' })
    }
    expect((await f.open()).unconfirmed).toBeNull()
    await until(async () =>
      expect(await f.readRun()).toMatchObject({ phase: 'blocked', owned: false, round: 1 }),
    )
    expect(f.requests).toHaveLength(1)
    expect(f.mutations.map((m) => m.callId)).toEqual([mutationId])
    expect(
      f.notices.filter((n) => isCommit(n, 'turn/interrupted') && n.record.fact.inputId === receipt.inputId),
    ).toHaveLength(1)
  },
  20000,
)

it.skipIf(!native)(
  'holds across a cold reopen and premature resume, and requires a separate resume after acknowledgement',
  async (t) => {
    const f = await fixture(t)
    const receipt = await f.enterUncertainTurn()
    const reopened = await f.reopen()
    expect(reopened.unconfirmed).toMatchObject({ inputId: receipt.inputId, start: receipt.start })
    const oldRun = await f.readRun()
    expect(oldRun).toMatchObject({ owned: false, current: receipt.inputId, round: 1 })
    await expect(f.start('premature-resume', oldRun)).rejects.toMatchObject({ code: noReplay })
    expect(f.requests).toHaveLength(1)
    expect(f.mutations).toHaveLength(1)

    expect(await f.reconcile()).toBe('fixture-only\n')
    const ack = { inputId: receipt.inputId, start: receipt.start }
    expect(await f.request('acknowledge', ack)).toMatchObject({ status: 'interrupted' })
    const acknowledged = await f.open()
    expect(acknowledged.unconfirmed).toBeNull()
    expect(f.requests).toHaveLength(1)
    expect(f.mutations).toHaveLength(1)

    const resumed = await f.start('explicit-resume-after-reconciliation', await f.readRun())
    expect(resumed.runId).toBe(oldRun.runId)
    await until(async () =>
      expect(await f.readRun()).toMatchObject({ phase: 'blocked', round: 2, code: 'GOAL_STEP_BLOCKED' }),
    )
    expect(f.requests.map((r) => r.round)).toEqual([1, 2, 2])
    expect(f.mutations.map((m) => m.callId)).toEqual([mutationId])
    expect(
      f.notices.filter((n) => isCommit(n, 'tool/request') && n.record.fact.inputId === receipt.inputId),
    ).toHaveLength(1)
  },
  30000,
)
