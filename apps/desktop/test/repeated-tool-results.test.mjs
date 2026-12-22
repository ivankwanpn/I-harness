import { it, expect, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '@ih-neo/test-support'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { toolJournalHeader } from '@ih-neo/commit-log-journal'
const runtime = process.env.IH_AUDIT_GATEWAY,
  sessionId = 'ledger',
  selection = { profile: null, model: 'book' }
const pauseCode = 'TOOL_REPEAT_NO_PROGRESS'
async function fixture(reply, { legacy = false, propose = false } = {}) {
  const root = await fs.mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'repeat-host-')),
    workspace = path.join(root, 'workspace'),
    home = path.join(root, 'state')
  await fs.mkdir(workspace)
  await fs.writeFile(path.join(workspace, 'ledger.txt'), 'April 30')
  if (propose) {
    const git = (...a) => execFileSync('git', a, { cwd: workspace, windowsHide: true, stdio: 'ignore' })
    git('init', '-q')
    git('add', '.')
    git('-c', 'user.name=QA', '-c', 'user.email=test@invalid.test', 'commit', '-qm', 'April')
  }
  if (legacy)
    await withResource(await localWorkspace(workspace, { home, runtime }), async (ws) => {
      const storage = ws.storage
      await fs.mkdir(ws.root, { recursive: true })
      await withResource(
        await storage.createCommitLog(
          { root: ws.root, sessionId },
          {
            header: {
              ...toolJournalHeader(sessionId),
              workspace: process.platform === 'win32' ? ws.workspace.toLowerCase() : ws.workspace,
              directoryId: ws.directoryId,
            },
          },
        ),
        () => {},
      )
    })
  const events = [],
    packets = []
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 60 }, completion_tokens: 5 }),
    handleTool: async (p) => {
      const last = p.body.messages?.findLast((m) => m.role === 'user')?.content ?? '',
        raw = p.result?.content
      let body
      try {
        body = JSON.parse(raw)
      } catch {}
      const row = {
        last,
        model: p.body.model,
        call: p.result?.id ?? null,
        result: body ?? raw,
        tools: p.offered,
        packet: p.body,
      }
      packets.push(row)
      return reply(row, workspace)
    },
  })
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubEnv('IH_NEO_MODEL', 'book')
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_API_KEY', 'local')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  const cfg = { home, workspace, runtime, propose },
    open = () => createDesktopHost(cfg, (e) => events.push(e))
  let host = await open()
  const rpc = (method, params = {}) => host.request(method, { sessionId, ...params })
  await rpc('open')
  return {
    rpc,
    events,
    packets,
    home,
    workspace,
    async submit(id, text, extra = {}) {
      return rpc('submit', { inputId: id, text, selection, mode: 'read', ...extra })
    },
    async start(extra = {}) {
      const goal = await rpc('goal/edit', {
        command: {
          type: 'create',
          actor: 'user',
          commandId: 'monthly',
          expected: null,
          objective: 'Check the April ledger and return the recorded date.',
        },
      })
      return rpc('goal-run/start', {
        request: {
          operationId: 'keep-working',
          expected: goal.ref,
          selection,
          mode: 'read',
          approval: 'scoped',
          ...extra,
        },
      })
    },
    async goal(phase) {
      return vi.waitFor(
        async () => {
          const r = await rpc('goal-run/read')
          expect(r?.phase, JSON.stringify([r?.reason, r?.code])).toBe(phase)
          return r
        },
        { timeout: 12000, interval: 30 },
      )
    },
    async finished(id) {
      await vi.waitFor(
        () =>
          expect(events.some((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === id)).toBe(
            true,
          ),
        { timeout: 12000, interval: 30 },
      )
    },
    async native() {
      const s = path.join(home, 'sessions'),
        file = (await fs.readdir(s, { recursive: true })).find((p) =>
          p.endsWith(path.join(sessionId, 'session.v15.jsonl')),
        )
      return (await fs.readFile(path.join(s, file), 'utf8'))
        .trimEnd()
        .split('\n')
        .map((l) => JSON.parse(l))
        .map((r) => ({ revision: r.seq - 1, fact: r.ops[0]?.patch?.neoTextFact }))
        .filter((e) => e.fact)
    },
    async reopen() {
      await host.close()
      host = await open()
      return rpc('open')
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
const read = (n) => ({ tool: 'read_file', id: 'read_' + n, args: { path: 'ledger.txt' } })
it.skipIf(!runtime).each([false, true])(
  'warns without blocking a real ordinary dialogue, preserves raw results and never invents cold history (legacy=%s)',
  async (legacy) => {
    let issued = 0
    const notices = []
    const f = await fixture(
      (r) => {
        if (r.last === 'fresh') return r.call ? { text: 'New turn answered.' } : read(100)
        const n = r.result?.modelContext?.toolNotice
        if (n) notices.push(n)
        return issued < 8 ? read(++issued) : { text: 'The closing date is April 30.' }
      },
      { legacy },
    )
    try {
      await f.submit('first', 'Review the ledger.')
      await f.finished('first')
      expect(notices.map((n) => n.count)).toEqual([3, 5, 8])
      expect(
        notices.every((n) => n.level === 'remind' && n.readOnly && n.message.includes('existing receipts')),
      ).toBe(true)
      const native = (await f.native()).filter((r) => r.fact.type === 'tool/result')
      expect(native).toHaveLength(8)
      expect(new Set(native.map((r) => r.fact.content)).size).toBe(1)
      expect(native.every((r) => JSON.parse(r.fact.content).content === 'April 30')).toBe(true)
      const marked = native.filter((r) => JSON.parse(r.fact.modelContext ?? '{}').toolNotice)
      expect(marked.length).toBe(legacy ? 0 : 3)
      if (legacy)
        expect(f.events.filter((e) => e.type === 'tool/repetition').map((e) => e.repeat.count)).toEqual([
          3, 5, 8,
        ])
      const before = f.packets.length
      const view = await f.reopen()
      expect(view.events.filter((e) => e.repeat).map((e) => e.repeat.count)).toEqual(legacy ? [] : [3, 5, 8])
      expect(f.packets).toHaveLength(before)
      const same = await f.submit('first', 'Review the ledger.')
      expect(same.status).toBe('completed')
      expect(f.packets).toHaveLength(before)
      await f.submit('second', 'fresh')
      await f.finished('second')
      expect(f.packets.at(-1).result?.modelContext?.toolNotice).toBeUndefined()
    } finally {
      await f.close()
    }
  },
  30000,
)
it.skipIf(!runtime)(
  'stops an unattended repeated read before the sixth charge; reopen does no work and the next operator message succeeds',
  async () => {
    let n = 0
    const notices = []
    const f = await fixture((r) => {
      if (r.last === 'Operator follow-up') return { text: 'You can continue the ordinary conversation.' }
      if (r.result?.modelContext?.toolNotice) notices.push(r.result.modelContext.toolNotice)
      if (++n > 6) throw Error('Too many goal requests')
      return read(n)
    })
    try {
      const started = await f.start(),
        end = await f.goal('blocked')
      console.log('Legacy repeated reads', JSON.stringify({
        requests: n, reminders: notices.map(notice => notice.count), attempts: end.usage.attempts,
        used: end.usage.knownTokens, code: end.code,
      }))
      expect(end).toMatchObject({
        code: pauseCode,
        round: 1,
        usage: { attempts: 5, knownTokens: 525, missing: 0 },
      })
      expect(n).toBe(5)
      expect(notices.map((n) => n.count)).toEqual([3])
      const facts = (await f.native()).map((r) => r.fact),
        results = facts.filter((f) => f.type === 'tool/result')
      expect(results).toHaveLength(5)
      expect(JSON.parse(results[4].modelContext).toolNotice).toMatchObject({ level: 'pause', count: 5 })
      expect(facts.at(-1)).toMatchObject({ type: 'turn/failed', component: 'session', code: pauseCode })
      expect((await f.rpc('goal/read')).status).toBe('active')
      const cold = await f.reopen()
      expect(cold.goalRun).toMatchObject({ runId: started.runId, phase: 'blocked', owned: false })
      expect(f.packets).toHaveLength(5)
      await f.submit('operator', 'Operator follow-up')
      await f.finished('operator')
      expect((await f.rpc('goal-run/read')).usage.knownTokens).toBe(525)
    } finally {
      await f.close()
    }
  },
  22000,
)
it.skipIf(!runtime)(
  'stops an automatic v3 Goal after five identical reads, keeping metering and ordinary dialogue on reopen',
  async () => {
    const followUp = 'What is the closing date?'
    const notices = []
    let requests = 0
    const f = await fixture(row => {
      if (row.last === followUp) return { text: 'The closing date is April 30.' }
      const notice = row.result?.modelContext?.toolNotice
      if (notice) notices.push([notice.count, notice.level])
      // If dispatch is not stopped, record the extra request without starting a loop.
      if (++requests > 5) return { text: 'No more reads.' }
      return read(requests)
    })
    try {
      const created = await f.rpc('goal-v3/control', {
        birth: null, expectedSeq: 0,
        command: { type: 'create', commandId: 'repeat-v3', expected: null, maxGoalRounds: 2,
          objective: 'Check the April ledger and return the recorded date.' },
        start: { selection, mode: 'workspace', approval: 'scoped' },
      })
      const { birth, ref } = created
      const summary = async () => (await f.rpc('goal-v3/read', { birth, goalId: ref.id })).usage
      const ended = await vi.waitFor(async () => {
        const state = await f.rpc('goal-v3/read')
        expect(state.goal.roundsClosed).toBeGreaterThan(0)
        expect(state.activation).toBe('disarmed')
        return state
      }, { timeout: 12000, interval: 30 })
      const facts = (await f.native()).map(row => row.fact)
      const rounds = facts.filter(fact => fact.type === 'input/admitted' && fact.origin?.kind === 'goal')
      const results = facts.filter(fact => fact.type === 'tool/result')
      const marked = results.map(fact => JSON.parse(fact.modelContext ?? '{}').toolNotice).filter(Boolean)
      const usage = await summary()
      console.log('V3 repeated reads', JSON.stringify({
        requests, received: notices, stored: marked.map(n => [n.count, n.level]),
        results: results.length, terminal: facts.at(-1).type, code: facts.at(-1).code,
        rounds: [ended.goal.roundsStarted, ended.goal.roundsClosed], used: usage.knownTokens,
      }))
      expect(requests).toBe(5)
      expect(f.packets).toHaveLength(5)
      expect(notices).toEqual([[3, 'remind']])
      expect(marked).toMatchObject([
        { count: 3, level: 'remind', readOnly: true },
        { count: 5, level: 'pause', readOnly: true },
      ])
      expect(rounds).toMatchObject([{ origin: { goalId: ref.id, revision: 1, round: 1 } }])
      const inputId = rounds[0].inputId
      expect(results.map(row => row.callId)).toEqual([1, 2, 3, 4, 5].map(n => read(n).id))
      expect(results.every(row => row.inputId === inputId && !row.errorCode)).toBe(true)
      expect(new Set(results.map(row => row.content)).size).toBe(1)
      expect(JSON.parse(results[0].content).content).toBe('April 30')
      expect(facts.at(-1)).toMatchObject({ type: 'turn/failed', component: 'session', code: pauseCode, inputId })
      expect(ended.goal).toMatchObject({ roundsStarted: 1, roundsClosed: 1, openRound: null, usedTokens: 525 })
      expect(usage).toMatchObject({ knownTokens: 525, complete: true, pending: 0 })
      const cold = await f.reopen()
      expect(cold).toMatchObject({ birth, live: null, pending: [], unconfirmed: null })
      expect(cold.events.filter(row => row.repeat).map(row => [row.repeat.count, row.repeat.level]))
        .toEqual([[3, 'remind'], [5, 'pause']])
      const onReopen = await f.rpc('goal-v3/read')
      expect(onReopen).toMatchObject({ activation: 'disarmed', ref: ended.ref, goal: ended.goal })
      expect(await summary()).toEqual(usage)
      expect(f.packets).toHaveLength(5)
      const beforeFollowUp = f.packets.length
      await f.submit('operator', followUp, { mode: 'workspace', attemptBirth: birth })
      await f.finished('operator')
      expect(f.packets).toHaveLength(6)
      expect(f.packets.at(-1).last).toBe(followUp)
      expect((await f.native()).at(-1).fact).toMatchObject({
        type: 'turn/end', inputId: 'operator', answer: 'The closing date is April 30.',
      })
      expect(await summary()).toEqual(usage)
      const rows = (await f.rpc('usage/requests', { purpose: 'turn' })).rows
      expect(rows.filter(row => row.inputId === inputId)).toHaveLength(5)
      expect(rows.filter(row => row.inputId === 'operator')).toHaveLength(1)
      expect(requests).toBe(5)
      console.log('V3 repeated read recovery', JSON.stringify({
        beforeFollowUp, afterFollowUp: f.packets.length, goalTokens: onReopen.goal.usedTokens,
        automaticReceipts: rows.filter(row => row.inputId === inputId).length,
        operatorReceipts: rows.filter(row => row.inputId === 'operator').length,
      }))
    } finally {
      await f.close()
    }
  },
  30000,
)
it.skipIf(!runtime).each(['ordinary', 'changing Goal'])(
  'keeps the v3 workspace usable beyond five reads for %s turns',
  async mode => {
    const automatic = mode === 'changing Goal'
    let count = 0
    const f = await fixture(async (_packet, workspace) => {
      if (count === 6) return { text: 'Finished six reads.' }
      count++
      if (automatic) await fs.writeFile(path.join(workspace, 'ledger.txt'), 'Entry ' + count)
      return read(count)
    })
    try {
      const created = await f.rpc('goal-v3/control', {
        birth: null, expectedSeq: 0,
        command: { type: 'create', commandId: 'read-control', expected: null, maxGoalRounds: 1,
          objective: 'Check the April ledger and return the recorded date.' },
        ...(automatic && { start: { selection, mode: 'workspace', approval: 'scoped' } }),
      })
      if (!automatic)
        await f.submit('human', 'Read the ledger.', { mode: 'workspace', attemptBirth: created.birth })
      await vi.waitFor(() => {
        const terminal = f.events.some(e => ['turn/end', 'turn/failed'].includes(e.record?.fact.type))
        expect(terminal).toBe(true)
      }, { timeout: 12000, interval: 30 })
      const facts = (await f.native()).map(row => row.fact)
      const results = facts.filter(fact => fact.type === 'tool/result')
      const notices = results.map(row => JSON.parse(row.modelContext ?? '{}').toolNotice).filter(Boolean)
      expect(facts.filter(row => row.type === 'input/admitted'))
        .toMatchObject([{ origin: { kind: automatic ? 'goal' : 'human' } }])
      expect(facts.at(-1)).toMatchObject({ type: 'turn/end', answer: 'Finished six reads.' })
      expect(results).toHaveLength(6)
      expect(results.map(row => JSON.parse(row.content).content)).toEqual(automatic
        ? [1, 2, 3, 4, 5, 6].map(n => 'Entry ' + n)
        : Array(6).fill('April 30'))
      expect(notices.map(n => [n.count, n.level])).toEqual(automatic ? [] : [[3, 'remind'], [5, 'remind']])
      expect(f.packets).toHaveLength(7)
      console.log('V3 repeated read control', JSON.stringify({
        mode, requests: f.packets.length, reads: results.length, reminders: notices.map(n => n.count),
      }))
    } finally {
      await f.close()
    }
  }, 25000,
)
it.skipIf(!runtime)(
  'lets a changing read run beyond the repetition threshold and verifies the autonomous goal normally',
  async () => {
    let n = 0
    const reminders = []
    const f = await fixture(async (r, dir) => {
      if (
        r.packet.messages.some(
          (m) => m.role === 'system' && m.content.includes('independently check progress'),
        )
      )
        return {
          text: JSON.stringify({
            status: 'complete',
            reason: 'The reported final account entry was delivered.',
            evidence: ['answer'],
          }),
        }
      if (r.call === 'done') return { text: 'Done: the tenth entry was received.' }
      if (r.result?.modelContext?.toolNotice) reminders.push(r.result.modelContext.toolNotice)
      if (n === 10)
        return {
          tool: 'report_goal_round',
          id: 'done',
          args: { status: 'complete', reason: 'Read all requested changes.', evidence: ['answer'] },
        }
      await fs.writeFile(path.join(dir, 'ledger.txt'), 'Recorded entry ' + ++n)
      return read(n)
    })
    try {
      await f.start()
      const g = await f.goal('complete')
      expect(n).toBe(10)
      expect(reminders).toEqual([])
      expect(g.round).toBe(1)
      expect(
        (await f.native()).filter((r) => r.fact.type === 'tool/result' && r.fact.callId.startsWith('read_')),
      ).toHaveLength(10)
    } finally {
      await f.close()
    }
  },
  26000,
)
it.skipIf(!runtime)(
  'protects an already running approved child when the foreground goal stalls; its late receipt remains billable only to the original goal',
  async () => {
    const gate = Promise.withResolvers(),
      entered = Promise.withResolvers()
    let jobId,
      reads = 0
    const f = await fixture(
      async (p) => {
        if (p.model === 'helper') {
          entered.resolve()
          await gate.promise
          return { text: 'Confirmed the month-end date independently.' }
        }
        if (p.last === 'Can I keep working?') return { text: 'The background review has its own receipt.' }
        if (!p.call) return { tool: 'tool_search', id: 'menu', args: { names: ['start_readonly_review'] } }
        if (p.call === 'menu')
          return {
            tool: 'start_readonly_review',
            id: 'child',
            args: {
              selection: { profile: null, model: 'helper' },
              brief: 'Check the monthly entry.',
              files: ['ledger.txt'],
            },
          }
        if (p.call === 'child') jobId = p.result.id
        if (++reads > 6) throw Error('Runaway read')
        return read(reads)
      },
      { propose: true },
    )
    try {
      await f.start({ mode: 'proposal', approval: 'ask-changes' })
      const item = await vi.waitFor(
        () => {
          const e = f.events.find(
            (x) => x.type === 'approval/pending' && x.item?.tool === 'start_readonly_review',
          )
          expect(e).toBeTruthy()
          return e.item
        },
        { timeout: 9000 },
      )
      await f.rpc('approval/decide', { token: item.token, decision: 'allow' })
      await entered.promise
      const paused = await f.goal('blocked')
      expect(paused.code).toBe(pauseCode)
      expect(reads).toBe(5)
      expect(await f.rpc('job', { id: jobId })).toMatchObject({ status: 'running', owned: true })
      await f.submit('human', 'Can I keep working?')
      await f.finished('human')
      gate.resolve()
      await vi.waitFor(
        async () => expect(await f.rpc('job', { id: jobId })).toMatchObject({ status: 'completed' }),
        { timeout: 8000 },
      )
      const page = await f.rpc('usage/requests', { purpose: 'review' })
      expect(page.rows).toHaveLength(1)
      expect(page.rows[0]).toMatchObject({ origin: 'approved-tool', model: 'helper', totals: { total: 105 } })
      const run = await f.rpc('goal-run/read')
      expect(run.phase).toBe('blocked')
      expect(run.usage).toMatchObject({
        missing: 0,
        attempts: f.packets.length - 1,
        knownTokens: (f.packets.length - 1) * 105,
      })
      expect((await f.rpc('goal/read')).usedTokens).toBe(run.usage.knownTokens)
      const later = f.packets.length
      await f.reopen()
      expect((await f.rpc('goal-run/read')).usage).toEqual(run.usage)
      expect(f.packets).toHaveLength(later)
    } finally {
      gate.resolve()
      await f.close()
    }
  },
  25000,
)

it.skipIf(!runtime)(
  'retains every required approval when identical reads are repeated',
  async () => {
    let calls = 0
    const f = await fixture((p) =>
      p.result?.modelContext?.toolNotice
        ? { text: 'The previous receipt answers the question.' }
        : read(++calls),
    )
    try {
      await f.submit('ask-each', 'Check with approvals.', { approval: 'ask-all' })
      const used = new Set()
      for (let i = 0; i < 3; i++) {
        const item = await vi.waitFor(
          () => {
            const card = f.events.find(
              (e) => e.type === 'approval/pending' && e.item?.tool === 'read_file' && !used.has(e.item.token),
            )
            expect(card).toBeTruthy()
            return card.item
          },
          { timeout: 6000 },
        )
        used.add(item.token)
        await f.rpc('approval/decide', { token: item.token, decision: 'allow' })
      }
      await f.finished('ask-each')
      const facts = (await f.native()).map((r) => r.fact)
      expect(facts.filter((f) => f.type === 'tool/approval').map((f) => f.decision)).toEqual([
        'allow',
        'allow',
        'allow',
      ])
      expect(facts.filter((f) => f.type === 'tool/result')).toHaveLength(3)
      expect(calls).toBe(3)
      expect(f.packets).toHaveLength(4)
    } finally {
      await f.close()
    }
  },
  18000,
)
