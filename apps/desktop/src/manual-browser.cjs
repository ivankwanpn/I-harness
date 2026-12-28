const { WebContentsView, session, Menu, clipboard } = require('electron')
const { randomUUID } = require('node:crypto')

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const fail = (code, message) => Object.assign(new Error(message), { code })
// Only the address field accepts shorthand. Links, redirects and page actions
// must already name an HTTP(S) destination.
function address(raw, typed = false) {
  if (typeof raw !== 'string' || /[\u0000-\u001f\u007f\\]/.test(raw)) return
  const value = raw.trim()
  try {
    let target = value
    if (!/^https?:\/\/[^/?#]/i.test(value)) {
      if (!typed || !value || /^[/?#]|^[^/?#]+:\/\//.test(value)) return
      const host = new URL('http://' + value).hostname
      const local = host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' ||
        host === '0.0.0.0' || /^127(\.\d+){3}$/.test(host)
      if (!local && !/^[^.]+(\.[^.]+)+\.?$/.test(host) && !host.startsWith('[')) return
      target = (local ? 'http://' : 'https://') + value
    }
    const url = new URL(target)
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href
  } catch {}
}

/** Native guest contents get their own renderer, session and navigation history. Only the workbench sends commands. */
exports.manualBrowser = function manualBrowser(win, emit, text = key => key) {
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
    if (mounted?.id === tab.id) mounted = undefined
    tabs.delete(tab.id)
    if (!tab.view) return
    if (!win.isDestroyed()) win.contentView.removeChildView(tab.view)
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close({ waitForBeforeUnload: false })
  }
  function state(tab) {
    const wc = tab.view?.webContents
    return {
      id: tab.id,
      navigation: tab.navigation,
      url: tab.failedUrl || address(wc?.getURL()) || tab.requested || '',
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
  function shortcut(tab, action, url) {
    if (visible !== tab || mounted?.id !== tab.id) return
    if (['address', 'find', 'next', 'previous', 'chat', 'link', 'choose'].includes(action)) win.webContents.focus()
    emit({ type: 'browser/shortcut', sessionId: tab.sessionId, id: tab.id, mount: mounted.mount, action,
      ...(url && { url }) })
  }
  function stopFind(tab) {
    if (!tab?.find) return
    tab.find = undefined
    const wc = tab.view.webContents
    if (!wc.isDestroyed()) wc.stopFindInPage('clearSelection')
  }
  function contextMenu(tab, params) {
    if (visible !== tab || mounted?.id !== tab.id) return
    const wc = tab.view.webContents
    const origin = mounted, navigation = tab.navigation
    const snapshot = state(tab)
    const link = address(params.linkURL)
    const item = (label, run, enabled = true) => ({
      label: text(label), enabled,
      click() {
        if (enabled && visible === tab && mounted === origin && tab.navigation === navigation && !wc.isDestroyed()) run()
      },
    })
    const nav = kind => () => request('browser/' + kind, { sessionId: tab.sessionId, ...origin })
    const menu = [
      item('上一個網頁', nav('back'), snapshot.canBack),
      item('下一個網頁', nav('forward'), snapshot.canForward),
      item('重新載入網頁', nav('reload')),
      item('在網頁中尋找', () => shortcut(tab, 'find')),
      item('複製網址', () => clipboard.writeText(snapshot.url), !!snapshot.url),
    ]
    if (link) menu.push({ type: 'separator' },
      item('在新分頁開啟連結', () => shortcut(tab, 'link', link)),
      item('複製連結', () => clipboard.writeText(link)))
    const flags = params.editFlags
    if (params.isEditable) menu.push({ type: 'separator' },
      item('復原', () => wc.undo(), flags.canUndo), item('重做', () => wc.redo(), flags.canRedo),
      item('剪下', () => wc.cut(), flags.canCut), item('複製', () => wc.copy(), flags.canCopy),
      item('貼上', () => wc.paste(), flags.canPaste), item('全選', () => wc.selectAll(), flags.canSelectAll))
    else if (flags.canCopy) menu.push({ type: 'separator' }, item('複製', () => wc.copy()))
    menu.push({ type: 'separator' }, item('回到對話', () => shortcut(tab, 'chat')))
    Menu.buildFromTemplate(menu).popup({ window: win })
  }
  function createGuest(tab) {
    const { sessionId } = tab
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
    wc.on('context-menu', (_event, params) => contextMenu(tab, params))
    wc.on('found-in-page', (_event, result) => {
      const find = tab.find
      if (!find || !result.finalUpdate || find.id !== result.requestId || mounted !== find.owner) return
      emit({ type: 'browser/found', sessionId, id: tab.id, mount: mounted.mount, token: find.token,
        active: result.activeMatchOrdinal, total: result.matches })
    })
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
        tab.navigation++
        stopFind(tab)
        tab.error = tab.failedUrl = undefined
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
    wc.on('did-fail-load', (_e, code, reason, url, main) => {
      if (main && code !== -3) {
        tab.failedUrl = address(url)
        tab.error = reason
        publish(tab)
      }
    })
    wc.on('render-process-gone', () => {
      tab.find = undefined
      tab.navigation++
      tab.error = '網頁程序已結束，可重新載入。'
      publish(tab)
    })
    wc.on('before-input-event', (event, input) => {
      if (visible !== tab || input.type !== 'keyDown' || input.isAutoRepeat || input.isComposing) return
      const key = input.key.toLowerCase()
      if (input.alt) {
        if (!input.control && !input.meta && !input.shift && ['arrowleft', 'arrowright'].includes(key)) {
          event.preventDefault()
          shortcut(tab, key === 'arrowleft' ? 'back' : 'forward')
        }
        return
      }
      const action = input.control || input.meta
        ? input.shift ? key === 't' && 'reopen' : ({ t: 'new', w: 'close', f: 'find', r: 'reload', l: 'address', o: 'choose' })[key]
        : key === 'f3' ? (input.shift ? 'previous' : 'next') : key === 'escape' && tab.find && 'close-find'
      if (action) {
        event.preventDefault()
        shortcut(tab, action)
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
        if (kind === 'browser/detach') {
          stopFind(tab)
          mounted = undefined
        }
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
      stopFind(tabs.get(mounted?.id))
      mounted = { id: p.id, mount: p.mount }
      if (tab) publish(tab)
      return tab ? state(tab) : null
    }
    if (kind === 'browser/state') return tab ? state(tab) : null
    // The launcher may start a tab and supply its initial address before
    // attachment. Actions sent by a mounted toolbar belong to that mount only.
    const attached = mounted?.id === p.id && mounted.mount === p.mount
    if (kind !== 'browser/show' && p.mount !== undefined && !attached)
      throw fail('VIEW_REPLACED', '請先開啟瀏覽器所在的會話。')
    if (kind === 'browser/start') {
      if (!tab) {
        tab = { sessionId: selected, id: p.id, epoch: 0, navigation: 0 }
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
      if (!wc || !attached) return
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
    if (kind === 'browser/stop-find') {
      if (attached) stopFind(tab)
      return
    }
    if (kind === 'browser/find' || kind === 'browser/focus') {
      if (!attached || !wc || visible !== tab) return
      if (kind === 'browser/focus') return wc.focus()
      if (typeof p.query !== 'string' || !p.query || p.query.length > 512 || !Number.isSafeInteger(p.token)) return
      const fresh = tab.find?.query !== p.query
      const id = wc.findInPage(p.query, { forward: p.forward !== false, findNext: fresh })
      tab.find = { id, token: p.token, query: p.query, owner: mounted }
      return
    }
    if (kind === 'browser/navigate' || (kind === 'browser/reload' && tab.failedUrl)) {
      const url = kind === 'browser/reload' ? tab.failedUrl : address(p.url, attached && p.typed === true)
      if (!url) throw fail('INVALID_BROWSER_URL', '請輸入完整的 HTTP 或 HTTPS 網址。')
      const guest = wc ?? createGuest(tab)
      const epoch = ++tab.epoch
      stopFind(tab)
      tab.requested = url
      tab.error = tab.failedUrl = undefined
      void guest.loadURL(url).catch((e) => {
        if (epoch === tab.epoch && e.code !== 'ERR_ABORTED') {
          tab.failedUrl ??= url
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
      stopFind(tabs.get(mounted?.id))
      mounted = undefined
      selected = id
    },
    close,
  }
}
