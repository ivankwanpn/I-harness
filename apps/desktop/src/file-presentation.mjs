import { continuesFile } from './file-preview-navigation.mjs'
import { uiText } from './ui-language.mjs'
import { bridgeErrorCode } from './bridge-errors.mjs'

export const documentReadLimit = 1024 * 1024

export function fileKind(path) {
  if (/\.html?$/i.test(path)) return 'html'
  if (/\.(?:md|markdown)$/i.test(path)) return 'markdown'
  if (/\.(?:csv|tsv)$/i.test(path)) return 'table'
  if (/\.svg$/i.test(path)) return 'svg'
  if (/\.(?:jpe?g|webp|png|gif)$/i.test(path)) return 'image'
  if (/\.pdf$/i.test(path)) return 'pdf'
  return 'text'
}

// Do not render a partial HTML document or an unfinished Markdown fence as
// a whole report. Keep larger sources on the normal paged reader.
export async function readReport(bridge, sessionId, first, alive) {
  if (first.totalBytes > documentReadLimit || first.offset !== 0) return first
  let page = first
  const parts = [first.content]
  while (page.nextOffset !== undefined) {
    if (!alive()) return
    const next = await bridge.request('previewFile', {
      sessionId, path: first.path, version: first.version, offset: page.nextOffset,
      ...(first.revision && { revision: first.revision }),
    })
    if (!alive()) return
    if (!continuesFile(page, next)) throw Error(uiText('檔案版本已改變，請重新整理。'))
    parts.push(next.content)
    page = next
  }
  return { ...page, content: parts.join(''), offset: 0 }
}

export function missingFileError(error) {
  return ['ENOENT', 'ENOTDIR', 'FILE_NOT_FOUND'].includes(bridgeErrorCode(error))
}

export function previewFailure(error, type) {
  if (missingFileError(error)) return uiText('檔案已移動或不存在。請確認路徑後重試。')
  switch (bridgeErrorCode(error)) {
    case 'INVALID_PREVIEW_FORMAT': case 'INVALID_IMAGE_ATTACHMENT':
      return uiText('檔案內容與格式不符，無法預覽。')
    case 'FILE_TOO_LARGE':
      if (type === 'image') return uiText('圖片超過 10 MiB，無法在此預覽。')
      if (type === 'pdf') return uiText('PDF 超過 20 MiB，無法在此預覽。')
      break
    case 'NOT_A_TEXT_FILE': case 'INVALID_TEXT_RANGE':
      return uiText('這個檔案不是 UTF-8 文字，無法顯示原始碼。')
  }
  return error.message
}
