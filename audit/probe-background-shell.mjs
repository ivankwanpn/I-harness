import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { openTextSession } from '@ih-neo/core'
import { commitLogJournal } from '@ih-neo/commit-log-journal'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createOpenAICompatibleClient } from '@ih-neo/model-openai-compatible'
import { systemFetch } from '@ih-neo/http-transport'
import { startLocalModels } from './local-model-server.mjs'

/** Real OS shell gated by its stdin, a native model adapter, two independent lifetimes. */
export async function qualifyBackgroundShell() {
  const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-owned-shell-'))
  const workspace = path.join(root, 'project')
  await mkdir(workspace)
  const ws = await localWorkspace(workspace, {
    home: path.join(root, 'state'),
    runtime: process.env.IH_AUDIT_GATEWAY,
  })
  const notices = [],
    listeners = new Set()
  const jobs = ws.backgroundJobs((e) => {
    notices.push(e)
    for (const f of [...listeners]) f(e)
  })
  const passive = ws.backgroundJobs()
  const wait = (id, status) =>
    new Promise((resolve) => {
      const match = (e) => e.id === id && e.status === status
      const prior = notices.find(match)
      if (prior) {
        resolve(prior)
        return
      }
      const fn = (e) => {
        if (match(e)) {
          listeners.delete(fn)
          resolve(e)
        }
      }
      listeners.add(fn)
    })
  const sha = (s) => createHash('sha256').update(s).digest('hex')
  const sources = new Map(),
    children = new Set(),
    events = []
  let id,
    mainSignal,
    launched = 0,
    activeDuringAnswer
  function shell(signal, stage) {
    const win = process.platform === 'win32',
      child = spawn(win ? process.env.ComSpec || 'cmd.exe' : '/bin/sh', win ? ['/d', '/q'] : ['-s'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    launched++
    children.add(child)
    const closed = once(child, 'close')
    let output = '',
      started = false
    child.stdout.on('data', (bytes) => {
      output += bytes.toString()
      if (!started && output.includes('IH_JOB_READY')) {
        started = true
        stage('running')
        events.push({ event: 'shell-ready', pid: child.pid })
      }
    })
    child.stderr.resume()
    const abort = () => child.kill()
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    else child.stdin.write(win ? '@echo off\r\necho IH_JOB_READY\r\n' : "printf 'IH_JOB_READY\\n'\n")
    return closed.then(([code, exitSignal]) => {
      signal.removeEventListener('abort', abort)
      children.delete(child)
      events.push({ event: 'shell-exit', pid: child.pid, exitCode: code })
      const status = signal.aborted
        ? 'stopped'
        : code === 0 && output.includes('IH_JOB_DONE')
          ? 'passed'
          : 'failed'
      return {
        status,
        result: { pid: child.pid, exitCode: code, signal: exitSignal, output, outputSha256: sha(output) },
      }
    })
  }
  const start = {
    requiresLiveAdmission: true,
    definition: {
      name: 'start_fixture',
      description: 'Start the fixed test shell in the background.',
      inputSchema: { type: 'object', properties: {} },
    },
    async execute(_args, ctx) {
      mainSignal = ctx.signal
      const origin = {
        sessionId: ctx.sessionId,
        inputId: ctx.inputId,
        start: ctx.start,
        request: ctx.request,
        callId: ctx.callId,
        kind: 'fixture-shell',
        revision: 'source-v1',
      }
      const job = await jobs.start(origin, shell, ctx.signal)
      sources.set(job.id, origin)
      return { content: JSON.stringify(job) }
    },
  }
  const status = {
    requiresLiveAdmission: false,
    definition: {
      name: 'read_fixture',
      description: 'Look at a job.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    },
    async execute(args, ctx) {
      return { content: JSON.stringify(await jobs.get(ctx.sessionId, args.id)) }
    },
  }
  let fault
  const peer = await startLocalModels({
    onError: (e) => {
      fault = e
    },
    handleTool({ result, body }) {
      const question = body.messages.findLast((m) => m.role === 'user').content
      if (question === 'start') {
        if (!result) return { tool: 'start_fixture', id: 'begin', args: {} }
        id = JSON.parse(result.content).id
        return { text: 'Accepted ' + id }
      }
      if (question === 'ordinary progress question') {
        if (!result) return { tool: 'read_fixture', id: 'read', args: { id } }
        assert.equal(JSON.parse(result.content).status, 'running')
        return { text: 'The job is still running.' }
      }
      if (question === 'interrupt only this answer') return { text: 'Interruptible answer' }
      throw Error('Unexpected input')
    },
  })
  // Host-injected Neo transport: the retired legacy gateway entry is not loadable.
  const client = createOpenAICompatibleClient({
    baseUrl: peer.baseUrl,
    model: 'fixture',
    providerId: 'neo-fixture',
    apiKey: 'synthetic',
    fetch: systemFetch,
  })
  try {
    await withResource(await ws.location('native').writer(false), async (writer) => {
      const s = await openTextSession(commitLogJournal(writer), ihTextModel(client), {
        tools: [start, status],
      })
      await withResource(s, async (session) => {
        await session.submit('first', 'start')
        assert.equal((await session.settled('first')).answer, 'Accepted ' + id)
        await wait(id, 'running')
        const [child] = children
        assert.ok(child?.pid)
        assert.equal(child.exitCode, null)
        assert.equal(
          (
            await jobs.start(sources.get(id), () => {
              throw Error('Duplicate start')
            })
          ).id,
          id,
        )
        assert.equal((await passive.get('native', id)).owned, false)
        await assert.rejects(passive.cancel('native', id), (e) => e.code === 'JOB_NO_LIVE_OWNER')
        await session.submit('normal', 'ordinary progress question')
        assert.equal((await session.settled('normal')).answer, 'The job is still running.')
        assert.equal(child.exitCode, null)
        assert.equal(process.kill(child.pid, 0), true)
        activeDuringAnswer = child.pid
        events.push({ event: 'ordinary-turn-completed', pid: child.pid })
        const gate = peer.holdNextEnd(),
          partial = Promise.withResolvers(),
          off = session.subscribe((e) => {
            if (e.type === 'assistant/chunk' && e.inputId === 'cancel-foreground') partial.resolve()
          })
        try {
          await session.submit('cancel-foreground', 'interrupt only this answer')
          await partial.promise
          assert.equal((await session.cancel('cancel-foreground')).status, 'stopped')
        } finally {
          off()
          gate.release()
        }
        assert.equal(child.exitCode, null)
        assert.equal(mainSignal.aborted, false)
        events.push({ event: 'foreground-stopped-job-alive', pid: child.pid })
        child.stdin.end(
          process.platform === 'win32'
            ? 'echo IH_JOB_DONE\r\nexit /b 0\r\n'
            : "printf 'IH_JOB_DONE\\n'\nexit 0\n",
        )
        await wait(id, 'passed')
      })
    })
    const saved = await passive.get('native', id)
    const detailed = await passive.get('native', id, true)
    const storage = ws.storage
    const jobRoot = path.join(
      ws.root,
      '.jobs',
      ws.directoryId,
      createHash('sha256').update('native').digest('hex'),
    )
    const record = await withResource(
      await storage.openCommitLog({ root: jobRoot, sessionId: id }, 'read'),
      (log) => log.records().at(-1),
    )
    assert.deepEqual(detailed.receipt, { sequence: record.seq, at: record.at, sha256: record.digest })
    assert.match(detailed.receipt.sha256, /^[a-f0-9]{64}$/)
    assert(Number.isFinite(Date.parse(detailed.receipt.at)))
    assert.deepEqual((await jobs.get('native', id, true)).receipt, detailed.receipt)
    assert.equal(saved.result.pid, activeDuringAnswer)
    assert.equal(saved.result.exitCode, 0)
    assert.ok(saved.result.output.includes('IH_JOB_DONE'))
    const retried = await jobs.start(sources.get(id), () => {
      throw Error('Replayed original work')
    })
    assert.equal(retried.status, 'passed')
    assert.equal(launched, 1)
    const another = await jobs.start({ ...sources.get(id), callId: 'explicit-stop' }, shell)
    await wait(another.id, 'running')
    await jobs.cancel('native', another.id)
    await wait(another.id, 'stopped')
    const stopped = await passive.get('native', another.id)
    assert.equal(stopped.stopRequested, true)
    assert.equal(notices.filter((e) => e.id === id && e.status === 'passed').length, 1)
    return {
      platform: process.platform,
      shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
      primaryJob: id,
      pid: activeDuringAnswer,
      foregroundWasOrdinaryInput: true,
      primaryStarts: 1,
      terminalEvents: 1,
      exitCode: saved.result.exitCode,
      stdoutSha256: saved.result.outputSha256,
      explicitSecondJobStop: stopped.status,
      events,
      modelRequests: peer.calls,
    }
  } catch (e) {
    throw fault ?? e
  } finally {
    for (const child of children) child.kill()
    await jobs.close()
    await passive.close()
    await peer.close()
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await qualifyBackgroundShell()))
