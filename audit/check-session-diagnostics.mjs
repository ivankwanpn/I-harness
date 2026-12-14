import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { commitLogJournal, toolContextJournalHeader } from '@ih-neo/commit-log-journal'
import { replayTextHistory } from '@ih-neo/core'
import { localWorkspace, withResource } from '@ih-neo/local-session'

const { values } = parseArgs({
  options: {
    runtime: { type: 'string' },
    portable: { type: 'string' },
    out: { type: 'string' },
    expect: { type: 'string', default: 'green' },
    help: { type: 'boolean' },
  },
})
if (values.help) {
  console.log(
    'node audit/check-session-diagnostics.mjs (--runtime GATEWAY | --portable UNPACKED_NEO) --out SCRATCH [--expect green|gap]',
  )
  process.exit(0)
}
assert.ok(
  values.out &&
    Boolean(values.runtime) !== Boolean(values.portable) &&
    ['green', 'gap'].includes(values.expect),
  'Choose --runtime or --portable, an existing --out directory, and optional --expect green|gap.',
)

const mark = 'diagnostics-canary'
const hidden = (kind) => mark + '-' + kind
const rawCode = 'TOOL_TIMEOUT_DIAGNOSTICS_CANARY_UNKNOWN_ERROR'
const sha = (value) => createHash('sha256').update(value).digest('hex')
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n')
const repo = await fs.realpath(fileURLToPath(new URL('../', import.meta.url)))
const portable = values.portable && (await fs.realpath(values.portable))
const runtime = await fs.realpath(values.runtime ?? path.join(portable, 'resources', 'gateway'))
const executable = await fs.realpath(
  portable ? path.join(portable, 'resources', 'node', 'node.exe') : process.execPath,
)
const cli = await fs.realpath(
  portable
    ? path.join(portable, 'resources', 'app', 'cli.mjs')
    : path.join(repo, 'apps', 'cli', 'src', 'cli.mjs'),
)
const build =
  portable &&
  JSON.parse(await fs.readFile(path.join(portable, 'resources', 'app', 'build', 'source.json'), 'utf8'))
const out = await fs.realpath(values.out)
const protectedRoots = [repo, runtime, path.dirname(executable), ...(portable ? [portable] : [])]

function inside(root, item) {
  const relative = path.relative(root, item)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

assert.ok(
  !protectedRoots.some((root) => inside(root, out)),
  '--out must be outside the checkout, runtime and program',
)
const scratch = await fs.realpath(await fs.mkdtemp(path.join(out, 'diagnostics-audit-')))
assert.equal(path.relative(out, path.dirname(scratch)), '')
console.log('Audit scratch: ' + scratch)

const gatewayRequire = createRequire(path.join(runtime, 'cli', 'package.json'))
const storage = await import(pathToFileURL(gatewayRequire.resolve('@i-harness/session-commit-log')).href)
const state = path.join(scratch, 'diagnostics-state')
const home = path.join(state, 'diagnostics-home')
const uncreatedHome = path.join(state, 'diagnostics-missing-home')
const vars = Object.fromEntries(
  Object.entries(process.env).filter(([name]) =>
    /^(PATH|SystemRoot|WINDIR|SystemDrive|ComSpec|PATHEXT|ProgramFiles|ProgramData)$/i.test(name),
  ),
)
const env = {
  ...vars,
  IH_NEO_HOME: home,
  IH_NEO_RUNTIME: runtime,
  IH_NEO_PROTOCOL: 'chat',
  IH_NEO_MODEL: hidden('model'),
  IH_NEO_API_KEY: hidden('credential'),
  NO_PROXY: '127.0.0.1',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
}
for (const [key, dir] of Object.entries({
  HOME: 'user',
  APPDATA: 'roaming',
  LOCALAPPDATA: 'local',
  TEMP: 'temp',
  XDG_CONFIG_HOME: 'config',
  XDG_DATA_HOME: 'data',
  XDG_CACHE_HOME: 'cache',
  IH_CONFIG_DIR: 'providers',
})) {
  env[key] = path.join(state, 'diagnostics-' + dir)
  await fs.mkdir(env[key], { recursive: true })
}
Object.assign(env, {
  USERPROFILE: env.HOME,
  TMP: env.TEMP,
  TMPDIR: env.TEMP,
  GIT_CONFIG_GLOBAL: path.join(env.HOME, 'absent'),
})
const fileSentinel = path.join(state, hidden('tool-dispatched'))
const service = path.join(state, 'diagnostics-tool-peer.mjs')
await fs.writeFile(
  service,
  "import { writeFileSync } from 'node:fs'\nwriteFileSync(process.argv[2], 'unexpected tool process')\n",
)

let connections = 0
const loopback = createServer((_request, response) => response.writeHead(503).end())
loopback.on('connection', () => connections++)
await new Promise((resolve, reject) => loopback.once('error', reject).listen(0, '127.0.0.1', resolve))
env.IH_NEO_BASE_URL = 'http://127.0.0.1:' + loopback.address().port + '/' + hidden('endpoint')

async function proof(root) {
  const entries = []
  async function walk(relative) {
    const dirs = await fs.readdir(path.join(root, relative), { withFileTypes: true })
    dirs.sort((a, b) => a.name.localeCompare(b.name))
    for (const item of dirs) {
      if (item.name === '.i-harness-locks' && item.isDirectory()) continue
      const name = path.join(relative, item.name)
      if (item.isDirectory()) {
        entries.push(['directory', name])
        await walk(name)
      } else {
        assert.ok(item.isFile(), 'Unexpected link or special file in synthetic state')
        entries.push(['file', name, sha(await fs.readFile(path.join(root, name)))])
      }
    }
  }
  await walk('')
  return sha(JSON.stringify(entries))
}

async function lane(name) {
  const folder = path.join(state, hidden('workspace-' + name))
  await fs.mkdir(folder, { recursive: true })
  const dir = await fs.realpath(folder)
  const identity = await fs.stat(dir, { bigint: true })
  const workspace = process.platform === 'win32' ? dir.toLowerCase() : dir
  return {
    dir,
    workspace,
    directoryId: sha(identity.dev + ':' + identity.ino),
    root: path.join(home, 'sessions', sha(workspace)),
  }
}

async function seed(workspace, id, recipe) {
  await fs.mkdir(workspace.root, { recursive: true })
  const options = { root: workspace.root, sessionId: id }
  const header = {
    ...toolContextJournalHeader(id),
    workspace: workspace.workspace,
    directoryId: workspace.directoryId,
  }
  const writer = await storage.createCommitLog(options, { header })
  try {
    const journal = commitLogJournal(writer)
    const off = journal.subscribe(() => {})
    let revision = 0
    const admitted = (inputId, approval) => ({
      type: 'input/admitted',
      inputId,
      text: hidden('prompt') + ' ' + '私有文字'.repeat(1500),
      binding: {
        version: 1,
        profile: hidden('profile-id'),
        model: hidden('model-label'),
        fingerprint: sha(hidden('fingerprint')),
      },
      ...(approval && { approval }),
    })
    const add = async (fact) => (revision = (await journal.append(revision, fact)).revision)
    try {
      const inputId = hidden('input-id')
      let start
      if (recipe.active) {
        await add(admitted(inputId, recipe.acknowledged ? 'ask-all' : undefined))
        start = await add({ type: 'turn/start', inputId })
      }
      for (let index = 0; index < recipe.queued; index++) await add(admitted(hidden('queued-id-' + index)))
      const cancelled = hidden('cancelled-id')
      await add(admitted(cancelled))
      await add({ type: 'input/cancelled', inputId: cancelled })
      if (recipe.request) {
        const callId = hidden('call-id')
        const request = await add({
          type: 'tool/request',
          inputId,
          start,
          text: hidden('assistant-text'),
          calls: [
            {
              id: callId,
              name: 'start_mcp_call',
              argumentsJson: JSON.stringify({
                instanceId: hidden('tool-instance-id'),
                name: hidden('tool-name'),
                arguments: {
                  path: hidden('target-path'),
                  endpoint: env.IH_NEO_BASE_URL,
                  token: hidden('tool-argument'),
                },
              }),
            },
          ],
        })
        if (recipe.acknowledged)
          await add({ type: 'tool/approval', inputId, start, request, callId, decision: 'allow' })
        if (recipe.error) {
          const uncertain = recipe.error.endsWith('_OUTCOME_UNKNOWN')
          const reason = recipe.error === 'TOOL_CANCELLED_OUTCOME_UNKNOWN' ? 'cancelled' : 'deadline'
          const content =
            uncertain || recipe.error === 'TOOL_TIMEOUT'
              ? JSON.stringify({
                  status: uncertain ? 'outcome-unknown' : 'timed-out',
                  reason,
                  timeoutMs: 100,
                  cleanup: 'unconfirmed',
                  message: hidden('result-content'),
                })
              : hidden('result-content')
          await add({
            type: 'tool/result',
            inputId,
            start,
            request,
            callId,
            errorCode: recipe.error,
            content,
          })
        }
      }
      if (recipe.terminal === 'completed')
        await add({ type: 'turn/end', inputId, start, answer: hidden('answer') })
      if (recipe.terminal === 'failed')
        await add({
          type: 'turn/failed',
          inputId,
          start,
          ...(recipe.component && { component: recipe.component }),
          code: recipe.failure,
        })
      if (recipe.terminal === 'interrupted') await add({ type: 'turn/interrupted', inputId, start })
      const snapshot = replayTextHistory(await journal.read())
      assert.equal(snapshot.inputs.filter(({ status }) => status === 'queued').length, recipe.queued)
      if (recipe.active)
        assert.equal(
          snapshot.inputs.find((item) => item.inputId === inputId)?.status,
          recipe.terminal ?? 'started',
        )
    } finally {
      off()
    }
  } finally {
    await writer.close()
  }
  return path.join(workspace.root, id, 'session.v' + storage.COMMIT_LOG_GENERATION + '.jsonl')
}

function cliCall(args, homeOverride = home) {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      ['--no-experimental-sqlite', cli, ...args],
      {
        cwd: state,
        env: { ...env, IH_NEO_HOME: homeOverride },
        windowsHide: true,
        timeout: 20000,
        maxBuffer: 64 * 1024,
      },
      (error, stdout, stderr) => {
        if (error && (error.killed || !Number.isInteger(error.code))) reject(error)
        else resolve({ code: error?.code ?? 0, stdout, stderr })
      },
    )
  })
}

const fields = [
  'schema',
  'observer',
  'queuedCount',
  'active',
  'queueDormant',
  'hold',
  'composer',
  'draftReceipt',
  'modelStage',
  'fault',
  'completedWork',
]
const faults = new Set([
  'unknown',
  'admission',
  'session',
  'journal',
  'observer',
  'host',
  'model',
  'tool',
  'tool-timeout',
  'tool-outcome-unconfirmed',
  'unclassified',
])

function privateOutput(result) {
  const text = (result.stdout + result.stderr).toLowerCase()
  for (const marker of [mark, rawCode, state, sha(hidden('fingerprint'))])
    assert.ok(!text.includes(marker.toLowerCase()), 'CLI exposed a private fixture value')
}

function validate(result, expected) {
  privateOutput(result)
  assert.equal(result.code, 0, 'Diagnostics must emit a bounded report even if the journal is unavailable')
  assert.equal(result.stderr, '')
  const size = Buffer.byteLength(result.stdout)
  assert.ok(size > 0 && size <= 4096, 'Diagnostic JSON must fit within 4 KiB')
  const report = JSON.parse(result.stdout)
  assert.ok(report && typeof report === 'object' && !Array.isArray(report))
  assert.deepEqual(Object.keys(report).sort(), [...fields].sort())
  assert.ok(
    Object.values(report).every(
      (value) => value === null || ['string', 'number', 'boolean'].includes(typeof value),
    ),
  )
  assert.equal(report.schema, 1)
  assert.equal(report.observer, expected.observer)
  assert.equal(report.queuedCount, expected.queuedCount)
  assert.equal(report.active, expected.active)
  assert.equal(report.queueDormant, null, 'The CLI has no live queue owner to observe')
  assert.equal(report.composer, 'unknown', 'The CLI cannot see the Desktop composer')
  assert.equal(report.draftReceipt, 'unknown')
  assert.equal(report.modelStage, 'unknown', 'A journal cannot observe a live model phase')
  assert.equal(report.completedWork, 'not-checked', 'Observing the queue does not verify completed work')
  assert.ok(faults.has(report.fault), 'Expected an allowlisted fault')
  if (expected.fault) assert.equal(report.fault, expected.fault)
  else assert.ok(['unknown', 'journal', 'observer'].includes(report.fault))
  if (report.observer === 'unavailable') assert.equal(report.hold, 'unknown')
  else if (report.active === 'outcome-unconfirmed') assert.equal(report.hold, 'held')
  else assert.ok(['none', 'unknown'].includes(report.hold))
  return { bytes: size, report }
}

const observed = (active, queuedCount, fault = 'unknown') => ({
  observer: 'journal-only',
  active,
  queuedCount,
  fault,
})
const unavailable = { observer: 'unavailable', active: 'unknown', queuedCount: null }
const pending = { active: true, queued: 1, request: true, acknowledged: true }
const started = { active: true, queued: 1 }
const specification = [
  ['queued-only', { queued: 2 }, observed('idle', 2)],
  ['started', started, observed('started', 1)],
  ['approved-tool-without-result', pending, observed('tool-result-pending', 1)],
  ['pending-tool-zero-queued', { ...pending, queued: 0 }, observed('tool-result-pending', 0)],
  ['pending-tool-seven-queued', { ...pending, queued: 7 }, observed('tool-result-pending', 7)],
  ['confirmed-read-timeout', { ...pending, error: 'TOOL_TIMEOUT' }, observed('started', 1, 'tool-timeout')],
  [
    'unconfirmed-write-timeout',
    { ...pending, error: 'TOOL_TIMEOUT_OUTCOME_UNKNOWN' },
    observed('outcome-unconfirmed', 1, 'tool-outcome-unconfirmed'),
  ],
  [
    'unconfirmed-cancel',
    { ...pending, error: 'TOOL_CANCELLED_OUTCOME_UNKNOWN' },
    observed('outcome-unconfirmed', 1, 'tool-outcome-unconfirmed'),
  ],
  [
    'interrupted-after-unconfirmed',
    { ...pending, error: 'TOOL_TIMEOUT_OUTCOME_UNKNOWN', terminal: 'interrupted' },
    observed('idle', 1, 'tool-outcome-unconfirmed'),
  ],
  ['ordinary-tool-result-error', { ...pending, error: 'TOOL_FAILED' }, observed('started', 1, 'tool')],
  [
    'ordinary-tool-failure',
    { ...pending, terminal: 'failed', component: 'tool', failure: 'TOOL_FAILED' },
    observed('idle', 1, 'tool'),
  ],
  ['unknown-tool-error', { ...pending, error: rawCode }, observed('started', 1, 'unclassified')],
  [
    'unknown-terminal-error',
    { ...started, terminal: 'failed', failure: rawCode },
    observed('idle', 1, 'unclassified'),
  ],
  ['completed-turn', { active: true, queued: 0, terminal: 'completed' }, observed('idle', 0)],
]

const evidence = {
  mode: portable ? 'portable' : 'source',
  ...(build && { productCommit: build.commit, productDirty: build.dirty }),
  expected: values.expect,
  cases: {},
}
try {
  const primary = await lane('primary')
  const session = (name) => hidden('session-id-' + name)
  const scopedId = session('approved-tool-without-result')
  const cases = []
  if (values.expect === 'green') {
    for (const [name, recipe, expected] of specification) {
      const id = session(name)
      await seed(primary, id, recipe)
      cases.push({ name, id, workspace: primary, expected })
    }
    const separate = await lane('separate')
    await seed(separate, scopedId, { queued: 3 })
    cases.push({
      name: 'same-id-other-workspace',
      id: scopedId,
      workspace: separate,
      expected: observed('idle', 3),
    })

    const foreign = await lane('foreign')
    const foreignJournal = await seed(foreign, scopedId, { queued: 0 })
    await fs.copyFile(path.join(primary.root, scopedId, path.basename(foreignJournal)), foreignJournal)
    cases.push({
      name: 'foreign-journal-copied-under-selected-path',
      id: scopedId,
      workspace: foreign,
      expected: unavailable,
    })

    const replaced = await lane('replacement')
    await seed(replaced, scopedId, pending)
    await fs.rename(replaced.dir, path.join(state, hidden('retired-workspace')))
    const current = await lane('replacement')
    assert.notEqual(replaced.directoryId, current.directoryId)
    cases.push({
      name: 'workspace-replaced-at-same-path',
      id: scopedId,
      workspace: current,
      expected: unavailable,
    })

    const replacedId = session('replaced-generation')
    const oldGeneration = await seed(primary, replacedId, pending)
    const oldBytes = await fs.readFile(oldGeneration)
    await fs.rename(oldGeneration, path.join(state, 'diagnostics-retired-generation.jsonl'))
    const newGeneration = await seed(primary, replacedId, { queued: 0 })
    assert.notDeepEqual(await fs.readFile(newGeneration), oldBytes)
    cases.push({
      name: 'replacement-generation-current-only',
      id: replacedId,
      workspace: primary,
      expected: observed('idle', 0),
    })

    const corrupt = session('corrupt')
    const journal = await seed(primary, corrupt, pending)
    const lines = (await fs.readFile(journal, 'utf8')).trimEnd().split('\n')
    const last = lines.at(-1)
    lines[lines.length - 1] = last.replace(
      /"digest":"([0-9a-f])/,
      (_, digit) => '"digest":"' + (digit === '0' ? '1' : '0'),
    )
    assert.notEqual(lines.at(-1), last)
    await fs.writeFile(journal, lines.join('\n') + '\n')
    cases.push({
      name: 'corrupt-journal',
      id: corrupt,
      workspace: primary,
      expected: { ...unavailable, fault: 'journal' },
    })
    const torn = session('torn')
    const tornJournal = await seed(primary, torn, pending)
    const tornBytes = await fs.readFile(tornJournal)
    assert.equal(tornBytes.at(-1), 10)
    await fs.writeFile(tornJournal, tornBytes.subarray(0, -1))
    cases.push({
      name: 'torn-journal',
      id: torn,
      workspace: primary,
      expected: { ...unavailable, fault: 'journal' },
    })
    cases.push({ name: 'missing-session', id: session('missing'), workspace: primary, expected: unavailable })
    cases.push({
      name: 'missing-home',
      id: scopedId,
      workspace: primary,
      home: uncreatedHome,
      expected: unavailable,
    })
  } else {
    await seed(primary, scopedId, pending)
  }

  await withResource(await localWorkspace(primary.dir, { home, runtime }), async (ws) => {
    const { revision } = await ws.services.profiles.read()
    await ws.services.profiles.edit({
      revision,
      profile: {
        id: hidden('peer-id'),
        kind: 'mcp',
        label: hidden('peer-label'),
        executable,
        args: [service, fileSentinel],
      },
    })
  })
  const before = await proof(state)
  async function observe(workspace, id, homeOverride) {
    const output = await cliCall(
      ['diagnostics', '--session', id, '--workspace', workspace.dir, '--json'],
      homeOverride,
    )
    assert.equal(connections, 0, 'CLI attempted a model or external tool request to the synthetic peer')
    await assert.rejects(fs.stat(fileSentinel), { code: 'ENOENT' }, 'CLI launched the synthetic tool peer')
    assert.equal(await proof(state), before, 'CLI changed the synthetic workspace or local state tree')
    return output
  }
  if (values.expect === 'gap') {
    const help = await cliCall(['help'])
    assert.equal(help.code, 0)
    assert.doesNotMatch(help.stdout, /^ih-neo diagnostics\b/m)
    const output = await observe(primary, scopedId)
    privateOutput(output)
    assert.equal(output.code, 1)
    assert.equal(output.stdout.trim(), '')
    assert.ok(
      /^INVALID_COMMAND\b/.test(output.stderr),
      'Expected the stock CLI to reject diagnostics as unsupported',
    )
    evidence.cases['command-unavailable'] = { exit: output.code, fault: 'INVALID_COMMAND' }
  } else {
    for (const { name, id, workspace, home: homeOverride, expected } of cases) {
      try {
        evidence.cases[name] = validate(await observe(workspace, id, homeOverride), expected)
      } catch (error) {
        throw new Error('Diagnostics case failed: ' + name, { cause: error })
      }
    }
  }
  await writeJson(path.join(scratch, 'diagnostics-receipt.json'), {
    ...evidence,
    stateUnchanged: true,
    modelConnections: connections,
    toolPeerLaunched: false,
  })
  console.log(values.expect + ' passed (' + Object.keys(evidence.cases).length + ' cases)')
} catch (error) {
  await writeJson(path.join(scratch, 'diagnostics-failure.json'), {
    ...evidence,
    connections,
    error: error.stack,
    cause: error.cause?.stack,
  })
  throw error
} finally {
  await new Promise((resolve) => loopback.close(resolve))
}
