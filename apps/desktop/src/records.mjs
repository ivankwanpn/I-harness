/** Only durable public facts enter the retained timeline. Larger tool bodies stay in the journal. */
const maxPreview = 4096
export const steerLabels = Object.freeze({
  pending: '引導等待下一步',
  applied: '引導已納入回合上下文',
  cancelled: '引導已取消',
  unapplied: '引導未納入原回合',
})
export function asidesAfter(previous, { revision, fact: f }) {
  if (f.type === 'aside/admitted')
    return [
      ...previous,
      {
        asideId: f.asideId,
        inputId: f.inputId,
        start: f.start,
        through: f.through,
        text: f.text,
        admitted: revision,
        status: 'asking',
        listening: true,
        phase: 'requesting',
        preview: '',
      },
    ]
  if (f.type === 'aside/end' || f.type === 'aside/failed' || f.type === 'aside/stopped')
    return previous.map((q) =>
      q.asideId !== f.asideId
        ? q
        : {
            ...q,
            resolved: revision,
            listening: false,
            preview: '',
            ...(f.type === 'aside/end'
              ? { status: 'completed', answer: f.answer }
              : f.type === 'aside/failed'
                ? { status: 'failed', code: f.code }
                : { status: 'stopped' }),
          },
    )
  return previous
}
export function steeringAfter(previous, { revision, fact: f }) {
  if (f.type === 'steer/admitted')
    return [
      ...previous,
      {
        steerId: f.steerId,
        inputId: f.inputId,
        start: f.start,
        text: f.text,
        admitted: revision,
        status: 'pending',
      },
    ]
  if (!previous.length) return previous
  if (f.type === 'steer/applied' || f.type === 'steer/cancelled') {
    const ids = new Set(f.type === 'steer/applied' ? f.steerIds : [f.steerId])
    return previous.map((s) =>
      ids.has(s.steerId)
        ? { ...s, status: f.type === 'steer/applied' ? 'applied' : 'cancelled', resolved: revision }
        : s,
    )
  }
  if (['turn/stopped', 'turn/failed', 'turn/interrupted'].includes(f.type))
    return previous.map((s) =>
      s.inputId === f.inputId && s.start === f.start && s.status === 'pending'
        ? { ...s, status: 'unapplied', resolved: revision }
        : s,
    )
  return previous
}
export const verificationPhase = Object.freeze({
  launched: 'verifying',
  output: 'verify-output',
  draining: 'verify-drain',
})
function preview(text) {
  return text.length <= maxPreview ? text : text.slice(0, maxPreview) + '…'
}
const summaryLimit = 160
/** A readable one-line summary for the tool row, taken before any preview truncation. */
function callSummary(json) {
  let args
  try {
    args = JSON.parse(json)
  } catch {
    return undefined
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  for (const field of ['description', 'command']) {
    const value = args[field]
    if (typeof value !== 'string' || !value.trim()) continue
    const line = value
      .split(/\r?\n/)
      .map((row) => row.replace(/\s+/g, ' ').trim())
      .find(Boolean)
    if (!line) continue
    return line.length > summaryLimit ? line.slice(0, summaryLimit - 1) + '…' : line
  }
  return undefined
}
function questionParts(call) {
  if (call.name !== 'ask_user_questions') return {}
  try {
    const qs = JSON.parse(call.argumentsJson).questions
    if (!Array.isArray(qs) || !qs.length || qs.length > 5) return {}
    return {
      questions: qs.map((q) => ({
        id: q.id,
        title: q.question,
        options: (q.options ?? []).map((o) => ({ id: o.id, label: o.label })),
      })),
    }
  } catch {
    return {}
  }
}
function questionReply(text) {
  if (!text.startsWith('{"requestId":') || text.length > 150000) return {}
  try {
    const r = JSON.parse(text)
    if (/^[a-f0-9]{64}$/.test(r.requestId) && ['answered', 'dismissed', 'stopped'].includes(r.status))
      return { questionReply: r }
  } catch {}
  return {}
}
export function displayRecord({ revision, fact }) {
  if (fact.type === 'tool/request')
    return {
      revision,
      fact: {
        type: fact.type,
        inputId: fact.inputId,
        start: fact.start,
        text: fact.text,
        calls: fact.calls.map((c) => {
          const summary = callSummary(c.argumentsJson)
          return {
            id: c.id,
            name: c.name,
            ...questionParts(c),
            ...(summary !== undefined && { summary }),
            argumentsPreview: preview(c.argumentsJson),
          }
        }),
      },
    }
  if (fact.type === 'tool/result')
    return {
      revision,
      fact: {
        type: fact.type,
        inputId: fact.inputId,
        start: fact.start,
        request: fact.request,
        callId: fact.callId,
        outputPreview: preview(fact.content),
        ...questionReply(fact.content),
        truncated: fact.content.length > maxPreview,
        ...(fact.errorCode && { errorCode: fact.errorCode }),
      },
    }
  return { revision, fact }
}
export function publicFailure(error) {
  const primary = error instanceof AggregateError ? (error.cause ?? error.errors[0] ?? error) : error
  const code = typeof primary?.code === 'string' ? primary.code : 'DESKTOP_OPERATION_FAILED'
  const cleanup =
    error instanceof AggregateError
      ? error.errors.find((item) => item !== primary && typeof item?.code === 'string')
      : undefined
  return { code, message: primary?.publicMessage || code, ...(cleanup && { cleanupCode: cleanup.code }) }
}
export const unfinished = (input) => input.status === 'queued' || input.status === 'started'
