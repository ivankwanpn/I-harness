const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  nativeImage,
  clipboard,
  dialog,
  ipcMain,
  session,
  shell,
  safeStorage,
  powerMonitor,
} = require('electron')
const { link, open, opendir, realpath, stat, unlink } = require('node:fs/promises')
const { fork } = require('node:child_process')
const path = require('node:path')
const os = require('node:os')
const { createHash, randomUUID } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { pathToFileURL } = require('node:url')
const { parseArgs } = require('node:util')
const { manualBrowser } = require('./manual-browser.cjs')
const { nativeEditMenu, documentAction } = require('./document-actions.cjs')
const { desktopBackground, restoreWindow } = require('./desktop-background.cjs')
const { showAccessDialog } = require('./access-dialog.cjs')
const { accessConsent } = require('./access-consent.cjs')
const { desktopRequestKinds, homeRequestKinds } = require('./desktop-requests.cjs')
const {
  setWorkspaceCheckHashFactory,
  createWorkspaceCheckConfirmations,
  normalizeWorkspaceCheckRequest,
  workspaceCheckDigest,
  workspaceCheckDialogText,
} = require('./workspace-check-confirm.cjs')
setWorkspaceCheckHashFactory(createHash)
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
    'workspace-checks': { type: 'string' },
    'prepare-update': { type: 'boolean' },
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
let win, worker, workerExit, background
let language = setupLanguage
const opening = new Map()
const draining = new Set()
const homeKey = Symbol('home')
// Native dialogs, file operations and web views are handled before worker dispatch.
// Gate both paths using the window's identity, never a mode supplied by the page.
const homeRequests = new Set(homeRequestKinds)
let quitting = false
let readyToQuit = false
// Lock by Electron userData. Separate development and test profiles remain
// independent. A second launch of this profile must not create another worker.
const prepareUpdate = process.platform === 'win32' && values['prepare-update'] === true
// Forward navigation intent only. Provider settings, permissions and launch
// policies are deliberately private to the instance that started the runtime.
const launchOptions = Object.keys(values).some((key) => !['workspace', 'session'].includes(key))
const primaryInstance = process.platform !== 'win32' || app.requestSingleInstanceLock(
  prepareUpdate ? { prepareUpdate: true, executable: process.execPath } : {
    ...(values.workspace && { workspace: path.resolve(values.workspace) }),
    ...(values.session && { sessionId: values.session }),
    ...(launchOptions && { startupOptions: true }),
  },
)
let readyForNavigation = false
let pendingLaunch
function reopenWindow() {
  if (!quitting) restoreWindow(win)
}
async function reopenWorkspace(data) {
  if (quitting) return
  if (!readyForNavigation) {
    if (!pendingLaunch || data?.workspace || data?.startupOptions) pendingLaunch = data
    return
  }
  reopenWindow()
  if (!data?.workspace && !data?.startupOptions && !data?.sessionId) return
  const origin = router.active
  const issue = (message) => origin.output({ type: 'navigation/launch-error', message })
  if (data.startupOptions || !data.workspace) {
    issue('已返回現有視窗。要套用其他啟動選項，請先從系統匣結束程式。')
    return
  }
  if (typeof data.workspace !== 'string' || !path.isAbsolute(data.workspace) ||
      (data.sessionId !== undefined && (typeof data.sessionId !== 'string' || !data.sessionId.trim()))) return
  try {
    const result = await origin.reopen(data.workspace, data.sessionId)
    if (!result.opened) throw failure('WORKSPACE_BUSY', '請等目前的工作區切換完成。')
    if (result.workspaceTicket)
      win.webContents.send('neo:reopen-workspace', result.workspaceTicket, origin.visit)
  } catch {
    if (!quitting && router.isActive(origin)) issue('無法開啟指定的工作區或對話，已保留目前的工作位置。')
  }
}
if (primaryInstance && process.platform === 'win32') {
  app.on('second-instance', (_event, _argv, _cwd, data) => {
    if (!data?.prepareUpdate) return void reopenWorkspace(data)
    // Setup can only request an orderly exit of its own idle installation.
    // Other copies sharing this desktop profile are left alone.
    if (!portable || !installed || !background || quitting || typeof data.executable !== 'string' ||
        path.relative(data.executable, process.execPath) !== '') return
    if (background.busy() || !win?.isEnabled()) return reopenWindow()
    app.quit()
  })
  app.on('activate', reopenWindow)
}
const mainLifetime = new AbortController()
async function confirmWorkspaceCheckInMain(details, { signal }) {
  if (quitting || !win || win.isDestroyed()) return false
  const view = workspaceCheckDialogText(details)
  const result = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Deny', 'Allow once'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: view.title,
    message: view.message,
    detail: view.detail,
  })
  return !signal.aborted && !quitting && !win.isDestroyed() && result.response === 1
}
const workspaceConfirmations = createWorkspaceCheckConfirmations({
  confirm: confirmWorkspaceCheckInMain,
  lifetime: mainLifetime.signal,
  timeoutMs: 120_000,
})
let operatorWorkspaceChecksLoaded = false
let operatorWorkspaceChecksValue
/** Trusted startup-only operator config. Renderer params/events never reach this loader. */
function operatorWorkspaceChecksConfig() {
  if (operatorWorkspaceChecksLoaded) return operatorWorkspaceChecksValue
  const file = values['workspace-checks'] ?? process.env.IH_NEO_DESKTOP_WORKSPACE_CHECKS_FILE
  if (file === undefined) return undefined
  if (typeof file !== 'string' || !path.isAbsolute(file))
    throw Error('Workspace checks config must be an explicit absolute JSON file path.')
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw Error('Workspace checks config must be a JSON object.')
  for (const key of Object.keys(parsed))
    if (!['checks', 'roles', 'node', 'limits', 'acknowledgeUnconfinedPreview'].includes(key))
      throw Error(`Unknown workspace checks config field: ${key}`)
  if (parsed.acknowledgeUnconfinedPreview !== true)
    throw Error(
      'Workspace checks require acknowledgeUnconfinedPreview:true because configured checks execute unconfined code as the host user.',
    )
  operatorWorkspaceChecksValue = parsed
  operatorWorkspaceChecksLoaded = true
  return operatorWorkspaceChecksValue
}
function budget(key) {
  if (values[key] === undefined) return
  const value = Number(values[key])
  if (!Number.isSafeInteger(value) || value < 1) throw Error('Invalid --' + key)
  return value
}

// Convert an explicit file selection to a name only. All later reads still
// go through normal workspace tools and their directory/revision checks.
function relativeReference(folder, file) {
  if (!folder || typeof file !== 'string' || !path.isAbsolute(file)) return null
  const relative = path.relative(folder, file)
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
    return null
  return relative.split(path.sep).join('/')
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
async function openWorkspace(requested, initial = false, bookmark, expected = bookmark) {
  const { folder, identity, directoryId } = await verifiedFolder(requested, expected)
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
  workspaceConfirmations.cancelAll('window-closed')
  mainLifetime.abort()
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
    backgroundColor: '#100f0e',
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
  win.webContents.on('context-menu', (event, params) => {
    if (win.isDestroyed() || win.webContents.getURL() !== trustedUrl ||
        (params.frame && params.frame !== win.webContents.mainFrame)) return
    const items = nativeEditMenu(params, key => nativeLabels[language]?.[key] ?? key)
    if (!items.length) return
    event.preventDefault()
    Menu.buildFromTemplate(items).popup({ window: win })
  })
  win.on('page-title-updated', (event) => {
    event.preventDefault()
    win.setTitle(productTitle)
  })
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.webContents.on('will-attach-webview', (event) => event.preventDefault())
  for (const event of ['maximize', 'unmaximize'])
    win.on(event, () => router.active?.output({ kind: 'window/state', maximized: win.isMaximized() }))
  win.webContents.on('render-process-gone', () => {
    router.active?.forgetComputerUse?.()
    void router.cancel()
  })
  win.on('closed', () => {
    workspaceConfirmations.cancelAll('window-closed')
  })
  win.webContents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) {
      readyForNavigation = false
      router.active?.forgetComputerUse?.()
      void router.cancel()
    }
  })
  win.once('ready-to-show', () => win.show())
  return win
}
async function startHost(key, folder, folderIdentity, directoryId, initial = false, bookmarked = false) {
  const home = key === homeKey
  const consent = accessConsent(app.getPath('userData'), key, safeStorage)
  const changingGrants = new Set()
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
    background?.observe(channel, notice)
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
      ((fact && ['input/admitted', 'turn/start', 'turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(fact.type)) ||
        notice.type === 'title/changed' ||
        notice.type === 'disconnected' ||
        notice.type === 'approval/pending' ||
        notice.type === 'computer-use/pending' ||
        notice.type === 'question/pending')
    ) {
      // Keep the other workspace's sequence separate from the foreground
      // transcript. Never forward prompts, answers or approval handles.
      router.active?.output({
        type: 'navigation/activity',
        folderId: instance.scope,
        sessionId: notice.sessionId,
        birth: notice.birth,
        sourceSequence: notice.sequence,
        event: fact?.type ?? notice.type,
        ...(fact && { revision: notice.record.revision }),
        ...(fact?.type === 'turn/end' && !fact.answer && !notice.record.changeRevision &&
          !notice.record.goalReplyMissing && { silent: true }),
        ...(notice.type.endsWith('/pending') && { waiting: notice.waiting ?? !!notice.item }),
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
    const pendingCheck = workspaceConfirmations.pendingFor(channel)
    workspaceConfirmations.cancelOwner(channel, 'host-stopped')
    if (pendingCheck)
      try {
        send({
          kind: 'workspace-check/cancel',
          params: {
            requestId: pendingCheck.requestId,
            sessionId: pendingCheck.sessionId,
            birth: pendingCheck.birth,
            visit: pendingCheck.visit,
            checkDigest: pendingCheck.checkDigest,
            reason: 'host-stopped',
          },
        }, () => {})
      } catch {
        /* Worker already exited. */
      }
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
  async function cancelWorkspaceChecksForView(reason) {
    const pendingCheck = workspaceConfirmations.pendingFor(channel)
    if (!pendingCheck) return
    workspaceConfirmations.cancelOwner(channel, reason)
    try {
      await rpc('workspace-check/cancel', {
        requestId: pendingCheck.requestId,
        sessionId: pendingCheck.sessionId,
        birth: pendingCheck.birth,
        visit: pendingCheck.visit,
        checkDigest: pendingCheck.checkDigest,
        reason,
      })
    } catch {
      /* The host may already have cancelled or completed this request. */
    }
  }
  async function handleWorkspaceCheckNotice(event) {
    if (event.type === 'workspace-check/cancelled') {
      workspaceConfirmations.cancel(
        event.requestId,
        { owner: channel, sessionId: event.sessionId, birth: event.birth },
        'host-cancelled',
      )
      return
    }
    if (event.type !== 'workspace-check/pending') return
    if (
      quitting ||
      stopped ||
      !instance ||
      !router.isActive(instance) ||
      !win ||
      win.isDestroyed() ||
      win.webContents.getURL() !== trustedUrl
    ) {
      try {
        await rpc('workspace-check/cancel', {
          requestId: event.requestId,
          sessionId: event.sessionId,
          birth: event.birth,
          visit: instance?.visit,
          reason: 'inactive-view',
        })
      } catch {
        /* Already stale. */
      }
      return
    }
    const visit = instance.visit
    let pending
    try {
      // Fetch the exact host-side pending request. The notice carries only ids; never trust or
      // display renderer/model/event-supplied argv/cwd/timeout text.
      pending = await rpc('workspace-check/pending', {
        requestId: event.requestId,
        sessionId: event.sessionId,
        birth: event.birth,
        visit,
      })
      if (
        !pending ||
        pending.requestId !== event.requestId ||
        pending.sessionId !== event.sessionId ||
        pending.birth !== event.birth ||
        pending.visit !== visit
      )
        throw failure('WORKSPACE_CHECK_STALE', 'The workspace check request is no longer current.')
      const details = normalizeWorkspaceCheckRequest(pending.request)
      const checkDigest = workspaceCheckDigest(details)
      if (checkDigest !== pending.checkDigest)
        throw failure('WORKSPACE_CHECK_STALE', 'The workspace check request digest does not match.')
      const decided = await workspaceConfirmations.request({
        owner: channel,
        visit,
        sessionId: pending.sessionId,
        birth: pending.birth,
        requestId: pending.requestId,
        details,
        isCurrent: (binding) =>
          !quitting &&
          !stopped &&
          router.isActive(instance) &&
          instance.visit === visit &&
          binding.owner === channel &&
          binding.visit === visit &&
          !win.isDestroyed() &&
          win.webContents.getURL() === trustedUrl,
      })
      if (decided.approved && decided.grant) {
        // One-shot main grant: the host independently checks pending id, session, birth, main
        // visit, digest and its own current view, then consumes the pending entry before allowing
        // the runner to spawn. A failed answer is never retried or remembered.
        await rpc('workspace-check/confirm', { ...decided.grant, decision: 'allow' })
      } else if (decided.code === 'denied') {
        await rpc('workspace-check/confirm', {
          requestId: pending.requestId,
          sessionId: pending.sessionId,
          birth: pending.birth,
          visit,
          checkDigest: pending.checkDigest,
          decision: 'deny',
        })
      } else {
        await rpc('workspace-check/cancel', {
          requestId: pending.requestId,
          sessionId: pending.sessionId,
          birth: pending.birth,
          visit,
          checkDigest: pending.checkDigest,
          reason: decided.code ?? 'cancelled',
        })
      }
    } catch {
      workspaceConfirmations.cancel(
        event.requestId,
        { owner: channel, sessionId: event.sessionId, birth: event.birth },
        'main-error',
      )
      try {
        await rpc('workspace-check/cancel', {
          requestId: event.requestId,
          sessionId: event.sessionId,
          birth: event.birth,
          ...(pending && { checkDigest: pending.checkDigest }),
          visit,
          reason: 'main-error',
        })
      } catch {
        /* Fail closed; never replay a decision. */
      }
    }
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
            msg.event.type === 'workspace-check/pending' ||
            msg.event.type === 'workspace-check/cancelled'
          ) {
            void handleWorkspaceCheckNotice(msg.event)
            return
          }
          if (
            msg.event.type === 'models/changed' ||
            (msg.event.settingsWorkspace && (msg.event.type === 'question-wait/changed' ||
              (msg.event.type === 'extensions/changed' &&
                ['computer-use', 'computer-use-control'].includes(msg.event.bundleId))))
          ) {
            for (const item of router.list()) {
              if (item.home || !item.online() || (item === instance && !msg.event.settingsWorkspace)) continue
              if (item === instance && msg.event.type === 'extensions/changed') continue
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
    const operatorWorkspaceChecks = home ? undefined : operatorWorkspaceChecksConfig()
    const initialising = rpc('init', {
      deferred: !!router.active,
      bookmarked,
      ...(home && { mode: 'home' }),
      workspace: folder,
      desktopHome: app.getPath('userData'),
      expectedDirectoryId: directoryId,
      session: initial ? (values.session ?? (values.propose ? 'main' : undefined)) : undefined,
      profile: initial ? values['ih-profile'] : undefined,
      verifyNode: values['verify-node'] ?? (process.env.IH_NEO_VERIFY_NODE || undefined),
      model: initial ? values.model : undefined,
      propose: initial && values.propose,
      maxOutputTokens: budget('max-output-tokens'),
      maxToolCalls: budget('max-tool-calls'),
      historyBytes: budget('history-bytes'),
      maxRequestBytes: budget('request-bytes'),
      ...(operatorWorkspaceChecks !== undefined && { workspaceChecks: operatorWorkspaceChecks }),
    })
    // The local recovery surface remains available while the worker is starting or disconnected.
    const ready = initialising.then(() => {
      if (!stopped) online = true
    })
    void ready.catch(() => {})
    if (!initial && !home) await ready
    function browser() {
      if (!browsers) {
        browsers = manualBrowser(win, output, text)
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
    function confirmBookmark(before, create, returning) {
      return async () => {
        const after = await bookmarkFor(before.id, create)
        if (
          before.directoryId !== after.directoryId ||
          before.path !== after.path ||
          before.project !== after.project ||
          before.membership !== after.membership ||
          (returning && (returning.from !== viewRevision ||
            after.archived?.some(s => s.id === returning.sessionId && s.birth === returning.expectedBirth)))
        )
          throw failure('WORKSPACE_CHANGED', '專案清單已更新，請重新選擇。')
      }
    }
    async function chooseWorkspace(kind, params) {
      if (selecting || quitting || closing) return { opened: false }
      selecting = true
      try {
        let requested, bookmark
        const returning = kind === 'navigation/open' && params?.expectedBirth !== undefined
          ? { from: viewRevision, sessionId: params.sessionId, expectedBirth: params.expectedBirth } : null
        if (returning && (params.create || typeof params.sessionId !== 'string' || !params.sessionId ||
            (params.expectedBirth === null ? params.draft !== true :
              params.draft || typeof params.expectedBirth !== 'string' || !/^[a-f0-9]{64}$/.test(params.expectedBirth))))
          throw failure('INVALID_WORKSPACE_ACTION', '無法讀取這一頁，請重新選擇對話。')
        if (kind === 'navigation/worktree') {
          const selected = viewRevision
          if (params?.sessionId !== instance.selectedId || !params?.digest)
            throw failure('WORKTREE_CHANGED', '工作位置或 Git 狀態已變更，請重新核對。')
          // The active worker, never renderer input, supplies a physical folder
          // and its identity. Reuse ordinary workspace navigation from here.
          const created = await rpc('worktree/create', params)
          if (quitting || closing || win.isDestroyed() || !router.isActive(instance) || selected !== viewRevision)
            return { opened: false, created: true }
          try {
            const target = await openWorkspace(created.path, false, undefined, created)
            if (!router.isActive(instance) || selected !== viewRevision) return { opened: false, created: true }
            return await router.propose(instance, target, { create: true })
          } catch {
            throw failure('WORKTREE_OPEN_FAILED', '工作樹已建立。請從「開啟工作區」選取下方位置。')
          }
        }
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
        const relaunch = kind === 'navigation/relaunch'
        if (relaunch) requested = params.workspace
        else if (kind === 'navigation/choose' || register || (settings && params?.folderId === undefined)) {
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
        const target = await openWorkspace(requested, home && !relaunch, bookmark)
        if (relaunch && target === instance && params.sessionId) {
          const { sessions } = await rpc('list', { withIssues: true })
          if (!sessions.some((s) => s.id === params.sessionId)) return { opened: false }
        }
        return router.propose(instance, target, {
          ...(bookmark && { verify: confirmBookmark(bookmark, params?.create === true, returning) }),
          ...(returning && { expectedBirth: returning.expectedBirth }),
          ...((bookmark || relaunch) && params?.sessionId ? { sessionId: params.sessionId } : {}),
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
        if (['open', 'navigation/open', 'navigation/worktree', 'search/open'].includes(kind))
          await cancelWorkspaceChecksForView('view-replaced')
        if (home && !homeRequests.has(kind)) throw failure('WORKSPACE_REQUIRED', '請先開啟工作區。')
        if (home && selecting && (kind === 'settings/change-provider' || kind === 'coding-plans/change'))
          throw failure('WORKSPACE_OPENING', '正在開啟工作區，請稍後再試。')
        if (['open', 'side/open', 'side/leave', 'approval/change', 'approval/reset'].includes(kind)) accessDialog?.abort()
        if (['approval/reset', 'approval/change'].includes(kind) && params?.policy !== 'full-access') {
          // Change the live policy even when the old encrypted receipt is
          // locked. If the worker rejects a stale change, do not erase the
          // newer selection. Block reactivation while the change is pending.
          const id = params?.sessionId
          if (changingGrants.has(id)) throw failure('APPROVAL_REVISION_CONFLICT', text('核准方式已變更，請重新核對。'))
          changingGrants.add(id)
          try {
            const value = await rpc(kind, params)
            try {
              consent.forget(instance.scope, id, params?.birth)
            } catch {
              return { ok: true, value: { ...(typeof value === 'object' ? value : { cleared: value }), revokeNotSaved: true } }
            }
            return { ok: true, value }
          } finally {
            changingGrants.delete(id)
          }
        }
        if (kind === 'approval/enable-full') {
          if (
            !online ||
            quitting ||
            stopped ||
            accessDialog ||
            changingGrants.has(params?.sessionId) ||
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
            const { theme, restore, ...policy } = params
            const generation = consent.generation(policy.sessionId)
            const previous = restore === true && policy.inputId === undefined &&
              consent.confirmed(instance.scope, policy.sessionId, policy.birth)
            const accepted = previous || await showAccessDialog(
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
            const result = await rpc('approval/native-full', policy)
            if (!previous && result.policy === 'full-access' && !controller.signal.aborted) {
              const saved = consent.remember(instance.scope, policy.sessionId, result.birth ?? policy.birth, generation)
              if (!saved) return { ok: true, value: { ...result, consentSaved: false } }
            }
            return { ok: true, value: result }
          } finally {
            accessDialog = null
          }
        }
        if (kind === 'window/state') return { ok: true, value: { maximized: win.isMaximized() } }
        if (kind === 'window/copy-text') {
          if (typeof params?.text !== 'string') throw failure('INVALID_CLIPBOARD_TEXT', 'Expected plain text')
          try {
            await clipboard.writeText(params.text)
            return { ok: true }
          } catch {
            throw failure('CLIPBOARD_WRITE_FAILED', text('剪貼簿不可用'))
          }
        }
        if (kind === 'window/background') {
          if (!Object.keys(params ?? {}).length) return { ok: true, value: background.read() }
          try {
            return { ok: true, value: background.change(params) }
          } catch {
            throw failure('WINDOW_SETTING_FAILED', text('無法儲存視窗設定，已保留原本的選擇。'))
          }
        }
        if (kind === 'window/language') {
          if (!Object.hasOwn(nativeLabels, params?.language))
            throw failure('INVALID_LANGUAGE', 'Unknown interface language')
          language = params.language
          background?.relabel()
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
        // A cold worker must not look like a failed model directory or consent queue.
        if (
          !online &&
          !stopped &&
          !quitting &&
          ((home && kind !== 'window/control') || ['bootstrap', 'list', 'models', 'computer-use/pending'].includes(kind))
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
        if (kind === 'composer/workspace-path') {
          return { ok: true, value: relativeReference(folder, params?.file) }
        }
        if (kind === 'composer/choose-folder') {
          const choice = await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
          if (choice.canceled || !choice.filePaths.length || !router.isActive(instance))
            return { ok: true, value: null }
          const directory = choice.filePaths[0]
          const local = relativeReference(folder, directory)
          if (local) return { ok: true, value: { path: local + '/' } }
          const names = []
          for await (const entry of await opendir(directory)) {
            names.push(entry.name + (entry.isDirectory() ? '/' : ''))
            if (names.length === 129) break
          }
          return { ok: true, value: { name: path.basename(directory) || path.parse(directory).root, names } }
        }
        if (kind === 'navigation/reveal' || kind === 'navigation/copy') {
          const bookmark = await bookmarkFor(params?.folderId, false)
          const { folder: target } = await verifiedFolder(bookmark.path, bookmark)
          await confirmBookmark(bookmark, false)()
          if (kind === 'navigation/copy') clipboard.writeText(target)
          else {
            const message = await shell.openPath(target)
            if (message) throw failure('WORKSPACE_OPEN_FAILED', message)
          }
          return { ok: true }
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
        if (kind === 'workspace/choose-document') {
          const view = viewRevision
          const current = () => !!params?.sessionId && params.sessionId === instance.selectedId && view === viewRevision &&
            !closing && !selecting && !quitting && !win.isDestroyed() && router.isActive(instance)
          if (!current()) return { ok: true, value: null }
          const picked = await dialog.showOpenDialog(win, {
            title: text('開啟工作區檔案'), properties: ['openFile'], defaultPath: folder,
          })
          if (!current() || picked.canceled || !picked.filePaths.length) return { ok: true, value: null }
          const name = relativeReference(folder, picked.filePaths[0])
          if (!name) throw failure('WORKSPACE_PATH_DENIED', text('請選擇目前工作區內的檔案。'))
          await rpc('workspace/item', { sessionId: params.sessionId, kind: 'file', path: name })
          return { ok: true, value: current() ? { path: name } : null }
        }
        if (['workspace/show-item', 'workspace/open-document', 'workspace/copy-item', 'window/open-url'].includes(kind)) {
          const view = viewRevision
          await documentAction(kind, params, {
            shell, clipboard, text,
            resolve: item => rpc('workspace/item', item),
            relative: item => relativeReference(folder, item),
            check() {
              if (!params?.sessionId || params.sessionId !== instance.selectedId || view !== viewRevision ||
                  closing || quitting || win.isDestroyed() || !router.isActive(instance))
                throw failure('VIEW_REPLACED', text('檔案所在的會話已變更。'))
            },
          })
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
          kind === 'navigation/worktree' ||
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
        const allowed = desktopRequestKinds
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
      // This path is not exposed to renderer IPC. The installed app may be
      // invoked with an explicit workspace while the first window is hidden.
      reopen: (workspace, sessionId) => chooseWorkspace('navigation/relaunch', { workspace, sessionId }),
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
      forgetComputerUse() {
        if (!home) void rpc('workspace/forget-computer-use', {}).catch(() => {})
      },
      leave() {
        accessDialog?.abort()
        if (!home) void rpc('workspace/deactivated', {}).catch(() => {})
        const pendingCheck = workspaceConfirmations.pendingFor(channel)
        workspaceConfirmations.cancelOwner(channel, 'view-replaced')
        if (pendingCheck)
          void rpc('workspace-check/cancel', {
            requestId: pendingCheck.requestId,
            sessionId: pendingCheck.sessionId,
            birth: pendingCheck.birth,
            visit: pendingCheck.visit,
            checkDigest: pendingCheck.checkDigest,
            reason: 'view-replaced',
          }).catch(() => {})
        viewRevision++
        browsers?.select(undefined)
      },
      reveal(sessionId, anchor, notify = true, expectedBirth) {
        pendingReveal = { sessionId, anchor, sequence: ++revealSequence, ...(expectedBirth && { expectedBirth }) }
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
    if (!primaryInstance || prepareUpdate) return app.quit()
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, reply) => reply(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    await startRuntime()
    if (quitting) return
    win = createWindow()
    background = desktopBackground({
      app, win, Tray, Menu, nativeImage, platform: process.platform,
      title: productTitle, text: (key) => nativeLabels[language]?.[key] ?? key,
      quitting: () => quitting || readyToQuit,
      log: (code) => console.warn(code),
    })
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
      // The renderer subscribes to workspace changes before requesting its
      // first location. A loaded HTML file alone is not a ready listener.
      if (kind === 'window/location' && !readyForNavigation) {
        readyForNavigation = true
        if (pendingLaunch) {
          const launch = pendingLaunch
          pendingLaunch = undefined
          setImmediate(() => void reopenWorkspace(launch))
        }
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
