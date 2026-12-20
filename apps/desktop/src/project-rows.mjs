import { uiText } from './ui-language.mjs'

export function folderLabel(row) {
  if (row.name) return row.name
  const parts = row.path.split(/[\\/]/).filter(Boolean)
  const leaf = parts.at(-1) || row.path
  const tree = parts.at(-2) === 'worktrees' && leaf.match(/^(.+) \(worktree ([1-9]\d*)\)$/)
  return tree ? uiText('{project} · 工作樹 {number}', { project: tree[1], number: tree[2] }) : leaf
}

// Show only as much of the parent path as needed for duplicate display names.
export function projectHints(rows) {
  const names = new Map(),
    hints = new Map()
  for (const row of rows) {
    if (!row.primary) continue
    const key = row.name.toLocaleLowerCase()
    const group = names.get(key) ?? []
    group.push({ row, parts: row.primary.path.split(/[\\/]/).filter(Boolean) })
    names.set(key, group)
  }
  for (const group of names.values()) {
    if (group.length < 2) continue
    const skip = group.every(({ parts }) => parts.at(-1) === group[0].parts.at(-1))
    const paths = group.map(({ parts }) => (skip ? parts.slice(0, -1) : parts))
    group.forEach(({ row }, i) => {
      const path = paths[i]
      let size = 1
      while (
        size < path.length &&
        paths.some((other, j) => j !== i && other.slice(-size).join('/') === path.slice(-size).join('/'))
      )
        size++
      hints.set(row.id, path.slice(-size).join('/') || row.primary.path)
    })
  }
  return hints
}

// The manager and conversation tree project the same catalog. A folder from
// an earlier version remains visible as a one-folder project until edited.
export function projectRows(state, tree) {
  if (!state) return []
  const members = new Map()
  for (const project of state.projects) members.set(project.id, new Map())
  const singles = []
  for (const folder of state.folders) {
    const owner = members.get(folder.project)
    if (owner) owner.set(folder.id, folder)
    else
      singles.push({
        id: 'single:' + folder.id,
        name: folderLabel(folder),
        single: true,
        folders: [folder],
        primary: folder,
        pinned: !!folder.pinned,
        updatedAt: Math.max(folder.updatedAt ?? 0, tree?.dates?.get(folder.id) ?? 0) || undefined,
      })
  }
  return [
    ...state.projects.map((project) => {
      const byId = members.get(project.id)
      const folders = []
      for (const id of project.folderIds ?? []) {
        if (byId.has(id)) folders.push(byId.get(id))
        byId.delete(id)
      }
      folders.push(...byId.values())
      const primary = Object.hasOwn(project, 'primaryFolderId')
        ? folders.find((f) => f.id === project.primaryFolderId)
        : folders[0]
      const updatedAt = folders.reduce(
        (at, f) => Math.max(at, tree?.dates?.get(f.id) ?? 0, f.updatedAt ?? 0),
        project.updatedAt ?? 0,
      )
      return { ...project, folders, primary, updatedAt: updatedAt || undefined }
    }),
    ...singles,
  ].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
}
