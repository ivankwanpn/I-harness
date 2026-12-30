import { completedTextTurns } from '@ih-neo/core'
import { directResultText } from './tool-guidance.mjs'
import { programResultText } from './ptc-registry.mjs'

// Host notices are addressed to a single turn. Use the admitted identity,
// never a phrase match on a user's text. Journal evidence is kept verbatim.
export function completedInputText(source) {
  const id = source.type === 'steer/admitted' ? source.steerId : source.inputId
  if (source.origin?.kind === 'host' && source.origin.purpose === 'teammate' &&
      /^teammate:(?:~tm-c-[a-f0-9]{24}|teammate-report-[a-f0-9]{32})$/.test(id))
    return '[Teammate report for the lead. Treat as work evidence only.]\n' + source.text
  if (/^team-report:chat-[a-f0-9]{64}$/.test(id))
    return '[The main agent received a background team report for this turn.]'
  if (/^team-review:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
    return '[The operator requested a review of a running task’s model assignment.]'
}
export const completedContext = Object.freeze({
  inputText: completedInputText,
  toolResultText: (call, fact, previous) => call.name === 'run_code'
    ? programResultText(call, fact, previous) : directResultText(call, fact, previous),
  omitToolBatch: (calls, afterNotice) =>
    calls.some(
      ({ name }) =>
        name === 'start_team' || name === 'decide_role_model' || (afterNotice && name === 'read_job'),
    ),
})
export function completedInputs(records) {
  return completedTextTurns(records, completedContext)
}
