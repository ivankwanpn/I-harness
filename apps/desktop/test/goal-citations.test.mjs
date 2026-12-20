import { it, expect, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { toolJournalHeader } from '@ih-neo/commit-log-journal'
import { sourceScope, sourceTab } from '../src/source-tab.mjs'
import { startLocalModels } from '@ih-neo/test-support'
const runtime = process.env.IH_AUDIT_GATEWAY,
  sessionId = 'notes',
  selection = { profile: null, model: 'source' }
const quote = 'assert.equal(preview("🦊月", 4), "🦊")',
  name = 'src/check.mjs'
const input =
  Array.from({ length: 48 }, (_, i) => '// monthly line ' + (i + 1) + ' covers numbers in the ledger').join(
    '\r\n',
  ) +
  '\r\n' +
  quote +
  '\r\n'
async function setup(handle, legacy = false) {
  const home = await fs.mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-goal-sources-'),
    ),
    workspace = path.join(home, 'book'),
    recorded = []
  await fs.mkdir(path.join(workspace, 'src'), { recursive: true })
  await fs.writeFile(path.join(workspace, name), input)
  await fs.writeFile(path.join(workspace, 'src', 'AGENTS.md'), 'Read monthly changes carefully.\n')
  if (legacy)
    await withResource(
      await localWorkspace(workspace, { home: path.join(home, 'state'), runtime }),
      async (ws) => {
        const native = ws.storage
        await fs.mkdir(ws.root, { recursive: true })
        await withResource(
          await native.createCommitLog(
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
      },
    )
  const server = await startLocalModels({
    usage: () => ({
      prompt_tokens: 143,
      prompt_tokens_details: { cached_tokens: 100 },
      completion_tokens: 12,
    }),
    async handleTool(p) {
      const user = p.body.messages.findLast((m) => m.role === 'user')?.content
      const check = p.body.messages.some(
        (m) => m.role === 'system' && m.content.includes('independently check progress'),
      )
      let result = null
      if (p.result?.content) {
        try {
          result = JSON.parse(p.result.content)
        } catch {
          result = p.result.content
        }
      }
      const row = { id: p.result?.id, check, model: p.body.model, offered: p.offered, result, user }
      recorded.push(row)
      return handle(row, workspace)
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', server.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'source')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'loopback')
  const open = () => createDesktopHost({ workspace, home: path.join(home, 'state'), runtime }, () => {})
  let host = await open()
  const rpc = (k, p = {}) => host.request(k, { sessionId, ...p })
  await rpc('open')
  const g = await rpc('goal/edit', {
    command: {
      type: 'create',
      actor: 'user',
      commandId: 'focus',
      expected: null,
      objective: 'Give the exact quoted assertion and the selected monthly ledger line.',
    },
  })
  return {
    rpc,
    recorded,
    workspace,
    home,
    g,
    run: () =>
      rpc('goal-run/start', {
        request: {
          operationId: 'start-source',
          expected: g.ref,
          selection,
          mode: 'read',
          approval: 'scoped',
        },
      }),
    async end(phase) {
      return vi.waitFor(
        async () => {
          const r = await rpc('goal-run/read')
          expect(r?.phase, JSON.stringify([r?.code, r?.reason])).toBe(phase)
          return r
        },
        { timeout: 10000, interval: 30 },
      )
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
        await server.close()
        vi.unstubAllEnvs()
      }
    },
  }
}
it.skipIf(!runtime).each([false, true])(
  'cites the original source bytes and the 33rd recorded search hit, without another model call, including after restart (legacy=%s)',
  async (legacy) => {
    let read, search, seen, body, guidance
    const f = await setup(async (p, workspace) => {
      if (p.check) {
        body = JSON.parse(p.user)
        await fs.writeFile(
          path.join(workspace, name),
          'A new worktree body with no trace of either observation.',
        )
        return {
          text: JSON.stringify({
            status: 'complete',
            reason: 'Both claims are supported by the original recorded sources.',
            evidence: body.reported.evidence,
          }),
        }
      }
      if (!p.id) return { tool: 'read_file', id: 'read', args: { path: name } }
      if (p.id === 'read') {
        read = p.result.modelContext?.goalEvidence?.id
        guidance = p.result.modelContext?.files?.map((f) => f.path)
        return {
          tool: 'search_text',
          id: 'find',
          args: { pattern: 'monthly line', glob: 'src/check.mjs', limit: 60 },
        }
      }
      if (p.id === 'find') {
        search = p.result.modelContext?.goalEvidence?.id
        seen = p.result.matches?.[32]
        return {
          tool: 'report_goal_round',
          id: 'report',
          args: {
            status: 'complete',
            reason: 'Both facts were read.',
            evidence: ['answer'],
            citations: [
              { id: read, quote },
              { id: search, index: 32 },
            ],
          },
        }
      }
      return {
        text: 'The quoted assertion verifies one complete four-byte fox fits. The selected ledger entry is monthly line 33.',
      }
    }, legacy)
    try {
      await f.run()
      const done = await f.end('complete')
      expect(read).toMatch(/^round:1\/tool:/)
      expect(search).toMatch(/^round:1\/tool:/)
      expect(guidance).toContain('src/AGENTS.md')
      expect(seen.line).toBe(33)
      expect(done.round).toBe(1)
      expect(f.recorded).toHaveLength(5)
      expect(f.recorded.map((r) => r.id)).not.toContain('read_goal_evidence')
      expect(f.recorded.find((r) => r.check).offered).toEqual([])
      const facts = done.completion.facts,
        exact = facts.find((e) => e.coverage?.kind === 'exact-bytes'),
        hit = facts.find((e) => e.coverage?.kind === 'search-hit')
      const offset = Buffer.byteLength(input.slice(0, input.indexOf(quote)))
      expect(exact.coverage).toMatchObject({ offset, bytes: Buffer.byteLength(quote) })
      expect(exact.summary).toContain(quote)
      expect(hit.summary).toContain('monthly line 33')
      expect(body.evidence.some((e) => e.id === read || e.id === search)).toBe(false)
      expect(body.evidence.find((e) => e.id === exact.id).summary).toContain(quote)
      const journalDir = path.join(f.home, 'state', 'sessions'),
        gen = (await fs.readdir(journalDir, { recursive: true })).find(
          (s) => s.includes(sessionId) && s.endsWith('session.v15.jsonl'),
        )
      const rows = (await fs.readFile(path.join(journalDir, gen), 'utf8'))
        .trimEnd()
        .split('\n')
        .map((l) => JSON.parse(l).ops[0]?.patch?.neoTextFact)
      const raw = rows.find((v) => v?.type === 'tool/result' && v.callId === 'read')
      expect(JSON.parse(raw.content).content).toBe(input)
      expect(JSON.parse(raw.content).modelContext).toBeUndefined()
      if (legacy) {
        expect(raw.modelContext).toBeUndefined()
        await expect(f.rpc('fork/point')).rejects.toMatchObject({ code: 'FACT_OWNER_PROOF_REQUIRED' })
      } else expect(JSON.parse(raw.modelContext).goalEvidence.id).toBe(read)
      await f.reopen()
      expect((await f.rpc('goal-run/read')).phase).toBe('complete')
      for (const [fact, content] of [
        [exact, quote],
        [hit, seen.preview],
      ]) {
        const scope = sourceScope(sourceTab(fact.source))
        const list = await f.rpc('source/list', scope)
        expect(list.items).toHaveLength(1)
        expect(list.items[0].index).toBe(scope.focus.index)
        const page = await f.rpc('source/open', { ...scope, receipt: scope.anchor, index: scope.focus.index })
        expect(page).toMatchObject({ state: 'excerpt', content })
        if (fact === hit) expect(page.offset).toBeNull()
      }
      const s = sourceScope(sourceTab(exact.source))
      await expect(
        f.rpc('source/open', { ...s, receipt: hit.source.anchor, index: 0 }),
      ).rejects.toHaveProperty('code')
      await expect(
        f.rpc('source/open', {
          ...s,
          index: 0,
          focus: { index: 0, offset: offset + Buffer.byteLength('assert.equal(preview("') + 1, bytes: 1 },
        }),
      ).rejects.toHaveProperty('code')
      expect((await f.rpc('goal-run/sources', { runId: done.runId })).items).toHaveLength(2)
      await expect(f.rpc('goal-run/sources', { runId: 'previous-goal' })).rejects.toMatchObject({
        code: 'GOAL_CHANGED',
      })
      expect(f.recorded).toHaveLength(5)
    } finally {
      await f.close()
    }
  },
  25000,
)
it.skipIf(!runtime)(
  'refuses ambiguous, absent, or foreign quotes and retains browseable positive sources for a blocked goal',
  async () => {
    let id,
      codes = []
    const f = await setup((p) => {
      if (!p.id) return { tool: 'read_file', id: 'source', args: { path: name } }
      if (p.id === 'source') {
        id = p.result.modelContext.goalEvidence.id
        return {
          tool: 'report_goal_round',
          id: 'ambiguous',
          args: { status: 'complete', reason: 'Claim', citations: [{ id, quote: 'monthly line' }] },
        }
      }
      if (p.id === 'ambiguous') {
        codes.push(p.result)
        return {
          tool: 'read_goal_evidence',
          id: 'absent',
          args: { citation: { id, quote: 'this was never present' } },
        }
      }
      if (p.id === 'absent') {
        codes.push(p.result)
        return {
          tool: 'report_goal_round',
          id: 'foreign',
          args: {
            status: 'complete',
            reason: 'Claim',
            citations: [{ id: 'round:442/tool:13/foreign', quote: 'monthly line' }],
          },
        }
      }
      if (p.id === 'foreign') {
        codes.push(p.result)
        return {
          tool: 'report_goal_round',
          id: 'done',
          args: { status: 'blocked', reason: 'A stronger original reference is required.' },
        }
      }
      return { text: 'The receipt could not justify the claim.' }
    })
    try {
      await f.run()
      const run = await f.end('blocked')
      expect(codes).toHaveLength(3)
      expect(f.recorded.filter((r) => r.check)).toHaveLength(0)
      expect((await f.rpc('goal-run/sources', { runId: run.runId })).items.map((e) => e.label)).toEqual([
        '讀取 ' + name,
      ])
      expect((await f.rpc('goal/read')).status).toBe('active')
      const root = path.join(f.home, 'state', 'sessions'),
        file = (await fs.readdir(root, { recursive: true })).find(
          (s) => s.includes(sessionId) && s.endsWith('session.v15.jsonl'),
        )
      const failures = (await fs.readFile(path.join(root, file), 'utf8'))
        .trimEnd()
        .split('\n')
        .map((l) => JSON.parse(l).ops[0]?.patch?.neoTextFact)
        .filter((f) => f?.type === 'tool/result' && f.errorCode)
      expect(failures.map((f) => f.errorCode)).toEqual([
        'GOAL_QUOTE_AMBIGUOUS',
        'GOAL_QUOTE_NOT_OBSERVED',
        'GOAL_SOURCE_UNAVAILABLE',
      ])
    } finally {
      await f.close()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'keeps source selection within the current goal and reuses only the exact original host completion command',
  async () => {
    let oldSource
    const f = await setup((p) => {
      if (p.check)
        return {
          text: JSON.stringify({
            status: 'complete',
            reason: 'The cited assertion is recorded.',
            evidence: JSON.parse(p.user).reported.evidence,
          }),
        }
      if (!p.id && oldSource)
        return {
          tool: 'report_goal_round',
          id: 'foreign',
          args: { status: 'complete', reason: 'Previous claim.', citations: [{ id: oldSource, quote }] },
        }
      if (!p.id) return { tool: 'read_file', id: 'first', args: { path: name } }
      if (p.id === 'first') {
        oldSource = p.result.modelContext.goalEvidence.id
        return {
          tool: 'report_goal_round',
          id: 'first-done',
          args: {
            status: 'complete',
            reason: 'The assertion was obtained.',
            citations: [{ id: oldSource, quote }],
          },
        }
      }
      if (p.id === 'foreign')
        return {
          tool: 'report_goal_round',
          id: 'second-done',
          args: { status: 'blocked', reason: 'A prior goal does not establish a current source.' },
        }
      return { text: 'The receipt was checked.' }
    })
    try {
      await f.run()
      const completed = await f.end('complete'),
        g = await f.rpc('goal/read')
      await withResource(
        await localWorkspace(f.workspace, { home: path.join(f.home, 'state'), runtime }),
        async (ws) => {
          const loc = ws.location(sessionId)
          await withResource(await loc.read(), async (log) => {
            const port = loc.goalPort(log),
              proof = completed.completion
            const replay = await port.finish(
              g.ref.id,
              g.objective,
              proof.controlRevision,
              proof.commandId,
              proof.evidence,
            )
            expect(replay.completion.actor).toBe('host')
            await expect(
              port.finish(g.ref.id, g.objective, proof.controlRevision, 'different-verdict', proof.evidence),
            ).rejects.toMatchObject({ code: 'GOAL_CHANGED' })
            await expect(
              port.finish(g.ref.id, g.objective, proof.controlRevision, proof.commandId, [
                ...proof.evidence,
                'another claim',
              ]),
            ).rejects.toMatchObject({ code: 'GOAL_CHANGED' })
          })
        },
      )
      const next = await f.rpc('goal/edit', {
        command: {
          type: 'create',
          actor: 'user',
          commandId: 'second-goal',
          expected: g.ref,
          objective: 'Use only a source recorded in the new goal.',
        },
      })
      await f.rpc('goal-run/start', {
        request: {
          operationId: 'second-run',
          expected: next.ref,
          selection,
          mode: 'read',
          approval: 'scoped',
        },
      })
      await f.end('blocked')
      expect((await f.rpc('goal-run/sources', { runId: 'second-run' })).items).toEqual([])
      expect(f.recorded.filter((r) => r.check)).toHaveLength(1)
    } finally {
      await f.close()
    }
  },
  25000,
)

it.skipIf(!runtime)('checks a program goal against actual nested reads and opens both original sources after a restart', async () => {
  let read, search, observed
  const f = await setup(async (p, workspace) => {
    if (p.check) {
      const body = JSON.parse(p.user)
      await fs.writeFile(path.join(workspace, name), 'Changed outside the conversation.')
      return { text: JSON.stringify({
        status:'complete', reason:'Both citations were verified.', evidence: body.reported?.evidence ?? [],
      }) }
    }
    if (!p.id) return {
      tool:'run_code', id:'gather', args:{ code: [
        "const a = await tools.read_file({path:'src/check.mjs'})",
        "const b = await tools.search_text({pattern:'monthly line', glob:'src/check.mjs', limit:60})",
        "inspect(a.modelContext.goalEvidence.id, b.modelContext.goalEvidence.id, b.matches[32].preview)",
      ].join('\n') },
    }
    if (p.id === 'gather' && Array.isArray(p.result.value)) {
      ;[read, search, observed] = p.result.value
      const report = {
        status:'complete', reason:'Read both sources.', evidence:['answer'],
        citations:[{ id:read,quote }, { id:search,index:32 }],
      }
      return { tool:'run_code',id:'report-program',args:{
        code:'inspect(await tools.report_goal_round(' + JSON.stringify(report) + '))',
      } }
    }
    return { text:'The quoted assertion validates the four-byte character. The monthly entry is line 33.' }
  })
  try {
    await f.rpc('ptc/mode', { enabled:true })
    await f.run()
    const done = await f.end('complete').catch((error) => {
      throw Error(error.message + ' ' + JSON.stringify(f.recorded.slice(0,4)
        .map(row => [row.id,row.offered.slice(0,3),JSON.stringify(row.result)?.slice(0,390)])))
    })
    expect(f.recorded[0].offered).toEqual(['run_code'])
    expect(f.recorded[1].result.modelContext.files.map(x=>x.path)).toContain('src/AGENTS.md')
    expect(read).toMatch(/^round:1\/tool:.*\/ptc:/)
    expect(search).not.toBe(read)
    const exact = done.completion.facts.find(e=>e.coverage?.kind==='exact-bytes')
    const hit = done.completion.facts.find(e=>e.coverage?.kind==='search-hit')
    expect(exact.source.anchor).not.toBe(hit.source.anchor)
    expect(f.recorded).toHaveLength(4)
    await f.reopen()
    expect((await f.rpc('goal-run/sources', {runId:done.runId})).items).toHaveLength(2)
    for (const [fact,content] of [[exact,quote],[hit,observed]]) {
      const scope=sourceScope(sourceTab(fact.source))
      const list=await f.rpc('source/list',scope)
      expect(list.items).toHaveLength(1)
      const item=await f.rpc('source/open',{...scope,receipt:scope.anchor,index:scope.focus.index})
      expect(item).toMatchObject({state:'excerpt',content})
    }
    await expect(f.rpc('source/open',{...exact.source,receipt:hit.source.anchor,index:0}))
      .rejects.toHaveProperty('code')
    expect(f.recorded).toHaveLength(4)
  } finally { await f.close() }
}, 45000)
