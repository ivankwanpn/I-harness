import { createToolCatalog } from '@ih-neo/tool-discovery'

/** Create the search tool per live turn. A listing is metadata until that turn commits the result. */
export function sessionToolCatalog(tools, version = 2, canDelegate = () => false) {
  const optional = tools.filter((t) => t.deferred === true)
  const initial = tools.filter((t) => t.deferred !== true)
  function open(live, approval) {
    const available = optional.filter(
      (t) =>
        (live || t.requiresLiveAdmission === false) &&
        (t.definition.name !== 'start_team' || canDelegate()) &&
        (t.definition.name !== 'code_mode' || ['scoped', 'ask-changes'].includes(approval ?? 'scoped')) &&
        (!t.confirmEachCall || ['ask-changes', 'ask-all', 'delegate', 'full-access'].includes(approval)),
    )
    if (!available.length) return
    const handlers = new Map(available.map((t) => [t.definition.name, t]))
    const catalog = createToolCatalog({
      tools: available.map((t) => t.definition),
      allowedNames: new Set(handlers.keys()),
    })
    const selected = new Set(),
      queued = new Map()
    return {
      tool: {
        effect: 'read',
        requiresLiveAdmission: false,
        definition: {
          name: 'find_tools',
          description:
            version === 1
              ? 'Find optional tools for tasks, skills, notes, goals, user questions, local services, TypeScript, reviews and history summaries. Select names or search a topic.'
              : 'Find optional tools by name or topic, including team delegation, read plans, tasks, skills, notes, goals, questions, commands, web search, docs, services, TypeScript, reviews and summaries.',
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              query: { type: 'string' },
              names: { type: 'array', items: { type: 'string' } },
              offset: { type: 'integer', minimum: 0 },
            },
          },
        },
        execute(args, ctx) {
          ctx.signal.throwIfAborted()
          const names = args.names
          if (
            Object.keys(args).some((k) => !['names', 'query', 'offset'].includes(k)) ||
            (names !== undefined &&
              (!Array.isArray(names) ||
                !names.length ||
                names.some((n) => typeof n !== 'string') ||
                args.query !== undefined ||
                args.offset !== undefined)) ||
            (args.query !== undefined && typeof args.query !== 'string') ||
            (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0))
          )
            return {
              errorCode: 'INVALID_TOOL_QUERY',
              content: 'Search by query and offset, or select exact names.',
            }
          const items = names && [...new Set(names)].map((n) => catalog.read(n)).filter(Boolean)
          const page = items
            ? { items, total: items.length }
            : catalog.search(args.query ?? '', { offset: args.offset, limit: 5 })
          for (const item of page.items)
            if (!selected.has(item.name)) queued.set(item.name, handlers.get(item.name))
          return { content: JSON.stringify(page), inline: true }
        },
      },
      takeSelected() {
        const additions = [...queued.values()]
        for (const name of queued.keys()) selected.add(name)
        queued.clear()
        return additions
      },
    }
  }
  return { initial, open: optional.length ? open : undefined }
}
