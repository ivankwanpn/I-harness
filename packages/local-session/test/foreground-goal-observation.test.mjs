import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGoalRunner, localWorkspace, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished, vi } from 'vitest'

const sessionId = 'foreground'
const selection = { model: 'fixture', profile: null }
const binding = { ...selection, version: 1, fingerprint: 'a'.repeat(64) }

async function reserveRound(ws) {
  const goal = await ws.goal(sessionId, {
    type: 'create',
    actor: 'user',
    commandId: 'create',
    expected: null,
    objective: 'Check the evidence.',
    budgetTokens: 100,
  })
  const reserved = Promise.withResolvers()
  const runner = createGoalRunner(ws, {
    resolve: () => binding,
    submit: (_, round, anchor, ticket) => reserved.resolve({ round, birth: anchor.birth, ticket }),
    notice(_, run) {
      if (run.phase === 'blocked') reserved.reject(Error(run.code))
    },
  })
  onTestFinished(() => runner.close())
  await runner.start(sessionId, { operationId: 'start', expected: goal.ref, selection, mode: 'read' })
  return reserved.promise
}

it.each([true, false])(
  'rechecks the current Goal ticket before a host-specific tool (revoked=%s)',
  async (revoked) => {
    const root = await mkdtempDisposable(join(tmpdir(), 'neo-goal-command-'))
    onTestFinished(() => root.remove())
    const folder = join(root.path, 'workspace')
    await mkdir(folder)
    const ws = await localWorkspace(folder, {
      home: join(root.path, 'home'),
      runtime: process.env.IH_AUDIT_GATEWAY,
    })
    onTestFinished(() => ws.close())
    const { round, ticket } = await reserveRound(ws)
    const loc = ws.location(sessionId)
    const execute = vi.fn(async () => ({ content: 'inert result' }))
    const approve = vi.fn(async () => {
      if (revoked) ticket.controller.abort()
      return 'allow'
    })
    const model = {
      binding,
      generate: vi.fn(async (req) => {
        req.onUsage({
          attempt: 1,
          usage: { inputTokens: 2, outputTokens: 1, inputTokenSemantics: 'includes-cache' },
        })
        return req.step === req.start
          ? { type: 'tools', calls: [{ name: 'host_step', id: 'chosen', argumentsJson: '{}' }] }
          : { type: 'end' }
      }),
    }
    await withResource(await loc.writer(true), async (log) => {
      await withResource(
        await loc.execute(log, model, {
          operatorTools: () => [
            {
              effect: 'execute',
              requiredApprovalPolicy: 'full-access',
              requiresLiveAdmission: false,
              definition: {
                name: 'host_step',
                description: 'A fixture with no side effects',
                inputSchema: { type: 'object' },
              },
              execute,
            },
          ],
          requestApproval: approve,
        }),
        async (actor) => {
          await actor.submit(
            round.inputId,
            round.text,
            model,
            false,
            undefined,
            undefined,
            'full-access',
            ticket,
          )
          await actor.session.settled(round.inputId)
          expect(approve).toHaveBeenCalledOnce()
          expect(execute).toHaveBeenCalledTimes(revoked ? 0 : 1)
          const receipt = actor.session.eventsAfter(0).find((r) => r.fact.type === 'tool/result')
          expect(receipt?.fact?.errorCode).toBe(revoked ? 'GOAL_RUN_INACTIVE' : undefined)
        },
      )
    })
  },
  15000,
)

it('shows both foreground attempts while an uncharged receipt still blocks the next goal step', async () => {
  const scratch = await mkdtempDisposable(join(tmpdir(), 'neo-foreground-goal-'))
  onTestFinished(() => scratch.remove())
  const workspace = join(scratch.path, 'workspace')
  const options = { home: join(scratch.path, 'state'), runtime: process.env.IH_AUDIT_GATEWAY }
  await mkdir(workspace)
  const ws = await localWorkspace(workspace, options)
  onTestFinished(() => ws.close())
  const peer = await localWorkspace(workspace, options)
  onTestFinished(() => peer.close())
  const { round, birth, ticket } = await reserveRound(ws)
  const owner = ws.goalRuns.local(sessionId, birth)
  const location = ws.location(sessionId)
  async function observe() {
    const { rows } = await peer.usageRequests(sessionId)
    const run = await peer.goalRuns.inspect(sessionId, birth)
    return { rows, owned: run.owned, usage: run.usage }
  }

  const turn = { inputId: round.inputId, purpose: 'turn' }
  const terminal = {
    ...turn,
    outcome: 'tools',
    totals: { total: 32 },
    attempts: [{ total: 12 }, { total: 20 }],
  }
  let pending, uncharged
  const write = vi.spyOn(owner, 'write')
  onTestFinished(() => write.mockRestore())
  const generate = vi.fn(async (request) => {
    if (generate.mock.calls.length > 1) throw Error('Unexpected second model step')
    request.onUsage({
      attempt: 1,
      usage: { inputTokens: 10, outputTokens: 2, inputTokenSemantics: 'includes-cache' },
    })
    if ((await request.onRetryWait(1)) === false) throw Error('Retry declined')
    pending = await observe()
    request.onUsage({
      attempt: 2,
      usage: { inputTokens: 17, outputTokens: 3, inputTokenSemantics: 'includes-cache' },
    })
    // The session receipt commits first. Interrupt only the subsequent goal write.
    write.mockImplementationOnce(async () => {
      uncharged = await observe()
      throw Error('Interrupted goal charge')
    })
    return { type: 'tools', calls: [{ id: 'check', name: 'read_goal_evidence', argumentsJson: '{}' }] }
  })
  const model = { binding, generate }
  await withResource(await location.writer(true), async (log) => {
    await withResource(await location.execute(log, model), async (actor) => {
      await actor.submit(round.inputId, round.text, model, true, undefined, undefined, undefined, ticket)
      expect(await actor.session.settled(round.inputId)).toMatchObject({
        status: 'failed',
        code: 'GOAL_USAGE_UNCONFIRMED',
      })
    })
    expect(generate).toHaveBeenCalledTimes(1)
    expect(pending).toMatchObject({
      owned: false,
      rows: [{ ...turn, outcome: 'retry-pending', totals: { total: 12 } }],
      usage: { knownTokens: 12, attempts: 1, partial: 0, missing: 1, complete: false },
    })
    expect(uncharged).toMatchObject({
      owned: false,
      rows: [terminal],
      usage: { knownTokens: 32, attempts: 2, partial: 0, missing: 1, complete: false },
    })
    expect(uncharged.rows[0].contextRetry).toBeUndefined()
    expect(await peer.goal(sessionId)).toMatchObject({ status: 'active', budgetTokens: 100, usedTokens: 0 })
    await location.goalCharges(log, owner)
  })

  expect(await observe()).toMatchObject({
    owned: false,
    rows: [terminal],
    usage: { knownTokens: 32, attempts: 2, partial: 0, missing: 0, complete: true },
  })
  expect(await peer.goal(sessionId)).toMatchObject({ usedTokens: 32 })
}, 15000)
