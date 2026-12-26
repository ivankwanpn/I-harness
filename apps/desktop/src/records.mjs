/** Only durable public facts enter the retained timeline. Larger tool bodies stay in the journal. */
import { computerStep } from './computer-activity.mjs'
import { commandReceipt } from './command-activity.mjs'

const maxPreview = 4096
export const steerLabels = Object.freeze({
  pending: '引導等待下一步',
  applied: '引導已納入回合上下文',
  cancelled: '引導已取消',
  unapplied: '引導未納入原回合',
})
// The foreground and an aside may share an ID. Bind the retry to the
// aside's own admission revision, not to its parent turn's start.
export function withAsideRetry(item, retry) {
  if (!retry || retry.inputId !== item.asideId || retry.start !== item.admitted ||
    retry.step !== item.admitted || item.status === 'completed') return item
  if (item.status !== 'asking' && retry.phase !== item.status) return item
  if (retry.phase === 'recovered') return { ...item, retry: null }
  return { ...item, retry }
}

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
        ...(f.origin && { origin: f.origin }),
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
// Older desktop builds put the command receipt in a structured tool error.
// Use its exit code only for the detail line, never reclassify the saved run.
function recordedExit(tool, outcome) {
  if (tool !== 'run_command' && tool !== 'run_local_command') return
  if (Number.isSafeInteger(outcome.value?.exitCode)) return outcome.value.exitCode
  const message = outcome.error?.message
  const prefix = 'COMMAND_FAILED: '
  if (outcome.kind === 'error' && typeof message === 'string' && message.startsWith(prefix)) {
    try {
      const receipt = JSON.parse(message.slice(prefix.length))
      if (Number.isSafeInteger(receipt?.exitCode)) return receipt.exitCode
    } catch { /* A truncated diagnostic has no confirmed exit. */ }
  }
}

// The bounded activity list uses the broker's call ledger, never JSON chosen
// by the guest program. Full arguments and intermediate data stay in the log.
export function programActivity(content) {
  let run
  try { run = JSON.parse(content) } catch { return }
  if (run?.type !== 'ptc/run' || run.version !== 1 || run.registry !== true ||
      !['completed', 'failed', 'cancelled'].includes(run.status) || !Array.isArray(run.calls)) return
  const total = run.calls.length
  const rows = []
  let issues = 0
  for (let i = 0; i < total; i++) {
    const call = run.calls[i]
    if (!call || typeof call.tool !== 'string' || !call.outcome || typeof call.outcome.kind !== 'string') return
    const { args, tool, outcome } = call
    const process = tool === 'run_command' || tool === 'run_local_command' ? outcome.value : undefined
    const exit = recordedExit(tool, outcome)
    // Stopping the observer cancels the wait, not the child. A dispatched
    // write with no receipt must still be presented as unknown.
    const stoppedWait = tool === 'wait_agent' && run.status === 'cancelled' && call.started && outcome.kind === 'abandoned'
    const state = call.outcomeUnknown === true ? 'unknown'
      : outcome.kind === 'denied' || call.errorCode === 'TOOL_APPROVAL_DENIED' ? 'denied'
      : call.notStarted === true ? 'disabled'
      : stoppedWait ? run.reason === 'timeout' ? 'timed-out' : 'cancelled'
      : outcome.kind === 'abandoned' ? call.started ? 'unknown' : 'disabled'
      : outcome.kind === 'cancelled' || process?.cancelled || process?.status === 'cancelled' ? 'cancelled'
      : outcome.kind !== 'success' || (exit !== undefined && exit !== 0) || process?.timedOut || process?.signal ? 'failed'
      : process?.status === 'running' ? 'running' : 'success'
    if (state !== 'success' && state !== 'running') issues++
    if (total > 40 && i >= 20 && i < total - 20) continue
    const computer = computerStep(tool, args, outcome.value)
    const shell = commandReceipt(tool, args, outcome.value)
    const detail = computer ? undefined : [args?.path, args?.command, args?.title, args?.taskId, args?.role, args?.name, args?.query]
      .find((v) => typeof v === 'string' && v.trim())
    const brief = detail?.split(/\r?\n/, 1)[0]?.trim()
    rows.push({
      tool, state, index: i + 1,
      ...(computer && { computer }),
      ...(shell && { shell }),
      ...(exit !== undefined && { exit }),
      ...(brief && { detail: brief.length > summaryLimit ? brief.slice(0, summaryLimit - 1) + '…' : brief }),
    })
  }
  const text = run.status === 'completed'
    ? typeof run.value === 'string' ? run.value : run.value == null ? '' : JSON.stringify(run.value, null, 2)
    : String(run.error?.message ?? run.reason ?? '')
  return { rows, total, issues, text: preview(text), excerpt: text.length > maxPreview }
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
  // The goal trigger belongs to the model's context. Its committed origin
  // supplies the timeline label without sending the instruction to the UI.
  if (fact.type === 'input/admitted' && fact.origin?.kind === 'goal')
    return { revision, fact: { ...fact, text: '' } }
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
        ...(fact.outcomeUnknown && { outcomeUnknown: true }),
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
