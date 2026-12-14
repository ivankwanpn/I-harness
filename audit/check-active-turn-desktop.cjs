// Windows acceptance exercise. Run with --help for the required launch inputs.
const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { createHash } = require('node:crypto')
const { createReadStream } = require('node:fs')
const fs = require('node:fs/promises')
const { createServer } = require('node:http')
const { createRequire } = require('node:module')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { fileURLToPath, pathToFileURL } = require('node:url')
const { parseArgs, promisify } = require('node:util')

const session = 'active-turn'
const expectedCalls = ['call_missing', 'call_price', 'call_patch']
const writeJson = (file, data) => fs.writeFile(file, JSON.stringify(data, null, 2) + '\n')
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'))
const sha = (data) => createHash('sha256').update(data).digest('hex')
const section = 'section[aria-label="本回合工具紀錄"]'
const list = section + ' .neo-evidence-rows'
const originalText = section + ' pre[aria-label="工具紀錄原文"]'

async function wait(read, label, timeout = 20_000) {
  const deadline = Date.now() + timeout
  do {
    const value = await read()
    if (value) return value
    await pause(60)
  } while (Date.now() < deadline)
  throw Error('Timed out waiting for ' + label)
}

function recordIdentity({ callId, tool, request, resultRevision, errorCode, isError }) {
  return { callId, tool, request, resultRevision, errorCode: errorCode ?? null, isError }
}

async function inspectWindow(win, folder, fixture, evidenceIpc) {
  const ui = (fn, ...args) =>
    win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const click = (selector, label = null, revision = null) =>
    wait(
      () =>
        ui(
          (selector, label, revision) => {
            const button = [...document.querySelectorAll(selector)].find(
              (element) =>
                element.getClientRects().length &&
                !element.disabled &&
                (!label || element.textContent.trim() === label) &&
                (revision === null ||
                  element
                    .closest('li')
                    ?.querySelector('small')
                    ?.textContent.trim()
                    .startsWith('紀錄 ' + revision + ' ·')),
            )
            if (!button) return false
            button.scrollIntoView({ block: 'nearest' })
            button.click()
            return true
          },
          selector,
          label,
          revision,
        ),
      label ?? selector,
    )
  const screenshot = async (name, selector) => {
    await ui(async (selector) => {
      document.querySelector(selector)?.scrollIntoView({ block: 'nearest' })
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, selector)
    await pause(150)
    const bitmap = await win.webContents.capturePage()
    assert.ok(!bitmap.isEmpty(), 'Empty Electron screenshot')
    await fs.writeFile(path.join(folder, name + '.png'), bitmap.toPNG())
    return name + '.png'
  }

  const boot = await ui(() => window.neo.request('bootstrap', {}))
  assert.equal(boot.initialSession, session)
  assert.equal(boot.build.mode, fixture.mode)
  assert.equal(boot.build.packaged, fixture.mode === 'portable')
  const rendererUrl = await ui(() =>
    [...document.scripts].map(({ src }) => src).find((src) => src.endsWith('/workbench.js')),
  )
  assert.ok(rendererUrl, 'The product renderer did not load the workbench bundle')
  const rendererSha256 = sha(await fs.readFile(fileURLToPath(rendererUrl)))
  await click('button[aria-label="工作台工具"]')
  await click('.neo-tools-menu [role="menuitem"]', '上下文')
  const summary = await wait(
    () =>
      ui((selector) => {
        const node = document.querySelector(selector)
        return node?.getClientRects().length && [...node.querySelectorAll('p')].map((el) => el.textContent)
      }, section),
    '本回合工具紀錄',
  )
  assert.ok(summary.some((line) => line.includes('原始工具紀錄保留在本機')))
  assert.ok(summary.some((line) => line.includes(fixture.counts)))
  await click(section + ' button', '查看原始紀錄')
  const records = await wait(
    () =>
      ui((selector) => {
        const rows = [...document.querySelectorAll(selector + ' li')]
        if (rows.length)
          return rows.map((row) => ({
            tool: row.querySelector('strong').textContent,
            label: row.querySelector('small').textContent.trim(),
            callId: row.querySelector('[aria-label="工具呼叫識別碼"]')?.textContent ?? null,
          }))
      }, list),
    'retained tool list',
  )
  const inspector = records.some(({ callId }) => callId !== null)
  if (fixture.requireInspector)
    assert.ok(inspector, 'The selected renderer lacks the call-ID and integrity inspector')
  const listResponse = evidenceIpc.find(({ params }) => params.query.kind === 'list')
  assert.equal(listResponse?.reply?.ok, true, 'Tool list must come from successful native IPC')
  assert.equal(listResponse.reply.value.kind, 'list')
  const ipcRecords = listResponse.reply.value.records.map(recordIdentity)
  assert.deepEqual(ipcRecords, fixture.records, 'IPC tool identities differ from the native journal')
  assert.deepEqual(
    records,
    ipcRecords.map(({ tool, resultRevision, errorCode, callId }) => ({
      tool,
      label: '紀錄 ' + resultRevision + ' · ' + (errorCode ?? '已完成'),
      callId: inspector ? callId : null,
    })),
  )
  const screenshots = [await screenshot('01-tool-list', list)]
  const selected = []
  for (const [index, row] of fixture.selected.entries()) {
    for (const field of ['arguments', 'result']) {
      const isResult = field === 'result'
      const beforeRead = evidenceIpc.length
      await click(list + ' li button', isResult ? '原始結果' : '參數', row.resultRevision)
      const detail = await wait(
        () =>
          ui((selector) => {
            const text = document.querySelector(selector)
            if (text?.getClientRects().length)
              return {
                label: text.parentElement.querySelector('small').textContent,
                text: text.textContent,
                integrity:
                  text.parentElement.querySelector('.neo-evidence-integrity summary')?.textContent ?? null,
              }
          }, originalText),
        row.callId + '/' + field,
      )
      const readResponse = evidenceIpc.slice(beforeRead).find(({ params }) => params.query.kind === 'read')
      assert.equal(readResponse?.reply?.ok, true, 'Tool detail must come from successful native IPC')
      const {
        params: { query },
        reply: { value: page },
      } = readResponse
      assert.deepEqual(query, {
        kind: 'read',
        request: row.request,
        callId: row.callId,
        field,
        offset: 0,
        limit: 2048,
      })
      assert.equal(page.kind, 'read')
      assert.deepEqual(recordIdentity(page), recordIdentity(row))
      assert.equal(page.field, field)
      assert.equal(page.nextOffset, null)
      assert.equal(
        page.text,
        row[field],
        row.callId + '/' + field + ' IPC text differs from the native journal',
      )
      const revision = isResult || !inspector ? row.resultRevision : row.request
      assert.equal(
        detail.label,
        row.tool + ' · ' + (isResult ? '原始結果' : '呼叫參數') + ' · 紀錄 ' + revision,
      )
      assert.equal(
        detail.text,
        page.text,
        row.callId + '/' + field + ' renderer text differs from native IPC',
      )
      const fieldBytes = Buffer.byteLength(detail.text, 'utf8')
      const fieldSha256 = sha(Buffer.from(detail.text, 'utf8'))
      if (inspector) {
        assert.equal(page.fieldBytes, fieldBytes)
        assert.equal(page.fieldSha256, fieldSha256)
        assert.equal(detail.integrity, '原文已讀取 · ' + fieldBytes.toLocaleString('zh-Hant') + ' bytes')
        await click(section + ' .neo-evidence-integrity summary')
        const integrity = await ui((selector) => {
          const node = document.querySelector(selector + ' details[open]')
          return node && [...node.querySelectorAll('code')].map((code) => code.textContent)
        }, section)
        assert.deepEqual(integrity, [fieldSha256, isResult ? page.resultAnchor : page.requestAnchor])
      }
      selected.push({
        callId: row.callId,
        tool: row.tool,
        field,
        request: row.request,
        resultRevision: row.resultRevision,
        revision,
        fieldBytes,
        fieldSha256,
        text: detail.text,
      })
      if (isResult || row.callId === 'call_patch')
        screenshots.push(await screenshot('0' + (index + 2) + '-' + row.callId + '-' + field, originalText))
      await click(section + ' button', '返回工具清單')
    }
  }
  return {
    build: boot.build,
    rendererSha256,
    data: { inspector, summary, records, ipcRecords, selected },
    screenshots,
  }
}

function comparableEvidence({ summary, records, ipcRecords, selected }) {
  return {
    summary,
    records: records.map(({ tool, label }) => ({ tool, label })),
    ipcRecords,
    selected: selected.map(({ revision: _captionRevision, ...data }) => data),
  }
}

async function runRenderer() {
  const { app, ipcMain } = require('electron')
  const { NEO_ACTIVE_TURN_AUDIT_DIR: folder, NEO_ACTIVE_TURN_AUDIT_MAIN: main } = process.env
  // Chromium needs this switch before startup. The product parser receives only its own options.
  process.argv = process.argv.filter((arg) => arg !== '--user-data-dir=' + process.env.IH_NEO_DESKTOP_HOME)
  const fixture = await readJson(path.join(folder, 'fixture.json'))
  const evidenceIpc = []
  const handle = ipcMain.handle
  ipcMain.handle = function (channel, listener) {
    if (channel !== 'neo:request') return handle.call(this, channel, listener)
    ipcMain.handle = handle
    return handle.call(this, channel, async (event, kind, params) => {
      const reply = await listener(event, kind, params)
      if (kind === 'context/turn-evidence') evidenceIpc.push({ params, reply })
      return reply
    })
  }
  app.once('browser-window-created', (_, win) => {
    // Use the new process's window without taking focus from the user's desktop.
    win.show = () => win.showInactive()
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load', () => {
      void (async () => {
        try {
          const mode = app.isPackaged && !process.defaultApp ? 'portable' : 'dev'
          assert.equal(mode, fixture.mode)
          const report = await inspectWindow(win, folder, fixture, evidenceIpc)
          await writeJson(path.join(folder, 'renderer.json'), {
            mode,
            electron: process.versions.electron,
            ...report,
          })
        } catch (error) {
          await fs.writeFile(path.join(folder, 'renderer-error.txt'), String(error.stack))
          process.exitCode = 1
        } finally {
          app.quit()
        }
      })()
    })
  })
  require(main)
}

async function fingerprint(directory, accept = () => true) {
  const result = []
  async function scan(relative = '') {
    for (const entry of await fs.readdir(path.join(directory, relative), { withFileTypes: true })) {
      const name = path.join(relative, entry.name)
      assert.ok(!entry.isSymbolicLink(), 'Unexpected link in audit input: ' + name)
      if (entry.isDirectory()) await scan(name)
      else if (entry.isFile() && accept(name)) {
        const hash = createHash('sha256')
        for await (const data of createReadStream(path.join(directory, name))) hash.update(data)
        result.push([name, hash.digest('hex')])
      }
    }
  }
  await scan()
  return result.sort(([a], [b]) => a.localeCompare(b))
}

function inside(parent, location) {
  const relative = path.relative(parent, location)
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
  )
}

// Resolve the existing ancestor before creating anything, including when --out is below a junction.
async function resolveScratch(location) {
  const parent = path.dirname(location)
  try {
    return await fs.realpath(location)
  } catch (error) {
    if (error.code !== 'ENOENT' || parent === location) throw error
    const entry = await fs.lstat(location).catch((failure) => {
      if (failure.code !== 'ENOENT') throw failure
    })
    assert.ok(!entry, 'Scratch path has a broken link: ' + location)
    return path.join(await resolveScratch(parent), path.basename(location))
  }
}

function goldEvidence(facts, presentations) {
  const cut = presentations.at(-1)?.reading.activeContext
  assert.ok(
    cut && cut.coveredCalls === 8 && cut.coveredErrors === 1,
    'Expected the successful limited Chat cut',
  )
  assert.equal(facts.at(-1)?.fact.type, 'turn/end')
  const requests = new Map(
    facts
      .filter(({ fact }) => fact.type === 'tool/request')
      .map(({ revision, fact }) => [revision, fact.calls]),
  )
  const records = facts
    .filter(({ revision, fact }) => revision <= cut.throughRevision && fact.type === 'tool/result')
    .map(({ revision, fact }) => {
      const call = requests.get(fact.request)?.find(({ id }) => id === fact.callId)
      assert.ok(call, 'Retained result has no matching committed request')
      return {
        callId: fact.callId,
        tool: call.name,
        request: fact.request,
        resultRevision: revision,
        errorCode: fact.errorCode,
        isError: fact.errorCode !== undefined,
        arguments: call.argumentsJson,
        result: fact.content,
      }
    })
  assert.equal(records.length, cut.coveredCalls)
  const selected = expectedCalls.map((id) => {
    const row = records.find(({ callId }) => callId === id)
    assert.ok(
      row && row.arguments.length <= 2048 && row.result.length <= 2048,
      'Missing or paged record ' + id,
    )
    return row
  })
  const [missing, read, write] = selected
  assert.equal(missing.errorCode, 'FILE_NOT_FOUND')
  assert.equal(missing.result, 'File not found in this proposal.')
  assert.equal(JSON.parse(read.result).content, 'export const price = 7\n')
  assert.match(JSON.parse(write.arguments).input, /\+export const price = 9/)
  assert.match(JSON.parse(write.result).revision, /^[\da-f]{40}$/)
  return {
    counts: '8 批工具呼叫 · 8 筆結果 · 1 筆失敗',
    records: records.map(recordIdentity),
    selected,
  }
}

async function coldRun({
  mode,
  root,
  workspace,
  sourceState,
  devApp,
  runtime,
  portable,
  endpoint,
  evidence,
  requireInspector,
}) {
  const folder = path.join(root, mode)
  await fs.mkdir(folder)
  const state = path.join(folder, 'state')
  await fs.cp(sourceState, state, {
    recursive: true,
    filter: async (source) => {
      assert.ok(!(await fs.lstat(source)).isSymbolicLink(), 'Linked gold state entry')
      return path.basename(source) !== '.i-harness-locks'
    },
  })
  const isolated = (name) => path.join(folder, name)
  const user = isolated('user')
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|SystemRoot|WINDIR|SystemDrive|ComSpec|PATHEXT|ProgramFiles|ProgramData)$/i.test(name),
    ),
  )
  Object.assign(env, {
    HOME: user,
    USERPROFILE: user,
    APPDATA: isolated('roaming'),
    LOCALAPPDATA: isolated('local'),
    XDG_CONFIG_HOME: isolated('xdg-config'),
    XDG_CACHE_HOME: isolated('cache'),
    XDG_DATA_HOME: isolated('data'),
    TEMP: isolated('temp'),
    TMP: isolated('temp'),
    TMPDIR: isolated('temp'),
    IH_CONFIG_DIR: isolated('providers'),
    IH_NEO_HOME: state,
    IH_NEO_DESKTOP_HOME: isolated('desktop'),
    IH_NEO_RUNTIME: runtime,
    IH_NEO_NODE: process.execPath,
    IH_NEO_MODEL: 'qa-local',
    IH_NEO_PROTOCOL: 'chat',
    IH_NEO_BASE_URL: endpoint,
    IH_NEO_API_KEY: 'synthetic-loopback',
    IH_NEO_PROMPT_CACHE: 'off',
    ELECTRON_ENABLE_LOGGING: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: isolated('empty-gitconfig'),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    NO_PROXY: '127.0.0.1',
    NEO_ACTIVE_TURN_AUDIT_DIR: folder,
  })
  await Promise.all(
    ['user', 'roaming', 'local', 'xdg-config', 'cache', 'data', 'temp', 'providers', 'desktop'].map((name) =>
      fs.mkdir(isolated(name)),
    ),
  )
  await fs.writeFile(env.GIT_CONFIG_GLOBAL, '')
  await writeJson(isolated('fixture.json'), { mode, requireInspector, ...evidence })

  let executable, args, main
  if (mode === 'dev') {
    executable = createRequire(path.join(devApp, 'package.json'))('electron')
    main = path.join(devApp, 'src/main.cjs')
    await fs.access(path.join(devApp, 'build/index.html'))
    args = [__filename]
  } else {
    const copy = isolated('portable')
    await fs.cp(portable, copy, {
      recursive: true,
      filter: async (source) => {
        assert.ok(!(await fs.lstat(source)).isSymbolicLink(), 'Linked Portable entry')
        return true
      },
    })
    const app = path.join(copy, 'resources/app')
    const manifest = path.join(app, 'package.json')
    const pkg = await readJson(manifest)
    main = await fs.realpath(path.resolve(app, pkg.main))
    assert.ok(inside(app, main), 'Packaged main must resolve within the private Portable copy')
    // Only the scratch launcher manifest points at the driver. The copied product main is unchanged.
    const driver = 'active-turn-desktop-audit.cjs'
    await fs.copyFile(__filename, path.join(app, driver))
    await writeJson(manifest, { ...pkg, main: driver })
    env.IH_NEO_RUNTIME = path.join(copy, 'resources/gateway')
    executable = path.join(copy, 'I-Harness.exe')
    args = []
  }
  env.NEO_ACTIVE_TURN_AUDIT_MAIN = main
  args.unshift('--user-data-dir=' + env.IH_NEO_DESKTOP_HOME)
  args.push('--workspace', workspace, '--session', session)
  const journal = (name) => /^session\.v\d+\.jsonl$/.test(path.basename(name))
  const before = await fingerprint(state, journal)
  const exit = await promisify(execFile)(executable, args, {
    cwd: folder,
    env,
    windowsHide: true,
    timeout: 95_000,
    maxBuffer: 2 ** 20,
  }).catch((error) => error)
  await fs.writeFile(isolated('electron.stdout.log'), exit.stdout ?? '')
  await fs.writeFile(isolated('electron.stderr.log'), exit.stderr ?? '')
  const rendererError = await fs.readFile(isolated('renderer-error.txt'), 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  assert.ok(!rendererError, rendererError)
  if (exit instanceof Error) throw exit
  assert.deepEqual(await fingerprint(state, journal), before, 'Cold browsing changed the copied journals')
  return { ...(await readJson(isolated('renderer.json'))), executable }
}

async function runAudit() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean' },
      runtime: { type: 'string' },
      portable: { type: 'string' },
      out: { type: 'string' },
      gold: { type: 'string' },
      'dev-app': { type: 'string' },
      preflight: { type: 'boolean' },
      'require-inspector': { type: 'boolean' },
    },
  })
  const usage =
    'node audit/check-active-turn-desktop.cjs --runtime DEV_GATEWAY --portable UNPACKED_NEO ' +
    '--gold GOLD_CHAT_LIMITED --out SCRATCH [--dev-app PREBUILT_DESKTOP] [--require-inspector]\n' +
    'node audit/check-active-turn-desktop.cjs --preflight --gold GOLD_CHAT_LIMITED --out SCRATCH'
  if (values.help) return console.log(usage)
  assert.equal(process.platform, 'win32')
  assert.ok(values.gold && values.out && (values.preflight || (values.runtime && values.portable)), usage)
  const gold = await fs.realpath(values.gold)
  const workspace = path.join(gold, 'work')
  const sourceState = path.join(gold, 'state')
  for (const directory of [workspace, sourceState]) {
    assert.equal(
      path.relative(directory, await fs.realpath(directory)),
      '',
      'Redirected Gold input: ' + directory,
    )
  }
  const runtime = values.runtime && (await fs.realpath(values.runtime))
  const portable = values.portable && (await fs.realpath(values.portable))
  const devApp = await fs.realpath(values['dev-app'] ?? path.join(__dirname, '../apps/desktop'))
  const out = await resolveScratch(path.resolve(values.out))
  assert.ok(
    ![gold, runtime, portable, devApp].some((dir) => dir && inside(dir, out)),
    'Select scratch outside the inputs',
  )

  const { nativeLog, nativeMeters } = await import(
    pathToFileURL(path.join(__dirname, 'active-turn-fixture.mjs'))
  )
  const native = await nativeLog(sourceState)
  const meters = await nativeMeters(sourceState, native.birth)
  const evidence = goldEvidence(native.facts, meters.presentations)
  if (values.preflight)
    return console.log(
      JSON.stringify(
        {
          workspace,
          out,
          session,
          rows: evidence.records.length,
          journalSha256: sha(native.bytes),
          selected: evidence.selected.map(({ callId, tool, request, resultRevision, errorCode, result }) => ({
            callId,
            tool,
            request,
            resultRevision,
            errorCode,
            bytes: Buffer.byteLength(result),
          })),
        },
        null,
        2,
      ),
    )
  await Promise.all([
    fs.access(path.join(runtime, 'node_modules')),
    fs.access(path.join(portable, 'I-Harness.exe')),
    fs.access(path.join(portable, 'resources/gateway/node_modules')),
  ])
  const originals = [gold, portable]
  const before = await Promise.all(originals.map((directory) => fingerprint(directory)))
  await fs.mkdir(out, { recursive: true })
  assert.equal(
    path.relative(out, await fs.realpath(out)),
    '',
    'Scratch path must not resolve through a redirect',
  )
  const root = await fs.mkdtemp(path.join(out, 'neo-active-turn-desktop-'))
  console.log('Audit scratch: ' + root)
  // Deliberately refuse every request, with no model stub and no prompt submitted in the renderer.
  let connections = 0
  const peer = createServer((_req, res) => res.writeHead(503).end())
  peer.on('connection', () => {
    connections++
  })
  await new Promise((resolve, reject) => peer.once('error', reject).listen(0, '127.0.0.1', resolve))
  const endpoint = 'http://127.0.0.1:' + peer.address().port
  let dev, packaged, launchError
  try {
    const inputs = {
      root,
      workspace,
      sourceState,
      devApp,
      runtime,
      portable,
      endpoint,
      evidence,
      requireInspector: Boolean(values['require-inspector']),
    }
    dev = await coldRun({ ...inputs, mode: 'dev' })
    assert.equal(connections, 0, 'Cold Dev touched the model endpoint')
    packaged = await coldRun({ ...inputs, mode: 'portable' })
    assert.equal(connections, 0, 'Cold Portable touched the model endpoint')
    assert.deepEqual(
      comparableEvidence(packaged.data), comparableEvidence(dev.data),
      'Dev and Portable displayed different retained records or field text',
    )
  } catch (error) {
    launchError = error
  } finally {
    await new Promise((resolve) => peer.close(resolve))
  }
  try {
    const after = await Promise.all(originals.map((directory) => fingerprint(directory)))
    assert.deepEqual(after[0], before[0], 'Original Gold or its Git state changed')
    assert.deepEqual(after[1], before[1], 'Original Portable payload changed')
    if (launchError) throw launchError
    const summary = ({ mode, electron, build, rendererSha256, executable, data, screenshots }) => ({
      mode,
      electron,
      build,
      rendererSha256,
      executable,
      inspector: data.inspector,
      fieldCaptions: data.selected.map(({ callId, field, revision }) => ({ callId, field, revision })),
      screenshots: screenshots.map((file) => mode + '/' + file),
    })
    await writeJson(path.join(root, 'receipt.json'), {
      session,
      workspace,
      birth: native.birth,
      journalSha256: sha(native.bytes),
      coldModelConnections: connections,
      sameData: true,
      goldUnchanged: true,
      portableUnchanged: true,
      inspector: dev.data.inspector && packaged.data.inspector,
      list: dev.data.ipcRecords,
      rows: dev.data.records.length,
      selected: dev.data.selected.map(({ text, revision: _captionRevision, ...row }) => ({
        ...row,
        errorCode: evidence.selected.find(({ callId }) => callId === row.callId)?.errorCode,
      })),
      dev: summary(dev),
      portable: summary(packaged),
    })
    console.log(path.join(root, 'receipt.json'))
  } catch (error) {
    await writeJson(path.join(root, 'failure.json'), {
      message: String(error.stack),
      coldModelConnections: connections,
    })
    throw error
  }
}

const electron = Boolean(process.versions.electron)
;(electron ? runRenderer() : runAudit()).catch((error) => {
  console.error(error)
  process.exitCode = 1
  if (electron) require('electron').app.exit(1)
})
