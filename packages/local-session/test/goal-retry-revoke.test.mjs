import { once } from 'node:events'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGoalRunner, localWorkspace, selectModel } from '@ih-neo/local-session'
import { expect, it, onTestFinished } from 'vitest'
import { openRuntime } from '../src/runtime-modules.mjs'

const sessionId = 'main'
const selection = { profile: 'fixture', model: 'probe' }
const reviewUsage = { inputTokens: 10, outputTokens: 2, inputTokenSemantics: 'includes-cache' }
const review = 'start_readonly_review'

async function runReview(edit) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-goal-retry-'))
  onTestFinished(() => root.remove())
  const project = join(root.path, 'project')
  await mkdir(project)
  await writeFile(join(project, 'note.txt'), 'April ends on day 30.')
  const waiting = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const parent = Promise.withResolvers()
  const requests = []
  async function* stream({ tools, signal }) {
    if (tools.length) {
      yield { type: 'usage', usage: { ...reviewUsage, inputTokens: 18 } }
      if (!tools.some((t) => t.name === review)) {
        yield {
          type: 'tool_call',
          call: { id: 'menu', name: 'find_tools', args: { names: [review, 'read_session_goal'] } },
        }
      } else {
        yield {
          type: 'tool_call',
          call: {
            id: 'child',
            name: review,
            args: { selection, brief: 'Check the closing date.', files: ['note.txt'] },
          },
        }
        // Keep the parent turn live at a separate approval while the review is running.
        yield { type: 'tool_call', call: { id: 'hold', name: 'read_session_goal', args: {} } }
      }
    } else {
      requests.push(1)
      yield { type: 'usage', usage: reviewUsage }
      yield { type: 'retry', retry: { phase: 'waiting' } }
      // The adapter only pulls again after the host has confirmed the failed attempt.
      waiting.resolve()
      await resume.promise
      yield { type: 'retry', retry: { phase: 'attempting' } }
      signal.throwIfAborted()
      requests.push(2)
      yield { type: 'usage', usage: reviewUsage }
      yield { type: 'text/chunk', text: 'April 30 confirmed.' }
    }
    yield { type: 'end' }
  }

  const native = await openRuntime(process.env.IH_AUDIT_GATEWAY)
  onTestFinished(() => native.close())
  const binding = {
    providerId: selection.profile,
    modelId: selection.model,
    protocol: 'openai-compatible',
    contextMetadata: { identityCoverage: 'complete', bindingConfigFingerprint: 'a'.repeat(64) },
    client: { stream },
  }
  const runtime = {
    load(entry) {
      if (entry === 'settings') return { resolveSettingsPath: () => join(root.path, 'settings.json') }
      if (entry === 'provider-runtime/file')
        return {
          createFileProviderRuntime: () => ({ resolveModel: () => ({ status: 'ready', binding }) }),
        }
      return native(entry)
    },
  }
  const ws = await localWorkspace(project, { home: join(root.path, 'state'), runtime })
  onTestFinished(() => ws.close())
  const goal = await ws.goal(sessionId, {
    type: 'create',
    actor: 'user',
    commandId: 'create',
    expected: null,
    objective: 'Verify the closing date of April.',
    budgetTokens: 100,
  })
  const jobs = ws.backgroundJobs((job) => {
    if (job.status === 'failed' || job.status === 'unconfirmed') waiting.reject(Error(job.code))
  })
  onTestFinished(() => jobs.close())
  const client = await selectModel(ws.load, selection)
  const loc = ws.location(sessionId)
  const log = await loc.writer(true)
  onTestFinished(() => log.close())
  const actor = await loc.execute(log, client, {
    backgroundJobs: jobs,
    async requestApproval(call, ctx) {
      if (call.name === 'read_session_goal') {
        parent.resolve(ctx)
        await once(ctx.signal, 'abort')
        return 'deny'
      }
      return ['find_tools', review].includes(call.name) ? 'allow' : 'deny'
    },
  })
  onTestFinished(() => actor.close())
  const runner = createGoalRunner(ws, {
    jobs,
    resolve: () => client.binding,
    submit(id, round, anchor, ticket) {
      return actor.submit(
        round.inputId, round.text, client, true, undefined, undefined, anchor.approval, ticket,
      )
    },
    cancelOwned: (id, inputId) => actor.session.cancel(inputId),
    notice(id, run) {
      if (run.phase === 'blocked') parent.reject(Error(run.code))
    },
  })
  onTestFinished(() => runner.close())
  onTestFinished(() => resume.resolve())
  await runner.start(sessionId, {
    operationId: 'run',
    expected: goal.ref,
    selection,
    mode: 'read',
    approval: 'ask-all',
  })
  const [ctx] = await Promise.all([parent.promise, waiting.promise])
  const [job] = await jobs.list(sessionId)
  expect(job).toMatchObject({
    trigger: 'approved-tool',
    kind: 'review',
    parentCall: { inputId: ctx.inputId, callId: 'child' },
    usagePending: true,
  })
  const pending = await jobs.get(sessionId, job.id)
  expect(pending.retryUsage.attempts).toEqual([reviewUsage])
  const current = await ws.goal(sessionId)
  expect(current).toMatchObject({ status: 'active', usedTokens: 40, budgetTokens: 100 })
  expect(requests).toEqual([1])
  expect(ctx.signal.aborted).toBe(false)
  if (edit) {
    const command = { ...edit, actor: 'user', commandId: 'revoke', expected: current.ref }
    const changed = await runner.edit(sessionId, command, () => ws.goal(sessionId, command))
    expect(changed.status).toBe(edit.type === 'pause' ? 'paused' : 'budget-exhausted')
    expect(ctx.signal.aborted).toBe(true)
  }
  resume.resolve()
  const settled = await jobs.join(sessionId, job.id)
  if (!edit) await runner.stop(sessionId, 'run')
  return { requests, settled, goal: await ws.goal(sessionId) }
}

it.each([
  ['pauses the goal', { type: 'pause' }],
  ['lowers the budget to the 40 tokens already spent', { type: 'change', budgetTokens: 40 }],
])('does not dispatch a second approved review request when the user %s during backoff', async (_, edit) => {
  const { requests, settled, goal } = await runReview(edit)
  expect({ requests, usedTokens: goal.usedTokens }).toEqual({ requests: [1], usedTokens: 52 })
  expect(['failed', 'stopped']).toContain(settled.status)
  if (settled.status === 'failed') expect(settled.code).toBe('MODEL_RETRY_DECLINED')
  expect(settled.usageReceipt.outcome).toBe(settled.status)
  expect(settled.usageReceipt.attempts).toEqual([reviewUsage])
})

it('retries the approved review exactly once while the goal still has budget', async () => {
  const { requests, settled, goal } = await runReview()
  expect({ requests, usedTokens: goal.usedTokens }).toEqual({ requests: [1, 2], usedTokens: 64 })
  expect(settled.status).toBe('completed')
  expect(settled.usageReceipt.outcome).toBe('end')
  expect(settled.usageReceipt.attempts).toEqual([reviewUsage, reviewUsage])
})
