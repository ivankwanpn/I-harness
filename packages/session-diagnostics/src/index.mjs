export const SESSION_DIAGNOSTICS_QUEUE_CAP = 99

const observers = new Set(['live', 'journal-only', 'unavailable'])
const observationFaults = new Set(['host', 'journal', 'observer', 'unclassified'])
const activeStates = new Set(['idle', 'started', 'tool-result-pending', 'outcome-unconfirmed'])
const holds = new Set(['none', 'held', 'approval', 'question'])
const composerStates = new Set(['empty', 'editing', 'attempted'])
const draftReceipts = new Set(['matched', 'mismatch', 'no-admission-observed'])
const modelStages = new Set([
  'requesting',
  'receiving',
  'reasoning',
  'tool-arguments',
  'quiet',
  'retry-wait',
  'retrying',
  'answering',
])
const faults = new Set([
  'admission',
  'session',
  'journal',
  'observer',
  'host',
  'model',
  'tool',
  'tool-timeout',
  'tool-outcome-unconfirmed',
  'unclassified',
])

function ownData(record, key) {
  if (!record) return undefined
  const descriptor = Object.getOwnPropertyDescriptor(record, key)
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined
}

function faultCategory(value) {
  if (value === 'unknown' || faults.has(value)) return value
  return typeof value === 'string' ? 'unclassified' : 'unknown'
}

/** Project coarse session evidence or safely reproject an existing report. */
export function projectSessionDiagnostics(evidence) {
  let record
  if (evidence && typeof evidence === 'object') {
    const prototype = Object.getPrototypeOf(evidence)
    if (prototype === null || prototype === Object.prototype) record = evidence
  }
  const source = ownData(record, 'observer')
  const hasObserver = observers.has(source)
  const observer = hasObserver ? source : 'unavailable'
  const suppliedFault = hasObserver ? ownData(record, 'fault') : undefined
  const composer = ownData(record, 'composer')
  if (observer === 'unavailable') record = undefined

  const count = ownData(record, 'queuedCount')
  const active = ownData(record, 'active')
  const dormant = ownData(record, 'queueDormant')
  const hold = ownData(record, 'hold')
  const draftReceipt = ownData(record, 'draftReceipt')
  const modelStage = observer === 'live' && active === 'started' ? ownData(record, 'modelStage') : undefined
  const fault = observer === 'unavailable' && !observationFaults.has(suppliedFault)
    ? undefined
    : suppliedFault

  return Object.freeze({
    __proto__: null,
    schema: 1,
    observer,
    queuedCount:
      Number.isInteger(count) && count >= 0
        ? Math.max(0, Math.min(count, SESSION_DIAGNOSTICS_QUEUE_CAP))
        : null,
    active: activeStates.has(active) ? active : 'unknown',
    queueDormant: typeof dormant === 'boolean' ? dormant : null,
    hold: holds.has(hold) ? hold : 'unknown',
    composer: composerStates.has(composer) ? composer : 'unknown',
    draftReceipt: draftReceipts.has(draftReceipt) ? draftReceipt : 'unknown',
    modelStage: modelStages.has(modelStage) ? modelStage : 'unknown',
    fault: faultCategory(fault),
    completedWork: 'not-checked',
  })
}

/** Serialize only the projection, using fixed key order and a trailing newline. */
export function serializeSessionDiagnostics(evidence) {
  return JSON.stringify(projectSessionDiagnostics(evidence), null, 2) + '\n'
}
