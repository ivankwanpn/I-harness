import { createHash } from 'node:crypto'
import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { openTextEventHistory, turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { goalV3RoundInputId } from '../src/goal-v3-coordinator.mjs'
import { goalVerificationDiagnostic } from '../src/goal-verification-diagnostic.mjs'

const sessionId = 'goal-diagnostic'
const birth = 'a'.repeat(64)
const goal = { status: 'blocked', ref: { sessionId, id: 'A', revision: 3 }, roundsStarted: 2 }
const origin = { kind: 'goal', goalId: 'A', revision: 2, round: 2 }
const complete = { goal_id: 'A', revision: 2, action: 'complete' }
const required = 'GOAL_TOOL_VERIFICATION_REQUIRED'
const suffix = ' The goal remains open. Inspect the original evidence before taking further action.'
const old = 'The requested file has no confirmed read receipt.' + suffix
const prefix = required + ': '
const digest = code => 'sha256:' + createHash('sha256').update(code).digest('hex')
const inspect = (log, options = {}) => goalVerificationDiagnostic(log, { birth, goal, ...options })

function transcript({ source = origin, inputId = goalV3RoundInputId({ sessionId, birth, ...origin }) } = {}) {
  const turn = { inputId, start: 2 }
  const facts = [
    { type: 'input/admitted', inputId, origin: source, text: prefix + old },
    { type: 'turn/start', inputId },
  ]
  const log = {
    open: true, sessionId, header: () => turnOriginJournalHeader(sessionId),
    records: () => [{ seq: 1, digest: birth, entries: [], ops: [{ kind: 'header' }] }, ...facts.map((fact, index) => ({
      seq: index + 2, digest: (index + 1).toString(16).padStart(64, '0'),
      entries: [], ops: [{ kind: 'meta', patch: { neoTextFact: fact } }],
    }))],
  }
  const record = (name, args, content, errorCode) => {
    const callId = 'call-' + facts.length
    const request = facts.push({ type: 'tool/request', ...turn, text: prefix + old,
      calls: [{ id: callId, name, argumentsJson: JSON.stringify(args) }] })
    facts.push({ type: 'tool/result', ...turn, request, callId, content, ...(errorCode && { errorCode }) })
  }
  const finish = () => {
    facts.push({ type: 'turn/end', ...turn, answer: prefix + old })
    // Validate the synthetic journal independently, even for rejection cases.
    expect(openTextEventHistory(log).inputs[0].status).toBe('completed')
    return log
  }
  return { record, finish }
}

function program(f, { outcome, step, result, errorCode, code = 'return 1' } = {}) {
  const record = {
    type: 'ptc/run', version: 1, registry: true, runId: 'run-1',
    status: 'completed', value: prefix + old, partial: false, scriptDigest: digest(code),
    scriptBytes: Buffer.byteLength(code), calls: [{
      tool: 'update_goal', args: complete, effect: 'write', callId: 'nested-1',
      status: 'settled', dispatched: true, handlerInvoked: true, started: true, ignoredSettlement: false,
      concurrencySafe: false,
      outcome: outcome ?? { kind: 'error', error: { code: 'tool-error', message: prefix + old } },
      ...step,
    }], ...result,
  }
  f.record('run_code', { code }, JSON.stringify(record), errorCode)
}

it('retains a legacy refusal without guessing a filename from prose or a later blocked threshold', () => {
  const f = transcript()
  f.record('update_goal', complete, 'File "first.txt" has no confirmed write receipt in this objective.' + suffix, required)
  program(f)
  f.record('update_goal', { ...complete, action: 'blocked', blocked_reason: prefix + old },
    'blocked requires at least 3 consecutive goal rounds.', 'GOAL_TOOL_BLOCK_THRESHOLD')
  const log = f.finish()
  expect(inspect(log)).toEqual({ reason: 'missing-read' })
  expect(inspect(log)).toEqual({ reason: 'missing-read' })
})

it.each([
  ['has no confirmed read receipt in this objective. Check the read_file result and version.', 'missing-read'],
  ['has no confirmed write receipt in this objective.', 'missing-write'],
  ['needs a complete read at one version. Read all pages starting at offset 0.', 'incomplete-read'],
  ['was not read at the requested version.', 'version-mismatch'],
  ['changed between the recorded reads. The versions do not match.', 'version-mismatch'],
  ['changed since the recorded version. Read it again.', 'version-mismatch'],
  ['could not be read back at the recorded version.', 'readback-failed'],
  ['does not match the recorded contents at that version.', 'content-mismatch'],
])('classifies an exact current-version file refusal %s', (message, reason) => {
  const f = transcript()
  f.record('update_goal', complete, 'File "src/明細.test.mjs" ' + message + suffix, required)
  expect(inspect(f.finish())).toEqual({ reason, path: 'src/明細.test.mjs' })
})

it('does not expose diagnostic prose or absolute and traversal paths', () => {
  for (const filename of ['../other.txt', 'C:/secret.txt', '/other.txt', 'NUL.txt', '.git/config.txt', 'name\nprivate.txt', 'x'.repeat(181) + '.txt']) {
    const f = transcript()
    f.record('update_goal', complete, 'File "' + filename + '" has no confirmed read receipt.' + suffix, required)
    const value = inspect(f.finish())
    expect(value?.reason).toMatch(/^(missing-read|verification-required)$/)
    expect(value?.path).toBeUndefined()
  }
  const f = transcript()
  f.record('update_goal', complete, 'secret text ' + prefix + old, required)
  expect(inspect(f.finish())).toEqual({ reason: 'verification-required' })
})

it('rejects other sessions, births, objectives, revisions and rounds even with identical refusal text', () => {
  const f = transcript()
  f.record('update_goal', complete, old, required)
  const log = f.finish()
  expect(inspect(log, { birth: 'b'.repeat(64) })).toBeUndefined()
  for (const ref of [{ sessionId: 'wrong' }, { revision: 4 }, { id: 'previous' }])
    expect(inspect(log, { goal: { ...goal, ref: { ...goal.ref, ...ref } } })).toBeUndefined()
  for (const options of [
    { source: { kind: 'human' } }, { source: { ...origin, goalId: 'other' } },
    { source: { ...origin, revision: 1 } }, { source: { ...origin, round: 1 } },
    { inputId: 'other' }, { source: { ...origin, round: 1 },
      inputId: goalV3RoundInputId({ sessionId, birth, ...origin, round: 1 }) },
  ]) {
    const other = transcript(options)
    other.record('update_goal', complete, old, required)
    expect(inspect(other.finish())).toBeUndefined()
  }
})

it('ignores normal output, guest values and mismatched or unexecuted inner calls', () => {
  const f = transcript()
  f.record('read_file', {}, prefix + old, required)
  f.record('update_goal', complete, prefix + old)
  for (const override of [{ revision: 1 }, { action: 'blocked' }, { goal_id: 'x' }])
    f.record('update_goal', { ...complete, ...override }, old, required)
  for (const step of [
    { args: { ...complete, revision: 1 } }, { args: { ...complete, goal_id: 'other' } },
    { args: { ...complete, action: 'blocked' } }, { tool: 'read_file' }, { effect: 'read' },
    { started: false }, { dispatched: false }, { ignoredSettlement: true }, { handlerInvoked: false },
    { status: 'abandoned' },
  ]) program(f, { step })
  program(f, { outcome: { kind: 'success', value: prefix + old } })
  program(f, { outcome: { kind: 'error', error: { code: 'tool-error', message: 'user output ' + prefix + old } } })
  program(f, { result: { scriptDigest: digest('other') } })
  program(f, { result: { runId: '' } })
  program(f, { result: { registry: false } })
  program(f, { result: { recording: { status: 'unconfirmed' } }, errorCode: 'PTC_RECORD_UNCONFIRMED' })
  expect(inspect(f.finish())).toBeUndefined()
})

it.each(['native', 'PTC'])('reads the %s refusal after a round-limit block without waking the model or changing history', async route => {
  const base = await mkdtempDisposable(path.join(tmpdir(), 'neo-goal-diagnostic-'))
  try {
    const work = path.join(base.path, 'work')
    await mkdir(work)
    const ws = await localWorkspace(work, { home: path.join(base.path, 'home'),
      ...(route === 'PTC' && { ptc: { mode: 'registry', execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000 } }) })
    await withResource(ws, async () => {
      const loc = ws.location(sessionId, { workspaceEdits: true })
      await withResource(await loc.writer(false), async log => {
        const birth = log.records()[0].digest
        const store = await ws.goalV3(sessionId, birth)
        await store.apply({ actor: 'user', type: 'create', commandId: 'A', expected: null,
          maxGoalRounds: 1, objective: 'Read timeline.test.mjs' })
        let actor, requests = 0
        const dispatches = []
        const host = {
          captureAnchor: () => null, captureControlAnchor: () => ({ anchor: {} }),
          async submit(ticket) {
            dispatches.push(ticket.inputId)
            await actor.submit(ticket.inputId, ticket.text)
          },
          turn: id => actor.session.input(id) ?? { status: 'absent' },
          pendingHuman: () => false, idle: () => true, cancel: () => {},
        }
        const updates = [
          { goal_id: 'A', revision: 1, action: 'complete' },
          { goal_id: 'A', revision: 1, action: 'blocked', blocked_reason: 'fixture' },
        ]
        const model = {
          binding: { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) },
          async generate(_request, emit) {
            const update = updates[requests++]
            if (update) {
              const args = JSON.stringify(update)
              return { type: 'tools', calls: [route === 'PTC'
                ? { id: 'program', name: 'run_code', argumentsJson: JSON.stringify({
                    code: 'return await tools.update_goal(' + args + ')',
                  }) }
                : { id: 'update', name: 'update_goal', argumentsJson: args },
              ] }
            }
            emit('Done')
            return { type: 'end' }
          },
        }
        const coordinator = await ws.goalV3Coordinator(sessionId, birth, { host })
        actor = await loc.execute(log, model, { goalV3Coordinator: coordinator, requestApproval: async () => 'allow' })
        try {
          expect(await coordinator.armFromControl({ sessionId, action: 'create', commandId: 'A',
            goalId: 'A', revision: 1 })).toBe(true)
          await coordinator.wake()
          expect((await actor.session.settled(dispatches[0])).status).toBe('completed')
          await coordinator.wake()
          const current = await store.read()
          expect(current).toMatchObject({ status: 'blocked', blockedReason: { code: 'round-limit' }, roundsStarted: 1 })
          const before = log.records().length
          const errors = openTextEventHistory(log).page().events.filter(e => e.fact.type === 'tool/result')
            .map(e => route === 'native' ? e.fact.errorCode
              : JSON.parse(e.fact.content)?.calls?.[0]?.outcome?.error?.message?.split(':')[0])
          expect(errors).toEqual([required, 'GOAL_TOOL_BLOCK_THRESHOLD'])
          for (let i = 0; i < 2; i++)
            expect(goalVerificationDiagnostic(log, { birth, goal: current })).toEqual({
              reason: 'missing-read', path: 'timeline.test.mjs',
            })
          expect(log.records()).toHaveLength(before)
          expect(requests).toBe(3)
          expect(dispatches).toHaveLength(1)
          expect(await store.read()).toEqual(current)
          if (process.env.IH_AUDIT_GATEWAY) console.info('Goal diagnostic', JSON.stringify({
            route, errors, blocker: current.blockedReason.code, requests, dispatches: dispatches.length,
            inspections: 2, newRecords: log.records().length - before,
          }))
        } finally {
          await coordinator.close()
          await actor.close()
        }
      })
    })
  } finally { await base.remove() }
}, 30000)
