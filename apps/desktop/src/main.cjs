const {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  session,
  shell,
  safeStorage,
  powerMonitor,
} = require('electron')
const { link, open, realpath, stat, unlink } = require('node:fs/promises')
const { fork } = require('node:child_process')
const path = require('node:path')
const os = require('node:os')
const { createHash, randomUUID } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { pathToFileURL } = require('node:url')
const { parseArgs } = require('node:util')
const { manualBrowser } = require('./manual-browser.cjs')
const { showAccessDialog } = require('./access-dialog.cjs')
const { readInstallMarker } = require('./setup-language.cjs')
const { values } = parseArgs({
  args: process.argv.slice(process.defaultApp ? 2 : 1),
  options: {
    workspace: { type: 'string' },
    session: { type: 'string' },
    model: { type: 'string' },
    'ih-profile': { type: 'string' },
    'provider-dir': { type: 'string' },
    'verify-node': { type: 'string' },
    propose: { type: 'boolean' },
    'max-output-tokens': { type: 'string' },
    'max-tool-calls': { type: 'string' },
    'history-bytes': { type: 'string' },
    'request-bytes': { type: 'string' },
  },
})
const portable = app.isPackaged && !process.defaultApp
// Display only. A marker does not grant any application or installer permission.
const { installed, language: setupLanguage } = readInstallMarker(
  portable && path.join(path.dirname(process.execPath), '.ih-neo-install.ini'),
)
const productTitle = portable ? 'I-Harness' : 'I-Harness Dev'
app.setName(productTitle)
if (process.platform === 'win32') app.setAppUserModelId(portable ? 'I-Harness.Neo' : 'I-Harness.Neo.Dev')
app.setPath(
  'userData',
  path.resolve(process.env.IH_NEO_DESKTOP_HOME || path.join(os.homedir(), '.ih-neo', 'desktop')),
)
const entry = path.join(__dirname, '..', 'build', 'index.html'),
  trustedUrl = pathToFileURL(entry).href
const source = JSON.parse(readFileSync(path.join(__dirname, '..', 'build', 'source.json'), 'utf8'))
const nativeLabels = JSON.parse(
  readFileSync(path.join(__dirname, '..', 'build', 'native-labels.json'), 'utf8'),
)
const failure = (code, message) => Object.assign(new Error(message), { code })
const { workspaceRouter } = require('./workspace-router.cjs')
const router = workspaceRouter()
const channels = new Map()
let win, worker, workerExit
let language = setupLanguage
const opening = new Map()
const draining = new Set()
const homeKey = Symbol('home')
// Native dialogs, file operations and web views are handled before worker dispatch.
// Gate both paths using the window's identity, never a mode supplied by the page.
const homeRequests = new Set([
  'bootstrap',
  'window/state',
  'window/control',
  'window/language',
  'navigation/list',
  'navigation/open',
  'navigation/choose',
  'navigation/register',
  'projects/pick-sources',
  'projects/discard',
  'projects/save',
  'navigation/sessions',
  'search/start',
  'search/more',
  'search/close',
  'search/cancel',
  'search/open',
  'settings/choose-folder',
  'settings/unbind',
  'settings/for-folder',
  'settings/projects-edit',
  'settings/prices',
  'usage/save-prices',
  'settings/model',
  'settings/providers',
  'settings/discover-models',
  'settings/change-provider',
  'coding-plans/read',
  'coding-plans/change',
  'coding-plans/open-login',
])
let quitting = false
let readyToQuit = false
function budget(key) {
  if (values[key] === undefined) return
  const value = Number(values[key])
  if (!Number.isSafeInteger(value) || value < 1) throw Error('Invalid --' + key)
  return value
}

async function verifiedFolder(requested, bookmark) {
  const folder = await realpath(requested)
  const identity = await stat(folder, { bigint: true })
  const directoryId = createHash('sha256')
    .update(identity.dev + ':' + identity.ino)
    .digest('hex')
  if (
    !identity.isDirectory() ||
    (bookmark && (bookmark.directoryId !== directoryId || path.relative(bookmark.path, folder)))
  )
    throw failure('WORKSPACE_CHANGED', '工作區資料夾已變更，請從「開啟工作區」重新選取。')
  return { folder, identity, directoryId }
}
async function openWorkspace(requested, initial = false, bookmark) {
  const { folder, identity, directoryId } = await verifiedFolder(requested, bookmark)
  if (quitting || win.isDestroyed()) throw failure('HOST_CLOSING', '桌面程式正在關閉。')
  const key = JSON.stringify([process.platform === 'win32' ? folder.toLowerCase() : folder, directoryId])
  if (opening.has(key)) return opening.get(key)
  const existing = router.get(key)
  if (existing) {
    if (!bookmark) await existing.register()
    return existing
  }
  const started = startHost(key, folder, identity, directoryId, initial, Boolean(bookmark))
  opening.set(key, started)
  try {
    return await started
  } finally {
    opening.delete(key)
  }
}

async function startRuntime() {
  const node = portable ? path.join(process.resourcesPath, 'node', 'node.exe') : process.env.IH_NEO_NODE
  if (!node || !path.isAbsolute(node)) throw Error('Start I-Harness Dev with pnpm neo:desktop.')
  // This optional operator-selected directory is private to this Neo process.
  // The renderer and shortcut receive no credential values.
  let providerDir
  if (values['provider-dir'] !== undefined) {
    if (!path.isAbsolute(values['provider-dir'])) throw Error('Select an absolute provider directory.')
    providerDir = await realpath(values['provider-dir'])
    if (!(await stat(providerDir)).isDirectory()) throw Error('Select a provider directory.')
  }
  worker = fork(path.join(__dirname, 'worker.mjs'), [], {
    ...(providerDir && { env: { ...process.env, IH_CONFIG_DIR: providerDir } }),
    execPath: node,
    execArgv: ['--no-experimental-sqlite'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    windowsHide: true,
  })
  workerExit = new Promise((resolve) => worker.once('close', (code, signal) => resolve({ code, signal })))
  function failed(error) {
    for (const peer of channels.values()) peer.stopHost(error)
  }
  worker.on('error', failed)
  worker.on('disconnect', () => failed(failure('HOST_OFFLINE', '桌面執行主機已斷線。')))
  worker.on('message', (msg) => channels.get(msg?.channel)?.receive(msg))
}
async function finishRuntime() {
  await Promise.allSettled([...opening.values()])
  await router.close()
  await Promise.allSettled([...draining])
  if (worker?.connected) worker.send({ kind: 'shutdown-all' }, () => {})
  const exit = await workerExit
  if (exit && (exit.code !== 0 || exit.signal)) console.error('HOST_EXIT_FAILED', exit)
}
function createWindow() {
  const win = new BrowserWindow({
    title: productTitle,
    width: 1160,
    height: 790,
    minWidth: 660,
    minHeight: 470,
    frame: false,
    backgroundColor: '#181818',
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      preload: path.join(__dirname, 'preload.cjs'),
      additionalArguments: ['--ih-setup-language=' + setupLanguage],
    },
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.on('page-title-updated', (event) => {
    event.preventDefault()
    win.setTitle(productTitle)
  })
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.webContents.on('will-attach-webview', (event) => event.preventDefault())
  for (const event of ['maximize', 'unmaximize'])
    win.on(event, () => router.active?.output({ kind: 'window/state', maximized: win.isMaximized() }))
  win.webContents.on('render-process-gone', () => void router.cancel())
  win.webContents.on('did-start-navigation', (event) => {
    if (event.isMainFrame) void router.cancel()
  })
  win.once('ready-to-show', () => win.show())
  return win
}
async function startHost(key, folder, folderIdentity, directoryId, initial = false, bookmarked = false) {
  const home = key === homeKey
  const channel = randomUUID()
  let instance, browsers
  const unwritten = new Set()
  const send = (msg, callback) => worker.send({ ...msg, channel }, callback)
  const text = (key) => nativeLabels[language]?.[key] ?? key
  let revealSequence = 0,
    pendingReveal
  const pending = new Map()
  let closing,
    serial = 0,
    stopped = false,
    online = false,
    announced = false
  function rpc(kind, params, waitMs) {
    if (!worker?.connected) return Promise.reject(failure('HOST_OFFLINE', '桌面執行主機已斷線。'))
    return new Promise((resolve, reject) => {
      const id = ++serial
      let timer
      const finish = (fn) => (result) => {
        if (timer !== undefined) clearTimeout(timer)
        fn(result)
      }
      const done = { resolve: finish(resolve), reject: finish(reject), openMcp: kind === 'services/login' }
      pending.set(id, done)
      if (waitMs !== undefined)
        timer = setTimeout(() => {
          if (pending.delete(id)) {
            if (kind === 'diagnostics/read' && worker?.connected) {
              try {
                send({ kind: 'discard-diagnostic', request: id }, () => {})
              } catch {
                /* Worker already exited. */
              }
            }
            done.reject(failure('DIAGNOSTIC_WAIT_EXPIRED', '這次未取得主機的診斷快照。'))
          }
        }, waitMs)
      const failed = (err) => {
        if (err && pending.delete(id)) done.reject(err)
      }
      try {
        send(kind === 'init' ? { id, kind, config: params } : { id, kind, params }, failed)
      } catch (e) {
        failed(e)
      }
    })
  }
  function output(notice) {
    if (!win || win.isDestroyed() || win.webContents.getURL() !== trustedUrl) return
    // A media lease belongs to its original input, even while a different
    // conversation is visible. Never forward a transcript on the media bus.
    const fact = notice.type === 'committed' ? notice.record?.fact : null
    if (
      instance?.scope &&
      (notice.type === 'video/read' || notice.type === 'video/release' || fact?.inputId?.startsWith('video:'))
    ) {
      const message = fact
        ? {
            type: 'committed',
            sessionId: notice.sessionId,
            record: { fact: { type: fact.type, inputId: fact.inputId } },
          }
        : notice
      win.webContents.send('neo:media', { ...message, workspaceScope: instance.scope })
    }
    if (router.isActive(instance)) win.webContents.send('neo:event', notice, instance.visit)
    else if (
      instance?.scope &&
      (notice.type === 'committed' ||
        notice.type === 'session/attention' ||
        notice.type === 'title/changed' ||
        notice.type === 'approval/pending' ||
        notice.type === 'question/pending')
    ) {
      router.active?.output({
        type: 'navigation/activity',
        folderId: instance.scope,
        sessionId: notice.sessionId,
        event: notice.event ?? notice.record?.fact?.type ?? notice.type,
        ...(['approval/pending', 'question/pending'].includes(notice.type) && { waiting: !!notice.item }),
      })
    } else if (
      notice.type === 'models/changed' ||
      notice.type === 'coding-plans/changed' ||
      notice.type === 'usage/prices-changed'
    )
      router.active?.output(notice)
  }
  function stopHost(error) {
    if (stopped) return
    stopped = true
    online = false
    for (const w of pending.values()) w.reject(error)
    pending.clear()
    if (!quitting && !closing)
      output({
        type: 'disconnected',
        code: error.code || 'HOST_OFFLINE',
        message: '桌面執行主機已斷線。重新開啟可讀取已提交的紀錄。',
      })
  }

  function shutdown() {
    if (closing) return closing
    closing = (async () => {
      try {
        if (worker?.connected) await rpc('shutdown', {})
      } catch (cause) {
        console.error(cause.code || 'HOST_SHUTDOWN_FAILED')
      }
      browsers?.close()
      channels.delete(channel)
    })()
    draining.add(closing)
    void closing.finally(() => draining.delete(closing))
    return closing
  }
  try {
    channels.set(channel, {
      stopHost,
      receive: (msg) => {
        if (msg?.openMcp) {
          const original = pending.get(msg.openMcp)
          if (!original?.openMcp) return
          original.openMcp = false
          const target = URL.parse(msg.url)
          const reply = (opened) => {
            if (worker?.connected)
              send({ kind: 'mcp/browser-result', request: msg.openMcp, opened }, () => {})
          }
          if (
            !target ||
            target.protocol !== 'https:' ||
            target.username ||
            target.password ||
            quitting ||
            stopped
          )
            reply(false)
          else
            void shell.openExternal(target.href).then(
              () => reply(true),
              () => reply(false),
            )
          return
        }
        if (msg?.event) {
          if (
            msg.event.type === 'models/changed' ||
            (msg.event.settingsWorkspace && msg.event.type === 'question-wait/changed')
          ) {
            for (const item of router.list()) {
              if (item.home || !item.online() || (item === instance && !msg.event.settingsWorkspace)) continue
              if (!msg.event.settingsWorkspace || item.scope === msg.event.settingsWorkspace)
                item.settingsChanged(msg.event.type)
            }
          }
          output(msg.event)
          return
        }
        const w = pending.get(msg?.id)
        if (!w) return
        pending.delete(msg.id)
        if (msg.ok) w.resolve(msg.value)
        else
          w.reject(
            Object.assign(
              failure(msg.error?.code || 'HOST_FAILED', msg.error?.message || 'Host request failed'),
              msg.error?.cleanupCode && { cleanupCode: msg.error.cleanupCode },
            ),
          )
      },
    })
    const initialising = rpc('init', {
      deferred: !!router.active,
      bookmarked,
      ...(home && { mode: 'home' }),
      workspace: folder,
      desktopHome: app.getPath('userData'),
      expectedDirectoryId: directoryId,
      ...(portable && { runtime: path.join(process.resourcesPath, 'gateway') }),
      session: initial ? values.session : undefined,
      profile: initial ? values['ih-profile'] : undefined,
      verifyNode: values['verify-node'] ?? (process.env.IH_NEO_VERIFY_NODE || undefined),
      model: initial ? values.model : undefined,
      propose: initial && values.propose,
      maxOutputTokens: budget('max-output-tokens'),
      maxToolCalls: budget('max-tool-calls'),
      historyBytes: budget('history-bytes'),
      maxRequestBytes: budget('request-bytes'),
    })
    // The local recovery surface remains available while the worker is starting or disconnected.
    const ready = initialising.then(() => {
      if (!stopped) online = true
    })
    void ready.catch(() => {})
    if (!initial && !home) await ready
    function browser() {
      if (!browsers) {
        browsers = manualBrowser(win, output)
        browsers.select(instance.selectedId)
      }
      return browsers
    }
    let forkClient
    let viewRevision = 0
    let accessDialog
    let selecting = false
    function announceFolders() {
      router.active?.output({ type: 'navigation/changed' })
    }
    async function bookmarkFor(id, create) {
      const { folders, projects } = await rpc('navigation/list', {})
      const folder = folders.find((item) => item.id === id)
      const project = projects.find((item) => item.id === folder?.project)
      if (!folder || (create && project?.primaryFolderId && project.primaryFolderId !== id))
        throw failure('WORKSPACE_UNKNOWN', '專案清單已更新，請重新選擇。')
      const membership = project?.memberships?.find(([key]) => key === id)?.[1]
      return { ...folder, membership }
    }
    function confirmBookmark(before, create) {
      return async () => {
        const after = await bookmarkFor(before.id, create)
        if (
          before.directoryId !== after.directoryId ||
          before.path !== after.path ||
          before.project !== after.project ||
          before.membership !== after.membership
        )
          throw failure('WORKSPACE_CHANGED', '專案清單已更新，請重新選擇。')
      }
    }
    async function chooseWorkspace(kind, params) {
      if (selecting || quitting || closing) return { opened: false }
      selecting = true
      try {
        let requested, bookmark
        if (kind === 'projects/pick-sources') {
          if (
            typeof params?.draft !== 'string' ||
            !/^[\da-f-]{36}$/i.test(params.draft) ||
            Object.keys(params).length !== 1
          )
            throw failure('INVALID_WORKSPACE_ACTION', '請使用資料夾選擇器。')
          const choice = await dialog.showOpenDialog(win, {
            title: text('新增資料夾'),
            buttonLabel: text('新增資料夾'),
            properties: ['openDirectory', 'multiSelections'],
          })
          if (
            choice.canceled ||
            !choice.filePaths.length ||
            quitting ||
            closing ||
            !router.isActive(instance)
          )
            return { opened: false }
          const folders = await Promise.all(
            choice.filePaths.map(async (requested) => {
              const { folder, directoryId } = await verifiedFolder(requested)
              return { workspace: folder, directoryId }
            }),
          )
          if (!router.isActive(instance) || quitting || closing) return { opened: false }
          const sources = await rpc('settings/stage-folders', { draft: params.draft, folders })
          return { opened: true, sources }
        }
        const settings = kind === 'settings/choose-folder'
        const register = kind === 'navigation/register'
        if (kind === 'navigation/choose' || register || (settings && params?.folderId === undefined)) {
          if (Object.keys(params ?? {}).length)
            throw failure('INVALID_WORKSPACE_ACTION', '請使用資料夾選擇器。')
          const label = text(register ? '新增工作區' : settings ? '選擇設定資料夾' : '開啟工作區')
          const choice = await dialog.showOpenDialog(win, {
            title: label,
            buttonLabel: label,
            properties: ['openDirectory'],
          })
          if (choice.canceled || !choice.filePaths[0]) return { opened: false }
          requested = choice.filePaths[0]
        } else {
          bookmark = await bookmarkFor(params?.folderId, params?.create === true)
          requested = bookmark.path
        }
        if (quitting || closing || win.isDestroyed()) return { opened: false }
        if (register || settings) {
          const { folder, directoryId } = await verifiedFolder(requested, bookmark)
          if (quitting || closing || win.isDestroyed()) return { opened: false }
          const target = await rpc(register ? 'settings/register-folder' : 'settings/bind-folder', {
            workspace: folder,
            directoryId,
            folderId: bookmark?.id,
          })
          if (register) announceFolders()
          return { opened: true, ...target }
        }
        if (home) await rpc('home/prepare', {})
        if (quitting || closing || win.isDestroyed() || !router.isActive(instance)) return { opened: false }
        const target = await openWorkspace(requested, home, bookmark)
        return router.propose(instance, target, {
          ...(bookmark && { verify: confirmBookmark(bookmark, params?.create === true) }),
          ...(bookmark && params?.sessionId ? { sessionId: params.sessionId } : {}),
          ...(bookmark && params?.draft === true && { draft: true }),
          create: params?.create === true,
        })
      } catch (cause) {
        if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(cause.code))
          throw failure('WORKSPACE_UNAVAILABLE', '無法開啟這個資料夾，請確認位置及存取權限後再試。')
        throw cause
      } finally {
        selecting = false
      }
    }
    async function handle(event, kind, params) {
      try {
        if (
          event.sender !== win.webContents ||
          event.senderFrame !== win.webContents.mainFrame ||
          event.senderFrame.url !== trustedUrl
        )
          throw failure('INVALID_SENDER', 'Request rejected')
        if (home && !homeRequests.has(kind)) throw failure('WORKSPACE_REQUIRED', '請先開啟工作區。')
        if (home && selecting && (kind === 'settings/change-provider' || kind === 'coding-plans/change'))
          throw failure('WORKSPACE_OPENING', '正在開啟工作區，請稍後再試。')
        if (['open', 'approval/change', 'approval/reset'].includes(kind)) accessDialog?.abort()
        if (kind === 'approval/enable-full') {
          if (
            !online ||
            quitting ||
            stopped ||
            accessDialog ||
            params?.policy !== 'full-access' ||
            typeof params.sessionId !== 'string' ||
            !Number.isSafeInteger(params.selectionVersion)
          )
            throw failure('FULL_ACCESS_UNAVAILABLE', '啟用完整存取權？')
          const selected = viewRevision
          const visit = instance.visit
          const controller = new AbortController()
          accessDialog = controller
          try {
            const { theme, ...policy } = params
            const accepted = await showAccessDialog(
              win,
              {
                folder,
                language,
                labels: nativeLabels[language],
                theme: theme === 'light' ? 'light' : 'dark',
              },
              controller.signal,
            )
            if (
              !accepted ||
              controller.signal.aborted ||
              instance.visit !== visit ||
              !router.isActive(instance) ||
              selected !== viewRevision ||
              !online ||
              quitting ||
              stopped ||
              win.isDestroyed() ||
              event.senderFrame !== win.webContents.mainFrame ||
              event.senderFrame.url !== trustedUrl
            )
              return { ok: true, value: { cancelled: true } }
            return { ok: true, value: await rpc('approval/native-full', policy) }
          } finally {
            accessDialog = null
          }
        }
        if (kind === 'window/state') return { ok: true, value: { maximized: win.isMaximized() } }
        if (kind === 'window/language') {
          if (!Object.hasOwn(nativeLabels, params?.language))
            throw failure('INVALID_LANGUAGE', 'Unknown interface language')
          language = params.language
          return { ok: true, value: language }
        }
        if (kind === 'diagnostics/read' || kind === 'diagnostics/copy' || kind === 'diagnostics/save') {
          const codec = require(path.join(__dirname, '..', 'build', 'diagnostics-main.cjs'))
          if (kind === 'diagnostics/read') {
            let value
            if (!online || stopped || quitting || !params?.sessionId)
              value = { observer: 'unavailable', composer: params?.composer, fault: 'host' }
            else
              try {
                value = await rpc(kind, params, 4000)
              } catch (e) {
                value = {
                  observer: 'unavailable',
                  composer: params?.composer,
                  fault: e?.code === 'HOST_OFFLINE' ? 'host' : 'observer',
                }
              }
            return { ok: true, value: codec.projectSessionDiagnostics(value) }
          }
          if (kind === 'diagnostics/copy') {
            try {
              clipboard.writeText(codec.serializeSessionDiagnostics(params?.report))
              return { ok: true, value: { copied: true } }
            } catch {
              throw failure('DIAGNOSTIC_COPY_FAILED', '未能複製這份診斷。')
            }
          }
          const selected = await dialog.showSaveDialog(win, {
            title: text('儲存會話診斷'),
            buttonLabel: text('儲存'),
            defaultPath: 'I-Harness-session-diagnostics.json',
            filters: [{ name: 'JSON', extensions: ['json'] }],
          })
          if (selected.canceled || !selected.filePath) return { ok: true, value: { saved: false } }
          try {
            await codec.saveDiagnosticFile(selected.filePath, params?.report)
            return { ok: true, value: { saved: true } }
          } catch (e) {
            throw failure(
              'DIAGNOSTIC_SAVE_FAILED',
              e?.code === 'EEXIST' ? '檔案已存在。請選擇新檔名，原檔未變更。' : '未能儲存這份診斷。',
            )
          }
        }
        // The renderer starts these passive requests together on a cold launch.
        // An early model directory miss would disable media and effort until the picker opened.
        if (
          !online &&
          !stopped &&
          !quitting &&
          ((home && kind !== 'window/control') || ['bootstrap', 'list', 'models'].includes(kind))
        )
          await ready
        if (
          ['tests/pick-runtime', 'tests/clear-runtime', 'tests/prepare', 'tests/prepare-other'].includes(kind)
        ) {
          if (!online || quitting) throw failure('HOST_OFFLINE', '桌面執行主機已離線。')
          // Only a native chooser can grant access to another local source or runtime.
          const request = { sessionId: params.sessionId }
          if (kind === 'tests/pick-runtime' || kind === 'tests/clear-runtime') {
            let file = null
            if (kind === 'tests/pick-runtime') {
              const choice = await dialog.showOpenDialog(win, {
                title: text('選擇工作區外的 Linux Node 執行檔'),
                properties: ['openFile'],
              })
              if (choice.canceled || !choice.filePaths[0]) return { ok: true, value: null }
              file = choice.filePaths[0]
            }
            return {
              ok: true,
              value: await rpc('tests/set-runtime', { ...request, file, revision: params.revision }),
            }
          }
          let installRoot = folder
          if (kind === 'tests/prepare-other') {
            const choice = await dialog.showOpenDialog(win, {
              title: text('選擇已安裝 Linux 測試依賴的專案根目錄'),
              properties: ['openDirectory'],
            })
            if (choice.canceled || !choice.filePaths[0]) return { ok: true, value: null }
            installRoot = choice.filePaths[0]
          }
          return {
            ok: true,
            value: await rpc('tests/prepare', { ...request, intent: params.intent, installRoot }),
          }
        }
        if (kind === 'branch') {
          if (
            !safeStorage.isEncryptionAvailable() ||
            (process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text')
          )
            throw failure('FORK_TICKET_STORAGE_UNAVAILABLE', '系統暫時無法保管分支的私人收據。')
          if (!forkClient) {
            const { desktopForkClient } = require('../build/fork-client.cjs')
            const { sessionScope } = await rpc('bootstrap')
            forkClient = desktopForkClient({
              home: app.getPath('userData'),
              scope: sessionScope,
              rpc,
              codec: {
                encode: (s) => safeStorage.encryptString(s),
                decode: (b) => safeStorage.decryptString(b),
              },
            })
          }
          return { ok: true, value: await forkClient(params ?? {}) }
        }
        if (kind === 'workspace/reveal' || kind === 'workspace/copy') {
          if (Object.keys(params ?? {}).length)
            throw failure('INVALID_WORKSPACE_ACTION', '工作區位置由此視窗決定。')
          const current = await stat(folder, { bigint: true })
          if (
            !current.isDirectory() ||
            current.dev !== folderIdentity.dev ||
            current.ino !== folderIdentity.ino ||
            path.relative(folder, await realpath(folder))
          )
            throw failure('WORKSPACE_CHANGED', '工作區位置已變更。')
          if (kind === 'workspace/copy') clipboard.writeText(folder)
          else {
            const message = await shell.openPath(folder)
            if (message) throw failure('WORKSPACE_OPEN_FAILED', message)
          }
          return { ok: true }
        }
        if (typeof kind === 'string' && kind.startsWith('browser/'))
          return { ok: true, value: browser().request(kind, params) }
        if (kind === 'window/control') {
          switch (params?.action) {
            case 'close':
              win.close()
              break
            case 'toggle-maximize':
              if (win.isMaximized()) win.unmaximize()
              else win.maximize()
              break
            case 'minimize':
              win.minimize()
              break
            default:
              throw failure('INVALID_WINDOW_ACTION', 'Unknown window action')
          }
          return { ok: true, value: { maximized: win && !win.isDestroyed() && win.isMaximized() } }
        }
        if (kind === 'delivery/save-original') {
          const query = {
            sessionId: params.sessionId,
            id: params.id,
            path: params.path,
            ...(params.sourceId !== undefined && { sourceId: params.sourceId }),
          }
          const visit = instance.visit
          const encoded = await rpc('delivery/read-original', query)
          const choice = await dialog.showSaveDialog(win, {
            title: text('另存套用前的原檔'),
            defaultPath: path.basename(params.path) + '.before',
          })
          if (choice.canceled || !choice.filePath) return { ok: true, value: { saved: false } }
          if (
            !router.isActive(instance) ||
            instance.visit !== visit ||
            (params.sourceId !== undefined && (await rpc('delivery/read-original', query)) !== encoded)
          )
            throw failure('VIEW_REPLACED', '已切換會話。')
          const tmp = path.join(path.dirname(choice.filePath), '.ih-neo-original-' + randomUUID())
          const file = await open(tmp, 'wx', 0o600)
          let published = false,
            cleanup
          try {
            try {
              await file.writeFile(Buffer.from(encoded, 'base64'))
              await file.sync()
            } finally {
              await file.close()
            }
            await link(tmp, choice.filePath)
            published = true
          } catch (e) {
            throw failure(
              e.code === 'EEXIST' ? 'RECOVERY_DESTINATION_EXISTS' : 'RECOVERY_EXPORT_FAILED',
              e.code === 'EEXIST' ? '這個檔案已存在，請選擇新的檔名。' : '無法在選擇的位置建立原檔副本。',
            )
          } finally {
            try {
              await unlink(tmp)
            } catch (e) {
              if (!published) throw e
              cleanup = 'RECOVERY_TEMP_CLEANUP_FAILED'
            }
          }
          return { ok: true, value: { saved: true, path: choice.filePath, ...(cleanup && { cleanup }) } }
        }
        if (kind === 'search/open') {
          const hit = await rpc('search/resolve', params)
          const bookmark =
            hit.folder.id === instance.scope ? undefined : await bookmarkFor(hit.folder.id, false)
          if (home) await rpc('home/prepare', {})
          const target = await openWorkspace(hit.folder.path, home, hit.folder)
          return {
            ok: true,
            value: {
              accepted: true,
              ...router.propose(instance, target, {
                sessionId: hit.sessionId,
                anchor: hit.anchor,
                ...(bookmark && { verify: confirmBookmark(bookmark, false) }),
              }),
            },
          }
        }
        if (
          kind === 'navigation/choose' ||
          kind === 'navigation/open' ||
          kind === 'navigation/register' ||
          kind === 'projects/pick-sources' ||
          kind === 'settings/choose-folder'
        )
          return { ok: true, value: await chooseWorkspace(kind, params) }
        if (kind === 'coding-plans/open-login') {
          const state = await rpc('coding-plans/read', {})
          if (state.status !== 'pending' || state.login?.url !== 'https://auth.openai.com/codex/device')
            throw failure('SUBSCRIPTION_SIGN_IN_CLOSED', '目前沒有待辦的登入。')
          await shell.openExternal('https://auth.openai.com/codex/device')
          return { ok: true, value: true }
        }
        const allowed = [
          'navigation/list',
          'navigation/sessions',
          'projects/discard',
          'projects/save',
          'settings/unbind',
          'settings/for-folder',
          'settings/projects-edit',
          'settings/prices',
          'settings/model',
          'usage/cache-comparison',
          'usage/configure-comparison',
          'usage/statistics',
          'usage/overview',
          'usage/requests',
          'usage/save-prices',
          'settings/service-profiles',
          'settings/web-search',
          'settings/save-web-search',
          'services/definition-wait',
          'services/definition-wait/set',
          'settings/providers',
          'settings/discover-models',
          'extensions/list',
          'extensions/scripts',
          'extensions/revoke-script',
          'extensions/change',
          'market/list',
          'market/refresh',
          'market/detail',
          'market/preview',
          'market/install',
          'market/installed',
          'market/read-skill',
          'market/remove',
          'automations/list',
          'automations/create',
          'automations/change',
          'coding-plans/read',
          'coding-plans/change',
          'settings/change-provider',
          'settings/save-service-profile',
          'todos',
          'skills/list',
          'skills/open',
          'services/list',
          'services/status',
          'services/save',
          'services/start',
          'services/login-prepare',
          'services/login',
          'services/login-cancel',
          'services/stop',
          'services/call',
          'services/receipt',
          'services/resources',
          'services/read-resource',
          'services/definition',
          'services/calls',
          'related/start',
          'related/page',
          'renames/start',
          'renames/page',
          'renames/apply',
          'renames/observe',
          'references/start',
          'tests/list',
          'commands/preview',
          'commands/approve-plugin',
          'commands/start',
          'commands/output',
          'commands/input',
          'tests/start',
          'tests/forget',
          'tests/runtime',
          'tests/check-runtime',
          'references/projects',
          'references/rescope',
          'references/page',
          'services/location',
          'goal/read',
          'goal-run/read',
          'goal-run/sources',
          'goal-run/start',
          'goal-run/pause',
          'goal/edit',
          'notes/list',
          'notes/read',
          'notes/save',
          'notes/remove',
          'instructions/preview',
          'fork/choices',
          'fork/history',
          'navigation/edit',
          'search/start',
          'search/more',
          'search/cancel',
          'search/close',
          'history/window',
          'approval/decide',
          'approval/change',
          'approval/reset',
          'approval/grants',
          'settings/reviewer',
          'settings/role-models',
          'settings/save-role-model',
          'settings/save-reviewer',
          'approval/revoke',
          'question/answer',
          'question/touch',
          'settings/question-wait',
          'settings/save-question-wait',
          'approval/sessions',
          'bootstrap',
          'models',
          'inspectImages',
          'inputImages',
          'suggestFiles',
          'closeFilePicker',
          'previewFile',
          'files/watch',
          'files/unwatch',
          'source/list',
          'source/open',
          'source/cancel',
          'searchFileText',
          'cancelFileSearch',
          'mode',
          'list',
          'create',
          'open',
          'older',
          'submit',
          'video/return',
          'resumeQueue',
          'outputs/page',
          'outputs/close',
          'relations/page',
          'relations/target',
          'relations/review',
          'context/turn-evidence',
          'context/automatic',
          'context/configure-automatic',
          'context/reconcile',
          'context/restore-automatic',
          'model-work/context',
          'team/list',
          'team/preview',
          'team/preview-model',
          'team/change-model',
          'team/start',
          'team/cancel',
          'team/resume',
          'title/read',
          'title/save',
          'title/suggest',
          'model-display/read',
          'model-work/lookup',
          'model-work/start',
          'model-work/select',
          'model-work/compact',
          'steer',
          'cancelSteer',
          'aside',
          'cancelAside',
          'controlReceipt',
          'job',
          'cancelJob',
          'cancel',
          'acknowledge',
          'diff',
          'review',
          'project/sources',
          'turn/changes',
          'turn/changes-live',
          'rewind/preview',
          'rewind/detail',
          'rewind/apply',
          'coding/preview',
          'coding/detail',
          'coding/apply',
          'delivery/preview',
          'delivery/detail',
          'delivery/confirm',
          'delivery/receipt',
          'delivery/close',
          'terminal/start',
          'terminal/attach',
          'terminal/input',
          'terminal/resize',
          'terminal/detach',
          'terminal/ack',
          'terminal/close',
        ]
        if (!allowed.includes(kind)) throw failure('UNKNOWN_DESKTOP_REQUEST', 'Unknown desktop operation')
        if (!online || quitting) throw failure('HOST_OFFLINE', '桌面執行主機已離線。')
        const revision = kind === 'open' ? ++viewRevision : undefined
        if (kind === 'open' && params.expectedBirth === undefined) browsers?.select(undefined)
        let value
        try {
          value = await rpc(kind, params)
        } finally {
          if (kind === 'open' && pendingReveal && pendingReveal.sequence === params.revealSequence)
            pendingReveal = undefined
        }
        if (kind === 'open' && revision === viewRevision) {
          if (router.isActive(instance)) {
            instance.selectedId = value.sessionId
            if (value.birth) unwritten.delete(value.sessionId)
            else unwritten.add(value.sessionId)
            browsers?.select(value.sessionId)
          }
        }
        if (
          kind === 'navigation/edit' ||
          kind === 'settings/projects-edit' ||
          kind === 'projects/save' ||
          (kind === 'navigation/list' && !home && !announced)
        ) {
          announced = true
          announceFolders()
        }
        if (kind === 'bootstrap') instance.scope = value.sessionScope
        if (kind === 'bootstrap')
          return {
            ok: true,
            value: {
              ...value,
              ...(pendingReveal && { reveal: pendingReveal }),
              build: {
                mode: portable ? 'portable' : 'dev',
                packaged: app.isPackaged,
                installed,
                electron: process.versions.electron,
                node: value.nodeVersion,
                source,
              },
            },
          }
        return { ok: true, value }
      } catch (cause) {
        return {
          ok: false,
          error: {
            code: cause.code || 'DESKTOP_OPERATION_FAILED',
            message: cause.code ? cause.message : '桌面操作失敗。',
            ...(cause.cleanupCode && { cleanupCode: cause.cleanupCode }),
          },
        }
      }
    }
    instance = {
      key,
      home,
      handle,
      output,
      shutdown,
      check: async () => {
        if (!home) await verifiedFolder(folder, { directoryId, path: folder })
      },
      online: () => online && !stopped && !closing && !quitting,
      hasDraftOrigin: (id) => unwritten.has(id),
      enter(create) {
        if (create) pendingReveal = undefined
        void rpc('workspace/activated', {}).catch(() => {})
      },
      settingsChanged(type) {
        void rpc('workspace/settings-changed', { type }).catch(() => {})
      },
      wake() {
        if (!home && instance.visit && online && worker?.connected)
          void rpc('question/wake', {}).catch(() => {})
      },
      register() {
        return rpc('settings/register-folder', { workspace: folder, directoryId }).then(announceFolders)
      },
      leave() {
        accessDialog?.abort()
        viewRevision++
        browsers?.select(undefined)
      },
      reveal(sessionId, anchor, notify = true) {
        pendingReveal = { sessionId, anchor, sequence: ++revealSequence }
        if (notify) output({ type: 'navigation/reveal', target: pendingReveal })
        return pendingReveal
      },
    }
    if (quitting || win.isDestroyed()) throw failure('HOST_CLOSING', '桌面程式正在關閉。')
    router.add(instance)
    return instance
  } catch (error) {
    await shutdown()
    throw error
  }
}

app
  .whenReady()
  .then(async () => {
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, reply) => reply(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    await startRuntime()
    if (quitting) return
    win = createWindow()
    powerMonitor.on('resume', () => {
      for (const item of router.list()) item.wake()
    })
    ipcMain.handle('neo:request', (event, kind, params, visit) => {
      if (
        win.isDestroyed() ||
        event.sender !== win.webContents ||
        event.senderFrame !== win.webContents.mainFrame ||
        event.senderFrame.url !== trustedUrl
      )
        return { ok: false, error: { code: 'INVALID_SENDER', message: 'Request rejected' } }
      if (kind === 'video/return' && params?.workspaceScope) {
        const { workspaceScope, ...reply } = params
        const target = [...router.list()].find((item) => item.visit && item.scope === workspaceScope)
        if (!target) return { ok: false, error: { code: 'VIDEO_READ_CLOSED', message: '影片資料已失效。' } }
        return target.handle(event, kind, reply)
      }
      return router.handle(event, kind, params, visit)
    })
    router.initial(values.workspace ? await openWorkspace(values.workspace, true) : await startHost(homeKey))
    await win.loadFile(entry)
  })
  .catch((cause) => {
    console.error(cause.code || cause.message)
    app.quit()
  })
app.on('before-quit', (event) => {
  if (readyToQuit) return
  if (!quitting && !worker && !opening.size) {
    quitting = true
    readyToQuit = true
    return
  }
  event.preventDefault()
  if (quitting) return
  quitting = true
  void finishRuntime()
    .catch((e) => console.error(e.code ?? 'HOST_SHUTDOWN_FAILED'))
    .finally(() => {
      readyToQuit = true
      app.quit()
    })
})
app.on('window-all-closed', () => app.quit())
