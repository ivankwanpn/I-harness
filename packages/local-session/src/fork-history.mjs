import { createHash } from 'node:crypto'
import { copyTurnOrigin, decodeTurnFact, inputImages } from '@ih-neo/core'
import { completedInputs, completedInputText } from './completed-inputs.mjs'
import { readTextJournal } from '@ih-neo/commit-log-journal'
import { localFailure } from './resource.mjs'
import { checkImagePayloads } from './images.mjs'
import { captureForkTurnOutputs, collectForkOutputs, forkDigest } from './fork-output.mjs'

const invalid = () => localFailure('FORK_SNAPSHOT_INVALID', '無法核對分支的歷史快照。')
const positive = (n) => Number.isSafeInteger(n) && n > 0
const validId = (v) => typeof v === 'string' && v.length > 0
const snapshots = new WeakMap()
const noOutputs = Object.freeze([])
function publicOrigin(value) {
  if (value === undefined) return
  try {
    return copyTurnOrigin(value)
  } catch {
    throw invalid()
  }
}
function publicMessage(m) {
  if (!m || typeof m.content !== 'string') throw invalid()
  const origin = publicOrigin(m.origin)
  if (origin && m.role !== 'user') throw invalid()
  if (m.role === 'user')
    return Object.freeze({
      role: 'user',
      content: m.content,
      ...(m.images && { images: inputImages(m.images), imageDelivery: 'reference' }),
      ...(origin && { origin }),
    })
  if (m.role === 'assistant') {
    const calls =
      m.toolCalls &&
      decodeTurnFact({
        type: 'tool/request',
        inputId: 'archive',
        start: 1,
        text: m.content,
        calls: m.toolCalls,
      }).calls
    return Object.freeze({ role: 'assistant', content: m.content, ...(calls && { toolCalls: calls }) })
  }
  if (m.role === 'tool' && validId(m.callId)) {
    const images = m.images === undefined ? undefined : inputImages(m.images)
    if (images && typeof m.errorCode === 'string') throw invalid()
    return Object.freeze({
      role: 'tool',
      content: m.content,
      callId: m.callId,
      ...(typeof m.errorCode === 'string' && { errorCode: m.errorCode, isError: true }),
      // Forked histories keep only references; original bytes stay with their source session.
      ...(images && { images, imageDelivery: 'reference' }),
    })
  }
  throw invalid()
}
function publicTurn(t) {
  const origin = publicOrigin(t.origin)
  if (
    !t ||
    !validId(t.sourceSessionId) ||
    !validId(t.inputId) ||
    !positive(t.admitted) ||
    !positive(t.start) ||
    !positive(t.end) ||
    t.start <= t.admitted ||
    t.end <= t.start ||
    !Array.isArray(t.revisions) ||
    !Array.isArray(t.messages) ||
    t.messages.length < 2 ||
    t.messages.length !== t.revisions.length ||
    t.revisions.some((r) => !positive(r) || r > t.end) ||
    t.revisions[0] !== t.admitted ||
    t.revisions.at(-1) !== t.end ||
    t.messages[0]?.role !== 'user' ||
    t.messages.at(-1)?.role !== 'assistant' ||
    t.messages.at(-1)?.toolCalls
  )
    throw invalid()
  return Object.freeze({
    sourceSessionId: t.sourceSessionId,
    inputId: t.inputId,
    admitted: t.admitted,
    start: t.start,
    end: t.end,
    revisions: Object.freeze([...t.revisions]),
    messages: Object.freeze(t.messages.map(publicMessage)),
    ...(origin && { origin }),
  })
}
function readSnapshot(header, signal) {
  signal?.throwIfAborted()
  if (!header || typeof header !== 'object') throw invalid()
  if (header.fork === undefined && header.forkContent === undefined) return
  const cached = snapshots.get(header)
  if (cached) return cached
  const content = header.forkContent
  if (
    typeof content !== 'string' ||
    createHash('sha256').update(content).digest('hex') !== header.fork?.contentDigest
  )
    throw invalid()
  let data
  try {
    data = JSON.parse(content)
  } catch {
    throw invalid()
  }
  if (data?.version !== 1 || !Array.isArray(data.turns)) throw invalid()
  const draft = data.draft === undefined ? undefined : publicMessage(data.draft)
  if (draft && draft.role !== 'user') throw invalid()
  if (draft?.images) {
    if (!data.draftImages) throw invalid()
    checkImagePayloads(draft.images, data.draftImages)
  } else if (data.draftImages !== undefined) throw invalid()
  const turns = Object.freeze(
    data.turns.map((turn) => {
      signal?.throwIfAborted()
      return publicTurn(turn)
    }),
  )
  const snapshot = {
    turns,
    draft,
    draftImages: data.draftImages,
    archivedTurns: data.turns.map(({ outputs }) => ({ outputs })),
    outputEvidence: data.outputEvidence,
  }
  // A native immutable header can be shared by model history, the output reader, and nested capture.
  if (Object.isFrozen(header) && Object.isFrozen(header.fork) && Object.isFrozen(header.fork.operation))
    snapshots.set(header, snapshot)
  return snapshot
}

/** These are observations. No source input, approval, job or model binding enters the child's action journal. */
export function readForkHistory(header) {
  const snapshot = readSnapshot(header)
  if (!snapshot) return
  const { turns, draft, draftImages } = snapshot
  return Object.freeze({ turns, draft, draftImages: draftImages?.map((image) => ({ ...image })) })
}

// A fork keeps the real model transcript, including its origin. Internal
// continuations must not become a title or an editable human draft.
export function forkDisplayTitle(header) {
  if (!header.fork) return header.branchTitle
  const history = readForkHistory(header)
  const last = history.turns.at(-1)
  const origin = history.draft ? history.draft.origin : last?.origin ?? last?.messages[0]?.origin
  return origin?.kind === 'goal' ? '分支' : header.branchTitle
}

function verifiedOutputs(header, snapshot, signal) {
  return (snapshot.checkedOutputs ??= collectForkOutputs(
    header,
    snapshot.turns,
    snapshot.archivedTurns,
    snapshot.outputEvidence,
    signal,
  ))
}

/** Read original or view-only rows from a caller-verified native fork birth.
 * @param {Readonly<Record<string, unknown>>} header
 * @param {string} scopeBirth
 * @param {AbortSignal} [signal]
 * @returns {readonly (import('@ih-neo/history-context').RecordedOutputRecord & Readonly<{modelContext?: string}>)[]}
 */
export function readForkOutputRecords(header, scopeBirth, signal) {
  signal?.throwIfAborted()
  if (!forkDigest(scopeBirth)) throw invalid()
  const snapshot = readSnapshot(header, signal)
  return snapshot ? verifiedOutputs(header, snapshot, signal).records : noOutputs
}
/** Select an exact committed input before it or a completed turn through its answer. All source access is passive. */
export async function captureForkHistory(log, operation, loadImage) {
  if (!log.open || log.sessionId !== operation.sourceSessionId) throw invalid()
  const header = log.header(),
    raw = log.records(),
    revision = Number(operation.sourceAnchor.split('.')[0])
  if (!raw[revision] || operation.sourceAnchor !== revision + '.' + raw[revision].digest)
    throw localFailure('FORK_SOURCE_CHANGED', '選取的來源紀錄已變更。')
  const sourceBirth = raw[0]?.digest
  if (!forkDigest(sourceBirth)) throw invalid()
  const prefix = raw.slice(0, revision + 1)
  const facts = readTextJournal({
      open: log.open,
      sessionId: log.sessionId,
      header: () => header,
      records: () => prefix,
    }),
    fact = facts[revision - 1]?.fact
  if (operation.sourceInputId !== undefined && operation.sourceInputId !== fact?.inputId) throw invalid()
  if (
    operation.boundary === 'before'
      ? fact?.type !== 'input/admitted'
      : revision !== 0 && fact?.type !== 'turn/end'
  )
    throw localFailure('FORK_BOUNDARY_UNAVAILABLE', '請選擇使用者輸入之前或已完成回合的結尾。')
  const snapshot = readSnapshot(header)
  const inheritedOutputs = snapshot && verifiedOutputs(header, snapshot).outputs
  const inherited =
    snapshot?.turns.map((turn, index) => {
      const outputs = inheritedOutputs[index]
      return outputs ? { ...turn, outputs } : turn
    }) ?? []
  const cut = operation.boundary === 'before' ? revision - 1 : revision
  const own = completedInputs(cut === revision ? facts : facts.slice(0, cut)).map((t) => {
    const turn = publicTurn({ ...t, sourceSessionId: log.sessionId })
    const outputs = captureForkTurnOutputs(turn, prefix, facts, sourceBirth)
    return outputs ? { ...turn, outputs } : turn
  })
  const draft =
    operation.boundary === 'before'
      ? publicMessage({
          role: 'user',
          content: completedInputText(fact) ?? fact.text,
          images: fact.images,
          ...(fact.origin && { origin: fact.origin }),
        })
      : undefined
  const draftImages = draft?.images && (await Promise.all(draft.images.map((ref) => loadImage(ref))))
  return {
    sourceBirth,
    content: JSON.stringify({
      version: 1,
      turns: [...inherited, ...own],
      outputEvidence: { version: 1, inheritedTurns: inherited.length },
      ...(draft && { draft }),
      ...(draftImages && { draftImages }),
    }),
  }
}
