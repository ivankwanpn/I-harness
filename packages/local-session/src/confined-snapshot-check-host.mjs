import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { openGitProposal, newProposalBinding } from '@ih-neo/git-workspace'
import { SHELL_COMMAND_LIMITS } from '@ih-neo/proposal-verifier'
import {
  CONFINED_SNAPSHOT_CHECK_KIND,
  CONFINED_SNAPSHOT_CHECK_POLICY,
  runConfinedSnapshotCheck,
} from './confined-snapshot-check.mjs'
import {
  CONFINED_SNAPSHOT_COMMAND_POLICY,
  confinedSnapshotCommandPolicyDigest,
  runConfinedSnapshotCommand,
} from './confined-snapshot-command.mjs'

/** Distinct model-facing name. It is never an alias of run_workspace_check. */
export const CONFINED_SNAPSHOT_CHECK_TOOL_NAME = 'run_confined_snapshot_check'
/** Distinct model-facing name for operator-authored fixed shell commands. */
export const CONFINED_SNAPSHOT_COMMAND_TOOL_NAME = 'run_confined_snapshot_command'
/** Operator-only environment variable naming a trusted JSON configuration file. */
export const CONFINED_SNAPSHOT_CHECK_CONFIG_ENV = 'IH_NEO_CONFINED_SNAPSHOT_CHECK_CONFIG'
export const CONFINED_SNAPSHOT_CHECK_WARNING =
  'CONFINED: This check runs only the files of the operator-pinned committed snapshot inside the isolated read-only guest. It cannot read or modify the host workspace and never falls back to the unconfined workspace check.'
export const CONFINED_SNAPSHOT_COMMAND_WARNING =
  'CONFINED: This command runs only an operator-authored catalog entry inside the isolated read-only guest with stdin closed. It cannot read or modify the host workspace and never falls back to an unconfined shell.'

const SHA256 = /^[0-9a-f]{64}$/
const REVISION = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const REGULAR_FILE_ENTRY = /^(?!\/)(?![A-Za-z]:)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*(?:^|\/)node_modules(?:\/|$)).+\.mjs$/
const RECORD = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = (value) => typeof value === 'string' && value.isWellFormed() && value.trim().length > 0
const onlyKeys = (value, keys, label) => {
  if (!RECORD(value)) throw new TypeError(`${label} must be an object.`)
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new TypeError(`${label} contains unsupported field "${key}".`)
}

function validateRuntime(value) {
  onlyKeys(value, ['node', 'sha256', 'distribution'], 'confinedSnapshotChecks.runtime')
  const guestNode = typeof value.node === 'string' && value.node.startsWith('/')
  const wslUncNode = typeof value.node === 'string' && /^\\\\wsl(?:\.localhost|\$)\\[^\\]+\\/i.test(value.node)
  // Windows validates the host file and its pinned digest before wslpath
  // maps it into the guest. A Linux binary can be installed on a local drive.
  const driveNode = process.platform === 'win32' && typeof value.node === 'string' && /^[a-z]:[\\/]/i.test(value.node)
  if ((!guestNode && !wslUncNode && !driveNode) || /[\u0000-\u001f\u007f]/u.test(value.node))
    throw new TypeError('confinedSnapshotChecks.runtime.node must be an absolute path to the Linux Node binary.')
  if (typeof value.sha256 !== 'string' || !SHA256.test(value.sha256))
    throw new TypeError('confinedSnapshotChecks.runtime.sha256 must be a lowercase SHA-256 digest.')
  if (
    value.distribution !== undefined &&
    (typeof value.distribution !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value.distribution))
  )
    throw new TypeError('confinedSnapshotChecks.runtime.distribution is invalid.')
  if (process.platform === 'win32' && value.distribution === undefined)
    throw new TypeError('confinedSnapshotChecks.runtime.distribution is required on Windows/WSL2.')
  return Object.freeze({ node: value.node, sha256: value.sha256, ...(value.distribution !== undefined && { distribution: value.distribution }) })
}

function validateSource(value) {
  onlyKeys(value, ['kind', 'revision'], 'confinedSnapshotChecks.source')
  if (value.kind !== 'git-committed-revision') throw new TypeError('confinedSnapshotChecks.source.kind must be git-committed-revision.')
  if (typeof value.revision !== 'string' || !REVISION.test(value.revision))
    throw new TypeError('confinedSnapshotChecks.source.revision must be a fixed committed Git revision.')
  return Object.freeze({ kind: 'git-committed-revision', revision: value.revision })
}

function validateChecks(value, source, allowEmpty = false) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.length > 64)
    throw new TypeError('confinedSnapshotChecks.checks must contain 1 to 64 operator-authored entries.')
  const seen = new Set()
  return Object.freeze(
    value.map((check, index) => {
      onlyKeys(check, ['id', 'title', 'entry', 'description', 'sourceKind', 'timeoutMs'], `confinedSnapshotChecks.checks[${index}]`)
      if (typeof check.id !== 'string' || !ID.test(check.id) || seen.has(check.id))
        throw new TypeError('confinedSnapshotChecks check ids must be unique safe identifiers.')
      seen.add(check.id)
      if (!nonEmpty(check.title)) throw new TypeError('confinedSnapshotChecks check title must be non-empty text.')
      if (typeof check.entry !== 'string' || !REGULAR_FILE_ENTRY.test(check.entry) || check.entry.split('/').some((part) => !part || part === '.' || part === '..'))
        throw new TypeError('confinedSnapshotChecks check entry must be a safe repository-relative .mjs path.')
      if (check.description !== undefined && !nonEmpty(check.description))
        throw new TypeError('confinedSnapshotChecks check description must be non-empty text when supplied.')
      if (check.sourceKind !== undefined && check.sourceKind !== source.kind)
        throw new TypeError('confinedSnapshotChecks check sourceKind must match the pinned source kind.')
      if (check.timeoutMs !== undefined && (!Number.isSafeInteger(check.timeoutMs) || check.timeoutMs < 1 || check.timeoutMs > 600000))
        throw new TypeError('confinedSnapshotChecks check timeoutMs must be an integer between 1 and 600000.')
      return Object.freeze({
        id: check.id,
        title: check.title,
        entry: check.entry,
        ...(check.description !== undefined && { description: check.description }),
        sourceKind: source.kind,
        ...(check.timeoutMs !== undefined && { timeoutMs: check.timeoutMs }),
      })
    }),
  )
}

function validateCommands(value) {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value) || value.length === 0 || value.length > 64)
    throw new TypeError('confinedSnapshotChecks.commands must contain 1 to 64 operator-authored entries.')
  const seen = new Set()
  return Object.freeze(
    value.map((entry, index) => {
      onlyKeys(entry, ['id', 'title', 'command', 'timeoutMs'], `confinedSnapshotChecks.commands[${index}]`)
      if (typeof entry.id !== 'string' || !ID.test(entry.id) || seen.has(entry.id))
        throw new TypeError('confinedSnapshotChecks command ids must be unique safe identifiers.')
      seen.add(entry.id)
      if (!nonEmpty(entry.title))
        throw new TypeError('confinedSnapshotChecks command title must be non-empty text.')
      if (
        typeof entry.command !== 'string' ||
        !entry.command.isWellFormed() ||
        entry.command.trim().length === 0 ||
        entry.command.includes('\0') ||
        Buffer.byteLength(entry.command) > SHELL_COMMAND_LIMITS.commandBytes
      )
        throw new TypeError('confinedSnapshotChecks command must be fixed non-empty UTF-8 sh text within the command byte limit.')
      if (
        entry.timeoutMs !== undefined &&
        (!Number.isSafeInteger(entry.timeoutMs) || entry.timeoutMs < 1 || entry.timeoutMs > 600000)
      )
        throw new TypeError('confinedSnapshotChecks command timeoutMs must be an integer between 1 and 600000.')
      return Object.freeze({
        id: entry.id,
        title: entry.title,
        command: entry.command,
        ...(entry.timeoutMs !== undefined && { timeoutMs: entry.timeoutMs }),
      })
    }),
  )
}

/** Validate the complete operator file. Unknown fields, model-controlled argv/env/path are refused. */
export function normalizeConfinedSnapshotCheckConfig(raw) {
  onlyKeys(raw, ['version', 'runtime', 'source', 'checks', 'commands', 'archiveDirectory', 'roles'], 'confinedSnapshotCheck operator config')
  if (raw.version !== 1) throw new TypeError('confinedSnapshotCheck operator config version must be 1.')
  const runtime = validateRuntime(raw.runtime)
  const source = validateSource(raw.source)
  const commands = validateCommands(raw.commands)
  const catalog = validateChecks(raw.checks ?? (commands.length ? [] : undefined), source, commands.length > 0)
  if (commands.some((entry) => catalog.some((check) => check.id === entry.id)))
    throw new TypeError('confinedSnapshotChecks command ids must not collide with check ids.')
  if (typeof raw.archiveDirectory !== 'string' || !path.isAbsolute(raw.archiveDirectory) || /[\u0000-\u001f\u007f]/u.test(raw.archiveDirectory))
    throw new TypeError('confinedSnapshotCheck operator config archiveDirectory must be an absolute host scratch path.')
  const roles = raw.roles ?? []
  if (!Array.isArray(roles) || roles.some((role) => !nonEmpty(role)))
    throw new TypeError('confinedSnapshotCheck operator config roles must be role names.')
  return Object.freeze({ runtime, source, catalog, commands, archiveDirectory: raw.archiveDirectory, roles: Object.freeze([...new Set(roles)]) })
}

/** Read the operator-only startup file. Absence disables the feature; an unreadable configured file fails closed. */
export function loadConfinedSnapshotCheckOperatorConfig({ env = process.env, readFile = readFileSync } = {}) {
  const file = env?.[CONFINED_SNAPSHOT_CHECK_CONFIG_ENV]
  if (file === undefined || file === '') return undefined
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new TypeError(`${CONFINED_SNAPSHOT_CHECK_CONFIG_ENV} must be an absolute operator file path.`)
  let parsed
  try {
    parsed = JSON.parse(readFile(file, 'utf8'))
  } catch {
    throw Object.assign(new Error('The confined snapshot check operator config is unreadable or not JSON.'), { code: 'CONFINED_SNAPSHOT_CHECK_CONFIG_INVALID' })
  }
  return normalizeConfinedSnapshotCheckConfig(parsed)
}

/**
 * Operator startup runtime. It captures a real immutable TestSource from the fixed committed Git revision
 * once, and exposes only a catalog lookup to the model adapter. Mutable host workspaces are never captured.
 */
export async function createConfinedSnapshotCheckRuntime(options) {
  onlyKeys(options, ['workspace', 'archiveDirectory', 'runtime', 'source', 'checks', 'commands', 'runSnapshotCheck', 'runSnapshotCommand'], 'confinedSnapshotCheck runtime options')
  if (typeof options.workspace !== 'string' || !path.isAbsolute(options.workspace)) throw new TypeError('confinedSnapshotChecks workspace must be absolute.')
  const runtime = validateRuntime(options.runtime)
  const source = validateSource(options.source)
  const commands = validateCommands(options.commands)
  const catalog = validateChecks(options.checks ?? (commands.length ? [] : undefined), source, commands.length > 0)
  if (commands.some((entry) => catalog.some((check) => check.id === entry.id)))
    throw new TypeError('confinedSnapshotChecks command ids must not collide with check ids.')
  if (typeof options.archiveDirectory !== 'string' || !path.isAbsolute(options.archiveDirectory) || /[\u0000-\u001f\u007f]/u.test(options.archiveDirectory))
    throw new TypeError('confinedSnapshotChecks archiveDirectory must be absolute.')
  const runSnapshot = options.runSnapshotCheck ?? runConfinedSnapshotCheck
  if (typeof runSnapshot !== 'function') throw new TypeError('runSnapshotCheck must be a function.')
  const runCommandSnapshot = options.runSnapshotCommand ?? runConfinedSnapshotCommand
  if (typeof runCommandSnapshot !== 'function') throw new TypeError('runSnapshotCommand must be a function.')
  await mkdir(options.archiveDirectory, { recursive: true })
  const workspace = await realpath(options.workspace)
  const controller = new AbortController()
  const binding = await newProposalBinding(workspace)
  const proposal = await openGitProposal(workspace, binding)
  const captured = await proposal.contentSource(controller.signal, source.revision)
  if (captured.revision !== source.revision) throw new TypeError('Captured source revision does not match the operator pin.')
  if (captured.unsupported?.size || captured.skippedNames) throw new TypeError('Captured source contains unsupported entries.')
  const entries = Object.freeze(catalog.map((entry) => Object.freeze({ ...entry, revision: source.revision })))
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const byCatalogId = new Map(catalog.map((entry) => [entry.id, entry]))
  const commandEntries = Object.freeze(commands.map((entry) => Object.freeze({ ...entry })))
  const byCommandId = new Map(commandEntries.map((entry) => [entry.id, entry]))
  const commandTarget = (distribution) =>
    distribution === undefined ? Object.freeze({ platform: 'linux' }) : Object.freeze({ platform: 'wsl2', distribution })

  function approvalRequestFor(checkId) {
    const entry = typeof checkId === 'string' ? byCatalogId.get(checkId) : undefined
    if (!entry) return null
    return Object.freeze({
      checkId: entry.id,
      title: entry.title,
      ...(entry.description !== undefined && { description: entry.description }),
      entry: entry.entry,
      sourceKind: source.kind,
      revision: source.revision,
      confinement: CONFINED_SNAPSHOT_CHECK_POLICY,
      runtime: Object.freeze({ node: runtime.node, sha256: runtime.sha256, ...(runtime.distribution !== undefined && { distribution: runtime.distribution }) }),
      ...(entry.timeoutMs !== undefined && { timeoutMs: entry.timeoutMs }),
      unconfined: false,
      warning: CONFINED_SNAPSHOT_CHECK_WARNING,
    })
  }

  /** @param {string} checkId @param {{signal?: AbortSignal}} [options] */
  async function run(checkId, { signal } = {}) {
    const entry = typeof checkId === 'string' ? byId.get(checkId) : undefined
    if (!entry) throw Object.assign(new Error('Unknown confined snapshot check catalog id.'), { code: 'INVALID_CONFINED_SNAPSHOT_CHECK_ARGUMENT' })
    const { entry: scriptEntry, timeoutMs } = entry
    const receipt = await runSnapshot(
      {
        operationId: `confined-snapshot-check:${checkId}`,
        revision: source.revision,
        entry: scriptEntry,
        ...(timeoutMs !== undefined && { timeoutMs }),
        source: captured,
        archiveDirectory: options.archiveDirectory,
        workspace,
        node: runtime.node,
        expectedRuntimeSha256: runtime.sha256,
        ...(runtime.distribution !== undefined && { distribution: runtime.distribution }),
      },
      signal,
    )
    return Object.freeze({ ...receipt, checkId: entry.id, title: entry.title, unconfined: false })
  }

  function commandApprovalRequestFor(commandId) {
    const entry = typeof commandId === 'string' ? byCommandId.get(commandId) : undefined
    if (!entry) return null
    const operationId = `confined-snapshot-command:${entry.id}`
    return Object.freeze({
      commandId: entry.id,
      title: entry.title,
      command: entry.command,
      commandSha256: createHash('sha256').update(entry.command).digest('hex'),
      policyDigest: confinedSnapshotCommandPolicyDigest({
        operationId,
        revision: source.revision,
        command: entry.command,
        expectedRuntimeSha256: runtime.sha256,
        ...(runtime.distribution !== undefined && { distribution: runtime.distribution }),
      }),
      sourceKind: source.kind,
      revision: source.revision,
      confinement: CONFINED_SNAPSHOT_COMMAND_POLICY,
      target: commandTarget(runtime.distribution),
      runtime: Object.freeze({ node: runtime.node, sha256: runtime.sha256, ...(runtime.distribution !== undefined && { distribution: runtime.distribution }) }),
      ...(entry.timeoutMs !== undefined && { timeoutMs: entry.timeoutMs }),
      interactive: false,
      unconfined: false,
      warning: CONFINED_SNAPSHOT_COMMAND_WARNING,
    })
  }

  /** @param {string} commandId @param {{signal?: AbortSignal}} [options] */
  async function runCommand(commandId, { signal } = {}) {
    const entry = typeof commandId === 'string' ? byCommandId.get(commandId) : undefined
    if (!entry) throw Object.assign(new Error('Unknown confined snapshot command catalog id.'), { code: 'INVALID_CONFINED_SNAPSHOT_COMMAND_ARGUMENT' })
    const { timeoutMs } = entry
    const receipt = await runCommandSnapshot(
      {
        operationId: `confined-snapshot-command:${entry.id}`,
        revision: source.revision,
        command: entry.command,
        ...(timeoutMs !== undefined && { timeoutMs }),
        source: captured,
        archiveDirectory: options.archiveDirectory,
        workspace,
        node: runtime.node,
        expectedRuntimeSha256: runtime.sha256,
        ...(runtime.distribution !== undefined && { distribution: runtime.distribution }),
      },
      signal,
    )
    return Object.freeze({ ...receipt, commandId: entry.id, title: entry.title, unconfined: false })
  }

  return Object.freeze({
    kind: 'confined-snapshot-check-runtime',
    enabled: true,
    workspace,
    catalog: () => entries,
    commandCatalog: () => commandEntries,
    approvalRequestFor,
    run,
    commandApprovalRequestFor,
    runCommand,
  })
}

/**
 * Operator-to-host convenience: missing env config returns undefined so no tool is advertised.
 * @param {{env?: NodeJS.ProcessEnv, readFile?: typeof readFileSync, workspace?: string,
 *   runSnapshotCheck?: typeof runConfinedSnapshotCheck,
 *   runSnapshotCommand?: typeof runConfinedSnapshotCommand}} [options]
 */
export async function createConfinedSnapshotCheckRuntimeFromEnv({ env = process.env, readFile = readFileSync, workspace, runSnapshotCheck, runSnapshotCommand } = {}) {
  const config = loadConfinedSnapshotCheckOperatorConfig({ env, readFile })
  if (config === undefined) return undefined
  const runtime = await createConfinedSnapshotCheckRuntime({
    workspace,
    archiveDirectory: config.archiveDirectory,
    runtime: config.runtime,
    source: config.source,
    checks: config.catalog,
    ...(config.commands.length > 0 && { commands: config.commands }),
    ...(runSnapshotCheck !== undefined && { runSnapshotCheck }),
    ...(runSnapshotCommand !== undefined && { runSnapshotCommand }),
  })
  return Object.freeze({ runtime, roles: config.roles })
}
