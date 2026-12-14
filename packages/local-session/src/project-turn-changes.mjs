import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { localFailure } from './resource.mjs'

const changed = () => localFailure('REVIEW_CHANGED', '請重新整理此回合的檢閱清單。')

// Reserve prefixes in the journal's original folder order, including offline and untouched roots.
function* groups(recorded) {
  const { header } = recorded
  const used = new Set()
  function prefix(name) {
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      /[/\\\x00-\x1f]/.test(name) ||
      name === '.' ||
      name === '..'
    )
      name = 'Project'
    let label = name
    for (let n = 2; used.has(label.toLowerCase()); n++) label = name + ' (' + n + ')'
    used.add(label.toLowerCase())
    return label + '/'
  }
  const primary = prefix(basename(header.workspace ?? ''))
  if (recorded.steps.length) yield [primary, recorded]
  for (const root of header.projectSources.roots) {
    const folder = prefix(root?.name)
    const group = recorded.others.get(root?.id)
    if (group) yield [folder, group]
  }
}

export async function projectTurnChanges(
  { proposal, sources, recorded },
  { sessionId, birth, inputId, start, path, version: requested },
  signal,
) {
  const { header } = recorded
  async function resolve(group) {
    signal.throwIfAborted()
    if (group === recorded) return proposal
    let root
    try {
      root = await sources?.resolve(header, group.id)
    } catch {
      // A revoked source must not hide confirmed changes from the other proposals.
      signal.throwIfAborted()
      return
    }
    signal.throwIfAborted()
    if (
      root?.id === group.id &&
      root.directoryId === group.directoryId &&
      isDeepStrictEqual(root.binding, group.binding)
    )
      return root.proposal
  }

  const files = []
  const statistics = { files: 0, insertions: 0, deletions: 0, binary: 0 }
  const proof = ['project-turn-v1', sessionId, birth, inputId, start, recorded.partial]
  let unavailableSources = 0
  let selected
  for (const [prefix, group] of groups(recorded)) {
    const current = await resolve(group)
    const { steps } = group
    if (!current) {
      unavailableSources++
      proof.push([group.id, null, steps])
      continue
    }
    const summary = await current.reviewTurn({ steps }, signal)
    signal.throwIfAborted()
    proof.push([group.id ?? header.projectSources.owner, prefix, summary.version])
    for (const key of Object.keys(statistics)) statistics[key] += summary.statistics[key]
    for (const file of summary.files) {
      const display = prefix + file.path
      files.push({ ...file, path: display, parent: steps[0].parent, revision: summary.revision })
      if (path === display) selected = { group, path: file.path, version: summary.version }
    }
  }
  const version = createHash('sha256')
    .update(JSON.stringify([proof, files]))
    .digest('hex')
  if (path !== undefined) {
    if (!selected || version !== requested) throw changed()
    // Recheck membership immediately before opening the diff. Never parse a displayed path.
    const current = await resolve(selected.group)
    if (!current) throw changed()
    const query = { steps: selected.group.steps, path: selected.path, version: selected.version }
    const detail = await current.reviewTurn(query, signal)
    signal.throwIfAborted()
    if (detail.path !== selected.path || detail.version !== selected.version) throw changed()
    return { ...detail, path, version }
  }
  if (!files.length && !unavailableSources)
    return recorded.partial ? { partial: true, canRewind: false } : null
  return {
    source: 'proposal',
    files,
    statistics,
    version,
    parent: files[0]?.parent ?? '',
    revision: files[0]?.revision ?? '',
    canRewind: false,
    unavailableSources,
    ...(recorded.partial && { partial: true }),
  }
}
