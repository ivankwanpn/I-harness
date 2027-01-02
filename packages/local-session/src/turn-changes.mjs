import { scheduler } from 'node:timers/promises'
import { proposalBinding, proposalOperationId } from '@ih-neo/git-workspace'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { sourcePins } from './project-source-tools.mjs'
import { projectTurnChanges } from './project-turn-changes.mjs'
import { workspaceTurnChanges } from './workspace-turn-changes.mjs'
import { localFailure } from './resource.mjs'

const invalid = () => localFailure('INVALID_TURN_REVIEW_REQUEST', '請重新選取這個回合。')
const unconfirmed = () => localFailure('TURN_REVIEW_UNCONFIRMED', '無法核對這個回合的提案修改。')
const terminal = new Set(['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'])
const writes = new Set(['apply_patch', 'edit_file', 'create_file', 'apply_symbol_rename'])
const sourceWrites = new Set(['apply_source_patch', 'edit_source_file', 'create_source_file'])

function recordedSource(header, others, id) {
  if (others.has(id)) return others.get(id)
  const project = header.projectSources
  if (
    project.version !== 1 ||
    !Array.isArray(project.roots) ||
    typeof id !== 'string' ||
    !/^[a-f0-9]{64}$/.test(id) ||
    id === project.owner
  )
    throw unconfirmed()
  const matches = project.roots.filter((root) => root?.id === id)
  if (matches.length !== 1 || matches[0].directoryId === header.directoryId) throw unconfirmed()
  const { directoryId, proposal } = matches[0]
  const binding = proposalBinding(proposal)
  if (binding.ref === header.proposal.ref || binding.repositoryId === header.proposal.repositoryId)
    throw unconfirmed()
  const pins = sourcePins(project, { id, directoryId, binding })
  const group = { id, directoryId, binding, pins, steps: [] }
  others.set(id, group)
  return group
}

function recordStep(recorded, sessionId, call, fact) {
  const { header } = recorded
  const secondary = header.projectSources && sourceWrites.has(call.name)
  if (!secondary && !writes.has(call.name)) return
  const patch = call.name === 'apply_patch' || call.name === 'apply_source_patch'
  let args, receipt
  let group = recorded
  try {
    args = JSON.parse(call.argumentsJson)
    receipt = JSON.parse(fact.content)
    if (!args || !receipt || typeof args.revision !== 'string') throw unconfirmed()
    // Match the full parent token before decoding the request's revision in its source scope.
    if ((patch || (secondary && receipt.parent !== undefined)) && receipt.parent !== args.revision)
      throw unconfirmed()
    if (secondary) {
      group = recordedSource(header, recorded.others, args.sourceId)
      if (
        receipt.source !== 'proposal' ||
        receipt.sourceId !== group.id ||
        typeof receipt.revision !== 'string' ||
        (!patch && typeof args.path !== 'string')
      )
        throw unconfirmed()
      group.pins.decode(args)
      group.pins.decode(receipt)
    }
  } catch {
    throw unconfirmed()
  }
  const { binding, steps } = group
  const { inputId, start, request, callId } = fact
  let ctx = { sessionId, inputId, start, request, callId }
  if (call.name === 'apply_symbol_rename') {
    // A replay or an older receipt can prove that a preview was published, but not who published it.
    if (typeof receipt.created !== 'boolean') recorded.partial = true
    if (receipt.created !== true) return
    if (
      receipt.status !== 'published' ||
      args.id !== receipt.id ||
      args.digest !== receipt.digest ||
      receipt.base !== args.revision
    )
      throw unconfirmed()
    ctx = { sessionId, inputId: 'symbol-rename/' + args.id, start: 1, request: 1, callId: 'publish' }
  } else if (receipt.ref !== binding.ref || (!patch && receipt.path !== args.path)) {
    throw unconfirmed()
  }
  if (receipt.operation !== proposalOperationId(binding, ctx)) throw unconfirmed()
  steps.push({ parent: args.revision, revision: receipt.revision, operation: receipt.operation })
}

// Only the host's original admitted call and its persisted result may select Git objects.
// Never use renderer-supplied commit ranges, or the (possibly reduced) model-facing output.
async function readSteps(log, history, inputId, start, live, signal) {
  const turn = history.entryAt(start)?.record.fact
  if (turn?.type !== 'turn/start' || turn.inputId !== inputId) throw invalid()
  const header = log.header()
  const recorded = { header, binding: header.proposal, steps: [], partial: false, others: new Map() }
  for (let i = start + 1; i <= history.headRevision; i++) {
    if ((i & 255) === 0) {
      await scheduler.yield()
      signal.throwIfAborted()
    }
    const f = history.entryAt(i).record.fact
    if (f.inputId !== inputId || f.start !== start) continue
    if (terminal.has(f.type)) {
      if (live) throw invalid()
      return recorded
    }
    if (f.type !== 'tool/result' || f.errorCode) continue
    const origin = history.entryAt(f.request)?.record.fact
    if (origin?.type !== 'tool/request' || origin.inputId !== inputId || origin.start !== start)
      throw unconfirmed()
    const call = origin.calls.find((c) => c.id === f.callId)
    if (!call) throw unconfirmed()
    recordStep(recorded, log.sessionId, call, f)
  }
  if (!live) throw invalid()
  return recorded
}

async function reviewProposal(withProposal, sources, request, live, signal) {
  const { sessionId, birth, start, inputId, path, version } = request
  return withProposal(sessionId, false, signal, async (proposal, log) => {
    if (log.records()[0].digest !== birth) throw invalid()
    const history = openTextEventHistory(log)
    const recorded = await readSteps(log, history, inputId, start, live, signal)
    if (recorded.others.size)
      return projectTurnChanges(
        { proposal, sources, recorded },
        { sessionId, birth, inputId, start, path, version },
        signal,
      )
    const { steps, partial } = recorded
    if (!steps.length) {
      if (path !== undefined) throw unconfirmed()
      return partial ? { partial: true, canRewind: false } : null
    }
    const result = await proposal.reviewTurn({ steps, path, version }, signal)
    if (path !== undefined) return result
    if (!result.statistics.files) return null
    // A turn's receipt is immutable. Undoing the proposal changes the tip,
    // not the edits recorded in its timeline. Read the tip for display too.
    const tip = !live && !partial ? (await proposal.status()).revision : undefined
    const canRewind = tip === result.revision &&
      !history.inputs.some((i) => i.status === 'started' || i.status === 'queued')
    signal.throwIfAborted()
    return {
      ...result,
      parent: steps[0].parent,
      canRewind,
      ...(tip && tip !== result.revision && { currentRevision: tip }),
      ...(partial && { partial }),
    }
  })
}

export function turnChanges(withProposal, sources, withLog, restores, teamSource) {
  return function review(request, live, signal) {
    const { sessionId, birth, start, inputId, path, version } = request
    if (
      Object.keys(request).some(
        (k) => !['sessionId', 'birth', 'start', 'inputId', 'path', 'version'].includes(k),
      ) ||
      typeof inputId !== 'string' ||
      !inputId ||
      typeof birth !== 'string' ||
      !Number.isSafeInteger(start) ||
      start < 1 ||
      (path !== undefined && (typeof path !== 'string' || !path || typeof version !== 'string')) ||
      (path === undefined && version !== undefined)
    )
      throw invalid()
    if (typeof withLog !== 'function') return reviewProposal(withProposal, sources, request, live, signal)
    return withLog(sessionId, signal, async (log) => {
      const header = log.header()
      if (header.proposal !== undefined) return { kind: 'proposal' }
      if (header.workspaceEdits !== true) return { kind: 'none' }
      return {
        kind: 'workspace',
        data: await workspaceTurnChanges(log, request, live, signal, restores, teamSource),
      }
    }).then((outcome) => {
      if (outcome.kind === 'proposal') return reviewProposal(withProposal, sources, request, live, signal)
      if (outcome.kind === 'workspace') return outcome.data
      throw localFailure('NO_PROPOSAL', '請選擇已建立的 Git 提案會話。')
    })
  }
}
