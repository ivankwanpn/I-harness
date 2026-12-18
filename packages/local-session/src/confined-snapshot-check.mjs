import path from 'node:path'
import { NODE_SCRIPT_LIMITS, runNodeScript } from '@ih-neo/proposal-verifier'
import { exportTestSource } from '@ih-neo/test-artifacts'

/** Distinct from the explicitly unconfined workspace-check preview receipts. */
export const CONFINED_SNAPSHOT_CHECK_KIND = 'confined-snapshot-check-receipt'

/**
 * Fixed confinement policy of a confined snapshot check. The host workspace is never mounted;
 * the only writable location is the guest-private temporary directory.
 */
export const CONFINED_SNAPSHOT_CHECK_POLICY = Object.freeze({
  snapshotSource: 'committed-snapshot-tar',
  workspace: 'read-only',
  hostWorkspaceMounted: false,
  tmp: 'private-writable',
  network: 'isolated',
  stdin: 'closed',
})

const failureCode = (error) =>
  typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,127}$/.test(error.code)
    ? error.code
    : 'CONFINED_SNAPSHOT_CHECK_UNAVAILABLE'

const codedError = (code, message) => Object.assign(new Error(message), { code, publicMessage: message })

/**
 * @typedef {object} ConfinedSnapshotCheckStream
 * @property {boolean} eof
 * @property {number} bytes
 * @property {string} sha256
 * @property {number} retainedBytes
 * @property {string} retainedSha256
 * @property {boolean} truncated
 */
/**
 * @typedef {object} ConfinedSnapshotCheckReceipt
 * @property {'confined-snapshot-check-receipt'} kind
 * @property {{readonly snapshotSource:'committed-snapshot-tar',readonly workspace:'read-only',readonly hostWorkspaceMounted:false,readonly tmp:'private-writable',readonly network:'isolated',readonly stdin:'closed'}} confinement
 * @property {'node:script-v1'} recipe
 * @property {string|null} runId
 * @property {string|null} operationId
 * @property {string|null} revision
 * @property {string|null} entry
 * @property {string|null} sourceSha256
 * @property {number|null} sourceBytes
 * @property {string|null} runtimeSha256
 * @property {{readonly sourceBytes:number,readonly streamBytes:number,readonly memoryBytes:number,readonly swapBytes:number,readonly tasks:number,readonly cpuQuotaPercent:number,readonly tmpBytes:number,readonly heapMiB:number,readonly defaultTimeoutMs:number|null,readonly network:'isolated',readonly workspace:'read-only',readonly stdin:'closed'}} limits
 * @property {number|null} timeoutMs
 * @property {boolean} launched
 * @property {boolean} stopRequested
 * @property {number|null} exitCode
 * @property {{code:number|null,signal:string|null}|null} transportExit
 * @property {'passed'|'failed'|'stopped'|'incomplete'|'unconfirmed'} verdict
 * @property {string} terminalReason
 * @property {boolean} treeDrained
 * @property {{stdout:ConfinedSnapshotCheckStream,stderr:ConfinedSnapshotCheckStream}|null} streams
 * @property {number} [elapsedMs]
 * @property {{runtimeSha256:string,platform:'linux',arch:string,version:string,modules:string,libc:'glibc'|'musl'|'unknown'}} [runtimeProfile]
 * @property {string} [diagnostic]
 * @property {string} [diagnosticMessage]
 */
/**
 * Run one committed, operator-selected Node check from a source snapshot tar in the existing
 * proposal-verifier confined read-only guest. The adapter only exports the captured TestSource and
 * maps the verifier's observed receipt; it never mounts or reads the mutable host workspace.
 *
 * @param {{operationId:string,revision:string,entry:string,source:import('@ih-neo/test-artifacts').TestSource,archiveDirectory:string,workspace:string,node:string,expectedRuntimeSha256:string,distribution?:string,timeoutMs?:number}} input
 * @param {AbortSignal} [signal]
 * @param {(event: unknown) => void} [onEvent]
 * @returns {Promise<ConfinedSnapshotCheckReceipt>}
 */
export async function runConfinedSnapshotCheck(input, signal = new AbortController().signal, onEvent) {
  const valid = input !== null && typeof input === 'object' && !Array.isArray(input)
  const text = (value) => (typeof value === 'string' ? value : null)
  const identity = {
    operationId: valid ? text(input.operationId) : null,
    revision: valid ? text(input.revision) : null,
    entry: valid ? text(input.entry) : null,
  }
  let archiveIdentity = { sourceSha256: null, sourceBytes: null }
  /** @returns {ConfinedSnapshotCheckReceipt} */
  const refused = (error) => {
    const aborted = signal?.aborted === true
    return Object.freeze({
      kind: CONFINED_SNAPSHOT_CHECK_KIND,
      confinement: CONFINED_SNAPSHOT_CHECK_POLICY,
      recipe: 'node:script-v1',
      ...identity,
      ...archiveIdentity,
      runtimeSha256: null,
      limits: NODE_SCRIPT_LIMITS,
      timeoutMs: null,
      launched: false,
      stopRequested: aborted,
      exitCode: null,
      transportExit: null,
      verdict: aborted ? 'stopped' : 'unconfirmed',
      terminalReason: aborted ? 'stopped-before-start' : 'not-launched',
      treeDrained: false,
      streams: null,
      ...(!aborted && { diagnostic: failureCode(error) }),
      ...(!aborted && typeof error?.publicMessage === 'string' && { diagnosticMessage: error.publicMessage }),
    })
  }
  if (signal?.aborted) return refused(null)
  if (!valid) return refused(codedError('CONFINED_SNAPSHOT_CHECK_PLAN_INVALID', 'A confined snapshot check plan must be an object.'))
  try {
    const { source, archiveDirectory, ...plan } = input
    if (typeof archiveDirectory !== 'string' || !archiveDirectory || /[\u0000-\u001f\u007f]/u.test(archiveDirectory) || !path.isAbsolute(archiveDirectory))
      throw codedError(
        'CONFINED_SNAPSHOT_CHECK_PLAN_INVALID',
        'archiveDirectory must be an absolute host scratch directory for the exported snapshot tar.',
      )
    if (source === null || typeof source !== 'object' || source.revision !== plan.revision)
      throw codedError(
        'CONFINED_SNAPSHOT_SOURCE_MISMATCH',
        'The captured source snapshot must belong to the selected revision.',
      )
    const artifact = await exportTestSource({
      source,
      directory: archiveDirectory,
      signal,
      maxBytes: NODE_SCRIPT_LIMITS.sourceBytes,
    })
    signal.throwIfAborted()
    archiveIdentity = { sourceSha256: artifact.sha256, sourceBytes: artifact.bytes }
    const receipt = await runNodeScript(
      { ...plan, source: { file: artifact.file, sha256: artifact.sha256, bytes: artifact.bytes } },
      signal,
      onEvent,
    )
    return Object.freeze({
      kind: CONFINED_SNAPSHOT_CHECK_KIND,
      confinement: CONFINED_SNAPSHOT_CHECK_POLICY,
      ...receipt,
    })
  } catch (error) {
    return refused(error)
  }
}
