import {
  createRecordedOutputIndex,
  recordedOutputCursorScope,
  recordedOutputRef,
  createCompletedOutputViews,
  historyByteBudget,
  isPageableToolOutput,
} from '@ih-neo/history-context'
import {
  enumerateCommittedOutputs,
  readCommittedOutputAt,
  trackTextRecords,
} from '@ih-neo/commit-log-journal'
import { programWebResults } from './ptc-web-results.mjs'
import { PTC_CALL_REF, readCallPage } from './ptc-call-evidence.mjs'
import { readForkOutputRecords } from './fork-history.mjs'
import { withResource } from './resource.mjs'

const lost = Object.freeze({ kind: 'unavailable', reason: 'unavailable' })
const stale = Object.freeze({ kind: 'unavailable', reason: 'stale-cursor' })
const badCursor = Object.freeze({ kind: 'unavailable', reason: 'invalid-cursor' })
const failed = (outcome) => ({
  sessionId: null,
  birth: null,
  headAnchor: null,
  async page() {
    return outcome
  },
  dispose() {},
})
const hidden = (e) =>
  [
    'WORKSPACE_MISMATCH',
    'SESSION_LOCATION_CONFLICT',
    'FORK_OUTPUT_EVIDENCE_INVALID',
    'STALE_HISTORY_CURSOR',
  ].includes(e?.code)

/** Borrow a validated log only while capturing the selected snapshot. Returned pages cannot modify it. */
async function capture(log, { birth, cursor, throughRevision }, signal) {
  signal?.throwIfAborted()
  const raw = log.records(),
    observed = raw[0]?.digest
  if (!log.open || !observed || (birth !== undefined && birth !== observed)) return failed(lost)
  const top = throughRevision ?? raw.length - 1
  if (!Number.isSafeInteger(top) || top < 0 || top >= raw.length) return failed(lost)
  let head = top + '.' + raw[top].digest
  if (cursor !== undefined) {
    const hint = recordedOutputCursorScope(cursor)
    if (!hint) return failed(badCursor)
    const n = Number(hint.headAnchor.split('.')[0])
    if (
      hint.birth !== observed ||
      !Number.isSafeInteger(n) ||
      n < 0 ||
      n > top ||
      n + '.' + raw[n]?.digest !== hint.headAnchor
    )
      return failed(stale)
    head = hint.headAnchor
  }
  const native = await enumerateCommittedOutputs(log, { sourceBirth: observed, throughAnchor: head, signal })
  signal?.throwIfAborted()
  const inherited = await readForkOutputRecords(log.header(), observed, signal)
  const index = await createRecordedOutputIndex(
    {
      sessionId: log.sessionId,
      birth: observed,
      headAnchor: head,
      records: inherited.length ? [...inherited, ...native.rows] : native.rows,
    },
    signal,
  )
  const sessionId = log.sessionId,
    controller = new AbortController()
  const scopeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  return {
    sessionId,
    birth: observed,
    headAnchor: head,
    async page(query, pageSignal) {
      const active = pageSignal ? AbortSignal.any([scopeSignal, pageSignal]) : scopeSignal
      active.throwIfAborted()
      const reply = await index.page(query, active)
      active.throwIfAborted()
      return reply.kind === 'unavailable' ? reply : { ...reply, sessionId, birth: observed, headAnchor: head }
    },
    dispose() {
      controller.abort()
      index.dispose()
    },
  }
}

/** @typedef {import('@ih-neo/history-context').RecordedOutputQuery} OutputQuery */
/** @typedef {import('@ih-neo/history-context').RecordedOutputPage & {readonly sessionId?:string,readonly birth?:string,readonly headAnchor?:string}} OutputPage */
/** @typedef {{readonly sessionId:string|null,readonly birth:string|null,readonly headAnchor:string|null,page(query:OutputQuery,signal?:AbortSignal):Promise<OutputPage>,dispose():void}} SavedOutputReader */
/** No writer is acquired. Unrelated or replaced generations reveal no result metadata. */
export function workspaceOutputs({ location, signal: owner }) {
  return {
    ref: recordedOutputRef,
    /** @param {string} id @param {{birth?:string,cursor?:string}} [options] @param {AbortSignal} [signal] @returns {Promise<SavedOutputReader>} */
    async open(id, options = {}, signal) {
      const active = owner && signal ? AbortSignal.any([owner, signal]) : (signal ?? owner)
      active?.throwIfAborted()
      try {
        const reader = await location(id).read(true)
        if (!reader) return failed(lost)
        return await withResource(reader, (log) => capture(log, options, active))
      } catch (e) {
        active?.throwIfAborted()
        if (hidden(e)) return failed(lost)
        throw e
      }
    },
  }
}

/** Optional link in an already-paged live result. A ref identifies evidence and grants no execution authority. */
export function publishedOutputRef(log, revision, name, rawContent) {
  // The publisher already committed this result. Linking it needs only the two verified records.
  const at = trackTextRecords(log),
    entry = at(revision),
    result = entry?.record.fact
  if (result?.type !== 'tool/result' || result.content !== rawContent) return
  const request = at(result.request)?.record.fact
  if (
    request?.type !== 'tool/request' ||
    request.start !== result.start ||
    request.inputId !== result.inputId ||
    !request.calls.some((c) => c.id === result.callId && c.name === name)
  )
    return
  return recordedOutputRef(log.records()[0].digest, entry.anchor)
}

/** Build display excerpts only for selected completed results with independently verified source bytes. */
export function withRecordedOutputViews(log, bytes, selector, readMode) {
  const birth = log.records()[0].digest,
    budget = bytes === undefined ? undefined : historyByteBudget(bytes)
  let inherited
  const key = (source, inputId, start, revision, callId) =>
    JSON.stringify([source, inputId, start, revision, callId])
  const views = createCompletedOutputViews((turn, index) => {
    const m = turn.messages[index],
      revision = turn.revisions[index]
    if (m.role !== 'tool' || !log.open) return
    let record
    if (turn.sourceSessionId !== undefined) {
      if (!inherited) {
        inherited = new Map()
        for (const r of readForkOutputRecords(log.header(), birth)) {
          const k = key(r.sourceSessionId, r.inputId, r.start, r.revision, r.callId)
          inherited.set(k, inherited.has(k) ? null : r)
        }
      }
      record = inherited.get(key(turn.sourceSessionId, turn.inputId, turn.start, revision, m.callId))
    } else record = readCommittedOutputAt(log, revision, { sourceBirth: birth })
    if (
      !record ||
      record.provenance === 'inherited-view' ||
      record.start !== turn.start ||
      record.inputId !== turn.inputId ||
      record.callId !== m.callId
    )
      return
    return { ...record, ref: recordedOutputRef(record.sourceBirth, record.resultAnchor) }
  }, readMode)
  return (turns, current) =>
    views.select(selector, turns, current, budget, { preserveComplete: bytes !== undefined })
}
const string = { type: 'string' },
  integer = { type: 'integer' }
export function savedOutputTool(log, activeInput, owner, programLimits, openProgramJournal) {
  // A nested reader belongs to the outer run_code request in the journal.
  function validCaller(ctx) {
    if (!Number.isSafeInteger(ctx.request) || ctx.request <= ctx.start) return false
    const request = trackTextRecords(log)(ctx.request)?.record.fact
    const caller = ctx.nestedCall ? ctx.outerCallId : ctx.callId
    const expected = ctx.nestedCall ? 'run_code' : tool.definition.name
    return request?.type === 'tool/request' && request.inputId === ctx.inputId && request.start === ctx.start &&
      request.calls.some(call => call.id === caller && call.name === expected)
  }
  const web = programWebResults(log, programLimits, validCaller)
  // Share an immutable snapshot within a tool batch. A later request may see
  // new commits from this same turn; a cursor still owns its original cut.
  let retained,
    grant,
    closed = false
  const clear = () => {
    const prior = retained
    retained = undefined
    if (prior) {
      prior.signal.removeEventListener('abort', prior.clear)
      prior.controller.abort()
      void prior.snapshot.then(
        (s) => s.dispose(),
        () => {},
      )
    }
  }
  const unavailable = () => ({
    content: 'The recorded output is unavailable in this input.',
    errorCode: 'RECORDED_OUTPUT_UNAVAILABLE',
  })
  function usable(ctx) {
    const input = activeInput(ctx.inputId)
    return (
      !closed &&
      !owner?.aborted &&
      log.open &&
      !ctx.signal.aborted &&
      grant?.isActive() &&
      !grant.signal.aborted &&
      grant.signal === (ctx.nestedCall && ctx.turnSignal ? ctx.turnSignal : ctx.signal) &&
      grant.inputId === ctx.inputId &&
      grant.start === ctx.start &&
      ctx.sessionId === log.sessionId &&
      input?.status === 'started' &&
      input.start === ctx.start
    )
  }
  const tool = {
    deferred: true,
    requiresLiveAdmission: false,
    effect: 'read',
    definition: {
      name: 'read_saved_output',
      description:
        'Find or page committed tool results from earlier batches, including this turn. Use kind=find with a literal query, list to browse, or read with a ref and UTF-16 offset or 1-based line. A cursor keeps its original snapshot. Search PTC batches under run_code. The current batch is excluded. Inherited model views are labelled. Reading never reruns a tool.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', enum: ['list', 'find', 'read'] },
          ref: string,
          query: string,
          tool: string,
          inputId: string,
          cursor: string,
          offset: integer,
          line: integer,
          limit: integer,
        },
        required: ['kind'],
      },
    },
    async execute(args, ctx) {
      ctx.signal.throwIfAborted()
      if (!usable(ctx)) return unavailable()
      const page = web.read(args, ctx)
      if (page) return page
      if (!validCaller(ctx)) return unavailable()
      if (typeof args?.ref === 'string' && args.ref.startsWith(PTC_CALL_REF)) {
        if (!openProgramJournal) return unavailable()
        try {
          const journal = typeof openProgramJournal === 'function' ? openProgramJournal() : openProgramJournal
          const proof = await readCallPage(log, journal, args, ctx, programLimits)
          ctx.signal.throwIfAborted()
          return proof && usable(ctx) && validCaller(ctx) ? proof : unavailable()
        } catch {
          ctx.signal.throwIfAborted()
          return unavailable()
        }
      }
      const turnSignal = grant.signal
      // Exclude the entire caller batch, including already committed siblings.
      const high = ctx.request - 1
      const hint = args?.cursor === undefined ? undefined : recordedOutputCursorScope(args.cursor)
      if (args?.cursor !== undefined && !hint)
        return { content: 'The output cursor is invalid.', errorCode: 'RECORDED_OUTPUT_CURSOR_INVALID' }
      const raw = log.records(),
        birth = raw[0].digest,
        head = high + '.' + raw[high]?.digest
      const temporary = !!hint && hint.headAnchor !== head
      let promise
      if (temporary)
        promise = capture(
          log,
          { birth, throughRevision: high, cursor: args.cursor },
          owner ? AbortSignal.any([owner, ctx.signal]) : ctx.signal,
        )
      else {
        if (!retained || retained.signal !== turnSignal || retained.head !== head) {
          clear()
          const controller = new AbortController(),
            signals = [turnSignal, controller.signal, ...(owner ? [owner] : [])]
          const state = {
            signal: turnSignal,
            controller,
            head,
            snapshot: capture(log, { birth, throughRevision: high }, AbortSignal.any(signals)),
            clear: () => {
              if (retained === state) clear()
            },
          }
          retained = state
          turnSignal.addEventListener('abort', state.clear, { once: true })
        }
        promise = retained.snapshot
      }
      const snapshot = await promise
      let out
      try {
        if (!usable(ctx)) return unavailable()
        out = await snapshot.page(args, ctx.signal)
      } finally {
        if (temporary) snapshot.dispose()
      }
      ctx.signal.throwIfAborted()
      if (!usable(ctx)) return unavailable()
      if (out.kind === 'unavailable')
        return {
          content: JSON.stringify(out),
          errorCode:
            out.reason === 'invalid-query'
              ? 'INVALID_RECORDED_OUTPUT_QUERY'
              : out.reason.endsWith('cursor')
                ? 'RECORDED_OUTPUT_CURSOR_INVALID'
                : 'RECORDED_OUTPUT_UNAVAILABLE',
        }
      const content = JSON.stringify(out)
      return { content, ...(!isPageableToolOutput(content) && { inline: true }) }
    },
  }
  return {
    tool,
    web,
    begin(owner) {
      web.clear()
      clear()
      grant = owner
    },
    retire(inputId, start) {
      if (grant?.inputId === inputId && grant.start === start) {
        web.clear()
        clear()
        grant = undefined
      }
    },
    close() {
      closed = true
      web.clear()
      clear()
      grant = undefined
    },
  }
}
