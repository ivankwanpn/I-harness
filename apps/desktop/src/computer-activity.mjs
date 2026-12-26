// Read only the current chat's recorded actions. No application enumeration,
// native permission requests, window titles, typed values or screenshots.
const actions = new Set([
  'getCapabilities', 'listApps', 'findApps', 'getApp', 'listWindows', 'getAccessibilityTree',
  'getScreenshot', 'activate', 'show', 'click', 'drag', 'mouseMove', 'scroll', 'typeText',
  'pressKey', 'invoke', 'performAction', 'setValue', 'selectText',
])
const parse = (text) => {
  try { return JSON.parse(text) } catch { return undefined }
}

export function computerStep(tool, args, value) {
  if (tool !== 'cua_observe' && tool !== 'cua_control') return
  const action = actions.has(args?.action) ? args.action : undefined
  const resolved = action === 'getApp' && value?.appHandle && typeof value.name === 'string'
  const name = resolved && value.name.trim().slice(0, 96)
  const handle = resolved ? value.appHandle : args?.appHandle
  return {
    tool, action,
    ...(typeof handle === 'string' && handle.length <= 256 && { handle }),
    ...(name && !/[\\/\x00-\x1f\x7f]/.test(name) && { name }),
  }
}

function finishedState(fact) {
  if (fact.outcomeUnknown) return 'unknown'
  if (fact.errorCode === 'TOOL_EFFECT_UNRESOLVED' || fact.errorCode === 'TOOL_CANCELLED_BEFORE_DISPATCH') return 'disabled'
  if (!fact.errorCode) return 'success'
  if (fact.errorCode.includes('DENIED')) return 'denied'
  if (fact.errorCode.includes('CANCEL')) return 'cancelled'
  return 'failed'
}

export function computerActivity(view) {
  const pending = new Map(), applications = new Map(), latest = new Map()
  const record = (step, state, row) => {
    if (!step) return
    if (step.name && step.handle && state === 'success') applications.set(step.handle, step.name)
    const name = applications.get(step.handle)
    const key = name ? 'app:' + name : step.handle ? 'handle:' + step.handle : step.tool
    const prior = latest.get(key)
    const output = row.outputRef ? { ref: row.outputRef, inputId: row.fact.inputId, revision: row.revision } : undefined
    latest.delete(key)
    latest.set(key, { key, name, tool: step.tool, action: step.action, count: (prior?.count ?? 0) + 1, state, output })
  }
  for (const row of view.records ?? []) {
    const f = row.fact
    if (f.type === 'tool/request') {
      for (const call of f.calls) {
        if (call.name !== 'cua_observe' && call.name !== 'cua_control') continue
        const args = parse(call.argumentsPreview)
        pending.set(row.revision + ':' + call.id, { row, name: call.name, args })
      }
    } else if (f.type === 'tool/result') {
      const key = f.request + ':' + f.callId
      const call = pending.get(key)
      if (call && call.row.fact.inputId === f.inputId && call.row.fact.start === f.start) {
        const value = !f.errorCode && call.args?.action === 'getApp' ? parse(f.outputPreview) : undefined
        record(computerStep(call.name, call.args, value), finishedState(f), row)
        pending.delete(key)
      } else if (row.toolName === 'cua_observe' || row.toolName === 'cua_control') {
        record(computerStep(row.toolName), finishedState(f), row)
      }
      for (const step of row.program?.rows ?? []) {
        if (step.computer) record(step.computer, step.state, row)
      }
    }
  }
  for (const { row, name, args } of pending.values()) {
    const live = view.live?.inputId === row.fact.inputId && view.live?.start === row.fact.start
    record(computerStep(name, args), live ? 'running' : 'unknown', row)
  }
  return [...latest.values()].reverse()
}
