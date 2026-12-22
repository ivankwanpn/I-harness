import { it, expect, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '@ih-neo/test-support'
const runtime = process.env.IH_AUDIT_GATEWAY
const reqId = 'run-april',
  selection = { profile: null, model: 'fixture' },
  sessionId = 'main'
const u = {
  prompt_tokens: 100,
  prompt_tokens_details: { cached_tokens: 30 },
  completion_tokens: 10,
  total_tokens: 110,
}
async function setup(handler, { propose = false, usage = () => u } = {}) {
  const dir = await fs.mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-goal-driver-')),
    workspace = path.join(dir, 'books'),
    home = path.join(dir, 'state')
  await fs.mkdir(workspace)
  await fs.writeFile(path.join(workspace, 'calendar.txt'), 'The April books close on day 30.\n')
  if (propose) {
    const git = (...a) => execFileSync('git', a, { cwd: workspace, windowsHide: true })
    git('init', '-q')
    git('add', '.')
    git('-c', 'user.name=Neo QA', '-c', 'user.email=fixture@invalid.test', 'commit', '-qm', 'calendar')
  }
  const packets = [],
    events = []
  const peer = await startLocalModels({
    usage,
    async handleTool(v) {
      const user = v.body.messages?.findLast((m) => m.role === 'user')?.content ?? ''
      const judge = v.body.messages?.some(
        (m) => m.role === 'system' && m.content.includes('independently check progress'),
      )
      const round = /generated goal round (\d+)/.exec(user)?.[1]
      const entry = {
        user,
        round: round ? Number(round) : null,
        judge,
        result: v.result,
        offered: v.offered,
        body: v.body,
      }
      packets.push(entry)
      return handler(entry)
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  const config = { workspace, home, runtime, propose },
    open = () => createDesktopHost(config, (e) => events.push(e))
  let host = await open()
  const rpc = (k, p = {}) => host.request(k, { sessionId, ...p })
  const poll = async (phase) =>
    vi.waitFor(
      async () => {
        const state = await rpc('goal-run/read')
        expect(
          state?.phase,
          JSON.stringify({
            phase: state?.phase,
            code: state?.code,
            reason: state?.reason,
            packets: packets.map((p) => (p.judge ? 'judge' : p.round)),
          }),
        ).toBe(phase)
        return state
      },
      { timeout: 10000, interval: 25 },
    )
  return {
    workspace,
    home,
    peer,
    packets,
    events,
    rpc,
    poll,
    other: open,
    async create(extra = {}) {
      await rpc('open')
      return rpc('goal/edit', {
        command: {
          type: 'create',
          actor: 'user',
          commandId: 'goal-april',
          expected: null,
          objective: 'Give the operator the confirmed month-end date.',
          ...extra,
        },
      })
    },
    start: (goal, extra = {}) =>
      rpc('goal-run/start', {
        request: {
          operationId: reqId,
          expected: goal.ref,
          selection,
          mode: 'read',
          approval: 'scoped',
          ...extra,
        },
      }),
    async suspend() {
      await host.close()
    },
    async reopen() {
      await host.close()
      host = await open()
      await rpc('open')
    },
    async close() {
      try {
        await host.close()
      } finally {
        await peer.close()
        vi.unstubAllEnvs()
      }
    },
  }
}
const report = (args) => ({ tool: 'report_goal_round', id: 'progress', args })
it.skipIf(!runtime).each(['steer', 'queue'])(
  'answers a %s hold after report_goal_round without dispatching a stale plan',
  async mode => {
    const instruction = '先不要繼續，告訴我進度'
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const f = await setup(async packet => {
      if (packet.user === instruction) return { text: 'Progress reported.' }
      if (packet.round === 1 && !packet.result)
        return report({ status: 'continue', reason: 'Source located.', nextAction: 'Read the remaining files.' })
      if (packet.round === 1 && packet.result?.id === 'progress') {
        entered.resolve()
        await release.promise
        return { text: 'Source located.' }
      }
      return { text: 'Unexpected follow-up.' }
    })
    try {
      await f.start(await f.create())
      await entered.promise
      const { birth, live } = await f.rpc('open')
      const ask = () => mode === 'steer'
        ? f.rpc('steer', { attemptBirth: birth, ifStartedAt: live.start, steerId: 'hold', text: instruction })
        : f.rpc('submit', { attemptBirth: birth, inputId: 'hold', mode: 'read', selection, text: instruction })
      await ask()
      await ask()
      release.resolve()
      const expected = mode === 'steer' ? live.inputId : 'hold'
      await vi.waitFor(() => {
        const replies = f.events.filter(e => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === expected)
        expect(replies.map(e => e.record.fact.answer)).toEqual(['Progress reported.'])
      }, { timeout: 10000 })
      const state = await f.poll('paused')
      expect(state).toMatchObject({ code: 'GOAL_USER_REDIRECTED', round: 1, current: null })
      expect(state.usage.attempts).toBe(mode === 'steer' ? 3 : 2)
      expect(f.packets.filter(p => p.user === instruction)).toHaveLength(1)
      expect(f.packets.filter(p => p.judge || p.round > 1)).toEqual([])
      expect(f.packets).toHaveLength(3)
      await f.reopen()
      expect(await f.rpc('goal-run/read')).toMatchObject({ phase: 'paused', round: 1, owned: false })
      expect(f.packets).toHaveLength(3)
    } finally {
      release.resolve()
      await f.close()
    }
  }, 30000,
)

it.skipIf(!runtime)('clears an active goal, preserves its conversation and starts a fresh goal after reopening', async () => {
  const gate = Promise.withResolvers()
  const f = await setup(async () => { await gate.promise; return { text: 'Late answer' } })
  try {
    const first = await f.create()
    await f.start(first)
    await vi.waitFor(() => expect(f.packets).toHaveLength(1))
    const command = { type: 'clear', commandId: 'remove-april', expected: first.ref, actor: 'user' }
    expect(await f.rpc('goal/edit', { command })).toBeNull()
    gate.resolve()
    const stopped = await f.rpc('goal-run/read')
    expect(stopped).toMatchObject({ owned: false, phase: 'paused', activeSince: null })
    expect(stopped.elapsedMs).toBeGreaterThan(0)
    await f.reopen()
    expect(await f.rpc('goal/read')).toBeNull()
    expect((await f.rpc('goal-run/read')).elapsedMs).toBe(stopped.elapsedMs)
    expect((await f.rpc('open')).inputCount).toBe(1)
    const next = await f.create({ commandId: 'new-goal' })
    expect(next.ref.revision).toBe(3)
    await f.rpc('goal/edit', { command })
    expect((await f.rpc('goal/read')).ref.id).toBe('new-goal')
    expect(f.packets).toHaveLength(1)
  } finally {
    gate.resolve()
    await f.close()
  }
}, 20000)

it.skipIf(!runtime)(
  'waits on the original live child, allows ordinary dialogue, then consumes its receipt exactly once',
  async () => {
    const gate = Promise.withResolvers(),
      entered = Promise.withResolvers()
    let jobId,
      judged = 0
    const f = await setup(
      async (p) => {
        if (p.body.model === 'helper') {
          entered.resolve()
          await gate.promise
          return { text: 'Checked the April close date independently.' }
        }
        if (p.user === 'Can we still talk?') return { text: 'The background review is still running.' }
        if (p.judge) {
          judged++
          expect(JSON.parse(p.user).evidence.some((e) => e.id === 'job:' + jobId && e.usable)).toBe(true)
          return {
            text: JSON.stringify({
              status: 'complete',
              reason: 'The named review finished and the response gives the date.',
              evidence: ['job:' + jobId, 'answer'],
            }),
          }
        }
        if (p.result?.id === 'progress')
          return { text: p.round === 1 ? 'Background review requested.' : 'Confirmed April 30.' }
        if (p.round === 1 && !p.result)
          return { tool: 'tool_search', id: 'menu', args: { names: ['start_readonly_review'] } }
        if (p.result?.id === 'menu')
          return {
            tool: 'start_readonly_review',
            id: 'child',
            args: {
              selection: { profile: null, model: 'helper' },
              brief: 'Read the selected month-end note.',
              files: ['calendar.txt'],
            },
          }
        if (p.result?.id === 'child') {
          jobId = JSON.parse(p.result.content).id
          return report({
            status: 'wait',
            reason: 'Wait for the selected reviewer.',
            nextAction: 'Give the operator the date from the reviewer.',
            jobIds: [jobId],
          })
        }
        return report({
          status: 'complete',
          reason: 'Review finished.',
          evidence: ['job:' + jobId, 'answer'],
        })
      },
      { propose: true },
    )
    try {
      const g = await f.create()
      await f.start(g, { mode: 'proposal', approval: 'ask-changes' })
      await vi.waitFor(
        () =>
          expect(
            f.events.some((e) => e.type === 'approval/pending' && e.item?.tool === 'start_readonly_review'),
          ).toBe(true),
        { timeout: 8000 },
      )
      const item = f.events.find(
        (e) => e.type === 'approval/pending' && e.item?.tool === 'start_readonly_review',
      ).item
      await f.rpc('approval/decide', { token: item.token, decision: 'allow' })
      await entered.promise
      const waiting = await f.poll('waiting')
      const pendingUsage = await f.rpc('usage/requests', { purpose: 'review' })
      expect(pendingUsage.unconfirmedJobs).toBe(1)
      expect(waiting.wait).toEqual([jobId])
      await f.rpc('submit', {
        inputId: 'human-with-job',
        text: 'Can we still talk?',
        mode: 'read',
        selection,
      })
      await vi.waitFor(() =>
        expect(
          f.events.some(
            (e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === 'human-with-job',
          ),
        ).toBe(true),
      )
      expect((await f.rpc('goal-run/read')).round).toBe(1)
      gate.resolve()
      const done = await f.poll('complete')
      expect(done.round).toBe(2)
      expect(judged).toBe(1)
      expect(done.usage.attempts).toBe(f.packets.length - 1)
      const reviewUsage = await f.rpc('usage/requests', { purpose: 'review' })
      expect(reviewUsage.unconfirmedJobs).toBe(0)
      expect(reviewUsage.rows.map((r) => r.origin).sort()).toEqual(['approved-tool', 'goal-review'])
      expect(
        reviewUsage.rows.every((r) => r.attempts.length === 1 && r.recordedAt && r.inputComparison),
      ).toBe(true)
      expect(f.packets.filter((p) => p.body.model === 'helper')).toHaveLength(1)
    } finally {
      gate.resolve()
      await f.close()
    }
  },
  30000,
)
it.skipIf(!runtime)(
  'stops during independent review without applying the late verdict or starting another goal round',
  async () => {
    const gate = Promise.withResolvers(),
      entered = Promise.withResolvers()
    const f = await setup(async (p) => {
      if (p.judge) {
        entered.resolve()
        await gate.promise
        return { text: JSON.stringify({ status: 'complete', reason: 'Late review', evidence: ['answer'] }) }
      }
      if (p.result) return { text: 'April 30.' }
      return report({ status: 'complete', reason: 'Delivered', evidence: ['answer'] })
    })
    try {
      const g = await f.create()
      await f.start(g)
      await entered.promise
      expect((await f.rpc('goal-run/read')).phase).toBe('verifying')
      const p = f.rpc('goal-run/pause', { runId: reqId })
      const stopped = await p
      gate.resolve()
      expect(stopped).toMatchObject({ phase: 'paused', owned: false })
      expect((await f.rpc('goal/read')).status).toBe('active')
      const count = f.packets.length
      await f.reopen()
      expect((await f.rpc('goal-run/read')).phase).toBe('paused')
      expect(f.packets.length).toBe(count)
    } finally {
      gate.resolve()
      await f.close()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'blocks fabricated evidence and repeated non-progress without limiting productive round count',
  async () => {
    const f = await setup((p) =>
      p.result
        ? { text: 'No new evidence yet.' }
        : report({
            status: 'continue',
            reason: 'Needs more progress',
            nextAction: 'Review the same line in the original ledger.',
          }),
    )
    try {
      const g = await f.create()
      await f.start(g)
      const end = await f.poll('blocked')
      expect(end.round).toBe(3)
      expect(end.progress.repeat).toBe(3)
      expect(f.packets).toHaveLength(6)
    } finally {
      await f.close()
    }
    const bad = await setup((p) =>
      p.result
        ? { text: 'I say it passed.' }
        : report({ status: 'complete', reason: 'A test supposedly passed.', evidence: ['made-up-proof'] }),
    )
    try {
      const g = await bad.create()
      await bad.start(g)
      expect((await bad.poll('blocked')).code).toBe('GOAL_STEP_BLOCKED')
      expect(bad.packets.some((p) => p.judge)).toBe(false)
      expect((await bad.rpc('goal/read')).status).toBe('active')
    } finally {
      await bad.close()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'never converts missing output usage into available budget',
  async () => {
    const f = await setup(
      (p) =>
        p.result
          ? { text: 'Some progress.' }
          : report({
              status: 'continue',
              reason: 'Read first date.',
              nextAction: 'Check the following section.',
            }),
      { usage: () => ({ prompt_tokens: 100 }) },
    )
    try {
      const g = await f.create({ budgetTokens: 500 })
      await f.start(g)
      const end = await f.poll('blocked')
      expect(end.code).toBe('GOAL_USAGE_UNCONFIRMED')
      expect(end.usage.partial).toBeGreaterThan(0)
      expect(f.packets).toHaveLength(1)
    } finally {
      await f.close()
    }
  },
  15000,
)
it.skipIf(!runtime)(
  'continues in the original session and independently checks delivered evidence before completing; a lost start reply is free to recover',
  async () => {
    const f = await setup((p) => {
      if (p.judge) {
        const data = JSON.parse(p.user)
        expect(data.finalAnswer).toContain('April 30')
        expect(p.offered).toEqual([])
        return {
          text: JSON.stringify({
            status: 'complete',
            reason: 'The requested date appears in the answer and matches the observed April ledger.',
            evidence: ['answer'],
          }),
        }
      }
      if (p.result?.id === 'progress')
        return {
          text:
            p.round === 1 ? 'The calendar source was located.' : 'The confirmed closing date is April 30.',
        }
      if (p.round === 1 && !p.result)
        return { tool: 'read_file', id: 'calendar', args: { path: 'calendar.txt' } }
      if (p.round === 1)
        return report({
          status: 'continue',
          reason: 'Read the month-end source.',
          nextAction: 'Deliver the confirmed April closing date.',
        })
      return report({
        status: 'complete',
        reason: 'The answer supplies the requested date.',
        evidence: ['answer'],
      })
    })
    try {
      const goal = await f.create()
      expect(f.packets).toEqual([])
      expect(await f.rpc('goal-run/read')).toBeNull()
      const started = await f.start(goal)
      expect(started.runId).toBe(reqId)
      const done = await f.poll('complete')
      expect(done.round).toBe(2)
      expect(f.packets.filter((p) => p.judge)).toHaveLength(1)
      for (const p of f.packets.filter((p) => !p.judge)) expect(p.offered).toContain('report_goal_round')
      const current = await f.rpc('goal/read')
      expect(current.status).toBe('complete')
      expect(current.completion.actor).toBe('host')
      expect(current.usedTokens).toBe(f.packets.length * 110)
      expect(done.usage).toMatchObject({ attempts: f.packets.length, partial: 0, missing: 0 })
      const calls = f.packets.length
      await f.reopen()
      expect((await f.start(goal)).phase).toBe('complete')
      expect(f.packets).toHaveLength(calls)
    } finally {
      await f.close()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'stops before the next paid model step when the optional budget is reached',
  async () => {
    const f = await setup(() => ({ tool: 'read_file', id: 'date', args: { path: 'calendar.txt' } }))
    try {
      const g = await f.create({ budgetTokens: 100 })
      await f.start(g)
      await f.poll('budget-exhausted')
      const state = await f.rpc('goal/read')
      expect(state).toMatchObject({ usedTokens: 110, budgetTokens: 100, status: 'budget-exhausted' })
      expect(f.packets).toHaveLength(1)
    } finally {
      await f.close()
    }
  },
  15000,
)
it.skipIf(!runtime)(
  'holds an actual foreground request; a user input precedes the next automatic round and never receives goal controls',
  async () => {
    const gate = Promise.withResolvers(),
      entered = Promise.withResolvers()
    const f = await setup(async (p) => {
      if (p.user === 'Use the alternate ledger') {
        expect(p.offered).not.toContain('report_goal_round')
        return { text: 'Operator message processed.' }
      }
      if (p.result?.id === 'progress') return { text: 'Progress saved.' }
      if (p.round === 1) {
        entered.resolve()
        await gate.promise
        return report({
          status: 'continue',
          reason: 'Step reached',
          nextAction: 'Compare the selected monthly ledger.',
        })
      }
      return report({ status: 'blocked', reason: 'The account owner must select the current fiscal year.' })
    })
    try {
      const g = await f.create()
      await f.start(g)
      await entered.promise
      await f.rpc('submit', { inputId: 'human', text: 'Use the alternate ledger', mode: 'read', selection })
      gate.resolve()
      const state = await f.poll('blocked')
      expect(state.round).toBe(2)
      expect(f.packets.findIndex((p) => p.user === 'Use the alternate ledger')).toBeLessThan(
        f.packets.findIndex((p) => p.round === 2),
      )
      expect(f.packets.filter((p) => p.judge)).toHaveLength(0)
      expect(state.usage.attempts).toBe(f.packets.length - 1)
    } finally {
      gate.resolve()
      await f.close()
    }
  },
  25000,
)
it.skipIf(!runtime)(
  'delegated goal metadata stays local while the selected file and ask-all reporting keep their human gates',
  async () => {
    const f = await setup((p) => {
      if (!p.result) return { tool: 'read_goal_evidence', id: 'facts', args: {} }
      if (p.result.id === 'facts')
        return { tool: 'tool_search', id: 'catalog', args: { names: ['ask_user_questions'] } }
      if (p.result.id === 'catalog') return { tool: 'read_file', id: 'date', args: { path: 'calendar.txt' } }
      if (p.result.id === 'date')
        return report({ status: 'blocked', reason: 'The operator declined the file read.' })
      return { text: 'Waiting for the operator.' }
    })
    try {
      const g = await f.create()
      await f.start(g, { approval: 'delegate' })
      await vi.waitFor(
        () =>
          expect(
            f.events.find((e) => e.type === 'approval/pending' && e.item?.tool === 'read_file'),
          ).toBeTruthy(),
        { timeout: 8000 },
      )
      const card = f.events.find((e) => e.type === 'approval/pending' && e.item?.tool === 'read_file').item
      await f.rpc('approval/decide', { token: card.token, decision: 'deny' })
      await f.poll('blocked')
      const cards = f.events.filter((e) => e.type === 'approval/pending' && e.item).map((e) => e.item.tool)
      expect(cards).toEqual(['read_file'])
      expect(f.packets.filter((p) => p.judge)).toHaveLength(0)
    } finally {
      await f.close()
    }
    const a = await setup((p) =>
      p.result
        ? { text: 'Stopped.' }
        : report({ status: 'blocked', reason: 'The operator needs to supply the target date.' }),
    )
    try {
      const g = await a.create()
      await a.start(g, { approval: 'ask-all' })
      await vi.waitFor(
        () =>
          expect(
            a.events.some((e) => e.type === 'approval/pending' && e.item?.tool === 'report_goal_round'),
          ).toBe(true),
        { timeout: 8000 },
      )
      await a.rpc('approval/decide', {
        token: a.events.find((e) => e.type === 'approval/pending' && e.item).item.token,
        decision: 'allow',
      })
      expect((await a.poll('blocked')).round).toBe(1)
    } finally {
      await a.close()
    }
  },
  30000,
)
it.skipIf(!runtime)(
  'admits twelve productive rounds and stops three different suggestions with no delivered work',
  async () => {
    const n = 12,
      f = await setup((p) => {
        if (p.judge)
          return {
            text: JSON.stringify({
              status: 'complete',
              reason: 'The final answer delivers the last verified date.',
              evidence: ['answer'],
            }),
          }
        if (!p.result) return { tool: 'read_file', id: 'sheet', args: { path: 'month-' + p.round + '.txt' } }
        if (p.result.id === 'sheet')
          return p.round === n
            ? report({ status: 'complete', reason: 'All monthly receipts were read.', evidence: ['answer'] })
            : report({
                status: 'continue',
                reason: 'One more monthly receipt has been read.',
                nextAction: 'Read the receipt for month ' + (p.round + 1) + '.',
              })
        return {
          text: p.round === n ? 'The final ledger closes December 31.' : 'Read month ' + p.round + '.',
        }
      })
    try {
      for (let i = 1; i <= n; i++)
        await fs.writeFile(path.join(f.workspace, 'month-' + i + '.txt'), 'Confirmed month ' + i + '.')
      const g = await f.create()
      await f.start(g)
      await vi.waitFor(async () => expect((await f.rpc('goal-run/read'))?.phase).toBe('complete'), {
        timeout: 35000,
        interval: 80,
      })
      expect((await f.rpc('goal-run/read')).round).toBe(n)
      expect(f.packets.filter((p) => p.judge)).toHaveLength(1)
    } finally {
      await f.close()
    }
    const stalled = await setup((p) =>
      p.result
        ? { text: 'Planning round ' + p.round }
        : report({
            status: 'continue',
            reason: 'Planning a lookup.',
            nextAction: 'Inspect the unverified row ' + p.round + '.',
          }),
    )
    try {
      await stalled.start(await stalled.create())
      const s = await stalled.poll('blocked')
      expect(s.round).toBe(3)
      expect(s.progress.noEvidence).toBe(3)
    } finally {
      await stalled.close()
    }
  },
  60000,
)
it.skipIf(!runtime)(
  'refuses a newly approved child dispatch when the preceding actual goal calls used the budget',
  async () => {
    const f = await setup(
      (p) =>
        !p.result
          ? { tool: 'tool_search', id: 'menu', args: { names: ['start_readonly_review'] } }
          : {
              tool: 'start_readonly_review',
              id: 'child',
              args: {
                selection: { profile: null, model: 'helper' },
                brief: 'Confirm the April receipt.',
                files: ['calendar.txt'],
              },
            },
      { propose: true },
    )
    try {
      const g = await f.create({ budgetTokens: 200 })
      await f.start(g, { mode: 'proposal', approval: 'ask-changes' })
      await vi.waitFor(
        () =>
          expect(
            f.events.find((e) => e.type === 'approval/pending' && e.item?.tool === 'start_readonly_review'),
          ).toBeTruthy(),
        { timeout: 8000 },
      )
      await f.rpc('approval/decide', {
        token: f.events.find((e) => e.type === 'approval/pending' && e.item).item.token,
        decision: 'allow',
      })
      const state = await f.poll('budget-exhausted')
      expect(state.usage.knownTokens).toBe(220)
      expect(f.packets.some((p) => p.body.model === 'helper')).toBe(false)
    } finally {
      await f.close()
    }
  },
  18000,
)
it.skipIf(!runtime)(
  'recovers the committed domain verdict when the final run receipt is absent, without rewriting either log or recontacting the model',
  async () => {
    const f = await setup((p) =>
      p.judge
        ? {
            text: JSON.stringify({
              status: 'complete',
              reason: 'The answer states the month-end date.',
              evidence: ['answer'],
            }),
          }
        : p.result
          ? { text: 'The date is April 30.' }
          : report({ status: 'complete', reason: 'The date was delivered.', evidence: ['answer'] }),
    )
    try {
      const g = await f.create()
      await f.start(g)
      await f.poll('complete')
      const count = f.packets.length
      await f.suspend()
      const runRoot = path.join(f.home, 'goal-runs'),
        file = path.join(
          runRoot,
          (await fs.readdir(runRoot, { recursive: true })).find((p) => p.endsWith('session.v15.jsonl')),
        )
      const rows = (await fs.readFile(file, 'utf8')).trimEnd().split('\n')
      expect(JSON.parse(rows.pop()).ops[0].patch.goalRun.phase).toBe('complete')
      expect(JSON.parse(rows.at(-1)).ops[0].patch.goalRun.completion.commandId).toBeTruthy()
      const prefix = rows.join('\n') + '\n'
      await fs.writeFile(file, prefix)
      const replay = await createDesktopHost({ workspace: f.workspace, home: f.home, runtime }, () => {})
      try {
        const req = (k, p = {}) => replay.request(k, { sessionId, ...p })
        expect((await req('open')).goalRun).toMatchObject({ phase: 'complete', reconciled: true })
        expect(
          await req('goal-run/start', {
            request: { operationId: reqId, expected: g.ref, selection, mode: 'read', approval: 'scoped' },
          }),
        ).toMatchObject({ phase: 'complete', reconciled: true })
        expect((await req('goal/read')).completion.actor).toBe('host')
        expect(await fs.readFile(file, 'utf8')).toBe(prefix)
        expect(f.packets).toHaveLength(count)
      } finally {
        await replay.close()
      }
    } finally {
      await f.close()
    }
  },
  18000,
)
