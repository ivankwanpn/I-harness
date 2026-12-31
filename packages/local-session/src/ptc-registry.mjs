import { generateGuestSdk, isCanonicalToolName, parseToolDescriptor } from '@ih-neo/ptc-protocol'
import { decoded, guidance, sameFailure } from './tool-guidance.mjs'
import { programChecks } from './teammate-verification.mjs'
import { runningJobId } from './ptc-receipts.mjs'
import { commandSucceeded } from './tool-recovery.mjs'
import { webResultRef } from './ptc-web-results.mjs'
import { localFailure } from './resource.mjs'

// One live actor owns this object. Values and functions never leave its
// worker or survive a new input, policy revision, stop, restart or replay.
export async function programMemory(readRevision) {
  const { createQuickJsPtcScope } = await import('@ih-neo/ptc-quickjs')
  let active
  let closed = false
  let closing = Promise.resolve()
  function retire(inputId) {
    if (!active || (inputId !== undefined && inputId !== active.inputId)) return closing
    const previous = active
    active = undefined
    closing = previous.scope.dispose()
    return closing
  }
  return {
    status(ctx) {
      if (!active || active.inputId !== ctx.inputId || active.start !== ctx.start) return 'unknown'
      if (active.revision !== readRevision()) return 'invalidated:policy-change'
      return active.scope.status?.() ?? 'unknown'
    },
    async acquire(ctx) {
      if (active && (active.start !== ctx.start || active.inputId !== ctx.inputId ||
          active.revision !== readRevision())) await retire()
      await closing
      ctx.signal.throwIfAborted()
      if (closed) throw new Error('The program owner has closed.')
      if (!active) active = {
        start: ctx.start,
        inputId: ctx.inputId,
        revision: readRevision(),
        scope: createQuickJsPtcScope(),
      }
      return active.scope
    },
    retire,
    close() { closed = true; return retire() },
  }
}

// Bind only the catalog that core prepared for this exact step. The guest
// cannot select a host, workspace, input, role, approval or tool by string.
export function registryDescriptors(bindings, convert, rejected) {
  const descriptors = []
  for (const { definition, effect, concurrencySafe } of bindings) {
    const { name, description, inputSchema } = definition
    // One unsupported extension cannot take the entire conversation down.
    // Leave it out of both the executable SDK and the advertised bindings.
    try {
      if (!isCanonicalToolName(name) || name === 'run_code')
        throw localFailure('INVALID_PTC_TOOL', 'Invalid PTC registry binding: ' + name)
      descriptors.push(parseToolDescriptor({
        name,
        description: description || name,
        effect,
        concurrencySafe: effect === 'read' && concurrencySafe === true,
        ...(effect === 'read' && { omitNullOptionals: true }),
        inputSchema: convert(inputSchema, '$.' + name, true),
      }))
    } catch (error) {
      if (!['INVALID_PTC_TOOL', 'INVALID_SCHEMA', 'INVALID_DESCRIPTOR'].includes(error?.code)) throw error
      rejected.push(name)
    }
  }
  if (!descriptors.length)
    throw localFailure('INVALID_PTC_TOOL', 'No compatible PTC tools in this step.')
  return descriptors
}

export function registryDescription(descriptors, config, rejected, goalGuidance = false) {
  const sdk = generateGuestSdk(descriptors).typescript
  const declarations = sdk.slice(sdk.indexOf('export interface PtcTools'), sdk.indexOf('export declare function'))
  const has = (name) => descriptors.some((d) => d.name === name)
  const background = descriptors.some(d => d.name === 'run_local_command' &&
    d.effect === 'execute' && d.inputSchema.properties?.run_in_background) && has('check_local_command')
  return [
    'Use run_code for tool calls. Only run_code is directly callable. The following tools are bindings inside the program.',
    goalGuidance && has('create_goal') && has('get_goal') && has('update_goal') &&
      'A run_code call is one step in the current turn. For a new task requiring unattended follow-up, use await tools.create_goal({objective: "..."}) with the user’s actual scope. When the user asks for separate replies, end each interim turn with that stage’s answer. Leave the goal active so the host starts the next turn for the next stage. Respect pauses and newer instructions.',
    'Write the body of an async TypeScript function (JavaScript or erasable types). Await each call. Call inspect(...values) to show selected results. Without inspect, return a JSON value. Top-level declarations and functions persist in memory within this turn. Reuse or redeclare names. The SDK is rebound each step. Errors, cancellation, permission changes and new turns can clear memory. Re-read only missing data.',
    'Group independent reads with Promise.all. Use Promise.allSettled for expected failures. Check results, especially after changes. Calls follow current permissions, including individual approvals. The guest has no direct host, filesystem, network or process access.',
    'For a short delay use await new Promise(resolve => setTimeout(resolve, ms)). Timers count toward the deadline and are cleared when this program ends.',
    'The host returns selected output and call statuses. Uninspected intermediate data stays local. Earlier completed effects are not rolled back if the program later fails.',
    rejected.length && 'Unavailable program bindings due to unsupported schemas: ' + rejected.join(', '),
    'Active time ' + config.execution.timeoutMs + ' ms by default. Up to ' + config.limits.maxCalls + ' calls. Use small pages for large inputs.',
    (has('create_workspace_file') || has('edit_workspace_file')) &&
      'PTC per call: ' + config.limits.maxStructuredStringLength + ' UTF-16 units per string, ' +
      config.limits.maxOutputBytes + ' bytes of JSON arguments, ' + config.limits.maxFrameBytes +
      ' bytes per frame. File size limits are separate. Prefer small, versioned edits.',
    has('read_saved_output') &&
      'To recover prior calls in this turn, search committed batches with tools.read_saved_output({kind:"find",tool:"run_code",query:"..."}) and read the matching ref. Check rows before using one. Do not repeat writes on a miss.',
    has('web_fetch') && has('read_saved_output') &&
      'For independent fetches prefer Promise.allSettled. A long web_fetch can return content, ref and nextOffset. Continue with tools.read_saved_output({kind:"read", ref, offset:nextOffset}) and append .text until nextOffset is null. sourceTruncated describes upstream truncation. After a failed batch read saved refs from offset 0 instead of repeating effects.',
    has('read_file') && (has('subagent')
      ? 'For routine work, batch reads, check nextOffset and versions, verify writes and inspect only a summary. Stop on conflicts; earlier writes remain.'
      : 'Example: const file = await tools.read_file({path:"README.md"}); inspect(file.content)'),
    has('edit_workspace_file') && 'Use the read_file version and a unique oldText including surrounding context for exact edits. Preserve existing uncommitted changes.',
    has('report_goal_round') && 'Inspect each source modelContext.goalEvidence.id. Report citations in a later program, after this result is recorded.',
    (has('run_local_command') || has('run_command')) && 'Foreground commands run one at a time, even in Promise.all.',
    has('run_local_command') && 'A finished tools.run_local_command returns exitCode, stdout, stderr and truncated even on nonzero exit. Check exitCode before continuing.',
    background && 'For independent commands use run_in_background: true. Launches are ordered. Jobs can overlap. Check each returned jobId with tools.check_local_command({id:jobId}).',
    has('run_command') && 'For a project command, call await tools.run_command({command:"..."}) and inspect its result.',
    has('tool_search') && 'Use tools.tool_search for other tools. Inspect the result. Selected bindings arrive with the NEXT program.',
    'type PtcJsonValue = null | boolean | number | string | PtcJsonValue[] | { [key: string]: PtcJsonValue };',
    'declare function inspect(...values: unknown[]): void;',
    'declare const tools: PtcTools;',
    declarations.trim(),
  ].filter(Boolean).join('\n')
}

// A failed guest does not roll back completed host calls. Keep the journal's
// partial flag intact: it describes runtime settlement, not rolled-back work.
function recoveryFor(record, calls) {
  if (record.status === 'completed' || !calls.length) return
  const counts = { succeeded: 0, failed: 0, notStarted: 0, uncertain: 0, running: 0 }
  for (const [i, call] of calls.entries()) {
    const step = record.calls[i]
    if (call.outcomeUnknown || step?.ignoredSettlement || step?.started === null) counts.uncertain++
    else if (call.notStarted || step?.started === false) counts.notStarted++
    else if (call.status === 'running') counts.running++
    else if (call.status === 'success' && step?.started === true && !step?.errorCode) counts.succeeded++
    else if (call.status === 'abandoned' || call.status === 'cancelled') counts.uncertain++
    else counts.failed++
  }
  const find = record.savedReader && typeof record.runId === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(record.runId)
    ? { kind: 'find', tool: 'run_code', query: record.runId } : undefined
  return { ...counts, ...(find && { find }), advice: 'Verify prior effects before retrying. Completed operations are not rolled back.' }
}

// This projection runs on both live turns and replay. Exact receipts remain
// in the journal and review UI. Never include raw read responses or input
// arguments merely because a program used them internally.
export function programResultText(call, fact, previous) {
  if (call.name !== 'run_code') return
  if (fact.errorCode === 'TOOL_UNAVAILABLE')
    return 'run_code is unavailable for this step. Use the currently offered tools directly.'
  let record
  try { record = JSON.parse(fact.content) } catch { return }
  if (record?.type !== 'ptc/run' || record?.version !== 1 || record?.registry !== true ||
      !Array.isArray(record.calls)) return
  const failedBatch = record.status !== 'completed' || record.calls.some(c => c?.outcome?.kind !== 'success')
  const paged = new Map()
  if (Array.isArray(record.pagedWeb)) for (const p of record.pagedWeb) {
    if (typeof p?.callId === 'string' && Number.isSafeInteger(p.nextOffset) && p.nextOffset > 0)
      paged.set(p.callId, p.nextOffset)
  }
  const checks = programChecks(call, fact)
  // A previous guest's printed value is not evidence. Use only host call rows.
  const priorRecord = previous?.call?.name === 'run_code' ? decoded(previous.result.content) : undefined
  let prior = priorRecord?.registry === true && Array.isArray(priorRecord.calls) ? priorRecord.calls.at(-1) : undefined
  const calls = record.calls.map((c, index) => {
    const code = c?.errorCode ?? c?.outcome?.error?.toolCode
    const next = guidance(code, c?.outcomeUnknown, sameFailure(prior && {
      tool: prior.tool, args: prior.args, code: prior.errorCode ?? prior.outcome?.error?.toolCode,
    }, c?.tool, code, c?.args))
    prior = c
    const check = checks?.get(index)
    const outcome = c?.outcome
    // A terminal goal receipt is needed for the closing answer even if
    // the program failed after the update and never reached inspect().
    const goal = c?.tool === 'update_goal' && c.effect === 'write' && c.status === 'settled' &&
      outcome?.kind === 'success' && outcome.value?.activation === 'disarmed' &&
      c.args?.action === outcome.value.goal?.phase && outcome.value.goal
    const command = outcome?.kind === 'success' && (c.tool === 'run_local_command' || c.tool === 'run_command')
    const running = command && runningJobId(c.tool, outcome.value)
    const cancelled = command && outcome.value?.status === 'cancelled' && outcome.value.cleanup === 'terminated'
    const failedExit = command && !running && !commandSucceeded(outcome.value)
    const exitCode = command ? outcome.value?.exitCode : undefined
    // Only offer a recovery route that was mounted for this program.
    const ref = ((record.webReader === true && failedBatch) || paged.has(c?.callId)) &&
      webResultRef(fact.request, record.runId, c)
    return {
      tool: c?.tool,
      ...(goal && ['complete', 'blocked'].includes(goal.phase) && {
        goal: { id: goal.id, revision: goal.revision, phase: goal.phase, roundsStarted: goal.roundsStarted,
          ...(goal.blockedReason && { blockedReason: goal.blockedReason }) },
      }),
      ...(c?.errorCode && { errorCode: c.errorCode }),
      ...(next && { guidance: next }),
      ...(c?.notStarted && { notStarted: true }),
      ...(c?.outcomeUnknown && { outcomeUnknown: true }),
      ...(cancelled && { cleanup: 'terminated' }),
      status: running ? 'running' : cancelled ? 'cancelled' : failedExit || (check && check.status !== 'passed' && outcome?.kind === 'success')
        ? 'error' : outcome?.kind ?? c?.status,
      ...(check && { check }),
      ...(failedExit && Number.isSafeInteger(exitCode) && { exitCode }),
      ...(ref && {
        reader: 'read_saved_output', ref, totalUnits: outcome.value.content.length,
        sourceTruncated: outcome.value.truncated, ...(paged.has(c.callId) && { nextOffset: paged.get(c.callId) }),
      }),
      ...(outcome?.value?.modelContext?.goalEvidence?.id &&
        { goalEvidence: outcome.value.modelContext.goalEvidence }),
      ...(outcome?.error && { error: outcome.error }),
      ...(outcome?.kind === 'abandoned' && { started: c.started, reason: outcome.reason }),
    }
  })
  return JSON.stringify({
    type: 'ptc/run', version: 1, status: record.status, partial: record.partial,
    ...(Object.hasOwn(record, 'value') && { value: record.value }),
    ...(record.error && { error: record.error }),
    ...(record.status === 'failed' && /exceeds max(?:FrameBytes|OutputBytes|StructuredStringLength)/.test(record.error?.message) && {
      guidance: { nextAction: 'reduce_payload', retrySameRequest: false, message: 'Use smaller pages or smaller versioned edits.' },
    }),
    ...(record.reason && { reason: record.reason }),
    ...(record.status !== 'completed' && { memoryCleared: true, recovery: recoveryFor(record, calls) }),
    ...(record.recording && { recording: record.recording }),
    ...(record.omittedImages && { omittedImages: record.omittedImages }),
    calls,
  })
}
