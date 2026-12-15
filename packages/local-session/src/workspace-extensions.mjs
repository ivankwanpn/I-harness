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
  const definitions = [
    ...stock.map(([id, label, kind = 'optional']) => ({
      id,
      label,
      kind,
      defaultEnabled: kind === 'optional',
    })),
    ...extra.map((p) => ({
      id: p.id,
      label: p.id,
      kind: 'optional',
      defaultEnabled: true,
      requires: (p.requires ?? []).filter(
        (k) => extra.some((p) => p.id === k) || stock.some((s) => s[0] === k),
      ),
    })),
  ]
  const catalog = createExtensionCatalog(definitions),
    journal = featureJournal(storage, root, id, {
      kind: 'ih-neo/extension-preferences',
      schema: 1,
      workspaceId: id,
    })
  const fold = (rows, decode) => ({ ...createExtensionPreferences(id), operations: rows.map(decode) })
  const view = (p) => {
    const v = catalog.inspect(p)
    return {
      ...v,
      entries: v.entries.map((r) => ({ ...r, label: definitions.find((d) => d.id === r.id).label })),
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
