import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createDesktopHost } from '../apps/desktop/src/host.mjs'
import { startLocalModels } from './local-model-server.mjs'

export async function qualifyBackgroundVerification() {
  const runtime = process.env.IH_AUDIT_GATEWAY,
    verifyNode = process.env.IH_NEO_QUALIFY_NODE
  if (!runtime || !verifyNode || !process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT)
    throw Error('Select the native gateway and trusted Linux Node through scripts/test-env.mjs.')
  const root = await mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-background-verify-'),
    ),
    workspace = path.join(root, 'repo'),
    home = path.join(root, 'state')
  await mkdir(workspace)
  await mkdir(path.join(workspace, 'test'))
  const source =
    "import test from 'node:test';import assert from 'node:assert/strict';test('measured process',async()=>{console.log('NEO_BEGIN_'+process.pid);await new Promise(r=>setTimeout(r,8000));assert.equal(9*9,81);console.log('NEO_END_'+process.pid)})\n"
  await writeFile(path.join(workspace, 'test', 'long.test.mjs'), source)
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.autocrlf=false',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@localhost',
        ...args,
      ],
      { cwd: workspace, encoding: 'utf8', windowsHide: true },
    ).trim()
  git('init', '-q')
  git('add', 'test')
  git('commit', '-qm', 'Dedicated long verification')
  const revision = git('rev-parse', 'HEAD'),
    indexBefore = createHash('sha256')
      .update(await readFile(path.join(workspace, '.git', 'index')))
      .digest('hex')
  const events = [],
    listeners = new Set(),
    calls = []
  let jobId, problem
  const peer = await startLocalModels({
    onError: (e) => (problem = e),
    handleTool({ result, offered, body }) {
      const q = body.messages.findLast((m) => m.role === 'user').content
      calls.push({ q, result: result?.id ?? null })
      if (q === 'start validation') {
        assert.ok(offered.includes('start_tests'))
        assert.ok(!offered.includes('verify_tests'))
        if (!result) return { tool: 'start_tests', id: 'start', args: { revision } }
        const job = JSON.parse(result.content)
        jobId = job.id
        assert.equal(job.revision, revision)
        assert.equal(job.status, 'accepted')
        return { text: 'Background verification accepted.' }
      }
      if (q === 'ordinary question') {
        if (!result) return { tool: 'read_job', id: 'inspect', args: { id: jobId } }
        const s = JSON.parse(result.content)
        assert.ok(['running', 'output'].includes(s.status))
        return { text: 'The original verification is still running.' }
      }
      throw Error('Unexpected test input')
    },
  })
  const old = Object.fromEntries(
    ['IH_NEO_MODEL', 'IH_NEO_BASE_URL', 'IH_NEO_PROTOCOL', 'IH_NEO_API_KEY'].map((k) => [k, process.env[k]]),
  )
  Object.assign(process.env, {
    IH_NEO_BASE_URL: peer.baseUrl,
    IH_NEO_MODEL: 'fixture',
    IH_NEO_PROTOCOL: 'chat',
    IH_NEO_API_KEY: 'synthetic',
  })
  const cfg = { workspace, home, runtime, verifyNode },
    host = await createDesktopHost(cfg, (e) => {
      const row = { ...e, at: performance.now() }
      events.push(row)
      for (const f of [...listeners]) f(row)
    })
  const wait = (match) =>
    new Promise((resolve, reject) => {
      const prior = events.find(match)
      if (prior) {
        resolve(prior)
        return
      }
      const failed = (e) =>
        (e.type === 'committed' && e.record.fact.type === 'turn/failed') ||
        (e.type === 'job' && ['failed', 'stopped', 'incomplete', 'unconfirmed'].includes(e.job.status))
      const bad = events.find(failed)
      if (bad) {
        reject(problem ?? Error('Earlier operation failed: ' + JSON.stringify(bad)))
        return
      }
      const timer = setTimeout(() => {
        listeners.delete(f)
        reject(Error('No expected job/turn event within the qualification deadline'))
      }, 85000)
      const f = (e) => {
        if (match(e) || failed(e)) {
          clearTimeout(timer)
          listeners.delete(f)
          if (match(e)) resolve(e)
          else reject(problem ?? Error('Operation failed: ' + JSON.stringify(e)))
        }
      }
      listeners.add(f)
    })
  let cold
  try {
    const { sessionId } = await host.request('create', { mode: 'proposal' })
    await host.request('open', { sessionId })
    await host.request('submit', {
      sessionId,
      inputId: 'original',
      text: 'start validation',
      mode: 'proposal',
    })
    await wait(
      (e) =>
        e.type === 'committed' && e.record.fact.type === 'turn/end' && e.record.fact.inputId === 'original',
    )
    const started = await wait((e) => e.type === 'job' && e.job.id === jobId && e.job.status === 'running')
    const opened = await host.request('open', { sessionId })
    assert.equal(opened.live, null)
    assert.ok(opened.jobs.some((j) => j.id === jobId))
    await host.request('mode', { sessionId, mode: 'read' })
    await host.request('submit', { sessionId, inputId: 'normal', text: 'ordinary question', mode: 'read' })
    const ordinary = await wait(
      (e) =>
        e.type === 'committed' && e.record.fact.type === 'turn/end' && e.record.fact.inputId === 'normal',
    )
    assert.equal(ordinary.record.fact.answer, 'The original verification is still running.')
    const ended = await wait(
      (e) =>
        e.type === 'job' &&
        e.job.id === jobId &&
        ['passed', 'failed', 'stopped', 'incomplete', 'unconfirmed'].includes(e.job.status),
    )
    assert.equal(ended.job.status, 'passed')
    assert.ok(started.at < ordinary.at && ordinary.at < ended.at)
    const receipt = await host.request('job', { sessionId, id: jobId })
    assert.equal(receipt.result.revision, revision)
    assert.equal(receipt.result.treeDrained, true)
    assert.equal(receipt.result.exitCode, 0)
    assert.equal(receipt.result.summary.counts.passed, 1)
    assert.equal(receipt.result.stopRequested, false)
    await host.close()
    cold = await createDesktopHost({ workspace, home, runtime }, () => {})
    const saved = await cold.request('open', { sessionId })
    assert.equal(saved.jobs.find((j) => j.id === jobId).status, 'passed')
    const again = await cold.request('job', { sessionId, id: jobId })
    assert.deepEqual(again.result, receipt.result)
    assert.equal(git('rev-parse', 'HEAD'), revision)
    assert.equal(git('status', '--porcelain'), '')
    assert.equal(
      createHash('sha256')
        .update(await readFile(path.join(workspace, '.git', 'index')))
        .digest('hex'),
      indexBefore,
    )
    assert.equal(calls.filter((c) => c.result === 'start').length, 1)
    return {
      revision,
      jobId,
      runId: receipt.result.runId,
      foregroundCompletedWhileJobWasRunning: true,
      physicalExitCode: receipt.result.exitCode,
      treeDrained: receipt.result.treeDrained,
      passed: receipt.result.summary.counts.passed,
      stdoutSha256: receipt.result.streams.stdout.sha256,
      jobStageOrder: events.filter((e) => e.type === 'job' && e.job.id === jobId).map((e) => e.job.status),
      msFromLaunchToOrdinaryAnswer: Math.round(ordinary.at - started.at),
      msFromOrdinaryAnswerToTerminal: Math.round(ended.at - ordinary.at),
      offlineReceiptIdentical: true,
      sourceTreePreserved: true,
    }
  } catch (e) {
    throw problem ?? e
  } finally {
    await host.close()
    await cold?.close()
    await peer.close()
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await qualifyBackgroundVerification()))
