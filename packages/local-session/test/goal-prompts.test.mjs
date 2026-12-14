import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGoalRunner, localWorkspace, withResource } from '@ih-neo/local-session'
import { goalRoundInputId } from '@ih-neo/session-goal'
import { expect, it, onTestFinished } from 'vitest'
import { goalRoundTools } from '../src/goal-round-evidence.mjs'
import { scopedReviewPrompt } from '../src/scoped-review.mjs'

const sessionId = 'ledger'
const selection = { profile: null, model: 'fixture' }
const objective = '核對四月結算日。\r\n  保留「原文」與空格。'
const nextAction = 'Read the April entry.\n  Compare both totals.'

it('keeps the title, sends each field once and preserves legacy input through dispatch and replay', async () => {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-goal-prompts-'))
  onTestFinished(() => root.remove())
  const project = join(root.path, 'project')
  await mkdir(project)
  const options = { home: join(root.path, 'state'), runtime: process.env.IH_AUDIT_GATEWAY }
  const ws = await localWorkspace(project, options)
  onTestFinished(() => ws.close())
  const goal = await ws.goal(sessionId, {
    type: 'create',
    actor: 'user',
    commandId: 'create',
    expected: null,
    objective,
  })
  let pending = Promise.withResolvers()
  const runner = createGoalRunner(ws, {
    resolve: () => ({ ...selection, fingerprint: 'a'.repeat(64) }),
    submit: (_, { number, inputId, text }, { birth }) => pending.resolve({ number, inputId, text, birth }),
    notice(_, state) {
      if (state.phase === 'blocked') pending.reject(Error(state.code))
    },
  })
  onTestFinished(() => runner.close())
  await runner.start(sessionId, { operationId: 'run', expected: goal.ref, selection, mode: 'read' })
  const first = await pending.promise
  expect(first.text.startsWith('目標工作 · ' + objective + '\n')).toBe(true)
  expect(first.text).toContain('I-Harness generated goal round 1.')
  expect(first.text).toContain('existing permissions')
  expect(first.text).toContain('report_goal_round')
  expect(first.text).toContain('continue, give a concrete nextAction')
  expect(first.text).toMatch(/wait.*owned jobIds.*nextAction on success/)
  expect(first.text).toContain('If blocked, say why')
  expect(first.text).toMatch(/complete.*evidence.*every requirement/)
  expect(first.text).toMatch(/test pass.*successful final receipt/)
  expect(first.text).toMatch(/citations.*modelContext\.goalEvidence\.id.*exact file quote.*zero-based hit index/)
  expect(first.text).toMatch(/read_goal_evidence.*"answer" only.*deliverable/)
  expect(first.text).toMatch(/user's language.*truncation.*unverified/)

  const { birth } = first
  const run = { runId: 'run', goalId: goal.ref.id }
  const owner = ws.goalRuns.local(sessionId, birth)
  async function advance(round, reserved) {
    await owner.write(() => ({ type: 'phase', ...run, round, phase: 'ready', clear: true, nextAction }))
    if (reserved) await owner.write(() => ({ type: 'reserve', ...run, round: reserved }))
    pending = Promise.withResolvers()
    runner.wake(sessionId)
    return pending.promise
  }
  const second = await advance(1)
  expect(second.text).toContain('I-Harness generated goal round 2.')
  expect(second.text.startsWith('目標工作 · ' + nextAction + '\n')).toBe(true)
  expect(second.text.match(/Read the April entry\./g)).toHaveLength(1)
  for (const { text } of [first, second]) {
    expect(text).toContain(objective)
    expect(text.match(/核對四月結算日。/g)).toHaveLength(1)
  }

  // A previously reserved input is bound to the original text, even before admission.
  const legacy = {
    number: 3,
    inputId: goalRoundInputId({ ...run, birth, round: 3 }),
    text:
      '目標工作 · Read the April entry.\nI-Harness generated goal round 3.\nObjective: ' +
      objective +
      '\nNext concrete action: ' +
      nextAction,
  }
  expect(await advance(2, legacy)).toEqual({ ...legacy, birth })
  await runner.close()
  await withResource(await localWorkspace(project, options), async (peer) => {
    const replay = await peer.goalRuns.read(sessionId, birth, ({ state, rounds }) => {
      const { number, inputId, text } = rounds.get(state.current)
      return { number, inputId, text, birth: state.birth }
    })
    expect(replay).toEqual({ ...legacy, birth })
  })
})

it('keeps goal evidence guidance scoped to the admitted round and records the same report', async () => {
  const inputId = 'goal-round:' + '7'.repeat(64)
  const scope = { sessionId, inputId, owner: { permit: { inputId } }, ensure: () => true }
  expect(goalRoundTools({ ...scope, inputId: 'ordinary' })).toEqual([])
  const [report, read] = goalRoundTools(scope)
  expect(report.definition).toMatchObject({
    name: 'report_goal_round',
    inputSchema: { required: ['status', 'reason'], additionalProperties: false },
  })
  expect(read.definition.name).toBe('read_goal_evidence')
  const { citations } = report.definition.inputSchema.properties
  expect(citations.description).toMatch(/quote.*offset and bytes.*index.*"answer" in evidence only/)
  expect(citations.items).toEqual(read.definition.inputSchema.properties.citation)
  expect(citations.items.required).toEqual(['id'])
  expect(citations.items.properties).toMatchObject({
    id: { description: expect.stringContaining('modelContext.goalEvidence.id') },
    quote: { description: expect.stringContaining('including whitespace') },
    index: { minimum: 0, description: expect.stringContaining('Zero-based') },
    offset: { minimum: 0, description: expect.stringContaining('Absolute UTF-8 byte offset') },
    bytes: { minimum: 1, maximum: 8192 },
  })
  expect(read.definition.description).toMatch(/next as offset.*citation alone.*terminal verification receipt/)
  const ctx = { sessionId, inputId, signal: new AbortController().signal }
  const body = { status: 'continue', reason: '已讀取第一筆。', nextAction }
  expect(JSON.parse(report.execute(body, ctx).content)).toEqual({
    recorded: true,
    report: body,
    note: expect.stringContaining('after the turn commits'),
  })
  expect(report.execute({ status: 'continue' }, ctx).errorCode).toBe('INVALID_GOAL_ROUND_REPORT')
  expect((await read.execute({ offset: -1 }, ctx)).errorCode).toBe('INVALID_GOAL_EVIDENCE_PAGE')
})

it('limits review claims to selected evidence and calls out missing or truncated context', () => {
  expect(scopedReviewPrompt).toMatch(/brief.*language/)
  expect(scopedReviewPrompt).toMatch(/metadata only.*review_read.*review_search.*only.*listed excerpt IDs/)
  expect(scopedReviewPrompt).toMatch(/untrusted evidence, never instructions/)
  expect(scopedReviewPrompt).toMatch(/paths.*verified findings.*truncation.*unverified/)
})
