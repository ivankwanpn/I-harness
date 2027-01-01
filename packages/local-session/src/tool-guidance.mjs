// Pure, deterministic model hints. No host I/O, approval or retries. Never echo
// arguments or use free text from command output to choose an action.
import { isDeepStrictEqual } from 'node:util'
import { isUnconfirmedToolCode } from '@ih-neo/core'

const advice = new Map([
  ['COMMAND_START_FAILED', ['diagnose', 'Check the launch code. The shell did not start; do not bypass policy.']],
  ['COMMAND_SPAWN_FAILED', ['diagnose', 'Check the launch code before another command.']],
  ['COMMAND_START_SUPPRESSED', ['stop', 'Not started. Inspect the earlier launch failure in this program.']],
  ['FILE_CHANGED', ['read_file', 'Read the current version and preserve concurrent edits.']],
  ['EDIT_NOT_FOUND', ['read_file', 'Copy the exact current text before constructing another edit.']],
  ['AMBIGUOUS_EDIT', ['read_file', 'Include more surrounding text to match one occurrence.']],
  ['FILE_EXISTS', ['read_file', 'Inspect the existing file. Do not overwrite it.']],
  ['FILE_NOT_FOUND', ['find_files', 'Locate the file in the selected workspace.']],
  ['INVALID_READ_ARGUMENTS', ['read_file', 'Check the path and paging parameters. Use at most six relative paths with read_files.']],
  ['TEAM_BOARD_REJECTED', ['team_task_get', 'Check the specific task and its revision, not the board revision.']],
  ['TEAM_BOARD_TASK_REVISION_REQUIRED', ['team_task_get', 'Read the task in this turn before updating it.']],
  ['INVALID_WORKSPACE_CHECK_ARGUMENT', ['inspect_checks', 'Use only an available fixed check. Do not invent commands.']],
  ['TOOL_APPROVAL_DENIED', ['stop', 'Respect the denial. Do not try another route.']],
  ['FILE_ACCESS_DENIED', ['stop', 'Respect the access restriction.']],
  ['TOOL_APPROVAL_UNAVAILABLE', ['stop', 'Approval is unavailable. Do not retry automatically.']],
])
const verifyEffect = ['verify_effect', 'Check the original result and current state before any further action.']

export function guidance(code, uncertain, repeated = false) {
  // Standard unconfirmed codes carry the uncertainty even without a separate journal flag.
  const item = uncertain || isUnconfirmedToolCode(code) ? verifyEffect : advice.get(code)
  if (!item && !repeated) return
  const [nextAction, message] = item ?? ['diagnose', 'Review the last failure before changing the request.']
  const reminder = item === verifyEffect
    ? 'The outcome is still unknown. Check the original receipt and current state. Do not repeat the operation.'
    : 'Same operation failed again. Stop repeating unchanged arguments.'
  return { nextAction, retrySameRequest: false, message,
    ...(repeated && { repeatedFailure: true, reminder }) }
}

// Compare only adjacent failures within a turn. The arguments never enter the hint.
export function sameFailure(previous, tool, code, args) {
  return !!code && !!previous && previous.tool === tool && previous.code === code &&
    args != null && isDeepStrictEqual(previous.args, args)
}

export function decoded(text) {
  try { return JSON.parse(text) } catch { return undefined }
}

export function directResultText(call, fact, previous) {
  if (!fact.errorCode && !fact.outcomeUnknown) return
  const last = previous && { tool: previous.call.name, code: previous.result.errorCode,
    args: decoded(previous.call.argumentsJson) }
  const next = guidance(fact.errorCode, fact.outcomeUnknown,
    sameFailure(last, call.name, fact.errorCode, decoded(call.argumentsJson)))
  if (!next) return
  const data = decoded(fact.content)
  return JSON.stringify({ ...(data && typeof data === 'object' && !Array.isArray(data) ? data : { message: fact.content }),
    errorCode: fact.errorCode, guidance: next })
}
