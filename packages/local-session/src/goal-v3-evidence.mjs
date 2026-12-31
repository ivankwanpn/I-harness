import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { judgeRun, judgeVitestRun } from '@ih-neo/proposal-verifier'
import { workspaceFileReader } from '@ih-neo/workspace-tools'
import { programReceipts } from './ptc-receipts.mjs'
import { goalConstraintSource } from './session-goal-v3.mjs'
import { continuationRequested, holdRequested } from './operator-stop.mjs'
import { teammateChildSessionId } from './teammates-actor-host.mjs'
import { checkEvidence } from './teammate-verification.mjs'
import {
  commandSucceeded, recoveryArgsDigest, recoveryFileKey, recoveryOperationKey, requiresRecordedApproval, toolNotStarted,
} from './tool-recovery.mjs'

const writes = new Set(['create_workspace_file', 'edit_workspace_file', 'create_file', 'edit_file'])
const background = new Map([
  ['start_tests', 'verify_tests'],
  ['start_typecheck', 'verify_types'],
  ['start_project_tests', 'verify_project_tests'],
])
const verificationTools = new Set([...background.keys(), ...background.values()])
const shellTools = new Set(['run_command', 'run_local_command'])
const todoTools = new Set(['todo_write', 'update_todos'])
const progressTools = new Set(['team_task_create', 'team_task_update', 'create_goal', 'update_goal'])
// These calls can invalidate prior acceptance, even when their results
// cannot serve as a versioned file receipt (for example, a shell exit).
const canChangeFiles = new Set([
  ...writes, ...shellTools, 'apply_patch', 'apply_symbol_rename', 'apply_source_patch',
  'create_source_file', 'edit_source_file', 'create_source_workspace_file', 'edit_source_workspace_file',
])
const supported = new Set([
  ...canChangeFiles, ...background.keys(), 'verify_tests', 'verify_types',
  'run_workspace_check', 'run_confined_snapshot_check', 'run_confined_snapshot_command',
  'read_file', 'find_files', 'subagent', 'send_message', 'wait_agent', 'list_agents', 'check_local_command',
  'create_goal', 'update_goal',
])
const version = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
const digest = text => createHash('sha256').update(text).digest('hex')
const json = text => { try { return JSON.parse(text) } catch { return null } }
const missing = reason => ({ reason })
const notStarted = row => !row.result.outcomeUnknown &&
  (row.result.notStarted === true || toolNotStarted(row.name, row.result.errorCode, row.value))

// A todo receipt establishes only that the local list was updated. A
// replacement package can use the same name but cannot attest local scope.
function settledTodo(call, sessionLocalWrite) {
  return sessionLocalWrite === true && call.effect === 'write' && call.status === 'settled' &&
    call.outcome === 'success' && !call.errorCode && !call.outcomeUnknown && !call.fileVersion && call.change !== 'confirmed'
}

// The host journals a successful PTC read before the guest receives it. The
// outer result cannot commit until update_goal returns. Use the original
// request, outer slot and inner ID to locate that receipt. IDs can skip and
// reads can settle out of order. Never use guest output as evidence.
function programRead(call, runId, ctx, { anchor, at, callIndex, sequence, sentRead }) {
  if (call.tool !== 'read_file' || call.status !== 'settled' || call.outcome !== 'success' ||
      call.change !== 'none' || !call.ref || !call.fileKey) return
  const args = sentRead?.(call.callId)
  if (!args || args.sourceId != null || recoveryArgsDigest(args) !== call.argsDigest ||
      recoveryFileKey(call.tool, args) !== call.fileKey) return
  const value = json(call.content)
  if (value?.path !== args.path || value.sourceId != null || !version(value?.version)) return
  const { inputId, start, request, outerCallId } = ctx
  return {
    name: call.tool, args, value, outerCallId,
    result: { inputId, start, request, callId: 'ptc:' + runId + ':' + call.callId },
    at, sequence, ref: { anchor, callIndex, innerCallId: call.callId },
  }
}

async function completionReads(history, source, ctx) {
  const entry = history.entryAt(ctx.request)
  const batch = entry?.record.fact
  if (batch?.type !== 'tool/request' || batch.inputId !== ctx.inputId || batch.start !== ctx.start) return false
  if (!ctx.nestedCall) {
    const index = batch.calls.findIndex(c => c.name === 'update_goal' && c.id === ctx.callId)
    return index >= 0 && batch.calls.slice(index + 1).every(c => c.name === 'get_goal') ? [] : false
  }
  // During a program its outer result has not committed. Do not overlook
  // a check, an assignment or a write already attempted in that program.
  const { inputId, start, request, outerCallId: callId } = ctx
  const outer = batch.calls.at(-1)
  if (outer?.name !== 'run_code' || outer.id !== callId) return false
  const program = await source.readProgram?.(source.log, { inputId, start, request, callId })
  if (program?.status !== 'partial' || !program.runId || !Array.isArray(program.calls)) return false
  const current = program.calls.at(-1)
  if (current?.tool !== 'update_goal' || current.effect !== 'write' ||
      ctx.callId !== 'ptc:' + program.runId + ':' + current.callId) return false
  // run_code is exclusive. Earlier calls of this same model batch have
  // already committed. The request is a locator, not the read's position.
  const position = { anchor: entry.anchor, at: entry.at, callIndex: batch.calls.length - 1,
    sequence: history.headRevision + 1, sentRead: source.programReads?.get(ctx.callId) }
  const reads = []
  for (const [i, call] of program.calls.slice(0, -1).entries()) {
    if (todoTools.has(call.tool)) {
      if (!settledTodo(call, source.isSessionLocalWrite?.(call.tool))) return false
      continue
    }
    if (call.effect !== 'read' || canChangeFiles.has(call.tool) || progressTools.has(call.tool)) return false
    const read = programRead(call, program.runId, ctx, position)
    if (read) reads.push({ ...read, partialIndex: i + 1 })
  }
  return reads
}

// Only tool requests and their own native results have standing. Inspected
// program values, replay tools, model prose and summaries are never receipts.
function operations(history, turn, { assignmentIndex, ...owner } = {}) {
  const items = []
  if (!turn.start) return items
  const pending = new Map()
  let switched = false
  for (let i = turn.start + 1; i <= history.headRevision; i++) {
    const { record: { fact }, anchor, at } = history.entryAt(i)
    if (fact.type === 'turn/start') break
    if (fact.start !== turn.start || fact.inputId !== turn.inputId) continue
    if (fact.type === 'turn/approval-policy') {
      // After any policy change core records every decision, even a
      // policy grant. An earlier implicit dispatch remains unresolved.
      switched = true
      if (fact.call?.phase === 'dispatched') {
        const row = pending.get(fact.call.request + ':' + fact.call.callId)
        if (row) row.authorized = true
      }
      continue
    }
    if (fact.type === 'tool/approval') {
      const row = pending.get(fact.request + ':' + fact.callId)
      if (row) row.authorized = fact.decision === 'allow'
      continue
    }
    if (fact.type === 'tool/request') {
      for (const [index, call] of fact.calls.entries()) {
        if (call.name !== 'run_code' && !writes.has(call.name) && !verificationTools.has(call.name) && !checkEvidence(call.name) &&
            !shellTools.has(call.name)) continue
        pending.set(i + ':' + call.id, {
          name: call.name, args: json(call.argumentsJson), ref: { ...owner, anchor, callIndex: index },
          result: { inputId: turn.inputId, start: turn.start, request: i, callId: call.id },
          pending: true, at, sequence: i,
        })
      }
      continue
    }
    if (fact.type !== 'tool/result') continue
    pending.delete(fact.request + ':' + fact.callId)
    const request = history.entryAt(fact.request)?.record.fact
    const callIndex = request?.calls?.findIndex(call => call.id === fact.callId)
    const original = request?.calls?.[callIndex]
    if (!original || request.start !== fact.start || request.inputId !== fact.inputId) continue
    const entries = original.name === 'run_code'
      ? programReceipts(original, fact)
      : [{ call: original, result: fact }]
    for (const { call, result, index } of entries ?? []) {
      if (!supported.has(call.name)) continue
      const args = json(call.argumentsJson), value = json(result.content)
      // Never use a reference project or an unknown result for workspace evidence.
      if (call.name === 'read_file' && (args?.sourceId != null || value?.sourceId != null || result.outcomeUnknown)) continue
      items.push({
        name: call.name, args, result, value, at, sequence: i, callIndex, assignmentIndex,
        ...(index && { outerCallId: fact.callId }),
        ref: { ...owner, anchor, ...(index && { index }) },
      })
    }
  }
  for (const row of pending.values()) {
    if (row.authorized ?? !(switched || requiresRecordedApproval(row.name, turn.approval ?? 'scoped')))
      items.push(row)
  }
  return items
}

// Revisions from different transcripts are incomparable. A child check
// must pin the actual written version and its recorded time must agree.
function precedes(write, receipt) {
  if (write.ref.memberId !== receipt.ref.memberId)
    return Date.parse(write.at) <= Date.parse(receipt.at)
  return write.sequence < receipt.sequence ||
    (write.sequence === receipt.sequence && write.ref.index < receipt.ref.index)
}

// An interrupted program has no committed outer result. Inspect its own
// journal, never its script. Partial rows identify possible effects but
// cannot prove that a required check passed or a requested file was saved.
async function pendingProgram(source, ctx, outer) {
  if (outer.ref.memberId) return
  const key = outer.result
  // completionReads already verified this live call and its siblings.
  if (ctx.nestedCall && key.inputId === ctx.inputId && key.start === ctx.start &&
      key.request === ctx.request && key.callId === ctx.outerCallId) return []
  const saved = await source.readProgram?.(source.log, key)
  if (!['partial', 'recorded'].includes(saved?.status) || !saved.runId || !Array.isArray(saved.calls) ||
      (saved.status === 'partial' && !saved.calls.length)) return
  return saved.calls.filter(call => {
    if (call.status === 'not-started' && call.outcome === 'denied' && call.change === 'none') return false
    // A later mount cannot prove the scope of an earlier call. Older
    // journals without the original host attestation stay unconfirmed.
    if (todoTools.has(call.tool)) return !settledTodo(call, call.sessionLocalWrite)
    if (progressTools.has(call.tool) && call.status === 'settled' && call.outcome === 'success') return false
    return call.effect !== 'read' || canChangeFiles.has(call.tool)
  })
}

function verifiedAfter(outer, call, row) {
  if (row.ref.memberId || !precedes(outer, row)) return false
  if (call.fileKey && writes.has(call.tool))
    return recoveryFileKey(row.name, row.args) === call.fileKey
  if (call.tool !== row.name) return false
  return call.operationKey
    ? recoveryOperationKey(row.name, row.args) === call.operationKey
    : !!call.argsDigest && recoveryArgsDigest(row.args) === call.argsDigest
}

// A lead can refine its working objective without another instruction. That
// does not retire the user's deliverables or already verified work. A real
// redirection is bound to a panel edit, a human turn or an applied steer.
function objectiveScope(goal, events, directed) {
  const { id, revision } = goal.ref
  if (!events) return { first: revision, rounds: null }
  const start = events.findIndex(e => ['create', 'replace'].includes(e.command.type) && e.command.commandId === id)
  if (start < 0) throw Error('Missing goal identity')
  let objective = events[start].command.objective
  let requested = objective
  let first = 1
  let edit
  const rounds = []
  for (const { command } of events.slice(start + 1)) {
    if (command.expected?.id !== id) throw Error('Goal identity changed')
    if (command.type === 'admit-round') rounds.push(command.expected.revision)
    if (command.type === 'edit' && command.objective !== undefined && command.objective !== objective) {
      objective = command.objective
      if (command.actor === 'model' && !directed.has(command.expected.revision)) continue
      first = command.expected.revision + 1
      requested = objective
      edit = command
    }
  }
  if (objective !== goal.objective || first > revision) throw Error('Objective changed')
  return { first, rounds, edit, requested }
}

function sources(history, goal, ctx, events) {
  const applied = (history.steering ?? []).filter(s => s.status === 'applied' && s.origin?.kind === 'human')
  const directed = new Set()
  const cached = new Map()
  if (events?.some(({ command: c }) => c.type === 'edit' && c.actor === 'model' && c.expected.id === goal.ref.id)) {
    // Use the same resume and status semantics as the desktop. Neither
    // "continue" nor a progress question retires an outstanding deliverable.
    const mayRedirect = text => !continuationRequested(text) && !holdRequested(text)
    for (const turn of history.inputs) {
      const human = turn.origin?.kind === 'human' && mayRedirect(turn.text)
      const steers = applied.filter(s => s.inputId === turn.inputId && s.start === turn.start &&
        !s.steerId.startsWith('goal-edit:') && mayRedirect(s.text))
      if (!human && !((turn.origin?.kind === 'human' || turn.origin?.goalId === goal.ref.id) && steers.length)) continue
      const rows = operations(history, turn)
      cached.set(turn, rows)
      let since = turn.start
      for (const row of rows) {
        if (row.name !== 'update_goal' || row.args?.action !== 'edit' || row.args.goal_id !== goal.ref.id ||
            row.result.errorCode || row.value?.goal?.id !== goal.ref.id ||
            row.value.goal.revision !== row.args.revision + 1) continue
        if (human || steers.some(s => s.resolved > since && s.resolved < row.result.request))
          directed.add(row.args.revision)
        since = row.sequence
      }
    }
  }
  const { first, rounds, edit, requested } = objectiveScope(goal, events, directed)
  const current = n => n >= first && n <= goal.ref.revision
  const items = []
  const inputs = new Set()
  const objectives = [goal.objective]
  if (requested && requested !== goal.objective) objectives.push(requested)
  const panelEdit = edit?.actor === 'user' ? 'goal-edit:' + digest(edit.commandId) : null
  const directions = []
  const human = []
  const constraint = goalConstraintSource(events)
  if (constraint?.actor === 'user' && constraint.objective) human.push(constraint.objective)
  const preempted = new Set()
  for (const turn of history.inputs) {
    const origin = turn.origin
    if (origin?.kind !== 'human' && !(origin?.kind === 'goal' && origin.goalId === goal.ref.id &&
        origin.round <= goal.roundsStarted &&
        (!rounds || rounds[origin.round - 1] === origin.revision))) continue
    let rows = cached.get(turn) ?? operations(history, turn)
    let steers = applied.filter(s => s.inputId === turn.inputId && s.start === turn.start)
    if (origin.kind === 'goal' && !current(origin.revision)) {
      // A live edit retains the admission for accounting. Evidence starts
      // at the actual edit receipt or the panel's applied instruction.
      if (!edit) continue
      const panel = steers.find(s => s.steerId === panelEdit)
      const tool = rows.find(row => row.name === 'update_goal' && row.args?.action === 'edit' &&
        row.args.goal_id === goal.ref.id && row.args.revision === edit.expected.revision &&
        !row.result.errorCode && row.value?.goal?.id === goal.ref.id && row.value.goal.revision === first)
      const boundary = panel?.resolved ?? tool?.sequence
      if (!boundary) continue
      // A single program can edit the goal, then read the new deliverable.
      // Its steps share a request and result, but have a verified order.
      rows = rows.filter(row => panel ? row.result.request > boundary : precedes(tool, row))
      const direction = panel ?? steers.findLast(s => s.resolved < tool.result.request)
      steers = steers.filter(s => s.admitted >= (direction?.admitted ?? boundary))
    }
    if (turn.origin.kind === 'human') {
      const joined = rows.find(row => ['create_goal', 'update_goal'].includes(row.name) &&
        !row.result.errorCode && row.value?.goal?.id === goal.ref.id &&
        current(row.value.goal.revision))
      if (!joined && turn.inputId !== ctx.inputId) continue
      if (joined?.value.goal.revision === first &&
          (joined.name === 'create_goal' || ['edit', 'replace'].includes(joined.args?.action))) objectives.push(turn.text)
      // A new human request can preempt an old write in the same input.
      // Require an explicit host non-dispatch while that request was
      // waiting, followed by its application before goal creation.
      if (joined?.name === 'create_goal') {
        for (const row of rows) {
          if (writes.has(row.name) && row.result.errorCode === 'TOOL_CANCELLED_BEFORE_DISPATCH' &&
              !row.result.outcomeUnknown && typeof row.args?.path === 'string' &&
              applied.some(s => s.inputId === turn.inputId && s.start === turn.start &&
                s.admitted < row.sequence && row.sequence < s.resolved && s.resolved < joined.result.request))
            preempted.add(row)
        }
      }
    }
    inputs.add(turn.inputId)
    if (turn.origin.kind === 'human') human.push(turn.text)
    directions.push(...steers.map(s => s.text))
    items.push(...rows)
  }
  const instructions = [...objectives, ...directions]
  const relevant = items.filter(row => !preempted.has(row) ||
    instructions.some(text => fileKey(text).toLowerCase().includes(fileKey(row.args.path).toLowerCase())))
  return { items: relevant, inputs, objectives, instructions, human: [...human, ...directions] }
}

// An accepted assignment belongs to the parent birth, member and original
// input, even if the lead was offline when the child finished. Read only that
// transcript, never relaunch an actor or use an arbitrary latest answer.
async function childOperations(source, root, items, signal) {
  const received = new Map()
  const assignments = []
  for (const { name, value, args, result, ref } of items) {
    if (result.errorCode) continue
    if (name === 'wait_agent' || name === 'list_agents') {
      for (const agent of value?.agents ?? []) {
        if (agent.parentId !== root.sessionId || !agent.lastReceipt?.turnId) continue
        if (!received.has(agent.id)) received.set(agent.id, new Set())
        received.get(agent.id).add(agent.lastReceipt.turnId)
      }
    } else if ((name === 'subagent' || name === 'send_message') && value?.accepted === true) {
      const member = name === 'subagent' ? value.member : value.target
      if (member?.parentId !== root.sessionId || !member.id) continue
      assignments.push({ memberId: member.id, assignment: ref.anchor, assignmentIndex: ref.index,
        message: name === 'subagent' ? args?.prompt : args?.message,
        turnId: name === 'subagent' ? null : value.messageId })
    }
  }
  const snapshots = new Map()
  const rows = []
  for (const { memberId, turnId, message, assignment, assignmentIndex } of assignments) {
    const id = teammateChildSessionId(root, memberId)
    if (!snapshots.has(id)) {
      const child = await source.activityGeneration(id, signal)
      if (!child || !source.isTeammateTranscript(id, child)) return
      snapshots.set(id, child.history())
    }
    const history = snapshots.get(id)
    const turn = turnId === null ? history.inputs[0] : history.inputs.find(t => t.inputId === turnId)
    if (turn?.origin?.kind !== 'host' || turn.origin.purpose !== 'teammate' || turn.text !== message ||
        !turn.start || ['queued', 'started'].includes(turn.status)) return
    // A later follow-up can finish before the next roster read. Its stable
    // message id links it independently of the earlier delivery.
    if (turnId === null && received.has(memberId) && !received.get(memberId).has(turn.inputId) &&
        !assignments.some(a => a.memberId === memberId && received.get(memberId).has(a.turnId))) return
    rows.push(...operations(history, turn, { memberId, turnId: turn.inputId, assignment, assignmentIndex }))
  }
  return rows
}

// Text can require evidence, never supply evidence or grant file access.
// Limit each directive to its clause so "explain X but run Y" needs only Y.
const clauseBoundary = /([，,])|[;；。？！!?\n]|\.(?=\s|$)|\b(?:but|then|instead)\b|但是|而是|然後|然后/iu
const discussion = /\b(?:explain|describe|discuss|compare|document|example|how|why|whether|what|not|never|without|avoid|skip|don['’]t|no need)\b|說明|说明|解釋|解释|介紹|介绍|討論|讨论|比較|比较|如何|怎麼|怎么|是否|不(?:要|用|需|必|得|可|能|執|执|運|运|跑)|無需|无需|無須|无须|毋須|毋须|禁止|勿|別|别/iu
const execute = /\b(?:run|rerun|invoke|execute|call|launch|start|use|pass)\b|執行|执行|運行|运行|呼叫|調用|调用|啟動|启动|使用|跑|通過|通过/iu
const mustPass = /\b(?:must|should|needs? to|has to)\s+(?:run|pass|succeed|be executed)\b|(?:須|需|必须|必須)(?:要)?(?:通過|通过|執行|执行)/iu
const userAcceptance = /\b(?:acceptance\s*[:=]\s*user|(?:wait for|await|get|obtain|require|need)\s+(?:the\s+)?(?:my|our|user(?:['’]s)?|operator(?:['’]s)?)\s+(?:final\s+)?(?:acceptance|sign[- ]?off|approval))\b|(?:由|等(?:待)?|待|交給|交给|需要?)\s*(?:我|本人|使用者|用戶|用户)\s*(?:親自|亲自)?(?:驗收|验收|確認|确认)/iu
const waitForAcceptance = 'Stop here and ask the user to explicitly accept the current goal and results in a new message, ' +
  'for example “我已驗收通過” or “I accept this goal as complete.” Do not retry completion or continue automatically while waiting.'
const testSuite = /\b(?:tests|test suite|(?:regression|unit|integration) tests?)\b|測試|测试/iu
const packageTest = /\b(npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b/iu
// Match a literal Node test invocation in an instruction. Only unquoted,
// relative JS paths are arguments. Receipts must match the entire command.
const nodeTest = /\bnode[ \t]+--test(?:[ \t]+(?:\.\/)?(?:\w[\w.-]*\/)*\w[\w.-]*\.[cm]?js)*(?=$|[\s"'`])/u
const nodeFiles = command => command.split(/[ \t]+/u).slice(2).map(fileKey)
const nodeKey = (files, tool) => JSON.stringify(['node', tool, files])
const fileAction = /(?<write>\b(?:create|write|save|generate|produce|deliver|export|edit|modify|update|repair)\b|建立|[創创]建|新[建增]|交付|[產产]生|生成|撰[寫写]|[寫写]入|[儲储保]存[到至]?|存[到入至成]|[輸输]出|編輯|编辑|修改|更新|修[復复正]|[把將将](?=.{1,512}改[成為为]))|\b(?:re-?)?read(?:ing)?\b|[讀读]取|[閱阅][讀读]|重[讀读]|[讀读]回|核[對对]/iu
// Keep quoted paths intact. Bare names end at a list boundary, not at
// the first dot of a compound extension or a directory component.
const fileName = /[`"「']([^`"」'\n]{1,512}\.[\w-]+)[`"」']|([^\s"'「」`、,，。；:：()（）]{1,512}?(?:\.[a-z][\w-]*)+)(?=$|[^\w.\\/-])/giu
const fileKey = path => path.replaceAll('\\', '/').replace(/^\.\//, '')
const stableVersion = /版本\s*(?:未(?:改)?[變变]|不[變变]|一致)|\bversions?\s+(?:(?:is|are|remains?)\s+)?unchanged\b/iu
const crossTurn = /(?:跨|不同的?)\s*(?:回合|[輪轮]次?)|\b(?:across|between|different|separate)\s+(?:(?:two|different|separate)\s+)?(?:turns|rounds)\b/iu

function fileFailure(path, reason) {
  if (!path) return missing('An unnamed file ' + reason)
  const name = fileKey(path)
  const safe = name.length <= 180 && name.split('/').every(part =>
    /^[\p{L}\p{N}\p{M}_. -]+$/u.test(part) && part === part.trim() && !part.startsWith('.') && !part.endsWith('.') &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d) *(?:\.|$)/i.test(part.normalize('NFKC')))
  return missing((safe ? 'File "' + name + '"' : 'The requested file') + ' ' + reason)
}

// Only journal coordinates and host-enumerated slots. Never print IDs, tool
// arguments, guest output or a ref copied from a file/check result payload.
const receiptAnchor = value => typeof value === 'string' && /^[1-9]\d{0,15}\.[a-f0-9]{64}$/.test(value)
  ? value : 'unavailable'

function receiptLocation({ name, ref, callIndex, assignmentIndex, partialIndex, pinIndex, pending }) {
  const kind = writes.has(name) ? 'write' : name === 'read_file' ? 'read' : name === 'script-result' ? name : 'check'
  const liveRead = name === 'read_file' && partialIndex !== undefined
  const fields = [ref.memberId ? 'child' : 'lead', kind]
  if (ref.memberId) {
    fields.push('assignment=' + receiptAnchor(ref.assignment))
    if (assignmentIndex) fields.push('assignmentIndex=' + assignmentIndex)
  }
  fields.push((liveRead || pending ? 'requestAnchor=' : 'anchor=') + receiptAnchor(ref.anchor))
  if (ref.index) fields.push('index=' + ref.index)
  else fields.push('callIndex=' + (callIndex ?? ref.callIndex))
  if (liveRead) fields.push('partialIndex=' + partialIndex)
  if (pinIndex !== undefined) fields.push('pinIndex=' + pinIndex)
  return fields.join(' ')
}

function pinReason(error) {
  switch (error?.code) {
    case 'ENOENT': return 'is missing at readback (ENOENT).'
    case 'FILE_NOT_FOUND': return 'is missing at readback (FILE_NOT_FOUND).'
    case 'FILE_CHANGED':
    case 'STALE_PROPOSAL': return 'changed since the recorded version. Read it again.'
    default: return 'could not be read back at the recorded version.'
  }
}

function pinFailure({ path, version: expected }, need, row, reason, read) {
  const receipts = [receiptLocation(row)]
  if (read && read !== row) receipts.push(receiptLocation(read))
  if (version(expected)) receipts.push('version=' + expected.slice(0, 12))
  return {
    ...fileFailure(need ? path : '', reason + ' [' + receipts.join('; ') + ']'),
    // Compare the actual pin, not the redacted label, the latest request,
    // the set of other receipts or a possibly changing filesystem error.
    missingFile: digest(JSON.stringify(['pin', path, expected])),
  }
}

// Inside a list, "read.js" is a filename. A Chinese verb or negation can
// instead introduce a new directive without a space before the next path.
function startsWithFile(text) {
  const first = text.matchAll(fileName).next().value
  if (first?.index !== 0) return false
  if (first[1] || !/^\p{Script=Han}/u.test(first[2])) return true
  const action = fileAction.exec(text)
  return !discussion.test(first[2]) && (!action || action.index >= first[0].length ||
    first[2][action.index + action[0].length] === '.')
}

// A second verb may introduce a new target, even without a conjunction.
// Keep offsets into the original text but ignore verbs and qualifiers in
// filenames. An unquoted Chinese verb may touch its filename (“修改a.js”).
const fileStepToken = new RegExp(String.raw`(?<join>\s+and\s+|[並并]且?)|${fileAction.source}`, 'giu')
const excludedAction = prefix => discussion.test(prefix) || /不\s*$/u.test(prefix)
function* fileSteps(clause) {
  let previousEnd = 0
  const visible = clause.replace(fileName, (name, quoted, bare, offset) => {
    const before = clause.slice(previousEnd, offset)
    const listed = previousEnd && /^\s*(?:、|&|和|及|與|与|以及|and)?\s*$/iu.test(before)
    previousEnd = offset + name.length
    if (!quoted && !listed && /^\p{Script=Han}/u.test(bare) && !fileAction.test(before) &&
        !startsWithFile(bare)) return name
    return '·'.repeat(name.length)
  })
  let start = 0, action
  for (const token of visible.matchAll(fileStepToken)) {
    if (!token.groups.join) {
      if (!action) { action = token; continue }
      const between = visible.slice(action.index + action[0].length, token.index)
      // A read qualifier in “create a read-only file” cannot cancel a write.
      if (action.groups.write && !token.groups.write &&
          !clause.slice(action.index + action[0].length, token.index).match(fileName)) continue
      yield [clause.slice(start, token.index), visible.slice(start, token.index)]
      if (excludedAction(between)) return
      start = token.index
      action = token
    } else {
      yield [clause.slice(start, token.index), visible.slice(start, token.index)]
      start = token.index + token[0].length
      action = null
    }
  }
  yield [clause.slice(start), visible.slice(start)]
}

// A dotted name can be a property of an object already in this instruction.
// Require both the field reference and its actual own-property chain. A bare
// read, a write or a path in another instruction still needs a file receipt.
function suppliedField(texts, part, gap, name, tail) {
  if (!((/^JSON\s*(?:物件|[對对]象)?的$/iu.test(gap) && /^\s*(?:欄位|栏位|字段)/u.test(tail)) ||
      (/^(?:the )?value of$/iu.test(gap) && /^\s+from (?:this |the )?JSON\s*(?:[:：{]|$)/iu.test(tail)))) return false
  return texts.some(text => {
    const start = text.indexOf('{')
    if (start < 0 || !text.includes(part)) return false
    let value = json(text.slice(start, text.lastIndexOf('}') + 1))
    for (const key of name.split('.')) {
      if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return false
      value = value[key]
    }
    return true
  })
}

// Only an explicit byte count before or after this one path narrows a read.
function prefixBytes(gap, tail) {
  const count = (!gap && /^\s*的?前\s*(\d+)\s*(?:[個个]\s*)?(?:位元組|字[節节]|bytes?)\s*$/iu.exec(tail)) ||
    (!tail.trim() && /^(?:only )?(?:the )?first (\d+) bytes? (?:of|from)$/iu.exec(gap))
  const n = Number(count?.[1])
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

function fileRequirements(clause, targets, suffix, texts) {
  // “Read A and B across turns, confirm the versions are unchanged.”
  // A comma can separate that check from its subjects. Don't carry the
  // requirement across sentences, denials, or a new list of named files.
  const across = crossTurn.test(clause)
  const paired = suffix && stableVersion.test(suffix) && (across || crossTurn.test(suffix)) &&
    !discussion.test(suffix) && !suffix.match(fileName)
  const stable = stableVersion.test(clause) || paired
  let previous = [], write = false, pendingRead = false
  for (const [part, visible] of fileSteps(clause)) {
    // “Read and compare A and B” shares the read verb across the first
    // conjunction. A standalone discussion of a comparison is not a read.
    const comparison = pendingRead && /^\s*(?:比[對对較较]|確認|确认|驗證|验证|檢查|检查|(?:compare|verify|check|confirm)\b)/iu.exec(part)
    const action = comparison || (previous.length && startsWithFile(part.trimStart()) ? null : fileAction.exec(visible))
    if ((action || !previous.length) && excludedAction(visible.slice(0, action?.index))) return
    if (!action && !previous.length) continue
    if (action) write = !!action.groups?.write
    // In "讀取檔案a.js" the noun belongs to the verb. Quoted names stay literal.
    const rest = action ? part.slice(action.index + action[0].length)
      .replace(/^(?:檔案|档案|文件)(?=[a-z0-9_])/iu, '') : part.trimStart()
    pendingRead = !!action && !write && !rest.trim()
    const group = []
    let end = 0
    for (const match of rest.matchAll(fileName)) {
      const gap = rest.slice(end, match.index).trim()
      if ((!end && !action && gap) || (end && gap && !/^(?:、|&|和|及|與|与|以及)$/u.test(gap))) break
      let name = match[1] ?? match[2]
      if (end && !gap && match[2]) name = name.replace(/^(?:以及|和|及|與|与)/u, '')
      end = match.index + match[0].length
      const tail = rest.slice(end)
      if (!write && !stable && suppliedField(texts, part, gap, name, tail)) continue
      const key = fileKey(name)
      const need = targets.get(key) ?? {}
      if (write) {
        need.write = true
        // The modifier belongs to this target, never the filename or another clause.
        if (/^(?:(?:an\s+)?empty(?:\s+file)?|(?:一[個个])?空白?(?:檔案?|档案?|文件))$/iu.test(gap)) need.empty = true
      } else {
        const limit = action && prefixBytes(gap, tail)
        if (limit && (/^(?:only )/iu.test(gap) || /(?:只|僅|仅|\bonly\s*)$/iu.test(part.slice(0, action.index))))
          need.readCeiling = Math.min(need.readCeiling ?? limit, limit)
        // Required coverage can grow, but never raise an explicit ceiling.
        if (!need.read) need.limit = limit
        else if (need.limit && limit) need.limit = Math.max(need.limit, limit)
        else delete need.limit
        need.read = true
      }
      if (stable) {
        need.stable = true
        if (across || paired) need.crossTurn = true
      }
      targets.set(key, need)
      group.push(need)
    }
    if (group.length) previous = group
    else if (action && !write) for (const need of previous) {
      need.read = true
      delete need.limit
    }
  }
}

function requirements(objectives) {
  const ids = new Set()
  const tools = new Set()
  const runners = new Set()
  const targets = new Map()
  let user = false, tests = false
  const clauses = objectives.join('\n').split(clauseBoundary)
  const fileList = []
  for (let i = 0; i < clauses.length; i += 2) {
    const clause = clauses[i]
    const excluded = index => discussion.test(clause.slice(0, index))
    const requested = m => m && !excluded(m.index) &&
      (execute.test(clause.slice(0, m.index)) || mustPass.test(clause.slice(m.index + m[0].length)))
    const acceptance = userAcceptance.exec(clause)
    if (acceptance && !excludedAction(clause.slice(0, acceptance.index))) user = true
    if (requested(testSuite.exec(clause))) tests = true
    for (const command of clause.matchAll(new RegExp(packageTest, 'giu')))
      if (clause.trim() === command[0] || requested(command)) runners.add(command[1].toLowerCase())
    for (const command of clause.matchAll(new RegExp(nodeTest, 'gu'))) {
      if (excluded(command.index)) continue
      const tool = clause.slice(0, command.index).match(/\brun_(?:local_)?command\b/u)?.[0]
      runners.add(nodeKey(nodeFiles(command[0]), tool))
    }
    for (const m of clause.matchAll(/\b(checkId|commandId)["']?\s*[:=]\s*["']?([A-Za-z0-9._-]{1,128})/g))
      if (!excluded(m.index)) ids.add(m[1] + '=' + m[2])
    for (const m of clause.matchAll(/\b[a-z]+_[a-z_]+\b/g)) {
      const name = m[0]
      if (!verificationTools.has(name) && !checkEvidence(name)) continue
      if (excluded(m.index)) continue
      const after = clause.slice(m.index + name.length)
      if (clause.trim() === name || /^\s*\(/.test(after) || requested(m))
        tools.add(background.get(name) ?? name)
    }
    // A comma before another filename continues the current file list.
    // Keep other directives scoped to their own clauses, including negations.
    fileList.push(fileList.length ? clause.replace(/^\s*and\s+/iu, '') : clause)
    const suffix = clauses[i + 1] && clauses[i + 2]
    if (suffix && clause.includes('.') && startsWithFile(suffix.trimStart().replace(/^and\s+/iu, ''))) continue
    fileRequirements(fileList.join('、'), targets, suffix, objectives)
    fileList.length = 0
  }
  return { ids, tools, runners, tests, targets, user }
}

// An exact command can identify the requested runner. A compound shell
// expression does not tell us which command produced the exit code.
function testRunner(command) {
  if (typeof command !== 'string' || /[\r\n]/u.test(command)) return
  const name = command.trim()
  const match = packageTest.exec(name)
  if (match?.[0] === name) return { runner: match[1].toLowerCase() }
  if (nodeTest.exec(name)?.[0] === name) return { runner: 'node', project: nodeFiles(name) }
}

// A request for just the exit result is verifiable from the process
// receipt. Never use that narrower scope for a fix or other deliverable.
function executionOnly(text) {
  const command = text.trim().replace(/[。.!！]$/u, '')
    .replace(/^(?:(?:please\s+)?(?:run|execute|invoke|rerun)\s+|(?:請|请)?(?:執行|执行|運行|运行|跑)\s*)/iu, '')
    .replace(/(?:\s+and report (?:the |its )?(?:exit code|result|status)|[並并]回[報报]退出[碼码])$/iu, '')
    .replace(/^`([^`]+)`$/, '$1')
  return !!testRunner(command)
}

// Correlate only a host-assigned id on this command or its exact journal
// coordinate. A PID, output text and results in other turns outside this
// goal cannot attest success. Keep the launch order for version coverage.
async function backgroundTest(row, items, source) {
  const { inputId, start, request, callId } = row.result
  const key = { inputId, start, request, callId, ...(row.outerCallId && { outerCallId: row.outerCallId }) }
  const saved = !row.ref.memberId ? await source.localReceipt?.(key) : undefined
  const id = row.value?.jobId ?? saved?.id
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || (saved && saved.id !== id)) return
  if (row.value?.jobId && (row.result.errorCode || row.value.status !== 'running')) return
  const matches = items.filter(item => item.name === 'check_local_command' && !item.result.errorCode &&
    item.ref.memberId === row.ref.memberId && item.args?.id === id && item.value?.id === id && precedes(row, item))
  if (saved?.status === 'not-started' && !row.value?.jobId && !matches.length && saved.exitCode == null)
    return { unrun: true }
  const records = matches.filter(item => item.value.status !== 'running')
  if (records.some(item => item.value.running !== false)) return
  const results = records.map(item => item.value)
  if (saved) results.push(saved)
  if (!results.length || results.some(value => value.cleanup === 'unconfirmed' || value.outcomeUnknown)) return
  const proof = { jobId: id, terminal: records.at(-1)?.ref }
  if (results.every(value => value.status === 'failed' && Number.isSafeInteger(value.exitCode) && value.exitCode !== 0))
    return { ...proof, status: 'failed' }
  if (results.every(value => value.status === 'completed' && commandSucceeded(value)))
    return proof
}

async function shellTest(row, observed, items, source, commandOnly) {
  const { name, args, result, value } = row
  const target = testRunner(args?.command)
  if (!target) return
  const files = [...observed.values()]
  const status = files.length || commandOnly ? 'passed' : 'unversioned'
  if (name === 'run_local_command' && (row.pending || value?.jobId || value?.status === 'unconfirmed')) {
    const confirmation = await backgroundTest(row, items, source)
    if (confirmation?.unrun) return
    if (!confirmation) return { unresolved: true }
    return { tool: name, ...target, files, status, ...confirmation }
  }
  const finished = name === 'run_local_command'
    ? !value?.jobId && !value?.status && value?.truncated === false
    : value?.status === 'completed' && value.stdoutTruncated === false && value.stderrTruncated === false &&
      !value.timedOut && !value.cancelled && !value.outputError
  const passed = !result.errorCode && !result.outcomeUnknown && finished && commandSucceeded(value)
  return { tool: name, ...target, files, status: passed ? status : 'unconfirmed' }
}

function proposalCheck(row, jobs, revision, root) {
  const { name, args, value, result } = row
  const tool = background.get(name) ?? name
  const project = tool === 'verify_types' ? args?.project ?? 'tsconfig.json' :
    tool === 'verify_project_tests' ? [args?.packageDir, args?.script] : undefined
  let receipt = value
  if (background.has(name)) {
    const job = jobs.find(j => j.id === value?.id)
    const parent = job?.parentCall ?? job
    if (!job || !job.id || job.sessionId !== root.sessionId || (job.birth && job.birth !== root.birth) ||
        job.kind !== tool || job.status !== 'passed' || job.stopRequested || job.lastObservedStatus ||
        (tool === 'verify_types' && job.project !== project) ||
        (tool === 'verify_project_tests' && (job.packageDir !== args?.packageDir || job.script !== args?.script)) ||
        job.revision !== revision || !['inputId', 'start', 'request', 'callId'].every(k => parent[k] === result[k]))
      return { tool, project, status: job?.status === 'failed' ? 'failed' : 'unknown' }
    receipt = job.result
  }
  const verified = tool === 'verify_types'
    ? receipt?.status === 'completed' && receipt.ok === true && receipt.checkedFiles > 0
    : receipt?.launched === true && (tool === 'verify_tests' ? judgeRun : judgeVitestRun)(
        { ...receipt, reason: receipt.terminalReason }, receipt.stopRequested,
      ) === 'passed'
  const current = version(revision) && receipt?.revision === revision && args?.revision === revision
  const status = !current ? 'stale' : receipt.verdict === 'failed' ? 'failed' :
    receipt.verdict === 'passed' && verified && !result.errorCode ? 'passed' : 'unknown'
  return { tool, project, status, revision, ...(background.has(name) && { jobId: value.id }) }
}

function executableCheck(row, jobs, revision, root) {
  const { name, args, value, result } = row
  if (background.has(name) || name === 'verify_types' || name === 'verify_tests')
    return proposalCheck(row, jobs, revision, root)
  const check = checkEvidence(name, result)
  if (!check) return
  const key = name === 'run_confined_snapshot_command' ? 'commandId' : 'checkId'
  const id = args?.[key]
  if (check.status !== 'passed') return { tool: name, id, status: check.status }
  if (id !== check.id) return { tool: name, id, status: 'unknown' }
  if (name === 'run_workspace_check') {
    // Observations attest to file versions, not dependencies or measured coverage.
    // Keep accepting old receipts, but fail closed on contradictory dual fields.
    const pins = value.checkedFiles
    if (!Array.isArray(pins) || !pins.length) return { tool: name, id, status: 'unversioned' }
    const observed = value.observedFileVersions
    if (observed !== undefined && (!Array.isArray(observed) || observed.length !== pins.length ||
        observed.some((pin, i) => !pin || pin.path !== pins[i]?.path || pin.version !== pins[i]?.version)))
      return { tool: name, id, status: 'unknown' }
    const argv = value.argv
    const executable = Array.isArray(argv) && typeof argv[0] === 'string' &&
      argv[0].split(/[\\/]/).at(-1).replace(/\.(?:cmd|exe)$/i, '')
    const target = executable && !/\s/u.test(executable) &&
      argv.slice(1).every(arg => typeof arg === 'string' && arg && !/\s/u.test(arg))
      ? testRunner([executable, ...argv.slice(1)].join(' ')) : undefined
    return { tool: name, id, status: 'passed', files: pins, ...target }
  }
  return { tool: name, id, revision: value.revision,
    status: version(revision) && value.revision === revision ? 'passed' : 'stale' }
}

// Parallel reads can settle out of order. Select only receipts at this
// version after the write, then hash their contiguous coverage from zero.
function reportRead(items, write, limit) {
  const { path, version, totalBytes, bytes } = write.value
  const size = totalBytes ?? bytes
  if (!Number.isSafeInteger(size) || size < 0) return
  const wanted = Math.min(size, limit ?? size)
  const pages = []
  for (const row of items) {
    const file = row.value
    if (row.name !== 'read_file' || row.result.errorCode || row.args?.path !== path ||
        (write.name !== 'read_file' && !precedes(write, row)) ||
        file?.path !== path || file.version !== version || file.offset !== (row.args.offset ?? 0) ||
        (row.args.version != null && row.args.version !== version) ||
        file.totalBytes !== size || typeof file.content !== 'string' ||
        !Number.isSafeInteger(file.offset) || file.offset < 0) continue
    pages.push(row)
  }
  const hash = createHash('sha256')
  let offset = 0
  for (const row of pages.sort((a, b) => a.value.offset - b.value.offset)) {
    const file = row.value
    if (file.offset > offset) break
    const data = Buffer.from(file.content)
    const end = file.offset + data.length
    if (end < offset || end > size || (end === size ? file.nextOffset !== undefined : file.nextOffset !== end))
      continue
    hash.update(data.subarray(offset - file.offset, wanted - file.offset))
    offset = Math.min(end, wanted)
    if (offset === wanted) return { read: row.ref, receipt: row, sha256: hash.digest('hex') }
  }
}

// Only a committed read from a different lead turn of this objective can
// establish a baseline. Never join pages across turns or count a reread by
// the verifier itself as the current turn's observation.
function compareTurns(reads, write, ctx) {
  const turns = Map.groupBy(reads.filter(row => !row.ref.memberId), row => row.result.inputId)
  const current = turns.get(ctx.inputId)
  let baseline
  for (const rows of turns.values()) {
    if (rows[0].result.start >= ctx.start) continue
    baseline = reportRead(rows, rows.at(-1))
    if (baseline) break
  }
  if (!baseline) return { reason: 'needs a complete baseline read from an earlier turn of this objective.' }
  const read = current?.at(-1)
  const report = read && reportRead(current, write ?? read)
  if (!report) return { reason: 'needs a complete read in the current turn to compare with the earlier version.' }
  if (baseline.sha256 !== report.sha256) return { reason: 'does not match the recorded contents at that version.' }
  return { read, report: { ...report, baseline: baseline.read } }
}

// Check the actual file again, pinned on every page. A matching filename,
// a successful write response or an old read alone cannot verify delivery.
async function deliveredDigest(pin, write, limit) {
  const { path, version, totalBytes, bytes } = write.value
  const wanted = Math.min(limit ?? Infinity, totalBytes ?? bytes)
  const hash = createHash('sha256')
  let offset = 0
  for (;;) {
    // Leave at least four bytes for a final request, the native reader's
    // minimum page size. A pinned file already known to end within the
    // prefix can be read to EOF even if it has fewer than four bytes.
    const remaining = limit && limit < (totalBytes ?? bytes) ? limit - offset : Infinity
    const maxBytes = remaining > 65536 ? Math.min(65536, remaining - 4) : remaining
    if (maxBytes < 4) return
    const page = await pin(path, version, offset, maxBytes)
    if (page.version !== version || page.offset !== offset || page.totalBytes !== (totalBytes ?? bytes)) return
    hash.update(page.content)
    offset += Buffer.byteLength(page.content)
    if (offset === wanted) break
    if (offset > wanted || !page.content || offset !== page.nextOffset) return
  }
  const sha256 = hash.digest('hex')
  if (write.name.startsWith('create_')) {
    if (typeof write.args.content !== 'string') return
    const created = Buffer.from(write.args.content)
    if (created.length !== (totalBytes ?? bytes) || digest(created.subarray(0, wanted)) !== sha256) return
  }
  return sha256
}

// Recognize a complete declaration, never a positive substring in a question,
// quotation or conditional. Only a closing request and thanks may follow it.
function acceptanceReply(text) {
  const parts = text.trim().replace(/[。.!！]$/u, '').split(/[,，。!！]/u).map(part => part.trim())
  if (['謝謝', '谢谢'].includes(parts.at(-1))) parts.pop()
  if (/^[請请][結结]案$/u.test(parts.at(-1))) parts.pop()
  return parts.length === 1 &&
    /^(?:(?:這個目標|这个目标)?我已(?:經|经)?[驗验]收通[過过]|我[確确][認认](?:這個目標|这个目标)已(?:經|经)?完成|I accept this goal as complete)$/iu.test(parts[0])
}

// Only the current human admission can grant acceptance. Recheck the
// journal after asynchronous verification so a new direction wins.
function acceptedByUser(source, history, ctx, ref, items) {
  if (source.log.records().length !== history.headRevision + 1) history = openTextEventHistory(source.log)
  const turn = history.inputs.find(input => input.inputId === ctx.inputId && input.start === ctx.start)
  if (turn?.origin?.kind !== 'human' || turn.status !== 'started' || !acceptanceReply(turn.text)) return
  const later = item => item.admitted > turn.admitted && item.origin?.kind === 'human' && item.status !== 'cancelled'
  if (history.inputs.some(later) || history.steering?.some(later)) return
  const admission = history.entryAt(turn.admitted)
  for (const row of items) {
    if (!canChangeFiles.has(row.name)) continue
    if (notStarted(row)) continue
    const before = row.ref.memberId ? Date.parse(row.at) < Date.parse(admission.at) : row.sequence < turn.admitted
    if (!before) return
  }
  try {
    if (source.hasCurrentGoalRef?.(ctx.inputId, ref) === true)
      return { kind: 'user-acceptance', anchor: admission.anchor }
  } catch { /* An unavailable view cannot authorize completion. */ }
}

// Only an explicit human directive can bind a short filename to a project or
// request a deterministic script result. This is NOT general shell write authority.
function fileDirective(human, instructions, targets) {
  if (human.length !== 1 || targets.size !== 1) return
  const text = human[0].trim()
  if (text.length > 850 || instructions.some(t => t.trim() !== text)) return
  const directive = /^(?:(?:For |針對|针对)([\p{L}\p{N}_-][\p{L}\p{N}_.-]*)[,，] *)?(?:Update|更新) ([\p{L}\p{N}_.\/-]+?\.[\w-]+)(?:(?: via script: | 以腳本替換：| 以脚本替换：)([\w.-]{1,96}) -> ([\w.-]{1,96}))?[。.]?$/iu.exec(text)
  if (!directive) return
  const [, project, name, from, to] = directive
  const need = targets.get(name)
  if (!need?.write || need.read || need.empty || name === 'AGENTS.md' ||
      name.split('/').some(p => !p || p === '.' || p === '..') || (project && name.includes('/'))) return
  return { project, name, from, to, need }
}

// Preserve ordinary workspace-relative semantics unless both discovery and the
// current checkout identify one safe directory with no same-named root file.
async function nestedTarget(source, items, bare) {
  const found = items.findLast(r => !r.ref.memberId && r.name === 'find_files' && r.args?.query === bare &&
    r.args.sourceId == null && !r.args.cursor && !r.result.errorCode && !r.result.outcomeUnknown &&
    r.value?.source === 'workspace')?.value
  if (!found || found.nextCursor !== null || found.unreadableDirectories || found.skippedNames ||
      found.nestedRepositories?.length !== 1 || found.nestedRepositories[0].indexed !== true) return
  const dir = found.nestedRepositories[0].path
  if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\/$/u.test(dir)) return
  const path = dir + bare
  if (!found.items?.some(f => f.kind === 'file' && f.path === path)) return
  await source.assertWorkspace()
  try {
    await lstat(join(source.workspace, bare))
    return
  } catch (error) { if (error.code !== 'ENOENT') return }
  const projectDir = await lstat(join(source.workspace, dir.slice(0, -1)))
  if (!projectDir.isDirectory() || projectDir.isSymbolicLink()) return
  const metadata = await lstat(join(source.workspace, dir, '.git'))
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) return
  return { dir, path, found }
}

// Require complete, unambiguous lead pages from one version on each side of
// the command. Never combine a baseline with a later input or a foreign source.
function scriptSnapshot(pages) {
  const first = pages[0]?.value
  if (!version(first?.version) || !first.totalBytes || first.totalBytes > 2 * 1024 * 1024) return
  let offset = 0
  const parts = []
  for (const { args, result, value } of pages) {
    if (!value || result.errorCode || result.outcomeUnknown || args?.sourceId != null || value.sourceId != null ||
        value.path !== args?.path || value.version !== first.version || value.totalBytes !== first.totalBytes ||
        (args.version != null && args.version !== first.version) || value.offset !== offset ||
        (args.offset ?? 0) !== offset || typeof value.content !== 'string' || !value.content) return
    parts.push(value.content)
    offset += Buffer.byteLength(value.content)
    if (offset > first.totalBytes || (offset < first.totalBytes ? value.nextOffset !== offset : value.nextOffset != null)) return
  }
  if (offset === first.totalBytes) return { text: parts.join(''), first, ref: pages.at(-1).ref }
}

// An unambiguous release-candidate bump, not an arbitrary search/replace.
// Use exact, bounded decimal components and require both CLI operands.
function versionBump(command, from, to) {
  const rc = /^((?:(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})-neo-)?rc\.)(0|[1-9]\d{0,8})$/
  const old = rc.exec(from), next = rc.exec(to)
  if (!old || !next || old[1] !== next[1] || Number(old[2]) >= Number(next[2])) return false
  if (typeof command !== 'string' || !/^node (?:[\w-]+\/)*\w[\w.-]*\.[cm]?js [\w.-]+ [\w.-]+ --write$/.test(command)) return false
  const argv = command.split(' ')
  return argv[2] === from && argv[3] === to && argv[4] === '--write'
}

function scriptOutcome(items, path, { from, to }, ctx) {
  const effects = items.filter(row => canChangeFiles.has(row.name) || row.pending)
  const op = effects[0]
  if (effects.length !== 1 || op.pending || !shellTools.has(op.name) || op.ref.memberId ||
      op.result.inputId !== ctx.inputId || op.result.errorCode || op.result.outcomeUnknown ||
      !versionBump(op.args?.command, from, to) ||
      op.args.run_in_background || !commandSucceeded(op.value)) return
  const local = op.name === 'run_local_command'
  if (local ? op.value.status !== undefined || op.value.truncated !== false
    : op.value.status !== 'completed' || op.value.stdoutTruncated !== false || op.value.stderrTruncated !== false || op.value.outputError) return
  const pages = items.filter(r => r.name === 'read_file' && r.args?.path === path)
  // Different native requests only: nested Promise.all dispatch order is not a happens-before proof.
  if (pages.some(r => r.ref.memberId || r.result.inputId !== ctx.inputId || r.result.request === op.result.request)) return
  const prior = scriptSnapshot(pages.filter(r => r.sequence < op.result.request))
  const after = pages.filter(r => r.result.request > op.sequence)
  const final = scriptSnapshot(after)
  if (!prior || !final || prior.first.version === final.first.version || prior.text === final.text) return
  // Never count a prefix of a longer version (for example rc.9 in rc.90).
  // Check length before building the expected string; the after-image is bounded.
  let count = 0, start = 0
  for (;;) {
    const index = prior.text.indexOf(from, start)
    if (index < 0) break
    start = index + from.length
    // '-' and '+' also continue a version (hotfix / build metadata).
    // This narrow outcome contract accepts only standalone release tokens.
    if (/[\w.+-]/.test(prior.text[index - 1] ?? '') || /[\w.+-]/.test(prior.text[start] ?? '')) return
    count++
  }
  if (!count || prior.text.length + count * (to.length - from.length) !== final.text.length ||
      prior.text.replaceAll(from, to) !== final.text) return
  return {
    ...after[0], name: 'script-result', ref: op.ref, sequence: op.sequence, callIndex: op.callIndex,
    baseline: { ...prior.ref, version: prior.first.version, sha256: digest(prior.text) },
  }
}

async function resolveGuide(source, targets, items, instructions, human) {
  const bare = 'AGENTS.md'
  const need = targets.get(bare)
  if (!need?.read || need.write || need.limit || need.stable || source.proposal || !source.workspace ||
      instructions.some(t => /(?:\.[\\/]AGENTS\.md|\broot\b|根目錄|根目录|根層|根层)/iu.test(t)) ||
      items.some(r => r.name === 'read_file' && r.value?.path === bare)) return
  const hit = await nestedTarget(source, items, bare)
  if (!hit) return
  const { dir, path } = hit
  // Do not allow a model edit to select a different project or waive a root read.
  const project = dir.slice(0, -1).replaceAll('.', '\\.')
  // Require ONE bare request in the original human sources. Never dedupe
  // instructions: two identical requests may have distinct work scopes.
  const bareGuide = /(?<![\w./\\-])AGENTS\.md(?![\w/-])/giu
  const requests = human.filter(text => text.match(bareGuide))
  if (requests.length !== 1 || requests[0].match(bareGuide).length !== 1) return
  const labels = human.flatMap(text => [...text.matchAll(/(?:^|[\n。;；])\s*(?:專案|项目|Project|Repository)\s*[:：]/giu)])
  // Only recognize a standalone directive, or a single label followed
  // immediately by its own applicable-guide instruction. An unrelated label
  // must never override an explicit scope on that instruction.
  const clause = '(?:^|[\\n。;；])\\s*'
  const stop = '(?=\\s*(?:$|[.。;；\\n]))'
  const read = '(?:please\\s+|請|请|先)?(?:read|閱讀|阅读|讀取|读取)\\s+'
  const direct = new RegExp(clause + '(?:For\\s+|在|針對|针对)' + project +
    '(?:\\s+project|\\s*專案|\\s*项目)?[,，:：\\s]+' + read + 'AGENTS\\.md' + stop, 'iu')
  const labelled = new RegExp(clause + '(?:專案|项目|Project|Repository)\\s*[:：]\\s*' + project +
    '[ \\t]*\\r?\\n[ \\t]*' + read + '(?:the\\s+applicable|適用的|适用的)\\s*AGENTS\\.md' + stop, 'iu')
  if (!(labels.length === 0 && direct.test(requests[0])) &&
      !(labels.length === 1 && labelled.test(requests[0]))) return
  if ([...targets.keys()].some(k => k.endsWith('/' + bare) && k !== path)) return
  if (!items.some(r => !r.ref.memberId && r.name === 'read_file' && !r.result.errorCode &&
      !r.result.outcomeUnknown && r.args?.path === path && r.value?.path === path && version(r.value.version))) return
  const other = targets.get(path)
  if (other && (!other.read || other.write || other.limit || other.stable)) return
  targets.delete(bare)
  targets.set(path, need)
}

async function inspect(source, goal, ctx, events) {
  const root = { sessionId: goal.ref.sessionId, birth: source.log.records()[0].digest }
  if (source.log.sessionId !== root.sessionId) return missing('Session identity is unconfirmed.')
  const history = openTextEventHistory(source.log)
  const liveReads = await completionReads(history, source, ctx)
  if (!liveReads)
    return missing('Wait for the current tool batch to commit. Complete the goal in a separate call.')
  const { inputs, items, objectives, instructions, human } = sources(history, goal, ctx, events)
  if (!inputs.has(ctx.inputId)) return missing('This turn is not linked to the current objective.')
  items.push(...liveReads)
  const children = await childOperations(source, root, items, ctx.signal)
  if (!children) return missing('Check the original teammate assignment and turn receipt.')
  items.push(...children)
  const required = requirements(instructions)
  await resolveGuide(source, required.targets, items, instructions, human)
  const explicit = fileDirective(human, instructions, required.targets)
  let resolvedName = explicit?.name
  if (explicit?.project) {
    const hit = !source.proposal && source.workspace && await nestedTarget(source, items, explicit.name)
    if (!hit || hit.dir !== explicit.project + '/' || hit.found.items.some(f => f.path === explicit.name))
      return fileFailure(explicit.name, 'requires an unambiguous indexed project. Specify the workspace-relative path.')
    resolvedName = hit.path
    required.targets.delete(explicit.name)
    required.targets.set(resolvedName, explicit.need)
  }
  const original = goalConstraintSource(events)?.objective
  if (original && original !== goal.objective && !required.user)
    required.user = requirements([original]).user
  const commandOnly = instructions.every(executionOnly) && !items.some(row => writes.has(row.name))
  const jobs = items.some(row => background.has(row.name))
    ? await source.jobs.forGoal(root.sessionId, root.birth, inputs) : []
  // A configured snapshot in an ordinary workspace is not its mutable
  // working tree. It can verify an explicitly requested committed revision,
  // never a local edit, even when both happen to share the same file names.
  const requested = goal.objective.match(/\b(?:[0-9a-f]{64}|[0-9a-f]{40})\b/g)
  const snapshot = requested?.length === 1 && !items.some(row => writes.has(row.name)) &&
    objectives.every(objective => objective.includes(requested[0])) ? requested[0] : undefined
  const revision = source.proposal ? (await source.proposal.status()).revision : snapshot
  const checks = new Map()
  const files = new Map()
  const observed = new Map()
  const unresolvedWrites = new Set()
  const interrupted = []
  const proof = []
  let testingAssigned = false
  for (const row of items) {
    if (row.name === 'subagent' && row.value?.accepted && row.value.member?.role === 'test_engineer')
      testingAssigned = true
    if (row.pending && row.name === 'run_code') {
      const effects = await pendingProgram(source, ctx, row)
      if (!effects) return missing('An interrupted program has no confirmed result. Check its original receipts.')
      for (const call of effects) interrupted.push({ outer: row, call })
      continue
    }
    // A non-test shell is not evidence for ordinary objectives, but an
    // authorized, interrupted shell invalidates the unique script boundary.
    if (row.pending && shellTools.has(row.name) && !testRunner(row.args?.command) && !explicit?.from) continue
    if (row.pending && row.name !== 'run_local_command')
      return missing('A tool request has no confirmed result. Check its original receipt.')
    if (writes.has(row.name)) {
      if (row.result.errorCode) {
        // Cancelling an extra edit before dispatch cannot undo the earlier
        // delivery. Its receipt, readback and current version are still checked.
        if (required.user && !row.ref.memberId && row.result.inputId === ctx.inputId &&
            notStarted(row) && (!instructions.some(text => text.includes(row.args?.path)) ||
              (row.result.errorCode === 'TOOL_CANCELLED_BEFORE_DISPATCH' && files.has(row.args?.path)))) continue
        if (row.args?.path) unresolvedWrites.add(row.args.path)
        continue
      }
      if (!row.value?.path || row.value.path !== row.args?.path || !version(row.value.version))
        return missing('The written version is unknown.')
      unresolvedWrites.delete(row.value.path)
      const previous = files.get(row.value.path)
      if (!previous || precedes(previous, row)) files.set(row.value.path, row)
      else if (!precedes(row, previous)) return missing('The order of changes to a delivered file is unknown.')
    }
    if (!row.ref.memberId && (row.name === 'read_file' || writes.has(row.name)) && !row.result.errorCode &&
        row.args?.path === row.value?.path && version(row.value?.version))
      observed.set(row.value.path, { path: row.value.path, version: row.value.version })
    const check = shellTools.has(row.name)
      ? await shellTest(row, observed, items, source, commandOnly)
      : executableCheck(row, jobs, revision, root)
    if (!check) continue
    if (check.unresolved) return missing('The original local test command has no confirmed successful exit.')
    const key = JSON.stringify([row.ref.memberId, check.tool, check.id ?? check.runner, check.project])
    const prior = checks.get(key)
    const failure = prior?.failure ?? (prior?.status === 'failed' ? prior.row.ref : undefined)
    checks.set(key, { ...check, row, failure })
  }
  if (explicit?.from) {
    const result = !source.proposal && source.workspace && scriptOutcome(items, resolvedName, explicit, ctx)
    if (!result) return {
      ...fileFailure(resolvedName, 'requires the exact script result between complete, versioned before and after reads.'),
      missingFile: digest('script:' + resolvedName),
    }
    files.set(resolvedName, result)
  }
  for (const path of unresolvedWrites) {
    if (!files.size || objectives.some(text => text.includes(path)))
      return missing('A requested write has no confirmed delivery. Check the original result and current file.')
  }
  if (testingAssigned && files.size && !checks.size)
    return missing('A tester was assigned to the changed deliverable but no check was recorded.')
  // Resolve names against authorized native operations before touching disk.
  // A requested path must never be passed through to a workspace reader.
  const requestedReads = new Map()
  const comparisons = new Map()
  for (const [target, need] of required.targets) {
    const write = [...files.values()].find(row => fileKey(row.value.path) === target)
    if (need.readCeiling && (!need.limit || need.limit > need.readCeiling || need.stable))
      return fileFailure(target, 'has conflicting read requirements. Do not read beyond the requested prefix.')
    if (need.readCeiling && items.some(row =>
      row.name === 'read_file' && !row.result.errorCode && typeof row.value?.path === 'string' &&
      row.args?.path === row.value.path && fileKey(row.value.path) === target &&
      typeof row.value.content === 'string' && row.value.offset + Buffer.byteLength(row.value.content) > need.readCeiling))
      return fileFailure(target, 'was read beyond the requested prefix. Report the over-read and do not repeat it.')
    if (write && !need.stable) continue
    if (need.write && !write) return {
      ...fileFailure(target, 'has no confirmed write receipt in this objective.'), missingFile: digest('write:' + target),
    }
    const reads = items.filter(row => row.name === 'read_file' && !row.result.errorCode &&
      typeof row.value?.path === 'string' && row.args?.path === row.value.path &&
      version(row.value.version) && fileKey(row.value.path) === target)
    let read = reads.at(-1)
    if (read?.args.version != null && read.args.version !== read.value.version)
      return fileFailure(target, 'was not read at the requested version.')
    if (need.stable && reads.some(row => row.value.version !== (write ?? read).value.version))
      return fileFailure(target, 'changed between the recorded reads. The versions do not match.')
    if (need.crossTurn) {
      const pair = compareTurns(reads, write, ctx)
      if (pair.reason) return fileFailure(target, pair.reason)
      read = pair.read
      comparisons.set(target, pair.report)
    }
    if (write) continue
    if (!read) return {
      ...fileFailure(target, 'has no confirmed read receipt in this objective. Check the read_file result and version.'),
      missingFile: digest('read:' + target),
    }
    requestedReads.set(read.value.path, read)
  }
  let read
  const pin = async (path, expected, offset = 0, maxBytes = 4) => {
    if (!source.proposal) read ??= await workspaceFileReader(source.workspace, source.info)
    const args = { path, version: expected, offset, maxBytes }
    const page = source.proposal
      ? await source.proposal.readFilePage({ ...args, revision }, ctx.signal) : await read(args, ctx.signal)
    // A host may return a different version rather than throwing on a stale pin.
    if (page?.version !== expected) {
      if (!version(page?.version)) throw Error('Unconfirmed file version')
      throw Object.assign(Error('Changed file version'), { code: 'FILE_CHANGED' })
    }
    return page
  }
  const tested = new Set()
  for (const { tool, id, status, files: pins, row, failure, revision, project, jobId, runner, terminal } of checks.values()) {
    const { ref } = row
    if (status !== 'passed') return missing(tool + ' is ' + status + '. Verify the required check on the delivered version.')
    required.tools.delete(tool)
    if (runner === 'node') {
      required.runners.delete(nodeKey(project))
      required.runners.delete(nodeKey(project, tool))
    } else if (runner) required.runners.delete(runner)
    if (runner || ['verify_tests', 'verify_project_tests', 'run_workspace_check', 'run_confined_snapshot_check'].includes(tool))
      required.tests = false
    required.ids.delete((tool === 'run_confined_snapshot_command' ? 'commandId=' : 'checkId=') + id)
    const versions = []
    if (pins) {
      const pinnedVersions = new Map(pins.map(pin => [pin.path, pin.version]))
      for (const [path, write] of files) {
        if (pinnedVersions.get(path) !== write.value.version || !precedes(write, row))
          return missing('The workspace check did not verify every final file version. Read the changed files and verify again.')
      }
    }
    for (const [pinIndex, { path, version }] of (pins ?? []).entries()) {
      if (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version) || source.proposal) return missing('Invalid workspace evidence.')
      const target = fileKey(path)
      const need = required.targets.get(target)
      const ceiling = need?.readCeiling
      if (ceiling && ceiling < 4) {
        // The smallest native page is safe only for a pinned file known to fit.
        const file = [...files.values(), ...requestedReads.values()].find(row =>
          fileKey(row.value.path) === target && row.value.version === version)?.value
        const size = file?.totalBytes ?? file?.bytes
        if (!Number.isSafeInteger(size) || size < 0 || size > ceiling)
          return fileFailure(path, 'cannot be verified within the requested prefix.')
      }
      try {
        await pin(path, version)
      } catch (error) {
        ctx.signal.throwIfAborted()
        // This pin can fail before the final file loop. If there is no
        // matching operation, locate only the check and its own pin slot.
        const write = files.get(path)
        const read = items.findLast(item => item.name === 'read_file' && !item.result.errorCode &&
          item.args?.path === path && item.value?.path === path && item.value.version === version &&
          item.ref.memberId === ref.memberId && precedes(item, row))
        const receipt = write?.value.version === version ? write : read ?? { ...row, pinIndex }
        return pinFailure({ path, version }, need, receipt, pinReason(error), read)
      }
      tested.add(path)
      versions.push(version)
    }
    proof.push({ kind: 'check', ...ref, tool, id, revision, jobId, failure, runner, terminal,
      ...(project && { project: digest(JSON.stringify(project)) }), ...(versions.length && { versions }) })
  }
  if (required.ids.size || required.tools.size)
    return missing('Required check not verified: ' + [...required.ids, ...required.tools].join(', '))
  if (required.tests || required.runners.size) return missing('The requested test run has no matching verified receipt.')
  for (const [path, write] of [...files, ...requestedReads]) {
    const { version, totalBytes = write.value.bytes } = write.value
    const need = required.targets.get(fileKey(path))
    // An explicit read ceiling also governs verification after a write.
    const limit = need?.readCeiling ?? (write.name === 'read_file' && !need?.stable ? need?.limit : undefined)
    const report = comparisons.get(fileKey(path)) ?? reportRead(items, write, limit)
    const covered = tested.has(path) || (revision && checks.size)
    const named = need || objectives.some(text => text.includes(path))
    // An incidental substring can still demand a read, not disclose a name.
    const label = need ? path : ''
    if (named && write.name !== 'read_file') {
      const empty = totalBytes === 0
      if (empty !== !!need?.empty) return fileFailure(label, empty ? 'is empty.' : 'was requested empty.')
    }
    if (!report && limit)
      return fileFailure(label, `needs the first ${limit} bytes at one version, starting at offset 0.`)
    if (!report && (need?.read || (!covered && (tested.size || named))))
      return fileFailure(label, 'needs a complete read at one version. Read all pages starting at offset 0.')
    let sha256
    try {
      sha256 = await deliveredDigest(pin, write, limit)
    } catch (error) {
      ctx.signal.throwIfAborted()
      return pinFailure(write.value, need, write, pinReason(error), report?.receipt)
    }
    if (!sha256 || (report && report.sha256 !== sha256))
      return pinFailure(write.value, need, write, 'does not match the recorded contents at that version.', report?.receipt)
    proof.push({ kind: write.name === 'script-result' ? 'script-result' : 'file', ...write.ref, version, sha256,
      ...(write.name === 'script-result' && { baseline: write.baseline }), ...(report && { read: report.read }),
      ...(limit && limit < totalBytes && { readBytes: limit, totalBytes }),
      ...(report?.baseline && { baseline: report.baseline }) })
  }
  if (interrupted.length) {
    const verified = [...files.values(), ...requestedReads.values(), ...Array.from(checks.values(), check => check.row)]
    for (const { outer, call } of interrupted) {
      if (!verified.some(row => verifiedAfter(outer, call, row)))
        return missing('An interrupted program may have changed the result. Check its original receipts and the current state.')
    }
  }
  await source.assertWorkspace()
  ctx.signal.throwIfAborted()
  if (required.user) {
    const acceptance = acceptedByUser(source, history, ctx, goal.ref, items)
    if (!acceptance) return { reason: waitForAcceptance, waitingForAcceptance: true }
    proof.push(acceptance)
  }
  return { evidence: proof.map(row => JSON.stringify(row)) }
}

export async function completionEvidence(source, goal, ctx, events) {
  if (!source) {
    const required = requirements([goal.objective])
    if (required.user) return missing(waitForAcceptance)
    return required.ids.size || required.tools.size || required.targets.size || required.runners.size || required.tests
      ? missing('The host cannot verify the required evidence.') : { evidence: [] }
  }
  try {
    return await inspect(source, goal, ctx, events)
  } catch {
    ctx.signal.throwIfAborted()
    return missing('The original receipts or delivered versions could not be confirmed.')
  }
}
