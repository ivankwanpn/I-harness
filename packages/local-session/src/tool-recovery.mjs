import { createHash } from 'node:crypto'
import path from 'node:path'

const fileWrites = new Set([
  'edit_workspace_file', 'create_workspace_file', 'edit_source_workspace_file',
  'create_source_workspace_file', 'edit_file', 'create_file',
])
const fileTools = new Set([...fileWrites, 'read_file', 'read_source_file'])
const perCall = new Set(['subagent', 'send_message', 'interrupt_agent', 'run_command', 'run_local_command',
  'stop_local_command', 'cua_control', 'run_workspace_check', 'run_confined_snapshot_check',
  'run_confined_snapshot_command'])
const checks = new Set(['verify_tests', 'verify_types', 'start_tests', 'start_typecheck', 'start_project_tests'])

// Only these paths guarantee a durable approval before a top-level call.
// A missing receipt is not by itself proof that arbitrary tools never ran.
export function requiresRecordedApproval(name, policy) {
  return perCall.has(name) || ['ask-all', 'full-access', 'delegate'].includes(policy) ||
    (policy === 'ask-changes' && (fileWrites.has(name) || checks.has(name)))
}

const notStarted = new Set([
  'TOOL_APPROVAL_DENIED', 'TOOL_APPROVAL_UNAVAILABLE', 'TOOL_CANCELLED_BEFORE_DISPATCH',
  'TOOL_UNAVAILABLE', 'INVALID_TOOL_ARGUMENTS', 'TOOL_INVALID_ARGUMENTS', 'TOOL_WAIT_INTERRUPTED',
  'LOCAL_COMMAND_NOT_AUTHORIZED', 'LOCAL_COMMAND_RECEIPT_EXPIRED', 'TOOL_EFFECT_UNRESOLVED',
])

// Only use this after ruling out an explicit outcomeUnknown. Cancellation,
// timeout and a nonzero exit alone cannot exclude partial side effects.
export function toolNotStarted(tool, errorCode, receipt) {
  if (notStarted.has(errorCode)) return true
  if (tool === 'run_code') return errorCode === 'PTC_INVALID_REQUEST'
  if (errorCode === 'COMMAND_START_SUPPRESSED') return tool === 'run_command' || tool === 'run_local_command'
  if (tool === 'run_local_command')
    return ['COMMAND_START_FAILED', 'COMMAND_REQUEST_INVALID', 'WORKSPACE_CHANGED'].includes(errorCode)
  return tool === 'run_command' && (['COMMAND_INVALID', 'COMMAND_WORKSPACE_CHANGED',
    'COMMAND_OUTPUT_LOCATION_INVALID', 'COMMAND_OUTPUT_UNAVAILABLE', 'COMMAND_SPAWN_FAILED'].includes(errorCode) ||
    receipt?.status === 'cancelled-before-spawn' || receipt?.status === 'spawn-failed')
}

// A foreground local shell reports only its exit, while a managed shell
// also names its terminal status. A background admission is never an exit.
export function commandSucceeded(row) {
  return row?.exitCode === 0 && (row.status === undefined || row.status === 'completed') &&
    row.jobId === undefined && row.running !== true && !row.errorCode && !row.signal && !row.cancelled &&
    !row.timedOut && !row.outcomeUnknown && row.cleanup !== 'unconfirmed' && row.cleanupConfirmed !== false
}

// Keep the existing PTC journal encoding so a native retry can be checked
// against a partial nested receipt without exposing the original arguments.
const canonical = value => {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
    .map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
  return JSON.stringify(value)
}
export const recoveryArgsDigest = value => 'sha256:' + createHash('sha256').update(canonical(value), 'utf8').digest('hex')

// Waiting longer or requesting a background receipt does not change the
// command. Board mutations share a compare-and-set target, not a whole board.
export function recoveryOperationKey(tool, args) {
  if ((tool === 'run_command' || tool === 'run_local_command') && typeof args?.command === 'string')
    return recoveryArgsDigest({ command: args.command.trim() })
  if (tool === 'team_task_update' && typeof args?.taskId === 'string')
    return recoveryArgsDigest({ taskId: args.taskId })
  if (tool === 'run_code' && typeof args?.code === 'string')
    return recoveryArgsDigest({ code: args.code })
}

// Compare native and nested calls within the same transcript without
// disclosing a guest's private arguments in a handoff or a tool result.
export function recoveryFileKey(tool, args) {
  if (!fileTools.has(tool) || typeof args?.path !== 'string' || !args.path) return
  const relative = path.normalize(args.path)
  const name = process.platform === 'win32' ? relative.toLowerCase() : relative
  return createHash('sha256').update(JSON.stringify([args.sourceId ?? null, name])).digest('hex')
}
