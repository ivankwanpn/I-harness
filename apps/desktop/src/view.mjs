import { contextNotice } from './context-evidence.mjs'
import { uiText } from './ui-language.mjs'
import { programDispatched, toolProgress } from './program-progress.mjs'
import { failureExplanation } from './failure-message.mjs'
import { asidesAfter, withAsideRetry, steerLabels, steeringAfter, verificationPhase } from './records.mjs'
import { choiceOf } from './model-choice.mjs'
import { isUnconfirmedToolCode } from './unconfirmed-tool.mjs'
import { shellFailed, shellResult } from './shell-result.mjs'
import { confirmedCommand, mergeCommandActivity, runningCommand } from './command-activity.mjs'
import { isTeammateNotice, teammateReport } from './team-results.mjs'
import { humanPrompt, promptAdmissions } from './prompt-admission.mjs'
export const phaseText = {
  requesting: '等待模型回應',
  receiving: '模型已開始回應',
  reasoning: '模型正在推理',
  answering: '正在輸出回覆',
  'tool-arguments': '正在接收工具參數',
  quiet: '等待供應商傳回進度',
  'retry-wait': '等待模型服務重試',
  retrying: '模型服務重試中',
  tool: '正在執行工具',
  verifying: '正在隔離環境執行測試',
  'verify-output': '正在接收測試輸出',
  'verify-drain': '正在核對測試輸出與結束狀態',
}

const toolWait = new Map([
  ['wait_agent', '等候子代理回報'],
  ['run_command', '等候命令結果'],
  ['run_local_command', '等候命令結果'],
  ['verify_tests', '等候測試結果'],
  ['run_workspace_check', '等候檢查結果'],
  ['run_confined_snapshot_check', '等候檢查結果'],
  ['verify_types', '等候型別檢查結果'],
  ['run_code', '等候程式執行結果'],
])

// A committed request proves only which results are outstanding. Never
// infer an inner command from a program, an argument preview or a prior turn.
export function turnPhase(view, toolLabel) {
  const live = view?.live
  if (!live || view.unconfirmed || view.approval || view.question) return ''
  if (view.gap) return uiText('正在讀取會話…')
  const fallback = uiText(phaseText[live.phase] ?? phaseText.requesting)
  if (live.phase !== 'tool' || !Number.isSafeInteger(live.step)) return fallback
  const results = []
  for (let i = (view.records?.length ?? 0) - 1; i >= 0; i--) {
    const { fact, revision } = view.records[i]
    if (revision <= live.step) break
    if (fact.inputId !== live.inputId || fact.start !== live.start) continue
    if (fact.type === 'tool/result') results.push(fact)
    if (fact.type !== 'tool/request') continue
    const done = new Set(results.filter(r => r.request === revision).map(r => r.callId))
    const waiting = fact.calls.filter(call => !done.has(call.id))
    if (!waiting.length) return uiText('已收到工具結果')
    if (waiting.length > 1) return uiText('等候 {count} 項工具結果', { count: waiting.length })
    if (waiting[0].name === 'run_code' && toolLabel) {
      const latest = live.programs?.find(item => item.request === revision && item.callId === waiting[0].id)
      if (latest?.tool) return uiText('最近派送') + ' · ' + toolLabel(latest.tool)
    }
    return uiText(toolWait.get(waiting[0].name) ?? phaseText.tool)
  }
  return fallback
}

export function composerModel({
  draftChoice,
  sessionId,
  preference,
  launchChoice,
  incompleteLaunch,
  lastChoice,
  preferred,
}) {
  const chosenHere = preference && preference.sessionId === sessionId ? preference.choice : null
  // A remembered selection was cleared because its route left the catalog.
  // Keep the composer empty instead of silently adopting another model.
  if (draftChoice == null && preference && preference.sessionId === sessionId && preference.cleared === true)
    return null
  return (
    draftChoice ?? chosenHere ?? launchChoice ?? (incompleteLaunch ? null : (lastChoice ?? preferred ?? null))
  )
}

export function initialView(data) {
  return { ...data, records: data.events, issue: null }
}

// A report folded into this turn has one transcript row, not another
// cancellable queue entry or text the user can recover as their own draft.
export function composerPending(view) {
  const steering = []
  const carried = new Set()
  for (const item of view?.steering ?? []) {
    if (isTeammateNotice(item)) {
      if (view.live && view.live.inputId === item.inputId && view.live.start === item.start &&
          (item.status === 'pending' || item.status === 'applied')) carried.add(item.steerId)
    } else if (!item.steerId?.startsWith('goal-edit:') &&
        (item.status === 'pending' || item.status === 'unapplied')) steering.push(item)
  }
  const queued = view?.pending?.filter(item => item.status === 'queued' &&
    !(isTeammateNotice(item) && carried.has(item.inputId))) ?? []
  return { queued, steering }
}

// V3 records the origin on the admission itself. Older goal runs can
// supply a host-verified description alongside the committed fact.
function goalOrigin(fact, verified) {
  if (fact.type !== 'input/admitted' || (fact.origin && fact.origin.kind !== 'goal')) return
  return verified?.kind === 'goal' ? verified : fact.origin
}

// Only the host can match a goal receipt to this exact turn and distinguish
// a missed handoff from a user stop, even when the tool is on an earlier page.
function missingGoalReply(fact, status) {
  if (!status || !['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(fact.type)) return
  if (fact.type === 'turn/end' && fact.answer?.trim()) return
  if (status === 'complete') return uiText('目標已完成，未送出最後回答')
  if (status === 'blocked') return uiText('目標已受阻，未送出最後回答')
}

function inputLabel(record) {
  if (!record) return
  const goal = goalOrigin(record.fact, record.origin)
  return goal ? uiText('繼續執行目標') : record.fact.text
}

export function applyNotice(view, notice) {
  if (
    notice.sessionId !== view.sessionId ||
    !Number.isSafeInteger(notice.sequence) ||
    notice.sequence <= view.sequence
  )
    return view
  const next = { ...view, sequence: notice.sequence }
  if (
    ['committed', 'ptc/mode/changed', 'teammates/mode/changed', 'goal-v3/changed'].includes(notice.type) &&
    !next.birth &&
    typeof notice.birth === 'string' &&
    /^[0-9a-f]{64}$/.test(notice.birth)
  )
    next.birth = notice.birth
  if (notice.type === 'proposal/rename-applied') return { ...next, lastRenameRevision: notice.revision }
  if (notice.type === 'proposal/rewound' || notice.type === 'proposal/suggestion-applied')
    return { ...next, lastProposalRevision: notice.revision }
  if (notice.type === 'goal-run/changed') return { ...next, goalRun: notice.run }
  if (notice.type === 'team/report-held' && notice.birth === next.birth)
    return { ...next, heldReports: [...new Set([...(next.heldReports ?? []), notice.teamId])] }
  if (notice.type === 'project/instructions') {
    next.projectGuidance = notice.report
    return next
  }
  // This expected stop is shown from the committed turn outcome. A separate journal error remains visible.
  if (notice.type === 'fault' && notice.component === 'session' && notice.code === 'TOOL_REPEAT_NO_PROGRESS')
    return next
  // The core reports this model fault immediately before committing turn/failed.
  // Leave the explanation and code on that turn, preserving unrelated issues.
  if (notice.type === 'fault' && notice.component === 'model' &&
      notice.code === 'MODEL_CONTINUATION_MISMATCH' && notice.message === notice.code && !notice.cleanupCode &&
      typeof notice.inputId === 'string' && Number.isSafeInteger(notice.start) &&
      view.live && notice.inputId === view.live.inputId && notice.start === view.live.start)
    return next
  if (notice.type === 'fault')
    return {
      ...next,
      // A model failure arrives as its diagnostic code alone. Show what the
      // code means instead of echoing it; unknown codes still appear verbatim.
      issue:
        notice.code === notice.message
          ? (failureExplanation(notice.code) ?? notice.code)
          : notice.code + ' · ' + notice.message,
    }
  if (notice.type === 'invalidated') return { ...next, gap: true }
  if (notice.type === 'tool/repetition')
    return {
      ...next,
      records: (view.records ?? []).map((r) =>
        r.revision === notice.revision &&
        r.fact.type === 'tool/result' &&
        r.fact.inputId === notice.inputId &&
        r.fact.start === notice.start &&
        r.fact.request === notice.request
          ? { ...r, repeat: notice.repeat }
          : r,
      ),
    }
  if (notice.type === 'ptc/dispatch') {
    if (notice.birth === next.birth) next.live = programDispatched(view.live, notice)
    return next
  }
  if (notice.type === 'approval/pending') return { ...next, approval: notice.item }
  if (notice.type === 'question/pending') return { ...next, question: notice.item }
  if (notice.type === 'relations/changed')
    return { ...next, relationsRevision: (next.relationsRevision ?? 0) + 1 }
  if (notice.type === 'local-commands/changed' && next.birth && notice.birth === next.birth) {
    return { ...next, localCommands: mergeCommandActivity(next.localCommands, notice.commands) }
  }
  if (notice.type === 'job') {
    const jobs = new Map((view.jobs ?? []).map((job) => [job.id, job])),
      prior = jobs.get(notice.job.id)
    if (!prior || notice.job.seq >= prior.seq) jobs.set(notice.job.id, notice.job)
    return {
      ...next,
      jobs: [...jobs.values()],
      ...(notice.job.kind === 'review' &&
        (!prior || (notice.job.seq >= prior.seq && notice.job.status !== prior.status)) && {
          relationsRevision: (next.relationsRevision ?? 0) + 1,
        }),
    }
  }
  if (notice.type === 'aside/preview') {
    const q = next.asides?.find((q) => q.asideId === notice.asideId)
    if (!q || q.status !== 'asking') return next
    const text = q.preview ?? '',
      offset = notice.offset,
      overlap = Math.min(text.length - offset, notice.text.length)
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > text.length ||
      text.slice(offset, offset + overlap) !== notice.text.slice(0, overlap)
    )
      return { ...next, gap: true }
    next.asides = next.asides.map((item) =>
      item === q
        ? { ...q, listening: true, phase: notice.phase, preview: text + notice.text.slice(overlap) }
        : item,
    )
    return next
  }
  if (['model/size', 'model/presentation', 'model/input-meter', 'context/selection', 'context/window'].includes(notice.type))
    return contextNotice(next, notice)
  if (notice.type === 'model/presentation-unconfirmed')
    return { ...next, presentationIssue: '本步顯示資料沒有可核對的保存收據。' }
  if (notice.type === 'model/aside-retry-progress') {
    if (next.asides) next.asides = next.asides.map(item => withAsideRetry(item, notice.retry))
    return next
  }
  if (notice.type === 'model/retry-progress') {
    const r = notice.retry
    if (!r || next.live?.inputId !== r.inputId || next.live.start !== r.start || r.step < next.live.step)
      return next
    next.retry = r.phase === 'recovered' ? null : r
    return next
  }
  if (notice.type === 'model/usage') {
    next.usage = notice.summary
    next.usageIssue = null
    return next
  }
  if (notice.type === 'model/usage-unconfirmed') {
    next.usageIssue = notice.code
    return next
  }
  if (notice.type === 'verification/activity') {
    if (next.live?.inputId === notice.inputId && next.live.start === notice.start)
      next.live = { ...next.live, phase: verificationPhase[notice.stage] }
    return next
  }
  if (notice.type === 'committed') {
    const r = notice.record,
      f = r.fact
    if (r.revision <= view.headRevision) return next
    if (r.revision !== view.headRevision + 1) return { ...next, gap: true }
    next.records = [...view.records, r]
    next.headRevision = r.revision
    const steering = steeringAfter(view.steering ?? [], r)
    if (steering.length) next.steering = steering
    const asides = asidesAfter(view.asides ?? [], r)
    if (asides.length) next.asides = asides
    if (f.type === 'input/admitted') {
      // The first admission creates the proposal for a launch-time conversation.
      // Keep its read source independent of permission to make further edits.
      if (notice.birth && notice.birth === next.birth && Object.hasOwn(notice, 'proposalRef')) {
        next.proposal = notice.proposalRef
        if (notice.hasProjectSources) next.hasProjectSources = true
        next.fileSourceKind = next.proposal ? 'proposal' : 'workspace'
        if (!next.proposal) next.writable = false
      }
      if (Number.isSafeInteger(view.inputCount)) next.inputCount = view.inputCount + 1
      next.issue = null
      const selection = choiceOf(f.binding)
      if (selection && f.origin?.kind !== 'host') next.lastSelection = selection
      next.pending = [
        ...view.pending,
        {
          inputId: f.inputId,
          text: inputLabel(r),
          status: 'queued',
          ...(isTeammateNotice(f) && { origin: f.origin }),
          ...(f.origin?.kind === 'goal' && { origin: { kind: 'goal' } }),
          ...(f.origin?.kind !== 'human' && { canRecoverText: false }),
          ...(f.images && { images: f.images }),
          ...(f.references && { referenceNames: f.references.map((ref) => ref.name) }),
          admitted: r.revision,
          ...(f.approval && { approval: f.approval }),
          ...(selection && { selection }),
        },
      ]
    }
    if (f.type === 'turn/start') {
      next.dormantQueue = false
      next.deferredQueue = f.beforeQueued !== undefined
      next.historyWindow = null
      next.retry = null
      next.modelSize = null
      next.inputMeter = null
      next.pending = view.pending.map((i) =>
        i.inputId === f.inputId ? { ...i, status: 'started', start: r.revision } : i,
      )
      next.live = { inputId: f.inputId, start: r.revision, step: r.revision, text: '', phase: 'requesting' }
      if (Number.isSafeInteger(r.startedAt) && r.startedAt >= 0) next.live.startedAt = r.startedAt
      const original = next.pending.find((i) => i.inputId === f.inputId)
      if (original?.selection) next.live.selection = original.selection
      if (typeof r.imageInput === 'boolean') next.live.imageInput = r.imageInput
      next.live.approval = original?.approval ?? 'scoped'
      next.live.approvalRevision = r.revision
    }
    if (f.type === 'turn/approval-policy') {
      if (view.live?.inputId === f.inputId && view.live.start === f.start)
        next.live = { ...view.live, approval: f.policy, approvalRevision: r.revision }
    }
    if (f.type === 'tool/request' || f.type === 'tool/result') next.live = toolProgress(view.live, r)
    if (f.type === 'tool/result' && r.changeRevision && view.live?.start === f.start)
      next.live = { ...next.live, changeRevision: r.changeRevision }
    if (f.type === 'steer/applied' && view.live)
      next.live = { ...view.live, step: r.revision, text: '', phase: 'requesting' }
    if (['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted', 'input/cancelled'].includes(f.type)) {
      next.pending = view.pending.filter((i) => i.inputId !== f.inputId)
      if (f.type === 'turn/end' && Number.isSafeInteger(view.completedCount))
        next.completedCount = view.completedCount + 1
      if (view.live?.inputId === f.inputId) {
        next.live = null
        if (f.type === 'turn/end') next.retry = null
      }
      if (view.unconfirmed?.inputId === f.inputId) next.unconfirmed = null
      if (f.type === 'turn/interrupted') next.deferredQueue = true
      if (next.deferredQueue && !next.live)
        next.dormantQueue = next.pending.some(i => i.status === 'queued')
    }
    return next
  }
  if (!view.pending.some((i) => i.inputId === notice.inputId && i.status === 'started')) return next
  if (
    next.live?.inputId === notice.inputId &&
    (notice.step < next.live.step ||
      (notice.step === next.live.step &&
        (next.live.phase === 'tool' ||
          next.live.phase === 'verifying' ||
          next.live.phase?.startsWith('verify-'))))
  )
    return next
  if (notice.type === 'model/activity') {
    const text = next.live?.inputId === notice.inputId && next.live.step === notice.step ? next.live.text : ''
    const original = view.pending.find((i) => i.inputId === notice.inputId)
    const same = next.live?.inputId === notice.inputId && next.live.start === notice.start
    next.live = {
      inputId: notice.inputId,
      start: notice.start,
      step: notice.step,
      phase: notice.phase,
      text,
      ...(typeof notice.imageInput === 'boolean' && { imageInput: notice.imageInput }),
      ...(same && view.live.startedAt !== undefined && { startedAt: view.live.startedAt }),
      ...(same && view.live.changeRevision && { changeRevision: view.live.changeRevision }),
      approval: (same ? view.live.approval : undefined) ?? original?.approval ?? 'scoped',
      approvalRevision: (same ? view.live.approvalRevision : undefined) ?? notice.start,
    }
    const selection = original?.selection
    if (selection) next.live.selection = selection
  } else if (notice.type === 'assistant/chunk') {
    const live = next.live
    if (
      !live ||
      live.step !== notice.step ||
      live.inputId !== notice.inputId ||
      !Number.isSafeInteger(notice.offset) ||
      notice.offset < 0 ||
      notice.offset > live.text.length
    )
      return { ...next, gap: true }
    const overlap = Math.min(live.text.length - notice.offset, notice.text.length)
    if (live.text.slice(notice.offset, notice.offset + overlap) !== notice.text.slice(0, overlap))
      return { ...next, gap: true }
    if (overlap < notice.text.length)
      next.live = { ...live, phase: 'answering', text: live.text + notice.text.slice(overlap) }
  }
  return next
}
export function earlierPage(view, page) {
  if (!page.events.length) return { ...view, nextBefore: page.nextBefore }
  if (page.events.at(-1).revision + 1 !== view.records[0]?.revision)
    throw Error('歷史紀錄的邊界已變更，請重新開啟。')
  const steering = new Map([...(page.steering ?? []), ...(view.steering ?? [])].map((s) => [s.steerId, s]))
  const asides = new Map([...(page.asides ?? []), ...(view.asides ?? [])].map((q) => [q.asideId, q]))
  return {
    ...view,
    records: [...page.events, ...view.records],
    nextBefore: page.nextBefore,
    ...(steering.size && { steering: [...steering.values()] }),
    ...(asides.size && { asides: [...asides.values()] }),
  }
}

function promptText(input) {
  return [
    ...(input.references ?? []).map(ref => uiText('引用「{name}」', { name: ref.name })),
    input.inputId?.startsWith('video:') ? '[影片附件] ' + input.text : input.text,
  ].filter(Boolean).join('\n')
}

export function timelineRows(records, steering = [], historical = false, pendingQuestion, toolLabel = (name) => name, localCommands = [], retry, pending = []) {
  const rows = [],
    calls = new Map(),
    steps = new Map()
  const terminalStarts = new Map()
  const inputs = promptAdmissions(records, historical), promptAt = new Map()
  const teammateReports = new Map()
  const backgroundStarts = new Map()
  const finished = new Set(localCommands.filter(job => !runningCommand(job) && job.status !== 'unconfirmed').map(job => job.id))
  for (const record of records) {
    const { revision, fact, teammateReportOnly, teammateReportText, teammateReportParent } = record
    // A later prompt can be queued before the current answer. In the main
    // timeline pair it with its own start or withdrawal, keeping its original
    // admission as the message anchor. Search passages retain journal order.
    if (!historical && (fact.type === 'turn/start' || fact.type === 'input/cancelled') &&
        humanPrompt(inputs.get(fact.inputId)) && inputs.get(fact.inputId).revision < revision)
      promptAt.set(fact.inputId, revision)
    if (['input/cancelled', 'turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(fact.type))
      terminalStarts.set(fact.inputId, fact.start)
    // Admission, live steering and retirement all refer to the same report.
    // A page can begin after its admission. Only the host can attest which
    // reports belong to stopped waits, independent of other turns in between.
    const retired = fact.type === 'input/cancelled' && (typeof teammateReportText === 'string' || teammateReportOnly === true)
    const admitted = (fact.type === 'input/admitted' || fact.type === 'steer/admitted') && isTeammateNotice(fact)
    if (!retired && !admitted) continue
    const key = fact.type === 'steer/admitted' ? fact.steerId : fact.inputId
    const prior = teammateReports.get(key)
    const position = retired && teammateReportParent && !teammateReportOnly ? record.teammateReportPosition : undefined
    teammateReports.set(key, {
      revision: position?.admitted ?? prior?.revision ?? revision,
      text: prior?.text ?? (retired ? teammateReportText : fact.text),
      inline: teammateReportOnly === true || !!prior?.inline,
      parent: teammateReportParent ?? prior?.parent,
      steer: fact.type === 'steer/admitted' ? { inputId: fact.inputId, revision } : prior?.steer,
      position,
    })
  }
  function reportActivity(inputId, report, at) {
    const owner = report.parent || inputId
    const start = terminalStarts.get(owner) ?? report.position?.parentStart
    return {
      id: 'teammate-report:' + report.revision,
      inputId,
      // Only completed parents receive host coordinates. Even their end can
      // be off-page; an admission before the consuming turn stays separate.
      turn: report.parent && at < start ? undefined : { id: owner, complete: terminalStarts.has(owner) || !!report.position },
      kind: 'other',
      label: 'team',
      title: uiText('收到隊友回報'),
      detail: teammateReport(report.text),
      seqs: at === report.revision ? [at] : [at, report.revision],
    }
  }
  // Merge only verified arrivals with the visible journal. In particular an
  // off-page steer belongs before the first record, not at its cancellation.
  const arrivals = []
  for (const [inputId, report] of teammateReports) {
    if (report.position) arrivals.push(reportActivity(inputId, report, report.position.steered ?? report.revision))
  }
  arrivals.sort((a, b) => a.seqs[0] - b.seqs[0])
  let nextArrival = 0
  const statuses = new Map(steering.map((s) => [s.steerId, s.status]))
  if (!historical) for (const item of pending) {
    const input = inputs.get(item.inputId)
    if (item.status === 'queued' && humanPrompt(input) && item.admitted === input.revision &&
        !promptAt.has(item.inputId) && !terminalStarts.has(item.inputId))
      promptAt.set(item.inputId, null) // The queue dock owns this admission for now.
  }
  const batches = new Map()
  const asking =
    !historical &&
    pendingQuestion?.sessionId &&
    !records.some(
      ({ fact }) =>
        fact.type === 'tool/result' &&
        fact.inputId === pendingQuestion.inputId &&
        fact.callId === pendingQuestion.callId &&
        pendingQuestion.startId === fact.start + '.' + fact.request,
    )
  for (const {
    revision,
    fact: f,
    source,
    origin,
    repeat,
    outputRef,
    changeRevision,
    teamReview,
    approvalOrigin,
    change: fileChange,
    program,
    goalReplyMissing,
    durationMs,
    toolName,
    commandReceipt,
  } of records) {
    while (nextArrival < arrivals.length && arrivals[nextArrival].seqs[0] <= revision)
      rows.push(arrivals[nextArrival++])
    const turn = { id: f.inputId, complete: terminalStarts.has(f.inputId) }
    const goal = goalOrigin(f, origin)
    const message = (role, text, at = revision) => ({
      kind: 'message',
      id: 'message:' + at,
      role,
      text,
      seqs: [at],
      turn,
      ...(role === 'assistant' && { stepStartSeq: steps.get(f.inputId) ?? revision }),
    })
    const controlId = f.type === 'input/admitted' ? f.inputId : f.type === 'steer/admitted' ? f.steerId : null
    if (f.type === 'steer/admitted' && f.origin?.kind === 'human' && f.steerId.startsWith('goal-edit:')) {
      rows.push({
        id: 'steer:' + revision, kind: 'other', label: 'goal', title: uiText('目標已更新'),
        detail: f.text, seqs: [revision], turn,
      })
      continue
    }
    if (/^team-(?:review|report):/.test(controlId ?? '')) {
      const change = controlId.startsWith('team-review:')
      rows.push({
        id: 'team-notice:' + revision,
        kind: 'other',
        label: 'team',
        title: change ? '已請主代理評估角色的模型變更' : '團隊結果已交回主代理',
        detail: f.text,
        seqs: [revision],
        turn,
      })
      continue
    }
    const report = f.type === 'input/cancelled' ? teammateReports.get(f.inputId)
      : controlId && isTeammateNotice(f) ? teammateReports.get(controlId) : undefined
    if (report) {
      if (report.position) continue // Already scheduled by the verified arrival.
      // Without host coordinates, keep the first visible identity and use
      // only a visible steer addressed to the confirmed consumer.
      const parent = !report.inline && report.parent
      const position = parent && report.steer?.inputId === parent ? report.steer.revision : report.revision
      if (position !== revision) continue
      const inputId = controlId ?? f.inputId
      if (report.inline) {
        rows.push({
          ...message('assistant', '**' + uiText('子代理回報') + '**\n\n' + teammateReport(report.text)),
          id: 'teammate-report:' + report.revision,
          inputId,
          turn: { id: inputId, complete: terminalStarts.has(inputId) },
        })
      } else rows.push(reportActivity(inputId, report, position))
      continue
    }
    if (f.type === 'input/admitted' && promptAt.has(f.inputId)) continue
    const placed = promptAt.get(f.inputId) === revision ? inputs.get(f.inputId) : undefined
    if (placed && f.type === 'input/cancelled') {
      rows.push({
        id: 'outcome:' + revision,
        kind: 'other',
        label: f.type,
        title: uiText('已取消排隊，未送至模型'),
        detail: [
          promptText(placed.fact),
          ...(placed.fact.images ?? []).map(image => image.name ? uiText('圖片「{name}」', { name: image.name }) : uiText('圖片')),
        ].filter(Boolean).join('\n'),
        seqs: [revision, placed.revision],
      })
      continue
    }
    if (goal) {
      rows.push({
        id: 'goal-input:' + revision,
        kind: 'other',
        label: 'goal',
        title: uiText('繼續執行目標'),
        ...(goal.description && { detail: goal.description }),
        seqs: [revision],
        turn,
      })
    } else if (f.type === 'input/admitted' || placed) {
      const input = placed?.fact ?? f
      rows.push({
        ...message('user', promptText(input), placed?.revision ?? revision),
        ...(input.images && { imageRefs: input.images, imageInputId: input.inputId }),
      })
    }
    if (historical && (f.type === 'aside/admitted' || f.type === 'aside/end')) {
      rows.push({
        id: 'aside:' + revision,
        kind: 'other',
        label: 'aside',
        title: f.type === 'aside/admitted' ? '旁問' : '旁問回覆',
        detail: f.text ?? f.answer,
        seqs: [revision],
        turn,
      })
    }
    if (f.type === 'steer/admitted') {
      rows.push({
        id: 'steer:' + revision,
        kind: 'other',
        label: 'steer',
        title: steerLabels[statuses.get(f.steerId)] ?? '回合引導',
      })
      rows.push({ ...message('user', f.text),
        ...(f.images && { imageRefs: f.images, imageSteerId: f.steerId }) })
    }
    if (f.type === 'steer/applied') {
      if (f.priorAnswer) rows.push(message('assistant', f.priorAnswer))
      steps.set(f.inputId, revision)
    }
    if (f.type === 'turn/start') steps.set(f.inputId, revision)
    if (f.type === 'tool/request') {
      if (f.text) rows.push(message('assistant', f.text))
      batches.set(revision, f.calls)
      for (const call of f.calls) {
        const id = 'tool:' + revision + ':' + call.id
        if (call.name === 'ask_user_questions' && call.questions?.every((q) => typeof q.title === 'string')) {
          calls.set(id, { kind: 'user-questions', questions: call.questions })
          if (
            asking &&
            pendingQuestion.inputId === f.inputId &&
            pendingQuestion.callId === call.id &&
            pendingQuestion.startId === f.start + '.' + revision
          )
            continue
          rows.push({
            ...message('assistant', call.questions.map((q) => q.title).join('\n\n')),
            id: 'question:' + revision + ':' + call.id,
          })
          continue
        }
        let args = call.argumentsPreview
        try {
          args = JSON.parse(args)
        } catch {
          /* A long argument can be a bounded preview. */
        }
        const row = {
          id,
          kind: 'tool',
          name: call.name,
          args,
          ...(typeof call.summary === 'string' && call.summary && { summary: call.summary }),
          turn,
          groupScope: f.inputId,
        }
        rows.push(row)
        calls.set(id, row)
      }
    }
    if (f.type === 'turn/approval-policy') {
      const name = {
        'ask-all': '逐次核准',
        'ask-changes': '要求核准',
        scoped: '依已授權範圍執行',
        delegate: '代我核准',
        'full-access': '完整存取權',
      }[f.policy]
      rows.push({
        id: 'approval-policy:' + revision,
        kind: 'other',
        label: 'approval-policy',
        title: '核准模式已切換 · ' + name,
        seqs: [revision],
      })
    }
    // A host-attested allow (full-access within its granted scope) is not an
    // operator decision. The reference clients keep permission commands out of
    // the chat too (DSH's isVisibleChatNode drops them); explicit grants,
    // remembered approvals, delegated approvals and operator choices remain.
    if (f.type === 'tool/approval' && f.decision === 'allow' && f.source !== 'policy' && approvalOrigin !== 'host')
      rows.push({
        id: 'approval:' + revision,
        kind: 'other',
        label: '核準',
        title:
          ({
            session: '已允許此視窗內的相同操作',
            remembered: '沿用先前核准',
            delegate: '代審已允許',
          }[approvalOrigin] ?? '已核准') +
          ' · ' +
          toolLabel(calls.get('tool:' + f.request + ':' + f.callId)?.name ?? f.callId),
      })
    if (f.type === 'tool/approval' && f.decision === 'deny') {
      const id = 'tool:' + f.request + ':' + f.callId
      let row = calls.get(id)
      if (!row) {
        row = { id, name: f.callId, turn }
        calls.set(id, row)
        rows.push(row)
      }
      Object.assign(row, {
        kind: 'other',
        label: '核準',
        title: (approvalOrigin === 'delegate' ? '代審未核准' :
          approvalOrigin === 'host' ? '操作未獲授權' : '已拒絕') + ' · ' + toolLabel(row.name),
        detail: row.args === undefined ? 'TOOL_APPROVAL_DENIED' : JSON.stringify(row.args, null, 2),
      })
    }
    if (f.type === 'tool/result') {
      if (repeat)
        rows.push({
          id: 'tool-repeat:' + revision,
          kind: 'other',
          label: '工具提醒',
          seqs: [revision],
          turn,
          title: repeat.evidence ? '重複查閱既有證據' : '連續 ' + repeat.count + ' 次取得相同工具結果',
          detail:
            repeat.tools.join('、') +
            ' · 首筆請求 #' +
            repeat.firstRequest +
            '，本筆 #' +
            repeat.request +
            '。' +
            (repeat.level === 'pause'
              ? '持續目標已達停止本回合的條件。'
              : repeat.readOnly
                ? '已提醒模型查看前次結果或改用其他做法。'
                : '已提醒模型核對操作效果。相同輸出不能證明重做沒有影響。'),
        })
      const id = 'tool:' + f.request + ':' + f.callId
      let row = calls.get(id)
      if (row?.kind === 'user-questions' && f.questionReply) {
        steps.set(f.inputId, revision)
        const response = f.questionReply
        if (response.status === 'answered' && Array.isArray(response.answers)) {
          const lines = response.answers
            .map((a) => {
              const q = row.questions.find((q) => q.id === a.questionId)
              return a.kind === 'text' ? a.text : q?.options.find((o) => o.id === a.optionId)?.label
            })
            .filter((v) => typeof v === 'string')
          if (lines.length)
            rows.push({ ...message('user', lines.join('\n\n')), id: 'question-answer:' + revision })
        }
        continue
      }
      if (!row) {
        row = {
          id,
          kind: 'tool',
          name:
            typeof toolName === 'string' && toolName
              ? toolName
              : source?.kind === 'read'
                ? 'read_file'
                : source?.kind === 'search'
                  ? 'search_text'
                  : source?.kind === 'references' &&
                      ['read_references', 'find_references'].includes(source.tool)
                    ? source.tool
                    : f.callId,
          turn,
          groupScope: f.inputId,
        }
        rows.push(row)
      }
      if (outputRef) row.outputLink = { ref: outputRef, inputId: f.inputId, revision }
      if (f.errorCode === 'TOOL_APPROVAL_DENIED' || f.errorCode === 'TOOL_APPROVAL_UNAVAILABLE') {
        const reason = f.errorCode === 'TOOL_APPROVAL_UNAVAILABLE' ? '無法取得核準' : '已拒絕'
        Object.assign(row, {
          kind: 'other',
          label: '核準',
          title: row.kind === 'other' && row.label === '核準' && row.title
            ? row.title : reason + ' · ' + toolLabel(row.name),
          detail: [row.args === undefined ? undefined : JSON.stringify(row.args, null, 2), f.errorCode]
            .filter(Boolean)
            .join('\n'),
        })
        steps.set(f.inputId, revision)
        continue
      }
      const waitState = f.outcomeUnknown || isUnconfirmedToolCode(f.errorCode)
        ? 'unknown'
        : ['TOOL_TIMEOUT', 'COMMAND_TIMEOUT', 'PTC_RUN_TIMEOUT'].includes(f.errorCode)
          ? 'timed-out'
          : ['TOOL_CANCELLED', 'COMMAND_CANCELLED', 'PTC_RUN_CANCELLED', 'TEAMMATE_ABORTED'].includes(f.errorCode)
            ? 'cancelled'
            : undefined
      // A partial batch cannot authorize its own tail. A later actual
      // receipt takes precedence over provisional skipped state.
      if (waitState === 'unknown') {
        const batch = batches.get(f.request) ?? []
        const pos = batch.findIndex((c) => c.id === f.callId)
        if (pos >= 0)
          for (const other of batch.slice(pos + 1)) {
            const sibling = calls.get('tool:' + f.request + ':' + other.id)
            if (sibling?.kind === 'tool' && sibling.turn?.id === f.inputId && !sibling.resultReceived) {
              sibling.notDispatched = true
              sibling.groupScope = sibling.id
            }
          }
        row.groupScope = id
      }
      // A foreground command promoted to a background job (or started with
      // run_in_background) returns a running result without an error code. It is
      // an active background job, not a completed call.
      const local = !f.errorCode && row.name === 'run_local_command' &&
        typeof f.outputPreview === 'string' ? shellResult(f.outputPreview) : undefined
      const backgroundRunning = local?.status === 'running'
      if (backgroundRunning && local.jobId) {
        if (finished.has(local.jobId)) row.backgroundSettled = true
        else backgroundStarts.set(local.jobId, row)
      }
      if (commandReceipt && commandReceipt.status !== 'unconfirmed') {
        const launch = backgroundStarts.get(commandReceipt.id)
        if (launch) launch.backgroundSettled = true
        backgroundStarts.delete(commandReceipt.id)
      }
      if (!f.errorCode && !f.truncated && ['check_local_command', 'stop_local_command'].includes(row.name)) {
        // A promotion is historical once the same job has a confirmed final
        // receipt. Keep the original "moved to background" label on expansion.
        let result
        try { result = JSON.parse(f.outputPreview) } catch { /* no settled receipt */ }
        const launch = backgroundStarts.get(result?.id)
        if (launch && row.args?.id === result.id && confirmedCommand(result)) {
          launch.backgroundSettled = true
          backgroundStarts.delete(result.id)
        }
      }
      // A managed run_command records a nonzero exit as a completed process
      // without a ToolOutput errorCode. Project it as a failed row here so a
      // process merely ending is never shown as generic success, live or restored.
      const commandFailed =
        row.name === 'run_command' &&
        typeof f.outputPreview === 'string' &&
        shellFailed(shellResult(f.outputPreview))
      if (f.errorCode === 'TOOL_EFFECT_UNRESOLVED' || f.errorCode === 'TOOL_CANCELLED_BEFORE_DISPATCH')
        row.notDispatched = true
      else delete row.notDispatched
      Object.assign(row, {
        resultReceived: true,
        ...(f.errorCode && { errorCode: f.errorCode }),
        ...(f.truncated && { truncated: true }),
        ...(source && { source }),
        ...(fileChange && { change: fileChange }),
        ...(program && row.name === 'run_code' && { program }),
        ...(durationMs !== undefined && { durationMs }),
        output: f.errorCode ? f.errorCode + ' · ' + f.outputPreview : f.outputPreview,
        ...(waitState
          ? { waitState }
          : f.errorCode || commandFailed
            ? { isError: true }
            : backgroundRunning
              ? { waitState: 'running' }
              : {}),
      })
      steps.set(f.inputId, revision)
    }
    const edits = changeRevision
      ? { changes: { start: f.start, inputId: f.inputId, changeRevision } }
      : teamReview && f.type === 'turn/end' && f.answer?.trim()
        ? { changes: { start: f.start, inputId: f.inputId } }
        : undefined
    const missingReply = missingGoalReply(f, goalReplyMissing)
    if (f.type === 'turn/end' && !missingReply && (f.answer || edits))
      rows.push({
        ...(f.answer
          ? message('assistant', f.answer)
          : { id: 'change:' + revision, kind: 'other', title: '已完成編輯', seqs: [revision] }),
        ...edits,
        ...(source && { source }),
      })
    const outcome = {
      'turn/stopped': '已停止本回合',
      'turn/interrupted': '回合已中斷',
      'input/cancelled': '已取消排隊訊息',
      'turn/failed':
        failureExplanation(f.code) ??
        {
          MODEL_TRUNCATED: '模型輸出遭截斷，這次回答未完成',
          VIDEO_ROUTE_UNAVAILABLE: '供應商未接受原生影片讀取。未改用其他連線',
          VIDEO_PROVIDER_FAILED: '影片請求未完成，請核對原回合及用量',
          VIDEO_CONTEXT_LIMIT: '影片與歷史內容超出模型容量',
          VIDEO_MEDIA_LIMIT: '影音片段超出供應商的大小限制',
          VIDEO_AUTH_REQUIRED: '請核對目前連線的存取權',
          VIDEO_ROUTE_CHANGED: '影片連線已變更，本回合已停止',
          VIDEO_SOURCE_MISSING: '原影片已關閉，請重新選取',
          TOOL_REPEAT_NO_PROGRESS:
            f.component === 'session' ? '本回合因連續相同的唯讀結果停止。這不會取消背景工作。' : '回合失敗',
          TOOL_BATCH_POLICY_FAILED:
            f.component === 'session' ? '工具結果已保留，無法核對後續執行條件' : '回合失敗',
          MODEL_BINDING_CHANGED: '排隊時的模型設定已變更，這筆訊息未送至模型',
          MODEL_BINDING_UNVERIFIABLE: '重開後無法核對原模型設定，這筆訊息未送至模型',
        }[f.code] ?? '回合失敗',
    }
    if (missingReply || outcome[f.type])
      rows.push({
        id: 'outcome:' + revision,
        ...edits,
        kind: 'other',
        label: f.type,
        ...(missingReply && { goalReplyMissing, seqs: [revision] }),
        ...(f.type === 'turn/failed' && {
          inputId: f.inputId,
          seqs: [revision],
          code: f.code,
          inputRevision: inputs.get(f.inputId)?.revision,
          ...(inputs.get(f.inputId)?.fact.origin?.kind === 'goal' && { automaticGoal: true }),
          ...(retry?.phase === 'failed' && retry.retriesUsed === 0 &&
            retry.inputId === f.inputId && retry.start === f.start && {
              firstAttemptFailed: true,
              ...(Number.isSafeInteger(retry.httpStatus) && { httpStatus: retry.httpStatus }),
            }),
          inputLabel: inputLabel(inputs.get(f.inputId))?.trim().slice(0, 90),
          blockedBeforeModel:
            f.component !== 'tool' &&
            [
              'REQUEST_BYTES_EXCEEDED',
              'MODEL_BINDING_CHANGED',
              'MODEL_BINDING_UNVERIFIABLE',
              'MODEL_BINDING_UNAVAILABLE',
              'MODEL_BINDING_REQUIRED',
              'INPUT_ESTIMATE_EXCEEDED',
            ].includes(f.code),
        }),
        title: missingReply ?? (
          outcome[f.type] +
          (f.code && !(f.code === 'TOOL_REPEAT_NO_PROGRESS' && f.component === 'session')
            ? ' · ' + f.code
            : '')),
        ...(f.code === 'TOOL_REPEAT_NO_PROGRESS' &&
          f.component === 'session' && { detail: '識別碼 ' + f.code + '。已提交的工具操作和結果均保留。' }),
        ...(source && { source }),
      })
  }
  return rows
}
