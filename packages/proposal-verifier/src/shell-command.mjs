import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, types } from 'node:util'
import { NODE_SCRIPT_LIMITS, runScriptPlan, snapshotCommand } from './node-script.mjs'
import { vitestError } from './vitest-platform.mjs'

const guestFile = fileURLToPath(new URL('./shell-guest.py', import.meta.url))
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const hex = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const positive = (value, max) => Number.isSafeInteger(value) && value > 0 && value <= max
const utf8 = (value, max) =>
  typeof value === 'string' &&
  value.length <= max &&
  !/\p{Cs}/u.test(value) &&
  Buffer.byteLength(value) <= max

// A shell can select a different Node heap size. Only the scope memory cap applies to every process.
const { heapMiB, ...scopeLimits } = NODE_SCRIPT_LIMITS
export const SHELL_COMMAND_LIMITS = Object.freeze({
  ...scopeLimits,
  commandBytes: 16384,
  inputBytes: 4096,
})

/** @typedef {{readonly platform:'linux'} | {readonly platform:'wsl2',readonly distribution:string}} ShellTarget */
/** @typedef {Omit<import('./node-script.mjs').NodeScriptPlan, 'entry'> & {
 *   command:string, policyDigest:string, interactive?:boolean, target:ShellTarget
 * }} ShellCommandPlan */
/** @typedef {{requestId:string,text:string,eof:boolean}} ShellInputRequest */
/** @typedef {{requestId:string,bytes:number,eof:boolean}} ShellInputAck */
/** @typedef {{kind:'input',runId:string,send:(request:ShellInputRequest,signal:AbortSignal)=>Promise<ShellInputAck>}} ShellInputPort */
/** @typedef {import('./node-script.mjs').NodeScriptEvent | ShellInputPort} ShellCommandEvent */
/** @typedef {{name:'sh',path:'/bin/sh',sha256:string,bytes:number}} ShellInterpreter */
/** @typedef {{memoryBytes:number,swapBytes:number,tasks:number,cpuQuotaMicros:number,cpuPeriodMicros:number,uid:number}} ShellIsolation */
/** @typedef {{uid:number,cwd:'/workspace',stdin:'pipe'|'closed',workspaceReadOnly:true,tmpBytes:number,
 *   networkNamespaceIsolated:true,loopbackOnly:true,capabilitiesDropped:true}} ShellLauncher */
/** @typedef {Omit<import('./node-script.mjs').NodeScriptReceipt, 'recipe'|'entry'|'limits'|'launched'> & {
 *   recipe:'shell:command-v1', commandSha256:string, policyDigest:string, interactive:boolean,
 *   limits:Omit<typeof SHELL_COMMAND_LIMITS,'stdin'> & {stdin:'pipe'|'closed'},
 *   interpreter?:ShellInterpreter, isolation?:ShellIsolation, launcher?:ShellLauncher
 * } & ({launched:true,observedTarget:ShellTarget}|{launched:false,observedTarget?:never})} ShellCommandReceipt */

function selectedTarget(value, distribution) {
  const invalid = () => vitestError('VERIFY_PLAN_INVALID', 'Invalid or conflicting shell execution target.')
  if (
    !value ||
    typeof value !== 'object' ||
    types.isProxy(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    throw invalid()
  const keys = Reflect.ownKeys(value)
  if (keys.some((key) => !Object.prototype.propertyIsEnumerable.call(value, key))) throw invalid()
  const platform = Object.getOwnPropertyDescriptor(value, 'platform')?.value
  if (platform === 'linux' && keys.length === 1 && process.platform === 'linux' && distribution === undefined)
    return Object.freeze({ platform })
  const name = Object.getOwnPropertyDescriptor(value, 'distribution')?.value
  if (
    platform !== 'wsl2' ||
    keys.length !== 2 ||
    typeof name !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(name) ||
    (distribution !== undefined && distribution !== name)
  )
    throw invalid()
  return Object.freeze({ platform, distribution: name })
}

function validEvidence({ interpreter, isolation, launcher }, interactive) {
  return (
    interpreter?.name === 'sh' &&
    interpreter.path === '/bin/sh' &&
    positive(interpreter.bytes, 256 * 1024 ** 2) &&
    hex(interpreter.sha256) &&
    Object.keys(interpreter).length === 4 &&
    positive(isolation?.memoryBytes, SHELL_COMMAND_LIMITS.memoryBytes) &&
    isolation.swapBytes === 0 &&
    positive(isolation.tasks, SHELL_COMMAND_LIMITS.tasks) &&
    positive(isolation.cpuQuotaMicros, Number.MAX_SAFE_INTEGER) &&
    positive(isolation.cpuPeriodMicros, Number.MAX_SAFE_INTEGER) &&
    isolation.cpuQuotaMicros * 2 <= isolation.cpuPeriodMicros * 3 &&
    Number.isSafeInteger(isolation.uid) &&
    isolation.uid > 0 &&
    Object.keys(isolation).length === 6 &&
    launcher?.uid === isolation.uid &&
    launcher.cwd === '/workspace' &&
    launcher.stdin === (interactive ? 'pipe' : 'closed') &&
    launcher.workspaceReadOnly === true &&
    launcher.tmpBytes === SHELL_COMMAND_LIMITS.tmpBytes &&
    launcher.networkNamespaceIsolated === true &&
    launcher.loopbackOnly === true &&
    launcher.capabilitiesDropped === true &&
    Object.keys(launcher).length === 8
  )
}

const unconfirmed = () =>
  vitestError(
    'VERIFY_INPUT_UNCONFIRMED',
    'Input delivery could not be confirmed. Do not retry automatically.',
  )

// One capability per live launcher. Nothing is looked up by a user-supplied run id.
function inputPort(runId) {
  let pipe, pending, retired
  let closed = false
  const seen = new Set()

  function revoke() {
    closed = true
    pipe = undefined
    seen.clear()
    if (pending) {
      // A final ack can already be in the launcher pipe when the owner withdraws.
      // Keep only enough to validate it, never the promise or abort listener.
      const { requestId, bytes, eof, sha256 } = pending
      retired = { requestId, bytes, eof, sha256 }
      pending.detach()
      pending.reject(unconfirmed())
      pending = undefined
    }
  }

  function write(frame) {
    try {
      if (!pipe || pipe.destroyed || pipe.writableEnded) return revoke()
      // A successful local write is not a delivery acknowledgement.
      pipe.write(JSON.stringify({ ...frame, runId }) + '\n')
    } catch {
      revoke()
    }
  }

  /** @param {ShellInputRequest} request @param {AbortSignal} signal @returns {Promise<ShellInputAck>} */
  async function send(request, signal) {
    const { requestId, text, eof } = request ?? {}
    if (
      !request ||
      typeof request !== 'object' ||
      Array.isArray(request) ||
      Object.keys(request).some((key) => !['requestId', 'text', 'eof'].includes(key)) ||
      !utf8(requestId, 1024) ||
      !requestId.trim() ||
      /\p{Cc}/u.test(requestId) ||
      !utf8(text, SHELL_COMMAND_LIMITS.inputBytes) ||
      typeof eof !== 'boolean' ||
      (!text && !eof) ||
      !signal ||
      typeof signal.throwIfAborted !== 'function' ||
      typeof signal.addEventListener !== 'function' ||
      typeof signal.removeEventListener !== 'function'
    )
      throw vitestError('VERIFY_INPUT_INVALID', 'The shell input request is invalid.')
    signal.throwIfAborted()
    if (closed || !pipe) throw vitestError('VERIFY_INPUT_CLOSED', 'This shell input port is closed.')
    if (seen.has(requestId))
      throw vitestError('VERIFY_INPUT_DUPLICATE', 'This input request was already sent.')
    if (pending) throw vitestError('VERIFY_INPUT_BUSY', 'A shell input request is still pending.')

    const bytes = Buffer.from(text)
    const delivery = Promise.withResolvers()
    const cancel = () => {
      delivery.reject(unconfirmed())
      // A partial write cannot be undone. Discard the unwritten suffix without injecting EOF.
      write({ kind: 'cancelInput', requestId })
    }
    seen.add(requestId)
    pending = {
      requestId,
      bytes: bytes.length,
      eof,
      sha256: sha256(bytes),
      resolve: delivery.resolve,
      reject: delivery.reject,
      detach: () => signal.removeEventListener('abort', cancel),
    }
    signal.addEventListener('abort', cancel, { once: true })
    write({ kind: 'input', requestId, data: bytes.toString('base64'), eof })
    return delivery.promise
  }

  return {
    open(stdin, emit) {
      if (closed) return
      pipe = stdin
      emit(Object.freeze({ kind: 'input', runId, send }))
    },
    acknowledge(message) {
      const current = pending ?? retired
      if (!current || message.requestId !== current.requestId) return false
      if (message.kind === 'inputAck') {
        if (
          message.bytes !== current.bytes ||
          message.eof !== current.eof ||
          message.sha256 !== current.sha256 ||
          Object.keys(message).length !== 6
        )
          return false
        current.resolve?.({ requestId: current.requestId, bytes: current.bytes, eof: current.eof })
      } else {
        if (
          message.kind !== 'inputRejected' ||
          typeof message.closed !== 'boolean' ||
          Object.keys(message).length !== 4
        )
          return false
        current.reject?.(unconfirmed())
      }
      current.detach?.()
      pending = undefined
      retired = undefined
      if (message.eof || message.closed) revoke()
      return true
    },
    revoke,
  }
}

function session(runId, emit, interactive, command, target) {
  const port = interactive ? inputPort(runId) : undefined
  let evidence
  return {
    packet: { commandBase64: Buffer.from(command).toString('base64'), target },
    launched(message) {
      if (
        Object.hasOwn(message, 'target') ||
        !validEvidence(message, interactive) ||
        !isDeepStrictEqual(message.observedTarget, target)
      )
        return false
      const { interpreter, isolation, launcher, observedTarget } = message
      evidence = { interpreter, isolation, launcher, observedTarget }
      return true
    },
    open(stdin) {
      port?.open(stdin, emit)
    },
    acknowledge(message) {
      return port?.acknowledge(message) === true
    },
    revoke() {
      port?.revoke()
    },
    confirmed(message) {
      if (Object.hasOwn(message, 'target')) return false
      if (!evidence)
        return !['interpreter', 'isolation', 'launcher', 'observedTarget'].some((key) =>
          Object.hasOwn(message, key),
        )
      return Object.entries(evidence).every(([key, value]) => isDeepStrictEqual(value, message[key]))
    },
    evidence(complete) {
      // A transport fault cannot erase an independently verified launch observation.
      if (evidence) return complete ? evidence : { observedTarget: evidence.observedTarget }
    },
  }
}

/**
 * The trusted host authorizes the exact command and each input request. Only the isolated
 * guest receives the text. Shell output is untrusted and never doubles as input control.
 * @param {ShellCommandPlan} input
 * @param {AbortSignal} signal
 * @param {(event:ShellCommandEvent)=>void} [onEvent]
 * @returns {Promise<ShellCommandReceipt>}
 */
export async function runShellCommand(input, signal, onEvent) {
  signal.throwIfAborted()
  const plan = snapshotCommand(input, ['command', 'policyDigest', 'interactive', 'target'])
  const target = selectedTarget(plan.target, plan.distribution)
  if (target.platform === 'wsl2') plan.distribution = target.distribution
  const { command, policyDigest, interactive = false } = plan
  if (
    !utf8(command, SHELL_COMMAND_LIMITS.commandBytes) ||
    !command ||
    command.includes('\0') ||
    typeof interactive !== 'boolean' ||
    typeof policyDigest !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(policyDigest)
  )
    throw vitestError('VERIFY_PLAN_INVALID', 'The shell command, policy digest or input mode is invalid.')
  return runScriptPlan(plan, signal, onEvent, {
    guestFile,
    target,
    recipe: 'shell:command-v1',
    limits: Object.freeze({ ...SHELL_COMMAND_LIMITS, stdin: interactive ? 'pipe' : 'closed' }),
    identity: { commandSha256: sha256(command), policyDigest, interactive },
    session: (runId, emit) => session(runId, emit, interactive, command, target),
  })
}
