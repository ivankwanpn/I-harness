// A fixed embedded host supplies an explicit tool list. The Desktop registry
// instead receives the catalog filtered by core for the selected step. Both
// paths execute in QuickJS and re-enter core policy for every host call.
import { readToolContext, renderToolContent } from '@ih-neo/contracts'
import { imageLimits } from '@ih-neo/core'
import { isHostToolCode, PtcHostToolError } from '@ih-neo/ptc-protocol'
import { localFailure } from './resource.mjs'
import { registerPtcApprovalWait } from './ptc-approval-wait.mjs'
import { registryDescription, registryDescriptors } from './ptc-registry.mjs'
import { PTC_ERROR_MESSAGE_LIMIT } from './ptc-runs.mjs'
import { callReceipt, ptcDigest, scriptDigest } from './ptc-call-evidence.mjs'
import { PTC_WAIT_INTERRUPTED } from './ptc-receipts.mjs'
import { decoded } from './tool-guidance.mjs'
import { recoveryFileKey, recoveryOperationKey } from './tool-recovery.mjs'

export const PTC_RUN_RESULT_TYPE = 'ptc/run'
export const PTC_RUN_RESULT_VERSION = 1
/** Upper bound for an explicitly configured active-execution budget (5 minutes). */
const MAX_PTC_TIMEOUT_MS = 300_000

/** Intentionally small defaults. Hosts may lower or raise them within the validated bounds. */
export const DEFAULT_PTC_HOST_CONFIG = Object.freeze({
  maxTimeoutMs: 1500,
  maxConcurrentCalls: 2,
  limits: Object.freeze({
    maxCalls: 6,
    maxFrameBytes: 8192,
    maxOutputBytes: 8192,
    maxStructuredDepth: 8,
    maxStructuredKeys: 64,
    maxStructuredStringLength: 2048,
  }),
  execution: Object.freeze({
    timeoutMs: 750,
    maxScriptBytes: 4096,
    memoryLimitBytes: 8 * 1024 * 1024,
    maxStackSizeBytes: 128 * 1024,
    workerMaxOldGenerationSizeMb: 16,
    workerMaxYoungGenerationSizeMb: 8,
    workerStackSizeMb: 1,
    terminateGraceMs: 500,
  }),
})

const CONFIG_KEYS = ['mode', 'tools', 'writeTools', 'limits', 'execution', 'maxTimeoutMs', 'maxConcurrentCalls']
const LIMIT_KEYS = ['maxCalls', 'maxFrameBytes', 'maxOutputBytes', 'maxStructuredDepth', 'maxStructuredKeys', 'maxStructuredStringLength']
const EXECUTION_KEYS = [
  'timeoutMs',
  'maxScriptBytes',
  'memoryLimitBytes',
  'maxStackSizeBytes',
  'workerMaxOldGenerationSizeMb',
  'workerMaxYoungGenerationSizeMb',
  'workerStackSizeMb',
  'terminateGraceMs',
]
const PTC_NAME = /^[a-z][a-z0-9_]{0,63}$/
const FORBIDDEN_NAMES = new Set(['constructor', 'prototype', '__proto__'])
const MAX_DESCRIPTION_LENGTH = 4096
const ADMISSION_ADVICE = 'Check the original receipt and authorization. Do not retry automatically.'
/** The only nested write tools a host may opt in to: real audited workspace built-ins. */
export const PTC_BUILTIN_WRITE_TOOL_NAMES = Object.freeze(['create_workspace_file', 'edit_workspace_file'])

const GET_TOOL_DETAILS_DESCRIPTOR = Object.freeze({
  name: 'get_tool_details',
  description:
    'Inspect the full public definition and input schema of one currently authorized deferred tool. Read-only: does not select, authorize, grant or execute the tool. Unknown and unauthorized names are indistinguishable.',
  effect: 'read',
  concurrencySafe: true,
  inputSchema: Object.freeze({
    type: 'object',
    properties: Object.freeze({ name: Object.freeze({ type: 'string' }) }),
    required: Object.freeze(['name']),
    additionalProperties: false,
  }),
})

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const positiveInteger = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function configFailure(message) {
  return localFailure('INVALID_PTC_CONFIG', message)
}

/**
 * Validate and normalize the explicit host opt-in shape. Tool eligibility is
 * checked later against the actual mounted session tools.
 * @param {unknown} input
 */
export function normalizePtcConfig(input) {
  if (!isRecord(input)) throw configFailure('ptc must be an explicit options object with a tools allowlist.')
  for (const key of Object.keys(input)) {
    if (!CONFIG_KEYS.includes(key)) throw configFailure(`Unknown ptc option: ${key}`)
  }
  const registry = input.mode === 'registry'
  if (input.mode !== undefined && !registry) throw configFailure('Unknown ptc.mode.')
  if (registry && (input.tools !== undefined || input.writeTools !== undefined))
    throw configFailure('The scoped registry cannot be combined with static PTC tool lists.')
  if (!registry && (!Array.isArray(input.tools) || input.tools.length === 0)) {
    throw configFailure('ptc.tools must be a non-empty allowlist of canonical tool names.')
  }
  const seen = new Set()
  const tools = []
  for (const name of input.tools ?? []) {
    if (
      typeof name !== 'string' ||
      !PTC_NAME.test(name) ||
      FORBIDDEN_NAMES.has(name) ||
      seen.has(name)
    )
      throw configFailure('ptc.tools must contain unique canonical lowercase tool names.')
    seen.add(name)
    tools.push(name)
  }
  const writeTools = []
  if (input.writeTools !== undefined) {
    if (!Array.isArray(input.writeTools))
      throw configFailure('ptc.writeTools must be an explicit allowlist of built-in workspace write tool names.')
    const writeSeen = new Set()
    for (const name of input.writeTools) {
      if (
        typeof name !== 'string' ||
        !PTC_NAME.test(name) ||
        FORBIDDEN_NAMES.has(name) ||
        writeSeen.has(name)
      )
        throw configFailure('ptc.writeTools must contain unique canonical lowercase tool names.')
      if (seen.has(name)) throw configFailure('ptc.writeTools must be distinct from ptc.tools.')
      writeSeen.add(name)
      writeTools.push(name)
    }
  }
  const limits = { ...DEFAULT_PTC_HOST_CONFIG.limits }
  if (input.limits !== undefined) {
    if (!isRecord(input.limits)) throw configFailure('ptc.limits must be an object.')
    for (const [key, value] of Object.entries(input.limits)) {
      if (!LIMIT_KEYS.includes(key)) throw configFailure(`Unknown ptc.limits key: ${key}`)
      if (!positiveInteger(value)) throw configFailure(`ptc.limits.${key} must be a positive safe integer.`)
      limits[key] = value
    }
  }
  const execution = { ...DEFAULT_PTC_HOST_CONFIG.execution }
  if (input.execution !== undefined) {
    if (!isRecord(input.execution)) throw configFailure('ptc.execution must be an object.')
    for (const [key, value] of Object.entries(input.execution)) {
      if (!EXECUTION_KEYS.includes(key)) throw configFailure(`Unknown ptc.execution key: ${key}`)
      if (!positiveInteger(value)) throw configFailure(`ptc.execution.${key} must be a positive safe integer.`)
      execution[key] = value
    }
  }
  const maxConcurrentCalls = input.maxConcurrentCalls ?? DEFAULT_PTC_HOST_CONFIG.maxConcurrentCalls
  if (!positiveInteger(maxConcurrentCalls) || maxConcurrentCalls > 10)
    throw configFailure('ptc.maxConcurrentCalls must be an integer from 1 to 10.')
  const maxTimeoutMs =
    input.maxTimeoutMs ?? Math.max(DEFAULT_PTC_HOST_CONFIG.maxTimeoutMs, execution.timeoutMs)
  if (!positiveInteger(maxTimeoutMs) || maxTimeoutMs > MAX_PTC_TIMEOUT_MS)
    throw configFailure(`ptc.maxTimeoutMs must be an integer from 1 to ${MAX_PTC_TIMEOUT_MS}.`)
  if (execution.timeoutMs > maxTimeoutMs)
    throw configFailure('ptc.execution.timeoutMs must not exceed ptc.maxTimeoutMs.')
  return Object.freeze({
    ...(registry && { mode: 'registry' }),
    tools: Object.freeze(tools),
    writeTools: Object.freeze(writeTools),
    limits: Object.freeze(limits),
    execution: Object.freeze(execution),
    maxTimeoutMs,
    maxConcurrentCalls,
  })
}

/**
 * Load the real hardened guest runtime. Resolution happens only for an explicit
 * opt-in; a missing/broken runtime fails the workspace open instead of mounting
 * a weaker substitute.
 */
export async function loadPtcQuickJsRuntime() {
  let module
  try {
    module = await import('@ih-neo/ptc-quickjs')
  } catch (cause) {
    throw localFailure('PTC_RUNTIME_UNAVAILABLE', `The hardened QuickJS PTC runtime is unavailable: ${String(cause?.message ?? cause)}`)
  }
  if (typeof module.createQuickJsPtcRuntime !== 'function') {
    throw localFailure('PTC_RUNTIME_UNAVAILABLE', 'The hardened QuickJS PTC runtime export is unavailable.')
  }
  return module.createQuickJsPtcRuntime
}

/** Convert the closed core tool JSON Schema into the strict PTC schema subset. */
function convertSchema(input, path, registry = false) {
  const fail = (message) => {
    throw localFailure('INVALID_PTC_TOOL', `Tool schema ${path}: ${message}`)
  }
  if (!isRecord(input)) fail('must be an object')
  if (input.anyOf !== undefined) {
    if (!Array.isArray(input.anyOf) || !input.anyOf.length || input.anyOf.length > 32 ||
        Object.keys(input).some((k) => k !== 'anyOf' && k !== 'description'))
      fail('invalid anyOf schema')
    return { anyOf: input.anyOf.map((s, i) => convertSchema(s, path + '.anyOf[' + i + ']', registry)) }
  }
  if (registry && Array.isArray(input.type)) {
    // Native model-work selections use ["string", "null"] for a profile.
    // Keep an explicit null distinct from omitting a required argument.
    if (!input.type.length || input.type.length > 32 ||
        input.type.some((t) => typeof t !== 'string') ||
        Object.keys(input).some((k) => k !== 'type' && k !== 'description')) fail('invalid type union')
    return { anyOf: input.type.map((type) => convertSchema({ type }, path, true)) }
  }
  const type = input.type
  const allowed = {
    object: ['type', 'properties', 'required', 'additionalProperties', 'description'],
    array: ['type', 'items', 'minItems', 'maxItems', 'description'],
    string: ['type', 'minLength', 'maxLength', 'description', 'enum', 'pattern'],
    integer: ['type', 'minimum', 'maximum', 'description'],
    number: ['type', 'minimum', 'maximum', 'description'],
    boolean: ['type', 'description'],
    null: ['type', 'description'],
  }[type]
  if (!allowed) fail(`unsupported type ${String(type)}`)
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) fail(`unsupported keyword ${key}`)
  }
  if (type === 'object') {
    const out = { type: 'object' }
    if (input.properties !== undefined) {
      if (!isRecord(input.properties)) fail('properties must be an object')
      const properties = {}
      for (const [name, schema] of Object.entries(input.properties)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) || FORBIDDEN_NAMES.has(name))
          fail(`invalid parameter name ${name}`)
        properties[name] = convertSchema(schema, `${path}.properties.${name}`, registry)
      }
      out.properties = properties
    }
    if (input.required !== undefined) {
      if (!Array.isArray(input.required) || input.required.some((entry) => typeof entry !== 'string'))
        fail('required must be a string array')
      out.required = [...input.required]
    }
    if (input.additionalProperties !== undefined) {
      if (typeof input.additionalProperties !== 'boolean') fail('additionalProperties must be boolean')
      out.additionalProperties = input.additionalProperties
    } else if (registry && !input.properties && !input.required) {
      // A JSON-schema object with no declared fields can carry the named
      // tool's arguments, e.g. code_mode.steps[].args. The callee checks them.
      out.additionalProperties = true
    }
    return out
  }
  if (type === 'array') {
    if (!Object.hasOwn(input, 'items')) fail('array requires items')
    const out = { type: 'array', items: convertSchema(input.items, `${path}.items`, registry) }
    for (const key of ['minItems', 'maxItems']) if (input[key] !== undefined) out[key] = input[key]
    return out
  }
  if (type === 'string') {
    const out = {
      type: 'string',
      ...(input.enum !== undefined && { enum: input.enum }),
      ...(input.pattern !== undefined && { pattern: input.pattern }),
    }
    for (const key of ['minLength', 'maxLength']) if (input[key] !== undefined) out[key] = input[key]
    return out
  }
  if (type === 'number' || type === 'integer') {
    const out = { type }
    for (const key of ['minimum', 'maximum']) if (input[key] !== undefined) out[key] = input[key]
    return out
  }
  return { type }
}

function descriptorForTool(tool) {
  const name = tool.definition.name
  if (
    tool.effect !== 'read' ||
    tool.concurrencySafe !== true ||
    tool.confirmEachCall === true ||
    tool.requiredApprovalPolicy !== undefined ||
    tool.deferred === true ||
    !PTC_NAME.test(name)
  ) {
    throw localFailure(
      'INVALID_PTC_TOOL',
      `Tool ${name} is not an eligible PTC read tool (requires effect "read", concurrencySafe === true, no per-call confirmation, no required policy and not deferred).`,
    )
  }
  return Object.freeze({
    name,
    description: tool.definition.description,
    effect: 'read',
    concurrencySafe: true,
    ...(name === 'read_file' && { omitNullOptionals: true }),
    inputSchema: convertSchema(tool.definition.inputSchema, `$.${name}`),
  })
}

/**
 * Only trusted, real built-in workspace write tools are eligible. They always
 * require per-call confirmation and are never concurrency-safe; the adapter
 * also emits a closed argument schema and live-admission metadata.
 */
function descriptorForWriteTool(tool) {
  const name = tool?.definition?.name
  if (
    !PTC_BUILTIN_WRITE_TOOL_NAMES.includes(name) ||
    tool.effect !== 'write' ||
    tool.confirmEachCall !== true ||
    tool.requiresLiveAdmission !== true ||
    tool.requiredApprovalPolicy !== undefined ||
    tool.deferred === true ||
    tool.concurrencySafe === true ||
    !PTC_NAME.test(name) ||
    tool.definition?.inputSchema?.type !== 'object' ||
    tool.definition.inputSchema.additionalProperties !== false
  ) {
    throw localFailure(
      'INVALID_PTC_TOOL',
      `Tool ${String(name)} is not an eligible PTC built-in write tool (requires a real workspace write tool with effect "write", confirmEachCall, live admission and a closed object schema).`,
    )
  }
  return Object.freeze({
    name,
    description: tool.definition.description,
    effect: 'write',
    concurrencySafe: false,
    inputSchema: convertSchema(tool.definition.inputSchema, `$.${name}`),
  })
}

/**
 * Early fail-closed validation against host-supplied tool package declarations.
 * Domain tools are intentionally limited to explicit read + concurrencySafe===true
 * declarations from `toolPackages`; `get_tool_details` is the one host built-in
 * read tool. `writeTools` may only name the reserved real workspace write
 * built-ins and may never be supplied or shadowed by a tool package.
 */
export function validatePtcToolDeclarations(config, toolPackages, trustedBuiltins = []) {
  const declared = new Map()
  for (const pkg of toolPackages ?? []) {
    for (const tool of pkg?.tools ?? []) {
      const name = tool?.definition?.name
      if (typeof name === 'string' && !declared.has(name)) declared.set(name, tool)
    }
  }
  for (const tool of trustedBuiltins ?? []) {
    const name = tool?.definition?.name
    if (typeof name === 'string' && !declared.has(name)) declared.set(name, tool)
  }
  for (const name of config.tools) {
    if (name === 'get_tool_details') continue
    const tool = declared.get(name)
    if (!tool)
      throw localFailure('INVALID_PTC_TOOL', `Tool ${name} is not declared by a workspace tool package.`)
    descriptorForTool(tool)
  }
  for (const name of config.writeTools ?? []) {
    if (!PTC_BUILTIN_WRITE_TOOL_NAMES.includes(name))
      throw localFailure(
        'INVALID_PTC_TOOL',
        `Tool ${name} is not an eligible PTC built-in write tool (only create_workspace_file and edit_workspace_file may be opted in).`,
      )
    if (declared.has(name))
      throw localFailure(
        'INVALID_PTC_TOOL',
        `Tool ${name} is reserved for the real built-in workspace write tool and cannot be provided by a tool package.`,
      )
  }
}

/**
 * Host scheduler for admitted nested calls. Explicitly attested safe reads
 * (`effect: 'read'` AND `concurrencySafe: true`) are shared up to `max`.
 * Everything else (writes, reads without the attestation, execute, unclassified
 * or unknown metadata) is an exclusive barrier: it starts only after every
 * earlier running read has drained, no later read may enter while it is active,
 * and exclusive calls run one at a time in admission order. The queue is FIFO,
 * so a later read never jumps ahead of an already queued barrier and a write
 * can never enter behind a read that was admitted earlier. Aborted queued calls
 * are removed and never run.
 */
export function createBoundedPtcScheduler(max) {
  let activeReads = 0
  let activeExclusive = false
  const queue = []
  const cancelled = (signal) =>
    signal.reason instanceof Error ? signal.reason : new Error('Tool call was cancelled.')
  const isSharedRead = (request) =>
    request?.descriptor?.effect === 'read' && request?.descriptor?.concurrencySafe === true
  const canStart = (entry) =>
    entry.shared
      ? !activeExclusive && activeReads < max
      : !activeExclusive && activeReads === 0
  const pump = () => {
    while (queue.length) {
      const entry = queue[0]
      if (!canStart(entry)) return
      queue.shift()
      entry.signal.removeEventListener('abort', entry.onAbort)
      if (entry.signal.aborted) {
        entry.reject(cancelled(entry.signal))
        continue
      }
      if (entry.shared) activeReads++
      else activeExclusive = true
      let released = false
      const release = () => {
        if (released) return
        released = true
        if (entry.shared) activeReads--
        else activeExclusive = false
        pump()
      }
      Promise.resolve()
        .then(entry.task)
        .then(
          (value) => {
            release()
            entry.resolve(value)
          },
          (error) => {
            release()
            entry.reject(error)
          },
        )
    }
  }
  return {
    schedule(request, signal, task) {
      return new Promise((resolve, reject) => {
        if (signal.aborted) {
          reject(cancelled(signal))
          return
        }
        const entry = { task, signal, resolve, reject, onAbort: null, shared: isSharedRead(request) }
        entry.onAbort = () => {
          const index = queue.indexOf(entry)
          if (index >= 0) queue.splice(index, 1)
          reject(cancelled(signal))
          pump()
        }
        signal.addEventListener('abort', entry.onAbort, { once: true })
        queue.push(entry)
        pump()
      })
    },
  }
}

function requestError(content) {
  return { errorCode: 'PTC_INVALID_REQUEST', content }
}

function boundedMessage(error, fallback) {
  const message = error instanceof Error && typeof error.message === 'string' ? error.message : ''
  return message.length > 0 && message.length <= 512 ? message : fallback
}

// The broker can record a verified exit even after the guest timed out.
// Never infer process termination from an abort signal alone.
function commandExitReceipt(tool, output, signal) {
  const local = tool === 'run_local_command'
  if ((!local && tool !== 'run_command') || !output || output.outcomeUnknown) return
  const stopped = signal.aborted && output.errorCode === (local ? 'TOOL_CANCELLED' : 'COMMAND_CANCELLED')
  if (!stopped && (!local || output.errorCode !== 'COMMAND_FAILED')) return
  let r
  try { r = JSON.parse(output.content) } catch { return }
  if (stopped) {
    if (r?.status === 'cancelled' && (local ? r.cleanup === 'terminated' : r.cleanupConfirmed === true) &&
        (r.exitCode === null || Number.isSafeInteger(r.exitCode)))
      return { status: r.status, cleanup: 'terminated', exitCode: r.exitCode }
    return
  }
  if (Number.isSafeInteger(r?.exitCode) && r.exitCode !== 0 &&
      typeof r.stdout === 'string' && typeof r.stderr === 'string' &&
      typeof r.truncated === 'boolean' &&
      (Object.keys(r).length === 4 || (Object.keys(r).length === 5 && r.environmentMode === 'local-user'))) return r
}

// Keep the same diagnostic in the outer fact and the independent journal.
// A long error must not turn a known failure into a recording failure.
function evidenceError(error) {
  if (typeof error?.message !== 'string' || error.message.length <= PTC_ERROR_MESSAGE_LIMIT) return error
  const suffix = '… [truncated]'
  const prefix = error.message.slice(0, PTC_ERROR_MESSAGE_LIMIT - suffix.length).toWellFormed()
  return { ...error, message: prefix + suffix }
}

function baseRecord(code, fields) {
  return {
    type: PTC_RUN_RESULT_TYPE,
    version: PTC_RUN_RESULT_VERSION,
    runId: fields.runId ?? null,
    scriptDigest: scriptDigest(code),
    scriptBytes: Buffer.byteLength(code, 'utf8'),
    ...(fields.description !== undefined && { description: fields.description }),
    ...fields.rest,
  }
}

/**
 * Build the model-facing `run_code` session tool for one opted-in workspace.
 * Fixed hosts expose configured descriptors. A registry entry receives the
 * final live bindings, including tools selected on the previous step.
 *
 * @param {{
 *   config: ReturnType<typeof normalizePtcConfig>,
 *   createRuntime: Function,
 *   tools: readonly any[],
 *   hasDeferred: boolean,
 *   trustedWriteTools?: readonly any[],
 *   bindings?: readonly any[],
 *   goalGuidance?: boolean,
 *   programReads?: Map<string, (callId: string) => object | undefined>,
 *   memory?: { acquire(ctx: any): Promise<import('@ih-neo/ptc-quickjs').QuickJsPtcScope> },
 *   webResults?: ReturnType<typeof import('./ptc-web-results.mjs').programWebResults>,
 *   onPresentation?: (notice: object) => unknown,
 *   recordRun?: (record: object, metadata: object) => Promise<unknown> | unknown,
 *   recordCall?: (operation: object, result?: object) => Promise<unknown>,
 * }} options
 */
export function createPtcRunCodeTool({
  config,
  createRuntime,
  tools,
  hasDeferred,
  trustedWriteTools = [],
  bindings,
  goalGuidance = false,
  programReads,
  memory,
  webResults,
  onPresentation,
  recordRun,
  recordCall,
}) {
  if (recordRun !== undefined && typeof recordRun !== 'function')
    throw localFailure('INVALID_PTC_CONFIG', 'PTC run recorder must be a function when supplied.')
  if (recordCall !== undefined && typeof recordCall !== 'function')
    throw localFailure('INVALID_PTC_CONFIG', 'PTC call recorder must be a function when supplied.')
  const mounted = new Map()
  for (const tool of tools) {
    const name = tool?.definition?.name
    if (typeof name === 'string' && !mounted.has(name)) mounted.set(name, tool)
  }
  const builtinWrites = new Map()
  for (const tool of trustedWriteTools ?? []) {
    const name = tool?.definition?.name
    if (typeof name === 'string' && !builtinWrites.has(name)) builtinWrites.set(name, tool)
  }
  const registry = config.mode === 'registry'
  if (registry && (!Array.isArray(bindings) || !bindings.length))
    throw localFailure('INVALID_PTC_TOOL', 'The live program entry needs a bound tool catalog.')
  const rejectedBindings = []
  const descriptors = registry ? registryDescriptors(bindings, convertSchema, rejectedBindings) : []
  const names = descriptors.map((d) => d.name)
  const readNames = []
  const writeNames = []
  for (const name of config.tools) {
    if (name === 'get_tool_details') {
      if (!hasDeferred)
        throw localFailure('INVALID_PTC_TOOL', 'get_tool_details is unavailable without an authorized deferred-tool catalog.')
      descriptors.push(GET_TOOL_DETAILS_DESCRIPTOR)
      names.push(name)
      readNames.push(name)
      continue
    }
    const tool = mounted.get(name)
    if (!tool) throw localFailure('INVALID_PTC_TOOL', `Tool ${name} is not mounted in this workspace.`)
    descriptors.push(descriptorForTool(tool))
    names.push(name)
    readNames.push(name)
  }
  for (const name of config.writeTools ?? []) {
    if (mounted.has(name))
      throw localFailure(
        'INVALID_PTC_TOOL',
        `Tool ${name} is reserved for the real built-in workspace write tool and cannot be shadowed by a mounted tool package.`,
      )
    const candidate = builtinWrites.get(name)
    if (!candidate)
      throw localFailure(
        'INVALID_PTC_TOOL',
        `Write tool ${name} is not an available real built-in workspace write tool in this workspace.`,
      )
    descriptors.push(descriptorForWriteTool(candidate))
    names.push(name)
    writeNames.push(name)
  }
  // Use familiar coding-agent spellings in programs only when the concrete
  // implementation is already present. Never shadow another host tool.
  const aliases = new Map([
    ['read_file', ['read', '{path}']],
    ['find_files', ['find', '{query}']],
    ['search_text', ['grep', '{pattern, regex?, glob?}']],
    ['create_workspace_file', ['write', '{path, content} (new files only)']],
    ['edit_workspace_file', ['edit', '{path, version, oldText, newText} (one exact match)']],
  ])
  const methods = []
  for (const [index, descriptor] of descriptors.entries()) {
    const entry = aliases.get(descriptor.name)
    if (!entry || names.includes(entry[0])) continue
    const [guestAlias, signature] = entry
    descriptors[index] = Object.freeze({ ...descriptor, guestAlias })
    methods.push('tools.' + guestAlias + ' ' + signature)
  }
  const descriptorByName = new Map(descriptors.map((descriptor) => [descriptor.name, descriptor]))
  // Immutable descriptor/tool binding for independently recorded run evidence.
  // It covers names, descriptions, effects, concurrency safety and schemas,
  // never script source or nested arguments.
  const descriptorDigest = ptcDigest(descriptors)
  const descriptorTools = Object.freeze(descriptors.map((descriptor) => descriptor.name))
  const readAllowlistText = readNames.join(', ')
  const writeAllowlistText = writeNames.join(', ')
  const description = registry ? registryDescription(descriptors, config, rejectedBindings, goalGuidance) :
    (writeNames.length ? 'Run a short JavaScript program' : 'Run a short read-only JavaScript program') +
    ' in a confined QuickJS guest. The code is the body of an async function; `tools` is in scope and every call returns a Promise. Use `return` for a JSON result. Available tools: ' +
    readAllowlistText +
    (methods.length ? '. JavaScript aliases: ' + methods.join('; ') : '') +
    (readNames.includes('read_file')
      ? '. Start with await tools.read_file({path:"README.md"}); omit unused fields. For another page use the returned version and nextOffset as offset'
      : '') +
    '. Each tool call is authorized separately by host policy; a denial rejects that call with a catchable error. Guest timers end with the program and count toward its timeout. No direct filesystem, network or process APIs are available.' +
    (writeNames.length > 0
      ? ` Host-opted nested workspace writes: ${writeAllowlistText}. The program is otherwise confined, but these write tools change workspace files when each individual nested call is approved by normal host policy; approval of the outer run_code never authorizes a nested write, and a denied or cancelled write rejects that call with a catchable error.`
      : '')

  const tool = {
    // The entry itself only computes. Every actual effect returns to core for
    // its own decision. The legacy fixed host keeps its outer approval.
    effect: writeNames.length > 0 ? 'write' : 'read',
    ...(registry && { requiresLiveAdmission: false }),
    // The guest may run arbitrary bounded computation and broker several calls;
    // never overlap its outer body with sibling tool bodies in this slice.
    concurrencySafe: false,
    definition: {
      name: 'run_code',
      description,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['code'],
        properties: {
          code: {
            type: 'string',
            description: registry
              ? 'Async TypeScript function body. Await tools and use inspect(value) to show the result.'
              : 'Body of an async function using tools.<name>(args) and return for its JSON result.',
          },
          description: {
            type: 'string',
            description: 'Optional short human description of the program. Never passed to the guest.',
          },
          timeoutMs: {
            type: 'integer',
            minimum: 1,
            maximum: config.maxTimeoutMs,
            description: `Optional wall-clock deadline in milliseconds, at most ${config.maxTimeoutMs}.`,
          },
        },
      },
    },
    async execute(args, ctx) {
      ctx.signal.throwIfAborted()
      if (!isRecord(args) || Object.keys(args).some((key) => !['code', 'description', 'timeoutMs'].includes(key)))
        return requestError('run_code accepts only code, optional description and optional timeoutMs.')
      const { code, description, timeoutMs } = args
      if (typeof code !== 'string' || code.length === 0)
        return requestError('run_code.code must be a non-empty string.')
      if (Buffer.byteLength(code, 'utf8') > config.execution.maxScriptBytes)
        return requestError('run_code.code exceeds the configured maxScriptBytes.')
      if (
        description !== undefined &&
        (typeof description !== 'string' ||
          description.length > MAX_DESCRIPTION_LENGTH ||
          (typeof description.isWellFormed === 'function' && !description.isWellFormed()))
      )
        return requestError('run_code.description must be a well-formed string of at most 4096 code units.')
      if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > config.maxTimeoutMs))
        return requestError(`run_code.timeoutMs must be an integer from 1 to ${config.maxTimeoutMs}.`)
      const invokeNestedTool = ctx.invokeNestedTool
      if (typeof invokeNestedTool !== 'function')
        return requestError('Nested tool authorization is unavailable for this session.')
      const effectiveTimeout = timeoutMs ?? config.execution.timeoutMs
      const handlers = {}
      const web = registry && descriptorByName.has('web_fetch') && descriptorByName.has('read_saved_output')
        ? webResults?.run(ctx, config.limits) : undefined
      // Exact handler-launch evidence. The protocol broker's `dispatched` means
      // the call was admitted to host execution (including waiting behind the
      // scheduler barrier); a queued call aborted before its slot is granted
      // never enters this handler. The outer durable record adds these truthful
      // per-call fields without changing the broker/protocol record shape.
      const attempts = new Map()
      // Run-local barrier, checked in FIFO order after prior exclusive calls
      // settle. Never persist it across programs or substitute another runner.
      const failedLaunchers = new Set()
      let dispatchIndex = 0
      const interruptedWaits = new Set()
      const images = []
      let imageBytes = 0, omittedImages = 0
      let unknownCode
      // Core provides conflict checks after a confirmed target invocation.
      // Legacy invokers without dispatch evidence can still inspect receipts.
      let guardEffects = false
      let admissionFailure
      let recordingFailed = false
      const script = scriptDigest(code)
      const coordinates = {
        sessionId: ctx.sessionId, inputId: ctx.inputId, start: ctx.start, request: ctx.request,
        callId: ctx.callId, descriptorDigest,
      }
      const metadata = { ...coordinates, tools: descriptorTools }
      let runtime
      const persist = async (operation, result) => {
        // The guest cannot receive its reply before the host's intent or
        // receipt is durable. Charge neither write to the program, but keep
        // the deadline running during target execution and between calls.
        const resume = operation.phase === 'prepare' ? undefined : runtime.pauseTimeout?.()
        try {
          const saved = await recordCall(operation, result)
          if (saved === false || saved?.confirmed === false) throw Error()
        } catch {
          recordingFailed = true
          if (result && result.status !== 'not-started' && operation.effect !== 'read')
            unknownCode = 'TOOL_EXECUTION_OUTCOME_UNKNOWN'
          throw localFailure('PTC_RECORD_UNCONFIRMED', 'PTC call evidence could not be confirmed.')
        } finally {
          resume?.()
        }
      }
      for (const descriptor of descriptors) {
        handlers[descriptor.name] = async (request, signal, sentResult) => {
          const attempt = { phase: 'preparing' }
          attempts.set(request.callId, attempt)
          const expected = descriptorByName.get(request?.tool)
          if (
            expected !== descriptor ||
            request?.descriptor?.name !== expected.name ||
            request.descriptor.effect !== expected.effect ||
            request.descriptor.concurrencySafe !== expected.concurrencySafe
          )
            throw new Error('Tool call was denied by host policy.')
          // Concrete arguments were already validated by the protocol broker
          // against this trusted descriptor's closed schema. Core re-checks the
          // live tool, its per-call policy and (for writes) confirmEachCall;
          // the outer run_code approval is never reused as nested approval.
          const nestedCallId = `ptc:${request.runId}:${request.callId}`
          const fileKey = recordCall ? recoveryFileKey(request.tool, request.args) : undefined
          const operationKey = recordCall ? recoveryOperationKey(request.tool, request.args) : undefined
          const operation = recordCall && {
            ...coordinates, scriptDigest: script, runId: request.runId, innerCallId: request.callId,
            tool: request.tool, effect: descriptor.effect, argsDigest: ptcDigest(request.args),
            ...(fileKey !== undefined && { fileKey }),
            ...(operationKey && { operationKey }),
          }
          const skip = async (errorCode, reason) => {
            attempt.receipt = { status: 'not-started', outcome: 'denied', change: 'none', errorCode }
            if (operation && !recordingFailed) await persist(operation, attempt.receipt)
            throw new PtcHostToolError(errorCode, `${errorCode}: ${reason}`)
          }
          // Every effect needs an intent, including a later refusal by the
          // guard. A failed recorder must never permit a new dispatch.
          if (operation && operation.effect !== 'read' && !recordingFailed) await persist(operation)
          if (signal.aborted || ctx.signal.aborted || recordingFailed)
            return skip('TOOL_CANCELLED_BEFORE_DISPATCH', 'PTC call cancelled before delivery.')
          if (admissionFailure)
            return skip('TOOL_CANCELLED_BEFORE_DISPATCH',
              `Not started: cancelled because an earlier call in this batch failed. ${ADMISSION_ADVICE}`)
          if (guardEffects && descriptor.effect !== 'read')
            return skip('TOOL_EFFECT_UNRESOLVED', 'A previous operation needs verification. This call was not started.')
          if (failedLaunchers.has(request.tool))
            return skip('COMMAND_START_SUPPRESSED', 'This launcher failed earlier in this batch. No process was started.')
          const unregisterWait = registerPtcApprovalWait(nestedCallId, () => runtime.pauseTimeout())
          // Native success precedes broker validation and delivery. Only a
          // nested completion needs to look up earlier reads in this run.
          if (programReads && request.tool === 'read_file') attempt.readArgs = request.args
          const completing = programReads && request.tool === 'update_goal' && request.args.action === 'complete' && sentResult
          if (completing)
            programReads.set(nestedCallId, id => sentResult(id) ? attempts.get(id)?.readArgs : undefined)
          // Count actual launches in either PTC mode. Never send arguments
          // or wait for the presentation observer to acknowledge a dispatch.
          const onDispatch = phase => {
            if (attempt.phase === phase) return
            attempt.phase = phase
            if (phase !== 'started' || !onPresentation) return
            try {
              const sent = onPresentation({
                type: 'ptc/dispatch', inputId: ctx.inputId, start: ctx.start, request: ctx.request,
                callId: ctx.callId, tool: request.tool, index: ++dispatchIndex,
              })
              if (sent != null) void Promise.resolve(sent).catch(() => {})
            } catch { /* Presentation failures are independent of execution. */ }
          }
          let output
          try {
            attempt.phase = undefined
            output = await invokeNestedTool(
              {
                id: nestedCallId,
                name: request.tool,
                argumentsJson: JSON.stringify(request.args),
              },
              { signal, onDispatch },
            )
          } catch (error) {
            if (attempt.phase === 'pending') {
              // A broken approval/audit service is a host failure. A guest
              // catch cannot conceal it or permit another effect.
              admissionFailure ??= isHostToolCode(error?.code) ? error.code : 'TOOL_FAILED'
              return skip(admissionFailure, `Not started: host failure before dispatch. ${ADMISSION_ADVICE}`)
            }
            if (descriptor.effect !== 'read') {
              // A thrown exception has no authoritative non-dispatch receipt.
              // Do not forward a denial-shaped exception to the broker.
              const code = 'TOOL_EXECUTION_OUTCOME_UNKNOWN'
              unknownCode ??= code
              guardEffects = true
              attempt.receipt = callReceipt(descriptor, { errorCode: code, outcomeUnknown: true })
              if (operation) await persist(operation, attempt.receipt)
              throw new PtcHostToolError(code, 'The tool did not return a confirmed result. Check its effects before retrying.')
            }
            throw error
          } finally {
            if (completing) programReads.delete(nestedCallId)
            unregisterWait()
          }
          const exit = registry && commandExitReceipt(request.tool, output, signal)
          const receipt = callReceipt({ tool: request.tool, effect: descriptor.effect, args: request.args },
            exit?.status === 'cancelled' ? { content: JSON.stringify(exit) } : output)
          attempt.receipt = receipt
          if (receipt.status === 'not-started' &&
              ((request.tool === 'run_local_command' && receipt.errorCode === 'COMMAND_START_FAILED') ||
               (request.tool === 'run_command' && receipt.errorCode === 'COMMAND_SPAWN_FAILED'))) {
            const launch = decoded(output.content)
            if (['not-started', 'spawn-failed'].includes(launch?.status) &&
                ['ENOENT', 'EACCES', 'EPERM', 'ENOMEM'].includes(launch.spawnErrorCode))
              failedLaunchers.add(request.tool)
          }
          if (operation && (operation.effect !== 'read' || !(signal.aborted || ctx.signal.aborted)))
            await persist(operation, receipt)
          // A live job has a confirmed launch. Its final exit stays unresolved
          // in recovery until the local job journal confirms settlement.
          if (receipt.status === 'unknown' && !receipt.jobId && descriptor.effect !== 'read') {
            unknownCode ??= output?.errorCode ?? 'TOOL_EXECUTION_OUTCOME_UNKNOWN'
            if (attempt.phase !== 'started' || !output?.outcomeUnknown) guardEffects = true
          }
          if (!output || typeof output.content !== 'string')
            throw new PtcHostToolError('TOOL_EXECUTION_OUTCOME_UNKNOWN', 'The tool did not provide a valid result.')
          if (registry && output?.images?.length) {
            for (const image of output.images) {
              if (images.length >= imageLimits.count || imageBytes + image.bytes > imageLimits.total) {
                omittedImages++
                continue
              }
              imageBytes += image.bytes
              images.push(image)
            }
          }
          if (exit) return exit
          if (output?.errorCode) {
            // The broker deliberately normalizes tool failures. Preserve the
            // core's typed wait result independently of any error message.
            if (request.tool === 'wait_agent' && descriptor.effect === 'read' &&
                output.errorCode === 'TOOL_WAIT_INTERRUPTED') interruptedWaits.add(request.callId)
            const detail = typeof output.content === 'string' && output.content ? output.content : ''
            const denied = output.errorCode === 'TOOL_APPROVAL_DENIED' && receipt.status === 'not-started'
            throw new PtcHostToolError(output.errorCode,
              denied
                ? detail || output.errorCode
                : detail
                  ? `${output.errorCode}: ${detail}`
                  : output.errorCode,
              denied,
            )
          }
          const raw = typeof output?.content === 'string' ? output.content : ''
          const extra = registry && readToolContext(output?.modelContext)
          const content = extra ? renderToolContent(raw, output.modelContext) : raw
          let value
          try {
            value = JSON.parse(content)
          } catch {
            return content
          }
          if (web && request.tool === 'web_fetch' && descriptor.effect === 'read' &&
              !output?.outcomeUnknown && !signal.aborted)
            return web.present(request, value)
          return value
        }
      }
      try {
        // A fresh scheduler per run: a late abandoned handler from an earlier
        // run can never hold a barrier slot for a later run.
        const scheduler = createBoundedPtcScheduler(config.maxConcurrentCalls)
        runtime = createRuntime({
          tools: descriptors,
          handlers,
          // Broker admission is fail-closed here; the authoritative per-call
          // policy decision happens inside core's invokeNestedTool for each call.
          authorize: (request) =>
            (() => {
              const expected = descriptorByName.get(request?.tool)
              return expected &&
                request.descriptor?.name === expected.name &&
                request.descriptor.effect === expected.effect &&
                request.descriptor.concurrencySafe === expected.concurrencySafe
                ? 'allow'
                : 'deny'
            })(),
          limits: registry ? {
            ...config.limits,
            maxCalls: Math.min(config.limits.maxCalls, Math.max(1, Math.floor(effectiveTimeout * 1024 / 60000))),
          } : config.limits,
          execution: { ...config.execution, timeoutMs: effectiveTimeout },
          scheduler,
        })
      } catch (error) {
        return {
          errorCode: 'PTC_RUNTIME_FAILED',
          content: JSON.stringify(
            baseRecord(code, {
              description,
              rest: {
                status: 'failed',
                error: { code: 'runtime-error', message: boundedMessage(error, 'The PTC runtime could not start.') },
                partial: false,
                calls: [],
              },
            }),
          ),
        }
      }
      try {
        if (recordCall) await persist({ phase: 'prepare', metadata })
        ctx.signal.throwIfAborted()
        const result = await runtime.run({
          code,
          ...(registry && { language: 'typescript' }),
          ...(registry && memory && { scope: await memory.acquire(ctx) }),
          ...(description !== undefined && { description }),
          signal: ctx.signal,
        })
        const pagedWeb = []
        const calls = result.calls.map((call) => {
          const attempt = attempts.get(call.callId)
          const handlerInvoked = !!attempt
          const original = web?.original(call)
          if (original && handlerInvoked) {
            pagedWeb.push({ callId: call.callId, nextOffset: original.nextOffset })
            return { ...call, handlerInvoked, started: true, outcome: { kind: 'success', value: original.value } }
          }
          const outcome = call.outcome?.kind === 'error'
            ? { ...call.outcome, error: evidenceError(call.outcome.error) }
            : call.outcome
          if (interruptedWaits.has(call.callId) && outcome?.kind === 'error' && outcome.error.code === 'tool-error')
            outcome.error = { ...outcome.error, code: PTC_WAIT_INTERRUPTED }
          // Broker admission and entry into this adapter can both precede
          // approval. Neither establishes that the target was invoked.
          const receipt = attempt?.receipt
          const evidence = {}
          if (outcome.kind !== 'success') {
            if (receipt?.errorCode) evidence.errorCode = receipt.errorCode
            if (outcome.kind === 'denied' || receipt?.status === 'not-started' ||
                (!receipt && (!attempt || attempt.phase === 'pending' || attempt.phase === 'preparing'))) {
              evidence.notStarted = true
              evidence.errorCode ??= outcome.kind === 'denied' ? 'TOOL_APPROVAL_DENIED' : 'TOOL_CANCELLED_BEFORE_DISPATCH'
            } else if (call.effect !== 'read' && (receipt?.status === 'unknown' ||
                (!receipt && (outcome.kind === 'abandoned' || outcome.kind === 'cancelled')))) {
              evidence.outcomeUnknown = true
              evidence.errorCode ??= 'TOOL_EXECUTION_OUTCOME_UNKNOWN'
              unknownCode ??= evidence.errorCode
            }
          }
          // A target's explicit non-start (e.g. failure to spawn) takes
          // precedence over entering its wrapper. A legacy invoker can omit
          // onDispatch and fail without returning any conclusive receipt.
          let started = null
          if (evidence.notStarted) started = false
          else if (attempt?.phase === 'started' || receipt?.status === 'settled' || receipt?.jobId) started = true
          return { ...call, outcome, handlerInvoked, started, ...evidence }
        })
        const rest =
          result.status === 'completed'
            ? { status: 'completed', value: result.value, partial: result.partial, calls }
            : result.status === 'failed'
              ? { status: 'failed', error: evidenceError(result.error), partial: result.partial, calls }
              : { status: 'cancelled', reason: result.reason, partial: result.partial, calls }
        const record = baseRecord(code, { runId: result.runId, description, rest })
        const runtimeErrorCode =
          result.status === 'failed'
            ? 'PTC_RUN_FAILED'
            : result.status === 'cancelled'
              ? result.reason === 'timeout'
                ? 'PTC_RUN_TIMEOUT'
                : 'PTC_RUN_CANCELLED'
              : undefined
        const recorded = registry ? {
          ...record, registry: true, ...(omittedImages && { omittedImages }),
          ...(result.status !== 'completed' && descriptorByName.has('read_saved_output') && { savedReader: true }),
          ...(web && calls.some(call => call.tool === 'web_fetch') && { webReader: true }),
          ...(pagedWeb.length && { pagedWeb }),
        } : record
        const runtimeOutput = {
          content: JSON.stringify(recorded),
          ...(registry && { inline: true }),
          ...(runtimeErrorCode !== undefined && { errorCode: runtimeErrorCode }),
          ...(admissionFailure && { errorCode: admissionFailure }),
          ...(recordingFailed && { errorCode: 'PTC_RECORD_UNCONFIRMED' }),
          ...(unknownCode && { errorCode: unknownCode, outcomeUnknown: true }),
          ...(registry && images.length && !unknownCode && !runtimeErrorCode && !admissionFailure && !recordingFailed && { images }),
        }
        if (recordRun !== undefined) {
          // Persist the exact canonical runtime record before returning the
          // outer result. Only a confirmed append (or an explicit idempotent
          // duplicate) counts as recorded; a throw, rejection or false result
          // is surfaced as PTC_RECORD_UNCONFIRMED with the runtime outcome kept
          // verbatim in the content so side effects are never hidden.
          let confirmed = false
          let persistError
          try {
            const saved = await recordRun(record, metadata)
            confirmed = saved !== false && saved?.confirmed !== false
          } catch (error) {
            persistError = error
          }
          if (!confirmed) {
            return {
              errorCode: 'PTC_RECORD_UNCONFIRMED',
              ...(registry && { inline: true }),
              ...(unknownCode && { outcomeUnknown: true }),
              content: JSON.stringify({
                ...recorded,
                recording: {
                  status: 'unconfirmed',
                  errorCode: 'PTC_RECORD_UNCONFIRMED',
                  message: boundedMessage(persistError, 'The PTC run could not be durably recorded.'),
                  ...(runtimeErrorCode !== undefined && { runtimeErrorCode }),
                },
              }),
            }
          }
        }
        return runtimeOutput
      } catch (error) {
        return {
          errorCode: recordingFailed ? 'PTC_RECORD_UNCONFIRMED' : 'PTC_RUNTIME_FAILED',
          ...(unknownCode && { outcomeUnknown: true }),
          content: JSON.stringify(
            baseRecord(code, {
              description,
              rest: {
                status: 'failed',
                error: { code: 'runtime-error', message: boundedMessage(error, 'The PTC runtime failed.') },
                partial: false,
                calls: [],
              },
            }),
          ),
        }
      } finally {
        web?.close()
        try {
          await runtime.dispose()
        } catch {
          /* best-effort cleanup; the run result above is already authoritative */
        }
      }
    },
  }
  return { tool, descriptors, names }
}

/**
 * Pure replay reader: accepts the durable content string stored in a
 * `tool/result` (or its already-parsed value) and returns the recorded PTC run
 * evidence. It never starts a runtime, authorizes or executes a handler.
 */
export function readRecordedPtcRun(content) {
  let record
  try {
    record = typeof content === 'string' ? JSON.parse(content) : content
  } catch {
    return null
  }
  if (
    !isRecord(record) ||
    record.type !== PTC_RUN_RESULT_TYPE ||
    record.version !== PTC_RUN_RESULT_VERSION ||
    !Array.isArray(record.calls) ||
    typeof record.partial !== 'boolean' ||
    !['completed', 'failed', 'cancelled'].includes(record.status)
  )
    return null
  return record
}
