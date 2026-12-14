const { WebContentsView, session } = require('electron')
const { randomUUID } = require('node:crypto')

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const fail = (code, message) => Object.assign(new Error(message), { code })
function address(raw) {
  if (typeof raw !== 'string') return
  try {
    const url = new URL(raw)
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href
  } catch {}
}

/** Native guest contents get their own renderer, session and navigation history. Only the workbench sends commands. */
exports.manualBrowser = function manualBrowser(win, emit) {
  const tabs = new Map(),
    partitions = new Map()
  let selected,
    visible,
    mounted,
    closed = false
  function hide() {
    if (visible) {
      visible.view.setVisible(false)
      visible = undefined
    }
  }
  function destroy(tab) {
    if (visible === tab) hide()
    tabs.delete(tab.id)
    if (!tab.view) return
    if (!win.isDestroyed()) win.contentView.removeChildView(tab.view)
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close({ waitForBeforeUnload: false })
  }
  function state(tab) {
    const wc = tab.view?.webContents
    return {
      id: tab.id,
      url: address(wc?.getURL()) || tab.requested || '',
      title: wc?.getTitle() ?? '',
      loading: wc?.isLoading() ?? false,
      canBack: wc?.navigationHistory.canGoBack() ?? false,
      canForward: wc?.navigationHistory.canGoForward() ?? false,
      error: tab.error ?? null,
    }
  }
  function publish(tab) {
    if (!closed && tabs.get(tab.id) === tab && !tab.view?.webContents.isDestroyed())
      emit({ type: 'browser/state', sessionId: tab.sessionId, id: tab.id, state: state(tab) })
  }
  function createGuest(tab) {
    const { sessionId, id } = tab
    let partition = partitions.get(sessionId)
    if (!partition) {
      partition = session.fromPartition('neo-manual-browser-' + randomUUID())
      partition.setPermissionRequestHandler((_contents, _permission, done) => done(false))
      partition.setPermissionCheckHandler(() => false)
      partition.on('will-download', (event) => event.preventDefault())
      partitions.set(sessionId, partition)
    }
    const view = new WebContentsView({
      webPreferences: {
        session: partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
      },
    })
    view.setVisible(false)
    win.contentView.addChildView(view)
    tab.view = view
    const wc = view.webContents
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-attach-webview', (event) => event.preventDefault())
    for (const name of ['will-navigate', 'will-redirect'])
      wc.on(name, (event, legacyUrl) => {
        if (!address(event.url ?? legacyUrl)) {
          event.preventDefault()
          tab.error = '僅支援 HTTP 或 HTTPS 網頁。'
          publish(tab)
        }
      })
    wc.on('did-start-navigation', (event) => {
      if (event.isMainFrame) {
        tab.error = undefined
        publish(tab)
      }
    })
    for (const event of [
      'did-navigate',
      'did-navigate-in-page',
      'did-start-loading',
      'did-stop-loading',
      'page-title-updated',
    ])
      wc.on(event, () => publish(tab))
    wc.on('did-fail-load', (_e, code, reason, _url, main) => {
      if (main && code !== -3) {
        tab.error = reason
        publish(tab)
      }
    })
    wc.on('render-process-gone', () => {
      tab.error = '網頁程序已結束，可重新載入。'
      publish(tab)
    })
    wc.on('before-input-event', (event, input) => {
      if (
        visible !== tab ||
        input.type !== 'keyDown' ||
        input.isAutoRepeat ||
        input.alt ||
        !(input.control || input.meta)
      )
        return
      const key = input.key.toLowerCase()
      const action =
        key === 't' ? (input.shift ? 'reopen' : 'new') : key === 'w' && !input.shift ? 'close' : undefined
      if (action) {
        event.preventDefault()
        emit({ type: 'browser/shortcut', sessionId, id, action })
      }
    })
    return wc
  }
  function request(kind, p) {
    if (closed || !uuid.test(p.id) || typeof p.sessionId !== 'string')
      throw fail('BROWSER_UNAVAILABLE', '瀏覽器分頁無法使用。')
    let tab = tabs.get(p.id)
    if (tab && tab.sessionId !== p.sessionId) throw fail('BROWSER_UNAVAILABLE', '瀏覽器分頁無法使用。')
    if (kind === 'browser/hide' || kind === 'browser/detach') {
      if (mounted?.id === p.id && mounted.mount === p.mount) {
        hide()
        if (kind === 'browser/detach') mounted = undefined
      }
      return
    }
    if (kind === 'browser/close') {
      if (tab) {
        const previous = state(tab)
        destroy(tab)
        return { url: previous.url, title: previous.title }
      }
      return null
    }
    if (selected !== p.sessionId) throw fail('VIEW_REPLACED', '請先開啟瀏覽器所在的會話。')
    if (kind === 'browser/attach') {
      if (!uuid.test(p.mount)) throw fail('BROWSER_UNAVAILABLE', '瀏覽器分頁無法使用。')
      hide()
      mounted = { id: p.id, mount: p.mount }
      if (tab) publish(tab)
      return tab ? state(tab) : null
    }
    if (kind === 'browser/state') return tab ? state(tab) : null
    if (kind === 'browser/start') {
      if (!tab) {
        tab = { sessionId: selected, id: p.id, epoch: 0 }
        tabs.set(p.id, tab)
      }
      return state(tab)
    }
    if (!tab) throw fail('BROWSER_UNAVAILABLE', '瀏覽器分頁無法使用。')
    const wc = tab.view?.webContents
    if (kind === 'browser/show') {
      const b = p.bounds,
        zoom = win.webContents.getZoomFactor(),
        [width, height] = win.getContentSize()
      if (!wc || mounted?.id !== p.id || mounted.mount !== p.mount) return
      if (!b || ![b.x, b.y, b.width, b.height].every(Number.isFinite))
        throw fail('INVALID_BROWSER_BOUNDS', '瀏覽器位置無效。')
      const x = Math.max(0, Math.round(b.x * zoom)),
        y = Math.max(0, Math.round(b.y * zoom))
      const w = Math.min(width - x, Math.round(b.width * zoom)),
        h = Math.min(height - y, Math.round(b.height * zoom))
      if (w < 1 || h < 1) {
        if (visible === tab) hide()
        return
      }
      if (visible !== tab) hide()
      // The native child paints above the renderer, outside its CSS overflow clip.
      tab.view.setBorderRadius(Math.round(10 * zoom))
      tab.view.setBounds({ x, y, width: w, height: h })
      tab.view.setVisible(true)
      visible = tab
      return
    }
    if (kind === 'browser/navigate') {
      const url = address(p.url)
      if (!url) throw fail('INVALID_BROWSER_URL', '請輸入完整的 HTTP 或 HTTPS 網址。')
      const guest = wc ?? createGuest(tab)
      const epoch = ++tab.epoch
      tab.requested = url
      tab.error = undefined
      void guest.loadURL(url).catch((e) => {
        if (epoch === tab.epoch && e.code !== 'ERR_ABORTED') {
          tab.error = e.code || '網頁無法載入。'
          publish(tab)
        }
      })
    } else if (kind === 'browser/back') {
      if (wc?.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
    } else if (kind === 'browser/forward') {
      if (wc?.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
    } else if (kind === 'browser/reload') {
      tab.error = undefined
      wc?.reload()
    } else if (kind === 'browser/stop') wc?.stop()
    else throw fail('UNKNOWN_BROWSER_ACTION', '未知的瀏覽器操作。')
    return state(tab)
  }
  function close() {
    if (closed) return
    closed = true
    hide()
    for (const tab of tabs.values()) destroy(tab)
    partitions.clear()
  }
  // Detach every native guest while the parent content view still exists.
  win.once('close', close)
  win.once('closed', close)
  win.webContents.on('render-process-gone', () => {
    hide()
    mounted = undefined
    selected = undefined
  })
  win.webContents.on('did-start-navigation', (event) => {
    if (event.isMainFrame) {
      hide()
      mounted = undefined
      selected = undefined
    }
  })
  return {
    request,
    select(id) {
      hide()
      mounted = undefined
      selected = id
    },
    close,
  }
}
