// The system application is an explicit user choice, separate from preview.
// Never pass a displayed link, shell string or a proposal path to openPath.
function hasDocumentHandler(path) {
  return typeof path === 'string' && !/[\0-\x1f\x7f]/.test(path) &&
    /\.(?:html?|xhtml|markdown|md|txt|log|rst|json|toml|ya?ml|css|pdf|png|jpe?g|gif|webp|bmp|tiff?|csv|tsv|rtf|docx|xlsx|pptx|ods|odt|odp)$/i.test(path)
}

function webAddress(raw) {
  if (typeof raw !== 'string' || !/^https?:\/\/[^/\\]/i.test(raw) || /[\0-\x20\x7f\\]/.test(raw)) return
  try {
    const url = new URL(raw)
    if (!url.username && !url.password && url.hostname) return url.href
  } catch {}
}

function nativeEditMenu(params, text) {
  const flags = params.editFlags ?? {}
  const secret = params.inputFieldType === 'password'
  const edit = (role, key, enabled) => ({ role, label: text(key), enabled: !!enabled })
  if (!params.isEditable)
    return !secret && params.selectionText && flags.canCopy ? [edit('copy', '複製', true)] : []
  return [
    edit('undo', '復原', flags.canUndo), edit('redo', '重做', flags.canRedo),
    { type: 'separator' },
    ...(secret ? [] : [edit('cut', '剪下', flags.canCut), edit('copy', '複製', flags.canCopy)]),
    edit('paste', '貼上', flags.canPaste), edit('delete', '刪除', flags.canDelete),
    { type: 'separator' }, edit('selectAll', '全選', flags.canSelectAll),
  ]
}

async function documentAction(action, params, { resolve, relative, check, shell, clipboard, text }) {
  const fail = (code, key) => Object.assign(new Error(text(key)), { code })
  check()
  if (action === 'window/open-url') {
    const url = webAddress(params.url)
    if (!url) throw fail('INVALID_BROWSER_URL', '這個連結無法開啟。')
    try {
      await shell.openExternal(url)
    } catch {
      throw fail('BROWSER_OPEN_FAILED', '無法開啟系統瀏覽器。')
    }
    return
  }
  const open = action === 'workspace/open-document'
  if (open && (!hasDocumentHandler(params.path) || params.kind !== 'file'))
    throw fail('NOT_A_DOCUMENT', '這個檔案無法用預設程式開啟。')
  const item = await resolve(params)
  check()
  if (!item || item.kind !== params.kind || relative(item.path) !== params.path.replace(/\/$/, '') ||
      (params.version !== undefined && params.version !== item.version))
    throw fail('WORKSPACE_PATH_DENIED', '檔案所在的會話已變更。')
  if (action === 'workspace/copy-item') {
    try {
      await clipboard.writeText(item.path)
    } catch {
      throw fail('CLIPBOARD_WRITE_FAILED', '剪貼簿不可用')
    }
  } else if (action === 'workspace/show-item') {
    shell.showItemInFolder(item.path)
  } else if (open) {
    const message = await shell.openPath(item.path)
    if (message) throw fail('FILE_OPEN_FAILED', '無法開啟這個檔案，請檢查預設程式。')
  }
}

module.exports = { hasDocumentHandler, webAddress, nativeEditMenu, documentAction }
