import { createHash, randomBytes } from 'node:crypto'
import { isVitestRelativePath } from './vitest-path.mjs'
import { bindVitestGuest, vitestError } from './vitest-platform.mjs'
import { runVitestGuest } from './vitest-transport.mjs'

const recipe = 'vitest:run-v1'
const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const integer = (value) => Number.isSafeInteger(value) && value >= 0
const text = (value, length) =>
  typeof value === 'string' && value.length > 0 && value.length <= length && !/[\p{Cc}\p{Cs}]/u.test(value)

/**
 * @typedef {object} VitestRuntimeInput
 * @property {string} node Absolute path to the selected external Linux Node executable.
 * @property {string} [expectedRuntimeSha256] Independently pinned SHA-256 of the selected runtime.
 * @property {string} workspace Absolute path to the selected workspace.
 * @property {string} [distribution] WSL2 distribution name on Windows. Defaults to Ubuntu.
 */
/**
 * @typedef {object} VitestRuntimeProfile
 * @property {string} runtimeSha256
 * @property {'linux'} platform
 * @property {string} arch
 * @property {string} version Node version without the leading v.
 * @property {string} modules Node module ABI number.
 * @property {'glibc'|'musl'|'unknown'} libc
 */
/** @typedef {{file:string,sha256:string,bytes:number}} VitestArchive */
/**
 * A plan and two archive descriptors prepared by the trusted host for a committed operation.
 * The paths to Node, the workspace and archives are host paths. Selected paths use forward slashes.
 * @typedef {object} VitestPlan
 * @property {string} operationId Identity of the committed work.
 * @property {string} revision Full Git object ID.
 * @property {readonly ('glibc'|'musl')[]} [allowedLibc] Known libc families allowed by required packages.
 * @property {VitestArchive} source
 * @property {VitestArchive} dependencies
 * @property {string} packageDir Repository-relative package directory. Use "." for the root.
 * @property {string} script Selected package script name.
 * @property {string} entry Repository-relative installed Vitest entry path.
 * @property {string} vitestVersion Expected installed Vitest version.
 * @property {string} [config] Repository-relative configuration path.
 * @property {readonly string[]} projects Literal project names.
 * @property {readonly string[]} filters Package-relative file filters.
 * @property {number} [timeoutMs] Positive duration in milliseconds. Omit to run without a wall-clock deadline.
 */
/** @typedef {VitestRuntimeInput & VitestPlan} VitestVerificationInput */
/** @typedef {'launched'|'output'|'draining'} VitestVerificationStage */
/** @typedef {'passed'|'failed'|'no-tests'|'unconfirmed'|'stopped'|'incomplete'} VitestVerificationVerdict */
/** @typedef {{eof:boolean,bytes:number,sha256:string}} VitestVerificationStream */
/** @typedef {'valid'|'missing'|'invalid'|'not-collected'} VitestReportStatus */
/**
 * @typedef {object} VitestVerificationFailure
 * @property {'test'|'suite'|'process'} [level] Scope of the framework or process diagnostic.
 * @property {string} name
 * @property {string} message
 * @property {string} [file] Canonical repository-relative source path.
 * @property {number} [line] One-based source line supplied with the file when available.
 * @property {number} [column] One-based source column supplied with the line when available.
 */
/**
 * @typedef {object} VitestVerificationSummary
 * @property {boolean} success
 * @property {string} version
 * @property {{tests:number,passed:number,failed:number,cancelled:number,skipped:number,todo:number}} counts
 * @property {{files:number,tests:number,passed:number}} registered
 */
/**
 * @typedef {object} VitestVerification
 * @property {string} runId
 * @property {string} operationId
 * @property {string} revision
 * @property {'vitest:run-v1'} recipe
 * @property {string} runtimeSha256
 * @property {VitestRuntimeProfile} [runtimeProfile]
 * @property {('glibc'|'musl')[]} [allowedLibc]
 * @property {string} sourceSha256
 * @property {string} dependencySha256
 * @property {string} packageDir
 * @property {string} script
 * @property {string} entry
 * @property {string} vitestVersion
 * @property {string|null} config
 * @property {string[]} projects
 * @property {string[]} filters
 * @property {number|null} timeoutMs
 * @property {boolean} launched
 * @property {{code:number|null,signal:NodeJS.Signals|null}} transportExit Native launcher exit.
 * @property {boolean} stopRequested
 * @property {VitestVerificationVerdict} verdict
 * @property {string} terminalReason
 * @property {number|null} exitCode Test process exit observed by the guest.
 * @property {boolean} treeDrained
 * @property {{stdout:VitestVerificationStream,stderr:VitestVerificationStream}|null} streams
 * @property {VitestVerificationSummary|null} summary
 * @property {VitestReportStatus} reportStatus
 * @property {VitestVerificationFailure[]} failures
 * @property {string[]} outputPreview
 * @property {string} stderrPreview
 * @property {number} [elapsedMs]
 * @property {string} [diagnostic]
 */

function selectedPath(value) {
  return isVitestRelativePath(value) && !/^[\s-]/u.test(value)
}

export const VITEST_ARCHIVE_LIMITS = Object.freeze({
  sourceBytes: 256 * 1024 ** 2,
  dependencyBytes: 2 * 1024 ** 3,
})
/** @param {string} version */
export function supportsVitestVersion(version) {
  if (!text(version, 128)) return false
  const m = /^(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})(?:[-+][0-9A-Za-z.+-]+)?$/.exec(
    version,
  )
  return !!m && (Number(m[1]) >= 4 || (Number(m[1]) === 3 && Number(m[2]) === 2))
}
const invalid = (field) =>
  vitestError('VERIFY_PLAN_INVALID', 'Invalid Vitest verification field: ' + field + '.')

function snapshotRuntime(input) {
  const { node, workspace, distribution, expectedRuntimeSha256 } = input ?? {}
  if (expectedRuntimeSha256 !== undefined && !digest(expectedRuntimeSha256))
    throw invalid('expectedRuntimeSha256')
  if (distribution !== undefined && !text(distribution, 64)) throw invalid('distribution')
  return { node, workspace, distribution, expectedRuntimeSha256 }
}

function snapshotPlan(input) {
  if (!input || !text(input.operationId, 1024)) throw invalid('operationId')
  if (!text(input.revision, 64) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(input.revision))
    throw invalid('revision')
  const runtime = snapshotRuntime(input)
  if (
    input.packageDir !== '.' &&
    (!selectedPath(input.packageDir) || input.packageDir.split('/').includes('node_modules'))
  )
    throw invalid('packageDir')
  if (!text(input.script, 512) || !input.script.trim()) throw invalid('script')
  if (!selectedPath(input.entry)) throw invalid('entry')
  if (!supportsVitestVersion(input.vitestVersion)) throw invalid('vitestVersion')
  if (input.config !== undefined && !selectedPath(input.config)) throw invalid('config')
  if (input.timeoutMs !== undefined && (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0))
    throw invalid('timeoutMs')

  const archive = (field, maxBytes) => {
    const descriptor = input[field]
    if (
      !descriptor ||
      !text(descriptor.file, 4096) ||
      !digest(descriptor.sha256) ||
      !integer(descriptor.bytes) ||
      descriptor.bytes < 1024 ||
      descriptor.bytes > maxBytes ||
      descriptor.bytes % 512
    )
      throw invalid(field)
    return { file: descriptor.file, sha256: descriptor.sha256, bytes: descriptor.bytes }
  }
  const selections = (field, valid) => {
    if (!Array.isArray(input[field])) throw invalid(field)
    const values = Array.from(input[field])
    if (!values.every(valid)) throw invalid(field)
    return values
  }
  return {
    operationId: input.operationId,
    revision: input.revision,
    ...runtime,
    ...(input.allowedLibc !== undefined && {
      allowedLibc: selections('allowedLibc', (libc) => libc === 'glibc' || libc === 'musl'),
    }),
    source: archive('source', VITEST_ARCHIVE_LIMITS.sourceBytes),
    dependencies: archive('dependencies', VITEST_ARCHIVE_LIMITS.dependencyBytes),
    packageDir: input.packageDir,
    script: input.script,
    entry: input.entry,
    vitestVersion: input.vitestVersion,
    config: input.config,
    projects: selections(
      'projects',
      (name) =>
        text(name, 512) &&
        !name.startsWith('-') &&
        name.trim() === name &&
        /^[\p{L}\p{M}\p{N}_@./:+ -]+$/u.test(name),
    ),
    filters: selections('filters', (filter) => text(filter, 512) && selectedPath(filter.replace(/\/$/, ''))),
    timeoutMs: input.timeoutMs,
  }
}

function completeTestStreams(streams) {
  return ['stdout', 'stderr'].every((key) => {
    const stream = streams?.[key]
    return stream?.eof === true && integer(stream.bytes) && digest(stream.sha256)
  })
}

/** @typedef {Partial<Pick<VitestVerification, 'treeDrained'|'exitCode'|'streams'|'vitestVersion'|'summary'|'reportStatus'>> & {reason?:string}} VitestRunObservation */
/**
 * Derive a verdict from observed guest facts and whether the owner requested a stop.
 * This function performs no I/O and leaves the observation untouched. The caller supplies the
 * guest's `reason` (available as `terminalReason` on the public receipt).
 * @param {VitestRunObservation} observed
 * @param {boolean} stopRequested
 * @returns {VitestVerificationVerdict}
 */
export function judgeVitestRun(observed, stopRequested) {
  if (observed.treeDrained !== true) return 'unconfirmed'
  if (observed.reason === 'stopped-before-start') return 'stopped'
  if (observed.reason === 'timeout' && observed.exitCode === null) return 'incomplete'
  if (!Number.isSafeInteger(observed.exitCode) || !completeTestStreams(observed.streams)) return 'unconfirmed'
  if (stopRequested || observed.reason === 'stopped') return 'stopped'
  if (observed.reason === 'timeout' || observed.reason === 'output-limit') return 'incomplete'
  if (observed.reason !== 'natural-exit') return 'unconfirmed'
  if (observed.exitCode !== 0) return 'failed'

  const summary = observed.summary
  const counts = summary?.counts
  const registered = summary?.registered
  if (
    observed.reportStatus !== 'valid' ||
    typeof summary?.success !== 'boolean' ||
    typeof summary.version !== 'string' ||
    summary.version !== observed.vitestVersion ||
    !['tests', 'passed', 'failed', 'cancelled', 'skipped', 'todo'].every((key) => integer(counts?.[key])) ||
    counts.passed + counts.failed + counts.cancelled + counts.skipped + counts.todo !== counts.tests ||
    !integer(registered?.files) ||
    registered.tests !== counts.passed + counts.failed ||
    registered.passed !== counts.passed ||
    registered.files > registered.tests ||
    (registered.files === 0) !== (registered.tests === 0)
  )
    return 'unconfirmed'
  if (!summary.success || counts.failed || counts.cancelled) return 'failed'
  return registered.passed ? 'passed' : 'no-tests'
}

/**
 * Inspect only the selected Node runtime. No project or dependency image enters the probe.
 * After spawn, even cancellation waits for the scoped guest to close.
 * @param {VitestRuntimeInput} input
 * @param {AbortSignal} signal
 * @returns {Promise<VitestRuntimeProfile>}
 */
export async function probeVitestRuntime(input, signal) {
  signal.throwIfAborted()
  const binding = await bindVitestGuest(snapshotRuntime(input), signal)
  const identity = {
    runId: randomBytes(32).toString('hex'),
    recipe: 'vitest:runtime-v1',
    runtimeSha256: binding.runtimeSha256,
  }
  const { receipt, diagnostic } = await runVitestGuest(binding, identity, null, signal)
  signal.throwIfAborted()
  if (!receipt) throw vitestError(diagnostic, 'The isolated Linux Node runtime could not be verified.')
  return receipt.runtimeProfile
}

/**
 * Run the selected Vitest plan in the package's Linux guest. Validation and binding failures reject
 * with a verifier error. Once the guest is spawned, the promise settles on launcher close with a
 * receipt, including when the owner withdraws admission using the signal.
 * @param {VitestVerificationInput} input
 * @param {AbortSignal} signal
 * @param {(stage: VitestVerificationStage, runId: string) => void} [onStage]
 * @returns {Promise<VitestVerification>}
 */
export async function runVitestVerification(input, signal, onStage) {
  signal.throwIfAborted()
  const plan = snapshotPlan(input)
  const binding = await bindVitestGuest(plan, signal)
  signal.throwIfAborted()
  const guestIdentity = {
    recipe,
    revision: plan.revision,
    runtimeSha256: binding.runtimeSha256,
    packageDir: plan.packageDir,
    script: plan.script,
    entry: plan.entry,
    vitestVersion: plan.vitestVersion,
    config: plan.config ?? null,
    projects: plan.projects,
    filters: plan.filters,
    timeoutMs: plan.timeoutMs ?? null,
    ...(plan.allowedLibc !== undefined && { allowedLibc: plan.allowedLibc }),
  }
  const identity = {
    ...guestIdentity,
    operationId: plan.operationId,
    sourceSha256: plan.source.sha256,
    dependencySha256: plan.dependencies.sha256,
  }
  const runId = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
  const { receipt, exitCode, transportExit, launched, stopRequested, diagnostic } = await runVitestGuest(
    binding,
    { runId, ...guestIdentity },
    {
      source: { ...plan.source, file: binding.sourceFile },
      dependencies: { ...plan.dependencies, file: binding.dependencyFile },
    },
    signal,
    onStage,
  )
  const runtimeProfile =
    launched && receipt?.treeDrained === true && completeTestStreams(receipt.streams)
      ? receipt.runtimeProfile
      : undefined
  return {
    runId,
    ...identity,
    ...(runtimeProfile && { runtimeProfile }),
    launched,
    transportExit,
    stopRequested,
    verdict: receipt ? judgeVitestRun(receipt, stopRequested) : 'unconfirmed',
    terminalReason: receipt?.reason ?? 'unconfirmed',
    exitCode: exitCode ?? null,
    treeDrained: receipt?.treeDrained === true,
    streams: receipt?.streams ?? null,
    summary: receipt?.summary ?? null,
    reportStatus: ['valid', 'missing', 'invalid'].includes(receipt?.reportStatus)
      ? receipt.reportStatus
      : 'not-collected',
    failures: receipt?.failures ?? [],
    outputPreview: receipt?.outputPreview ?? [],
    stderrPreview: receipt?.stderrPreview ?? '',
    ...(integer(receipt?.elapsedMs) && { elapsedMs: receipt.elapsedMs }),
    ...(diagnostic && { diagnostic }),
  }
}
