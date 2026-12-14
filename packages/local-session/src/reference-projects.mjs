import { createHash } from 'node:crypto'
import { localFailure } from './resource.mjs'

const safePath = (p) =>
  typeof p === 'string' &&
  p.length &&
  p
    .split('/')
    .every(
      (s) => s && s !== '.' && s !== '..' && s.toLowerCase() !== '.git' && !/[\\:\x00-\x1f\x7f]/u.test(s),
    )
const hex = (v) => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v)
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const bad = () => localFailure('REFERENCE_SCOPE_UNCONFIRMED', '無法核對這次分析實際使用的專案範圍。')
const invalid = () => localFailure('INVALID_REFERENCE_PROJECTS', '請指定提案提交、檔案及該次選擇的分頁位置。')
export function projectConfigBrowser() {
  let last
  return async function availableReferenceProjects(proposal, owner, args, signal) {
    if (
      !args ||
      Object.keys(args).some((k) => !['revision', 'path', 'cursor'].includes(k)) ||
      !safePath(args.path) ||
      !hex(args.revision)
    )
      throw invalid()
    let tree
    if (last?.owner === owner && last.revision === args.revision) {
      await proposal.fileSnapshot(signal, args.revision)
      tree = last
    } else {
      const src = await proposal.contentSource(signal, args.revision)
      if (src.skippedNames)
        throw localFailure('REFERENCE_PROJECTS_INCOMPLETE', 'Git 檔名無法完整列出，請明確指定設定路徑。')
      // Keep just one immutable name index per workspace. The Git blob table and reader are not retained.
      const names = [...src.files].filter((name) => name.endsWith('.json'))
      tree = { owner, origin: src.origin, revision: src.revision, files: src.files, names }
      signal.throwIfAborted()
      last = tree
    }
    if (tree.revision !== args.revision || !tree.files.has(args.path)) throw invalid()
    const { selectTypeScriptProjects } = await import('@ih-neo/typescript-check')
    const { defaultProject, basis, candidates } = selectTypeScriptProjects(tree.names, args.path)
    const id = hash(['reference-configs/v1', tree.origin, tree.revision, args.path, candidates])
    const at = args.cursor == null ? 0 : Number(/^c1\.([1-9]\d*)\.[0-9a-f]{64}$/.exec(args.cursor)?.[1])
    if (
      !Number.isSafeInteger(at) ||
      at % 24 !== 0 ||
      (at && at >= candidates.length) ||
      (args.cursor ?? null) !== (at ? 'c1.' + at + '.' + id : null)
    )
      throw invalid()
    const items = candidates.slice(at, at + 24)
    signal.throwIfAborted()
    return {
      revision: tree.revision,
      path: args.path,
      defaultProject,
      basis,
      total: candidates.length,
      start: at,
      items,
      nextCursor: at + items.length < candidates.length ? 'c1.' + (at + items.length) + '.' + id : null,
    }
  }
}
export async function resolvedReferenceProject(source, args) {
  if (args.project !== undefined) return args.project
  const { selectTypeScriptProjects } = await import('@ih-neo/typescript-check')
  const { defaultProject, candidates } = selectTypeScriptProjects(source.files, args.path)
  if (defaultProject) return defaultProject
  if (!candidates.length)
    throw localFailure(
      'REFERENCE_CONFIG_MISSING',
      '這份提交沒有可自動辨認的 TypeScript 或 JavaScript 設定。若使用自訂檔名，請指定 project。',
    )
  throw localFailure(
    'REFERENCE_PROJECT_CHOICE',
    '請指定要分析的專案設定。可選路徑含 ' +
      candidates.slice(0, 4).join('、') +
      (candidates.length > 4 ? ' 等。' : '。'),
  )
}

/** Describe the compiler-confirmed closure, with Git versions for the configs the operator can open. */
export async function captureReferenceScope(report, source, signal) {
  const root = report.config
  if (
    report.revision !== source.revision ||
    !safePath(root) ||
    !Array.isArray(report.projects) ||
    !report.projects.length ||
    !Number.isSafeInteger(report.checkedFiles) ||
    report.checkedFiles < 1
  )
    throw bad()
  const graph = new Map()
  for (const p of report.projects) {
    if (
      !p ||
      !safePath(p.config) ||
      graph.has(p.config) ||
      !source.files.has(p.config) ||
      !Array.isArray(p.references) ||
      p.references.some((r) => !safePath(r)) ||
      typeof p.checked !== 'boolean' ||
      !Number.isSafeInteger(p.checkedFiles) ||
      p.checkedFiles < 0 ||
      p.checkedFiles > report.checkedFiles ||
      (!p.checked && p.checkedFiles !== 0)
    )
      throw bad()
    graph.set(p.config, { ...p, references: [...new Set(p.references)].sort(cmp) })
  }
  // Every recorded config must be reachable from the one the compiler analyzed.
  const reached = new Set(),
    pending = [root]
  while (pending.length) {
    const c = pending.pop()
    if (reached.has(c)) continue
    const p = graph.get(c)
    if (!p) throw bad()
    reached.add(c)
    for (const e of p.references) pending.push(e)
  }
  if (reached.size !== graph.size) throw bad()
  const rest = new Map([...graph.keys()].map((k) => [k, 0]))
  for (const p of graph.values()) for (const ref of p.references) rest.set(ref, rest.get(ref) + 1)
  const ready = [...graph.keys()].filter((k) => rest.get(k) === 0)
  let visited = 0
  while (ready.length) {
    const p = graph.get(ready.pop())
    visited++
    for (const k of p.references) {
      const n = rest.get(k) - 1
      rest.set(k, n)
      if (!n) ready.push(k)
    }
  }
  if (visited !== graph.size) throw bad()
  const names = [...graph.keys()].sort(cmp),
    versions = new Map()
  // The Git snapshot port batches these small blobs into one object stream. Store only their object names.
  await source.visit(
    names,
    {
      begin(name, version) {
        if (!graph.has(name) || versions.has(name) || !hex(version)) throw bad()
        versions.set(name, version)
      },
      data() {},
      end() {},
      done: () => false,
    },
    signal,
  )
  if (versions.size !== graph.size) throw bad()
  signal.throwIfAborted()
  let programs = 0
  const records = names.map((name) => {
    const p = graph.get(name)
    if (p.checked) programs++
    return {
      config: name,
      version: versions.get(name),
      checked: p.checked,
      checkedFiles: p.checkedFiles,
      referenceCount: p.references.length,
    }
  })
  if (!programs) throw bad()
  const digest = hash([
    'tsconfig-scope/v1',
    root,
    report.checkedFiles,
    records.map((r) => [r.config, r.version, r.checked, r.checkedFiles, graph.get(r.config).references]),
  ])
  // Lead with the selected config even when a child sorts first.
  const rows = [records.find((r) => r.config === root), ...records.filter((r) => r.config !== root)]
  return {
    coverage: {
      kind: 'tsconfig',
      config: root,
      projects: rows.length,
      programs,
      files: report.checkedFiles,
      digest,
    },
    projectRows: rows,
  }
}
