export const folderLabel = (row) => row.name || row.path.split(/[\\/]/).filter(Boolean).at(-1) || row.path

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
