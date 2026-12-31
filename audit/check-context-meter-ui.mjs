// Run from the Neo checkout with Node 24 on Windows. See --help for both targets.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { hash } from 'node:crypto'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { PNG } from '../test/fixtures/images.mjs'
import { startLocalModels } from './local-model-server.mjs'

const run = promisify(execFile)
const { values } = parseArgs({
  options: {
    runtime: { type: 'string' },
    portable: { type: 'string' },
    out: { type: 'string' },
    help: { type: 'boolean' },
  },
})
const usage =
  'node audit/check-context-meter-ui.mjs (--runtime DEV_DIR | --portable UNPACKED_FOLDER) [--out QA_PARENT]'
if (values.help) {
  console.log(usage)
  process.exit(0)
}
assert.equal(process.platform, 'win32', 'The native acceptance targets Windows Dev and Portable')
assert.ok(Boolean(values.runtime) !== Boolean(values.portable), usage)

const mode = values.portable ? 'portable' : 'dev'
const inputArtifact = await fs.realpath(values.portable ?? values.runtime)
const repo = fileURLToPath(new URL('../', import.meta.url))
const desktop = path.join(repo, 'apps', 'desktop')
const driver = fileURLToPath(new URL('./workbench-ui/context-meter-native.cjs', import.meta.url))

async function physicalPath(dir) {
  try {
    return await fs.realpath(dir)
  } catch (error) {
    if (error.code !== 'ENOENT' || dir === path.dirname(dir)) throw error
    return path.join(await physicalPath(path.dirname(dir)), path.basename(dir))
  }
}

const parent = await physicalPath(path.resolve(values.out ?? os.tmpdir()))
for (const root of [inputArtifact, repo]) {
  const rel = path.relative(root, parent)
  assert.ok(
    rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel),
    'Choose --out outside the checkout and input artifact',
  )
}

await fs.mkdir(parent, { recursive: true })
const folder = await fs.mkdtemp(path.join(parent, 'neo-context-meter-' + mode + '-'))
console.error('QA ' + folder)
const workspace = path.join(folder, 'workspace')
const image = Buffer.from(PNG, 'base64')
const fixture = {
  workspace,
  session: 'meter-audit',
  provider: 'meter-loopback',
  model: 'fixture',
  history: [
    { role: 'user', content: '歷史回合：上期收據已歸檔。' },
    { role: 'assistant', content: '歷史回覆：合成帳冊保留上期核對標記。' },
  ],
  prompt: '請核對這期附件 📊👩🏽‍💻\n以本月資料為準。',
  answer: '合成供應商已核對這期附件。',
  image: 'synthetic-grid.png',
}
const jsonBytes = (data) => Buffer.byteLength(JSON.stringify(data))
const current = [
  {
    role: 'user',
    content: fixture.prompt,
    images: [
      {
        sha256: hash('sha256', image),
        mediaType: 'image/png',
        bytes: image.length,
        width: 5,
        height: 3,
        name: fixture.image,
      },
    ],
    imageInputId: '',
  },
]
// The composer assigns a UUID to the image-bearing input. Its 36 ASCII
// characters contribute 36 JSON bytes, regardless of the generated value.
fixture.expected = {
  draft: { bytes: Buffer.byteLength(fixture.prompt), attachments: 1, attachmentBytes: image.length },
  sources: {
    history: { messages: fixture.history.length, bytes: jsonBytes(fixture.history) },
    current: { messages: current.length, bytes: jsonBytes(current) + 36 },
  },
}
const usageFrame = {
  prompt_tokens: 23_457,
  prompt_tokens_details: { cached_tokens: 8_192 },
  completion_tokens: 37,
}
fixture.expected.reported = {
  input: usageFrame.prompt_tokens,
  cacheRead: usageFrame.prompt_tokens_details.cached_tokens,
  cacheMiss: usageFrame.prompt_tokens - usageFrame.prompt_tokens_details.cached_tokens,
  output: usageFrame.completion_tokens,
}
const writeJson = (name, data) => fs.writeFile(path.join(folder, name), JSON.stringify(data, null, 2) + '\n')
async function exists(name) {
  return fs.access(path.join(folder, name)).then(
    () => true,
    (error) => {
      if (error.code === 'ENOENT') return false
      throw error
    },
  )
}

const user = path.join(folder, 'user')
const config = path.join(folder, 'config')
const profile = path.join(folder, 'profile')
const temp = path.join(folder, 'temp')
const roaming = path.join(user, 'roaming')
const local = path.join(user, 'local')
const env = Object.fromEntries(
  ['PATH', 'SystemRoot', 'WINDIR', 'SystemDrive', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramData']
    .filter((key) => process.env[key] !== undefined)
    .map((key) => [key, process.env[key]]),
)
Object.assign(env, {
  TEMP: temp,
  TMP: temp,
  USERPROFILE: user,
  APPDATA: roaming,
  LOCALAPPDATA: local,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(user, 'gitconfig'),
  GIT_OPTIONAL_LOCKS: '0',
  IH_NEO_HOME: path.join(folder, 'state'),
  IH_NEO_DESKTOP_HOME: profile,
  IH_CONFIG_DIR: config,
  IH_NEO_TEST_CACHE_DIR: path.join(folder, 'cache'),
  IH_NEO_NODE: process.execPath,
  IH_NEO_QA_FOLDER: folder,
  IH_NEO_QA_MODE: mode,
  IH_NEO_QA_PRELOAD: driver.replaceAll('\\', '/'),
})

let peer
let phase = 'fixture'
let wire
let wireCount = 0
let released = false
const peerErrors = []
const receipt = { version: 1, mode, status: 'failed', checks: {} }

async function launch(label, executable, args) {
  const result = await run(executable, args, {
    cwd: folder,
    env: { ...env, IH_NEO_QA_PHASE: label },
    windowsHide: true,
    timeout: 105_000,
    maxBuffer: 2e6,
  }).catch((error) => error)
  await Promise.all([
    fs.writeFile(path.join(folder, label + '.stdout.log'), result.stdout ?? ''),
    fs.writeFile(path.join(folder, label + '.stderr.log'), result.stderr ?? ''),
  ])
  const failure = path.join(folder, label + '.error.txt')
  if (await exists(path.basename(failure))) throw Error('See ' + failure)
  if (result instanceof Error) {
    const status = result.code ?? result.signal ?? 'unknown'
    throw Error(label + ' process exit ' + status + '; see ' + label + '.stderr.log', { cause: result })
  }
  return JSON.parse(await fs.readFile(path.join(folder, label + '.json'), 'utf8'))
}

try {
  await Promise.all(
    [workspace, config, profile, temp, roaming, local].map((dir) => fs.mkdir(dir, { recursive: true })),
  )
  await fs.writeFile(path.join(workspace, fixture.image), image)
  await writeJson('fixture.json', fixture)
  peer = await startLocalModels({
    usage: () => usageFrame,
    onError: (error) => peerErrors.push(error),
    async handleTool({ protocol, body, bytes, result, offered }) {
      assert.equal(++wireCount, 1, 'Exactly one physical model request may reach the peer')
      assert.ok(await exists('allow-send'), 'The draft must never dispatch a model request')
      assert.equal(protocol, 'chat')
      assert.equal(body.model, fixture.model)
      assert.equal(result, undefined)
      assert.ok(offered.length > 0, 'The request must exercise tool schema input')

      const messages = body.messages.filter(({ role }) => role !== 'system' && role !== 'developer')
      const text = (content) =>
        Array.isArray(content)
          ? content
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('')
          : content
      assert.deepEqual(
        messages.map(({ role, content }) => ({ role, content: text(content) })),
        [...fixture.history, { role: 'user', content: fixture.prompt }],
        'Wire history and the new user message must be ordered and distinct',
      )
      const imageParts = messages.at(-1).content.filter((part) => part.type === 'image_url')
      assert.deepEqual(
        imageParts.map((part) => part.image_url.url),
        ['data:image/png;base64,' + PNG],
      )
      wire = { protocol, bytes, historyMessages: 2, currentMessages: 1, imageParts: 1 }
      await writeJson('wire.json', wire)

      // Block before startLocalModels sends even the first SSE frame. A handshake, rather
      // than a fixed delay, guarantees that the DOM snapshot precedes all provider output.
      const deadline = Date.now() + 30_000
      while (!(await exists('release-provider'))) {
        if (Date.now() >= deadline) throw Error('Renderer did not release the synthetic provider')
        await pause(40)
      }
      released = true
      return { text: fixture.answer }
    },
  })
  const endpoint = new URL(peer.baseUrl)
  assert.equal(endpoint.hostname, '127.0.0.1')
  env.IH_NEO_QA_PORT = endpoint.port
  await writeJson('config/settings.json', {
    llm: {
      providers: {
        [fixture.provider]: {
          displayName: 'Loopback audit',
          protocol: 'openai-completions',
          baseURL: peer.baseUrl + '/v1',
          apiKeyEnv: 'QA_TOKEN',
          models: [{ id: fixture.model, contextWindow: 32000, inputModalities: ['text', 'image'] }],
        },
      },
      defaultProvider: fixture.provider,
      defaultModel: fixture.model,
    },
  })
  await writeJson('config/credentials.json', { refs: { QA_TOKEN: 'loopback-only' } })

  phase = 'target'
  let executable, entry
  if (mode === 'portable') {
    const copy = path.join(folder, 'portable')
    await fs.access(path.join(inputArtifact, 'I-Harness.exe'))
    await fs.cp(inputArtifact, copy, {
      recursive: true,
      force: false,
      errorOnExist: true,
      async filter(from) {
        assert.ok(!(await fs.lstat(from)).isSymbolicLink(), 'Portable entries must not be linked')
        return true
      },
    })
    const app = path.join(copy, 'resources', 'app')
    const manifest = path.join(app, 'package.json')
    const pkg = JSON.parse(await fs.readFile(manifest, 'utf8'))
    assert.equal(pkg.main, 'src/main.cjs', 'Expected an unpacked Neo Portable')
    await fs.copyFile(driver, path.join(app, 'context-meter-native.cjs'), fs.constants.COPYFILE_EXCL)
    await fs.writeFile(manifest, JSON.stringify({ ...pkg, main: 'context-meter-native.cjs' }) + '\n')
    env.IH_NEO_QA_MAIN = path.join(app, pkg.main)
    // The portable must work with a stale legacy hint, not a bundled Gateway.
    env.IH_NEO_RUNTIME = path.join(folder, 'unused-gateway')
    executable = path.join(copy, 'I-Harness.exe')
    entry = []
  } else {
    const { buildDesktop } = await import('../apps/desktop/scripts/build.mjs')
    await buildDesktop()
    env.IH_NEO_QA_MAIN = path.join(desktop, 'src', 'main.cjs')
    env.IH_NEO_RUNTIME = inputArtifact
    executable = createRequire(path.join(desktop, 'package.json'))('electron')
    entry = [driver]
  }

  const chromiumSwitches = [
    '--user-data-dir=' + profile,
    '--disable-background-networking',
    '--disable-quic',
    '--proxy-server=' + peer.baseUrl,
    '--enable-logging=file',
    '--log-file=' + path.join(folder, 'chromium.log'),
  ]
  env.IH_NEO_QA_CHROMIUM_SWITCHES = JSON.stringify(chromiumSwitches)
  const args = [
    ...chromiumSwitches,
    ...entry,
    '--workspace',
    workspace,
    '--session',
    fixture.session,
    '--ih-profile',
    fixture.provider,
    '--model',
    fixture.model,
  ]
  phase = 'seed'
  receipt.checks.seed = await launch('seed', process.execPath, [driver])
  assert.equal(wireCount, 0, 'Synthetic seed writes history without invoking a model')

  phase = 'turn'
  receipt.checks.turn = await launch('turn', executable, args)
  if (peerErrors.length) throw peerErrors[0]
  assert.equal(wireCount, 1)
  assert.ok(released)
  assert.equal(receipt.checks.turn.completed.bodyBytes, wire.bytes)

  phase = 'cold'
  receipt.checks.cold = await launch('cold', executable, args)
  if (peerErrors.length) throw peerErrors[0]
  assert.deepEqual(peer.calls, ['chat'], 'Draft, completion and cold relaunch share one physical request')
  assert.notEqual(receipt.checks.turn.processId, receipt.checks.cold.processId)
  assert.equal(receipt.checks.turn.rendererSha256, receipt.checks.cold.rendererSha256)
  assert.deepEqual(receipt.checks.cold.completed, receipt.checks.turn.completed)
  delete receipt.checks.turn.processId
  delete receipt.checks.cold.processId

  phase = 'network'
  const network = (await fs.readFile(path.join(folder, 'worker-network.log'), 'utf8')).trim().split(/\r?\n/)
  assert.ok(network.includes('loopback'), 'The guarded native worker must connect to the local peer')
  assert.ok(
    network.every((event) => event === 'loopback'),
    'The native worker attempted an external connection',
  )
  assert.equal(await exists('renderer-network.log'), false, 'Chromium attempted an external request')
  receipt.network = {
    physicalRequests: wireCount,
    provider: 'loopback',
    blockedExternalRequests: 0,
    coldRelaunchRequests: 0,
  }
  receipt.wire = wire
  receipt.failures = receipt.checks.turn.failures
  delete receipt.checks.turn.failures
  if (receipt.failures.length) {
    console.error('Renderer acceptance failed: ' + receipt.failures.map(({ check }) => check).join(', '))
    process.exitCode = 1
  } else receipt.status = 'passed'
} catch (error) {
  receipt.failedPhase = phase
  const driverPhase = await fs.readFile(path.join(folder, phase + '.phase.txt'), 'utf8').catch(() => '')
  if (driverPhase) receipt.failedCheck = driverPhase
  receipt.physicalRequests = wireCount
  await fs.writeFile(path.join(folder, 'runner-error.txt'), String(error.stack) + '\n')
  console.error(error.message)
  process.exitCode = 1
} finally {
  if (receipt.checks.turn) delete receipt.checks.turn.processId
  if (receipt.checks.cold) delete receipt.checks.cold.processId
  await writeJson('verified.json', receipt)
  console.log(JSON.stringify(receipt))
  await peer?.close()
}
