import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { watch } from 'node:fs'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'

const script = fileURLToPath(import.meta.url)
const repo = path.resolve(path.dirname(script), '..')
const run = promisify(execFile)
const hash = (data) => createHash('sha256').update(data).digest('hex')
const json = (data) => JSON.stringify(data, null, 2) + '\n'
const timeoutMs = 650
const explicitTimeoutMs = 400
const delayMs = timeoutMs + 250
const definition = 'textDocument/definition'
const cancel = '$/cancelRequest'
const tool = 'workspace_definition'
const files = {
  'probe.ts': 'const abcdef = 7;\n',
  'late.ts': 'let late = 0;\n',
  'normal.ts': 'let normal = 1;\n',
  'overlap.ts': 'let overlap = 2;\n',
  'delayed.ts': 'let delayed = 3;\n',
}

async function readTrace(file) {
  const text = await fs.readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  // A concurrent append can leave the last line incomplete during polling.
  return text
    .slice(0, text.lastIndexOf('\n') + 1)
    .trimEnd()
    .split('\n')
    .filter(Boolean)
    .map(JSON.parse)
}

const incoming = (trace, method) =>
  trace.filter((event) => event.direction === 'receive' && event.method === method)
const requestAt = (trace, position, occurrence = 0) =>
  incoming(trace, definition).filter((event) => event.params.position.character === position)[occurrence]

async function waitFor(file, description, read) {
  const end = performance.now() + 8000
  do {
    const value = read(await readTrace(file))
    if (value) return value
    await sleep(12)
  } while (performance.now() < end)
  throw new Error(`Timed out waiting for ${description}`)
}

function oneChild(trace) {
  assert.equal(new Set(trace.map(({ pid }) => pid)).size, 1, 'expected one actual stdio child')
  assert.equal(incoming(trace, 'initialize').length, 1)
  assert.equal(incoming(trace, 'shutdown').length, 1)
  assert.equal(incoming(trace, 'exit').length, 1)
  return trace[0].pid
}

function location(output, name, workspace, from) {
  assert.equal(output.path, 'probe.ts')
  assert.equal(output.source, 'workspace')
  assert.match(output.sourceVersion, /^[a-f0-9]{64}$/)
  assert.equal(output.locations.length, 1)
  const [point] = output.locations
  assert.deepEqual(
    [point.path, point.line, point.column, point.endLine, point.endColumn],
    [`${name}.ts`, 1, 1, 1, 4],
  )
  assert.match(point.version, /^[a-f0-9]{64}$/)
  assert.equal(
    fileURLToPath(from.result[0].uri),
    path.join(workspace, point.path),
    'stdout must identify the location emitted by this JSON-RPC request',
  )
}

async function configure(ws, spec) {
  const launch = (id, delay = 0) => ({
    id,
    kind: 'lsp',
    label: 'Synthetic ' + id,
    executable: process.execPath,
    args: [spec.peer, spec.traces[id], String(delayMs), String(delay)],
    languageId: 'typescript',
  })
  const profiles = [
    launch('manual-timed', delayMs),
    launch('manual-omitted'),
    launch('manual-inherited'),
    launch('manual-none'),
    launch('model'),
  ]
  let revision = 0
  for (const profile of profiles) ({ revision } = await ws.services.profiles.edit({ revision, profile }))
  assert.deepEqual((await ws.services.profiles.read()).profiles, profiles)
  const available =
    typeof ws.services.definitionWait?.read === 'function' &&
    typeof ws.services.definitionWait?.set === 'function'
  assert.equal(
    available,
    spec.expect === 'green',
    'the independent workspace wait preference must match the expected version',
  )
  if (available) assert.deepEqual(await ws.services.definitionWait.read(), { revision: 0, timeoutMs: null })
  return { profileRevision: revision, profiles, preferenceAvailable: available }
}

async function modelFlow(ws, spec, withResource) {
  const id = 'model-definition',
    trace = spec.traces.model
  const green = spec.expect === 'green'
  const profiles = await ws.services.profiles.read()
  const service = await ws.services.start(id, 'model', profiles.revision)
  assert.equal(service.state, 'ready')
  const target = ws.location(id)
  const turns = new Map()
  const model = {
    async generate(request, emit) {
      const turn = turns.get(request.inputId)
      assert.ok(turn, 'unexpected model request')
      const offered = request.tools.map(({ name }) => name)
      const step = ++turn.steps
      if (step === 1) {
        assert.ok(offered.includes('tool_search'))
        return {
          type: 'tools',
          text: '',
          calls: [
            { id: turn.discover, name: 'tool_search', argumentsJson: JSON.stringify({ names: [tool] }) },
          ],
        }
      }
      if (step === 2) {
        assert.ok(offered.includes(tool))
        const listing = request.messages.findLast(
          ({ role, callId }) => role === 'tool' && callId === turn.discover,
        )
        assert.ok(JSON.parse(listing.content).items.some(({ name }) => name === tool))
        return {
          type: 'tools',
          text: '',
          calls: [
            {
              id: turn.call,
              name: tool,
              argumentsJson: JSON.stringify({
                instanceId: service.id,
                path: 'probe.ts',
                line: 1,
                column: turn.position + 1,
              }),
            },
          ],
        }
      }
      assert.equal(step, 3)
      assert.ok(!turn.stop, 'parent Stop must not continue the model loop')
      const result = request.messages.findLast(({ role, callId }) => role === 'tool' && callId === turn.call)
      assert.ok(result)
      assert.equal(result.errorCode, turn.error)
      if (turn.error) assert.ok(!result.content.includes('late.ts'))
      else assert.equal(JSON.parse(result.content).locations[0].path, turn.name + '.ts')
      emit(turn.error ? 'Observed the explicit tool timeout.' : 'Observed the requested definition.')
      return { type: 'end' }
    },
  }
  const proof = { instanceId: service.id, profileRevision: profiles.revision }
  await withResource(await target.writer(false), async (log) => {
    await withResource(await target.execute(log, model), async (actor) => {
      async function start(input, position, options = {}) {
        const turn = {
          input,
          position,
          discover: input + '-discover',
          call: input + '-definition',
          steps: 0,
          ...options,
        }
        turns.set(input, turn)
        await actor.submit(input, 'Use the stock definition tool on the fixture document.')
        return { turn, settled: actor.session.settled(input) }
      }
      async function terminal({ turn, settled }, status) {
        const input = await settled
        assert.equal(input.status, status)
        assert.equal(turn.steps, status === 'stopped' ? 2 : 3)
        const facts = log
          .records()
          .flatMap(({ seq, ops }) =>
            ops.flatMap(({ patch }) =>
              patch?.neoTextFact ? [{ revision: seq - 1, ...patch.neoTextFact }] : [],
            ),
          )
          .filter((f) => f.inputId === turn.input)
        const request = facts.find(
          (f) => f.type === 'tool/request' && f.calls.some(({ id }) => id === turn.call),
        )
        const result = facts.find((f) => f.type === 'tool/result' && f.callId === turn.call)
        assert.ok(request)
        if (status === 'stopped') {
          assert.equal(facts.at(-1).type, 'turn/stopped')
          assert.ok(!facts.some(({ errorCode }) => errorCode === 'TOOL_TIMEOUT'))
        } else {
          assert.equal(result.request, request.revision)
          assert.equal(result.start, request.start)
          assert.equal(result.errorCode, turn.error)
        }
        return {
          input: turn.input,
          position: turn.position,
          steps: turn.steps,
          nativeRequest: request,
          nativeResult: result,
          terminal: facts.at(-1),
        }
      }

      // The live instance is already ready before the independently persisted wait preference is changed.
      if (green) {
        const empty = await ws.services.definitionWait.read()
        assert.deepEqual(empty, { revision: 0, timeoutMs: null })
        const untimed = await start('omitted-model-wait', 4, { name: 'delayed' })
        proof.omitted = await terminal(untimed, 'completed')
        const initialWire = await readTrace(trace)
        const initial = requestAt(initialWire, 4)
        const response = initialWire.find((event) => event.direction === 'send' && event.id === initial.id)
        assert.ok(response.at - initial.at >= timeoutMs)
        assert.ok(!incoming(initialWire, cancel).length)
        await ws.services.definitionWait.set({ revision: empty.revision, timeoutMs })
        assert.deepEqual(await ws.services.definitionWait.read(), { revision: 1, timeoutMs })
      }

      const held = await start(
        'withheld-model-definition',
        0,
        green ? { error: 'TOOL_TIMEOUT' } : { stop: true },
      )
      const stalled = await waitFor(trace, 'stock definition request', (events) => requestAt(events, 0))
      // Ensure the other request is admitted after the held request but still waits across cancellation.
      await sleep(100)
      const overlapping = servicesLookup(ws, id, service.id, 2)
      void overlapping.catch(() => {})
      const sibling = await waitFor(trace, 'concurrent definition request', (events) => requestAt(events, 1))
      assert.notEqual(stalled.id, sibling.id)
      if (!green) {
        await sleep(timeoutMs)
        assert.equal(actor.session.input(held.turn.input).status, 'started')
        assert.deepEqual(
          incoming(await readTrace(trace), cancel),
          [],
          'the unconfigured release unexpectedly cancelled a running request',
        )
        await actor.session.cancel(held.turn.input)
      }
      proof.withheld = await terminal(held, green ? 'completed' : 'stopped')
      const siblingResult = await overlapping
      const overlapWire = await readTrace(trace)
      const siblingReply = overlapWire.find(
        (event) => event.event === 'unrelated-response' && event.id === sibling.id,
      )
      location(siblingResult, 'overlap', spec.workspace, siblingReply)
      const firstCancel = incoming(overlapWire, cancel)
      assert.deepEqual(
        firstCancel.map(({ params }) => params.id),
        [stalled.id],
      )
      assert.ok(sibling.at <= firstCancel[0].at)
      assert.ok(overlapWire.some((event) => event.event === 'late-response' && event.id === stalled.id))
      const rpcWaitMs = firstCancel[0].at - stalled.at
      assert.ok(rpcWaitMs >= timeoutMs - 35, 'the held request was cancelled prematurely')
      proof.overlap = {
        withheldRpcId: stalled.id,
        concurrentRpcId: sibling.id,
        cancelledRpcIds: firstCancel.map(({ params }) => params.id),
        rpcWaitMs,
        wireResult: siblingReply,
        returnedPath: siblingResult.locations[0].path,
      }

      const stopped = await start('operator-stop', 2, { stop: true })
      const stoppedRpc = await waitFor(trace, 'request before parent Stop', (events) => requestAt(events, 2))
      await actor.session.cancel(stopped.turn.input)
      proof.stop = { ...(await terminal(stopped, 'stopped')), rpcId: stoppedRpc.id }
      const normal = await start('normal-after-late-response', 3, { name: 'normal' })
      proof.normal = await terminal(normal, 'completed')
      const after = await readTrace(trace)
      const currentRpc = requestAt(after, 3)
      location(
        JSON.parse(proof.normal.nativeResult.content),
        'normal',
        spec.workspace,
        after.find((event) => event.event === 'normal-response' && event.id === currentRpc.id),
      )
      assert.deepEqual(
        incoming(after, cancel).map(({ params }) => params.id),
        [stalled.id, stoppedRpc.id],
      )
      assert.equal(incoming(after, 'textDocument/didOpen').length, 1)

      if (green) {
        await ws.services.definitionWait.set({ revision: 1, timeoutMs: null })
        assert.deepEqual(await ws.services.definitionWait.read(), { revision: 2, timeoutMs: null })
        const cleared = await start('cleared-model-wait', 4, { name: 'delayed' })
        proof.cleared = await terminal(cleared, 'completed')
        const more = await readTrace(trace)
        const rpc = requestAt(more, 4, 1)
        assert.ok(
          more.find((event) => event.event === 'delayed-response' && event.id === rpc.id).at - rpc.at >=
            timeoutMs,
        )
        assert.deepEqual(
          incoming(more, cancel).map(({ params }) => params.id),
          [stalled.id, stoppedRpc.id],
        )
        // Keep a non-null preference on disk for both direct-CLI and frozen-release checks.
        await ws.services.definitionWait.set({ revision: 2, timeoutMs })
        proof.savedPreference = await ws.services.definitionWait.read()
        assert.deepEqual(proof.savedPreference, { revision: 3, timeoutMs })
      }
      assert.deepEqual(
        await ws.services.profiles.read(),
        profiles,
        'saving a wait preference changed executable profiles',
      )
      assert.equal(
        (await ws.services.status(id)).instances.find((item) => item.id === service.id).state,
        'ready',
      )
    })
  })
  return proof
}

function servicesLookup(ws, session, instance, column) {
  return ws.services.definition(session, instance, 'probe.ts', 1, column, AbortSignal.timeout(6500), {
    timeoutMs: null,
  })
}

async function worker(specPath, action) {
  const spec = JSON.parse(await fs.readFile(specPath, 'utf8'))
  const api = spec.bundle
    ? await import(pathToFileURL(spec.bundle).href)
    : await import('@ih-neo/local-session')
  assert.equal(typeof api.localWorkspace, 'function')
  let fetches = 0
  globalThis.fetch = () => {
    fetches++
    throw Error('The scripted host is offline.')
  }
  const result = await api.withResource(
    await api.localWorkspace(spec.workspace, { home: spec.home, runtime: spec.runtime }),
    (ws) => (action === 'configure' ? configure(ws, spec) : modelFlow(ws, spec, api.withResource)),
  )
  if (action === 'model') result.pid = oneChild(await readTrace(spec.traces.model))
  assert.equal(fetches, 0)
  console.log(JSON.stringify(result))
}

function inside(root, directory) {
  const relative = path.relative(root, directory)
  return (
    !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
  )
}

async function installed(directory) {
  const artifact = await fs.realpath(directory)
  const resources = path.join(artifact, 'resources')
  const portable = JSON.parse(await fs.readFile(path.join(artifact, 'portable-receipt.json'), 'utf8'))
  const app = path.join(resources, 'app', 'src')
  const candidates = []
  for (const name of await fs.readdir(app)) {
    if (!/^shared-[\w-]+\.mjs$/.test(name)) continue
    const file = path.join(app, name)
    const source = await fs.readFile(file, 'utf8')
    const exported = source.slice(source.lastIndexOf('\nexport {'))
    if (/^  localWorkspace,/m.test(exported) && /^  withResource,/m.test(exported)) candidates.push(file)
  }
  assert.equal(
    candidates.length,
    1,
    'the actual portable must expose the public workspace API in one bundled chunk',
  )
  const program = {
    artifact,
    source: portable.source,
    payloadSha256: portable.payloadSha256,
    bundle: candidates[0],
    node: path.join(resources, 'node', process.platform === 'win32' ? 'node.exe' : 'node'),
    cli: path.join(resources, 'app', 'cli.mjs'),
    runtime: path.join(resources, 'gateway'),
  }
  for (const file of [program.node, program.cli, program.bundle]) {
    const key = path.relative(artifact, file).split(path.sep).join('/')
    const recorded = portable.files.find((item) => item.path === key)
    assert.ok(recorded)
    assert.equal(
      hash(await fs.readFile(file)),
      recorded.sha256,
      `portable failed to match its receipt for ${key}`,
    )
  }
  return program
}

async function fileInventory(roots) {
  const inventory = {}
  for (const root of roots) {
    for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath, entry.name)
      if (entry.isFile()) {
        const info = await fs.stat(file)
        inventory[file] = { bytes: info.size, sha256: hash(await fs.readFile(file)), mtimeMs: info.mtimeMs }
      } else assert.ok(entry.isDirectory(), 'unexpected symlink or device in synthetic data')
    }
  }
  return inventory
}

async function proveReadOnly(roots, report, read) {
  const initial = await fileInventory(roots)
  const events = []
  const watchers = roots.map((root) =>
    watch(root, { recursive: true }, (type, file) => events.push({ root, type, file })),
  )
  try {
    return await read()
  } finally {
    await sleep(70)
    for (const watcher of watchers) watcher.close()
    const final = await fileInventory(roots)
    // Directory enumeration can emit change events on Windows. Files and renames are still guarded.
    const suspicious = []
    for (const event of events) {
      const candidate = typeof event.file === 'string' && path.join(event.root, event.file)
      const info = candidate && (await fs.stat(candidate).catch(() => undefined))
      if (event.type !== 'change' || !info?.isDirectory()) suspicious.push(event)
    }
    await fs.writeFile(report, json({ before: initial, after: final, events, suspicious }))
    assert.deepEqual(final, initial, 'direct CLI lookup changed workspace, settings or native files')
    assert.deepEqual(suspicious, [], 'direct CLI lookup wrote or renamed a protected file')
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      runtime: { type: 'string' },
      portable: { type: 'string' },
      out: { type: 'string' },
      expect: { type: 'string', default: 'green' },
      'rollback-portable': { type: 'string' },
      help: { type: 'boolean' },
    },
  })
  const usage =
    'node audit/check-language-deadline.mjs (--runtime GW | --portable DIR) --out DIR --expect green|gap [--rollback-portable DIR]'
  if (values.help) return console.log(usage)
  assert.ok(values.out && Boolean(values.runtime) !== Boolean(values.portable), usage)
  assert.ok(['green', 'gap'].includes(values.expect), usage)
  assert.ok(!values['rollback-portable'] || values.expect === 'green', usage)
  const artifact = await fs.realpath(values.portable ?? values.runtime)
  const out = await fs.realpath(values.out)
  assert.ok(!inside(repo, out) && !inside(artifact, out), 'choose an output outside the source and artifact')
  const program = values.portable
    ? await installed(artifact)
    : {
        node: process.execPath,
        cli: path.join(repo, 'apps', 'cli', 'src', 'cli.mjs'),
        runtime: artifact,
      }
  const root = await fs.mkdtemp(path.join(out, `neo-language-deadline-${values.expect}-`))
  const dirs = Object.fromEntries(
    ['workspace', 'home', 'config', 'user', 'temp', 'wire', 'commands'].map((key) => [
      key,
      path.join(root, key),
    ]),
  )
  await Promise.all(Object.values(dirs).map((dir) => fs.mkdir(dir)))
  await Promise.all(
    Object.entries(files).map(([name, text]) => fs.writeFile(path.join(dirs.workspace, name), text)),
  )
  const traces = Object.fromEntries(
    ['manual-timed', 'manual-omitted', 'manual-inherited', 'manual-none', 'model'].map((id) => [
      id,
      path.join(dirs.wire, `${id}.jsonl`),
    ]),
  )
  const spec = {
    ...program,
    ...dirs,
    traces,
    expect: values.expect,
    peer: path.join(repo, 'audit', 'fixtures', 'definition-deadline-peer.mjs'),
  }
  const specPath = path.join(root, 'fixture.json')
  await fs.writeFile(specPath, json(spec))
  const calls = []
  const tripwire = createServer((req, res) => {
    calls.push(req.url)
    res.writeHead(500).end('Unexpected model dispatch')
  })
  await new Promise((resolve, reject) => tripwire.once('error', reject).listen(0, '127.0.0.1', resolve))
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(PATH|SystemRoot|WINDIR|SystemDrive|ComSpec|PATHEXT|ProgramFiles|ProgramData)$/i.test(key),
      ),
    ),
    HOME: dirs.user,
    USERPROFILE: dirs.user,
    APPDATA: path.join(dirs.user, 'roaming'),
    LOCALAPPDATA: path.join(dirs.user, 'local'),
    TEMP: dirs.temp,
    TMP: dirs.temp,
    TMPDIR: dirs.temp,
    NO_PROXY: '127.0.0.1',
    IH_CONFIG_DIR: dirs.config,
    IH_NEO_HOME: dirs.home,
    IH_NEO_RUNTIME: values.portable ? path.join(root, 'absent-external-runtime') : program.runtime,
    IH_NEO_BASE_URL: `http://127.0.0.1:${tripwire.address().port}`,
    IH_NEO_PROTOCOL: 'chat',
    IH_NEO_MODEL: 'never-called',
    IH_NEO_API_KEY: 'synthetic-loopback',
  }
  const report = {
    root,
    expected: values.expect,
    program,
    timeoutMs,
    explicitTimeoutMs,
    delayedReplyMs: delayMs,
    invocation: process.argv,
  }
  async function command(label, executable, argv) {
    let result
    try {
      result = {
        code: 0,
        ...(await run(executable, argv, {
          cwd: dirs.workspace,
          env,
          windowsHide: true,
          timeout: 65000,
          maxBuffer: 2 ** 22,
        })),
      }
    } catch (error) {
      result = {
        code: error.code,
        signal: error.signal,
        stdout: error.stdout ?? '',
        stderr: error.stderr ?? '',
      }
    }
    await fs.writeFile(path.join(dirs.commands, label + '.json'), json({ executable, argv, ...result }))
    assert.ok(Number.isInteger(result.code) && !result.signal, `${label} could not run normally`)
    return result
  }
  async function host(label) {
    const result = await command(label, program.node, [
      '--no-experimental-sqlite',
      script,
      '--worker',
      specPath,
      label,
    ])
    assert.equal(result.code, 0, result.stderr || result.stdout)
    return JSON.parse(result.stdout)
  }
  const cli = (label, args, selected = program) =>
    command(label, selected.node, [
      '--no-experimental-sqlite',
      selected.cli,
      ...args,
      '--workspace',
      dirs.workspace,
      '--session',
      'direct-definition',
      '--json',
    ])

  try {
    report.configuration = await host('configure')
    // Materialize only the usual reader bookkeeping using the supported CLI before testing lookups.
    const listed = await cli('warm-profile-reader', ['services'])
    assert.equal(listed.code, 0, listed.stderr)
    assert.deepEqual(JSON.parse(listed.stdout).profiles, report.configuration.profiles)
    const protectedRoots = [dirs.workspace, dirs.home, dirs.config, dirs.user, dirs.temp]
    const direct = ['definition', '--file', 'probe.ts', '--line', '1']
    async function cliUntimed(label, profile, args = []) {
      const plain = await cli(label, [...direct, '--service-id', profile, '--column', '5', ...args])
      assert.equal(plain.code, 0, plain.stderr)
      assert.equal(plain.stderr.trim(), '')
      const plainWire = await readTrace(traces[profile])
      const query = requestAt(plainWire, 4)
      const reply = plainWire.find((event) => event.event === 'delayed-response' && event.id === query.id)
      location(JSON.parse(plain.stdout), 'delayed', dirs.workspace, reply)
      assert.ok(reply.at - query.at > timeoutMs)
      assert.deepEqual(incoming(plainWire, cancel), [])
      return {
        rpcId: query.id,
        rpcWaitMs: reply.at - query.at,
        pid: oneChild(plainWire),
        stdout: JSON.parse(plain.stdout),
      }
    }
    report.manualOmitted = await proveReadOnly(
      protectedRoots,
      path.join(root, 'direct-default-immutability.json'),
      () => cliUntimed('manual-omitted-timeout', 'manual-omitted'),
    )
    report.model = await host('model')
    if (values.expect === 'green') {
      assert.deepEqual(report.model.savedPreference, { revision: 3, timeoutMs })
    }
    await proveReadOnly(protectedRoots, path.join(root, 'direct-cli-immutability.json'), async () => {
      const timed = await cli('manual-explicit-timeout', [
        ...direct,
        '--service-id',
        'manual-timed',
        '--column',
        '1',
        '--timeout-ms',
        String(explicitTimeoutMs),
      ])
      assert.equal(timed.code, 1)
      assert.equal(timed.stdout.trim(), '')
      const timedWire = await readTrace(traces['manual-timed'])
      if (values.expect === 'green') {
        assert.match(timed.stderr, /^TOOL_TIMEOUT\b/)
        const query = requestAt(timedWire, 0)
        assert.ok(query)
        assert.equal(incoming(timedWire, definition).length, 1)
        const cancelling = incoming(timedWire, cancel)
        assert.deepEqual(
          cancelling.map(({ params }) => params.id),
          [query.id],
        )
        const initialization = timedWire.find((event) => event.event === 'initialize-response')
        assert.ok(initialization.at - incoming(timedWire, 'initialize')[0].at > timeoutMs)
        const late = timedWire.find((event) => event.event === 'late-response' && event.id === query.id)
        assert.ok(late)
        const rpcWaitMs = cancelling[0].at - query.at
        assert.ok(
          rpcWaitMs >= explicitTimeoutMs - 35 && rpcWaitMs < timeoutMs,
          'manual override must use its explicit wait instead of the workspace preference',
        )
        report.manualTimeout = {
          code: 'TOOL_TIMEOUT',
          rpcId: query.id,
          rpcWaitMs,
          initWaitMs: initialization.at - incoming(timedWire, 'initialize')[0].at,
          pid: oneChild(timedWire),
          late,
        }
        const inherited = await cli('manual-uses-saved-wait', [
          ...direct,
          '--service-id',
          'manual-inherited',
          '--column',
          '1',
        ])
        assert.equal(inherited.code, 1)
        assert.equal(inherited.stdout.trim(), '')
        assert.match(inherited.stderr, /^TOOL_TIMEOUT\b/)
        const inheritedWire = await readTrace(traces['manual-inherited'])
        const request = requestAt(inheritedWire, 0)
        const observedCancel = incoming(inheritedWire, cancel)
        assert.deepEqual(
          observedCancel.map(({ params }) => params.id),
          [request.id],
        )
        assert.ok(observedCancel[0].at - request.at >= timeoutMs - 35)
        report.manualInherited = {
          code: 'TOOL_TIMEOUT',
          rpcId: request.id,
          rpcWaitMs: observedCancel[0].at - request.at,
          pid: oneChild(inheritedWire),
        }
      } else {
        assert.equal(timed.stderr.trim(), 'ERR_PARSE_ARGS_UNKNOWN_OPTION')
        assert.deepEqual(timedWire, [])
        report.manualTimeout = { cliFlagUnsupported: true, rpcRequests: 0, stderr: timed.stderr.trim() }
      }
      if (values.expect === 'green')
        report.manualNone = await cliUntimed('manual-clears-wait-for-one-call', 'manual-none', [
          '--timeout-ms',
          'none',
        ])

      if (values['rollback-portable']) {
        const frozen = await installed(await fs.realpath(values['rollback-portable']))
        assert.equal(frozen.source.commit, 'f860f86603ef57c5e939625273f6efc0316587d0')
        const after = await cli('rollback-lists-profiles', ['services'], frozen)
        assert.equal(after.code, 0, after.stderr)
        assert.deepEqual(JSON.parse(after.stdout).profiles, report.configuration.profiles)
        report.rollback = {
          program: frozen,
          profiles: JSON.parse(after.stdout).profiles,
          savedPreference: report.model.savedPreference,
        }
      }
    })
    assert.deepEqual(calls, [], 'the manual or model path reached the provider tripwire')
    report.providerRequests = calls.length
    report.passed = true
  } catch (error) {
    report.passed = false
    report.error = error.stack
    report.providerRequests = calls.length
    process.exitCode = 1
  } finally {
    tripwire.closeAllConnections()
    await new Promise((resolve) => tripwire.close(resolve))
    const resultFile = path.join(root, 'result.json')
    await fs.writeFile(resultFile, json(report))
    console.log(json({ resultFile, passed: report.passed, error: report.error }))
  }
}

if (process.argv[2] === '--worker') await worker(process.argv[3], process.argv[4])
else await main()
