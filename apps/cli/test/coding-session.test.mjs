import fs from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { selectModel } from '@ih-neo/local-session'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { setModelRuntimeFactoryForTest } from '../../../packages/local-session/src/model-runtime-host.mjs'
const entry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
function cli(args, environment, stdin = '', onSpawn) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...environment }
    for (const [name, value] of Object.entries(environment)) if (value === undefined) delete env[name]
    const child = spawn(process.execPath, ['--no-experimental-sqlite', entry, ...args], {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    onSpawn?.(child)
    let out = '',
      err = ''
    child.stdout.setEncoding('utf8').on('data', (s) => (out += s))
    child.stderr.setEncoding('utf8').on('data', (s) => (err += s))
    const guard = setTimeout(() => child.kill(), 30000)
    child.once('error', (e) => {
      clearTimeout(guard)
      reject(e)
    })
    child.once('close', (rc, signal) => {
      clearTimeout(guard)
      resolve({ rc, signal, out, err })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(stdin)
  })
}
const gateway = process.env.IH_AUDIT_GATEWAY

it.skipIf(!gateway)(
  'locates a symbol without a filename and rereads the observed workspace version',
  async () => {
    const root = await fs.mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-symbol-'))
    const workspace = path.join(root, 'workspace')
    await fs.mkdir(path.join(workspace, 'lib'), { recursive: true })
    await fs.writeFile(
      path.join(workspace, 'lib', 'rates.ts'),
      '// 🦊\r\nexport function quoteFreight() { return 19 }\r\n',
    )
    await fs.writeFile(path.join(workspace, 'checkout.ts'), 'const cost = quoteFreight()\n')
    const offers = []
    let hits
    const peer = await startLocalModels({
      handleTool({ offered, result }) {
        offers.push(offered)
        if (!result) return { tool: 'search_text', id: 'search', args: { pattern: 'quoteFreight' } }
        if (result.id === 'search') {
          if (!offered.includes('search_text')) return { text: 'Search unavailable' }
          hits = JSON.parse(result.content)
          const hit = hits.matches.find((m) => m.preview.includes('function'))
          return {
            tool: 'read_file',
            id: 'reread',
            args: { path: hit.path, version: hit.version, offset: hit.offset },
          }
        }
        return { text: 'Verified ' + JSON.parse(result.content).content.trim() }
      },
    })
    try {
      const run = await cli(
        [
          'ask',
          '--workspace',
          workspace,
          '--session',
          'symbols',
          '--input-id',
          'locate',
          '--json',
          'Where is quoteFreight defined and used?',
        ],
        {
          IH_NEO_HOME: path.join(root, 'state'),
          IH_NEO_RUNTIME: gateway,
          IH_NEO_BASE_URL: peer.baseUrl,
          IH_NEO_PROTOCOL: 'chat',
          IH_NEO_MODEL: 'fixture',
          IH_NEO_API_KEY: 'synthetic',
        },
      )
      expect(offers[0]).toContain('search_text')
      expect(run.rc, run.err).toBe(0)
      expect(hits.source).toBe('workspace')
      expect(hits.matches.map((m) => [m.path, m.line])).toEqual([
        ['checkout.ts', 1],
        ['lib/rates.ts', 2],
      ])
      expect(run.out).toContain('Verified quoteFreight() { return 19 }')
    } finally {
      await peer.close()
    }
  },
  30000,
)

it.skipIf(!gateway).each(['chat', 'responses', 'messages'])(
  'finishes from the last committed tool result when the allowance is spent on %s',
  async (protocol) => {
    const root = await fs.mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-last-tool-'))
    const workspace = path.join(root, 'workspace')
    await fs.mkdir(workspace)
    await fs.writeFile(path.join(workspace, 'source.txt'), 'original evidence')
    const offers = []
    let insist = false
    const read = { tool: 'read_file', id: 'first', args: { path: 'source.txt' } }
    const peer = await startLocalModels({
      handleTool({ offered, result }) {
        offers.push(offered)
        if (!result || offered.length || insist) return { ...read, id: result ? 'extra' : read.id }
        return { text: JSON.parse(result.content).content }
      },
    })
    const env = {
      IH_NEO_HOME: path.join(root, 'state'),
      IH_NEO_RUNTIME: gateway,
      IH_NEO_BASE_URL: peer.baseUrl,
      IH_NEO_MODEL: 'fixture',
      IH_NEO_PROTOCOL: protocol,
    }
    const ask = (id) =>
      cli(
        ['ask', '--workspace', workspace, '--session', id, '--input-id', id, '--max-tool-calls', '1', '--json', 'Read source.txt'],
        env,
      )
    try {
      const completed = await ask('permitted')
      expect(completed.rc, completed.err).toBe(0)
      expect(JSON.parse(completed.out).input).toMatchObject({ status: 'completed', answer: 'original evidence' })
      insist = true
      const refused = await ask('insists')
      expect(refused.rc).toBe(1)
      expect(JSON.parse(refused.out).input).toMatchObject({
        status: 'failed',
        component: 'session',
        code: 'TOOL_CALL_LIMIT',
      })
      // Todo bookkeeping and the catalog inspector share the first offer.
      // Once the allowance is spent the final response gets no tools at all.
      const initial = ['todo_write', 'read_file', 'read_files', 'find_files', 'search_text', 'tool_search', 'get_tool_details']
      expect(offers).toEqual([initial, [], initial, []])
      const history = await cli(
        ['history', '--workspace', workspace, '--session', 'insists', '--events', '--json'],
        env,
      )
      expect(history.rc, history.err).toBe(0)
      expect(JSON.parse(history.out).events.map((r) => r.fact.type)).toEqual([
        'input/admitted', 'turn/start', 'tool/request', 'tool/result', 'turn/failed',
      ])
    } finally {
      await peer.close()
    }
  },
  30000,
)

it.skipIf(!gateway || !process.env.IH_NEO_QUALIFY_NODE)(
  'recovers the exact verified run after the model reply is lost, without relaunching the tests',
  async () => {
    const root = await fs.mkdtemp(
        path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-lost-verify-'),
      ),
      workspace = path.join(root, 'project')
    await fs.mkdir(workspace)
    await fs.mkdir(path.join(workspace, 'test'))
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'user.name=Test',
          '-c',
          'user.email=qa@localhost',
          '-c',
          'commit.gpgSign=false',
          ...args,
        ],
        { cwd: workspace, encoding: 'utf8', windowsHide: true },
      ).trim()
    git('init', '-q')
    await fs.writeFile(
      path.join(workspace, 'test', 'receipt.test.mjs'),
      "import test from 'node:test';test('receipt',()=>{})\n",
    )
    git('add', '--', 'test')
    git('commit', '-qm', 'Verification fixture')
    const revision = git('rev-parse', 'HEAD'),
      reached = Promise.withResolvers(),
      release = Promise.withResolvers()
    let resultCount = 0
    const peer = await startLocalModels({
      async handleTool({ offered, result }) {
        if (!result) {
          expect(offered).toContain('verify_tests')
          return { tool: 'verify_tests', id: 'verify', args: { revision } }
        }
        const receipt = JSON.parse(result.content)
        resultCount++
        reached.resolve(receipt)
        await release.promise
        return { text: 'test receipt observed' }
      },
    })
    const env = {
      IH_NEO_HOME: path.join(root, 'state'),
      IH_NEO_RUNTIME: gateway,
      IH_NEO_BASE_URL: peer.baseUrl,
      IH_NEO_PROTOCOL: 'chat',
      IH_NEO_MODEL: 'fixture',
      IH_NEO_API_KEY: 'fixture',
    }
    const common = ['--workspace', workspace, '--session', 'verify', '--json']
    const ask = [
      'ask',
      ...common,
      '--propose',
      '--verify-node',
      process.env.IH_NEO_QUALIFY_NODE,
      '--input-id',
      'spent',
      'Verify the selected commit.',
    ]
    let worker
    const running = cli(ask, env, '', (child) => {
      worker = child
    })
    try {
      const receipt = await Promise.race([
        reached.promise,
        running.then((r) => {
          throw Error(r.err || r.out)
        }),
      ])
      expect(receipt).toMatchObject({
        verdict: 'passed',
        revision,
        treeDrained: true,
        summary: { counts: { tests: 1, passed: 1 } },
      })
      worker.kill()
      await running
      release.resolve()
      const history = await cli(['history', ...common, '--events'], {
        ...env,
        IH_NEO_MODEL: '',
        IH_NEO_BASE_URL: '',
      })
      const last = JSON.parse(history.out).events.at(-1).fact
      expect(last.type).toBe('tool/result')
      expect(JSON.parse(last.content)).toEqual(receipt)
      const again = await cli(ask, env)
      expect(again.rc).toBe(1)
      expect(again.err).toContain('TURN_OUTCOME_UNKNOWN')
      const offline = await cli(ask, { ...env, IH_NEO_BASE_URL: '', IH_NEO_MODEL: '' })
      expect(offline.rc).toBe(1)
      expect(offline.err).toContain('TURN_OUTCOME_UNKNOWN')
      expect(resultCount).toBe(1)
      expect(peer.calls).toEqual(['chat', 'chat'])
      expect(git('status', '--porcelain')).toBe('')
    } finally {
      release.resolve()
      if (worker?.exitCode === null && !worker.killed) worker.kill()
      await running
      await peer.close()
    }
  },
  60000,
)

it.skipIf(!gateway)(
  'pages backwards over a committed prefix even after another process appends',
  async () => {
    const root = await fs.mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-page-'))
    const workspace = path.join(root, 'workspace')
    await fs.mkdir(workspace)
    const peer = await startLocalModels()
    const env = {
      IH_NEO_HOME: path.join(root, 'state'),
      IH_NEO_RUNTIME: gateway,
      IH_NEO_PROTOCOL: 'chat',
      IH_NEO_BASE_URL: peer.baseUrl,
      IH_NEO_MODEL: 'fixture',
    }
    const offline = { ...env, IH_NEO_BASE_URL: '', IH_NEO_MODEL: '' }
    const common = ['--workspace', workspace, '--session', 'pages', '--json']
    const ask = (id) => cli(['ask', ...common, '--input-id', id, id], env)
    const page = async (...options) => {
      const res = await cli(['history', ...common, '--events', ...options], offline)
      expect(res.rc, res.err).toBe(0)
      return JSON.parse(res.out)
    }
    try {
      expect((await ask('one')).rc).toBe(0)
      expect((await ask('two')).rc).toBe(0)
      const full = (await page()).events,
        latest = await page('--limit', '2')
      expect([latest.headRevision, latest.events.map((e) => e.revision)]).toEqual([6, [5, 6]])
      expect(latest.nextBefore).toMatch(/^5\.[0-9a-f]{64}$/)
      expect((await ask('three')).rc).toBe(0)
      const middle = await page('--before', latest.nextBefore, '--limit', '2')
      expect(middle.headRevision).toBe(9)
      const earliest = await page('--before', middle.nextBefore)
      expect(earliest.nextBefore).toBeNull()
      expect([...earliest.events, ...middle.events, ...latest.events]).toEqual(full)
      const stale = await cli(['history', ...common, '--events', '--before', '5.' + '0'.repeat(64)], offline)
      expect(stale.rc).toBe(1)
      expect(stale.out).toBe('')
      expect(stale.err).toContain('STALE_HISTORY_CURSOR')
      for (const [flag, argument, error] of [
        ['--before', 'NaN', 'INVALID_HISTORY_CURSOR'],
        ['--limit', '257', 'INVALID_HISTORY_LIMIT'],
      ]) {
        const bad = await cli(['history', ...common, '--events', flag, argument], offline)
        expect(bad.rc).toBe(1)
        expect(bad.err).toContain(error)
      }
      expect(peer.calls).toEqual(['chat', 'chat', 'chat'])
    } finally {
      await peer.close()
    }
  },
  45000,
)

it.skipIf(!gateway)(
  'returns a settled receipt offline while another writer owns unrelated queued work',
  async () => {
    const root = await fs.mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-offline-receipt-'),
    )
    const workspace = path.join(root, 'workspace'),
      state = path.join(root, 'state')
    await fs.mkdir(workspace)
    const peer = await startLocalModels()
    const env = {
      IH_NEO_HOME: state,
      IH_NEO_RUNTIME: gateway,
      IH_NEO_BASE_URL: peer.baseUrl,
      IH_NEO_PROTOCOL: 'chat',
      IH_NEO_MODEL: 'fixture',
    }
    const offline = { ...env, IH_NEO_MODEL: '', IH_NEO_BASE_URL: '' }
    const ask = [
      'ask',
      '--workspace',
      workspace,
      '--session',
      'receipts',
      '--input-id',
      'delivered',
      '--json',
      'hello',
    ]
    const native = neoCommitLog
    try {
      const first = await cli(ask, env)
      expect(first.rc, first.err).toBe(0)
      const dirs = await fs.readdir(path.join(state, 'sessions'))
      expect(dirs).toHaveLength(1)
      const journalRoot = path.join(state, 'sessions', dirs[0])
      const log = await native.openCommitLog({ root: journalRoot, sessionId: 'receipts' }, 'write')
      let disk, bytes
      try {
        await log.append({
          ops: [
            {
              kind: 'meta',
              patch: {
                neoTextFact: {
                  type: 'input/admitted',
                  inputId: 'queued',
                  text: 'wait for the next execution host',
                },
              },
            },
          ],
        })
        const files = (await fs.readdir(journalRoot, { recursive: true })).filter((f) => f.endsWith('.jsonl'))
        expect(files).toHaveLength(1)
        disk = path.join(journalRoot, files[0])
        bytes = await fs.readFile(disk)
        for (const runtime of [offline, env]) {
          const repeated = await cli(ask, runtime)
          expect(repeated.rc, repeated.err).toBe(0)
          expect(JSON.parse(repeated.out)).toEqual(JSON.parse(first.out))
        }
        const conflict = await cli([...ask.slice(0, -1), 'different text'], offline)
        expect(conflict.rc).toBe(1)
        expect(conflict.err).toContain('INPUT_ID_CONFLICT')
        expect(await fs.readFile(disk)).toEqual(bytes)
      } finally {
        await log.close()
      }
      await fs.appendFile(disk, '{"partial":')
      bytes = await fs.readFile(disk)
      const fromTornPrefix = await cli(ask, env)
      expect(fromTornPrefix.rc, fromTornPrefix.err).toBe(0)
      expect(JSON.parse(fromTornPrefix.out)).toEqual(JSON.parse(first.out))
      expect(await fs.readFile(disk)).toEqual(bytes)
      expect(peer.calls).toEqual(['chat'])
      const read = await cli(
        ['history', '--workspace', workspace, '--session', 'receipts', '--json'],
        offline,
      )
      expect(JSON.parse(read.out).inputs.map((i) => i.status)).toEqual(['completed', 'queued'])
    } finally {
      await peer.close()
    }
  },
  45000,
)

it.skipIf(!gateway).each(['chat', 'responses', 'messages'])(
  'streams progress from a real %s CLI before the provider is allowed to finish',
  async (protocol) => {
    const root = await fs.mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-live-progress-'),
    )
    const workspace = path.join(root, 'workspace')
    await fs.mkdir(workspace)
    await fs.writeFile(path.join(workspace, 'note.txt'), 'internal file body only')
    const arrived = Promise.withResolvers(),
      allowToolCall = Promise.withResolvers()
    const peer = await startLocalModels({
      async handleTool({ result }) {
        if (result) {
          expect(result.content).toContain('internal file body only')
          return { text: 'checked' }
        }
        arrived.resolve()
        await allowToolCall.promise
        return { tool: 'read_file', id: 'call', args: { path: 'note.txt' } }
      },
    })
    const end = peer.holdNextEnd()
    const env = {
      IH_NEO_HOME: path.join(root, 'state'),
      IH_NEO_RUNTIME: gateway,
      IH_NEO_BASE_URL: peer.baseUrl,
      IH_NEO_PROTOCOL: protocol,
      IH_NEO_MODEL: 'fixture',
      IH_NEO_API_KEY: 'fixture',
    }
    const common = ['--workspace', workspace, '--session', 'progress']
    const ask = ['ask', ...common, '--input-id', 'same', '--stream-json', 'inspect']
    const starting = Promise.withResolvers(),
      chunk = Promise.withResolvers(),
      events = []
    let buffer = '',
      malformed
    const running = cli(ask, env, '', (child) => {
      child.stdout.on('data', (part) => {
        buffer += part
        const rows = buffer.split('\n')
        buffer = rows.pop()
        for (const row of rows) {
          try {
            const event = JSON.parse(row)
            events.push(event)
            if (event.phase === 'requesting') starting.resolve()
            if (event.type === 'assistant/chunk') chunk.resolve()
          } catch (error) {
            malformed = error
          }
        }
      })
    })
    const beforeExit = (promise) =>
      Promise.race([
        promise,
        running.then((r) => {
          throw Error('CLI exited before live event: ' + r.err)
        }),
      ])
    try {
      await beforeExit(Promise.all([starting.promise, arrived.promise]))
      expect(events.some((e) => e.type === 'assistant/chunk' || e.type === 'result')).toBe(false)
      allowToolCall.resolve()
      await beforeExit(chunk.promise)
      expect(end.expired()).toBe(false)
      expect(events.some((e) => e.type === 'turn/end' || e.type === 'result')).toBe(false)
      const reading = await cli(['history', ...common, '--events', '--json'], env)
      expect(reading.rc, reading.err).toBe(0)
      const durable = JSON.parse(reading.out).events.map((r) => r.fact.type)
      expect(durable).toEqual(['input/admitted', 'turn/start', 'tool/request', 'tool/result'])
      expect(end.expired()).toBe(false)
      end.release()
      const result = await running
      expect(result.rc, result.err).toBe(0)
      expect(malformed).toBeUndefined()
      expect(result.out).not.toContain('internal file body only')
      expect(events.filter((e) => e.phase === 'requesting').map((e) => e.step)).toEqual([2, 4])
      expect(
        events
          .filter((e) => e.type === 'assistant/chunk')
          .map((e) => e.text)
          .join(''),
      ).toBe('checked')
      expect(events.at(-2)).toMatchObject({ type: 'turn/end', revision: 5 })
      expect(events.at(-1)).toMatchObject({
        type: 'result',
        sessionId: 'progress',
        inputId: 'same',
        input: { status: 'completed', answer: 'checked' },
      })
      const duplicate = await cli(ask, env)
      expect(duplicate.rc, duplicate.err).toBe(0)
      expect(JSON.parse(duplicate.out).type).toBe('result')
      expect(peer.calls).toEqual([protocol, protocol])
    } finally {
      allowToolCall.resolve()
      end.release()
      await running
      await peer.close()
    }
  },
  45000,
)

it('honors the selected profile output cap on every request, including when no CLI override is given', async () => {
  const binding = {
    providerId: 'test',
    modelId: 'fixture',
    maxOutputTokens: 512,
    client: { stream: (request) => request.maxOutputTokens },
  }
  const load = async (name) => {
    throw Error('Unexpected module')
  }
  const restore = setModelRuntimeFactoryForTest(async (usedLoad) =>
    usedLoad === load ? { resolveModel: async () => ({ status: 'ready', binding }) } : undefined,
  )
  try {
    for (const [requested, expected] of [
      [undefined, 512],
      [300, 300],
      [1000, 512],
    ]) {
      const client = await selectModel(load, { profile: 'test', model: 'fixture', maxOutputTokens: requested })
      expect(client.stream({})).toBe(expected)
    }
  } finally {
    restore()
  }
})

it.skipIf(!gateway)(
  'selects an existing named provider without changing its configuration or credentials',
  async () => {
    const root = await fs.mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT || os.tmpdir(), 'neo-profile-'),
    )
    const config = path.join(root, 'config'),
      workspace = path.join(root, 'workspace')
    await fs.mkdir(config)
    await fs.mkdir(workspace)
    await fs.writeFile(path.join(workspace, 'file.txt'), 'profile-bound-content')
    const peer = await startLocalModels({ readFile: 'file.txt' })
    const settingsFile = path.join(config, 'settings.json'),
      credentialFile = path.join(config, 'credentials.json')
    const settings = JSON.stringify({
      llm: {
        providers: {
          selected: {
            protocol: 'openai-responses',
            baseURL: peer.baseUrl,
            apiKeyEnv: 'NEO_FIXTURE_CREDENTIAL',
            models: [{ id: 'fixture', contextWindow: 32000 }],
          },
        },
        defaultModel: { provider: 'selected', model: 'fixture' },
      },
    })
    const credentials = JSON.stringify({ refs: { NEO_FIXTURE_CREDENTIAL: 'synthetic-not-for-output' } })
    await fs.writeFile(settingsFile, settings)
    await fs.writeFile(credentialFile, credentials)
    const env = {
      IH_NEO_RUNTIME: gateway,
      IH_NEO_HOME: path.join(root, 'state'),
      IH_CONFIG_DIR: config,
      IH_NEO_BASE_URL: 'http://127.0.0.1:1',
      IH_NEO_MODEL: '',
      IH_NEO_API_KEY: '',
    }
    try {
      const args = [
        'ask',
        '--workspace',
        workspace,
        '--session',
        'profile',
        '--input-id',
        'p',
        '--ih-profile',
        'selected',
        '--model',
        'fixture',
        '--max-tool-calls',
        '3',
        '--max-output-tokens',
        '800',
        '--json',
        'Inspect file.txt',
      ]
      const ask = await cli(args, env)
      expect(ask.rc, ask.err + ' ' + ask.out).toBe(0)
      expect(JSON.parse(ask.out).input.answer).toContain('profile-bound-content')
      expect(ask.out + ask.err).not.toContain('synthetic-not-for-output')
      expect(peer.calls).toEqual(['responses', 'responses'])
      const wrong = [...args]
      wrong[wrong.indexOf('selected')] = 'not-present'
      wrong[wrong.indexOf('p')] = 'new-with-missing-profile'
      const refused = await cli(wrong, env)
      expect(refused.rc).not.toBe(0)
      expect(peer.calls).toHaveLength(2)
      const capped = [...args]
      capped[capped.indexOf('3')] = '0'
      expect((await cli(capped, env)).rc).not.toBe(0)
      expect(await fs.readFile(settingsFile, 'utf8')).toBe(settings)
      expect(await fs.readFile(credentialFile, 'utf8')).toBe(credentials)
    } finally {
      await peer.close()
    }
  },
)

it.skipIf(!gateway)(
  'fixes a coding task via real proposal commits and validates the resulting program while the original checkout stays dirty',
  async () => {
    const root = await fs.mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT || os.tmpdir(), 'neo-cli-edit-'),
    )
    const workspace = path.join(root, 'repo')
    await fs.mkdir(workspace)
    const git = (args) =>
      execFileSync(
        'git',
        [
          '--no-optional-locks',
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
      )
    git(['init', '-q'])
    await fs.mkdir(path.join(workspace, 'src'))
    const src = 'export function sum(a,b) { return a - b }\n'
    await fs.writeFile(path.join(workspace, 'src', 'math.mjs'), src)
    git(['add', '.'])
    git(['commit', '-qm', 'Base'])
    const original = git(['rev-parse', 'HEAD']).trim()
    await fs.writeFile(path.join(workspace, 'src', 'math.mjs'), 'uncommitted work\n')
    const spec =
      "import assert from 'node:assert/strict'\nimport {sum} from '../src/math.mjs'\nassert.equal(sum(2,3),5)\n"
    const peer = await startLocalModels({
      handleTool({ offered, result }) {
        if (!offered.includes('edit_file')) return { text: 'read only' }
        if (!result) return { tool: 'read_file', id: 'inspect', args: { path: 'src/math.mjs' } }
        const r = JSON.parse(result.content)
        if (result.id === 'inspect') {
          expect(r.content).toBe(src)
          return {
            tool: 'edit_file',
            id: 'fix',
            args: {
              path: r.path,
              version: r.version,
              revision: r.revision,
              oldText: 'a - b',
              newText: 'a + b',
            },
          }
        }
        if (result.id === 'fix')
          return {
            tool: 'create_file',
            id: 'test',
            args: { path: 'test/sum.mjs', revision: r.revision, content: spec },
          }
        expect(result.id).toBe('test')
        return { text: 'Added the sum fix and its verification.' }
      },
    })
    const env = {
      IH_NEO_RUNTIME: gateway,
      IH_NEO_HOME: path.join(root, 'state'),
      IH_NEO_PROTOCOL: 'responses',
      IH_NEO_BASE_URL: peer.baseUrl,
      IH_NEO_API_KEY: 'fixture',
      IH_NEO_MODEL: 'fixture',
    }
    const common = ['--workspace', workspace, '--session', 'patch', '--json']
    try {
      const answer = await cli(
        ['ask', ...common, '--propose', '--input-id', 'fix-it', 'Fix sum and add its test.'],
        env,
      )
      expect(answer.rc, answer.err + ' ' + answer.out).toBe(0)
      const { input, proposal } = JSON.parse(answer.out)
      expect(input.status).toBe('completed')
      expect(proposal.base).toBe(original)
      expect(git(['rev-list', '--count', original + '..' + proposal.ref]).trim()).toBe('2')
      const patch = await cli(['diff', ...common], { ...env, IH_NEO_BASE_URL: '', IH_NEO_MODEL: '' })
      expect(patch.rc, patch.err).toBe(0)
      expect(JSON.parse(patch.out).diff).toContain('+export function sum(a,b) { return a + b }')
      expect(git(['rev-parse', 'HEAD']).trim()).toBe(original)
      expect(await fs.readFile(path.join(workspace, 'src', 'math.mjs'), 'utf8')).toBe('uncommitted work\n')
      const exportDir = path.join(root, 'verify')
      await fs.mkdir(path.join(exportDir, 'src'), { recursive: true })
      await fs.mkdir(path.join(exportDir, 'test'))
      for (const f of ['src/math.mjs', 'test/sum.mjs'])
        await fs.writeFile(path.join(exportDir, f), git(['show', proposal.revision + ':' + f]))
      // Run only the two known synthetic fixtures after verifying both byte strings.
      expect(await fs.readFile(path.join(exportDir, 'src/math.mjs'), 'utf8')).toBe(
        src.replace('a - b', 'a + b'),
      )
      expect(await fs.readFile(path.join(exportDir, 'test/sum.mjs'), 'utf8')).toBe(spec)
      expect(
        spawnSync(process.execPath, ['test/sum.mjs'], { cwd: exportDir, windowsHide: true }).status,
      ).toBe(0)
      const replay = await cli(
        ['ask', ...common, '--propose', '--input-id', 'fix-it', 'Fix sum and add its test.'],
        env,
      )
      expect(replay.rc, replay.err).toBe(0)
      expect(JSON.parse(replay.out).proposal.revision).toBe(proposal.revision)
      expect(peer.calls).toHaveLength(4)
      // Isolate a cut after Git published the last commit and before its journal result.
      const [namespace] = await fs.readdir(path.join(env.IH_NEO_HOME, 'sessions'))
      const directory = path.join(env.IH_NEO_HOME, 'sessions', namespace, 'patch')
      const generation = (await fs.readdir(directory)).find((n) => /^session\.v\d+\.jsonl$/.test(n))
      const lines = (await fs.readFile(path.join(directory, generation), 'utf8')).trimEnd().split('\n')
      const cut = lines.findIndex((line) => {
        const f = JSON.parse(line).ops[0]?.patch?.neoTextFact
        return f?.type === 'tool/result' && f.callId === 'test'
      })
      expect(cut).toBeGreaterThan(0)
      const cutHome = path.join(root, 'cut-state'),
        cutDirectory = path.join(cutHome, 'sessions', namespace, 'patch')
      await fs.mkdir(cutDirectory, { recursive: true })
      await fs.writeFile(path.join(cutDirectory, generation), lines.slice(0, cut).join('\n') + '\n')
      const uncertain = { ...env, IH_NEO_HOME: cutHome }
      const afterCut = await cli(['diff', ...common], uncertain)
      expect(JSON.parse(afterCut.out)).toMatchObject({
        revision: proposal.revision,
        operation: proposal.operation,
      })
      expect(proposal.operation).toMatch(/^[a-f0-9]{64}$/)
      const retry = await cli(
        ['ask', ...common, '--propose', '--input-id', 'fix-it', 'Fix sum and add its test.'],
        uncertain,
      )
      expect(retry.rc).toBe(1)
      expect(retry.err).toContain('TURN_OUTCOME_UNKNOWN')
      expect(peer.calls).toHaveLength(4)
      expect(git(['rev-list', '--count', original + '..' + proposal.ref]).trim()).toBe('2')
      const passive = await cli(['ask', ...common, '--input-id', 'view-only', 'Discuss the proposal.'], env)
      expect(passive.rc, passive.err).toBe(0)
      expect(JSON.parse(passive.out).input.answer).toBe('read only')
      expect(git(['rev-parse', proposal.ref]).trim()).toBe(proposal.revision)
      console.log(
        'NEO_GIT_PROPOSAL',
        JSON.stringify({
          commits: 2,
          modelRequestsForChange: 4,
          verifiedTestExit: 0,
          workingFilePreserved: true,
          headPreserved: true,
          duplicateReissued: false,
          readonlyFollowup: true,
          publishedBeforeJournalResultRecovered: true,
        }),
      )
    } finally {
      await peer.close()
    }
  },
  90000,
)
it.skipIf(!gateway).each(['chat', 'responses', 'messages'])(
  'reads real source, sends the matching tool result and reopens the CLI session with %s',
  async (protocol) => {
    const root = await fs.mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT || os.tmpdir(), 'neo-cli-'),
    )
    const workspace = path.join(root, 'workspace'),
      home = path.join(root, 'state'),
      file = 'src/answer.ts'
    await fs.mkdir(path.join(workspace, 'src'), { recursive: true })
    const source = 'export const answer = ' + JSON.stringify(randomUUID()) + '\n'
    await fs.writeFile(path.join(workspace, file), source)
    const peer = await startLocalModels({ readFile: file })
    const env = {
      IH_NEO_RUNTIME: gateway,
      IH_NEO_HOME: home,
      IH_NEO_PROTOCOL: protocol,
      IH_NEO_BASE_URL: peer.baseUrl,
      IH_NEO_MODEL: 'fixture',
      IH_NEO_API_KEY: 'local-fixture',
    }
    const common = ['--workspace', workspace, '--session', 'design', '--json']
    try {
      const ask = await cli(['ask', ...common, '--input-id', 'inspect'], env, 'Inspect the source')
      expect(ask.rc, ask.err + ' ' + ask.out).toBe(0)
      expect(JSON.parse(ask.out).input).toMatchObject({
        inputId: 'inspect',
        status: 'completed',
        answer: 'Read from workspace: ' + source,
      })
      expect(peer.calls).toEqual([protocol, protocol])
      expect(peer.toolExchanges).toEqual([
        { protocol, callId: 'call_read', bytes: Buffer.byteLength(source) },
      ])
      const [namespace] = await fs.readdir(path.join(home, 'sessions'))
      const folder = path.join(home, 'sessions', namespace, 'design')
      const generation = (await fs.readdir(folder)).find((n) => /^session\.v\d+\.jsonl$/.test(n))
      const disk = path.join(folder, generation),
        hash = async () =>
          createHash('sha256')
            .update(await fs.readFile(disk))
            .digest('hex')
      const before = await hash()
      const offline = { ...env, IH_NEO_BASE_URL: '', IH_NEO_MODEL: '', IH_NEO_API_KEY: '' }
      const history = await cli(['history', ...common], offline)
      expect(history.rc, history.err).toBe(0)
      expect(JSON.parse(history.out).messages.map((m) => m.role)).toEqual([
        'user',
        'assistant',
        'tool',
        'assistant',
      ])
      const audit = await cli(['history', ...common, '--events'], offline)
      const events = JSON.parse(audit.out).events
      expect(events.map((r) => r.fact.type)).toEqual([
        'input/admitted',
        'turn/start',
        'tool/request',
        'tool/result',
        'turn/end',
      ])
      expect(events[3].fact).toMatchObject({ request: events[2].revision, callId: 'call_read' })
      expect(JSON.parse(events[3].fact.content).content).toBe(source)
      const duplicate = await cli(['ask', ...common, '--input-id', 'inspect', 'Inspect the source'], env)
      expect(duplicate.rc, duplicate.err).toBe(0)
      expect(peer.calls).toHaveLength(2)
      expect(await hash()).toBe(before)
      if (protocol === 'chat') {
        const valid = await fs.readFile(disk)
        // An ownership/mode refusal may never invoke the writer's torn-tail repair.
        await fs.appendFile(disk, '{"v":')
        const torn = await hash()
        try {
          const refused = await cli(
            ['ask', ...common, '--propose', '--input-id', 'unexpected', 'change mode'],
            env,
          )
          expect(refused.rc).toBe(1)
          expect(refused.err).toContain('new session ID')
          expect(await hash()).toBe(torn)
          expect(peer.calls).toHaveLength(2)
        } finally {
          await fs.writeFile(disk, valid)
        }
      }
      const other = path.join(root, 'different-workspace')
      await fs.mkdir(other)
      const inaccessible = await cli(
        ['history', '--workspace', other, '--session', 'design', '--json'],
        offline,
      )
      expect(inaccessible.rc).not.toBe(0)
      expect(inaccessible.out + inaccessible.err).not.toContain(source)
      console.log(
        'NEO_CLI_TOOL',
        JSON.stringify({
          protocol,
          modelRequests: peer.calls.length,
          toolResults: peer.toolExchanges.length,
          events: events.length,
          coldReplay: true,
          duplicateDispatched: false,
          journalSha256: before,
        }),
      )
    } finally {
      await peer.close()
    }
  },
  75000,
)
it.skipIf(!gateway)(
  'recovers from a named file error, and a new process never reissues a tool after a lost follow-up',
  async () => {
    const root = await fs.mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT || os.tmpdir(), 'neo-cli-crash-'),
    )
    const reached = Promise.withResolvers(),
      release = Promise.withResolvers()
    const workspace = path.join(root, 'workspace')
    await fs.mkdir(workspace)
    await fs.writeFile(path.join(workspace, 'known.ts'), 'export const independent = true\n')
    let missing = 0,
      read = 0,
      hold = true
    const peer = await startLocalModels({
      async handleTool({ result }) {
        if (!result) {
          missing++
          return { tool: 'read_file', id: 'missing', args: { path: 'missing.ts' } }
        }
        if (result.id === 'missing') {
          expect(result.content).toContain('FILE_NOT_FOUND')
          read++
          return { tool: 'read_file', id: 'real', args: { path: 'known.ts' } }
        }
        expect(JSON.parse(result.content).content).toContain('independent')
        if (hold) {
          reached.resolve()
          await release.promise
        }
        return { text: 'verified' }
      },
    })
    const env = {
      IH_NEO_HOME: path.join(root, 'private-state'),
      IH_NEO_RUNTIME: gateway,
      IH_NEO_BASE_URL: peer.baseUrl,
      IH_NEO_PROTOCOL: 'chat',
      IH_NEO_MODEL: 'fixture',
      IH_NEO_API_KEY: 'fixture',
    }
    const common = ['--workspace', workspace, '--session', 'crash', '--json']
    let processUnderTest
    try {
      const first = cli(['ask', ...common, '--input-id', 'old', 'inspect'], env, '', (child) => {
        processUnderTest = child
      })
      await Promise.race([
        reached.promise,
        first.then((r) => {
          throw Error('CLI ended before the durable tool result: ' + r.err)
        }),
      ])
      processUnderTest.kill()
      await first
      hold = false
      release.resolve()
      const h = await cli(['history', ...common, '--events'], env),
        facts = JSON.parse(h.out).events.map((r) => r.fact)
      expect(facts.at(-1)).toMatchObject({ type: 'tool/result', callId: 'real' })
      expect(facts.find((f) => f.type === 'tool/result')).toMatchObject({ errorCode: 'FILE_NOT_FOUND' })
      const blocked = await cli(['ask', ...common, '--input-id', 'old', 'inspect'], env)
      expect(blocked.rc).toBe(1)
      expect(blocked.err).toContain('TURN_OUTCOME_UNKNOWN')
      expect(
        (
          await cli(['acknowledge', ...common, '--input-id', 'old', '--start', '2'], {
            ...env,
            IH_NEO_MODEL: '',
            IH_NEO_BASE_URL: '',
          })
        ).rc,
      ).toBe(0)
      expect([missing, read]).toEqual([1, 1])
      const fresh = await cli(['ask', ...common, '--input-id', 'new', 'fresh request'], env)
      expect(fresh.rc, fresh.err).toBe(0)
      expect(JSON.parse(fresh.out).input.answer).toBe('verified')
      expect([missing, read]).toEqual([2, 2])
    } finally {
      release.resolve()
      if (processUnderTest && processUnderTest.exitCode === null && !processUnderTest.killed)
        processUnderTest.kill()
      await peer.close()
    }
  },
  75000,
)

it('shows a local entry point and rejects invalid arguments without opening a model', async () => {
  const r = await cli(['--help'], {})
  expect(r.rc).toBe(0)
  expect(r.out).toContain('ih-neo ask')
  expect(r.out).not.toContain('IH_NEO_RUNTIME')
  expect(r.out).not.toContain('gateway directory')
  const wrong = await cli(['acknowledge', '--input-id', 'missing'], {})
  expect(wrong.rc).not.toBe(0)
  expect(wrong.err).toContain('--start')
})

it('starts help and offline history with IH_NEO_RUNTIME unset and a temporary home', async () => {
  const root = await fs.mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? os.tmpdir(), 'neo-cli-no-gateway-'))
  const workspace = path.join(root, 'workspace')
  const config = path.join(root, 'config')
  await fs.mkdir(workspace)
  await fs.mkdir(config)
  const env = {
    IH_NEO_RUNTIME: undefined,
    IH_NEO_HOME: path.join(root, 'state'),
    IH_CONFIG_DIR: config,
    HOME: root,
    USERPROFILE: root,
    IH_NEO_MODEL: '',
    IH_NEO_BASE_URL: '',
    IH_NEO_API_KEY: '',
  }
  const help = await cli(['--help'], env)
  expect(help.rc, help.err).toBe(0)
  expect(help.out).toContain('ih-neo ask')
  expect(help.out).not.toContain('IH_NEO_RUNTIME')
  const status = await cli(['usage-cache', 'status', '--workspace', workspace, '--json'], env)
  expect(status.rc, status.err).toBe(0)
  expect(JSON.parse(status.out)).toMatchObject({ revision: 0, enabled: false })
})
