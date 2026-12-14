const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { createHash } = require('node:crypto')
const { appendFileSync, createReadStream } = require('node:fs')
const fs = require('node:fs/promises')
const { createServer } = require('node:http')
const { createRequire } = require('node:module')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { fileURLToPath } = require('node:url')
const { parseArgs, promisify } = require('node:util')

const label = '尋找定義等候期限（毫秒）'
const sessionId = 'language-deadline-qa'
const lspName = 'Language deadline QA'
const mcpName = 'MCP deadline control'
const settings = '.neo-service-settings'
const editor = settings + ' form'
const read = 'services/definition-wait'
const save = 'services/definition-wait/set'
const profileRead = 'settings/service-profiles'
const profileSave = 'settings/save-service-profile'
const writeJson = (file, data) => fs.writeFile(file, JSON.stringify(data, null, 2) + '\n')
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'))
const maybe = (p) =>
  p.catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
const hash = (value) => createHash('sha256').update(value).digest('hex')

function runPeer(log) {
  let pending = Buffer.alloc(0)
  let root
  const emit = (entry) => appendFileSync(log, JSON.stringify(entry) + '\n')
  const reply = (id, result) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id, result })
    process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body)
  }
  process.stdin.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk])
    while (true) {
      const split = pending.indexOf('\r\n\r\n')
      if (split < 0) break
      const length = Number(/Content-Length:\s*(\d+)/i.exec(pending.subarray(0, split).toString())?.[1])
      if (!Number.isSafeInteger(length) || length < 0 || length > 1024 * 1024) process.exit(2)
      const start = split + 4
      if (pending.length < start + length) break
      const item = JSON.parse(pending.subarray(start, start + length).toString())
      pending = pending.subarray(start + length)
      const { id, method, params } = item
      if (method === 'initialize') {
        root = params.rootUri ?? params.workspaceFolders[0].uri
        emit({ method })
        reply(id, {
          capabilities: {
            definitionProvider: true,
            textDocumentSync: { openClose: true, change: 1 },
            positionEncoding: 'utf-16',
          },
        })
      } else if (method === 'textDocument/definition') {
        const { position } = params
        emit({ method, character: position.character })
        const complete = () =>
          reply(id, {
            uri: new URL('language-deadline-target.ts', root.replace(/\/?$/, '/')).href,
            range: { start: { line: 1, character: 3 }, end: { line: 1, character: 9 } },
          })
        if (position.character === 1) setTimeout(complete, 1200)
        else complete()
      } else if (method === 'shutdown') {
        emit({ method })
        reply(id, null)
      } else if (method === 'exit') process.exit(0)
    }
  })
}

async function wait(read, description, duration = 15000) {
  const end = Date.now() + duration
  do {
    const value = await read()
    if (value) return value
    await pause(60)
  } while (Date.now() < end)
  throw Error('Timed out waiting for ' + description)
}

async function exercise(win, fixture, calls, folder) {
  const ui = (fn, ...args) =>
    win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')')
  const click = (selector, text = null) =>
    wait(
      () =>
        ui(
          (selector, text) => {
            const node = [...document.querySelectorAll(selector)].find(
              (item) =>
                item.getClientRects().length &&
                !item.disabled &&
                (text === null ||
                  item.textContent.trim() === text ||
                  item.getAttribute('aria-label') === text),
            )
            if (!node) return false
            node.scrollIntoView({ block: 'nearest' })
            node.click()
            return true
          },
          selector,
          text,
        ),
      text ?? selector,
    )
  const input = (scope, name, operation, value = null) =>
    ui(
      (scope, name, operation, value) => {
        const area = document.querySelector(scope)
        const node = [...(area?.querySelectorAll('input,textarea') ?? [])].find(
          (field) =>
            field.getAttribute('aria-label') === name ||
            [...(field.labels ?? [])].some(
              (node) =>
                node.textContent.replace(/\s+/g, ' ').trim() === name ||
                node.firstChild?.textContent.trim() === name,
            ),
        )
        if (!node) return null
        if (operation === 'present') return true
        if (operation === 'reveal') {
          const details = node.closest('details')
          if (details && !details.open) details.querySelector('summary').click()
          node.scrollIntoView({ block: 'nearest' })
        }
        if (operation === 'set') {
          const prototype =
            node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
          Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, value)
          node.dispatchEvent(new Event('input', { bubbles: true }))
        }
        return {
          value: node.value,
          type: node.type,
          required: node.required,
          visible: !!node.getClientRects().length,
        }
      },
      scope,
      name,
      operation,
      value,
    )
  const set = async (scope, name, value) => {
    const result = await wait(() => input(scope, name, 'present'), name)
    assert.ok(result)
    assert.equal((await input(scope, name, 'set', value)).value, value)
  }
  const control = (kind, since = 0) => wait(() => calls.slice(since).find((item) => item.kind === kind), kind)
  const ok = ({ reply, kind }) => {
    assert.equal(reply?.ok, true, kind + ' ' + JSON.stringify(reply?.error))
    return reply.value
  }
  const rpc = (kind, params = {}) => ui((kind, params) => window.neo.request(kind, params), kind, params)
  const tabs = '.neo-extension-tabs [role="tab"]'
  const gear = 'button[aria-label="設定"], button[title="設定"]'
  const openSettings = async (tab) => {
    await click(gear)
    await click('.neo-settings nav button', '擴充管理')
    await click(tabs, tab)
  }
  const deadline = async () => {
    await wait(() => input(settings, label, 'present'), label)
    const field = await input(settings, label, 'reveal')
    assert.ok(field.visible)
    assert.equal(field.type, 'number')
    assert.equal(field.required, false)
    return field
  }
  const boot = await rpc('bootstrap')
  assert.equal(boot.initialSession, sessionId)
  assert.equal(boot.build.packaged, fixture.mode !== 'dev')
  const renderer = await ui(() =>
    [...document.scripts].map(({ src }) => src).find((name) => name.endsWith('/workbench.js')),
  )
  assert.ok(renderer)
  const report = {
    build: boot.build,
    rendererSha256: hash(await fs.readFile(fileURLToPath(renderer))),
    phase: fixture.phase,
  }
  await openSettings('語言服務')
  await click(settings + ' button', fixture.phase === 'set' ? '新增語言服務' : '編輯 ' + lspName)
  const executableEditor = editor + ':has(input[required])'
  if (fixture.expect === 'gap' || fixture.mode === 'rollback')
    assert.equal(await input(settings, label, 'present'), null)

  const profiles = async () => (await rpc(profileRead)).profiles
  const checkProfile = async (name, kind, id) => {
    const profile = (await profiles()).find((row) => row.label === name && row.kind === kind)
    assert.ok(profile)
    if (id !== undefined) assert.equal(profile.id, id)
    assert.ok(!Object.hasOwn(profile, 'definitionTimeoutMs') && !Object.hasOwn(profile, 'timeoutMs'))
    return profile
  }
  if (fixture.mode === 'rollback') {
    await checkProfile(lspName, 'lsp')
    await click(settings + ' button', '取消')
    await click(tabs, 'MCP 伺服器')
    await click(settings + ' button', '編輯 ' + mcpName)
    await checkProfile(mcpName, 'mcp')
    assert.equal(await input(settings, label, 'present'), null)
    return { ...report, previousBuildListedLspAndMcp: true }
  }

  const assertSeparate = () =>
    ui(
      (scope, label) => {
        const form = [...document.querySelectorAll(scope)].find((element) =>
          [...element.querySelectorAll('button')].some((button) => button.textContent.trim() === '儲存服務'),
        )
        return (
          !!form &&
          ![...form.querySelectorAll('input')].some(
            (field) =>
              field.getAttribute('aria-label') === label ||
              [...(field.labels ?? [])].some((node) => node.textContent.trim() === label),
          )
        )
      },
      executableEditor,
      label,
    ).then((separate) => assert.equal(separate, true))

  const setPreference = async (value, expected) => {
    const before = await rpc(read)
    await deadline()
    await set(settings, label, value)
    const since = calls.length
    await click(settings + ' button', '儲存等候期限')
    const item = await control(save, since)
    assert.deepEqual(item.params, { revision: before.revision, timeoutMs: expected })
    const committed = ok(item)
    assert.deepEqual(committed, { revision: before.revision + 1, timeoutMs: expected })
    assert.deepEqual(await rpc(read), committed)
    return committed
  }

  if (fixture.phase === 'set') {
    await assertSeparate()
    await set(executableEditor, '名稱', lspName)
    await set(executableEditor, '本機程式的絕對路徑', process.env.IH_NEO_NODE)
    await set(
      executableEditor,
      '啟動參數，每行一項',
      [fixture.peer, '--language-deadline-peer', fixture.peerLog].join('\n'),
    )
    const mark = calls.length
    await click(settings + ' button', '儲存服務')
    const created = await control(profileSave, mark)
    assert.equal(ok(created).profiles.find((row) => row.label === lspName).kind, 'lsp')
    assert.equal(Object.hasOwn(created.params.profile, 'definitionTimeoutMs'), false)
    const profile = await checkProfile(lspName, 'lsp')
    if (fixture.expect !== 'gap') {
      const blank = await deadline()
      assert.equal(blank.value, '')
      const current = await rpc(read)
      assert.ok(Number.isSafeInteger(current.revision) && current.revision >= 0)
      assert.equal(current.timeoutMs, null)
      report.initialBlank = true
      report.set = await setPreference('350', 350)
      assert.deepEqual(await checkProfile(lspName, 'lsp', profile.id), profile)
      await click(settings + ' button', '編輯 ' + lspName)
      await assertSeparate()
      const edited = calls.length
      await click(settings + ' button', '儲存服務')
      assert.deepEqual(
        ok(await control(profileSave, edited)).profiles.find((row) => row.id === profile.id),
        profile,
      )
      assert.deepEqual(await rpc(read), report.set)
      await deadline()
      assert.equal((await input(settings, label, 'reveal')).value, '350')
      if (fixture.capture) {
        await ui(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        await pause(120)
        const bitmap = await win.webContents.capturePage()
        assert.ok(!bitmap.isEmpty())
        await fs.writeFile(path.join(fixture.output, 'language-deadline-settings.png'), bitmap.toPNG())
        report.screenshot = 'language-deadline-settings.png'
      }
    }
    await click(tabs, 'MCP 伺服器')
    await click(settings + ' button', '新增 MCP 伺服器')
    assert.equal(await input(settings, label, 'present'), null)
    await set(executableEditor, '名稱', mcpName)
    await set(executableEditor, '本機程式的絕對路徑', process.env.IH_NEO_NODE)
    const mcpMark = calls.length
    await click(settings + ' button', '儲存服務')
    ok(await control(profileSave, mcpMark))
    await checkProfile(mcpName, 'mcp')
    await click(settings + ' button', '編輯 ' + mcpName)
    assert.equal(await input(settings, label, 'present'), null)
    report.mcpEditorOmitsDeadline = true
    return report
  }

  await assertSeparate()
  await checkProfile(lspName, 'lsp')
  await click(settings + ' button', '取消')
  if (fixture.expect !== 'gap') {
    assert.equal((await deadline()).value, '350')
    report.cold = await rpc(read)
    assert.equal(report.cold.timeoutMs, 350)
  }

  const returnToConversation = () => click('button[aria-label="返回會話"]')
  await returnToConversation()
  await click('button[aria-label="語言服務狀態"]')
  const startMark = calls.length
  await click('.neo-lsp-popover button', '啟動')
  const start = ok(await control('services/start', startMark))
  await click('.neo-lsp-popover button', '查看診斷與定義')
  const lookup = async (column) => {
    const scope = '.neo-services'
    await set(scope, '工作區檔案', 'language-deadline-main.ts')
    await set(scope, '欄（UTF-16）', String(column))
    const mark = calls.length
    await click(scope + ' form button', '查詢定義')
    const item = await control('services/definition', mark)
    assert.equal(item.params.instanceId, start.id)
    assert.equal(item.params.column, column)
    return item
  }
  const verifyLocation = async (item) => {
    const {
      locations: [location],
    } = ok(item)
    assert.equal(location.path, 'language-deadline-target.ts')
    assert.equal(location.line, 2)
    assert.equal(location.column, 4)
    await wait(
      () =>
        ui(() =>
          document.querySelector('.neo-services')?.innerText.includes('language-deadline-target.ts:2:4'),
        ),
      'visible definition result',
    )
    return { path: location.path, line: location.line, column: location.column }
  }
  report.positiveLookup = await verifyLocation(await lookup(1))
  if (fixture.expect !== 'gap') {
    const timeout = await lookup(2)
    assert.equal(timeout.reply.ok, false)
    assert.equal(timeout.reply.error.code, 'TOOL_TIMEOUT')
    await wait(
      () => ui(() => Boolean(document.querySelector('.neo-services [role="alert"]')?.innerText)),
      'visible definition timeout',
    )
    report.timeout = { code: timeout.reply.error.code, elapsedMs: timeout.elapsedMs }
    const profile = await checkProfile(lspName, 'lsp')
    await openSettings('語言服務')
    report.cleared = await setPreference('', null)
    assert.deepEqual(await checkProfile(lspName, 'lsp', profile.id), profile)
    assert.equal((await deadline()).value, '')
    await returnToConversation()
    if (!(await ui(() => Boolean(document.querySelector('.neo-services'))))) {
      await click('button[aria-label="語言服務狀態"]')
      await click('.neo-lsp-popover button', '查看診斷與定義')
    }
    report.slowLookupAfterClear = await verifyLocation(await lookup(2))
    assert.equal(calls.filter((item) => item.kind === 'services/start').length, 1)
    report.sameRunningService = true
  }
  const stopMark = calls.length
  await click('.neo-services button', '停止服務')
  ok(await control('services/stop', stopMark))
  return report
}

async function runRenderer() {
  const { app, ipcMain, session } = require('electron')
  const { NEO_LANGUAGE_DEADLINE_FOLDER: folder, NEO_LANGUAGE_DEADLINE_MAIN: main } = process.env
  process.argv = process.argv.filter((arg) => arg !== '--user-data-dir=' + process.env.IH_NEO_DESKTOP_HOME)
  const fixture = await readJson(path.join(folder, 'fixture.json'))
  const calls = []
  const originalHandle = ipcMain.handle
  ipcMain.handle = function (channel, listener) {
    if (channel !== 'neo:request') return originalHandle.call(this, channel, listener)
    ipcMain.handle = originalHandle
    return originalHandle.call(this, channel, async (event, kind, params) => {
      const started = performance.now()
      const reply = await listener(event, kind, params)
      if (kind.startsWith('services/') || kind === profileRead || kind === profileSave)
        calls.push({ kind, params, reply, elapsedMs: Math.round(performance.now() - started) })
      return reply
    })
  }
  let external = 0
  app.whenReady().then(() =>
    session.defaultSession.webRequest.onBeforeRequest((request, done) => {
      const cancel = /^(https?|wss?|ftp):/i.test(request.url)
      if (cancel) external++
      done({ cancel })
    }),
  )
  app.once('browser-window-created', (_, win) => {
    win.show = () => win.showInactive()
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once(
      'did-finish-load',
      () =>
        void (async () => {
          try {
            const report = await exercise(win, fixture, calls, folder)
            assert.equal(external, 0, 'Unexpected external renderer request')
            await writeJson(path.join(folder, 'renderer.json'), report)
          } catch (error) {
            await fs.writeFile(path.join(folder, 'renderer-error.txt'), String(error.stack))
            process.exitCode = 1
          } finally {
            app.quit()
          }
        })(),
    )
  })
  require(main)
}

function inside(parent, child) {
  const relative = path.relative(parent, child)
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
  )
}

async function scratchPath(location) {
  try {
    return await fs.realpath(location)
  } catch (error) {
    const parent = path.dirname(location)
    if (error.code !== 'ENOENT' || parent === location) throw error
    assert.ok(!(await maybe(fs.lstat(location))), 'Scratch path has a broken link')
    return path.join(await scratchPath(parent), path.basename(location))
  }
}

async function treeProof(directory) {
  const rows = {}
  async function walk(relative) {
    for (const item of await fs.readdir(path.join(directory, relative), { withFileTypes: true })) {
      const name = path.join(relative, item.name)
      assert.ok(!item.isSymbolicLink(), 'Linked audit input: ' + name)
      if (item.isDirectory()) await walk(name)
      else if (item.isFile()) {
        const hasher = createHash('sha256')
        for await (const bytes of createReadStream(path.join(directory, name))) hasher.update(bytes)
        rows[name] = hasher.digest('hex')
      }
    }
  }
  await walk('')
  return rows
}

async function launch({ folder, state, workspace, dev, runtime, portable, endpoint, fixture }) {
  await fs.mkdir(folder)
  await writeJson(path.join(folder, 'fixture.json'), fixture)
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
    XDG_CONFIG_HOME: 'config',
    XDG_DATA_HOME: 'data',
    XDG_CACHE_HOME: 'cache',
    IH_CONFIG_DIR: 'providers',
    IH_NEO_DESKTOP_HOME: 'desktop',
  }
  for (const [name, relative] of Object.entries(dirs)) {
    env[name] = path.join(folder, relative)
    await fs.mkdir(env[name])
  }
  Object.assign(env, {
    USERPROFILE: env.HOME,
    TMP: env.TEMP,
    TMPDIR: env.TEMP,
    IH_NEO_HOME: state,
    IH_NEO_RUNTIME: runtime,
    IH_NEO_NODE: process.execPath,
    IH_NEO_BASE_URL: endpoint,
    IH_NEO_PROTOCOL: 'chat',
    NO_PROXY: '127.0.0.1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(folder, 'absent-git-config'),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    ELECTRON_ENABLE_LOGGING: '1',
    NEO_LANGUAGE_DEADLINE_FOLDER: folder,
    NEO_LANGUAGE_DEADLINE_MAIN: dev.main,
  })
  const args = ['--user-data-dir=' + env.IH_NEO_DESKTOP_HOME]
  const executable = portable?.executable ?? dev.executable
  if (portable) {
    env.NEO_LANGUAGE_DEADLINE_MAIN = portable.main
    env.IH_NEO_RUNTIME = portable.runtime
  } else args.push(__filename)
  args.push('--workspace', workspace, '--session', sessionId)
  const result = await promisify(execFile)(executable, args, {
    cwd: folder,
    env,
    windowsHide: true,
    timeout: 120000,
    maxBuffer: 2 ** 20,
  }).catch((error) => error)
  await fs.writeFile(path.join(folder, 'electron.stdout.log'), result.stdout ?? '')
  await fs.writeFile(path.join(folder, 'electron.stderr.log'), result.stderr ?? '')
  const failure = await maybe(fs.readFile(path.join(folder, 'renderer-error.txt'), 'utf8'))
  assert.ok(!failure, failure)
  if (result instanceof Error) throw result
  const report = await maybe(readJson(path.join(folder, 'renderer.json')))
  assert.ok(
    report,
    'Electron exited before producing QA evidence. See ' + path.join(folder, 'electron.stderr.log'),
  )
  return report
}

async function preparePortable(source, copy) {
  await fs.cp(source, copy, { recursive: true })
  const app = path.join(copy, 'resources/app')
  const manifest = path.join(app, 'package.json')
  const pkg = await readJson(manifest)
  const main = await fs.realpath(path.resolve(app, pkg.main))
  assert.ok(inside(app, main))
  const driver = 'language-deadline-desktop-audit.cjs'
  await fs.copyFile(__filename, path.join(app, driver))
  await writeJson(manifest, { ...pkg, main: driver })
  return { main, executable: path.join(copy, 'I-Harness.exe'), runtime: path.join(copy, 'resources/gateway') }
}

async function runAudit() {
  const { values } = parseArgs({
    options: {
      runtime: { type: 'string' },
      portable: { type: 'string' },
      'rollback-portable': { type: 'string' },
      out: { type: 'string' },
      expect: { type: 'string', default: 'green' },
      help: { type: 'boolean' },
    },
  })
  const usage =
    'node audit/check-language-deadline-desktop.cjs --runtime DEV_GATEWAY --out SCRATCH ' +
    '[--portable UNPACKED_NEO] [--rollback-portable OLD_UNPACKED_NEO] [--expect green|gap]'
  if (values.help) return console.log(usage)
  assert.equal(process.platform, 'win32')
  assert.ok(values.runtime && values.out && ['green', 'gap'].includes(values.expect), usage)
  const runtime = await fs.realpath(values.runtime)
  const portableInput = values.portable && (await fs.realpath(values.portable))
  const rollbackInput = values['rollback-portable'] && (await fs.realpath(values['rollback-portable']))
  const artifactInputs = [...new Set([portableInput, rollbackInput].filter(Boolean))]
  const out = await scratchPath(path.resolve(values.out))
  assert.ok(
    ![runtime, path.resolve(__dirname, '..'), ...artifactInputs].some((dir) => inside(dir, out)),
    'Scratch must be outside the source and input artifacts',
  )
  const before = await Promise.all(artifactInputs.map(treeProof))
  await fs.mkdir(out, { recursive: true })
  assert.equal(path.relative(out, await fs.realpath(out)), '')
  const folder = await fs.mkdtemp(path.join(out, 'language-deadline-desktop-'))
  console.log('Audit scratch: ' + folder)
  const workspace = path.join(folder, 'language-deadline-workspace')
  await fs.mkdir(workspace)
  await fs.writeFile(path.join(workspace, 'language-deadline-main.ts'), 'const output = target\n')
  await fs.writeFile(path.join(workspace, 'language-deadline-target.ts'), '// synthetic\n   target\n')
  const workspaceBefore = await treeProof(workspace)
  const desktop = path.resolve(__dirname, '../apps/desktop')
  const dev = {
    main: path.join(desktop, 'src/main.cjs'),
    executable: createRequire(path.join(desktop, 'package.json'))('electron'),
  }
  const portable =
    portableInput &&
    (await preparePortable(portableInput, path.join(folder, 'language-deadline-portable-copy')))
  const rollback =
    rollbackInput &&
    (await preparePortable(rollbackInput, path.join(folder, 'language-deadline-rollback-copy')))
  let connections = 0
  const server = createServer((_request, response) => response.writeHead(503).end())
  server.on('connection', () => {
    connections++
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const endpoint = 'http://127.0.0.1:' + server.address().port
  const common = { workspace, dev, runtime, endpoint }
  const modes = {}
  try {
    for (const mode of portable ? ['dev', 'portable'] : ['dev']) {
      const lane = path.join(folder, mode)
      await fs.mkdir(lane)
      const state = path.join(lane, 'state')
      await fs.mkdir(state)
      const peer = path.join(lane, 'language-deadline-peer.cjs')
      await fs.copyFile(__filename, peer)
      const peerLog = path.join(lane, 'language-deadline-peer.jsonl')
      const fixture = { mode, peer, peerLog, output: folder, expect: values.expect }
      const artifact = mode === 'portable' ? portable : undefined
      const setResult = await launch({
        ...common,
        state,
        folder: path.join(lane, 'set'),
        portable: artifact,
        fixture: {
          ...fixture,
          phase: 'set',
          capture: values.expect === 'green' && (!portable || mode === 'portable'),
        },
      })
      let rollbackResult
      if (rollback && mode === 'dev' && values.expect === 'green') {
        // Service journals use the physical state path as part of their workspace scope.
        const serviceJournalProof = async () =>
          Object.fromEntries(
            Object.entries(await treeProof(state)).filter(
              ([name]) =>
                /^(?:services|definition-wait)[\\/]/.test(name) && /session\.v\d+\.jsonl$/.test(name),
            ),
          )
        const beforeRollback = await serviceJournalProof()
        assert.equal(Object.keys(beforeRollback).length, 2)
        rollbackResult = await launch({
          ...common,
          state,
          folder: path.join(lane, 'rollback'),
          portable: rollback,
          fixture: { ...fixture, mode: 'rollback', phase: 'reopen' },
        })
        assert.deepEqual(await serviceJournalProof(), beforeRollback)
      }
      const reopened = await launch({
        ...common,
        state,
        folder: path.join(lane, 'reopen'),
        portable: artifact,
        fixture: { ...fixture, phase: 'reopen' },
      })
      const peerEvents = (await fs.readFile(peerLog, 'utf8')).trimEnd().split('\n').map(JSON.parse)
      assert.deepEqual(
        peerEvents
          .filter(({ method }) => method === 'textDocument/definition')
          .map(({ character }) => character),
        values.expect === 'green' ? [0, 1, 1] : [0],
      )
      assert.equal(peerEvents.filter(({ method }) => method === 'initialize').length, 1)
      modes[mode] = {
        set: setResult,
        reopened,
        ...(rollbackResult && { rollback: rollbackResult }),
        peerEvents,
      }
      assert.equal(connections, 0)
      console.log(mode + ' ' + values.expect + ' passed')
    }
    if (portable) {
      const fields = ({ set, reopened }) => ({
        initialBlank: set.initialBlank,
        preference: set.set?.timeoutMs,
        cold: reopened.cold?.timeoutMs,
        cleared: reopened.cleared?.timeoutMs,
        lookup: reopened.positiveLookup,
        timeout: reopened.timeout?.code,
        slowAfterClear: reopened.slowLookupAfterClear,
        sameRunningService: reopened.sameRunningService,
        mcpEditorOmitsDeadline: set.mcpEditorOmitsDeadline,
      })
      assert.deepEqual(fields(modes.dev), fields(modes.portable))
    }
    assert.deepEqual(await treeProof(workspace), workspaceBefore)
    assert.deepEqual(await Promise.all(artifactInputs.map(treeProof)), before)
    await writeJson(path.join(folder, 'receipt.json'), {
      expect: values.expect,
      modes,
      coldModelConnections: connections,
      workspaceUnchanged: true,
      packagedInputsUnchanged: true,
    })
    console.log(path.join(folder, 'receipt.json'))
  } catch (error) {
    await writeJson(path.join(folder, 'failure.json'), {
      error: String(error.stack),
      coldModelConnections: connections,
      modes,
    })
    throw error
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

const electron = Boolean(process.versions.electron)
if (!electron && process.argv[2] === '--language-deadline-peer') runPeer(process.argv[3])
else
  (electron ? runRenderer() : runAudit()).catch((error) => {
    console.error(error)
    process.exitCode = 1
    if (electron) require('electron').app.exit(1)
  })
