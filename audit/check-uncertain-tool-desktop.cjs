const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const { createServer } = require('node:http')
const { createRequire } = require('node:module')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { parseArgs, promisify } = require('node:util')

const sessionId = 'uncertain-tool-audit'
const inputId = 'synthetic-mutation'
const queuedId = 'independent-input'
const queuedText = 'Independently review the test plan.'
const tool = 'synthetic_publish_report'
const callId = 'synthetic-publish-original'
const target = 'reports/synthetic-result.txt'
const version = 'synthetic-base-26'
const timeoutCode = 'TOOL_TIMEOUT_OUTCOME_UNKNOWN'
const readLabel = '查看這次呼叫的紀錄'
const acknowledgeLabel = '我已核對，結束本回合'
const resumeLabel = '繼續處理 1 筆排隊訊息'

const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'))
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n')
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const exec = promisify(execFile)

function inside(root, file) {
  const relative = path.relative(root, file)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

async function until(label, check, timeoutMs = 15000) {
  const limit = Date.now() + timeoutMs
  do {
    const value = await check()
    if (value) return value
    await pause(50)
  } while (Date.now() < limit)
  throw Error('Timed out waiting for ' + label)
}

function nativeReceipt(log) {
  const records = log.records()
  const facts = records.flatMap(({ seq, digest, ops }) =>
    ops.flatMap(({ patch }) =>
      patch?.neoTextFact ? [{ revision: seq - 1, digest, fact: patch.neoTextFact }] : [],
    ),
  )
  return { facts, commits: records.map(({ digest, ops }) => ({ digest, operations: ops.length })) }
}

async function nativeState(workspace, home, runtime, read) {
  const { localWorkspace, withResource } = await import('@ih-neo/local-session')
  return withResource(await localWorkspace(workspace, { home, runtime }), async (ws) =>
    withResource(await ws.location(sessionId).read(), read),
  )
}

async function seed(workspace, home, runtime, withVersion) {
  const { localWorkspace, withResource } = await import('@ih-neo/local-session')
  const args = { path: target, ...(withVersion && { baseRevision: version }) }
  const call = { id: callId, name: tool, argumentsJson: JSON.stringify(args) }
  const modelInputs = []
  const toolCalls = []
  const allow = Promise.withResolvers()
  const producer = Promise.withResolvers()
  let approval
  const model = {
    async generate(request) {
      modelInputs.push(request.inputId)
      assert.equal(request.inputId, inputId)
      assert.equal(request.step, request.start)
      return { type: 'tools', calls: [call] }
    },
  }
  const pkg = {
    id: 'uncertain-tool-desktop-fixture',
    tools: [
      {
        definition: {
          name: tool,
          description: 'Simulate publishing a report.',
          inputSchema: { type: 'object' },
        },
        effect: 'write',
        confirmEachCall: true,
        timeoutMs: 100,
      },
    ],
    async mount() {
      return {
        execute(name, received, _context, signal) {
          toolCalls.push({ name, args: received, signal })
          // Simulate a dispatched operation that never confirms its outcome before the deadline.
          return producer.promise
        },
      }
    },
  }
  try {
    await withResource(
      await localWorkspace(workspace, { home, runtime, toolPackages: [pkg] }),
      async (ws) => {
        const location = ws.location(sessionId)
        await withResource(await location.writer(false), async (log) => {
          const execution = await location.execute(log, model, {
            requestApproval: (approvedCall, _context, effect) => {
              approval = { approvedCall, effect }
              return allow.promise
            },
          })
          await withResource(execution, async (actor) => {
            try {
              await actor.submit(
                inputId,
                'Publish the synthetic report.',
                model,
                true,
                undefined,
                undefined,
                'ask-all',
              )
              await until('approval for the initial mutation', () => approval)
              assert.equal(approval.effect, 'write')
              assert.equal(approval.approvedCall.id, callId)
              await actor.submit(queuedId, queuedText)
              assert.equal(actor.session.input(queuedId)?.status, 'queued')
              allow.resolve('allow')
              await until('the real timeout handoff', () => actor.session.unconfirmedTurn === inputId)
              assert.equal(actor.session.input(inputId)?.status, 'started')
              assert.equal(actor.session.input(queuedId)?.status, 'queued')
              assert.deepEqual(modelInputs, [inputId])
              assert.equal(toolCalls.length, 1)
              assert.equal(toolCalls[0].name, tool)
              assert.deepEqual(toolCalls[0].args, args)
              assert.equal(toolCalls[0].signal.reason?.code, 'TOOL_TIMEOUT')
            } finally {
              allow.resolve('deny')
              producer.resolve({ content: 'Late synthetic producer response' })
            }
          })
        })
      },
    )
  } finally {
    allow.resolve('deny')
    producer.resolve({ content: 'Late synthetic producer response' })
  }
  return nativeState(workspace, home, runtime, (log) => {
    const { facts: before, commits } = nativeReceipt(log)
    const requests = before.filter(({ fact }) => fact.type === 'tool/request')
    const results = before.filter(({ fact }) => fact.type === 'tool/result')
    assert.equal(requests.length, 1)
    assert.equal(results.length, 1)
    const [request] = requests,
      [result] = results
    assert.deepEqual(request.fact.calls, [call])
    assert.equal(result.fact.inputId, inputId)
    assert.equal(result.fact.callId, callId)
    assert.equal(result.fact.request, request.revision)
    assert.equal(result.fact.errorCode, timeoutCode)
    assert.equal(JSON.parse(result.fact.content).status, 'outcome-unknown')
    assert.ok(
      !before.some(
        ({ fact }) =>
          fact.type === 'turn/interrupted' || (fact.inputId === queuedId && fact.type === 'turn/start'),
      ),
    )
    return {
      birth: log.records()[0].digest,
      start: result.fact.start,
      request: request.revision,
      resultRevision: result.revision,
      resultAnchor: result.revision + '.' + result.digest,
      diagnostic: result.fact.content,
      modelInputs,
      toolDispatches: toolCalls.length,
      before,
      commits,
    }
  })
}

async function exercise(win, fixture, calls) {
  const ui = (fn, ...args) =>
    win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const has = (label) =>
    ui(
      (label) =>
        [...document.querySelectorAll('button')].some(
          (button) => button.innerText.trim() === label && button.getClientRects().length,
        ),
      label,
    )
  const resumeAvailable = () =>
    ui(
      (label) =>
        [...document.querySelectorAll('button')].some(
          (button) => button.innerText.trim() === label && button.getClientRects().length && !button.disabled,
        ),
      resumeLabel,
    )
  const click = async (label) => {
    await until(label, () => has(label))
    assert.equal(
      await ui((label) => {
        const button = [...document.querySelectorAll('button')].find(
          (candidate) => candidate.innerText.trim() === label && candidate.getClientRects().length,
        )
        if (!button || button.disabled) return false
        button.click()
        return true
      }, label),
      true,
      label,
    )
  }
  const { expected, withVersion, foreign, screenshot } = fixture
  const card = await until('native recovery card', () =>
    ui(() => {
      const summary = [...document.querySelectorAll('strong')].find(
        (node) => node.innerText === '外部操作結果待確認',
      )
      if (!summary?.getClientRects().length) return null
      return summary.parentElement.innerText
    }),
  )
  const labels = card.split('\n')
  const timelineState = await until('recorded unknown execution outcome', () =>
    ui(() => {
      const row = [...document.querySelectorAll('.tool-activity[data-tool-state="unknown"]')].find((el) =>
        el.textContent.includes('synthetic_publish_report'),
      )
      return row?.innerText ?? null
    }),
  )
  assert.match(timelineState, /結果未知/)
  assert.doesNotMatch(timelineState, /執行失敗/)

  assert.ok(labels.includes(tool + ' · 呼叫 ' + callId + ' · 請求 #' + expected.request), card)
  assert.ok(labels.includes('原請求目標 ' + target), card)
  if (withVersion) assert.ok(labels.includes('原請求版本 ' + version), card)
  else assert.doesNotMatch(card, /原請求版本|synthetic-base-26/)
  assert.equal(await has(resumeLabel), false, 'Queue must stay held before reconciliation')
  assert.ok((await ui(() => document.body.innerText)).includes(queuedText))

  await click(readLabel)
  const output = await until('saved diagnostic in the visible reader', () =>
    ui(() => {
      const pre = document.querySelector('pre[aria-label="已保存的輸出文字"]')
      return pre?.getClientRects().length ? pre.textContent : null
    }),
  )
  assert.ok(
    (await ui(() => document.querySelector('[data-output-provenance]')?.innerText ?? '')).includes(
      '本會話保存的等候紀錄',
    ),
  )
  assert.equal(output, expected.diagnostic, 'The renderer must show the original diagnostic verbatim')
  const opened = calls.find(({ kind, reply }) => kind === 'outputs/page' && reply?.value?.kind === 'read')
  assert.ok(opened?.reply.ok)
  const saved = opened.reply.value
  assert.equal(opened.params.sessionId, sessionId)
  assert.equal(opened.params.birth, expected.birth)
  assert.equal(saved.record.callId, callId)
  assert.equal(saved.record.tool, tool)
  assert.equal(saved.record.revision, expected.resultRevision)
  assert.equal(saved.record.resultAnchor, expected.resultAnchor)
  assert.equal(saved.record.errorCode, timeoutCode)
  assert.equal(saved.record.provenance, 'native')
  assert.equal(saved.record.exact, true)
  assert.equal(saved.text, expected.diagnostic)
  assert.equal(saved.fieldSha256, sha256(expected.diagnostic))
  assert.equal(saved.fieldBytes, Buffer.byteLength(expected.diagnostic))
  assert.equal(await ui(() => document.querySelector('[data-output-provenance]')?.innerText),
    '本會話保存的等候紀錄 · 紀錄 ' + expected.resultRevision)

  if (foreign) {
    // Same conversation ID, same local tool ID and call ID, different physical workspace and birth.
    assert.notEqual(foreign.birth, expected.birth)
    assert.notEqual(foreign.query.ref, opened.params.query.ref)
    for (const birth of [foreign.birth, expected.birth]) {
      const denied = await ui((query) => window.neo.request('outputs/page', query), { ...foreign, birth })
      assert.equal(denied.kind, 'unavailable', 'Another workspace must not authorize an original output read')
      assert.equal(Object.hasOwn(denied, 'text'), false)
    }
  }
  if (screenshot) {
    await ui(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const bitmap = await win.webContents.capturePage()
    assert.ok(!bitmap.isEmpty())
    await fs.writeFile(screenshot, bitmap.toPNG())
  }

  await click(acknowledgeLabel)
  await until(resumeLabel, resumeAvailable)
  assert.equal(await has(acknowledgeLabel), false, 'Acknowledged card must disappear')
  assert.ok(
    (await ui(() => document.body.innerText)).includes(queuedText),
    'Independent input must remain queued',
  )
  const first = calls.find(({ kind }) => kind === 'acknowledge')
  assert.deepEqual(first?.params, { sessionId, inputId, start: expected.start })
  assert.equal(first.reply.value?.status, 'interrupted')
  // Retry the exact renderer-to-main command to simulate stale/double delivery after the button disappears.
  const repeated = await ui((params) => window.neo.request('acknowledge', params), first.params)
  assert.deepEqual(repeated, first.reply.value)
  assert.equal(await resumeAvailable(), true)
  assert.ok(!calls.some(({ kind }) => ['submit', 'send', 'resumeQueue'].includes(kind)))
  return {
    card,
    timelineState: 'unknown',
    diagnostic: saved.text,
    resultAnchor: saved.record.resultAnchor,
    authorizedRead: opened.params,
    foreignReadsDenied: foreign ? 2 : 0,
    acknowledgementStatus: first.reply.value.status,
    repeatedAcknowledgement: repeated.status,
    queueResumeButton: resumeLabel,
    screenshot,
  }
}

async function runElectron() {
  const { app, ipcMain, session } = require('electron')
  const { NEO_UNCERTAIN_AUDIT_DIR: folder, NEO_UNCERTAIN_AUDIT_MAIN: main } = process.env
  process.argv = process.argv.filter((arg) => arg !== '--user-data-dir=' + process.env.IH_NEO_DESKTOP_HOME)
  const fixture = await readJson(path.join(folder, 'fixture.json'))
  const packaged = app.isPackaged && !process.defaultApp
  assert.equal(packaged, fixture.mode === 'portable')
  const calls = []
  const handle = ipcMain.handle
  ipcMain.handle = function (channel, listener) {
    if (channel !== 'neo:request') return handle.call(this, channel, listener)
    ipcMain.handle = handle
    return handle.call(this, channel, async (event, kind, params) => {
      const reply = await listener(event, kind, params)
      calls.push({ kind, params, reply })
      return reply
    })
  }
  let blockedNetwork = 0
  app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest(({ url }, done) => {
      const cancel = /^(https?|wss?|ftp):/i.test(url)
      if (cancel) blockedNetwork++
      done({ cancel })
    })
  })
  app.once('browser-window-created', (_, win) => {
    win.show = () => win.showInactive()
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', async () => {
      try {
        const report = await exercise(win, fixture, calls)
        assert.equal(blockedNetwork, 0)
        assert.equal(calls.filter(({ kind }) => kind === 'acknowledge').length, 2)
        await writeJson(path.join(folder, 'renderer.json'), {
          ...report,
          packaged,
          electron: process.versions.electron,
          blockedNetwork,
          ipc: calls.map(({ kind }) => kind),
        })
      } catch (error) {
        await fs.writeFile(path.join(folder, 'renderer-error.txt'), String(error.stack))
        const dom = await win.webContents.executeJavaScript('document.body.innerText').catch(() => '')
        await fs.writeFile(path.join(folder, 'renderer-text.txt'), dom)
        process.exitCode = 1
      } finally {
        app.quit()
      }
    })
  })
  require(main)
}

async function isolate(folder, home, runtime, endpoint) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|SystemRoot|WINDIR|SystemDrive|ComSpec|PATHEXT|ProgramFiles|ProgramData)$/i.test(name),
    ),
  )
  const dirs = {
    HOME: 'user',
    APPDATA: 'roaming',
    LOCALAPPDATA: 'local',
    TEMP: 'temp',
    IH_CONFIG_DIR: 'providers',
    IH_NEO_DESKTOP_HOME: 'profile',
    XDG_CONFIG_HOME: 'config',
    XDG_DATA_HOME: 'data',
    XDG_CACHE_HOME: 'cache',
  }
  for (const [name, dir] of Object.entries(dirs)) {
    env[name] = path.join(folder, dir)
    await fs.mkdir(env[name], { recursive: true })
  }
  return {
    ...env,
    USERPROFILE: env.HOME,
    TMP: env.TEMP,
    TMPDIR: env.TEMP,
    IH_NEO_HOME: home,
    IH_NEO_RUNTIME: runtime,
    IH_NEO_NODE: process.execPath,
    IH_NEO_PROTOCOL: 'chat',
    IH_NEO_MODEL: 'uncertain-tool-loopback',
    IH_NEO_API_KEY: 'loopback-only',
    IH_NEO_BASE_URL: endpoint,
    NO_PROXY: '127.0.0.1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(folder, 'absent-git-config'),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    ELECTRON_ENABLE_LOGGING: '1',
  }
}

async function launch(executable, args, folder, env, timeout = 90000) {
  const outcome = await exec(executable, args, { cwd: folder, env, windowsHide: true, timeout }).catch(
    (error) => error,
  )
  await fs.writeFile(path.join(folder, 'stdout.log'), outcome.stdout ?? '')
  await fs.writeFile(path.join(folder, 'stderr.log'), outcome.stderr ?? '')
  const failure = await fs.readFile(path.join(folder, 'renderer-error.txt'), 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (failure) throw Error(failure + '\nEvidence directory: ' + folder)
  if (outcome instanceof Error) throw outcome
}

async function portableApp(source, copy) {
  await fs.cp(source, copy, { recursive: true })
  const app = path.join(copy, 'resources', 'app')
  const manifest = path.join(app, 'package.json')
  const pkg = await readJson(manifest)
  const main = await fs.realpath(path.resolve(app, pkg.main))
  assert.ok(inside(app, main))
  const driver = 'uncertain-tool-audit.cjs'
  await fs.copyFile(__filename, path.join(app, driver))
  await writeJson(manifest, { ...pkg, main: driver })
  return {
    main,
    executable: path.join(copy, 'I-Harness.exe'),
    runtime: path.join(copy, 'resources', 'gateway'),
    portable: true,
  }
}

async function freshSandbox(out, protectedRoots) {
  const parent = await fs.realpath(out)
  assert.ok((await fs.stat(parent)).isDirectory(), '--out must be an existing directory')
  assert.ok(
    !protectedRoots.some((root) => inside(root, parent)),
    'Choose --out outside the source, runtime, and app inputs',
  )
  const folder = await fs.realpath(await fs.mkdtemp(path.join(parent, 'uncertain-tool-desktop-')))
  assert.equal(path.relative(parent, path.dirname(folder)), '', 'Expected a fresh physical child of --out')
  assert.ok(
    !protectedRoots.some((root) => inside(root, folder) || inside(folder, root)),
    'The audit sandbox must be separate from every input',
  )
  return folder
}

async function audit() {
  const { values } = parseArgs({
    options: {
      runtime: { type: 'string' },
      out: { type: 'string' },
      portable: { type: 'string' },
      'dev-app': { type: 'string' },
      'portable-only': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  })
  const usage =
    'node audit/check-uncertain-tool-desktop.cjs --runtime DEV_GATEWAY --out SCRATCH\n' +
    '  [--dev-app BUILT_DESKTOP_DIR] [--portable UNPACKED_NEO [--portable-only]]\n' +
    'Set --out or IH_NEO_AUDIT_OUT to an existing scratch directory outside all app inputs.\n' +
    'Use a current Dev renderer build and the unpacked portable from the same candidate.\n' +
    'Creates two synthetic roots and fresh profiles per mode. Saves one screenshot and receipt.'
  if (values.help) return console.log(usage)
  assert.equal(process.platform, 'win32')
  const out = values.out ?? process.env.IH_NEO_AUDIT_OUT
  assert.ok(values.runtime && out && (!values['portable-only'] || values.portable), usage)
  const repo = await fs.realpath(path.resolve(__dirname, '..'))
  const runtime = await fs.realpath(values.runtime)
  const source = values.portable && (await fs.realpath(values.portable))
  const protectedRoots = [repo, runtime, path.dirname(await fs.realpath(process.execPath))]
  const modes = {}
  if (!values['portable-only']) {
    const desktop = await fs.realpath(values['dev-app'] ?? path.join(repo, 'apps', 'desktop'))
    const executable = await fs.realpath(createRequire(path.join(desktop, 'package.json'))('electron'))
    protectedRoots.push(desktop, path.dirname(executable))
    modes.dev = { main: path.join(desktop, 'src', 'main.cjs'), executable, runtime }
  }
  if (source) protectedRoots.push(source)
  const folder = await freshSandbox(out, protectedRoots)
  console.log('Audit scratch: ' + folder)
  if (source) modes.portable = await portableApp(source, path.join(folder, 'private-portable'))
  const screenshot = path.join(folder, 'uncertain-tool-recovery.png')
  const evidence = {}
  let connections = 0
  const server = createServer((_request, response) => response.writeHead(503).end())
  server.on('connection', () => connections++)
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const endpoint = 'http://127.0.0.1:' + server.address().port
  try {
    for (const [mode, app] of Object.entries(modes)) {
      evidence[mode] = {}
      const home = path.join(folder, mode, 'state')
      const reader = path.join(folder, mode, 'journal-reader')
      await Promise.all([home, reader].map((dir) => fs.mkdir(dir, { recursive: true })))
      const readerEnv = await isolate(reader, home, runtime, endpoint)
      readerEnv.NEO_UNCERTAIN_AUDIT_SANDBOX = folder
      let foreign
      for (const withVersion of [true, false]) {
        const name = withVersion ? 'recorded-version' : 'no-version'
        const base = path.join(folder, mode, name)
        const workspace = path.join(base, 'workspace')
        const seedFolder = path.join(base, 'seed')
        const cold = path.join(base, 'cold')
        await Promise.all([workspace, seedFolder, cold].map((dir) => fs.mkdir(dir, { recursive: true })))
        const seedEnv = await isolate(seedFolder, home, runtime, endpoint)
        seedEnv.NEO_UNCERTAIN_AUDIT_SANDBOX = folder
        await launch(
          process.execPath,
          [__filename, '--seed', workspace, home, runtime, String(withVersion)],
          seedFolder,
          seedEnv,
        )
        const expected = await readJson(path.join(seedFolder, 'seed.json'))
        await writeJson(path.join(cold, 'fixture.json'), {
          mode,
          expected,
          withVersion,
          foreign,
          ...(withVersion && mode === (modes.portable ? 'portable' : 'dev') && { screenshot }),
        })
        const env = await isolate(cold, home, app.runtime, endpoint)
        Object.assign(env, { NEO_UNCERTAIN_AUDIT_DIR: cold, NEO_UNCERTAIN_AUDIT_MAIN: app.main })
        await launch(
          app.executable,
          [
            '--user-data-dir=' + env.IH_NEO_DESKTOP_HOME,
            ...(!app.portable ? [__filename] : []),
            '--workspace',
            workspace,
            '--session',
            sessionId,
          ],
          cold,
          env,
        )
        const observed = await readJson(path.join(cold, 'renderer.json'))
        if (withVersion) foreign = observed.authorizedRead
        await launch(process.execPath, [__filename, '--read', workspace, home, runtime], reader, readerEnv)
        const { facts: after, commits } = await readJson(path.join(reader, 'native-receipt.json'))
        assert.deepEqual(commits.slice(0, -1), expected.commits, 'Existing native commits must be unchanged')
        assert.equal(commits.at(-1)?.operations, 1, 'Only the interruption may be appended')
        assert.deepEqual(
          after.slice(0, -1),
          expected.before,
          'Cold open, read, and acknowledge must preserve all native facts',
        )
        assert.deepEqual(after.at(-1)?.fact, { type: 'turn/interrupted', inputId, start: expected.start })
        assert.deepEqual(
          await fs.readdir(workspace),
          [],
          'The synthetic producer must cause no workspace writes',
        )
        assert.equal(connections, 0, 'Desktop tried to dispatch a model request to the loopback')
        evidence[mode][name] = {
          ...observed,
          seedToolDispatches: expected.toolDispatches,
          seedModelInputs: expected.modelInputs,
          appendedFacts: after.slice(expected.before.length).map(({ fact }) => fact),
          workspaceUnchanged: true,
        }
      }
      console.log(mode + ' passed')
    }
    await writeJson(path.join(folder, 'receipt.json'), { evidence, coldModelConnections: connections })
    console.log(path.join(folder, 'receipt.json'))
  } catch (error) {
    await writeJson(path.join(folder, 'failure.json'), {
      error: String(error.stack),
      evidence,
      coldModelConnections: connections,
    })
    throw error
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

async function main() {
  if (process.versions.electron) return runElectron()
  const [mode, workspace, home, runtime, withVersion] = process.argv.slice(2)
  if (mode !== '--seed' && mode !== '--read') return audit()
  assert.ok(process.env.NEO_UNCERTAIN_AUDIT_SANDBOX, 'Fixture subprocesses require the audit sandbox')
  const root = await fs.realpath(process.env.NEO_UNCERTAIN_AUDIT_SANDBOX)
  const dirs = await Promise.all([process.cwd(), workspace, home].map((dir) => fs.realpath(dir)))
  assert.ok(
    dirs.every((dir) => inside(root, dir) && path.relative(root, dir)),
    'Fixture paths must be inside the audit sandbox',
  )
  if (mode === '--seed')
    return writeJson('seed.json', await seed(workspace, home, runtime, withVersion === 'true'))
  return writeJson('native-receipt.json', await nativeState(workspace, home, runtime, nativeReceipt))
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
  if (process.versions.electron) require('electron').app.exit(1)
})
