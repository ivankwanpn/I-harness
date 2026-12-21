import { createToolCatalog, toolDiscoveryNames } from '@ih-neo/tool-discovery'

/**
 * Create the host-fallback discovery controls per live turn. A listing is metadata until the
 * next model request consumes the selected names. `profile` is injected by the host/model adapter;
 * it is never read from mutable process environment.
 */
export function sessionToolCatalog(tools, version = 2, canDelegate = () => false, { profile = 'canonical', programRegistry = false } = {}) {
  const names = toolDiscoveryNames(profile)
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
      // Only public definition fields cross into the catalog. Host handlers and private
      // extension metadata stay outside; the catalog sanitizes the schema on inspection.
      tools: available.map((t) => ({
        name: t.definition.name,
        description: t.definition.description,
        inputSchema: t.definition.inputSchema,
        effect: t.effect,
        availability: 'deferred',
      })),
      allowedNames: new Set(handlers.keys()),
    })
    const selected = new Set(),
      queued = new Map()
    let directLookup
    return {
      bindDirectLookup(lookup) {
        directLookup = lookup
      },
      tool: {
        effect: 'read',
        requiresLiveAdmission: false,
        definition: {
          name: names.search,
          description:
            version === 1
              ? 'Search metadata for optional tools (tasks, skills, notes, goals, questions, services, TypeScript, reviews, summaries), or select exact canonical names. Only the current authorized catalog is visible; selected tools become available on the next model request.'
              : 'Search metadata for optional tools by name or topic, or select exact canonical names. Covers team delegation, read plans, tasks, skills, notes, goals, questions, commands, web search, docs, services, TypeScript, reviews and summaries. Only the current authorized catalog is visible; selected tools become available on the next model request, not in this response.',
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              query: {
                type: 'string',
                description:
                  'Name or topic keywords. Omit or use an empty string to browse eligible deferred tools in name order.',
              },
              names: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Exact case-sensitive canonical names to select. Cannot be combined with query or offset.',
              },
              offset: {
                type: 'integer',
                minimum: 0,
                description: 'Zero-based result offset for paging query results.',
              },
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
      additionalTools: [
        {
          effect: 'read',
          // Pure metadata/schema lookup over an immutable authorized catalog snapshot. It has no
          // selection side effect (unlike the search/select tool above), so the host may opt in
          // to overlapping safe read bodies. Default core dispatch stays serial.
          concurrencySafe: true,
          requiresLiveAdmission: false,
          definition: {
            name: names.details,
            description:
              'Inspect the public definition and input schema of an already offered or authorized deferred tool. Read-only: does not select, authorize, grant or execute the tool. Unknown and unauthorized names are indistinguishable.',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              required: ['name'],
              properties: {
                name: {
                  type: 'string',
                  description: 'Exact case-sensitive canonical name from the authorized catalog.',
                },
              },
            },
          },
          execute(args, ctx) {
            ctx.signal.throwIfAborted()
            if (
              args == null ||
              typeof args !== 'object' ||
              Array.isArray(args) ||
              Object.keys(args).some((key) => key !== 'name') ||
              typeof args.name !== 'string' ||
              args.name === ''
            )
              return {
                errorCode: 'INVALID_TOOL_DETAILS_REQUEST',
                content: 'Provide exactly one canonical tool name.',
              }
            let details = catalog.inspect(args.name)
            // Registry programs can query the same scoped metadata as a direct
            // call. Fixed host programs retain their deferred-only contract.
            if (!details && (!ctx.nestedCall || programRegistry)) {
              const offered = directLookup?.(args.name)
              if (offered) {
                details = createToolCatalog({
                  tools: [{ ...offered, availability: 'available' }],
                  allowedNames: [args.name],
                }).inspect(args.name)
              }
            }
            if (!details)
              return {
                errorCode: 'TOOL_NOT_FOUND',
                content: 'No authorized tool matches that name.',
              }
            return { content: JSON.stringify(details), inline: true }
          },
        },
      ],
      inputAliases: Object.fromEntries(names.inputAliases.map((alias) => [alias, names.search])),
      /** Complete authorized deferred subset; only the core native opt-in mounts these handlers. */
      nativeCandidates() {
        return [...available]
      },
      /** Pure host-authorized metadata search used to answer client-executed tool_search_call. */
      nativeSearch(args) {
        if (args === null || typeof args !== 'object' || Array.isArray(args)) return []
        const keys = Object.keys(args)
        const { names, query, offset } = args
        if (keys.some((key) => !['names', 'query', 'offset'].includes(key))) return []
        if (names !== undefined) {
          if (!Array.isArray(names) || !names.length || names.some((name) => typeof name !== 'string') || query !== undefined || offset !== undefined)
            return []
          return [...new Set(names)].map((name) => handlers.get(name)).filter(Boolean)
        }
        if (query !== undefined && typeof query !== 'string') return []
        if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) return []
        return catalog
          .search(query ?? '', { offset, limit: 5 })
          .items.map((item) => handlers.get(item.name))
          .filter(Boolean)
      },
      takeSelected() {
        // The local reader must be callable in the very program that fetches
        // a paged response. Only bind an independently eligible catalog tool.
        if (programRegistry && queued.has('web_fetch') && handlers.has('read_saved_output') &&
            !selected.has('read_saved_output')) queued.set('read_saved_output', handlers.get('read_saved_output'))
        const additions = [...queued.values()]
        for (const name of queued.keys()) selected.add(name)
        queued.clear()
        return additions
      },
    }
  }
  return { initial, open: optional.length ? open : undefined }
}
