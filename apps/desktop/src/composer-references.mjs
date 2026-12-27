import { inputReferences, referenceLimits } from '@ih-neo/core'
import { uiText } from './ui-language.mjs'

export function externalDrag(data) {
  return Array.from(data?.types ?? []).includes('Files')
}
export function conversationTarget(row) {
  const location = row.project || row.folder.name || row.folder.path.split(/[\\/]/).filter(Boolean).at(-1)
  return {
    kind: 'conversation',
    id: crypto.randomUUID(),
    name: row.name,
    location,
    target: { folderId: row.folder.id, sessionId: row.s.id, birth: row.s.birth },
  }
}
function sameItem(old, item) {
  if (item.kind !== old.kind) return false
  if (item.kind === 'conversation')
    return (
      item.target.folderId === old.target.folderId &&
      item.target.sessionId === old.target.sessionId &&
      item.target.birth === old.target.birth
    )
  return item.name === old.name && item.content === old.content && item.truncated === old.truncated
}
export function mergeReferences(current = [], additions) {
  const refs = [...current]
  for (const item of additions) {
    if (!refs.some((old) => sameItem(old, item))) refs.push(item)
  }
  if (refs.length > referenceLimits.count)
    throw Error(uiText('每則訊息最多引用 {count} 個項目。', { count: referenceLimits.count }))
  try {
    return inputReferences(refs)
  } catch {
    throw Error(uiText('引用內容合計不可超過 {size} KiB。', { size: referenceLimits.total / 1024 }))
  }
}

const decoder = () => new TextDecoder('utf-8', { fatal: true })
function excerpt(content, more = false) {
  const bytes = new TextEncoder().encode(content)
  if (bytes.length > referenceLimits.bytes) {
    return {
      content: decoder().decode(bytes.subarray(0, referenceLimits.bytes), { stream: true }),
      truncated: true,
    }
  }
  return { content, ...(more && { truncated: true }) }
}

// Selected text is an explicit snapshot. Never resolve the label as a path,
// include adjacent content, or silently trim the end of a selection.
export function selectionReference(name, content) {
  if (!content?.trim() || !content.isWellFormed() || content.includes('\0') ||
      !name?.trim() || name.length > 1024 || /[\x00-\x1f\x7f]/u.test(name))
    throw Error(uiText('這段文字無法加入草稿。'))
  if (content.length > referenceLimits.bytes || new TextEncoder().encode(content).length > referenceLimits.bytes)
    throw Error(uiText('選取文字超過 {size} KiB，請縮小範圍。', { size: referenceLimits.bytes / 1024 }))
  return { kind: 'file', id: crypto.randomUUID(), name, content }
}

export async function workspaceReference(bridge, sessionId, descriptor) {
  const { path, kind, revision } = descriptor
  if (kind === 'folder') {
    const pickerId = crypto.randomUUID()
    try {
      const page = await bridge.request('suggestFiles', {
        sessionId,
        pickerId,
        query: path,
        tree: true,
        surface: 'sidebar',
      })
      if (revision && page.revision !== revision) throw Error(uiText('檔案版本已改變，請重新整理。'))
      return {
        kind,
        name: path,
        ...excerpt(page.items.map((item) => item.path).join('\n'), !!page.nextCursor),
      }
    } finally {
      void bridge.request('closeFilePicker', { sessionId, pickerId, surface: 'sidebar' }).catch(() => {})
    }
  }
  if (kind !== 'file') throw Error(uiText('無法加入這項引用。'))
  let page = await bridge.request('previewFile', { sessionId, path, ...(revision && { revision }) })
  if (page.path !== path || typeof page.content !== 'string' || (revision && page.revision !== revision))
    throw Error(uiText('檔案版本已改變，請重新整理。'))
  let text = page.content
  const utf8 = new TextEncoder()
  for (
    let n = 0;
    n < 8 && page.nextOffset !== undefined && utf8.encode(text).length < referenceLimits.bytes;
    n++
  ) {
    const next = await bridge.request('previewFile', {
      sessionId,
      path,
      offset: page.nextOffset,
      version: page.version,
      ...(page.revision && { revision: page.revision }),
    })
    if (
      next.version !== page.version ||
      next.path !== path ||
      next.source !== page.source ||
      next.revision !== page.revision ||
      next.offset !== page.nextOffset ||
      typeof next.content !== 'string'
    )
      throw Error(uiText('檔案版本已改變，請重新整理。'))
    text += next.content
    page = next
  }
  return { kind, name: path, ...excerpt(text, page.nextOffset !== undefined) }
}

export async function pickedReference(bridge, file, directory) {
  const relative = file && (await bridge.request('composer/workspace-path', { file }))
  if (relative) return { kind: directory ? 'folder' : 'file', name: relative + (directory ? '/' : '') }
  return directory ? externalFolder(directory) : externalFile(file)
}

export async function externalFile(file) {
  if (!file) throw Error(uiText('無法加入這項引用。'))
  const bytes = await file.slice(0, referenceLimits.bytes).arrayBuffer()
  const truncated = bytes.byteLength < file.size
  let content
  try {
    content = decoder().decode(bytes, { stream: truncated })
  } catch {}
  if (content === undefined || /[\x00-\x08\x0e-\x1a]/u.test(content))
    throw Error(uiText('無法讀取「{name}」。請選取 UTF-8 文字檔案。', { name: file.name }))
  return {
    kind: 'file',
    id: crypto.randomUUID(),
    name: file.name,
    content,
    ...(truncated && { truncated: true }),
  }
}

// Collect only the immediate names the OS supplied. Do not recurse or load
// any child file when the user drops a folder.
export async function externalFolder(entry) {
  const names = []
  const reader = entry.createReader()
  while (names.length < 129) {
    const children = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
    if (!children.length) break
    for (const child of children) {
      names.push(child.name + (child.isDirectory ? '/' : ''))
      if (names.length === 129) break
    }
  }
  return folderReference(entry.name, names)
}

export function folderReference(name, names) {
  return {
    kind: 'folder',
    id: crypto.randomUUID(),
    name,
    ...excerpt(names.slice(0, 128).sort().join('\n'), names.length > 128),
  }
}

// DataTransferItems cease being readable after the drop event returns.
export function droppedFiles(data) {
  const entries = [],
    files = []
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file') continue
    const entry = item.webkitGetAsEntry?.()
    if (entry?.isDirectory) entries.push({ file: item.getAsFile?.(), entry })
    else files.push(item.getAsFile())
  }
  if (!entries.length && !files.length) files.push(...Array.from(data.files ?? []))
  return { files, entries }
}
