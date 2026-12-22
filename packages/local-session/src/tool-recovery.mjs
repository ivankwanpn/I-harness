import { createHash } from 'node:crypto'
import path from 'node:path'

const fileWrites = new Set([
  'edit_workspace_file', 'create_workspace_file', 'edit_source_workspace_file',
  'create_source_workspace_file', 'edit_file', 'create_file',
])
const fileTools = new Set([...fileWrites, 'read_file', 'read_source_file'])
const perCall = new Set(['subagent', 'send_message', 'interrupt_agent', 'run_local_command',
  'stop_local_command', 'cua_control', 'run_workspace_check', 'run_confined_snapshot_check',
  'run_confined_snapshot_command'])
const checks = new Set(['verify_tests', 'verify_types', 'start_tests', 'start_typecheck', 'start_project_tests'])

// Only these paths guarantee a durable approval before a top-level call.
// A missing receipt is not by itself proof that arbitrary tools never ran.
export function requiresRecordedApproval(name, policy) {
  return perCall.has(name) || ['ask-all', 'full-access', 'delegate'].includes(policy) ||
    (policy === 'ask-changes' && (fileWrites.has(name) || checks.has(name)))
}

// Compare native and nested calls within the same transcript without
// disclosing a guest's private arguments in a handoff or a tool result.
export function recoveryFileKey(tool, args) {
  if (!fileTools.has(tool) || typeof args?.path !== 'string' || !args.path) return
  const relative = path.normalize(args.path)
  const name = process.platform === 'win32' ? relative.toLowerCase() : relative
  return createHash('sha256').update(JSON.stringify([args.sourceId ?? null, name])).digest('hex')
}
