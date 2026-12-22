import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { isWorkspaceSession } from './workspace-access.mjs'

const parse = value => { try { return JSON.parse(value) } catch { return undefined } }

// Read only committed, top-level workspace reads. The edited bytes must not
// come from tool arguments, model text, an unexposed PTC call or another log.
export function reviewedWorkspaceFile(log, file, version, ctx) {
  if (!log?.open || log.sessionId !== ctx?.sessionId || ctx.nestedCall || ctx.outerCallId ||
      !isWorkspaceSession(log.header()) ||
      !/^[a-f0-9]{64}$/.test(version)) return
  const history = openTextEventHistory(log)
  const request = history.entryAt(ctx.request)?.record.fact
  if (request?.type !== 'tool/request' || request.inputId !== ctx.inputId || request.start !== ctx.start) return
  const edit = request.calls.find(call => call.id === ctx.callId && call.name === 'edit_workspace_file')
  const args = parse(edit?.argumentsJson)
  if (args?.path !== file || args.version !== version) return
  for (let revision = ctx.request - 1; revision > 0; revision--) {
    const fact = history.entryAt(revision).record.fact
    if (fact.type !== 'tool/result' || fact.errorCode || fact.content.length > 512 * 1024) continue
    const origin = history.entryAt(fact.request)?.record.fact
    if (origin?.type !== 'tool/request' || origin.start !== fact.start || origin.inputId !== fact.inputId) continue
    const call = origin.calls.find(item => item.id === fact.callId && item.name === 'read_file')
    if (!call) continue
    const input = parse(call.argumentsJson)
    if (input?.path !== file || (input.offset ?? 0) !== 0 ||
        (input.version !== undefined && input.version !== version)) continue
    const read = parse(fact.content)
    if (read?.path !== file || read.version !== version || read.offset !== 0 ||
        typeof read.content !== 'string' || !Number.isSafeInteger(read.totalBytes)) continue
    const bytes = Buffer.byteLength(read.content)
    if (bytes > 65536 || bytes > read.totalBytes ||
        (bytes < read.totalBytes ? read.nextOffset !== bytes : read.nextOffset !== undefined)) continue
    return { content: read.content, totalBytes: read.totalBytes }
  }
}
