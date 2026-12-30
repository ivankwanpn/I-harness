import {
  discoverGuides,
  guideMetadata,
  instructionBytes,
  defaultInstructionBytes,
  instructionSourceBytes,
  modelGuides,
  guideDirectories,
  instructionNames,
} from '@ih-neo/project-instructions'
import { workspaceFileReader } from '@ih-neo/workspace-tools'
import { readToolContext, renderToolContent } from '@ih-neo/contracts'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { planReads } from './read-plan.mjs'
import path from 'node:path'

export function configuredInstructionBytes(value = process.env.IH_NEO_INSTRUCTION_BYTES) {
  if (value === undefined || value === '') return defaultInstructionBytes
  if (typeof value === 'string' && !/^\d+$/.test(value)) return instructionBytes(NaN)
  return instructionBytes(Number(value))
}
/** Open only the view selected by the host. All reads use the existing bounded file ports. */
export function guidanceSource(workspace, identity, proposal, budget = defaultInstructionBytes) {
  let workingReader
  return async (signal, revision) => {
    signal.throwIfAborted()
    const tree = proposal && (await proposal.fileSnapshot(signal, revision))
    if (!tree)
      workingReader ??= workspaceFileReader(workspace, identity).catch((cause) => {
        workingReader = undefined
        throw cause
      })
    const read = tree?.read ?? (await workingReader)
    return {
      kind: tree ? 'proposal' : 'workspace',
      ...(tree && { revision: tree.revision, existing: tree.existing }),
      async read(file, offset, maxBytes, version, signal) {
        try {
          return await read(
            { path: file, offset, maxBytes, ...(version && { version }) },
            signal,
            instructionSourceBytes(budget),
          )
        } catch (e) {
          signal.throwIfAborted()
          if (['ENOENT', 'ENOTDIR', 'FILE_NOT_FOUND', 'NOT_A_FILE'].includes(e.code)) return
          if (identity?.excludedRoots && e.code === 'WORKSPACE_PATH_DENIED') return
          throw e
        }
      },
    }
  }
}
const message = (files) =>
  Object.freeze({
    role: 'user',
    source: 'workspace',
    content:
      (files[0]?.scope === '<global>'
        ? 'User preferences apply across projects. Project guidance applies to its directory and descendants. More specific guidance applies within its scope. Follow the current user request and host permissions.\n'
        : 'Guidance from project files in the selected workspace. Each file applies to its directory and descendants. More specific guidance applies within its scope. Follow the current user request and the host permissions.\n') +
      JSON.stringify(modelGuides(files)),
  })
const prefixFor = (chain) => (chain.files.length ? { chain, message: message(chain.files) } : undefined)
const explicit =
  'Project guidance is available through approved read_file calls. Check AGENTS.override.md, AGENTS.md or CLAUDE.md in the relevant directory when needed.'
function code(e) {
  return typeof e?.code === 'string' && /^[A-Z][A-Z0-9_]{0,70}$/.test(e.code)
    ? e.code
    : 'INSTRUCTION_SOURCE_UNAVAILABLE'
}
const fileTools = new Set(['read_file', 'read_files', 'list_directory', 'create_file', 'edit_file', 'apply_patch', 'run_code'])
// A stopped read plan can still report successfully completed reads.
const canCarryGuidance = (tool, failed) => tool === 'code_mode' || (!failed && fileTools.has(tool))
const signature = (f) =>
  JSON.stringify([
    f.path,
    f.status ?? 'loaded',
    f.textSha256 ?? (typeof f.text === 'string' ? createHash('sha256').update(f.text).digest('hex') : null),
    f.code ?? null,
    f.status === 'partial' ? f.totalBytes : null,
  ])
function remember(history, files) {
  for (const f of files)
    if (f && typeof f.scope === 'string' && typeof f.path === 'string')
      history.set(f.scope, { path: f.path, signature: f.status === 'removed' ? 'absent' : signature(f) })
}
function rememberContext(seen, context) {
  if (context?.kind === 'project-instructions' && Array.isArray(context.files)) remember(seen, context.files)
}
function rememberExcerpt(seen, result) {
  if (!result || !canCarryGuidance(result.tool, result.isError)) return
  const text = result.displayExcerpt
  if (typeof text !== 'string') return
  const body = readToolContext(text)
  if (body) return rememberContext(seen, body.modelContext)
  // renderToolContent puts context first. An output page may end after the
  // complete files array but inside another field, such as goalEvidence.
  if (!text.startsWith('{"modelContext":')) return
  for (const end of text.matchAll(/\](?=[,}]|$)/g)) {
    const prefix = readToolContext(text.slice(0, end.index + 1) + '}}')
    if (prefix?.modelContext?.files) return rememberContext(seen, prefix.modelContext)
  }
}
/** Only file calls and their selected receipts can establish visible guidance. */
function rememberResults(seen, messages, start, end, active) {
  const calls = new Map()
  const contextKey = active?.mode === 'outputs' ? 'modelContext' : '"modelContext"'
  for (let i = start; i < end; i++) {
    const m = messages[i]
    if (m.role === 'assistant') {
      calls.clear()
      for (const call of m.toolCalls ?? []) if (active || fileTools.has(call.name)) calls.set(call.id, call.name)
      if (active && active.mode !== 'outputs' && !m.toolCalls) {
        const marker = readToolContext(m.content)
        if (
          marker?.projection === 'active-turn-evidence' &&
          marker.throughRevision === active.throughRevision &&
          Array.isArray(marker.recentRecorded?.results)
        )
          for (const result of marker.recentRecorded.results) rememberExcerpt(seen, result)
      }
    } else if (m.role === 'tool') {
      const tool = calls.get(m.callId)
      if (!canCarryGuidance(tool, m.isError) || !m.content.includes(contextKey)) continue
      const body = readToolContext(m.content)
      if (
        active?.mode === 'outputs' &&
        body?.projection === 'active-turn-output' &&
        body.tool === tool &&
        body.callId === m.callId
      )
        rememberExcerpt(seen, body)
      rememberContext(seen, body?.modelContext)
    }
  }
}
function seenIn({ messages, historyMessageCount, activeContext }, prefix) {
  const seen = new Map()
  const start = activeContext ? (historyMessageCount ?? 0) : messages.length
  rememberResults(seen, messages, 0, start)
  // The pinned root supersedes completed history, but an active write can supersede it in turn.
  if (prefix) remember(seen, prefix.chain.files.filter((f) => f.scope === '.'))
  if (activeContext) rememberResults(seen, messages, start, messages.length, activeContext)
  return seen
}
/** Per-input source projection. Only the candidate actually issued pins context for a live provider continuation. */
export function projectGuidance({
  openSource,
  withUserInstructions,
  kind,
  workspace,
  limit,
  maxRequestBytes,
  onNotice,
  approvalState,
}) {
  function mayDiscover(state) {
    if (!state?.allowed) return false
    const live = approvalState?.()
    if (live?.inputId === state.id && live.start === state.start && live.policy === 'ask-all') return false
    return true
  }
  const turns = new WeakMap()
  async function discover(targets, signal, includeRoot, revision, owner = signal) {
    const empty = { kind, directories: [], files: [] }
    if (!limit) return empty
    let directories
    try {
      directories = guideDirectories(targets, includeRoot)
    } catch {
      return { ...empty, issue: 'INVALID_INSTRUCTION_PATH' }
    }
    if (!directories.length) return empty
    try {
      const source = await openSource(signal, revision)
      const scoped = turns.get(owner)?.userLocation?.projectSource?.(source) ?? source
      return await discoverGuides(scoped, targets, {
        signal,
        maxBytes: limit,
        includeRoot,
      })
    } catch (error) {
      signal.throwIfAborted()
      return { ...empty, directories, issue: code(error) }
    }
  }
  function stateFor(req) {
    // A redirected sample changes transport, never the owner of the
    // instruction prefix or its per-file guidance.
    const owner = req.turnSignal ?? req.signal
    let state = turns.get(owner)
    if (state && state.id === req.inputId && state.start === req.start) return state
    const allowed = limit > 0 && req.approval !== 'ask-all' && req.purpose !== 'aside'
    state = {
      id: req.inputId,
      start: req.start,
      allowed,
      seen: new Map(),
      pending: new Map(),
      pendingScopes: new Map(),
      sent: new WeakMap(),
      pinned: false,
    }
    turns.set(owner, state)
    if (allowed || (withUserInstructions && limit > 0 && req.purpose !== 'aside')) {
      // Only the initial projection reads user settings. File tool results,
      // history, and child payloads must never acquire a copy of them.
      state.root = (async () => {
        req.signal.throwIfAborted()
        state.userLocation = await withUserInstructions?.location?.()
        const project = allowed ? await discover([], req.signal, true, undefined, owner) : { kind, files: [] }
        const chain = withUserInstructions
          ? await withUserInstructions(project, limit, req.signal, state.userLocation)
          : project
        return { chain, project, prefix: prefixFor(chain) }
      })()
    }
    return state
  }
  function notice(ctx, action, chain, mode) {
    try {
      const metadata = guideMetadata(chain)
      if (action === 'turn' && mode === 'request-budget')
        metadata.files = metadata.files.map(({ scope, path, totalBytes }) => ({
          scope,
          path,
          totalBytes,
          status: 'omitted',
          bytes: 0,
        }))
      onNotice?.({
        type: 'project/instructions',
        inputId: ctx.inputId,
        start: ctx.start,
        action,
        mode,
        ...metadata,
        ...(chain.issue && { issue: chain.issue }),
      })
    } catch {
      /* Diagnostics cannot settle a tool or model. */
    }
  }
  function project(req, state, prefix, withUpdates, systemPrompt) {
    const fresh = []
    let messages = req.messages
    if (state.hasReplacements || state.pending.size) {
      const lastBatch = state.pending.size
        ? messages.findLastIndex((m) => m.role === 'assistant' && m.toolCalls?.length)
        : -1
      messages = messages.map((m, i) => {
        const prior = state.sent.get(m)
        if (prior) return prior
        // A detached batch can leave only completed calls, whose IDs may be reused.
        if (lastBatch < (req.historyMessageCount ?? 0) || i <= lastBatch || m.role !== 'tool') return m
        const p = state.pending.get(m.callId)
        if (!p) return m
        let content = m.content
        if (content === p.decorated) {
          if (!withUpdates) content = p.original
        } else {
          // Earlier journals retain their original fact shape. A current journal
          // also attaches the observation to any smaller paging receipt.
          let body
          try {
            body = JSON.parse(content)
          } catch {
            /* Text results have no attached observation. */
          }
          const attached = body?.modelContext,
            own = p.guidance
          const embedded =
            attached &&
            typeof attached === 'object' &&
            !Array.isArray(attached) &&
            Object.entries(own).every(
              ([key, val]) => Object.hasOwn(attached, key) && isDeepStrictEqual(attached[key], val),
            )
          if (withUpdates && !embedded) content = renderToolContent(content, p.context)
          if (!withUpdates && embedded) {
            const { modelContext, ...rest } = body
            const other = Object.fromEntries(
              Object.entries(modelContext).filter(([key]) => !Object.hasOwn(own, key)),
            )
            content = Object.keys(other).length
              ? JSON.stringify({ modelContext: other, ...rest })
              : JSON.stringify(rest)
          }
        }
        const visible = content === m.content ? m : Object.freeze({ ...m, content })
        fresh.push({ base: m, visible, p, withUpdates })
        return visible
      })
    }
    return {
      prefix,
      fresh,
      request: {
        ...req,
        messages: prefix ? [prefix.message, ...messages] : messages,
        ...(prefix &&
          Number.isSafeInteger(req.historyMessageCount) && {
            historyMessageCount: req.historyMessageCount + 1,
            historyMessageOffset: (req.historyMessageOffset ?? 0) + 1,
          }),
        instructions: [
          systemPrompt,
          req.approval === 'ask-all' &&
          limit &&
          req.purpose !== 'aside' &&
          req.tools?.some((t) => t.name === 'read_file' || t.name === 'run_code')
            ? explicit
            : '',
          req.instructions,
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
    }
  }
  function issue(req, state, root, chosen) {
    if (req.purpose === 'aside') return
    // A rejected first packet never established what the model saw. The
    // replacement has a different history but retains the same root prefix.
    const pin = !state.pinned || (req.contextRetry === 1 && !req.activeContext)
    // Pricing is speculative. Only a newly issued projection replaces the visible
    // receipts. Ordinary continuations append to it, including within the same epoch.
    const rebuild = pin || req.activeContext?.epoch !== state.activeEpoch
    if (rebuild && state.allowed) {
      state.activeEpoch = req.activeContext?.epoch
      state.seen = seenIn(chosen.request, chosen.prefix)
    }
    if (pin) {
      state.pinned = true
      state.prefix = chosen.prefix
      const omitted = root?.prefix && !chosen.prefix
      state.deferredRoot = Boolean(omitted && root.project.files.length)
      const mode = !limit
        ? 'disabled'
        : omitted
          ? 'request-budget'
          : !state.allowed
            ? 'explicit-reads'
            : root?.chain.issue
              ? 'unavailable'
              : 'automatic'
      notice(req, 'turn', chosen.prefix?.chain ?? root?.chain ?? { kind, files: [] }, mode)
    }
    for (const { base, visible, p, withUpdates } of chosen.fresh) {
      if (base !== visible) {
        state.sent.set(base, visible)
        state.hasReplacements = true
      }
      if (withUpdates && !rebuild) remember(state.seen, p.files)
      notice(req, 'tool', p.chain, withUpdates ? 'tool-result' : 'request-budget')
    }
    state.pending.clear()
    state.pendingScopes.clear()
  }
  function wrap(model, systemPrompt, recoveryContext) {
    // This is session data, not a new system instruction. Keep the active
    // user input last, and never expose the parent's handoff to an aside.
    function attach(req, state) {
      if (!recoveryContext || req.purpose === 'aside') return req
      const content = recoveryContext(req.inputId)
      if (state.handoff?.content !== content) {
        state.handoff = content ? Object.freeze({ role: 'user', content }) : null
      }
      if (!state.handoff) return req
      const n = req.historyMessageCount ?? 0
      return { ...req, messages: [...req.messages.slice(0, n), state.handoff, ...req.messages.slice(n)],
        historyMessageCount: n + 1 }
    }
    // Resolve once per candidate, including when pricing a leaner variant.
    async function context(req) {
      const state = stateFor(req),
        root = await state.root
      req.signal.throwIfAborted()
      req = attach(req, state)
      let prompt = typeof systemPrompt === 'function' ? systemPrompt(req.tools, req.inputId, req) : systemPrompt
      if (typeof prompt?.then === 'function') {
        prompt = await prompt
        req.signal.throwIfAborted()
      }
      return { req, state, root, prompt }
    }
    return {
      ...(model.activeContextReset && { activeContextReset: model.activeContextReset }),
      ...(model.extensions?.length && { extensions: model.extensions }),
      ...(model.retainProviderContinuation && {
        retainProviderContinuation: (continuation) => model.retainProviderContinuation(continuation),
      }),
      ...(model.isContextRejection && { isContextRejection: (e) => model.isContextRejection(e) }),
      async generate(request, emit) {
        const { req, state, root, prompt } = await context(request)
        const chosen = project(req, state, state.pinned ? state.prefix : root?.prefix, true, prompt)
        issue(req, state, root, chosen)
        return model.generate(chosen.request, emit)
      },
      ...(model.prepare && {
        async prepare(request) {
          const { req, state, root, prompt } = await context(request)
          let chosen = project(req, state, state.pinned ? state.prefix : root?.prefix, true, prompt)
          let candidate = await model.prepare(chosen.request)
          const window = req.historyWindow
          const expanding = window?.budgetSource === 'default' && window.budgetBytes > window.configuredBytes
          if (
            maxRequestBytes !== undefined &&
            (!expanding || state.pinned) &&
            candidate.measurement?.bodyBytes > maxRequestBytes &&
            ((!state.pinned && chosen.prefix) || chosen.fresh.length)
          ) {
            // Price the unchanged project prefix before dropping it. Once issued,
            // only fresh tool context can be removed from a continuation.
            const alternatives = [state.prefix]
            if (!state.pinned && root?.project.files.length && root.chain.files[0]?.scope === '<global>')
              alternatives.unshift(prefixFor(root.project))
            for (const prefix of alternatives) {
              req.signal.throwIfAborted()
              const lean = project(req, state, prefix, false, prompt)
              const priced = await model.prepare(lean.request)
              if (priced.measurement?.bodyBytes <= maxRequestBytes) {
                candidate = priced
                chosen = lean
                break
              }
            }
          }
          return {
            measurement: candidate.measurement,
            generate(emit) {
              issue(req, state, root, chosen)
              return candidate.generate(emit)
            },
          }
        },
      }),
    }
  }
  function afterTool(tool) {
    const name = tool.definition.name
    if (!canCarryGuidance(name)) return tool
    return {
      ...tool,
      async execute(args, ctx) {
        const output = await tool.execute(args, ctx),
          state = turns.get(ctx.turnSignal ?? ctx.signal)
        if (
          !canCarryGuidance(name, output.errorCode) ||
          !mayDiscover(state) ||
          state.id !== ctx.inputId ||
          state.start !== ctx.start ||
          ctx.signal.aborted
        )
          return output
        try {
          const value = JSON.parse(output.content)
          const paths =
            name === 'apply_patch'
              ? value.changes.flatMap((c) => (c.to ? [c.path, c.to] : [c.path]))
              : name === 'read_files'
                ? value.files.filter(file => !file.errorCode && typeof file.version === 'string').map(file => file.path)
                : [value.path]
          const reads =
            name === 'code_mode'
              ? planReads(value)
              : paths.map((p) => ({
                  path: p,
                  directory: name === 'list_directory',
                  revision: value.revision,
                }))
          if (!reads.length) return output
          const targets = reads.map(({ path: p, directory }) => ({
            path:
              kind === 'workspace'
                ? path.relative(workspace, path.resolve(workspace, p)).split(path.sep).join('/')
                : p,
            directory,
          }))
          const rootWrite = tool.effect === 'write' && targets.some((t) => instructionNames.includes(t.path))
          const chain = await discover(
            targets,
            ctx.signal,
            state.deferredRoot || rootWrite,
            reads.at(-1).revision,
            ctx.turnSignal ?? ctx.signal,
          )
          if (ctx.signal.aborted || !mayDiscover(state)) return output
          if (chain.issue) {
            notice(ctx, 'lookup', chain, 'unavailable')
            return output
          }
          const previous = (scope) => state.pendingScopes.get(scope) ?? state.seen.get(scope)
          const files = chain.files.filter((f) => previous(f.scope)?.signature !== signature(f))
          for (const dir of chain.directories) {
            const scope = dir || '.',
              prior = previous(scope)
            if (prior && prior.signature !== 'absent' && !chain.files.some((f) => f.scope === scope))
              files.push({ scope, path: prior.path, status: 'removed', bytes: 0 })
          }
          if (!files.length) return output
          const id = ctx.turnSignal && ctx.outerCallId ? ctx.outerCallId : ctx.callId
          const prior = state.pending.get(id)
          const all = prior ? [...prior.chain.files, ...files] : files
          const projected = modelGuides(all)
          const context = JSON.stringify({ kind: 'project-instructions', files: projected })
          remember(state.pendingScopes, projected)
          state.pending.set(id, {
            guidance: { kind: 'project-instructions', files: projected },
            original: output.content,
            decorated: renderToolContent(output.content, context),
            context,
            files: projected,
            chain: { ...chain, files: all },
          })
          // Program output is selected by the guest. Attach host guidance
          // separately to the enclosing step, regardless of that selection.
          if (ctx.turnSignal && ctx.outerCallId) return output
          return { ...output, modelContext: context }
        } catch (error) {
          if (!ctx.signal.aborted)
            notice(ctx, 'lookup', { kind, files: [], issue: code(error) }, 'unavailable')
          // Instruction discovery must preserve a completed read or a committed proposal edit.
          return output
        }
      },
    }
  }
  function afterProgram(tool) {
    return {
      ...tool,
      async execute(args, ctx) {
        const output = await tool.execute(args, ctx)
        const state = turns.get(ctx.turnSignal ?? ctx.signal)
        const pending = state?.pending.get(ctx.callId)
        if (!pending || !mayDiscover(state) || state.id !== ctx.inputId || state.start !== ctx.start)
          return output
        return { ...output, modelContext: JSON.stringify({
          ...(readToolContext(output.modelContext) ?? {}), ...pending.guidance,
        }) }
      },
    }
  }
  return { wrap, afterTool, afterProgram }
}
