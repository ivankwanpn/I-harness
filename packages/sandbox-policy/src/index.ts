import { createHash } from 'node:crypto'
import { types } from 'node:util'

export type SandboxTarget =
  | { readonly platform: 'linux' }
  | { readonly platform: 'wsl2'; readonly distribution: string }

export interface SandboxContext {
  readonly scope: string
  readonly sessionId: string
  readonly birth: string
  readonly target: SandboxTarget
  readonly runtimeSha256: string
  readonly revision: string
}

export interface SandboxRequest {
  readonly command: string
  readonly interactive: boolean
  readonly timeoutMs?: number
}

const mib = 1024 ** 2
const fixedLimits = {
  network: 'isolated',
  workspace: 'read-only',
  tmpBytes: 64 * mib,
  memoryBytes: 768 * mib,
  swapBytes: 0,
  tasks: 96,
  cpuQuotaPercent: 150,
  streamBytes: mib,
} as const

export type SandboxLimits = typeof fixedLimits & { readonly stdin: 'closed' | 'pipe' }

export interface SandboxSummary extends SandboxContext {
  readonly recipe: 'shell:command-v1'
  readonly cwd: '/workspace'
  readonly commandSha256: string
  readonly interactive: boolean
  readonly timeoutMs: number | null
  readonly limits: SandboxLimits
  readonly digest: string
}

export interface SandboxPlan extends SandboxSummary {
  readonly command: string
}

/** The host's policy portion of a terminal receipt. */
export interface SandboxReceipt extends SandboxSummary {
  readonly runId: string
  readonly launched: boolean
  readonly treeDrained: boolean
}

/** Independent host and supervisor observations for this run. */
export interface SandboxEvidence
  extends Pick<SandboxSummary, 'digest' | 'target' | 'revision' | 'runtimeSha256' | 'commandSha256'> {
  readonly runId: string
  readonly systemd: {
    readonly memoryBytes: number
    readonly swapBytes: number
    readonly tasks: number
    readonly cpuQuotaMicros: number
    readonly cpuPeriodMicros: number
    readonly uid: number
  }
  readonly bwrap: Pick<SandboxLimits, 'network' | 'workspace' | 'tmpBytes'> & Pick<SandboxSummary, 'cwd'>
  readonly stdin: SandboxLimits['stdin']
  readonly streamBytes: number
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

// Inspect data properties only. No user getters, coercion, proxy traps or toJSON hooks.
function fields(value: unknown, required?: string[], optional?: string): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  if (required && !required.every((key) => Object.hasOwn(value, key))) return false
  return Reflect.ownKeys(value).every((key) => {
    if (typeof key !== 'string' || (required && !required.includes(key) && key !== optional)) return false
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor?.enumerable === true && Object.hasOwn(descriptor, 'value')
  })
}

// Only the fixed, shallow expected shape controls traversal.
function matches(expected: object, candidate: unknown): boolean {
  return (
    fields(candidate, Object.keys(expected)) &&
    Object.entries(expected).every(([key, value]) =>
      value !== null && typeof value === 'object'
        ? matches(value, candidate[key])
        : Object.is(value, candidate[key]),
    )
  )
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !/[\p{Cc}\p{Cs}]/u.test(value)
}

function targetOf(target: SandboxTarget): SandboxTarget {
  if (fields(target, ['platform']) && target.platform === 'linux') return Object.freeze({ platform: 'linux' })
  if (
    fields(target, ['platform', 'distribution']) &&
    target.platform === 'wsl2' &&
    typeof target.distribution === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(target.distribution)
  )
    return Object.freeze({ platform: 'wsl2', distribution: target.distribution })
  throw new TypeError('Invalid sandbox target')
}

/** Resolve a host selection and an exact sh request without consulting the machine. */
export function createSandboxPlan(context: SandboxContext, request: SandboxRequest): SandboxPlan {
  if (!fields(context, ['scope', 'sessionId', 'birth', 'target', 'runtimeSha256', 'revision']))
    throw new TypeError('Invalid sandbox context')
  const { scope, sessionId, birth, runtimeSha256, revision } = context
  if (
    !identifier(scope) ||
    !identifier(sessionId) ||
    !identifier(birth) ||
    typeof runtimeSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(runtimeSha256) ||
    typeof revision !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)
  )
    throw new TypeError('Invalid sandbox identity')
  const target = targetOf(context.target)
  if (!fields(request, ['command', 'interactive'], 'timeoutMs'))
    throw new TypeError('Invalid sandbox request')
  const { command, interactive } = request
  if (
    typeof command !== 'string' ||
    command.length > 16384 ||
    command.trim() === '' ||
    /[\0\p{Cs}]/u.test(command) ||
    Buffer.byteLength(command, 'utf8') > 16384 ||
    typeof interactive !== 'boolean'
  )
    throw new TypeError('Invalid sh command or stdin mode')
  let timeoutMs: number | null = null
  if (Object.hasOwn(request, 'timeoutMs')) {
    const value = request.timeoutMs
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
      throw new TypeError('Invalid sandbox timeout')
    timeoutMs = value
  }

  // Construct in protocol order, independent of the caller's key order.
  const selection = {
    recipe: 'shell:command-v1',
    cwd: '/workspace',
    scope,
    sessionId,
    birth,
    target,
    runtimeSha256,
    revision,
    commandSha256: sha256(command),
    interactive,
    timeoutMs,
    limits: Object.freeze({ ...fixedLimits, stdin: interactive ? 'pipe' : 'closed' }),
  } as const
  return Object.freeze({ ...selection, digest: sha256(JSON.stringify(selection)), command })
}

function checked(plan: SandboxPlan): SandboxPlan {
  if (!fields(plan)) throw new TypeError('Invalid sandbox plan')
  const { scope, sessionId, birth, target, runtimeSha256, revision, command, interactive, timeoutMs } = plan
  const canonical = createSandboxPlan(
    { scope, sessionId, birth, target, runtimeSha256, revision },
    { command, interactive, ...(timeoutMs === null ? {} : { timeoutMs }) },
  )
  if (!matches(canonical, plan)) throw new TypeError('Inconsistent sandbox plan')
  return canonical
}

/** Keep the original command in the local approval only. */
export function sandboxSummary(plan: SandboxPlan): SandboxSummary {
  const { command, ...summary } = checked(plan)
  return Object.freeze(summary)
}

export function sameSandboxPlan(approved: SandboxPlan, current: unknown): boolean {
  try {
    return matches(checked(approved), current)
  } catch {
    return false
  }
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function withinScope(systemd: unknown, limits: SandboxLimits): boolean {
  if (!fields(systemd, ['memoryBytes', 'swapBytes', 'tasks', 'cpuQuotaMicros', 'cpuPeriodMicros', 'uid']))
    return false
  const { memoryBytes, swapBytes, tasks, cpuQuotaMicros, cpuPeriodMicros, uid } = systemd
  // Compare the kernel's ratio exactly, even when the products exceed Number.MAX_SAFE_INTEGER.
  return (
    positive(uid) &&
    uid < 0xffffffff &&
    positive(memoryBytes) &&
    memoryBytes <= limits.memoryBytes &&
    Object.is(swapBytes, limits.swapBytes) &&
    positive(tasks) &&
    tasks <= limits.tasks &&
    positive(cpuQuotaMicros) &&
    positive(cpuPeriodMicros) &&
    BigInt(cpuQuotaMicros) * 100n <= BigInt(limits.cpuQuotaPercent) * BigInt(cpuPeriodMicros)
  )
}

/** Verify policy agreement only. Provenance, liveness and command outcome belong to the host. */
export function verifySandboxReceipt(
  plan: SandboxPlan,
  runId: string,
  receipt: unknown,
  evidence: unknown,
): boolean {
  if (!identifier(runId)) return false
  try {
    const summary = sandboxSummary(plan)
    const expected: SandboxReceipt = { ...summary, runId, launched: true, treeDrained: true }
    if (!matches(expected, receipt) || !fields(evidence) || !Object.hasOwn(evidence, 'systemd')) return false
    const { systemd, ...observations } = evidence
    const { digest, target, revision, runtimeSha256, commandSha256, cwd, limits } = summary
    const { network, workspace, tmpBytes, stdin, streamBytes } = limits
    const isolation: Omit<SandboxEvidence, 'systemd'> = {
      runId,
      digest,
      target,
      revision,
      runtimeSha256,
      commandSha256,
      bwrap: { cwd, network, workspace, tmpBytes },
      stdin,
      streamBytes,
    }
    return matches(isolation, observations) && withinScope(systemd, limits)
  } catch {
    return false
  }
}
