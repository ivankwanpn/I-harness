import { createToolCatalog, toolSearchNames as names } from '@ih-neo/tool_search'
import { discoveredTools } from './discovered-tools.mjs'

// Keep the initial catalog useful without copying tool descriptions or
// schemas into every request. Large catalogs stay searchable in full.
function describeSearch(handlers) {
  const names = [...handlers.keys()].sort()
  let hint = 'Search optional tools by query or select exact names. Matches load on the next model request. Call tools already offered directly.'
  for (const [i, name] of names.entries()) {
    if (hint.length + name.length + 16 > 1024) return hint + ' …'
    hint += (i ? ', ' : ' Searchable: ') + name
  }
  return hint
}

/**
 * Create the host-fallback discovery controls per live turn. A listing is metadata until the
 * next model request consumes the selected names.
 */
export function sessionToolCatalog(tools, version = 2, canDelegate = () => false, {
  programRegistry = false, log, currentApproval,
} = {}) {
  const optional = tools.filter((t) => t.deferred === true)
  const deferredNames = new Set(optional.map(t => t.definition.name))
  const initial = tools.filter((t) => t.deferred !== true)
  const remembered = log && optional.length ? discoveredTools(log, optional, names) : undefined
  function eligible(t, policy, restricted) {
    return (t.definition.name !== 'start_team' || canDelegate()) &&
      (t.definition.name !== 'code_mode' || ['scoped', 'ask-changes'].includes(policy)) &&
      (t.requiredApprovalPolicy === undefined || t.requiredApprovalPolicy === policy) &&
      (!t.confirmEachCall || (!restricted && ['ask-changes', 'ask-all', 'delegate', 'full-access'].includes(policy)))
  }
  function open(live, approval = 'scoped', restrictConfirmedTools = () => false) {
    // Crossing scoped closes per-call tools until the next turn, even if the
    // operator later returns to the policy under which this catalog opened.
    const restricted = restrictConfirmedTools()
    const admitted = optional.filter(t => (live || t.requiresLiveAdmission === false) && eligible(t, approval, restricted))
    if (!admitted.length) return
    let snapshot
    function current() {
      const policy = currentApproval?.() ?? approval
      const blocked = restrictConfirmedTools()
      const available = admitted.filter(t => eligible(t, policy, blocked))
      if (snapshot && available.length === snapshot.handlers.size &&
          available.every(t => snapshot.handlers.has(t.definition.name))) return snapshot
      const handlers = new Map(available.map(t => [t.definition.name, t]))
      const catalog = createToolCatalog({
        tools: available.map(t => ({
          name: t.definition.name,
          description: t.definition.description,
          inputSchema: t.definition.inputSchema,
          effect: t.effect,
          availability: 'deferred',
        })),
        allowedNames: new Set(handlers.keys()),
      })
      snapshot = { handlers, catalog, description: describeSearch(handlers) }
      return snapshot
    }
    const selected = new Set()
    const queued = new Set(remembered?.())
    let directLookup
    return {
      hasRetained: queued.size > 0,
      searchDescription: () => current().description,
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
          const { catalog } = current()
          const items = names && [...new Set(names)].map((n) => catalog.read(n)).filter(Boolean)
          const page = items
            ? { items, total: items.length }
            : catalog.search(args.query ?? '', { offset: args.offset, limit: 5, lexicalFallback: true })
          const matches = page.items.map(item => {
            if (selected.has(item.name)) return { ...item, availability: 'available' }
            queued.add(item.name)
            return item
          })
          return { content: JSON.stringify({ ...page, items: matches }), inline: true }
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
            let details = current().catalog.inspect(args.name)
            if (details && selected.has(args.name) && (!ctx.nestedCall || programRegistry))
              details = { ...details, availability: 'available' }
            // Registry programs can query the same scoped metadata as a direct
            // call. Fixed host programs retain their deferred-only contract.
            if (!details && !deferredNames.has(args.name) && (!ctx.nestedCall || programRegistry)) {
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
      /** Complete authorized deferred subset; only the core native opt-in mounts these handlers. */
      nativeCandidates() {
        return [...current().handlers.values()]
      },
      /** Pure host-authorized metadata search used to answer client-executed tool_search_call. */
      nativeSearch(args) {
        if (args === null || typeof args !== 'object' || Array.isArray(args)) return []
        const { handlers, catalog } = current()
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
          .search(query ?? '', { offset, limit: 5, lexicalFallback: true })
          .items.map((item) => handlers.get(item.name))
          .filter(Boolean)
      },
      takeSelected() {
        if (!queued.size) return []
        const { handlers } = current()
        // The local reader must be callable in the very program that fetches
        // a paged response. Only bind an independently eligible catalog tool.
        if (programRegistry && queued.has('web_fetch') && handlers.has('web_fetch') &&
            !selected.has('read_saved_output')) queued.add('read_saved_output')
        const additions = []
        for (const name of queued) {
          const tool = handlers.get(name)
          if (!tool) continue
          selected.add(name)
          additions.push(tool)
        }
        queued.clear()
        return additions
      },
    }
  }
  return { initial, open: optional.length ? open : undefined }
}
