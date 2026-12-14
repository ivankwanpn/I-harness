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
const windows = new Map()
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

async function openWorkspace(requested, initial = false, bookmark, fromHome) {
  const folder = await realpath(requested)
  const identity = await stat(folder, { bigint: true })
  if (quitting || fromHome?.isDestroyed()) throw failure('HOST_CLOSING', '桌面程式正在關閉。')
  const directoryId = createHash('sha256')
    .update(identity.dev + ':' + identity.ino)
    .digest('hex')
  if (
    !identity.isDirectory() ||
    (bookmark && (bookmark.directoryId !== directoryId || path.relative(bookmark.path, folder)))
  )
    throw failure('WORKSPACE_CHANGED', '工作區資料夾已變更，請從「開啟工作區」重新選取。')
  const key = JSON.stringify([process.platform === 'win32' ? folder.toLowerCase() : folder, directoryId])
  if (opening.has(key)) return opening.get(key)
  const existing = [...windows.values()].find((item) => item.key === key)
  if (existing) {
    if (existing.win.isMinimized()) existing.win.restore()
    if (!existing.win.isVisible()) existing.win.show()
    existing.win.focus()
    return existing
  }
  const started = startWindow(key, folder, identity, directoryId, initial, fromHome)
  opening.set(key, started)
  try {
    return await started
  } finally {
    opening.delete(key)
  }
}

async function startWindow(key, folder, folderIdentity, directoryId, initial, fromHome) {
  const home = key === homeKey
  const handoff = fromHome ? Promise.withResolvers() : null
  const failHandoff = () =>
    handoff?.reject(failure('WORKSPACE_UNAVAILABLE', '無法載入工作區，請重新開啟或選擇其他資料夾。'))
  void handoff?.promise.catch(() => {})
  let language = setupLanguage
  const text = (key) => nativeLabels[language]?.[key] ?? key
  let revealSequence = 0,
    pendingReveal
  const pending = new Map()
  let win,
    worker,
    workerExit,
    closing,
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
                worker.send({ kind: 'discard-diagnostic', request: id }, () => {})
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
        worker.send(kind === 'init' ? { id, kind, config: params } : { id, kind, params }, failed)
      } catch (e) {
        failed(e)
      }
    })
  }
  function output(notice) {
    if (win && !win.isDestroyed() && win.webContents.getURL() === trustedUrl)
      win.webContents.send('neo:event', notice)
  }
  function stopHost(error) {
    if (stopped) return
    failHandoff()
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
      const exit = await workerExit
      if (exit && (exit.code !== 0 || exit.signal)) console.error('HOST_EXIT_FAILED', exit)
    })()
    draining.add(closing)
    void closing.finally(() => draining.delete(closing))
    return closing
  }
  try {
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
    worker.on('error', (err) => stopHost(err))
    worker.on('exit', () => stopHost(failure('HOST_OFFLINE', '桌面執行主機已結束。')))
    worker.on('disconnect', () => stopHost(failure('HOST_OFFLINE', '桌面執行主機已斷線。')))
    worker.on('message', (msg) => {
      if (msg?.openMcp) {
        const original = pending.get(msg.openMcp)
        if (!original?.openMcp) return
        original.openMcp = false
        const target = URL.parse(msg.url)
        const reply = (opened) => {
          if (worker?.connected)
            worker.send({ kind: 'mcp/browser-result', request: msg.openMcp, opened }, () => {})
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
    })
    const initialising = rpc('init', {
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
    // A failed first workspace must leave a usable home window to retry from.
    if (fromHome) {
      await ready
      if (!online || quitting || fromHome.isDestroyed()) throw failure('HOST_CLOSING', '桌面程式正在關閉。')
    }
    win = new BrowserWindow({
      title: productTitle,
      width: 1160,
      height: 790,
      ...(fromHome && fromHome.getNormalBounds()),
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
        additionalArguments: [
          '--ih-setup-language=' + setupLanguage,
          ...(home ? ['--ih-home'] : []),
          ...(handoff ? ['--ih-handoff'] : []),
        ],
      },
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.on('page-title-updated', (event) => {
      event.preventDefault()
      win.setTitle(productTitle)
    })
    win.webContents.on('will-navigate', (event) => event.preventDefault())
    win.webContents.on('will-attach-webview', (event) => event.preventDefault())
    const browsers = home ? null : manualBrowser(win, output)
    let forkClient
    let viewRevision = 0
    let accessDialog = false
    let selecting = false
    let firstSelection = home
    async function chooseWorkspace(kind, params) {
      if (selecting || quitting || closing) return { opened: false }
      selecting = true
      try {
        let requested, bookmark
        if (kind === 'navigation/choose') {
          if (Object.keys(params ?? {}).length)
            throw failure('INVALID_WORKSPACE_ACTION', '請使用資料夾選擇器。')
          const choice = await dialog.showOpenDialog(win, {
            title: text('開啟工作區'),
            buttonLabel: text('開啟工作區'),
            properties: ['openDirectory'],
          })
          if (choice.canceled || !choice.filePaths[0]) return { opened: false }
          requested = choice.filePaths[0]
        } else {
          bookmark = await rpc('navigation/resolve', { folderId: params?.folderId })
          requested = bookmark.path
        }
        if (quitting || closing || win.isDestroyed()) return { opened: false }
        const transfer = home && (await rpc('home/prepare', {}))
        if (quitting || closing || win.isDestroyed()) return { opened: false }
        try {
          await openWorkspace(requested, firstSelection, bookmark, home ? win : undefined)
        } catch (cause) {
          if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(cause.code))
            throw failure('WORKSPACE_UNAVAILABLE', '無法開啟這個資料夾，請確認位置及存取權限後再試。')
          throw cause
        }
        firstSelection = false
        // Sign-in can finish while the workspace is still loading. Only keep
        // the originating worker if it still owns a pending device flow.
        if (home && !win.isDestroyed()) {
          const keepHome =
            transfer.pendingLogin &&
            (await rpc('home/prepare', {}).then(
              (status) => status.pendingLogin,
              () => true,
            ))
          if (!keepHome && !win.isDestroyed()) win.close()
        }
        return { opened: true }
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
        if (handoff && kind === 'window/workspace-ready') {
          if (params?.ok === true) handoff.resolve()
          else failHandoff()
          return { ok: true }
        }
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
          accessDialog = true
          try {
            const result = await dialog.showMessageBox(win, {
              type: 'warning',
              title: productTitle,
              message: text('啟用完整存取權？'),
              detail: [
                text('完整存取權只在這個視窗的目前會話生效。'),
                folder,
                text(
                  '代理可以你的系統帳號在本機執行指令、讀寫工作區內外的檔案並使用網路。指令可以直接更改原檔，無法透過復原提案還原。',
                ),
                text(
                  '確認後會重新判斷待核准操作。後續指令和已設定的角色分工無須逐次確認，可能產生費用。切換模式或關窗可撤回後續授權，已啟動的工作可能繼續。',
                ),
              ].join('\n\n'),
              checkboxLabel: text('我了解可能遺失資料或洩露私人資訊。'),
              checkboxChecked: false,
              defaultId: 0,
              cancelId: 0,
              noLink: true,
              buttons: [text('取消'), text('啟用完整存取權')],
            })
            if (
              result.response !== 1 ||
              result.checkboxChecked !== true ||
              selected !== viewRevision ||
              !online ||
              quitting ||
              stopped ||
              win.isDestroyed() ||
              event.senderFrame !== win.webContents.mainFrame ||
              event.senderFrame.url !== trustedUrl
            )
              return { ok: true, value: { cancelled: true } }
            return { ok: true, value: await rpc('approval/native-full', params) }
          } finally {
            accessDialog = false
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
          return { ok: true, value: browsers.request(kind, params) }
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
          const encoded = await rpc('delivery/read-original', {
            sessionId: params.sessionId,
            id: params.id,
            path: params.path,
          })
          const choice = await dialog.showSaveDialog(win, {
            title: text('另存套用前的原檔'),
            defaultPath: path.basename(params.path) + '.before',
          })
          if (choice.canceled || !choice.filePath) return { ok: true, value: { saved: false } }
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
          const target = await openWorkspace(hit.folder.path, false, hit.folder)
          target.reveal(hit.sessionId, hit.anchor)
          return { ok: true, value: { accepted: true } }
        }
        if (kind === 'navigation/choose' || kind === 'navigation/open')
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
          'usage/cache-comparison',
          'usage/configure-comparison',
          'usage/statistics',
          'usage/overview',
          'usage/requests',
          'usage/save-prices',
          'settings/service-profiles',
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
        if (kind === 'open' && params.expectedBirth === undefined) browsers.select(undefined)
        let value
        try {
          value = await rpc(kind, params)
        } finally {
          if (kind === 'open' && pendingReveal && pendingReveal.sequence === params.revealSequence)
            pendingReveal = undefined
        }
        if (kind === 'open' && revision === viewRevision) {
          browsers.select(value.sessionId)
        }
        if (kind === 'navigation/edit' || (kind === 'navigation/list' && !home && !announced)) {
          announced = true
          for (const item of windows.values())
            if (item.win !== win) item.output({ type: 'navigation/changed' })
        }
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
    const webId = win.webContents.id
    const instance = {
      key,
      win,
      handle,
      output,
      shutdown,
      reveal(sessionId, anchor) {
        pendingReveal = { sessionId, anchor, sequence: ++revealSequence }
        output({ type: 'navigation/reveal', target: pendingReveal })
      },
    }
    windows.set(webId, instance)
    const clockResumed = () => {
      if (online && worker?.connected) void rpc('question/wake', {}).catch(() => {})
    }
    if (!home) powerMonitor.on('resume', clockResumed)
    win.once('closed', () => {
      powerMonitor.off('resume', clockResumed)
      windows.delete(webId)
      void shutdown()
    })
    for (const event of ['maximize', 'unmaximize'])
      win.on(event, () => output({ kind: 'window/state', maximized: win.isMaximized() }))
    if (fromHome) {
      // Loading index.html alone does not mean the workspace catalog opened.
      const contents = win.webContents
      const timeout = setTimeout(failHandoff, 60000)
      fromHome.once('closed', failHandoff)
      app.once('before-quit', failHandoff)
      contents.once('render-process-gone', failHandoff)
      contents.once('destroyed', failHandoff)
      try {
        await Promise.all([win.loadFile(entry), handoff.promise])
      } finally {
        clearTimeout(timeout)
        fromHome.off('closed', failHandoff)
        app.off('before-quit', failHandoff)
        contents.off('render-process-gone', failHandoff)
        contents.off('destroyed', failHandoff)
      }
      if (quitting || !online || fromHome.isDestroyed() || win.isDestroyed())
        throw failure('HOST_CLOSING', '桌面程式正在關閉。')
      if (fromHome.isMaximized()) win.maximize()
      win.show()
    } else {
      win.once('ready-to-show', () => win.show())
      await win.loadFile(entry)
    }
    return instance
  } catch (error) {
    if (win && !win.isDestroyed()) win.destroy()
    await shutdown()
    throw error
  }
}

app
  .whenReady()
  .then(async () => {
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, reply) => reply(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    ipcMain.handle('neo:request', (event, kind, params) => {
      const target = windows.get(event.sender.id)
      return target
        ? target.handle(event, kind, params)
        : { ok: false, error: { code: 'INVALID_SENDER', message: 'Request rejected' } }
    })
    if (values.workspace) await openWorkspace(values.workspace, true)
    else await startWindow(homeKey)
  })
  .catch((cause) => {
    console.error(cause.code || cause.message)
    app.quit()
  })
app.on('before-quit', (event) => {
  if (readyToQuit) return
  if (!quitting && !windows.size && !draining.size && !opening.size) {
    quitting = true
    readyToQuit = true
    return
  }
  event.preventDefault()
  if (quitting) return
  quitting = true
  void Promise.allSettled([...opening.values()])
    .then(() => Promise.allSettled([...draining, ...[...windows.values()].map((item) => item.shutdown())]))
    .finally(() => {
      readyToQuit = true
      app.quit()
    })
})
app.on('window-all-closed', () => app.quit())
