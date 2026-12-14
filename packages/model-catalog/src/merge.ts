export interface CatalogModel {
  readonly id: string
  readonly name: string
  readonly contextWindow?: number
  readonly maximumContextWindow?: number
  readonly inputModalities?: readonly string[]
  readonly reasoningEfforts?: readonly string[]
}

type Settings = Pick<CatalogModel, 'id'> & Partial<CatalogModel>

function union(first?: readonly string[], next?: readonly string[]): readonly string[] | undefined {
  if (!first || !next) return first ?? next
  return [...new Set([...first, ...next])]
}

function compatibleMaximums(...sources: (readonly Settings[])[]): Map<string, number> {
  const limits = new Map<string, number>()
  for (const source of sources) {
    for (const { id, maximumContextWindow: limit } of source) {
      if (limit !== undefined && Number.isSafeInteger(limit) && limit > 0)
        limits.set(id, Math.min(limits.get(id) ?? limit, limit))
    }
  }
  if (!limits.size) return limits

  // Check every default before deduplication so a later row cannot revive a conflicting limit.
  for (const source of sources) {
    for (const { id, contextWindow } of source) {
      const limit = limits.get(id)
      if (limit !== undefined && contextWindow !== undefined && limit < contextWindow) limits.delete(id)
    }
  }
  return limits
}

/** Keep local fields on matching rows. Newly discovered IDs have no local settings yet. */
export function mergeCatalog<T extends Settings>(
  existing: readonly T[],
  incoming: readonly CatalogModel[],
): (CatalogModel & Partial<Omit<T, keyof CatalogModel>>)[]
export function mergeCatalog(
  existing: readonly Settings[],
  incoming: readonly CatalogModel[],
): CatalogModel[] {
  const limits = compatibleMaximums(existing, incoming)
  const local = new Map<string, Settings>()
  for (const row of existing) {
    local.set(row.id, { ...row, ...local.get(row.id) })
  }

  // Project incoming fields explicitly. Provider records cannot supply host-specific settings.
  const rows = new Map(local)
  for (const model of incoming) {
    const { id } = model
    const saved = local.get(id)
    const prior = rows.get(id)
    const name = saved?.name || (prior?.name !== id && prior?.name) || model.name || id
    const contextWindow = prior?.contextWindow ?? model.contextWindow
    const inputModalities = saved?.inputModalities ?? union(prior?.inputModalities, model.inputModalities)
    const reasoningEfforts = saved?.reasoningEfforts ?? union(prior?.reasoningEfforts, model.reasoningEfforts)
    rows.set(id, {
      ...saved,
      id,
      name,
      ...(contextWindow !== undefined && { contextWindow }),
      ...(inputModalities && { inputModalities }),
      ...(reasoningEfforts && { reasoningEfforts }),
    })
  }

  // A refresh draft can be edited or discarded without sharing nested settings with the host.
  return structuredClone(Array.from(rows.values(), ({ maximumContextWindow: _, ...row }) => {
    const maximumContextWindow = limits.get(row.id)
    return { ...row, name: row.name || row.id, ...(maximumContextWindow && { maximumContextWindow }) }
  }))
}
