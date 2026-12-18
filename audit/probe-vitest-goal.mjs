import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter, once } from 'node:events'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../apps/desktop/src/host.mjs'
import { startLocalModels } from './local-model-server.mjs'
const f = JSON.parse(await fs.readFile(process.env.IH_NEO_QUALIFY_VITEST_PROJECT, 'utf8')),
  dir = await fs.mkdtemp(path.join(process.env.IH_NEO_TEST_ROOT ?? tmpdir(), 'goal-vitest-')),
  home = path.join(dir, 'state'),
  runtime = process.env.IH_AUDIT_GATEWAY,
  id = 'suite-goal'
const dep = await withResource(await localWorkspace(f.work, { home, runtime }), async (ws) => {
  await withResource(await ws.location(id, { propose: true }).writer(false), () => {})
  await ws.projectTests.runtime.set(process.env.IH_NEO_QUALIFY_NODE, 0, ws.load.signal)
  return withResource(ws.backgroundJobs(), async (jobs) => {
    const prep = await ws.projectTests.start(
      id,
      { packageDir: '.', revision: f.revision, installRoot: f.work, operationId: 'prepare-goal' },
      jobs,
      ws.load.signal,
      { prepare: true },
    )
    const ready = await jobs.join(id, prep.id)
    assert.equal(ready.status, 'completed')
    return ready.result.dependency.id
  })
})
let jobId,
  judged = 0,
  proof
const peer = await startLocalModels({
  usage: () => ({ prompt_tokens: 60, prompt_tokens_details: { cached_tokens: 30 }, completion_tokens: 7 }),
  handleTool({ body, result }) {
    const user = body.messages.findLast((m) => m.role === 'user')?.content
    if (
      body.messages.some((m) => m.role === 'system' && m.content.includes('independently check progress'))
    ) {
      judged++
      const packet = JSON.parse(user),
        item = packet.evidence.find((e) => e.id === 'job:' + jobId)
      assert.ok(item?.usable)
      proof = JSON.parse(item.summary)
      return {
        text: JSON.stringify({
          status: 'complete',
          reason: 'The requested background suite has a native passing receipt for the original proposal.',
          evidence: ['job:' + jobId],
        }),
      }
    }
    if (!result && jobId)
      return {
        tool: 'report_goal_round',
        id: 'claim',
        args: {
          status: 'complete',
          reason: 'The original suite finished. Check its native receipt.',
          evidence: ['job:' + jobId, 'answer'],
        },
      }
    if (!result) return { tool: 'tool_search', id: 'tools', args: { names: ['start_project_tests'] } }
    if (result.id === 'tools')
      return {
        tool: 'start_project_tests',
        id: 'test',
        args: { revision: f.revision, packageDir: '.', script: 'test:background', dependencyId: dep },
      }
    if (result.id === 'test') {
      jobId = JSON.parse(result.content).id
      return {
        tool: 'report_goal_round',
        id: 'report',
        args: {
          status: 'wait',
          reason: 'The initial receipt only acknowledges the test.',
          nextAction: 'Use the settled native result to verify this revision.',
          jobIds: [jobId],
        },
      }
    }
    return { text: 'The selected test was submitted. Its receipt determines whether it passed.' }
  },
})
Object.assign(process.env, {
  IH_CONFIG_DIR: path.join(dir, 'offline'),
  IH_NEO_PROTOCOL: 'chat',
  IH_NEO_BASE_URL: peer.baseUrl,
  IH_NEO_MODEL: 'local-suite',
  IH_NEO_API_KEY: 'synthetic',
})
const seen = [],
  bus = new EventEmitter(),
  open = () =>
    createDesktopHost({ workspace: f.work, home, runtime, propose: true }, (e) => {
      seen.push(e)
      bus.emit('change')
    })
let host = await open()
const req = (k, p = {}) => host.request(k, { sessionId: id, ...p }),
  until = async (fn) => {
    for (;;) {
      const e = seen.find(fn)
      if (e) return e
      await once(bus, 'change', { signal: AbortSignal.timeout(60000) })
    }
  }
try {
  await req('open')
  const g = await req('goal/edit', {
    command: {
      type: 'create',
      actor: 'user',
      commandId: 'one',
      expected: null,
      objective: 'Verify the long freight test and cite its original completed result.',
    },
  })
  await req('goal-run/start', {
    request: {
      operationId: 'work',
      expected: g.ref,
      selection: { profile: null, model: 'local-suite' },
      mode: 'proposal',
      approval: 'ask-changes',
    },
  })
  const card = await until((e) => e.type === 'approval/pending' && e.item?.tool === 'start_project_tests')
  await req('approval/decide', { token: card.item.token, decision: 'allow' })
  const signal = AbortSignal.timeout(90000)
  let sawWaiting = false,
    out
  for (;;) {
    const next = once(bus, 'change', { signal })
    void next.catch(() => {})
    out = await req('goal-run/read')
    if (out.phase === 'waiting') {
      sawWaiting = true
      assert.equal(judged, 0)
    }
    if (out.phase === 'complete') break
    if (['blocked', 'failed', 'paused'].includes(out.phase))
      throw Error(JSON.stringify([out.phase, out.code, out.reason]))
    await next
  }
  assert.ok(sawWaiting)
  assert.equal(judged, 1)
  assert.equal(proof.recipe, 'vitest:run-v1')
  assert.equal(proof.verdict, 'passed')
  assert.equal(proof.dependencySha256, dep)
  assert.equal(proof.revision, f.revision)
  assert.equal(proof.counts.passed, 1)
  const checks = peer.calls.length
  await host.close()
  host = await open()
  await req('open')
  assert.equal((await req('goal-run/read')).phase, 'complete')
  assert.equal(peer.calls.length, checks)
  console.log(
    JSON.stringify({
      waitedForOriginalJob: sawWaiting,
      verified: proof.verdict,
      recipe: proof.recipe,
      pinnedRevision: proof.revision,
      dependencySha256: dep,
      nativeExit: proof.exitCode,
      countedTests: proof.counts.tests,
      independentChecks: judged,
      reopenModelSteps: 0,
    }),
  )
} finally {
  await host.close()
  await peer.close()
}
