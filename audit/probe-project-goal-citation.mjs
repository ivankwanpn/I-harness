import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../apps/desktop/src/host.mjs'
import { startLocalModels } from './local-model-server.mjs'
import { seedProjectReferences } from './project-reference-fixture.mjs'
const root = await fs.mkdtemp(path.join(process.env.IH_NEO_TEST_ROOT ?? tmpdir(), 'goal-ref-')),
  workspace = path.join(root, 'books'),
  home = path.join(root, 'state'),
  runtime = process.env.IH_AUDIT_GATEWAY,
  id = 'proof'
const f = await seedProjectReferences(workspace)
const job = await withResource(await localWorkspace(workspace, { home, runtime }), async (ws) => {
  await withResource(await ws.location(id, { propose: true }).writer(false), () => {})
  return withResource(ws.backgroundJobs(), async (jobs) => {
    const j = await ws.references.start(
      id,
      'original',
      { path: f.path, revision: f.revision, offset: f.offset },
      jobs,
    )
    assert.equal((await jobs.join(id, j.id)).status, 'completed')
    return j.id
  })
})
let modelScope, proof
const peer = await startLocalModels({
  usage: () => ({ prompt_tokens: 41, prompt_tokens_details: { cached_tokens: 12 }, completion_tokens: 6 }),
  handleTool({ body, result }) {
    if (
      body.messages.some((m) => m.role === 'system' && m.content.includes('independently check progress'))
    ) {
      const req = JSON.parse(body.messages.findLast((m) => m.role === 'user').content)
      proof = req.evidence.find((e) => e.coverage?.kind === 'symbol-reference')
      return {
        text: JSON.stringify({
          status: 'complete',
          reason: 'The selected range was captured in the original Git proposal.',
          evidence: req.reported.evidence,
        }),
      }
    }
    if (!result) return { tool: 'tool_search', id: 'discover', args: { names: ['read_references'] } }
    if (result.id === 'discover') return { tool: 'read_references', id: 'ranges', args: { id: job } }
    if (result.id === 'ranges') {
      const data = JSON.parse(result.content)
      modelScope = data.coverage
      const i = data.matches.findIndex((h) => h.path === f.consumer && h.line === 2)
      assert.ok(i >= 0)
      return {
        tool: 'report_goal_round',
        id: 'report',
        args: {
          status: 'complete',
          reason: 'A downstream calling location was observed.',
          evidence: ['answer'],
          citations: [{ id: data.modelContext.goalEvidence.id, index: i }],
        },
      }
    }
    return { text: 'The first invoice uses the original shipping rate.' }
  },
})
Object.assign(process.env, {
  IH_NEO_PROTOCOL: 'chat',
  IH_NEO_BASE_URL: peer.baseUrl,
  IH_NEO_MODEL: 'source',
  IH_NEO_API_KEY: 'local-only',
  IH_CONFIG_DIR: path.join(root, 'offline-config'),
})
const bus = new EventEmitter()
const open = () => createDesktopHost({ workspace, home, runtime, propose: true }, () => bus.emit('change'))
let host = await open()
const req = (k, p = {}) => host.request(k, { sessionId: id, ...p })
try {
  await req('open')
  const g = await req('goal/edit', {
    command: {
      type: 'create',
      actor: 'user',
      commandId: 'one',
      expected: null,
      objective: 'Cite the downstream rate at the original revision.',
    },
  })
  await req('goal-run/start', {
    request: {
      operationId: 'run',
      expected: g.ref,
      selection: { profile: null, model: 'source' },
      mode: 'proposal',
      approval: 'scoped',
    },
  })
  const signal = AbortSignal.timeout(30000)
  let run
  for (;;) {
    const next = once(bus, 'change', { signal })
    void next.catch(() => {})
    run = await req('goal-run/read')
    if (run.phase === 'complete') break
    if (['failed', 'blocked', 'paused'].includes(run.phase))
      throw Error(JSON.stringify([run.phase, run.code, run.reason]))
    await next
  }
  const fact = run.completion.facts.find((e) => e.coverage?.kind === 'symbol-reference')
  assert.deepEqual(fact.coverage.analysis, modelScope)
  assert.deepEqual(proof.coverage.analysis, modelScope)
  const modelSteps = peer.calls.length
  await host.close()
  host = await open()
  await req('open')
  const saved = (await req('goal-run/read')).completion.facts.find((e) => e.id === fact.id)
  assert.deepEqual(saved, fact)
  const original = await req('source/open', {
    anchor: fact.source.anchor,
    index: fact.source.focus.index,
    focus: fact.source.focus,
  })
  assert.equal(original.state, 'excerpt')
  assert.equal(original.path, f.consumer)
  assert.deepEqual(original.analysis, modelScope)
  assert.ok(original.content.includes('shipping(0)'))
  assert.equal(peer.calls.length, modelSteps)
  console.log(
    JSON.stringify({
      graph: modelScope.config,
      programs: modelScope.programs,
      files: modelScope.files,
      citation: original.path + ':' + original.line,
      previewMatches: true,
      afterRestart: true,
      modelSteps,
      reopenModelSteps: 0,
    }),
  )
} finally {
  await host.close()
  await peer.close()
}
