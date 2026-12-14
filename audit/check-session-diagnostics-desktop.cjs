const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { createReadStream } = require('node:fs')
const fs = require('node:fs/promises')
const { createServer } = require('node:http')
const { createRequire } = require('node:module')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { fileURLToPath, pathToFileURL } = require('node:url')
const { parseArgs } = require('node:util')

const title = '會話診斷'
const sessionId = 'diagnostics-desktop-session'
const canary = 'DIAGNOSTICS_DESKTOP_PRIVATE_CANARY'
const draftText = canary + '_UNSENT_DRAFT'
const reportFields = [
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
].sort()
const composerStates = ['empty', 'editing', 'attempted', 'unknown']
const sha = (value) => createHash('sha256').update(value).digest('hex')
const maybe = (promise) =>
  promise.catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
const writeJson = (file, data) => fs.writeFile(file, JSON.stringify(data, null, 2) + '\n')
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'))
async function wait(read, label, timeout = 12000) {
  const end = Date.now() + timeout
  do {
    const value = await read()
    if (value) return value
    await pause(60)
  } while (Date.now() < end)
  throw Error('Timed out waiting for ' + label)
}

function inside(parent, child) {
  const relative = path.relative(parent, child)
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
  )
}

async function scratchPath(directory) {
  try {
    return await fs.realpath(directory)
  } catch (error) {
    const parent = path.dirname(directory)
    if (error.code !== 'ENOENT' || directory === parent) throw error
    assert.ok(!(await maybe(fs.lstat(directory))), 'Scratch path contains a broken link')
    return path.join(await scratchPath(parent), path.basename(directory))
  }
}

async function eachFile(root, handle, relative = '') {
  for (const item of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
    const name = path.join(relative, item.name)
    assert.ok(!item.isSymbolicLink(), 'Linked input: ' + name)
    if (item.isDirectory()) await eachFile(root, handle, name)
    else {
      assert.ok(item.isFile(), 'Non-file input: ' + name)
      await handle(name)
    }
  }
}

async function fingerprint(root) {
  const proof = {}
  await eachFile(root, async (name) => {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path.join(root, name))) hash.update(chunk)
    proof[name] = hash.digest('hex')
  })
  return proof
}

async function clonePortable(source, target) {
  assert.equal(
    path.parse(source).root.toLowerCase(),
    path.parse(target).root.toLowerCase(),
    'The Portable fallback requires a same-volume scratch path for hardlinks',
  )
  const manifest = path.join('resources', 'app', 'package.json')
  let linkedFiles = 0
  let linkedBytes = 0
  await fs.mkdir(target)
  await eachFile(source, async (name) => {
    const original = path.join(source, name)
    const replica = path.join(target, name)
    await fs.mkdir(path.dirname(replica), { recursive: true })
    if (name === manifest) {
      await fs.copyFile(original, replica)
      return
    }
    await fs.link(original, replica)
    const [left, right] = await Promise.all(
      [original, replica].map((file) => fs.stat(file, { bigint: true })),
    )
    assert.equal(left.dev, right.dev)
    assert.equal(left.ino, right.ino)
    assert.ok(right.nlink >= 2n)
    linkedFiles++
    linkedBytes += Number(left.size)
  })
  const app = path.join(target, 'resources', 'app')
  const pkg = await readJson(path.join(target, manifest))
  const main = await fs.realpath(path.resolve(app, pkg.main))
  assert.ok(inside(app, main))
  const bootstrap = 'diagnostics-desktop-bootstrap.cjs'
  await fs.copyFile(__filename, path.join(app, bootstrap))
  await writeJson(path.join(target, manifest), { ...pkg, main: bootstrap })
  return {
    executable: path.join(target, 'I-Harness.exe'),
    main,
    linkedFiles,
    linkedBytes,
    privateFiles: [manifest, path.join('resources', 'app', bootstrap)],
  }
}

function bootstrap() {
  const { ipcMain, app, dialog, clipboard, session } = require('electron')
  const homeSwitch = '--user-data-dir=' + process.env.IH_NEO_DESKTOP_HOME
  process.argv = process.argv.filter(
    (arg) => !['--inspect=0', '--remote-debugging-port=0', homeSwitch].includes(arg),
  )
  const captured = (globalThis.__diagnosticsDesktopQa = {
    events: [],
    copies: [],
    dialogs: [],
    blocked: [],
    worker: undefined,
    saveChoice: { canceled: false, filePath: process.env.NEO_DIAGNOSTICS_DESKTOP_SAVE },
  })
  const handle = ipcMain.handle
  ipcMain.handle = function (channel, listener) {
    if (channel !== 'neo:request') return handle.call(this, channel, listener)
    ipcMain.handle = handle
    return handle.call(this, channel, async (event, kind, params) => {
      const start = performance.now()
      const reply = await listener(event, kind, params)
      captured.events.push({
        kind,
        ...(kind === 'open' && { session: params?.sessionId }),
        ...(/^diagnostics\//.test(kind) && {
          reply,
          paramKeys: Object.keys(params ?? {}),
          elapsedMs: Math.round(performance.now() - start),
        }),
      })
      return reply
    })
  }
  clipboard.writeText = (text) => {
    captured.copies.push(text)
  }
  dialog.showSaveDialog = async (_window, options) => {
    captured.dialogs.push({ title: options?.title, defaultPath: options?.defaultPath })
    return captured.saveChoice
  }
  const cp = require('node:child_process')
  const fork = cp.fork
  cp.fork = function (modulePath, ...args) {
    const child = fork.call(this, modulePath, ...args)
    if (
      path.resolve(modulePath) ===
      path.join(path.dirname(process.env.NEO_DIAGNOSTICS_DESKTOP_MAIN), 'worker.mjs')
    )
      captured.worker = child
    return child
  }
  app.whenReady().then(() =>
    session.defaultSession.webRequest.onBeforeRequest((request, done) => {
      const cancel = /^(https?|wss?|ftp):/i.test(request.url)
      if (cancel) captured.blocked.push(new URL(request.url).protocol)
      done({ cancel })
    }),
  )
  app.once('browser-window-created', (_, win) => {
    win.show = () => win.showInactive()
    win.webContents.setBackgroundThrottling(false)
  })
  require(process.env.NEO_DIAGNOSTICS_DESKTOP_MAIN)
}

async function seed(runtime, state, workspace) {
  const req = createRequire(path.join(runtime, 'package.json'))
  const { createCommitLog } = await import(pathToFileURL(req.resolve('@i-harness/session-commit-log')).href)
  const resolved = await fs.realpath(workspace)
  const identity = await fs.stat(resolved, { bigint: true })
  const workKey = resolved.toLowerCase()
  const root = path.join(state, 'sessions', sha(workKey))
  await fs.mkdir(root, { recursive: true })
  const saveSession = async (id, facts) => {
    const writer = await createCommitLog(
      { root, sessionId: id },
      {
        header: {
          kind: 'ih-neo/text-session',
          schema: 3,
          sessionId: id,
          workspace: workKey,
          directoryId: sha(identity.dev + ':' + identity.ino),
          workspaceLayout: 'physical-directory',
          historyFork: 'independent-v1',
        },
      },
    )
    try {
      for (const fact of facts) await writer.append({ ops: [{ kind: 'meta', patch: { neoTextFact: fact } }] })
      return { id, title: facts[0].text, birth: writer.records()[0].digest, records: writer.records().length }
    } finally {
      await writer.close()
    }
  }
  const failed = 'diagnostics-desktop-failed'
  const original = await saveSession(sessionId, [
    { type: 'input/admitted', inputId: failed, text: canary + '_FAILING_PROMPT' },
    { type: 'turn/start', inputId: failed },
    { type: 'turn/failed', inputId: failed, start: 2, code: canary + '_ERROR' },
    { type: 'input/admitted', inputId: 'diagnostics-desktop-queued', text: canary + '_QUEUED' },
  ])
  const completed = []
  for (const queuedCount of [0, 7]) {
    const id = 'diagnostics-desktop-completed-' + queuedCount
    const proof = await saveSession(id, [
      { type: 'input/admitted', inputId: id + '-turn', text: canary + '_COMPLETED_' + queuedCount },
      { type: 'turn/start', inputId: id + '-turn' },
      { type: 'turn/end', inputId: id + '-turn', start: 2, answer: canary + '_COMPLETED_ANSWER' },
      ...Array.from({ length: queuedCount }, (_, i) => ({
        type: 'input/admitted',
        inputId: id + '-queued-' + i,
        text: canary + '_PENDING_' + i,
      })),
    ])
    completed.push({ ...proof, queuedCount })
  }
  return { ...original, root, completed }
}

async function isolate(folder, runtime, endpoint, state) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|SystemRoot|WINDIR|SystemDrive|ComSpec|PATHEXT|ProgramFiles|ProgramData)$/i.test(name),
    ),
  )
  for (const [variable, name] of Object.entries({
    HOME: 'user',
    APPDATA: 'roaming',
    LOCALAPPDATA: 'local',
    TEMP: 'temp',
    XDG_CONFIG_HOME: 'config',
    XDG_DATA_HOME: 'data',
    XDG_CACHE_HOME: 'cache',
    IH_CONFIG_DIR: 'providers',
    IH_NEO_DESKTOP_HOME: 'desktop',
  })) {
    env[variable] = path.join(folder, name)
    await fs.mkdir(env[variable])
  }
  Object.assign(env, {
    USERPROFILE: env.HOME,
    TMP: env.TEMP,
    TMPDIR: env.TEMP,
    IH_NEO_HOME: state,
    IH_NEO_RUNTIME: runtime,
    IH_NEO_NODE: process.execPath,
    IH_NEO_PROTOCOL: 'chat',
    IH_NEO_MODEL: 'qa-diagnostics',
    IH_NEO_API_KEY: 'loopback-only',
    IH_NEO_BASE_URL: endpoint,
    NO_PROXY: '127.0.0.1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(folder, 'empty-gitconfig'),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    ELECTRON_ENABLE_LOGGING: '1',
    NEO_DIAGNOSTICS_DESKTOP_SAVE: path.join(folder, 'diagnostics-desktop-saved.json'),
  })
  return env
}

async function playLaunch(playwright, { executablePath, folder, env, args }, timeout = 15000) {
  return playwright._electron.launch({
    executablePath,
    cwd: folder,
    env,
    timeout,
    args: ['--user-data-dir=' + env.IH_NEO_DESKTOP_HOME, ...args],
    artifactsDir: folder,
  })
}

async function instrumentStock(app, portable, destination) {
  const appRoot = path.join(portable, 'resources', 'app')
  const manifest = await readJson(path.join(appRoot, 'package.json'))
  const workerPath = path.join(path.dirname(path.resolve(appRoot, manifest.main)), 'worker.mjs')
  return app.evaluate(
    ({ ipcMain, clipboard, dialog, session }, { workerPath, destination }) => {
      const handler = ipcMain._invokeHandlers?.get('neo:request')
      const worker = process
        ._getActiveHandles()
        .find((item) => item.spawnargs?.some((arg) => arg === workerPath) && typeof item.kill === 'function')
      if (!handler || !worker) return false
      const captured = (globalThis.__diagnosticsDesktopQa = {
        events: [],
        copies: [],
        dialogs: [],
        blocked: [],
        worker,
        saveChoice: { canceled: false, filePath: destination },
      })
      ipcMain.removeHandler('neo:request')
      ipcMain.handle('neo:request', async (event, kind, params) => {
        const start = performance.now()
        const reply = await handler(event, kind, params)
        captured.events.push({
          kind,
          ...(kind === 'open' && { session: params?.sessionId }),
          ...(/^diagnostics\//.test(kind) && {
            reply,
            paramKeys: Object.keys(params ?? {}),
            elapsedMs: Math.round(performance.now() - start),
          }),
        })
        return reply
      })
      clipboard.writeText = (text) => {
        captured.copies.push(text)
      }
      dialog.showSaveDialog = async (_window, options) => {
        captured.dialogs.push({ title: options?.title, defaultPath: options?.defaultPath })
        return captured.saveChoice
      }
      session.defaultSession.webRequest.onBeforeRequest((request, done) => {
        const cancel = /^(https?|wss?|ftp):/i.test(request.url)
        if (cancel) captured.blocked.push(new URL(request.url).protocol)
        done({ cancel })
      })
      return true
    },
    { workerPath, destination },
  )
}

async function exercise(app, fixture) {
  const page = await app.firstWindow({ timeout: 12000 })
  page.setDefaultTimeout(12000)
  const { folder, env, workspace, mode, snapshot, take, disconnect } = fixture
  const renderer = await page.evaluate(() =>
    [...document.scripts].map(({ src }) => src).find((src) => src.endsWith('/workbench.js')),
  )
  assert.ok(renderer)
  const build = await page.evaluate(() => window.neo.request('bootstrap', {}))
  assert.equal(build.initialSession, sessionId)
  assert.equal(build.build.packaged, mode === 'portable')
  assert.equal(typeof build.sessionScope, 'string')
  const journals = [snapshot, ...snapshot.completed].map(({ id }) => path.join(snapshot.root, id))
  const before = await Promise.all(journals.map(fingerprint))
  const workspaceBefore = await fingerprint(workspace)
  const composer = page.locator('textarea.composer-input')
  await wait(() => composer.isEditable(), 'editable local draft')
  await page.getByText(canary + '_QUEUED', { exact: true }).waitFor({ state: 'visible' })
  const modal = page.getByRole('dialog', { name: title, exact: true })
  const preview = modal.locator('pre[aria-label="可分享的診斷 JSON"]')
  const events = () => app.evaluate(() => globalThis.__diagnosticsDesktopQa.events)
  const copies = () => app.evaluate(() => globalThis.__diagnosticsDesktopQa.copies)
  const entry = page.getByRole('button', { name: '查看會話診斷', exact: true })
  const readCount = async () => (await events()).filter(({ kind }) => kind === 'diagnostics/read').length
  const getBody = async () => {
    const summary = modal.locator('details:has(pre[aria-label="可分享的診斷 JSON"]) summary')
    await summary.waitFor({ state: 'visible' })
    if (!(await preview.isVisible())) await summary.click()
    await preview.waitFor({ state: 'visible' })
    const body = await preview.textContent()
    assert.ok(Buffer.byteLength(body) <= 4096)
    assert.ok(
      !body.includes(canary) &&
        !body.includes(workspace) &&
        ![snapshot, ...snapshot.completed].some(({ id, birth }) => body.includes(birth) || body.includes(id)),
    )
    const value = JSON.parse(body)
    assert.deepEqual(Object.keys(value).sort(), reportFields)
    assert.ok(
      Object.values(value).every(
        (item) => item === null || ['number', 'boolean', 'string'].includes(typeof item),
      ),
    )
    assert.equal(value.schema, 1)
    assert.ok(composerStates.includes(value.composer))
    assert.equal(value.completedWork, 'not-checked')
    return { body, value }
  }
  const close = () => modal.getByRole('button', { name: '關閉會話診斷', exact: true }).click()
  await entry.click()
  const empty = await getBody()
  assert.equal(empty.value.composer, 'empty')
  await close()
  await modal.waitFor({ state: 'hidden' })
  await composer.fill(draftText)
  await entry.click()
  await modal.waitFor({ state: 'visible' })
  assert.match(await modal.innerText(), /本機|本地/)
  const refresh = () => modal.getByRole('button', { name: '重新核對', exact: true }).click()
  const current = await getBody()
  assert.equal(current.value.queuedCount, 1)
  assert.equal(current.value.composer, 'editing')
  assert.equal(current.value.queueDormant, true)
  assert.equal(current.value.modelStage, 'unknown')
  const countBeforeRefresh = await readCount()
  await refresh()
  await wait(async () => (await readCount()) > countBeforeRefresh, 'new diagnostics IPC read')
  const refreshed = await getBody()
  assert.equal(refreshed.value.queuedCount, 1)
  assert.deepEqual(await copies(), [])
  assert.equal(await maybe(fs.stat(env.NEO_DIAGNOSTICS_DESKTOP_SAVE)), undefined)
  await modal.getByRole('button', { name: '複製報告', exact: true }).click()
  await wait(async () => (await copies()).length === 1, 'one clipboard write')
  assert.deepEqual(await copies(), [refreshed.body])
  const copied = await wait(
    async () => (await events()).find(({ kind }) => kind === 'diagnostics/copy'),
    'completed native diagnostics copy',
  )
  assert.equal(copied.reply.ok, true)
  assert.deepEqual(copied.paramKeys, ['report'])
  await modal.getByText('已複製這份報告。', { exact: true }).waitFor({ state: 'visible' })
  const saveCalls = async () => (await events()).filter(({ kind }) => kind === 'diagnostics/save')
  const saveWith = async (choice) => {
    const beforeSave = (await saveCalls()).length
    await app.evaluate((_, selected) => {
      globalThis.__diagnosticsDesktopQa.saveChoice = selected
    }, choice)
    await modal.getByRole('button', { name: '儲存 JSON', exact: true }).click()
    const item = await wait(async () => (await saveCalls())[beforeSave], 'completed native diagnostics save')
    assert.deepEqual(item.paramKeys, ['report'], 'The renderer must not pass a save destination')
    return item.reply
  }
  assert.equal((await saveWith({ canceled: false, filePath: env.NEO_DIAGNOSTICS_DESKTOP_SAVE })).ok, true)
  const saved = await fs.readFile(env.NEO_DIAGNOSTICS_DESKTOP_SAVE)
  assert.deepEqual(saved, Buffer.from(refreshed.body, 'utf8'))
  const canceled = await saveWith({ canceled: true })
  assert.equal(canceled.ok, true)
  assert.equal(canceled.value?.saved, false)
  assert.deepEqual(await fs.readFile(env.NEO_DIAGNOSTICS_DESKTOP_SAVE), saved)
  const occupied = path.join(folder, 'diagnostics-desktop-occupied.json')
  const existing = Buffer.from('diagnostics-desktop-synthetic-existing-file\n')
  await fs.writeFile(occupied, existing, { flag: 'wx' })
  const refusal = await saveWith({ canceled: false, filePath: occupied })
  assert.ok(
    refusal.ok === false || refusal.value?.saved === false,
    'Native save did not report the occupied destination',
  )
  assert.deepEqual(await fs.readFile(occupied), existing)
  const dialogs = await app.evaluate(() => globalThis.__diagnosticsDesktopQa.dialogs)
  assert.equal(dialogs.length, 3)
  const screenshots = []
  let canonicalPreview
  await close()
  await modal.waitFor({ state: 'hidden' })
  assert.equal(await composer.inputValue(), draftText)
  const openAbout = async () => {
    await page.getByRole('button', { name: '設定', exact: true }).click()
    await page.getByRole('button', { name: '關於 I-Harness', exact: true }).click()
    await page.locator('.neo-settings').getByRole('button', { name: title, exact: true }).click()
    await modal.waitFor({ state: 'visible' })
  }
  const returnToConversation = () => page.getByRole('button', { name: '返回會話', exact: true }).click()
  const openSession = async ({ id, title }) => {
    const since = (await events()).length
    const tab = page.locator('nav[aria-label="會話"] button[title=' + JSON.stringify(title) + ']')
    await tab.click()
    await wait(
      async () =>
        (await events()).slice(since).some(({ kind, session }) => kind === 'open' && session === id),
      'native open for ' + id,
    )
  }
  const postCommit = []
  for (const completed of snapshot.completed) {
    const attempted = completed.queuedCount === 0
    if (attempted) {
      // A previously attempted, unmatched synthetic draft. Loading it must not submit it.
      await page.evaluate(
        ({ scope, session, birth, text, attemptedId }) => {
          localStorage.setItem(
            JSON.stringify(['neo-workspace', scope, 'draft', session]),
            JSON.stringify({ text, inputId: attemptedId, attemptBirth: birth }),
          )
        },
        {
          scope: build.sessionScope,
          session: completed.id,
          birth: completed.birth,
          text: canary + '_UNMATCHED_DRAFT',
          attemptedId: canary + '_MISSING_RECEIPT',
        },
      )
    }
    await openSession(completed)
    await openAbout()
    const result = await getBody()
    assert.equal(result.value.queuedCount, completed.queuedCount)
    assert.equal(result.value.composer, attempted ? 'attempted' : 'empty')
    if (attempted) assert.equal(result.value.draftReceipt, 'no-admission-observed')
    assert.equal(result.value.active, 'idle')
    assert.equal(result.value.modelStage, 'unknown')
    assert.equal(result.value.queueDormant, completed.queuedCount > 0 ? true : null)
    if (completed.queuedCount === 0) {
      await modal
        .getByText('目前沒有排隊或執行中的前景回合。已完成工作的結果不在本報告核對範圍。', {
          exact: true,
        })
        .waitFor({ state: 'visible' })
    }
    postCommit.push({
      queuedCount: result.value.queuedCount,
      composer: result.value.composer,
      completedWork: result.value.completedWork,
      draftReceipt: result.value.draftReceipt,
      queueDormant: result.value.queueDormant,
    })
    if (take && completed.queuedCount === 7) {
      await modal.locator('details[open]:has(pre[aria-label="可分享的診斷 JSON"]) summary').click()
      await preview.waitFor({ state: 'hidden' })
      canonicalPreview = await modal.evaluate(async (dialog) => {
        const body = dialog.querySelector('.neo-diagnostics-body')
        dialog.scrollTop = 0
        body.scrollTop = 0
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const bounds = dialog.getBoundingClientRect()
        const full = (element, clip = bounds) => {
          const box = element?.getBoundingClientRect()
          return (
            !!box &&
            box.width > 0 &&
            box.height > 0 &&
            box.top >= clip.top - 1 &&
            box.left >= clip.left - 1 &&
            box.bottom <= clip.bottom + 1 &&
            box.right <= clip.right + 1
          )
        }
        const count = [...body.querySelectorAll('dt')].find(
          (term) => term.textContent === '已入列、尚未開始',
        )?.nextElementSibling
        const summary = body.querySelector('details summary')
        return {
          queuedLabel: count?.textContent,
          jsonCollapsed: summary?.parentElement.open === false,
          titleVisible: full(dialog.querySelector('header h2')),
          footerVisible:
            full(dialog.querySelector('footer')) &&
            [...dialog.querySelectorAll('footer button')].every((button) => full(button)),
          queueVisible: full(count, body.getBoundingClientRect()),
          jsonSummaryVisible: full(summary, body.getBoundingClientRect()),
          modalFitsViewport: full(dialog, { top: 0, left: 0, right: innerWidth, bottom: innerHeight }),
        }
      })
      assert.match(canonicalPreview.queuedLabel, /^7 筆(?:\s*·.*)?$/)
      for (const key of [
        'jsonCollapsed',
        'titleVisible',
        'footerVisible',
        'queueVisible',
        'jsonSummaryVisible',
        'modalFitsViewport',
      ])
        assert.equal(canonicalPreview[key], true, 'Canonical modal capture: ' + key)
      const name = 'diagnostics-desktop-preview.png'
      await modal.screenshot({ path: path.join(folder, name), animations: 'disabled', scale: 'css' })
      screenshots.push(name)
    }
    await close()
    await returnToConversation()
  }
  await openSession(snapshot)
  assert.equal(await composer.inputValue(), draftText)
  const beforeAbout = await readCount()
  await openAbout()
  await wait(async () => (await readCount()) > beforeAbout, 'diagnostics read from About')
  assert.equal((await getBody()).value.queuedCount, 1)
  // Drop one reply from the QA-owned worker, leaving the actual main-process timer and all other RPCs intact.
  await app.evaluate(() => {
    const captured = globalThis.__diagnosticsDesktopQa
    const worker = captured.worker
    if (!worker?.connected) throw Error('No connected QA-owned worker')
    const send = worker.send
    const emit = worker.emit
    let id
    worker.send = function (message, ...args) {
      if (message.kind === 'diagnostics/read') {
        id = message.id
        worker.send = send
      }
      return send.call(this, message, ...args)
    }
    worker.emit = function (event, ...args) {
      if (event === 'message' && id !== undefined && args[0]?.id === id) {
        worker.emit = emit
        captured.droppedPassiveReply = true
        return true
      }
      return emit.call(this, event, ...args)
    }
  })
  const beforeTimeout = await readCount()
  await refresh()
  const expired = await wait(
    async () => (await events()).filter(({ kind }) => kind === 'diagnostics/read')[beforeTimeout],
    'bounded passive read',
  )
  assert.ok(
    expired.elapsedMs >= 3800 && expired.elapsedMs < 7000,
    'Passive read did not wait approximately four seconds: ' + expired.elapsedMs,
  )
  assert.equal(await app.evaluate(() => globalThis.__diagnosticsDesktopQa.droppedPassiveReply), true)
  const expiredBody = await wait(async () => {
    const body = await getBody()
    return body.value.observer === 'unavailable' && body
  }, 'passive deadline fallback')
  assert.equal(expiredBody.value.queuedCount, null)
  assert.equal(expiredBody.value.active, 'unknown')
  await refresh()
  await wait(async () => (await getBody()).value.queuedCount === 1, 'healthy read after passive deadline')
  let disconnected
  if (disconnect) {
    // Only the QA-owned worker was captured by the bootstrap. Leave the main process and renderer running.
    const disconnectedPid = await app.evaluate(async () => {
      const child = globalThis.__diagnosticsDesktopQa.worker
      if (!child?.pid) throw Error('No QA-owned worker')
      return new Promise((resolve, reject) => {
        child.once('exit', () => resolve(child.pid))
        if (!child.kill()) reject(Error('Could not stop the QA-owned worker'))
      })
    })
    const beforeRead = await readCount()
    await refresh()
    await wait(async () => (await readCount()) > beforeRead, 'disconnected diagnostics IPC read')
    const next = await wait(async () => {
      const rendered = await getBody()
      return rendered.value.observer === 'unavailable' && rendered
    }, 'disconnected diagnostics preview')
    assert.equal(next.value.observer, 'unavailable')
    assert.equal(next.value.queuedCount, null)
    assert.equal(next.value.active, 'unknown')
    assert.match(await modal.innerText(), /無法|不可用|未能/)
    disconnected = {
      pid: disconnectedPid,
      observer: next.value.observer,
      queuedCount: next.value.queuedCount ?? null,
      active: next.value.active ?? null,
    }
  }
  await close()
  await modal.waitFor({ state: 'hidden' })
  await returnToConversation()
  assert.equal(await composer.inputValue(), draftText)
  assert.deepEqual(await Promise.all(journals.map(fingerprint)), before)
  assert.deepEqual(await fingerprint(workspace), workspaceBefore)
  const all = await events()
  assert.ok(!all.some(({ kind }) => /^(submit|resumeQueue|steer|send|aside|diagnostics\/start)$/.test(kind)))
  const finalCopies = await copies()
  assert.deepEqual(finalCopies, [refreshed.body])
  assert.equal(all.filter(({ kind }) => kind === 'diagnostics/save').length, 3)
  assert.equal(await app.evaluate(() => globalThis.__diagnosticsDesktopQa.blocked.length), 0)
  return {
    build: build.build,
    rendererSha256: sha(await fs.readFile(fileURLToPath(renderer))),
    screenshots,
    canonicalPreview,
    queuedCount: refreshed.value.queuedCount,
    observer: refreshed.value.observer,
    readCalls: await readCount(),
    queueDormant: refreshed.value.queueDormant,
    postCommit,
    composer: refreshed.value.composer,
    completedWork: refreshed.value.completedWork,
    journalRecords: snapshot.records,
    copyCalls: finalCopies.length,
    saveCalls: (await saveCalls()).length,
    canceledSavePreservedFile: true,
    occupiedSavePreservedFile: true,
    previewBytes: Buffer.byteLength(refreshed.body),
    copiedBytes: Buffer.byteLength(finalCopies[0]),
    copiedSha256: sha(finalCopies[0]),
    savedBytes: saved.length,
    savedSha256: sha(saved),
    draftUnchanged: true,
    journalUnchanged: true,
    workspaceUnchanged: true,
    disconnected,
    passiveDeadline: { elapsedMs: expired.elapsedMs, observer: expiredBody.value.observer },
  }
}

async function runAudit() {
  const { values } = parseArgs({
    options: {
      runtime: { type: 'string' },
      portable: { type: 'string' },
      playwright: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean' },
    },
  })
  const usage =
    'node audit/check-session-diagnostics-desktop.cjs --runtime DEV_GATEWAY --out SCRATCH ' +
    '[--portable UNPACKED_NEO] [--playwright PACKAGE_DIR]'
  if (values.help) return console.log(usage)
  assert.equal(process.platform, 'win32')
  assert.ok(values.runtime && values.out, usage)
  const runtime = await fs.realpath(values.runtime)
  const portable = values.portable && (await fs.realpath(values.portable))
  const supplied = values.playwright && (await fs.realpath(values.playwright))
  const suppliedManifest = supplied && (await maybe(readJson(path.join(supplied, 'package.json'))))
  const playwright = ['playwright', 'playwright-core'].includes(suppliedManifest?.name)
    ? require(supplied)
    : (supplied ? createRequire(path.join(supplied, 'package.json')) : require)('playwright')
  assert.ok(
    playwright._electron?.launch,
    'Supply a Playwright installation with Electron support via --playwright',
  )
  const out = await scratchPath(path.resolve(values.out))
  assert.ok(![runtime, portable, path.resolve(__dirname, '..')].some((root) => root && inside(root, out)))
  const portableBefore = portable && (await fingerprint(portable))
  await fs.mkdir(out, { recursive: true })
  assert.equal(path.relative(out, await fs.realpath(out)), '')
  const root = await fs.mkdtemp(path.join(out, 'diagnostics-desktop-'))
  console.log('Audit scratch: ' + root)
  const desktop = path.resolve(__dirname, '../apps/desktop')
  const dev = createRequire(path.join(desktop, 'package.json'))('electron')
  let connections = 0
  const server = createServer((_request, reply) => reply.writeHead(503).end())
  server.on('connection', () => {
    connections++
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const endpoint = 'http://127.0.0.1:' + server.address().port
  let fallback
  let stockFailure
  const runs = {}
  try {
    for (const mode of portable ? ['dev', 'portable'] : ['dev']) {
      const folder = path.join(root, mode)
      await fs.mkdir(folder)
      const workspace = path.join(folder, 'workspace')
      await fs.mkdir(workspace)
      const state = path.join(folder, 'state')
      const env = await isolate(folder, runtime, endpoint, state)
      const snapshot = await seed(runtime, state, workspace)
      const args = ['--workspace', workspace, '--session', sessionId]
      let app
      try {
        if (mode === 'dev') {
          env.NEO_DIAGNOSTICS_DESKTOP_MAIN = path.join(desktop, 'src/main.cjs')
          app = await playLaunch(playwright, {
            executablePath: dev,
            folder,
            env,
            args: [__filename, ...args],
          })
        } else {
          try {
            app = await playLaunch(
              playwright,
              {
                executablePath: path.join(portable, 'I-Harness.exe'),
                folder,
                env,
                args,
              },
              8000,
            )
            await app.firstWindow({ timeout: 8000 })
            if (!(await instrumentStock(app, portable, env.NEO_DIAGNOSTICS_DESKTOP_SAVE))) {
              stockFailure =
                'Stock launcher opened, but its native handler and worker could not be bound to the synthetic hooks.'
              await app.close()
              app = undefined
            }
          } catch (error) {
            stockFailure = error.message.replace(/\u001b\[[0-9;]*m/g, '')
            await app?.close()
            app = undefined
          }
          if (!app) {
            fallback = await clonePortable(portable, path.join(root, 'diagnostics-desktop-portable-links'))
            env.NEO_DIAGNOSTICS_DESKTOP_MAIN = fallback.main
            app = await playLaunch(playwright, { executablePath: fallback.executable, folder, env, args })
          }
        }
        runs[mode] = await exercise(app, {
          folder,
          env,
          workspace,
          mode,
          snapshot,
          take: !portable || mode === 'portable',
          disconnect: true,
        })
        assert.equal(connections, 0)
        console.log(mode + ' diagnostics passed')
      } finally {
        await app?.close()
      }
    }
    if (portable) {
      const comparable = ({
        queuedCount,
        composer,
        completedWork,
        postCommit,
        copyCalls,
        saveCalls,
        disconnected,
      }) => ({
        queuedCount,
        composer,
        completedWork,
        postCommit,
        copyCalls,
        saveCalls,
        observer: disconnected?.observer,
      })
      assert.deepEqual(comparable(runs.dev), comparable(runs.portable))
      assert.deepEqual(await fingerprint(portable), portableBefore)
    }
    await writeJson(path.join(root, 'receipt.json'), {
      runs,
      coldModelConnections: connections,
      stockFailure,
      fallback,
      ...(portable && { originalPortableUnchanged: true }),
    })
    console.log(path.join(root, 'receipt.json'))
  } catch (error) {
    if (portable) assert.deepEqual(await fingerprint(portable), portableBefore)
    await writeJson(path.join(root, 'failure.json'), {
      error: String(error.stack),
      runs,
      stockFailure,
      fallback,
      coldModelConnections: connections,
    })
    throw error
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

if (process.versions.electron) bootstrap()
else
  runAudit().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
