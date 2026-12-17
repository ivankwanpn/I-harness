import { execFile } from 'node:child_process'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it, onTestFinished } from 'vitest'
import { commitLogJournal } from '@ih-neo/commit-log-journal'
import { localWorkspace, modelDirectory, selectModel, withResource } from '@ih-neo/local-session'
import { resolveSettingsPath } from '@ih-neo/provider-config'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
const exec = promisify(execFile)
const sessionId = 'workflow-session'
const runId = 'checkpoints'
const definition = {
  name: 'Checkpoints',
  steps: [
    { name: 'first', text: 'Write a short outline.' },
    { name: 'second', text: 'Review that outline.' },
  ],
}

async function fixture() {
  const dir = await mkdtempDisposable(join(await realpath(tmpdir()), 'neo-workflow-'))
  onTestFinished(() => dir.remove())
  const workspace = join(dir.path, 'workspace')
  const config = join(dir.path, 'settings')
  const file = join(workspace, 'workflow.json')
  await mkdir(workspace)
  await mkdir(config)
  await writeFile(file, JSON.stringify(definition))
  const requests = []
  const peer = await startLocalModels({
    handleTool({ body, path }) {
      requests.push({ model: body.model, path, messages: body.messages })
      return { text: 'Loopback reply ' + requests.length }
    },
  })
  onTestFinished(() => peer.close())
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: dir.path,
    USERPROFILE: dir.path,
    TEMP: dir.path,
    TMP: dir.path,
    TMPDIR: dir.path,
    IH_CONFIG_DIR: config,
    IH_NEO_HOME: join(dir.path, 'state'),
    IH_NEO_RUNTIME: runtime,
    IH_NEO_PROTOCOL: 'chat',
    IH_NEO_MODEL: 'fixture',
    IH_NEO_BASE_URL: peer.baseUrl,
    IH_NEO_API_KEY: 'loopback-only',
  }
  // The gateway also resolves settings and direct model bindings from the environment.
  async function local(task) {
    const previous = process.env
    try {
      process.env = env
      return await withResource(await localWorkspace(workspace), task)
    } finally {
      process.env = previous
    }
  }
  const cli = (...args) => exec(process.execPath, [cliPath, ...args, '--session', sessionId], {
    cwd: workspace, env, windowsHide: true, timeout: 20_000,
  })
  async function json(...args) {
    const result = await cli(...args, '--workspace', workspace).catch(error => {
      if (error.code !== 1 || !error.stdout?.trim()) throw error
      return error
    })
    const data = JSON.parse(result.stdout)
    expect(result.code ?? 0, result.stderr).toBe(data.phase === 'blocked' ? 1 : 0)
    return data
  }
  const workflow = (action, ...args) => json('workflow', action, '--run-id', runId, ...args)
  return { workspace, file, peer, requests, env, local, cli, json, workflow }
}

async function setDefault({ local, peer, env }, { profile, model }) {
  const url = peer.baseUrl + '/' + profile
  await local(async ({ providerSettings, load }) => {
    expect(resolveSettingsPath() === join(env.IH_CONFIG_DIR, 'settings.json')).toBe(true)
    const change = async (action, options) => {
      const result = await providerSettings.change({ action, id: profile, ...options })
      return result.rows.find(row => row.id === profile).revision
    }
    const created = await change('create', { name: profile, protocol: 'openai-completions', url, models: [model] })
    const revision = await change('credential', { revision: created, value: 'loopback-only' })
    await change('default', { revision, model })
    expect((await modelDirectory(load)).preferred).toMatchObject({ profile, model })
  })
  // A CLI falling back to the direct route must also reach the loopback counter.
  env.IH_NEO_BASE_URL = url
  env.IH_NEO_MODEL = model
}

async function seed(local, status) {
  await local(async ws => {
    await withResource(await ws.location(sessionId).writer(false), () => {})
    if (!status) return
    const { binding } = await selectModel(ws.load, {})
    const stopped = new Error('Simulated loss of the workflow owner')
    const start = ws.workflow(sessionId, runId, { action: 'start', definition }, async ({ log, input }) => {
      const journal = commitLogJournal(log)
      const detach = journal.subscribe(() => {})
      try {
        const { inputId, text } = input
        const admitted = await journal.append(0, { type: 'input/admitted', inputId, text, binding })
        if (status === 'started') await journal.append(admitted.revision, { type: 'turn/start', inputId })
        // A committed start may already have reached the model. No terminal fact was saved.
        throw stopped
      } finally {
        detach()
      }
    })
    await expect(start).rejects.toBe(stopped)
  })
}

describe.skipIf(!runtime)('workflow recovery across CLI processes', () => {
  it('keeps the preset profile and model for start and continue after a default change', async () => {
    const f = await fixture()
    const a = { profile: 'profile-a', model: 'model-a' }
    await setDefault(f, a)
    const preset = join(f.workspace, 'preset.json')
    await writeFile(preset, JSON.stringify({ name: 'Outline', instructions: 'Be concise.', model: a }))
    const { preview, digest } = await f.json('preset', '--file', preset)
    expect(preview.rejection).toBeNull()
    const created = await f.json('preset', '--file', preset, '--confirm', digest)
    expect(created.preset.model).toEqual(a)
    await setDefault(f, { profile: 'profile-b', model: 'model-b' })
    expect(f.peer.calls).toHaveLength(0)

    const first = await f.workflow('start', '--file', f.file)
    expect(first).toMatchObject({ phase: 'ready', completed: 1, next: definition.steps[1] })
    expect(f.peer.calls).toHaveLength(1)
    const last = await f.workflow('continue', '--version', first.version)
    expect(last).toMatchObject({ phase: 'completed', completed: 2 })
    expect(await f.workflow('status')).toEqual(last)
    const { inputs } = await f.json('history', '--json')
    expect(f.peer.calls).toEqual(['chat', 'chat'])
    expect.soft(f.requests.map(({ model, path }) => ({ model, path }))).toEqual(
      definition.steps.map(() => ({ model: a.model, path: expect.stringMatching(/^\/profile-a\//) })),
    )
    expect(inputs).toMatchObject(definition.steps.map(({ text }) => ({ text, status: 'completed', binding: a })))
    expect(JSON.stringify(f.requests[1].messages)).toContain(definition.steps[0].text)
  }, 90_000)

  it('rejects --workspace= before reserving or sending a step even when cwd has the session', async () => {
    const f = await fixture()
    await seed(f.local)
    const before = await f.workflow('status')
    expect(before.phase).toBe('idle')
    const { code = 0, stderr } = await f.cli(
      'workflow', 'start', '--workspace=', '--run-id', runId, '--file', f.file,
    ).catch(error => error)
    const after = await f.workflow('status')
    expect({ code, stderr, calls: f.peer.calls, after }).toEqual({
      code: 1, stderr: expect.stringMatching(/\bINVALID_(ARGUMENT|WORKSPACE)\b/), calls: [], after: before,
    })
  }, 60_000)

  it.each([
    ['queued', 'recover', 'ready', 'completed', 1],
    ['started', 'recover', 'blocked', 'interrupted', 0],
    ['queued', 'cancel', 'cancelled', 'cancelled', 0],
    ['started', 'cancel', 'cancelled', 'interrupted', 0],
  ])('settles a %s step on %s without replaying a started turn', async (initial, action, phase, status, calls) => {
    const f = await fixture()
    await seed(f.local, initial)
    const waiting = await f.workflow('status')
    expect(waiting).toMatchObject({ phase: 'waiting', completed: 0, step: { status: initial, attempt: 1 } })
    expect(f.peer.calls).toHaveLength(0)
    const { inputId } = waiting.step
    // Count even if the command exits in error or reports an incorrect workflow phase.
    onTestFinished(() => expect(f.peer.calls).toHaveLength(calls))
    const result = await f.workflow(action, '--version', waiting.version)
    expect(result).toMatchObject({
      phase, completed: status === 'completed' ? 1 : 0, step: { inputId, status, number: 1, attempt: 1 },
    })
    expect(result.version).not.toBe(waiting.version)
    await expect(f.workflow('recover', '--version', waiting.version)).rejects.toMatchObject({
      stderr: expect.stringContaining('WORKFLOW_CHANGED'),
    })
    expect(await f.workflow('status')).toEqual(result)
    const { inputs } = await f.json('history', '--json')
    expect(inputs).toMatchObject([{ inputId, status, text: definition.steps[0].text }])
    if (calls) expect(f.requests[0].messages.at(-1).content).toBe(definition.steps[0].text)
  }, 90_000)
})
