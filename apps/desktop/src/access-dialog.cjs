const { WebContentsView } = require('electron')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const page = path.join(__dirname, 'access-dialog.html')
const expected = pathToFileURL(page).href

// A separate local, sandboxed surface paints over the same window. No application
// renderer (including a browser tab) can submit a decision on this IPC channel.
async function showAccessDialog(win, context, signal) {
  if (signal.aborted || win.isDestroyed()) return false
  const layer = new WebContentsView({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      devTools: false,
      backgroundThrottling: false,
      preload: path.join(__dirname, 'access-preload.cjs'),
    },
  })
  const contents = layer.webContents
  const workbench = win.webContents
  const answer = Promise.withResolvers()
  const cancel = () => answer.resolve(false)
  const matches = (event) =>
    !signal.aborted &&
    !contents.isDestroyed() &&
    event.sender === contents &&
    event.senderFrame === contents.mainFrame &&
    event.senderFrame.url === expected
  function resize() {
    if (win.isDestroyed()) return cancel()
    const [width, height] = win.getContentSize()
    layer.setBounds({ x: 0, y: 0, width, height })
  }
  let visible = false
  function ready(event) {
    if (!matches(event)) return cancel()
    resize()
    layer.setVisible(true)
    contents.focus()
    visible = true
  }
  function result(event, approved) {
    answer.resolve(visible && matches(event) && approved === true)
  }
  const interrupted = () => answer.resolve(false)
  const deny = (event) => {
    event.preventDefault()
    cancel()
  }
  const timeout = setTimeout(cancel, 15000)
  try {
    signal.addEventListener('abort', cancel, { once: true })
    layer.setBackgroundColor('#00000000')
    layer.setVisible(false)
    win.contentView.addChildView(layer)
    win.on('resize', resize)
    win.once('close', cancel)
    workbench.once('render-process-gone', interrupted)
    workbench.once('did-start-navigation', interrupted)
    contents.once('destroyed', cancel)
    contents.once('render-process-gone', cancel)
    contents.on('will-navigate', deny)
    contents.on('will-attach-webview', deny)
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.ipc.once('ih:access-ready', (event) => {
      clearTimeout(timeout)
      ready(event)
    })
    contents.ipc.once('ih:access-result', result)
    void contents
      .loadFile(page)
      .then(() => {
        if (signal.aborted || contents.isDestroyed() || contents.getURL() !== expected) return cancel()
        contents.send('ih:access-context', context)
      })
      .catch(cancel)
    return await answer.promise
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', cancel)
    win.off('resize', resize)
    win.off('close', cancel)
    workbench.off('render-process-gone', interrupted)
    workbench.off('did-start-navigation', interrupted)
    if (!win.isDestroyed()) win.contentView.removeChildView(layer)
    if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false })
    if (!win.isDestroyed() && !workbench.isDestroyed() && win.isFocused()) workbench.focus()
  }
}

module.exports = { showAccessDialog }
