import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

/** Model-facing tool name reserved for hosts that explicitly wire a check runner. */
export const WORKSPACE_CHECK_TOOL_NAME = 'run_workspace_check'

/** Shown to approvers and surfaced by the tool description. This pilot is NOT a containment boundary. */
export const WORKSPACE_CHECK_UNCONFINED_WARNING =
  'UNCONFINED: This check runs as your user on the ordinary host workspace. It is not sandboxed and can read or modify files, use the network, spawn processes and change the operating system outside the workspace.'

export interface WorkspaceCheck {
  readonly id: string
  readonly title: string
  readonly description?: string
  /** Operator-authored argv. argv[0] is an absolute executable path or the literal "node". */
  readonly argv: readonly string[]
  readonly timeoutMs?: number
}

export type CheckCatalog = readonly WorkspaceCheck[]
export type WorkspaceCheckCatalog = CheckCatalog

export interface WorkspaceCheckLimits {
  /** Maximum retained bytes per stream (stdout and stderr each). Default 1 MiB. */
  readonly maxOutputBytes?: number
  /** Largest timeout an operator may author. Default 10 minutes. */
  readonly maxTimeoutMs?: number
  /** Timeout when a check omits timeoutMs. Default 2 minutes. */
  readonly defaultTimeoutMs?: number
  /** Maximum operator-authored checks. Default 64. */
  readonly maxChecks?: number
}

export interface WorkspaceCheckApprovalRequest {
  readonly checkId: string
  readonly title: string
  readonly description?: string
  /** Exact resolved argv that will be passed to spawn with shell:false. */
  readonly argv: readonly string[]
  readonly cwd: string
  /** Effective process timeout for this exact invocation. */
  readonly timeoutMs: number
  readonly unconfined: true
  readonly warning: string
}

export type WorkspaceCheckApprovalDecision = boolean | 'allow' | 'deny'
export type WorkspaceCheckApprovalOutcome =
  | 'lead' | 'human' | 'approval-timeout' | 'approval-stale' | 'approval-cancelled'
  | 'approval-error' | 'approval-unavailable' | 'approval-busy'
const approvalOutcomes = new Set<WorkspaceCheckApprovalOutcome>([
  'lead', 'human', 'approval-timeout', 'approval-stale', 'approval-cancelled',
  'approval-error', 'approval-unavailable', 'approval-busy',
])
export type WorkspaceCheckApprovalCallback = (
  request: WorkspaceCheckApprovalRequest,
  context: {
    readonly signal: AbortSignal | undefined
    /** Optional bounded telemetry from the trusted host, never an approval. */
    readonly reportApproval?: (outcome: WorkspaceCheckApprovalOutcome) => void
  },
) => WorkspaceCheckApprovalDecision | Promise<WorkspaceCheckApprovalDecision>

export type WorkspaceCheckStatus =
  | 'passed'
  | 'failed'
  | 'cancelled'
  | 'timeout'
  | 'spawn-error'
  | 'denied'
  | 'unavailable'

export interface WorkspaceCheckReceipt {
  readonly kind: 'workspace-check-receipt'
  readonly schemaVersion?: 2
  readonly approvalSource?: 'lead' | 'human'
  readonly unconfined: true
  readonly checkId: string | null
  readonly title: string | null
  readonly argv: readonly string[] | null
  readonly cwd: string
  readonly commandDigest: string | null
  readonly status: WorkspaceCheckStatus
  readonly exitCode: number | null
  readonly signal: string | null
  readonly durationMs: number
  readonly stdout: string
  readonly stderr: string
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
  readonly truncated: boolean
  /** True only when the child 'close' event was observed. Null when no process was spawned. */
  readonly closeObserved: boolean | null
  readonly reason: string | null
  readonly error: string | null
  readonly warning: string
}

export interface WorkspaceCheckRunnerOptions {
  readonly workspace: string
  /** Trusted absolute executable used for argv[0] === "node". Defaults to process.execPath. */
  readonly node?: string
  readonly checks: unknown
  /** Fresh per-invocation consent. Absent or non-approving callbacks deny without spawning. */
  readonly approve?: WorkspaceCheckApprovalCallback
  readonly limits?: WorkspaceCheckLimits
}

export interface WorkspaceCheckRunner {
  /** Canonical real workspace directory used as the pinned cwd. */
  readonly workspace: string
  /** Immutable validated operator catalog. */
  readonly catalog: () => CheckCatalog
  /** Approval metadata for a known check, or null. Never invokes the approval callback. */
  readonly approvalRequestFor: (checkId: unknown) => WorkspaceCheckApprovalRequest | null
  /** Run one catalog check. Only the check id and an internal host abort signal are accepted. */
  readonly run: (checkId: string, options?: { readonly signal?: AbortSignal }) => Promise<WorkspaceCheckReceipt>
}

const DEFAULT_LIMITS = Object.freeze({
  maxOutputBytes: 1024 * 1024,
  maxTimeoutMs: 10 * 60 * 1000,
  defaultTimeoutMs: 2 * 60 * 1000,
  maxChecks: 64,
})
const MAX_OUTPUT_CEILING = 64 * 1024 * 1024
const MAX_TIMEOUT_CEILING = 24 * 60 * 60 * 1000
const MAX_CHECKS_CEILING = 256
const CHECK_KEYS = new Set(['id', 'title', 'description', 'argv', 'timeoutMs'])
const RUNNER_KEYS = new Set(['workspace', 'node', 'checks', 'approve', 'limits'])
const LIMIT_KEYS = new Set(['maxOutputBytes', 'maxTimeoutMs', 'defaultTimeoutMs', 'maxChecks'])
const ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/
const MINIMAL_ENV_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  win32: ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'ComSpec'],
  default: ['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP'],
})
const KILL_HELPER_TIMEOUT_MS = 5_000
const CLOSE_FALLBACK_MS = 7_000

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const isWellFormed = (value: string): boolean => typeof value.isWellFormed !== 'function' || value.isWellFormed()
const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && isWellFormed(value)
const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')

function plainObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${label} must be an object.`)
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null)
    throw new TypeError(`${label} must be a plain object.`)
  return value
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(value))
    if (!allowed.has(key)) throw new TypeError(`${label} contains unsupported field "${key}".`)
}

interface ResolvedLimits {
  readonly maxOutputBytes: number
  readonly maxTimeoutMs: number
  readonly defaultTimeoutMs: number
  readonly maxChecks: number
}

function normalizeLimits(value: unknown): ResolvedLimits {
  const raw = value === undefined ? {} : plainObject(value, 'workspace check limits')
  rejectUnknownKeys(raw, LIMIT_KEYS, 'workspace check limits')
  const maxOutputBytes = raw.maxOutputBytes ?? DEFAULT_LIMITS.maxOutputBytes
  const maxTimeoutMs = raw.maxTimeoutMs ?? DEFAULT_LIMITS.maxTimeoutMs
  const maxChecks = raw.maxChecks ?? DEFAULT_LIMITS.maxChecks
  if (!isPositiveInteger(maxOutputBytes) || maxOutputBytes > MAX_OUTPUT_CEILING)
    throw new TypeError(`maxOutputBytes must be an integer from 1 to ${MAX_OUTPUT_CEILING}.`)
  if (!isPositiveInteger(maxTimeoutMs) || maxTimeoutMs > MAX_TIMEOUT_CEILING)
    throw new TypeError(`maxTimeoutMs must be an integer from 1 to ${MAX_TIMEOUT_CEILING}.`)
  const defaultTimeoutMs = raw.defaultTimeoutMs ?? Math.min(DEFAULT_LIMITS.defaultTimeoutMs, maxTimeoutMs)
  if (!isPositiveInteger(defaultTimeoutMs) || defaultTimeoutMs > maxTimeoutMs)
    throw new TypeError('defaultTimeoutMs must be a positive integer no greater than maxTimeoutMs.')
  if (!isPositiveInteger(maxChecks) || maxChecks > MAX_CHECKS_CEILING)
    throw new TypeError(`maxChecks must be an integer from 1 to ${MAX_CHECKS_CEILING}.`)
  return Object.freeze({ maxOutputBytes, maxTimeoutMs, defaultTimeoutMs, maxChecks })
}

export interface CheckCatalogValidationLimits {
  readonly maxChecks?: number
  readonly maxTimeoutMs?: number
}

/**
 * Validate and defensively copy an operator-authored catalog. Unknown fields are rejected so
 * cwd/env/shell/model-supplied fields cannot quietly travel with a check definition.
 */
export function validateCheckCatalog(
  value: unknown,
  limits: CheckCatalogValidationLimits = {},
): WorkspaceCheckCatalog {
  const bound = plainObject(limits, 'catalog validation limits')
  rejectUnknownKeys(bound, new Set(['maxChecks', 'maxTimeoutMs']), 'catalog validation limits')
  const maxChecks = bound.maxChecks ?? DEFAULT_LIMITS.maxChecks
  const maxTimeoutMs = bound.maxTimeoutMs ?? DEFAULT_LIMITS.maxTimeoutMs
  if (!isPositiveInteger(maxChecks) || maxChecks > MAX_CHECKS_CEILING)
    throw new TypeError(`maxChecks must be an integer from 1 to ${MAX_CHECKS_CEILING}.`)
  if (!isPositiveInteger(maxTimeoutMs) || maxTimeoutMs > MAX_TIMEOUT_CEILING)
    throw new TypeError(`maxTimeoutMs must be an integer from 1 to ${MAX_TIMEOUT_CEILING}.`)
  if (!Array.isArray(value)) throw new TypeError('checks must be an array.')
  if (value.length > maxChecks) throw new TypeError(`checks may contain at most ${maxChecks} entries.`)
  const ids = new Set<string>()
  const checks: WorkspaceCheck[] = []
  for (let index = 0; index < value.length; index++) {
    const entry = plainObject(value[index], `checks[${index}]`)
    // Inspect presence explicitly: an own "description": undefined still counts as a supplied field.
    rejectUnknownKeys(entry, CHECK_KEYS, `checks[${index}]`)
    const { id, title, description, argv, timeoutMs } = entry
    if (typeof id !== 'string' || !ID_PATTERN.test(id))
      throw new TypeError(`checks[${index}].id must match ${ID_PATTERN}.`)
    if (ids.has(id)) throw new TypeError(`Duplicate check id "${id}".`)
    ids.add(id)
    if (!isText(title) || title.trim().length === 0)
      throw new TypeError(`checks[${index}].title must be a nonblank string.`)
    if (description !== undefined && (typeof description !== 'string' || !isWellFormed(description)))
      throw new TypeError(`checks[${index}].description must be a string when supplied.`)
    if (!Array.isArray(argv) || argv.length === 0)
      throw new TypeError(`checks[${index}].argv must be a nonempty array of nonempty strings.`)
    const copiedArgv: string[] = []
    for (let argIndex = 0; argIndex < argv.length; argIndex++) {
      const arg: unknown = argv[argIndex]
      if (!isText(arg) || arg.includes('\0'))
        throw new TypeError(`checks[${index}].argv[${argIndex}] must be a nonempty NUL-free string.`)
      copiedArgv.push(arg)
    }
    const executable = copiedArgv[0]!
    if (executable !== 'node' && !path.isAbsolute(executable))
      throw new TypeError(
        `checks[${index}].argv[0] must be an absolute executable path or the literal "node"; bare names and shell fragments are not accepted.`,
      )
    if (timeoutMs !== undefined && (!isPositiveInteger(timeoutMs) || timeoutMs > maxTimeoutMs))
      throw new TypeError(`checks[${index}].timeoutMs must be an integer from 1 to ${maxTimeoutMs}.`)
    const check: WorkspaceCheck = Object.freeze({
      id,
      title,
      ...(description !== undefined ? { description } : {}),
      argv: Object.freeze(copiedArgv),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    })
    checks.push(check)
  }
  return Object.freeze(checks)
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as AbortSignal).aborted === 'boolean' &&
    typeof (value as AbortSignal).addEventListener === 'function' &&
    typeof (value as AbortSignal).removeEventListener === 'function'
  )
}

function approvalRequest(
  check: WorkspaceCheck,
  cwd: string,
  resolvedArgv: readonly string[],
  timeoutMs: number,
): WorkspaceCheckApprovalRequest {
  return Object.freeze({
    checkId: check.id,
    title: check.title,
    ...(check.description !== undefined ? { description: check.description } : {}),
    argv: Object.freeze([...resolvedArgv]),
    cwd,
    timeoutMs,
    unconfined: true as const,
    warning: WORKSPACE_CHECK_UNCONFINED_WARNING,
  })
}

function minimalEnvironment(platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const keys = MINIMAL_ENV_KEYS[platform] ?? MINIMAL_ENV_KEYS.default!
  const env: NodeJS.ProcessEnv = {}
  for (const key of keys) {
    const value = process.env[key]
    if (typeof value === 'string') env[key] = value
  }
  return env
}

class OutputCollector {
  private readonly chunks: Buffer[] = []
  private readonly limit: number
  private size = 0
  truncated = false
  constructor(limit: number) {
    this.limit = limit
  }
  push(chunk: Buffer): void {
    if (this.size >= this.limit) {
      if (chunk.length > 0) this.truncated = true
      return
    }
    const remaining = this.limit - this.size
    if (chunk.length > remaining) {
      this.chunks.push(chunk.subarray(0, remaining))
      this.size = this.limit
      this.truncated = true
    } else {
      this.chunks.push(chunk)
      this.size += chunk.length
    }
  }
  text(): string {
    return Buffer.concat(this.chunks, this.size).toString('utf8')
  }
}

/**
 * Kill the child's process tree. POSIX uses the process group created with detached:true;
 * Windows uses taskkill.exe /T /F against the live root pid. The returned promise is bounded.
 */
function terminateProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid
  if (!pid) return Promise.resolve()
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ESRCH') {
        try {
          child.kill('SIGKILL')
        } catch {
          // The child may already have exited.
        }
      }
    }
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    let settled = false
    let helper: ChildProcess | undefined
    let timer: NodeJS.Timeout | undefined
    const finish = (): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve()
    }
    const fallback = (): void => {
      try {
        child.kill('SIGKILL')
      } catch {
        // The child may already have exited.
      }
      finish()
    }
    try {
      const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT
      const taskkill = systemRoot ? path.join(systemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe'
      helper = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      })
    } catch {
      fallback()
      return
    }
    helper.once('error', fallback)
    helper.once('close', finish)
    timer = setTimeout(() => {
      try {
        helper?.kill('SIGKILL')
      } catch {
        // The helper may already have exited.
      }
      fallback()
    }, KILL_HELPER_TIMEOUT_MS)
    timer.unref?.()
  })
}

/**
 * Create an explicitly unconfined workspace check runner. There is no sandbox here: cwd is
 * pinned to the canonical workspace, argv is fixed by the operator, env is a minimal OS
 * allowlist, shell is always false, and every run requires a fresh approving callback.
 */
export function createWorkspaceCheckRunner(options: WorkspaceCheckRunnerOptions): WorkspaceCheckRunner {
  const raw = plainObject(options, 'createWorkspaceCheckRunner options')
  rejectUnknownKeys(raw, RUNNER_KEYS, 'createWorkspaceCheckRunner options')
  const limits = normalizeLimits(raw.limits)
  const catalog = validateCheckCatalog(raw.checks, {
    maxChecks: limits.maxChecks,
    maxTimeoutMs: limits.maxTimeoutMs,
  })
  if (!isText(raw.workspace) || raw.workspace.trim().length === 0)
    throw new TypeError('workspace must be a nonempty directory path.')
  const workspaceInput = path.resolve(raw.workspace)
  let workspaceReal: string
  let workspaceIdentity: { readonly dev: bigint; readonly ino: bigint }
  try {
    workspaceReal = realpathSync.native(workspaceInput)
    const info = statSync(workspaceReal, { bigint: true })
    if (!info.isDirectory()) throw new Error('not a directory')
    workspaceIdentity = { dev: info.dev, ino: info.ino }
  } catch (error) {
    throw new TypeError(`workspace must be an existing directory: ${(error as Error).message}`)
  }
  const nodePath = raw.node ?? process.execPath
  if (!isText(nodePath) || !path.isAbsolute(nodePath) || nodePath.includes('\0'))
    throw new TypeError('node must be a trusted absolute executable path.')
  if (raw.approve !== undefined && typeof raw.approve !== 'function')
    throw new TypeError('approve must be a function when supplied.')
  const approve = raw.approve as WorkspaceCheckApprovalCallback | undefined
  const byId = new Map(catalog.map((check) => [check.id, check]))
  const resolvedArgv = (check: WorkspaceCheck): readonly string[] =>
    Object.freeze(check.argv.map((arg, index) => (index === 0 && arg === 'node' ? nodePath : arg)))

  function approvalRequestFor(checkId: unknown): WorkspaceCheckApprovalRequest | null {
    if (typeof checkId !== 'string') return null
    const check = byId.get(checkId)
    if (!check) return null
    return approvalRequest(
      check,
      workspaceReal,
      resolvedArgv(check),
      check.timeoutMs ?? limits.defaultTimeoutMs,
    )
  }

  function workspaceStillPinned(): boolean {
    try {
      const current = realpathSync.native(workspaceInput)
      if (current !== workspaceReal) return false
      const info = statSync(workspaceReal, { bigint: true })
      return (
        info.isDirectory() &&
        info.dev === workspaceIdentity.dev &&
        info.ino === workspaceIdentity.ino
      )
    } catch {
      return false
    }
  }

  async function run(
    checkId: string,
    runOptions: { readonly signal?: AbortSignal } = {},
  ): Promise<WorkspaceCheckReceipt> {
    if (runOptions !== undefined) {
      const opts = plainObject(runOptions, 'workspace check run options')
      rejectUnknownKeys(opts, new Set(['signal']), 'workspace check run options')
      if (opts.signal !== undefined && !isAbortSignal(opts.signal))
        throw new TypeError('workspace check run signal must be an AbortSignal.')
    }
    const signal = runOptions?.signal
    const suppliedId = typeof checkId === 'string' ? checkId : null
    const check = suppliedId === null ? undefined : byId.get(suppliedId)
    const argv = check ? resolvedArgv(check) : null
    const commandDigest = argv ? sha256(JSON.stringify({ cwd: workspaceReal, argv })) : null
    const base: Omit<WorkspaceCheckReceipt, 'status' | 'reason'> = {
      kind: 'workspace-check-receipt' as const,
      unconfined: true as const,
      checkId: suppliedId,
      title: check?.title ?? null,
      argv,
      cwd: workspaceReal,
      commandDigest,
      exitCode: null,
      signal: null,
      durationMs: 0,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      truncated: false,
      closeObserved: null,
      error: null,
      warning: WORKSPACE_CHECK_UNCONFINED_WARNING,
    }
    if (!check || !argv)
      return Object.freeze({ ...base, status: 'unavailable' as const, reason: 'unknown-check' })
    if (signal?.aborted)
      return Object.freeze({ ...base, status: 'cancelled' as const, reason: 'aborted-before-approval' })
    if (!workspaceStillPinned())
      return Object.freeze({ ...base, status: 'unavailable' as const, reason: 'workspace-changed' })
    if (!approve)
      return Object.freeze({ ...base, status: 'denied' as const, reason: 'approval-unavailable' })

    const timeoutMs = check.timeoutMs ?? limits.defaultTimeoutMs
    const request = approvalRequest(check, workspaceReal, argv, timeoutMs)
    let decision: WorkspaceCheckApprovalDecision
    let detail: WorkspaceCheckApprovalOutcome | undefined
    try {
      decision = await approve(request, { signal, reportApproval(outcome) {
        if (approvalOutcomes.has(outcome)) detail = outcome
      } })
    } catch (error) {
      if (signal?.aborted)
        return Object.freeze({ ...base, status: 'cancelled' as const, reason: 'aborted-during-approval' })
      return Object.freeze({
        ...base,
        status: 'denied' as const,
        reason: 'approval-error',
        error: error instanceof Error ? error.message : String(error),
      })
    }
    if (signal?.aborted)
      return Object.freeze({ ...base, status: 'cancelled' as const, reason: 'aborted-during-approval' })
    const source = detail === 'lead' || detail === 'human' ? detail : undefined
    const decided = detail ? { ...base, schemaVersion: 2 as const, ...(source && { approvalSource: source }) } : base
    if (decision !== true && decision !== 'allow')
      return Object.freeze({ ...decided, status: 'denied' as const, reason: detail && !source ? detail : 'approval-denied' })
    if (!workspaceStillPinned())
      return Object.freeze({ ...base, status: 'unavailable' as const, reason: 'workspace-changed' })

    return await new Promise<WorkspaceCheckReceipt>((resolve) => {
      const stdout = new OutputCollector(limits.maxOutputBytes)
      const stderr = new OutputCollector(limits.maxOutputBytes)
      const started = performance.now()
      let child: ChildProcess
      try {
        child = spawn(argv[0]!, argv.slice(1), {
          cwd: workspaceReal,
          env: minimalEnvironment(),
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        })
      } catch (error) {
        resolve(
          Object.freeze({
            ...decided,
            status: 'spawn-error' as const,
            reason: 'spawn-error',
            error: error instanceof Error ? error.message : String(error),
            durationMs: Math.max(0, Math.round(performance.now() - started)),
            closeObserved: false,
          }),
        )
        return
      }

      let finished = false
      let killReason: 'timeout' | 'cancelled' | null = null
      let killPromise: Promise<void> | null = null
      let closeInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null
      let spawnError: Error | null = null
      let timer: NodeJS.Timeout | undefined
      let closeFallback: NodeJS.Timeout | undefined

      const cleanup = (): void => {
        if (timer) clearTimeout(timer)
        if (closeFallback) clearTimeout(closeFallback)
        signal?.removeEventListener('abort', onAbort)
        child.removeListener('close', onClose)
        child.removeListener('error', onError)
      }
      const finalize = (status: WorkspaceCheckStatus, reason: string | null, error: string | null): void => {
        if (finished) return
        finished = true
        cleanup()
        const durationMs = Math.max(0, Math.round(performance.now() - started))
        resolve(
          Object.freeze({
            ...decided,
            status,
            exitCode: closeInfo?.code ?? null,
            signal: closeInfo?.signal ?? null,
            durationMs,
            stdout: stdout.text(),
            stderr: stderr.text(),
            stdoutTruncated: stdout.truncated,
            stderrTruncated: stderr.truncated,
            truncated: stdout.truncated || stderr.truncated,
            closeObserved: closeInfo !== null,
            reason,
            error,
          }),
        )
      }
      const afterClose = async (): Promise<void> => {
        const closed = closeInfo
        if (!closed || finished) return
        if (killPromise) await killPromise
        if (finished) return
        if (spawnError) return finalize('spawn-error', 'spawn-error', spawnError.message)
        if (killReason === 'timeout') return finalize('timeout', 'timeout', null)
        if (killReason === 'cancelled') return finalize('cancelled', 'cancelled', null)
        if (closed.code === 0) return finalize('passed', null, null)
        return finalize('failed', closed.code === null ? 'terminated-by-signal' : 'nonzero-exit', null)
      }
      const forceKill = (reason: 'timeout' | 'cancelled'): void => {
        if (finished || killReason) return
        killReason = reason
        killPromise = terminateProcessTree(child).catch(() => {})
        closeFallback = setTimeout(() => {
          // The tree-kill helper and child close are both expected to finish. Never hang forever
          // if the OS refuses to deliver close; report closeObserved:false truthfully.
          if (finished) return
          try {
            child.stdout?.destroy()
            child.stderr?.destroy()
            child.kill('SIGKILL')
          } catch {
            // Best effort only.
          }
          finalize(reason, reason, 'child close was not observed before the safety deadline')
        }, CLOSE_FALLBACK_MS)
        closeFallback.unref?.()
      }
      const onAbort = (): void => forceKill('cancelled')
      const onError = (error: Error): void => {
        spawnError = error
        if (!child.pid) finalize('spawn-error', 'spawn-error', error.message)
      }
      const onClose = (code: number | null, signalName: NodeJS.Signals | null): void => {
        closeInfo = { code, signal: signalName }
        void afterClose()
      }

      child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk))
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))
      child.once('error', onError)
      child.once('close', onClose)
      timer = setTimeout(() => forceKill('timeout'), timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
  }

  return Object.freeze({
    workspace: workspaceReal,
    catalog: () => catalog,
    approvalRequestFor,
    run,
  })
}
