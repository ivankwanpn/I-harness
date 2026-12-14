import { createHash, randomBytes } from 'node:crypto'
import { isVitestRelativePath } from './vitest-path.mjs'
import { bindVitestGuest, vitestError } from './vitest-platform.mjs'
import { runVitestGuest } from './vitest-transport.mjs'

const recipe = 'node:script-v1'
const mib = 1024 ** 2

/** Fixed policy. The guest independently checks it before staging the selected runtime. */
export const NODE_SCRIPT_LIMITS = Object.freeze({
  sourceBytes: 256 * mib,
  streamBytes: mib,
  memoryBytes: 768 * mib,
  swapBytes: 0,
  tasks: 96,
  cpuQuotaPercent: 150,
  tmpBytes: 64 * mib,
  heapMiB: 192,
  defaultTimeoutMs: null,
  network: 'isolated',
  workspace: 'read-only',
  stdin: 'closed',
})

/**
 * @typedef {object} NodeScriptPlan
 * @property {string} operationId
 * @property {string} revision Full Git object ID.
 * @property {string} entry Repository-relative .mjs file.
 * @property {import('./vitest-run.mjs').VitestArchive} source
 * @property {string} workspace Absolute host workspace path, never mounted.
 * @property {string} node Absolute host path of the selected external Linux Node.
 * @property {string} expectedRuntimeSha256 Independently pinned lowercase SHA-256.
 * @property {string} [distribution]
 * @property {number} [timeoutMs] Positive safe integer in milliseconds. Omit for no execution deadline.
 */
/**
 * @typedef {{kind:'stage',stage:'launched'|'output'|'draining',runId:string} |
 *   {kind:'output',stream:'stdout'|'stderr',bytes:Uint8Array,seq:number,runId:string}} NodeScriptEvent
 */
/**
 * @typedef {object} NodeScriptStream
 * @property {boolean} eof
 * @property {number} bytes Total bytes drained by the supervisor.
 * @property {string} sha256 SHA-256 of the full stream.
 * @property {number} retainedBytes Bytes delivered to the host.
 * @property {string} retainedSha256 SHA-256 of the delivered prefix.
 * @property {boolean} truncated
 */
/**
 * @typedef {object} NodeScriptReceipt
 * @property {'node:script-v1'} recipe
 * @property {string} runId
 * @property {string} operationId
 * @property {string} revision
 * @property {string} entry
 * @property {string} sourceSha256
 * @property {number} sourceBytes
 * @property {string} runtimeSha256
 * @property {import('./vitest-run.mjs').VitestRuntimeProfile} [runtimeProfile]
 * @property {typeof NODE_SCRIPT_LIMITS} limits
 * @property {number|null} timeoutMs
 * @property {boolean} launched
 * @property {number|null} exitCode
 * @property {{code:number|null,signal:NodeJS.Signals|null}} transportExit
 * @property {boolean} stopRequested
 * @property {boolean} treeDrained
 * @property {Record<'stdout'|'stderr',NodeScriptStream>|null} streams
 * @property {'passed'|'failed'|'stopped'|'incomplete'|'unconfirmed'} verdict
 * @property {string} terminalReason
 * @property {number} [elapsedMs]
 * @property {string} [diagnostic]
 */

const fields = [
  'operationId',
  'revision',
  'source',
  'workspace',
  'node',
  'expectedRuntimeSha256',
  'distribution',
  'timeoutMs',
]
const only = (value, keys) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).every((key) => keys.includes(key))
const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const integer = (value) => Number.isSafeInteger(value) && value >= 0

export function snapshotCommand(input, shellFields) {
  const label = shellFields ? 'shell command' : 'Node script'
  const invalid = (field) => vitestError('VERIFY_PLAN_INVALID', 'Invalid ' + label + ' field: ' + field + '.')
  if (!only(input, [...fields, ...(shellFields ?? ['entry'])])) throw invalid('plan')
  const plan = { ...input }
  if (
    typeof plan.operationId !== 'string' ||
    !plan.operationId.trim() ||
    plan.operationId.length > 1024 ||
    /[\p{Cc}\p{Cs}]/u.test(plan.operationId)
  )
    throw invalid('operationId')
  if (typeof plan.revision !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(plan.revision))
    throw invalid('revision')
  if (!digest(plan.expectedRuntimeSha256)) throw invalid('expectedRuntimeSha256')
  if (
    !shellFields &&
    (!isVitestRelativePath(plan.entry) ||
      !plan.entry.endsWith('.mjs') ||
      /^[\s-]/u.test(plan.entry) ||
      plan.entry.split('/').includes('node_modules'))
  )
    throw invalid('entry')
  if (
    plan.distribution !== undefined &&
    (typeof plan.distribution !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(plan.distribution))
  )
    throw invalid('distribution')
  if (plan.timeoutMs !== undefined && (!Number.isSafeInteger(plan.timeoutMs) || plan.timeoutMs <= 0))
    throw invalid('timeoutMs')
  if (!only(plan.source, ['file', 'bytes', 'sha256'])) throw invalid('source')
  const source = { ...plan.source }
  if (
    typeof source.file !== 'string' ||
    !digest(source.sha256) ||
    !integer(source.bytes) ||
    source.bytes < 1024 ||
    source.bytes > NODE_SCRIPT_LIMITS.sourceBytes ||
    source.bytes % 512
  )
    throw invalid('source')
  return { ...plan, source }
}

function scriptOutput(emit) {
  const channels = ['stdout', 'stderr']
  const observed = new Map(channels.map((name) => [name, { count: 0, hash: createHash('sha256') }]))
  let sequence = 0
  let remaining = 8 * mib
  function charge(size) {
    remaining -= size
    return remaining >= 0
  }
  return {
    charge,
    append({ runId, stream, seq, data }, frameBytes) {
      const saved = observed.get(stream)
      if (!saved || seq !== sequence + 1 || typeof data !== 'string' || !data.length) return false
      const bytes = Buffer.from(data, 'base64')
      if (
        bytes.length > 65536 ||
        bytes.toString('base64') !== data ||
        saved.count + bytes.length > NODE_SCRIPT_LIMITS.streamBytes
      )
        return false
      // Only validated, nonempty chunks earn their fixed ASCII envelope (<= 134 bytes
      // including LF) and base64 padding. At most 2 * streamBytes chunks can qualify.
      const envelope = JSON.stringify({ kind: 'chunk', runId, stream, seq, data: '' }).length + 1
      const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
      if (!charge(Math.max(bytes.length, frameBytes - envelope - padding))) return false
      saved.hash.update(bytes)
      saved.count += bytes.length
      sequence = seq
      emit({ kind: 'output', runId, stream, seq, bytes: Uint8Array.from(bytes) })
      return true
    },
    finish(message, launched, sawOutput) {
      const { treeDrained, streams, reason, elapsedMs } = message
      if (reason === 'timeout' && message.timeoutMs === null) return false
      if (treeDrained !== true || !integer(elapsedMs) || sawOutput !== sequence > 0) return false
      if (!launched) return streams === null
      if (!only(streams, channels)) return false
      for (const [name, saved] of observed) {
        const stream = streams[name]
        if (
          !only(stream, ['eof', 'bytes', 'sha256', 'retainedBytes', 'retainedSha256', 'truncated']) ||
          stream.eof !== true ||
          !integer(stream.bytes) ||
          !digest(stream.sha256) ||
          stream.retainedBytes !== saved.count ||
          saved.count !== Math.min(stream.bytes, NODE_SCRIPT_LIMITS.streamBytes) ||
          stream.truncated !== stream.bytes > saved.count ||
          stream.retainedSha256 !== saved.hash.digest('hex') ||
          (!stream.truncated && stream.sha256 !== stream.retainedSha256)
        )
          return false
      }
      return reason !== 'output-limit' || streams.stdout.truncated || streams.stderr.truncated
    },
  }
}

function verdict(receipt, stopRequested) {
  if (!receipt || receipt.reason === 'unconfirmed') return 'unconfirmed'
  if (stopRequested || ['stopped', 'stopped-before-start'].includes(receipt.reason)) return 'stopped'
  if (['timeout', 'output-limit'].includes(receipt.reason)) return 'incomplete'
  if (receipt.reason !== 'natural-exit') return 'unconfirmed'
  return receipt.exitCode === 0 ? 'passed' : 'failed'
}

/**
 * Run one pinned Node entry in a private, read-only proposal snapshot. The callback receives
 * untrusted binary data in supervisor observation order, never executable control messages.
 * @param {NodeScriptPlan} input
 * @param {AbortSignal} signal
 * @param {(event:NodeScriptEvent)=>void} [onEvent]
 * @returns {Promise<NodeScriptReceipt>}
 */
export async function runNodeScript(input, signal, onEvent) {
  signal.throwIfAborted()
  return runScriptPlan(snapshotCommand(input), signal, onEvent)
}

export async function runScriptPlan(plan, signal, onEvent, shell) {
  const binding = await bindVitestGuest(plan, signal, shell?.guestFile)
  signal.throwIfAborted()
  const guest = {
    recipe: shell?.recipe ?? recipe,
    revision: plan.revision,
    ...(shell?.identity ?? { entry: plan.entry }),
    runtimeSha256: binding.runtimeSha256,
    sourceBytes: plan.source.bytes,
    limits: shell?.limits ?? NODE_SCRIPT_LIMITS,
    timeoutMs: plan.timeoutMs ?? NODE_SCRIPT_LIMITS.defaultTimeoutMs,
  }
  const identity = { ...guest, operationId: plan.operationId, sourceSha256: plan.source.sha256 }
  const digest = createHash('sha256').update(JSON.stringify(identity))
  // An input capability must never identify a later execution of an identical command.
  if (shell) digest.update(JSON.stringify(shell.target)).update(randomBytes(32))
  const runId = digest.digest('hex')
  const emit = (event) => {
    try {
      const pending = onEvent?.(event)
      pending?.catch?.(() => {})
    } catch {
      /* Observers cannot interrupt ownership, drainage or evidence collection. */
    }
  }
  const session = shell?.session(runId, emit)
  const { receipt, exitCode, transportExit, launched, stopRequested, diagnostic } = await runVitestGuest(
    binding,
    { runId, ...guest },
    { source: { ...plan.source, file: binding.sourceFile } },
    signal,
    (stage) => emit({ kind: 'stage', stage, runId }),
    scriptOutput(emit),
    session,
  )
  return {
    runId,
    ...identity,
    launched,
    transportExit,
    stopRequested,
    exitCode: exitCode ?? null,
    verdict: verdict(receipt, stopRequested),
    terminalReason: receipt?.reason ?? 'unconfirmed',
    treeDrained: receipt?.treeDrained === true,
    streams: receipt?.streams ?? null,
    ...(receipt && { elapsedMs: receipt.elapsedMs }),
    ...(receipt?.runtimeProfile && { runtimeProfile: receipt.runtimeProfile }),
    ...session?.evidence(Boolean(receipt)),
    ...(diagnostic && { diagnostic }),
  }
}
