import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readToolContext, renderToolContent } from '@ih-neo/contracts'
import type {
  CompletedTurn,
  HistorySelection,
  HistorySelector,
  HistoryWindow,
  Message,
} from '@ih-neo/contracts'
import { historyWindowBudget } from './history-budget.ts'
import { outputId, type RecordedOutputRecord } from './recorded-output-records.ts'
import { isPageableToolOutput } from './result-pages.ts'
import { splits, textPage } from './text-page.ts'

/** Immutable evidence already authenticated by the host for this completed result. */
export interface CompletedOutputSource {
  readonly ref: string
  readonly tool: string
  readonly content: string
  readonly modelContext?: string
  readonly provenance: RecordedOutputRecord['provenance']
  readonly sourceSessionId?: string
  readonly sourceBirth?: string
  readonly requestAnchor?: string
  readonly resultAnchor?: string
  readonly errorCode?: string
}

export type CompletedOutputLookup = (
  turn: CompletedTurn,
  messageIndex: number,
) => CompletedOutputSource | undefined

type ToolMessage = Extract<Message, { role: 'tool' }>
type Current = Parameters<HistorySelector>[1]
type OutputView = { readonly message: ToolMessage; readonly savedBytes: number }
type Candidate = {
  readonly index: number
  readonly tool: string
  readonly request: number
  view?: OutputView | null
}
const excerptUnits = 512
const digestPattern = /^[a-f0-9]{64}$/

function matchesAnchor(anchor: string | undefined, revision: number) {
  if (anchor === undefined) return true
  const prefix = revision + '.'
  return (
    typeof anchor === 'string' &&
    anchor.startsWith(prefix) &&
    anchor.length === prefix.length + 64 &&
    digestPattern.test(anchor.slice(prefix.length))
  )
}

// Only ordinary native workspace reads can use this shorter second tier.
// Keep file identity, not a claim that it is still current. Mixed batches,
// failed reads and additional instructions must never silently disappear.
type ReadMode = 'lead' | 'teammate'
const largeReadBytes = 4 * 1024
function fileView(content: string, tool: string, mode: ReadMode, ref: string, large: boolean) {
  let input
  try { input = JSON.parse(content) } catch { return }
  const pages = tool === 'read_files' ? input?.files : [input]
  if (!Array.isArray(pages) || !pages.length || pages.length > 6) return
  const files = []
  for (const [index, p] of pages.entries()) {
    if (tool === 'read_files' && p?.duplicateOf !== undefined) {
      const first = p.duplicateOf
      // A reference is valid only for the first complete row of the same path.
      if (!Number.isInteger(first) || first < 0 || first >= index || pages[first]?.path !== p.path ||
          pages.findIndex(row => row?.path === p.path) !== first ||
          Object.keys(p).some(key => key !== 'path' && key !== 'duplicateOf')) return
      files.push({ path: p.path, duplicateOf: first })
      continue
    }
    if (!p || p.errorCode || p.duplicateOf !== undefined || typeof p.path !== 'string' || typeof p.content !== 'string' ||
        typeof p.version !== 'string' || !digestPattern.test(p.version) ||
        !Number.isSafeInteger(p.totalBytes) || p.totalBytes < 0 ||
        !Number.isSafeInteger(p.offset ?? 0) || (p.offset ?? 0) < 0) return
    files.push({ path: p.path, version: p.version, totalBytes: p.totalBytes,
      offset: p.offset ?? 0, bytesRead: Buffer.byteLength(p.content) })
  }
  return JSON.stringify({ projection: 'historical-file-read', files,
    ...(mode === 'lead' ? { reader: 'read_saved_output', outputRef: ref } : { duplicateOf: large ? 'later-selected-turn' : 'last-completed-turn' }),
    note: 'Historical version only. Read again before editing.' })
}

function projectResult(
  message: ToolMessage,
  turn: CompletedTurn,
  index: number,
  tool: string,
  request: number,
  source: CompletedOutputSource | undefined,
  sessionId: string,
  readMode?: ReadMode,
): OutputView | undefined {
  const revision = turn.revisions[index]!
  if (
    !source ||
    (source.provenance !== 'native' && source.provenance !== 'inherited-original') ||
    !outputId(source.ref) ||
    source.tool !== tool ||
    typeof source.content !== 'string' ||
    (!readMode && !isPageableToolOutput(source.content)) ||
    (source.sourceSessionId !== undefined &&
      turn.sourceSessionId !== undefined &&
      source.sourceSessionId !== turn.sourceSessionId) ||
    (source.sourceBirth !== undefined &&
      (source.sourceBirth.length !== 64 || !digestPattern.test(source.sourceBirth))) ||
    !matchesAnchor(source.requestAnchor, request) ||
    !matchesAnchor(source.resultAnchor, revision) ||
    (source.errorCode !== undefined && source.errorCode !== message.errorCode) ||
    (source.modelContext !== undefined && !readToolContext(source.modelContext)) ||
    renderToolContent(source.content, source.modelContext) !== message.content
  )
    return

  const sourceSessionId = source.sourceSessionId ?? turn.sourceSessionId ?? sessionId
  const { content, ref, sourceBirth, requestAnchor, resultAnchor } = source
  if (readMode) {
    if (source.provenance !== 'native' || source.errorCode || message.isError || message.errorCode || message.images?.length) return
    const text = fileView(content, tool, readMode, ref, Buffer.byteLength(message.content) >= largeReadBytes)
    if (!text) return
    const projected = Object.freeze({ ...message, content: renderToolContent(text, source.modelContext) })
    const savedBytes = Buffer.byteLength(JSON.stringify(message)) - Buffer.byteLength(JSON.stringify(projected))
    if (savedBytes > 0) return { message: projected, savedBytes }
    return
  }
  const head = textPage(content, 0, excerptUnits)
  let tailOffset = content.length - excerptUnits
  if (splits(content, tailOffset)) tailOffset++
  const projectedContent = renderToolContent(
    JSON.stringify({
      projection: 'completed-tool-output',
      reader: 'read_saved_output',
      outputRef: ref,
      // A verified fork and its origin have the same model-facing evidence.
      provenance: 'recorded-original',
      sourceSessionId,
      ...(sourceBirth !== undefined && { sourceBirth }),
      ...(requestAnchor !== undefined && { requestAnchor }),
      ...(resultAnchor !== undefined && { resultAnchor }),
      request,
      resultRevision: revision,
      callId: message.callId,
      tool,
      ...(message.isError && { isError: true }),
      ...(message.errorCode !== undefined && { errorCode: message.errorCode }),
      totalUnits: content.length,
      offsetUnit: 'utf16',
      contentJsonSha256: createHash('sha256').update(JSON.stringify(content)).digest('hex'),
      head: head.text,
      tailOffset,
      tail: content.slice(tailOffset),
    }),
    source.modelContext,
  )
  const projected = Object.freeze({ ...message, content: projectedContent })
  const savedBytes = Buffer.byteLength(JSON.stringify(message)) - Buffer.byteLength(JSON.stringify(projected))
  if (savedBytes > 0) return { message: projected, savedBytes }
}

/**
 * Decorate a history selector without changing which turns or tool pairs it selected.
 * Create one instance per evidence scope. The lookup and its results must be stable
 * for an immutable turn throughout that scope. Selected tool messages retain the
 * original objects, as in boundedHistory. An unidentified result is left intact.
 */
export function createCompletedOutputViews(lookup: CompletedOutputLookup, readMode?: ReadMode) {
  const cached = new WeakMap<CompletedTurn, ReadonlyMap<ToolMessage, Candidate | null>>()
  const fullPrices = new WeakMap<CompletedTurn, number>()

  function candidatesOf(turn: CompletedTurn) {
    const existing = cached.get(turn)
    if (existing) return existing
    const views = new Map<ToolMessage, Candidate | null>()
    const remember = () => {
      cached.set(turn, views)
      return views
    }
    const invalid = () => {
      views.clear()
      return remember()
    }
    const last = turn.messages.at(-1)
    if (last?.role !== 'assistant' || last.toolCalls?.length || turn.revisions.at(-1) !== turn.end)
      return remember()

    let calls: Extract<Message, { role: 'assistant' }>['toolCalls']
    let next = 0
    let request = turn.start
    for (const [index, message] of turn.messages.entries()) {
      if (message.role === 'assistant') {
        if (calls) return invalid()
        calls = message.toolCalls?.length ? message.toolCalls : undefined
        next = 0
        request = turn.revisions[index]!
      }
      if (message.role !== 'tool') continue

      const call = calls?.[next]
      const revision = turn.revisions[index]
      if (
        !call ||
        call.id !== message.callId ||
        revision === undefined ||
        !(turn.start < request && request < revision && revision < turn.end)
      )
        return invalid()
      if (++next === calls!.length) calls = undefined
      const fileRead = readMode && (call.name === 'read_file' || call.name === 'read_files') &&
        !message.isError && !message.errorCode && !turn.sourceSessionId && message.content.length >= 512
      if (!fileRead && (readMode === 'teammate' || call.name === 'read_tool_result' || !isPageableToolOutput(message.content))) continue

      views.set(message, views.has(message) ? null : { index, tool: call.name, request })
    }
    return calls ? invalid() : remember()
  }

  function fullPrice(turn: CompletedTurn) {
    const existing = fullPrices.get(turn)
    if (existing !== undefined) return existing
    let bytes = 0
    for (const message of turn.messages) {
      bytes += 1 + Buffer.byteLength(JSON.stringify(message))
      if (message.role !== 'assistant' && message.imageDelivery !== 'reference')
        for (const image of message.images ?? []) bytes += 4 * Math.ceil(image.bytes / 3)
    }
    fullPrices.set(turn, bytes)
    return bytes
  }

  function originalWindow(
    turns: readonly CompletedTurn[],
    current: Current,
    bytes: number | undefined,
  ): HistoryWindow {
    const latest = turns.at(-1)!
    const fullBytes = turns.reduce((bytes, turn) => bytes + fullPrice(turn), 1)
    return {
      completedTurns: turns.length,
      includedTurns: turns.length,
      dialogueOnlyTurns: 0,
      fullBytes,
      selectedBytes: fullBytes,
      ...historyWindowBudget(bytes, current),
      firstTurnEnd: turns[0]!.end,
      throughRevision: latest.end,
      previousTurn: {
        admitted: latest.admitted,
        lastUser: latest.revisions[latest.messages.findLastIndex((message) => message.role === 'user')]!,
        end: latest.end,
        retained: 'full',
      },
      reason: current.fitReason ?? 'history-budget',
    }
  }

  return {
    /**
     * Pass the same bytes as the base selector, including undefined for its default.
     * For an explicit operator budget, preserve a complete base history when no
     * request-fit fallback is active. A reduced base plan can still use excerpts.
     */
    async select(
      baseSelector: HistorySelector,
      originalTurns: readonly CompletedTurn[],
      current: Current,
      bytes: number | undefined,
      { preserveComplete = false }: { readonly preserveComplete?: boolean } = {},
    ): Promise<HistorySelection | undefined> {
      // Keep the base plan's chronology, pinning and original-history recall tools.
      const base = await baseSelector(originalTurns, current)
      current.signal.throwIfAborted()
      if (!base && preserveComplete && current.fitReason === undefined) return undefined
      if (!originalTurns.length || base?.messages.length === 0) return base
      const selected = base && new Set(base.messages)
      const views = new Map<Message, { view: OutputView; turn: CompletedTurn } | null>()
      // A child has no saved-output reader. Walk backwards so a folded result
      // always has a newer, selected, verbatim copy, never another marker.
      // For small reads only consider the last handoff, as before.
      const copies = new Map<string, number>()
      for (let position = originalTurns.length - 1; position >= 0; position--) {
        const turn = originalTurns[position]!
        for (const [message, candidate] of candidatesOf(turn)) {
          if (selected && !selected.has(message)) continue
          if (!candidate || views.has(message)) {
            views.set(message, null)
            continue
          }
          const { index, tool, request } = candidate
          const fileMode = (tool === 'read_file' || tool === 'read_files') ? readMode : undefined
          if (fileMode === 'lead' && position >= originalTurns.length - 2) continue
          if (fileMode === 'teammate') {
            if (message.isError || message.errorCode || message.images?.length) continue
            const key = tool + '\0' + message.content
            const newer = copies.get(key)
            if (newer === undefined) {
              if (position === originalTurns.length - 1 || Buffer.byteLength(message.content) >= largeReadBytes)
                copies.set(key, position)
              continue
            }
            if (newer === position) continue
          }
          if (candidate.view === undefined)
            candidate.view =
              projectResult(message, turn, index, tool, request, lookup(turn, index), current.sessionId, fileMode) ??
              null
          if (!candidate.view) continue
          views.set(message, { view: candidate.view, turn })
        }
      }
      if (!views.size) return base
      // A shared Message object cannot identify one of multiple recorded occurrences.
      const seen = new Set<Message>()
      for (const turn of originalTurns) {
        for (const message of turn.messages) {
          if (!views.has(message)) continue
          if (seen.has(message)) views.set(message, null)
          seen.add(message)
        }
      }

      const retention = base?.window.retention
      const ends = retention ? new Set(originalTurns.map((turn) => turn.messages.at(-1))) : undefined
      const changed = new Set<CompletedTurn>()
      let count = 0,
        savedBytes = 0,
        leadingSavings = 0,
        includedTurns = 0
      const messages = (base?.messages ?? originalTurns.flatMap((turn) => turn.messages)).map((message) => {
        const item = views.get(message)
        if (ends?.has(message)) includedTurns++
        if (!item) return message
        changed.add(item.turn)
        count++
        savedBytes += item.view.savedBytes
        if (retention && includedTurns < retention.leadingTurns) leadingSavings += item.view.savedBytes
        return item.view.message
      })
      if (!count || (retention && includedTurns !== base!.window.includedTurns)) return base
      const original = base?.window ?? originalWindow(originalTurns, current, bytes)
      if (!base && original.fullBytes > original.budgetBytes) return base
      const selectedBytes = original.selectedBytes - savedBytes
      // A compaction checkpoint may intentionally select more history than the implicit
      // byte candidate. Keep its verified output excerpts; request and model limits are
      // checked separately by the core.
      if (selectedBytes > original.budgetBytes && !original.summary) return base
      const window = {
        ...original,
        selectedBytes,
        ...(retention && {
          retention: Object.freeze({
            ...retention,
            leadingBytes: retention.leadingBytes - leadingSavings,
            recentBytes: retention.recentBytes - (savedBytes - leadingSavings),
            headroomBytes: original.budgetBytes - selectedBytes,
          }),
        }),
        ...(!base && { outputReferencesOnly: true as const }),
        outputExcerpts: Object.freeze({
          count,
          turns: changed.size,
          savedBytes,
          previousTurn: changed.has(originalTurns.at(-1)!),
        }),
      }
      return { messages: Object.freeze(messages), tools: base?.tools ?? [], window: Object.freeze(window) }
    },
  }
}
