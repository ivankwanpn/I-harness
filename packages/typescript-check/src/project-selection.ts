type ProjectSelection = {
  defaultProject: string | null
  candidates: string[]
  basis: 'root' | 'ancestor' | 'single' | 'choice' | 'none'
}

const configName = /^(?:tsconfig|jsconfig)(?:\.[^.]+)*\.json$/
const priority = { root: 0, ancestor: 1, single: 2, choice: 3 }

function snapshotParts(path: string): string[] | null {
  if (/[\\:\x00-\x1f\x7f]/.test(path)) return null
  const parts = path.split('/')
  // Exclude reserved segments and Windows aliases on every host.
  if (
    parts.some(
      (part) =>
        !part ||
        /[. ]$/.test(part) ||
        /^(?:\.git|node_modules)$/i.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part),
    )
  ) {
    return null
  }
  return parts
}

/** Rank the supplied snapshot paths by config name and directory proximity. */
export function selectTypeScriptProjects(files: Iterable<string>, file: string): ProjectSelection {
  const fileParts = snapshotParts(file)
  if (!fileParts) return { defaultProject: null, candidates: [], basis: 'none' }
  fileParts.pop()

  const ranked: { path: string; basis: keyof typeof priority; sharedDepth: number; nameRank: number }[] = []
  const seen = new Set<string>()
  for (const path of files) {
    if (seen.has(path)) continue
    const parts = snapshotParts(path)
    if (!parts) continue
    const name = parts.pop()
    if (!name || !configName.test(name)) continue
    seen.add(path)

    // Config names, directory comparisons, and deduplication use exact case.
    const nameRank = name === 'tsconfig.json' ? 0 : name === 'jsconfig.json' ? 1 : 2
    let sharedDepth = 0
    for (const part of parts) {
      if (part !== fileParts[sharedDepth]) break
      sharedDepth++
    }

    let basis: keyof typeof priority = 'choice'
    if (sharedDepth === parts.length) {
      basis = 'single'
      if (nameRank < 2) basis = sharedDepth === 0 ? 'root' : 'ancestor'
    }
    ranked.push({ path, basis, sharedDepth, nameRank })
  }

  ranked.sort(
    (left, right) =>
      priority[left.basis] - priority[right.basis] ||
      right.sharedDepth - left.sharedDepth ||
      left.nameRank - right.nameRank ||
      (left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
  )

  const candidates = ranked.map(({ path }) => path)
  const first = ranked[0]
  if (!first) return { defaultProject: null, candidates, basis: 'none' }
  if (first.basis === 'choice' || (first.basis === 'single' && ranked[1]?.basis === 'single')) {
    return { defaultProject: null, candidates, basis: 'choice' }
  }
  return { defaultProject: first.path, candidates, basis: first.basis }
}
