// These IDs describe a host-owned background command, not a PID or a shell
// instruction. A saved promotion alone says nothing about current liveness.
const commandId = /^[0-9a-f]{32}$/
const terminal = new Set(['completed', 'stopped', 'failed', 'cancelled', 'timed-out'])
export function shellTab(birth, id) {
  if (/^[0-9a-f]{64}$/.test(birth ?? '') && commandId.test(id ?? '')) return 'shell:' + birth + ':' + id
}
export function shellAnchor(key) {
  const match = typeof key === 'string' && /^shell:([0-9a-f]{64}):([0-9a-f]{32})$/.exec(key)
  return match ? { birth: match[1], id: match[2] } : undefined
}

export const runningCommand = job => job.status === 'running' || job.status === 'stopping'
export function confirmedCommand(result) {
  return result?.running === false && terminal.has(result.status) &&
    !result.outcomeUnknown && result.cleanup !== 'unconfirmed' &&
    !/UNCONFIRMED|UNKNOWN/.test(result.errorCode ?? '') &&
    (result.status !== 'completed' || result.exitCode === 0)
}

export function commandReceipt(tool, args, result) {
  if (!result || typeof result !== 'object') return
  const launch = tool === 'run_local_command'
  if (launch ? result.status !== 'running' : !['check_local_command', 'stop_local_command'].includes(tool)) return
  const id = launch ? result.jobId : result.id
  if (!commandId.test(id ?? '') || (!launch && args?.id !== id)) return
  const command = launch ? args?.command : result.command
  const final = !launch && confirmedCommand(result)
  return {
    id, status: final ? result.status : 'unconfirmed',
    ...(typeof command === 'string' && { command: command.trim().split(/\r?\n/,1)[0].slice(0,200) }),
    ...(final && Number.isSafeInteger(result.durationMs) && { durationMs: result.durationMs }),
    ...(final && Number.isSafeInteger(result.exitCode) && { exitCode: result.exitCode }),
  }
}

// A live notification holds the complete owned roster, but may contain
// just one of several recovered jobs. Never demote a known terminal result
// because an older liveness check finished later.
export function mergeCommandActivity(previous = [], current = []) {
  const saved = new Map(previous.filter(row => row.recovered).map(row => [row.id, row]))
  const next = current.map(row => {
    const prior = saved.get(row.id)
    saved.delete(row.id)
    return row.recovered && terminal.has(prior?.status) && !terminal.has(row.status) ? prior : row
  })
  return [...next, ...saved.values()]
}

export function commandActivity(view) {
  const local = new Map()
  function add(job) {
    if (!job || !commandId.test(job.id)) return
    const old = local.get(job.id)
    if (old && terminal.has(old.status) &&
        (job.status === 'unconfirmed' || (job.recovered && runningCommand(job)))) return
    local.delete(job.id)
    local.set(job.id, { ...old, ...job })
  }
  for (const row of view.records ?? []) {
    if (row.commandReceipt) add(row.commandReceipt)
    for (const call of row.program?.rows ?? []) if (call.shell) add(call.shell)
  }
  for (const job of view.localCommands ?? []) {
    if (job.recovered) add({ ...job, owned: false })
    else if (commandId.test(job.id)) local.set(job.id, { ...job, owned: true })
  }
  return [...local.values()].reverse().sort((a,b) =>
    Number(runningCommand(b)) - Number(runningCommand(a)) || (b.startedAt ?? 0) - (a.startedAt ?? 0))
}
