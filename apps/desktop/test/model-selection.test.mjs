import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '@ih-neo/test-support'
import { localWorkspace, modelDirectory, selectModel } from '@ih-neo/local-session'
import { setModelRuntimeFactoryForTest } from '../../../packages/local-session/src/model-runtime-host.mjs'
import { profileRuntime } from '../../../packages/local-session/src/model.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
it.each(['ultra', 'persistent'])(
  'keeps %s out of role controls and inherited provider defaults',
  async (extra) => {
    const row = {
      id: 'fixture',
      configured: true,
      protocol: 'openai-responses',
      selectedDefaultModel: 'test',
      selectedDefaultReasoningEffort: extra,
      models: [{ id: 'test', reasoningEfforts: ['high', 'max', extra] }],
    }
    const mock = {
      directory: async () => [row],
      resolveModel: async () => ({
        status: 'ready',
        binding: {
          providerId: row.id,
          modelId: 'test',
          protocol: row.protocol,
          reasoningEffort: extra,
          reasoningEfforts: ['max', extra],
        },
      }),
    }
    const load = async (name) => {
      throw Error('unexpected access')
    }
    const restore = setModelRuntimeFactoryForTest(async (usedLoad) =>
      usedLoad === load ? mock : undefined,
    )
    try {
      const { choices, preferred } = await modelDirectory(load)
      expect(preferred).toEqual({ profile: row.id, model: 'test' })
      expect(choices[0].reasoningEfforts.at(-1)).toBe('max')
      expect(choices[0].reasoningEfforts).not.toContain(extra)
      await expect(selectModel(load, preferred)).rejects.toMatchObject({ code: 'REASONING_EFFORT_UNAVAILABLE' })
    } finally {
      restore()
    }
  },
)
const cli = fileURLToPath(new URL('../../cli/src/cli.mjs', import.meta.url))
const run = promisify(execFile)
const A = { profile: 'north', model: 'cedar' },
  B = { profile: 'south', model: 'cedar' }
afterEach(() => vi.unstubAllEnvs())
function windowHost(config) {
  const notices = [],
    listeners = new Set()
  const promise = createDesktopHost(config, (n) => {
    notices.push(n)
    for (const fn of listeners) fn(n)
  })
  function wait(id, type = 'turn/end') {
    const find = (n) => n.type === 'committed' && n.record.fact.inputId === id && n.record.fact.type === type
    const match = notices.find(find)
    if (match) return Promise.resolve(match)
    return new Promise((resolve) => {
      const fn = (n) => {
        if (find(n)) {
          listeners.delete(fn)
          resolve(n)
        }
      }
      listeners.add(fn)
    })
  }
  return promise.then((host) => ({ host, wait, notices }))
}
async function fixture() {
  const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-model-choice-'))
  const configDir = path.join(root, 'config'),
    workspace = path.join(root, 'project'),
    home = path.join(root, 'state')
  await mkdir(configDir)
  await mkdir(workspace)
  vi.stubEnv('IH_CONFIG_DIR', configDir)
  vi.stubEnv('IH_NEO_BASE_URL', '')
  vi.stubEnv('IH_NEO_MODEL', '')
  await writeFile(path.join(workspace, 'price.mjs'), 'export const total = 1\n')
  execFileSync('git', ['init', '-q'], { cwd: workspace })
  execFileSync('git', ['add', 'price.mjs'], { cwd: workspace })
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@localhost',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '-qm',
      'initial',
    ],
    { cwd: workspace },
  )
  const packets = [],
    gate = Promise.withResolvers(),
    entered = Promise.withResolvers()
  const start = (label) =>
    startLocalModels({
      async handleTool({ body, offered, result, protocol }) {
        const messages = body.messages ?? body.input
        const user = messages.findLast((m) => m.role === 'user')
        const question = typeof user.content === 'string' ? user.content : user.content[0].text
        packets.push({
          label,
          question,
          offered,
          model: body.model,
          result: result?.id,
          protocol,
          reasoning: body.reasoning,
          chatEffort: body.reasoning_effort,
          thinking: body.thinking,
          outputConfig: body.output_config,
        })
        if (question === 'hold' && !result) {
          entered.resolve()
          await gate.promise
        }
        if (question === 'hold' && !result) return { tool: 'read_file', id: 'p', args: { path: 'price.mjs' } }
        return { text: label + '/' + body.model + ':' + question }
      },
    })
  const north = await start('A'),
    south = await start('B')
  const settings = {
    llm: {
      providers: {
        north: {
          displayName: 'North Lab',
          protocol: 'openai-completions',
          baseURL: north.baseUrl,
          apiKeyEnv: 'NEO_DUMMY',
          models: [{ id: 'cedar', name: 'Cedar' }],
        },
        south: {
          displayName: 'South Lab',
          protocol: 'openai-responses',
          baseURL: south.baseUrl,
          apiKeyEnv: 'NEO_DUMMY',
          models: [{ id: 'cedar', name: 'Cedar' }],
        },
      },
      defaultModel: { provider: 'north', model: 'cedar' },
    },
  }
  const settingsPath = path.join(configDir, 'settings.json'),
    credentials = path.join(configDir, 'credentials.json')
  await writeFile(settingsPath, JSON.stringify(settings))
  await writeFile(credentials, JSON.stringify({ refs: { NEO_DUMMY: 'fictional-evidence-key' } }))
  const config = { workspace, home, runtime }
  return {
    config,
    configDir,
    settings,
    settingsPath,
    credentials,
    north,
    south,
    packets,
    gate,
    entered,
    start: () => windowHost(config),
    close: async () => {
      gate.resolve()
      await north.close()
      await south.close()
    },
  }
}
const submit = (host, sessionId, inputId, text, selection, mode) =>
  host.request('submit', { sessionId, inputId, text, selection, mode })
it.skipIf(!runtime)(
  'advertises the native binding levels for each effective protocol, including a model-row override',
  async () => {
    const f = await fixture()
    const protocols = ['openai-completions', 'openai-responses', 'anthropic-messages', 'gemini', 'bedrock']
    f.settings.llm.providers.north.models = protocols.map((protocol, i) => ({
      id: 'same-name-' + i,
      protocol,
    }))
    f.settings.llm.defaultModel = { provider: 'north', model: 'same-name-1', reasoningEffort: 'high' }
    await writeFile(f.settingsPath, JSON.stringify(f.settings))
    const w = await f.start()
    try {
      const directory = await w.host.request('models')
      expect(directory.preferred).toEqual({ profile: 'north', model: 'same-name-1', reasoningEffort: 'high' })
      const ws = await localWorkspace(f.config.workspace, f.config)
      const native = await profileRuntime(ws.load, f.settingsPath)
      for (let i = 0; i < protocols.length; i++) {
        const model = 'same-name-' + i
        const resolved = await native.resolveModel({ sessionSelection: { provider: 'north', model } })
        expect(resolved.status).toBe('ready')
        expect(directory.choices.find((c) => c.profile === 'north' && c.model === model)).toMatchObject({
          protocol: resolved.binding.protocol,
          reasoningEfforts: resolved.binding.reasoningEfforts,
        })
      }
      expect(f.packets).toEqual([])
    } finally {
      await w.host.close()
      await f.close()
    }
  },
  20000,
)

it.skipIf(!runtime)(
  'sends the queued effort on its original wire, distinguishes default from off and rejects conflicting retries',
  async () => {
    const f = await fixture()
    f.settings.llm.providers.north.models.push({ id: 'claude-sonnet-4-6', protocol: 'anthropic-messages' })
    await writeFile(f.settingsPath, JSON.stringify(f.settings))
    const w = await f.start(),
      high = { ...A, reasoningEffort: 'high' },
      low = { ...A, reasoningEffort: 'low' }
    try {
      await expect(
        submit(w.host, 'main', 'invalid', 'rejected locally', { ...A, reasoningEffort: 'ultra' }, 'read'),
      ).rejects.toMatchObject({ code: 'REASONING_EFFORT_UNAVAILABLE' })
      expect(await w.host.request('list')).toEqual([])
      await submit(w.host, 'main', 'first', 'hold', high, 'read')
      await f.entered.promise
      await submit(w.host, 'main', 'second', 'queued low', low, 'read')
      await expect(submit(w.host, 'main', 'second', 'queued low', high, 'read')).rejects.toMatchObject({
        code: 'INPUT_ID_CONFLICT',
      })
      const opened = await w.host.request('open', { sessionId: 'main' })
      expect(opened.live.selection).toEqual(high)
      expect(opened.pending.find((i) => i.inputId === 'second').selection).toEqual(low)
      f.gate.resolve()
      await w.wait('second')
      for (const [id, choice] of [
        ['responses', { ...B, reasoningEffort: 'max' }],
        ['off', { ...B, reasoningEffort: 'off' }],
        ['default', B],
        ['messages', { profile: 'north', model: 'claude-sonnet-4-6', reasoningEffort: 'high' }],
      ]) {
        await submit(w.host, 'main', id, id, choice, 'read')
        await w.wait(id)
      }
      const packets = f.packets
      expect(packets.filter((p) => p.question === 'hold').map((p) => p.chatEffort)).toEqual(['high', 'high'])
      expect(packets.find((p) => p.question === 'queued low').chatEffort).toBe('low')
      expect(packets.find((p) => p.question === 'responses').reasoning?.effort).toBe('max')
      expect(packets.find((p) => p.question === 'off').reasoning?.effort).toBe('none')
      expect(packets.find((p) => p.question === 'default').reasoning).toBeUndefined()
      expect(packets.find((p) => p.question === 'messages')).toMatchObject({
        protocol: 'messages',
        thinking: { type: 'adaptive' },
        outputConfig: { effort: 'high' },
      })
    } finally {
      f.gate.resolve()
      await w.host.close()
      await f.close()
    }
  },
  30000,
)

it.skipIf(!runtime)(
  'does not substitute the global default for an incomplete explicit launch route',
  async () => {
    const f = await fixture()
    const w = await windowHost({ ...f.config, profile: 'south' })
    try {
      expect((await w.host.request('models')).preferred).toBeNull()
      await expect(submit(w.host, 'main', 'draft', 'private draft', undefined, 'read')).rejects.toMatchObject(
        {
          code: 'MODEL_NOT_CONFIGURED',
        },
      )
      expect(await w.host.request('list')).toEqual([])
      expect(f.packets).toEqual([])
      await submit(w.host, 'main', 'draft', 'private draft', B, 'read')
      await w.wait('draft')
      expect(f.packets.map((p) => p.label)).toEqual(['B'])
    } finally {
      await w.host.close()
      await f.close()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'starts with the configured default and reads a settled receipt after removing that provider',
  async () => {
    const f = await fixture(),
      w = await f.start()
    let cold
    try {
      await submit(w.host, 'main', 'original', 'default request', undefined, 'read')
      await w.wait('original')
      expect(f.packets.map((p) => p.label)).toEqual(['A'])
      await w.host.close()
      delete f.settings.llm.providers.north
      delete f.settings.llm.defaultModel
      await writeFile(f.settingsPath, JSON.stringify(f.settings))
      cold = await f.start()
      const listing = await cold.host.request('models')
      expect(listing.choices.some((c) => c.profile === 'north')).toBe(false)
      expect(listing.preferred).toBeNull()
      const opened = await cold.host.request('open', { sessionId: 'main' })
      expect(opened.lastSelection).toEqual(A)
      expect(await submit(cold.host, 'main', 'original', 'default request', A, 'read')).toMatchObject({
        status: 'completed',
        selection: A,
      })
      await expect(submit(cold.host, 'main', 'original', 'default request', B, 'read')).rejects.toMatchObject(
        { code: 'INPUT_ID_CONFLICT' },
      )
      await expect(submit(cold.host, 'main', 'new', 'new private text', A, 'read')).rejects.toMatchObject({
        code: 'MODEL_CHOICE_UNAVAILABLE',
      })
      expect(f.packets).toHaveLength(1)
    } finally {
      await w.host.close()
      await cold?.host.close()
      await f.close()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'uses the local catalog and freezes route and proposal permissions separately for each queued input',
  async () => {
    const f = await fixture(),
      w = await f.start()
    try {
      const settings = await readFile(f.settingsPath),
        credentials = await readFile(f.credentials)
      const catalog = await w.host.request('models')
      expect(catalog.preferred).toEqual(A)
      expect(catalog.choices).toEqual(
        expect.arrayContaining([
          {
            ...A,
            providerLabel: 'North Lab',
            label: 'Cedar',
            protocol: 'openai-compatible',
            reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
          },
          {
            ...B,
            providerLabel: 'South Lab',
            label: 'Cedar',
            protocol: 'openai-responses',
            reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
          },
        ]),
      )
      expect(JSON.stringify(catalog)).not.toMatch(/fictional-evidence-key|NEO_DUMMY|baseURL|127\.0\.0\.1/)
      expect(await w.host.request('list')).toEqual([])
      expect(f.packets).toEqual([])
      expect(await readFile(f.settingsPath)).toEqual(settings)
      expect(await readFile(f.credentials)).toEqual(credentials)
      await expect(
        submit(w.host, 'main', 'denied', 'private draft', { profile: 'arbitrary', model: 'cedar' }, 'read'),
      ).rejects.toMatchObject({ code: 'MODEL_CHOICE_UNAVAILABLE' })
      expect(await w.host.request('list')).toEqual([])
      const { sessionId: id } = await w.host.request('create', { mode: 'proposal' })
      expect(await w.host.request('open', { sessionId: id })).toMatchObject({ writable: true })
      await submit(w.host, id, 'a', 'hold', A, 'proposal')
      await f.entered.promise
      await w.host.request('mode', { sessionId: id, mode: 'read' })
      await expect(submit(w.host, id, 'denied-write', 'no grant', A, 'proposal')).rejects.toMatchObject({
        code: 'PROPOSAL_PERMISSION_REQUIRED',
      })
      await submit(w.host, id, 'queued', 'later on north', A, 'read')
      await w.host.request('mode', { sessionId: id, mode: 'proposal' })
      await submit(w.host, id, 'switched', 'later on south', B, 'proposal')
      const pending = await w.host.request('open', { sessionId: id })
      expect(pending.live.selection).toEqual(A)
      expect(pending.pending.map((i) => [i.inputId, i.selection])).toEqual([
        ['a', A],
        ['queued', A],
        ['switched', B],
      ])
      await expect(submit(w.host, id, 'queued', 'later on north', B, 'proposal')).rejects.toMatchObject({
        code: 'INPUT_ID_CONFLICT',
      })
      f.settings.llm.providers.north.baseURL = f.south.baseUrl
      await writeFile(f.settingsPath, JSON.stringify(f.settings))
      expect(f.packets.map((p) => p.label)).toEqual(['A'])
      f.gate.resolve()
      await w.wait('switched')
      expect(f.packets.map((p) => [p.label, p.question, p.offered.includes('edit_file')])).toEqual([
        ['A', 'hold', true],
        ['A', 'hold', true],
        ['A', 'later on north', false],
        ['B', 'later on south', true],
      ])
      const final = await w.host.request('open', {
        sessionId: id,
        draft: { inputId: 'queued', text: 'later on north', selection: B },
      })
      expect(final.draftReceipt).toEqual({ inputId: 'queued', matched: false })
      expect(final.lastSelection).toEqual(B)
      const events = final.events.map((r) => r.fact)
      const admissions = events.filter((f) => f.type === 'input/admitted')
      expect(
        admissions.map((f) => [f.binding.profile, f.binding.model, f.binding.fingerprint.length]),
      ).toEqual([
        ['north', 'cedar', 64],
        ['north', 'cedar', 64],
        ['south', 'cedar', 64],
      ])
      expect(JSON.stringify(admissions)).not.toMatch(/fictional-evidence-key|NEO_DUMMY|127\.0\.0\.1/)
      await writeFile(f.settingsPath, settings)
      expect(await readFile(f.credentials)).toEqual(credentials)
      await submit(w.host, id, 'switched', 'later on south', B, 'read')
      expect(f.packets).toHaveLength(4)
    } finally {
      f.gate.resolve()
      await w.host.close()
      await f.close()
    }
  },
  30000,
)
it.skipIf(!runtime).each(['same', 'changed', 'partial'])(
  'restores a queued desktop input by its original route when a CLI writer takes over (%s)',
  async (state) => {
    const f = await fixture(),
      w = await f.start()
    let reopened
    try {
      if (state === 'partial') {
        f.settings.llm.providers.north.headers = { 'X-Fixture-Affinity': 'test-only' }
        await writeFile(f.settingsPath, JSON.stringify(f.settings))
      }
      const { sessionId: id } = await w.host.request('create', { mode: 'proposal' })
      await submit(w.host, id, 'a', 'hold', A, 'proposal')
      await f.entered.promise
      await submit(w.host, id, 'queued', 'survives restart', { ...A, reasoningEffort: 'high' }, 'proposal')
      await w.host.close()
      f.gate.resolve()
      if (state === 'changed') {
        f.settings.llm.providers.north.baseURL = f.south.baseUrl
        await writeFile(f.settingsPath, JSON.stringify(f.settings))
      }
      reopened = await f.start()
      const snapshot = await reopened.host.request('open', { sessionId: id })
      expect(snapshot.writable).toBe(false)
      expect(snapshot.unconfirmed.inputId).toBe('a')
      await reopened.host.request('acknowledge', {
        sessionId: id,
        inputId: 'a',
        start: snapshot.unconfirmed.start,
      })
      expect(f.packets.map((p) => p.question)).toEqual(['hold'])
      const result = await run(
        process.execPath,
        [
          '--no-experimental-sqlite',
          cli,
          'ask',
          '--workspace',
          f.config.workspace,
          '--session',
          id,
          '--input-id',
          'new',
          '--ih-profile',
          'south',
          '--model',
          'cedar',
          '--json',
          'new request',
        ],
        {
          env: {
            ...process.env,
            IH_NEO_HOME: f.config.home,
            IH_NEO_RUNTIME: runtime,
            IH_CONFIG_DIR: f.configDir,
          },
          windowsHide: true,
          timeout: 20000,
        },
      )
      expect(JSON.parse(result.stdout).input.answer).toBe('B/cedar:new request')
      const finished = await reopened.host.request('open', { sessionId: id })
      const actual = finished.events
        .map((r) => r.fact)
        .find((f) => f.inputId === 'queued' && ['turn/end', 'turn/failed'].includes(f.type))
      expect(actual).toMatchObject(
        state === 'same'
          ? { type: 'turn/end', answer: 'A/cedar:survives restart' }
          : {
              type: 'turn/failed',
              code: state === 'partial' ? 'MODEL_BINDING_UNVERIFIABLE' : 'MODEL_BINDING_CHANGED',
              component: 'session',
            },
      )
      const calls = f.packets.filter((p) => p.question === 'survives restart')
      expect(calls.map((p) => [p.label, p.offered.includes('edit_file'), p.chatEffort])).toEqual(
        state === 'same' ? [['A', false, 'high']] : [],
      )
    } finally {
      f.gate.resolve()
      await w.host.close()
      await reopened?.host.close()
      await f.close()
    }
  },
  30000,
)

it.skipIf(!runtime)('routes a side question to its selected model and effort without switching the running turn', async () => {
  const f = await fixture()
  f.settings.llm.providers.south.models.push({ id: 'elm', name: 'Elm' })
  await writeFile(f.settingsPath, JSON.stringify(f.settings))
  const w = await f.start()
  try {
    const parent = { ...A, reasoningEffort: 'high' }
    await submit(w.host, 'main', 'primary', 'hold', parent, 'read')
    await f.entered.promise
    const snap = await w.host.request('open', { sessionId: 'main' })
    const payload = {
      sessionId: 'main', attemptBirth: snap.birth, ifStartedAt: snap.live.start,
      asideId: 'q', text: 'side question', selection: { ...B, model: 'elm', reasoningEffort: 'max' },
    }
    await expect(w.host.request('aside', { ...payload, selection: { ...payload.selection, reasoningEffort: 'invalid' } }))
      .rejects.toMatchObject({ code: 'REASONING_EFFORT_UNAVAILABLE' })
    expect(f.packets).toHaveLength(1)
    await w.host.request('aside', payload)
    await w.wait('primary', 'aside/end')
    expect(f.packets[1]).toMatchObject({ label: 'B', model: 'elm', reasoning: { effort: 'max' }, offered: [] })
    const confirmed = await w.host.request('aside', payload)
    expect(confirmed.status).toBe('completed')
    expect((await w.host.request('open', {sessionId:'main'})).live.selection).toEqual(parent)
    f.gate.resolve()
    await w.wait('primary')
    expect(f.packets.map(p => p.label)).toEqual(['A', 'B', 'A'])
    expect(f.packets.at(-1)).toMatchObject({ model: 'cedar', chatEffort: 'high' })
  } finally {
    f.gate.resolve()
    await w.host.close()
    await f.close()
  }
}, 30000)
