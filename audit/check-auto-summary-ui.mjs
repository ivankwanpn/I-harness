// Run with Node 24 on Windows. Both targets use the installed protocol adapters against a local SSE peer.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { hash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as nextTask, setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { preparePortableProbe } from './portable-probe.mjs'
import { startLocalModels } from './local-model-server.mjs'

const { values } = parseArgs({
  options: {
    runtime: { type: 'string' },
    portable: { type: 'string' },
    out: { type: 'string' },
    help: { type: 'boolean' },
  },
})
const usage =
  'node audit/check-auto-summary-ui.mjs (--runtime DEV_GATEWAY | --portable UNPACKED_FOLDER) [--out QA_PARENT]'
if (values.help) {
  console.log(usage)
  process.exit(0)
}
assert.equal(process.platform, 'win32', 'The native acceptance targets Windows Dev and Portable')
assert.ok(Boolean(values.runtime) !== Boolean(values.portable), usage)

const run = promisify(execFile)
const mode = values.portable ? 'portable' : 'dev'
const artifact = await fs.realpath(values.portable ?? values.runtime)
const repo = fileURLToPath(new URL('../', import.meta.url))
const desktop = path.join(repo, 'apps', 'desktop')
const driver = fileURLToPath(new URL('./workbench-ui/auto-summary-native.cjs', import.meta.url))

async function physicalPath(dir) {
  try {
    return await fs.realpath(dir)
  } catch (error) {
    if (error.code !== 'ENOENT' || dir === path.dirname(dir)) throw error
    return path.join(await physicalPath(path.dirname(dir)), path.basename(dir))
  }
}

const parent = await physicalPath(path.resolve(values.out ?? os.tmpdir()))
for (const root of [await fs.realpath(repo), artifact]) {
  const rel = path.relative(root, parent)
  assert.ok(
    rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel),
    'Choose --out outside the checkout and input artifact',
  )
}
await fs.mkdir(parent, { recursive: true })
const folder = await fs.mkdtemp(path.join(parent, 'neo-auto-summary-' + mode + '-'))
console.error('QA ' + folder)

const config = path.join(folder, 'config')
const profile = path.join(folder, 'profile')
const temp = path.join(folder, 'temp')
const user = path.join(folder, 'user')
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

const nonce = randomUUID().slice(0, 8)
const sessions = Object.fromEntries(
  ['default', 'enabled', 'conflict'].map((name) => [
    name,
    {
      id: 'summary-' + name + '-' + nonce,
      workspace: path.join(folder, 'workspace-' + name),
      turns: Array.from({ length: 12 }, (_, index) => ({
        inputId: name + '-original-' + index,
        prompt:
          name + '-original-' + index + ' 請保留這筆決定。' + ('合成收據 ' + index + ' 已核對。').repeat(32),
        answer: name + '-original-answer-' + index + ' 已登記合成收據。',
      })),
    },
  ]),
)
const fixture = {
  sessions,
  provider: 'summary-loopback',
  model: 'summary-fixture',
  historyBytes: 4096,
  summary: '已核對的合成摘要。原始收據已登記，保留後續處理決定。',
  turns: {
    baseline: { prompt: '預設設定下，請確認今天的工作。', answer: '預設設定問答已完成。' },
    trigger: { prompt: '啟用後，請確認今天的合成收據。', answer: '第一個正常問題已完成。' },
    concurrent: { prompt: '請再核對明天的工作。', answer: '摘要等待時，第二個正常問題已完成。' },
    applied: { prompt: '重開後，請檢查先前的合成決定。', answer: '已用套用後的歷史完成核對。' },
    restored: { prompt: '還原後，請用原始收據再核對。', answer: '已用還原後的歷史完成核對。' },
    conflict: { prompt: '請核對摘要選擇衝突的合成收據。', answer: '選擇衝突會話的正常問答已完成。' },
  },
}
const writeJson = (name, data) => fs.writeFile(path.join(folder, name), JSON.stringify(data, null, 2) + '\n')
const exists = (name) =>
  fs.access(path.join(folder, name)).then(
    () => true,
    (error) => {
      if (error.code === 'ENOENT') return false
      throw error
    },
  )

const expected = {
  default: ['baseline'],
  enabled: ['trigger', 'summary', 'concurrent'],
  cold: ['applied', 'restored'],
  conflict: ['conflict', 'summary'],
  'conflict-cold': [],
}
const usageFrame = {
  prompt_tokens: 2048,
  prompt_tokens_details: { cached_tokens: 1536 },
  completion_tokens: 25,
}
const conflict = { checks: {}, requests: [] }
const receipt = { mode, status: 'failed', checks: {}, requests: [], conflict }
const peerErrors = []
let peer, gate, releaseTask
let phase = 'setup'
let requestIndex = 0

async function launch(label, executable, args) {
  phase = label
  requestIndex = 0
  const result = await run(executable, args, {
    cwd: folder,
    env: { ...env, IH_NEO_QA_PHASE: label },
    windowsHide: true,
    timeout: 120_000,
    maxBuffer: 2e6,
  }).catch((error) => error)
  await Promise.all([
    fs.writeFile(path.join(folder, label + '.stdout.log'), result.stdout ?? ''),
    fs.writeFile(path.join(folder, label + '.stderr.log'), result.stderr ?? ''),
  ])
  if (peerErrors.length) throw peerErrors[0]
  if (await exists(label + '.error.txt')) throw Error('See ' + path.join(folder, label + '.error.txt'))
  if (result instanceof Error)
    throw Error(label + ' process exit ' + (result.code ?? result.signal) + '; see its stderr log', {
      cause: result,
    })
  assert.equal(requestIndex, expected[label]?.length ?? 0, label + ' physical request count')
  return JSON.parse(await fs.readFile(path.join(folder, label + '.json'), 'utf8'))
}

function textOf(content) {
  return Array.isArray(content)
    ? content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('')
    : content
}

async function releaseWhenProven() {
  try {
    // Let the peer write its first SSE frame and enter holdNextEnd before signalling the driver.
    await nextTask()
    await fs.writeFile(path.join(folder, 'summary-held'), '', { flag: 'wx' })
    const deadline = Date.now() + 35_000
    while (!(await exists('concurrent-completed'))) {
      if (phase !== 'enabled') return
      assert.ok(
        Date.now() < deadline,
        'Second foreground turn did not finish while the summary stream was held',
      )
      await pause(40)
    }
    assert.ok(!gate.expired(), 'Summary gate expired before foreground completion')
    assert.equal(requestIndex, 3, 'Release must follow the second foreground model request')
    receipt.gate = { releasedAfterForegroundCompletion: true }
  } catch (error) {
    peerErrors.push(error)
  } finally {
    gate.release()
  }
}

async function holdConflictResponse() {
  // The request body reached the provider. Hold the entire SSE response until the operator's write.
  await fs.writeFile(path.join(folder, 'conflict-summary-held'), '', { flag: 'wx' })
  const deadline = Date.now() + 35_000
  while (!(await exists('conflict-selected'))) {
    assert.equal(phase, 'conflict', 'Conflict process exited before releasing its summary response')
    assert.ok(Date.now() < deadline, 'Operator selection did not commit while the summary response was held')
    await pause(40)
  }
  assert.equal(phase, 'conflict')
  assert.equal(
    requestIndex,
    2,
    'Exactly one foreground and one summary request before releasing the conflict',
  )
  conflict.gate = { releasedAfterOperatorSelection: true }
}

try {
  await Promise.all(
    [config, profile, temp, roaming, local, ...Object.values(sessions).map((s) => s.workspace)].map((dir) =>
      fs.mkdir(dir, { recursive: true }),
    ),
  )
  await writeJson('fixture.json', fixture)
  peer = await startLocalModels({
    usage: () => usageFrame,
    onError: (error) => peerErrors.push(error),
    async handleTool({ protocol, body, bytes, result, offered, wireSha256 }) {
      const expectedKind = expected[phase]?.[requestIndex++]
      const messages = body.messages?.map(({ role, content }) => ({ role, text: textOf(content) }))
      const isSummary = messages?.some(
        ({ role, text }) => role === 'system' && text?.startsWith('Maintain an accurate historical handoff'),
      )
      const kind = isSummary
        ? 'summary'
        : Object.keys(fixture.turns).find((name) => messages?.at(-1)?.text === fixture.turns[name].prompt)
      const isConflict = phase === 'conflict' || phase === 'conflict-cold'
      const requests = isConflict ? conflict.requests : receipt.requests
      requests.push({ phase, kind: kind ?? 'unknown', bytes, wireSha256 })
      assert.ok(expectedKind, 'Unexpected extra physical request during ' + phase)
      assert.equal(kind, expectedKind, 'Unexpected model request during ' + phase)
      assert.equal(protocol, 'chat')
      assert.equal(body.model, fixture.model)
      assert.equal(result, undefined)

      if (isSummary) {
        const session = isConflict ? sessions.conflict : sessions.enabled
        assert.deepEqual(offered, [], 'Summary request must not offer tools')
        const transcript = JSON.parse(messages.at(-1).text)
        assert.equal(transcript.kind, 'historical-transcript')
        assert.equal(transcript.sessionId, session.id)
        assert.ok(transcript.turns.length > 0 && transcript.turns.length < session.turns.length)
        for (const [index, turn] of transcript.turns.entries()) {
          const original = session.turns[index]
          assert.equal(turn.sourceSessionId, session.id)
          assert.equal(turn.inputId, original.inputId)
          assert.deepEqual(turn.messages, [
            { role: 'user', content: original.prompt },
            { role: 'assistant', content: original.answer },
          ])
        }
        // Two independent runs have different session births. Compare their full
        // request shape and content as well as retaining the exact wire digest.
        if (transcript.sessionBirth !== undefined)
          assert.match(transcript.sessionBirth, /^[0-9a-f]{64}$/)
        const raw = messages.at(-1).text
        const wire = JSON.stringify(body)
        // Byte equality is a precondition. Parsing must never conceal, for
        // example, an escaped Unicode character or a changed whitespace prefix.
        assert.equal(hash('sha256', wire), wireSha256)
        assert.equal(raw, JSON.stringify(transcript), 'Unexpected transcript encoding')
        const comparable = JSON.stringify({
          ...transcript,
          sessionId: '<session>',
          ...(transcript.sessionBirth !== undefined && { sessionBirth: '<birth>' }),
          turns: transcript.turns.map((turn) => ({ ...turn, sourceSessionId: '<session>' })),
        })
        const encoded = JSON.stringify(raw)
        assert.equal(wire.split(encoded).length, 2, 'Expected one transcript payload')
        const normalized = wire.replace(encoded, () => JSON.stringify(comparable))
        assert.notEqual(normalized, wire)
        requests.at(-1).comparableBodySha256 = hash('sha256', normalized)
        const source = { turns: transcript.turns.length, sha256: hash('sha256', raw) }
        if (isConflict) {
          await writeJson('conflict-summary-source.json', source)
          conflict.summarySource = source
          await holdConflictResponse()
          return { text: fixture.summary }
        }
        await writeJson('summary-source.json', source)
        receipt.summarySource = source
        // The peer sends the summary delta now and waits before sending usage and [DONE].
        gate = peer.holdNextEnd(40_000)
        releaseTask = releaseWhenProven()
        return { text: fixture.summary }
      }

      assert.ok(await exists('send-' + kind), 'Only the composer may initiate ' + kind)
      assert.equal(messages.at(-1).role, 'user')
      if (kind === 'concurrent')
        assert.ok(gate && !gate.expired() && !receipt.gate, 'Second request must reach the held summary')
      const hasSummary = messages.some(
        ({ role, text }) => role === 'assistant' && text?.includes(fixture.summary),
      )
      assert.equal(hasSummary, kind === 'applied', 'Foreground wire must reflect the current history choice')
      if (kind === 'restored')
        assert.ok(
          messages.some(({ text }) => text === sessions.enabled.turns[0].prompt),
          'Restored foreground request must include the original first prompt',
        )
      return { text: fixture.turns[kind].answer }
    },
  })
  const endpoint = new URL(peer.baseUrl)
  assert.equal(endpoint.hostname, '127.0.0.1')
  env.IH_NEO_QA_PORT = endpoint.port
  await writeJson('config/settings.json', {
    llm: {
      providers: {
        [fixture.provider]: {
          displayName: 'Synthetic summary audit',
          protocol: 'openai-completions',
          baseURL: peer.baseUrl + '/v1',
          apiKeyEnv: 'QA_TOKEN',
          models: [{ id: fixture.model, contextWindow: 32000 }],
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
    const { root: copy, app, linked, copied } = await preparePortableProbe(
      artifact,
      folder,
      'auto-summary-native.cjs',
    )
    receipt.testPayloads = { linked, copied }
    await fs.copyFile(driver, path.join(app, 'auto-summary-native.cjs'), fs.constants.COPYFILE_EXCL)
    env.IH_NEO_QA_MAIN = path.join(app, 'src/main.cjs')
    env.IH_NEO_RUNTIME = path.join(copy, 'resources', 'gateway')
    executable = path.join(copy, 'I-Harness.exe')
    entry = []
  } else {
    await run(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'const { buildDesktop } = await import(process.argv[1]); await buildDesktop()',
        new URL('../apps/desktop/scripts/build.mjs', import.meta.url).href,
      ],
      { cwd: folder, env, windowsHide: true, timeout: 60_000 },
    )
    env.IH_NEO_QA_MAIN = path.join(desktop, 'src', 'main.cjs')
    env.IH_NEO_RUNTIME = artifact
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
  const args = (session) => [
    ...chromiumSwitches,
    ...entry,
    '--workspace',
    session.workspace,
    '--session',
    session.id,
    '--ih-profile',
    fixture.provider,
    '--model',
    fixture.model,
    '--history-bytes',
    String(fixture.historyBytes),
  ]
  receipt.checks.seed = await launch('seed', process.execPath, [driver])
  receipt.checks.default = await launch('default', executable, args(sessions.default))
  receipt.checks.enabled = await launch('enabled', executable, args(sessions.enabled))
  await releaseTask
  assert.ok(receipt.gate?.releasedAfterForegroundCompletion)
  receipt.checks.cold = await launch('cold', executable, args(sessions.enabled))
  assert.notEqual(receipt.checks.enabled.processId, receipt.checks.cold.processId)
  assert.equal(receipt.checks.enabled.rendererSha256, receipt.checks.cold.rendererSha256)
  assert.deepEqual(receipt.checks.cold.original, receipt.checks.enabled.original)
  assert.equal(receipt.requests.filter(({ kind }) => kind === 'summary').length, 1)
  assert.deepEqual(
    peer.calls,
    Array(6).fill('chat'),
    'Five ordinary requests and one summary across all launches',
  )

  const beforeConflict = peer.calls.length
  conflict.checks.live = await launch('conflict', executable, args(sessions.conflict))
  assert.ok(conflict.gate?.releasedAfterOperatorSelection)
  conflict.checks.cold = await launch('conflict-cold', executable, args(sessions.conflict))
  assert.notEqual(conflict.checks.live.processId, conflict.checks.cold.processId)
  assert.equal(conflict.checks.live.rendererSha256, conflict.checks.cold.rendererSha256)
  assert.deepEqual(conflict.checks.cold.settlement, conflict.checks.live.settlement)
  assert.deepEqual(
    peer.calls.slice(beforeConflict),
    ['chat', 'chat'],
    'Conflict case pays for one normal turn and one original summary, with no cold requests',
  )

  phase = 'network'
  const network = (await fs.readFile(path.join(folder, 'worker-network.log'), 'utf8')).trim().split(/\r?\n/)
  assert.ok(network.includes('loopback'), 'The guarded worker must connect to the synthetic peer')
  assert.ok(
    network.every((event) => event === 'loopback'),
    'Worker attempted an external connection',
  )
  assert.equal(await exists('renderer-network.log'), false, 'Chromium attempted an external request')
  receipt.network = { provider: '127.0.0.1', blockedExternalRequests: 0 }
  receipt.status = 'passed'
} catch (error) {
  receipt.failedPhase = phase
  receipt.failedCheck =
    (await fs.readFile(path.join(folder, phase + '.phase.txt'), 'utf8').catch(() => '')) || undefined
  await fs.writeFile(path.join(folder, 'runner-error.txt'), String(error.stack) + '\n')
  console.error(error.message)
  process.exitCode = 1
} finally {
  phase = 'cleanup'
  gate?.release()
  await releaseTask
  await peer?.close()
  const counts = (requests) => ({
    foreground: requests.filter(({ kind }) => kind !== 'summary' && kind !== 'unknown').length,
    summary: requests.filter(({ kind }) => kind === 'summary').length,
    physical: requests.length,
  })
  receipt.scenarioCounts = {
    defaultOff: counts(receipt.requests.filter(({ phase }) => phase === 'default')),
    appliedAndRestored: counts(
      receipt.requests.filter(({ phase }) => phase === 'enabled' || phase === 'cold'),
    ),
    selectionConflict: counts(conflict.requests),
    selectionConflictCold: counts(conflict.requests.filter(({ phase }) => phase === 'conflict-cold')),
  }
  await writeJson('verified.json', receipt)
  console.log(JSON.stringify(receipt))
}
