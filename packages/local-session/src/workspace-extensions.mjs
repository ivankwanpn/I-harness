import { createExtensionCatalog, createExtensionPreferences } from '@ih-neo/extension-catalog'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'
const stock = [
  ['core', '會話與必要檔案工具', 'core'],
  ['code-mode', 'Code Mode · 批次讀取檔案'],
  ['todos', '待辦工具'],
  ['project-skills', '專案技能'],
  ['workspace-context', '工作區筆記、會話目標與工具輸出'],
  ['verification', '提案驗證'],
  ['connected-services', '已連接的 MCP 與語言工具'],
  ['model-work', '經核準的子會話及歷史摘要'],
]
export function workspaceExtensions(storage, root, id, authorize, extra = []) {
  const optionalText = (value, max) => {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    if (!trimmed) return undefined
    return trimmed.length > max ? trimmed.slice(0, max) : trimmed
  }
  // Packages marked workspaceExtension:false are injected for one explicit
  // run (for example CLI ask --computer-use read) and must bypass preferences.
  const extensionPackages = extra.filter((p) => p?.workspaceExtension !== false)
  const knownPackageIds = new Set([
    ...extensionPackages.map((p) => p.id),
    ...stock.map(([id]) => id),
  ])
  // A superseding package may declare the ids it replaces either at the top
  // level (`supersedes: ['id']`) or in its runtime metadata
  // (`internal: { supersedes: 'id' }`). Only known package ids are retained.
  const supersedesOf = (pkg) => {
    const raw = [
      ...(Array.isArray(pkg.supersedes) ? pkg.supersedes : []),
      ...(Array.isArray(pkg.internal?.supersedes)
        ? pkg.internal.supersedes
        : typeof pkg.internal?.supersedes === 'string'
          ? [pkg.internal.supersedes]
          : []),
    ]
    return [
      ...new Set(
        raw.filter(
          (id) => typeof id === 'string' && id !== pkg.id && knownPackageIds.has(id),
        ),
      ),
    ]
  }
  const definitions = [
    ...stock.map(([id, label, kind = 'optional']) => ({
      id,
      label,
      kind,
      defaultEnabled: kind === 'optional',
    })),
    ...extensionPackages.map((p) => {
      const label = optionalText(p.label, 120) ?? p.id
      const description = optionalText(p.description, 800)
      const supersedes = supersedesOf(p)
      return {
        id: p.id,
        label,
        ...(description === undefined ? {} : { description }),
        kind: 'optional',
        // Existing extra tool packages stay enabled by default; a package must
        // explicitly opt out with defaultEnabled: false to start disabled.
        defaultEnabled: p.defaultEnabled !== false,
        requires: (p.requires ?? []).filter(
          (k) => extensionPackages.some((q) => q.id === k) || stock.some((s) => s[0] === k),
        ),
        ...(supersedes.length ? { supersedes } : {}),
      }
    }),
  ]
  const catalog = createExtensionCatalog(
      definitions.map(({ id, kind, requires, defaultEnabled }) => ({
        id,
        kind,
        ...(requires === undefined ? {} : { requires }),
        defaultEnabled,
      })),
    ),
    journal = featureJournal(storage, root, id, {
      kind: 'ih-neo/extension-preferences',
      schema: 1,
      workspaceId: id,
    })
  const fold = (rows, decode) => ({ ...createExtensionPreferences(id), operations: rows.map(decode) })
  const view = (p) => {
    const v = catalog.inspect(p)
    const metadata = new Map(definitions.map((d) => [d.id, d]))
    return {
      ...v,
      entries: v.entries.map((r) => {
        const definition = metadata.get(r.id)
        return {
          ...r,
          label: definition.label,
          ...(definition.description === undefined ? {} : { description: definition.description }),
          ...(definition.defaultEnabled === undefined
            ? {}
            : { defaultEnabled: definition.defaultEnabled }),
          ...(definition.requires === undefined ? {} : { requires: definition.requires }),
          ...(definition.supersedes === undefined ? {} : { supersedes: definition.supersedes }),
        }
      }),
    }
  }
  async function change(op) {
    let result
    await journal.change((rows, decode) => {
      const p = fold(rows, decode),
        cmd = { ...op, workspaceId: id },
        next = catalog.change(p, cmd)
      if (next.kind === 'rejected')
        throw localFailure(
          'EXTENSION_CHANGE_' + next.reason.code.toUpperCase().replaceAll('-', '_'),
          '擴充選擇未更新 · ' + next.reason.code,
        )
      if (next.kind === 'duplicate') {
        result = view(p)
        return
      }
      result = view(next.preferences)
      return cmd
    }, authorize)
    return result
  }
  return {
    read: () => journal.read((rows, decode) => view(fold(rows, decode))),
    change,
    known: new Set(definitions.map((d) => d.id)),
  }
}
