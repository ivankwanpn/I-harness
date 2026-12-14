import { execFileSync } from 'node:child_process'
import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGoalRunner, localWorkspace, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished, vi } from 'vitest'

const sessionId = 'ledger'
const selection = { profile: 'fixture', model: 'reader', reasoningEffort: 'high' }
const route = { selection, mode: 'read', approval: 'delegate' }
const binding = { fingerprint: 'a'.repeat(64), reviewPolicy: 4 }

async function fixture(propose = false) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-goal-route-'))
  onTestFinished(() => root.remove())
  const project = join(root.path, 'project')
  await mkdir(project)
  if (propose) {
    const git = (...args) => execFileSync('git', args, { cwd: project, windowsHide: true })
    git('init', '-q')
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@invalid.test',
      'commit',
      '--no-gpg-sign',
      '--allow-empty',
      '-qm',
      'Fixture',
    )
  }
  const options = { home: join(root.path, 'state'), runtime: process.env.IH_AUDIT_GATEWAY }
  async function open(run) {
    return withResource(await localWorkspace(project, options), async (ws) => {
      const resolve = vi.fn((choice) => ({ ...choice, ...binding }))
      const submissions = []
      const runner = createGoalRunner(ws, {
        resolve,
        submit(id, { number, inputId, text }, anchor, permit) {
          permit.check()
          submissions.push({ id, number, inputId, text, anchor })
        },
      })
      return withResource(runner, () => run({ ws, runner, resolve, submissions }))
    })
  }

  // Stop after reservation, before admission. Both the owner and workspace close before the next open.
  const original = await open(async ({ ws, runner, submissions }) => {
    const goal = await ws.goal(
      sessionId,
      {
        type: 'create',
        actor: 'user',
        commandId: 'create',
        expected: null,
        objective: '核對四月結算日。\r\n  Keep both totals.',
      },
      { propose },
    )
    await runner.start(sessionId, { ...route, operationId: 'run', expected: goal.ref })
    await vi.waitFor(() => expect(submissions).toHaveLength(1))
    return submissions[0]
  })
  return { original, open }
}

it('resumes the original reservation once after a cold reopen reorders route keys', async () => {
  const { original, open } = await fixture()
  await open(async ({ ws, runner, submissions }) => {
    const prior = await runner.inspect(sessionId)
    expect(prior).toMatchObject({ owned: false, phase: 'paused', current: original.inputId, round: 1 })
    expect(prior.anchor).toStrictEqual(original.anchor)
    expect(submissions).toHaveLength(0)
    const request = {
      ...route,
      operationId: 'resume',
      expected: (await ws.goal(sessionId)).ref,
      resume: { runId: prior.runId, version: prior.version },
    }
    await runner.start(sessionId, request)
    await vi.waitFor(() => expect(submissions).toStrictEqual([original]))
    expect(await runner.start(sessionId, request)).toMatchObject({
      runId: prior.runId,
      round: 1,
      current: original.inputId,
      owned: true,
    })
    expect(submissions).toStrictEqual([original])
  })
})

it('refuses each changed binding or grant without consuming the cold reservation', async () => {
  const { open } = await fixture(true)
  await open(async ({ ws, runner, resolve, submissions }) => {
    const prior = await runner.inspect(sessionId)
    const expected = (await ws.goal(sessionId)).ref
    for (const [field, change, resolved] of [
      ['fingerprint', {}, { fingerprint: 'b'.repeat(64) }],
      ['model', { selection: { ...selection, model: 'other' } }],
      ['profile', { selection: { ...selection, profile: null } }],
      ['effort', { selection: { ...selection, reasoningEffort: 'low' } }],
      ['missing-effort', { selection: { profile: selection.profile, model: selection.model } }],
      ['mode', { mode: 'proposal' }],
      ['approval', { approval: 'scoped' }],
      ['review-policy', {}, { reviewPolicy: 5 }],
    ]) {
      resolve.mockImplementationOnce((choice) => ({ ...choice, ...binding, ...resolved }))
      const attempt = runner.start(sessionId, {
        ...route,
        ...change,
        operationId: 'change-' + field,
        expected,
        resume: { runId: prior.runId, version: prior.version },
      })
      await expect(attempt, field).rejects.toMatchObject({ code: 'GOAL_ORIGINAL_ROUTE_REQUIRED' })
      expect(await runner.inspect(sessionId), field).toStrictEqual(prior)
      expect(submissions).toHaveLength(0)
    }
  })
})
