import { createHash } from 'node:crypto'
import path from 'node:path'
import {
  NODE_SCRIPT_LIMITS,
  SHELL_COMMAND_LIMITS,
  runShellCommand,
} from '@ih-neo/proposal-verifier'
import { exportTestSource } from '@ih-neo/test-artifacts'

/** Distinct from restricted Node-script checks and from unconfined workspace commands. */
export const CONFINED_SNAPSHOT_COMMAND_KIND = 'confined-snapshot-command-receipt'

/**
 * Fixed policy of the shell:command-v1 recipe as used here. The only command executed is the
 * operator-authored catalog entry selected by id; stdin is always closed.
 */
export const CONFINED_SNAPSHOT_COMMAND_POLICY = Object.freeze({
  snapshotSource: 'committed-snapshot-tar',
  commandSource: 'operator-fixed-catalog',
  workspace: 'read-only',
  hostWorkspaceMounted: false,
  tmp: 'private-writable',
  network: 'isolated',
  stdin: 'closed',
})

const REFUSAL_LIMITS = Object.freeze({ ...SHELL_COMMAND_LIMITS, stdin: 'closed' })
const INPUT_KEYS = Object.freeze([
  'operationId',
  'revision',
  'command',
  'source',
  'archiveDirectory',
  'workspace',
  'node',
  'expectedRuntimeSha256',
  'distribution',
  'timeoutMs',
])
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const codedError = (code, message) => Object.assign(new Error(message), { code, publicMessage: message })
const failureCode = (error) =>
  typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,127}$/.test(error.code)
    ? error.code
    : 'CONFINED_SNAPSHOT_COMMAND_UNAVAILABLE'

/** Select the target exactly as runShellCommand expects it; never silently choose another distro. */
function commandTarget(distribution) {
  return distribution === undefined
    ? Object.freeze({ platform: 'linux' })
    : Object.freeze({ platform: 'wsl2', distribution })
}

/**
 * Digest binding the actual shell plan to this fixed confinement policy. The host exposes the
 * same value in its approval request and passes it to runShellCommand as policyDigest.
 */
export function confinedSnapshotCommandPolicyDigest(input) {
  const { operationId, revision, command, expectedRuntimeSha256, distribution } = input ?? {}
  if (
    typeof operationId !== 'string' ||
    typeof revision !== 'string' ||
    typeof command !== 'string' ||
    typeof expectedRuntimeSha256 !== 'string' ||
    (distribution !== undefined && typeof distribution !== 'string')
  )
    throw new TypeError('A confined snapshot command policy digest requires command plan fields.')
  return sha256(
    JSON.stringify([
      'confined-snapshot-command-policy/v1',
      CONFINED_SNAPSHOT_COMMAND_POLICY,
      commandTarget(distribution),
      operationId,
      revision,
      expectedRuntimeSha256,
      sha256(command),
    ]),
  )
}

/**
 * Run ONE fixed operator-authored sh command through the existing shell:command-v1 supervisor.
 * This adapter adds no sandbox and changes no runShellCommand semantics: it only exports the
 * captured TestSource, derives target/policyDigest, closes stdin and attaches the frozen policy.
 * The full runShellCommand receipt fields are preserved verbatim.
 *
 * @param {{operationId:string,revision:string,command:string,source:import('@ih-neo/test-artifacts').TestSource,archiveDirectory:string,workspace:string,node:string,expectedRuntimeSha256:string,distribution?:string,timeoutMs?:number}} input
 * @param {AbortSignal} [signal]
 * @param {(event: import('@ih-neo/proposal-verifier').ShellCommandEvent) => void} [onEvent]
 * @returns {Promise<import('@ih-neo/proposal-verifier').ShellCommandReceipt & {kind:string,confinement:typeof CONFINED_SNAPSHOT_COMMAND_POLICY}>}
 */
export async function runConfinedSnapshotCommand(
  input,
  signal = new AbortController().signal,
  onEvent,
) {
  const valid = input !== null && typeof input === 'object' && !Array.isArray(input)
  const text = (value) => (typeof value === 'string' ? value : null)
  const identity = {
    operationId: valid ? text(input.operationId) : null,
    revision: valid ? text(input.revision) : null,
  }
  const commandSha256 = valid && typeof input.command === 'string' ? sha256(input.command) : null
  let archiveIdentity = { sourceSha256: null, sourceBytes: null }
  let policyDigest = null
  const refused = (error) => {
    const aborted = signal?.aborted === true
    return Object.freeze({
      kind: CONFINED_SNAPSHOT_COMMAND_KIND,
      confinement: CONFINED_SNAPSHOT_COMMAND_POLICY,
      recipe: 'shell:command-v1',
      ...identity,
      ...archiveIdentity,
      commandSha256,
      policyDigest,
      interactive: false,
      runtimeSha256: null,
      limits: REFUSAL_LIMITS,
      timeoutMs:
        valid && Number.isSafeInteger(input.timeoutMs) && input.timeoutMs > 0
          ? input.timeoutMs
          : null,
      launched: false,
      stopRequested: aborted,
      exitCode: null,
      transportExit: null,
      verdict: aborted ? 'stopped' : 'unconfirmed',
      terminalReason: aborted ? 'stopped-before-start' : 'not-launched',
      treeDrained: false,
      streams: null,
      ...(!aborted && { diagnostic: failureCode(error) }),
      ...(!aborted &&
        typeof error?.publicMessage === 'string' && { diagnosticMessage: error.publicMessage }),
    })
  }
  if (signal?.aborted) return refused(null)
  if (!valid || Object.keys(input).some((key) => !INPUT_KEYS.includes(key)))
    return refused(
      codedError(
        'CONFINED_SNAPSHOT_COMMAND_PLAN_INVALID',
        'A confined snapshot command plan may contain only operator-selected plan fields.',
      ),
    )
  try {
    const { source, archiveDirectory, distribution } = input
    if (
      typeof archiveDirectory !== 'string' ||
      !archiveDirectory ||
      /[\u0000-\u001f\u007f]/u.test(archiveDirectory) ||
      !path.isAbsolute(archiveDirectory)
    )
      throw codedError(
        'CONFINED_SNAPSHOT_COMMAND_PLAN_INVALID',
        'archiveDirectory must be an absolute host scratch directory for the exported snapshot tar.',
      )
    if (source === null || typeof source !== 'object' || source.revision !== input.revision)
      throw codedError(
        'CONFINED_SNAPSHOT_SOURCE_MISMATCH',
        'The captured source snapshot must belong to the selected revision.',
      )
    policyDigest = confinedSnapshotCommandPolicyDigest(input)
    const artifact = await exportTestSource({
      source,
      directory: archiveDirectory,
      signal,
      maxBytes: NODE_SCRIPT_LIMITS.sourceBytes,
    })
    signal.throwIfAborted()
    archiveIdentity = { sourceSha256: artifact.sha256, sourceBytes: artifact.bytes }
    const receipt = await runShellCommand(
      {
        operationId: input.operationId,
        revision: input.revision,
        command: input.command,
        source: { file: artifact.file, sha256: artifact.sha256, bytes: artifact.bytes },
        workspace: input.workspace,
        node: input.node,
        expectedRuntimeSha256: input.expectedRuntimeSha256,
        ...(distribution !== undefined && { distribution }),
        ...(input.timeoutMs !== undefined && { timeoutMs: input.timeoutMs }),
        target: commandTarget(distribution),
        policyDigest,
        interactive: false,
      },
      signal,
      onEvent,
    )
    return Object.freeze({
      ...receipt,
      kind: CONFINED_SNAPSHOT_COMMAND_KIND,
      confinement: CONFINED_SNAPSHOT_COMMAND_POLICY,
    })
  } catch (error) {
    return refused(error)
  }
}
