/**
 * QuickJS worker thread. This file is the only place QuickJS is instantiated.
 *
 * Isolation model:
 * - The guest runs inside QuickJS-ng compiled to WebAssembly (RELEASE_SYNC).
 * - Guest timer functions are created inside QuickJS. Only numeric timer ids
 *   cross back to the guest. No Node object or API is installed on its global.
 * - Private bridges are passed directly to the SDK and timer factories.
 *   Guest code only uses them through their QuickJS closures.
 * - Guest -> host frames are validated and canonically encoded here, then
 *   re-validated by the parent supervisor and the protocol broker.
 * - Host -> guest replies arrive from the parent as validated PTC frames,
 *   are copied into the guest via JSON text, and settle guest promises.
 */
import { parentPort, workerData } from 'node:worker_threads'
import { stripTypeScriptTypes } from 'node:module'
import { compileScopedProgram, scopeDriver } from './scoped-program.ts'
import {
  PtcValidationError,
  decodeFrame,
  encodeFrame,
  isCanonicalCallId,
  isCanonicalToolName,
  isPlainJsonRecord,
  type PtcCallResultFrame,
  type PtcGuestToHostFrame,
  type PtcHostToGuestFrame,
  type PtcJsonObject,
  type PtcJsonValue,
  type PtcLimits,
} from '@ih-neo/ptc-protocol'
import {
  RELEASE_SYNC,
  newQuickJSWASMModule,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
} from 'quickjs-emscripten'
import { parseDeadlineEnvelope, parseFrameEnvelope, parseInitData, type QuickJsInitData } from './envelopes.ts'

const MAX_JOBS_PER_BATCH = 10_000
const MAX_ERROR_MESSAGE_LENGTH = 1024
const MAX_PENDING_TIMERS = 256

interface WorkerState {
  disposed: boolean
  outcomeSent: boolean
  interruptReason: string | null
}

let port = parentPort
if (port === null) {
  throw new Error('ptc-quickjs worker must run inside a worker thread')
}
const channel = port

let init: QuickJsInitData | null = null
let limits: PtcLimits | null = null
let runtime: QuickJSRuntime | null = null
let context: QuickJSContext | null = null
let resultHandle: QuickJSHandle | null = null
let jsonParse: QuickJSHandle | null = null
let jsonStringify: QuickJSHandle | null = null
let sendCallFn: QuickJSHandle | null = null
let softDeadlineAt = 0
const ownedHandles: QuickJSHandle[] = []
const pendingCalls = new Map<string, QuickJSDeferredPromise>()
const state: WorkerState = { disposed: false, outcomeSent: false, interruptReason: null }
let revoked = false
let driver: QuickJSHandle | null = null
let savedNames: readonly string[] = []

// Keep callbacks and their arguments in the guest heap. The worker holds one
// handle per live timer and never exposes the host's timer object to QuickJS.
const timers = new Map<number, { callback: QuickJSHandle; timer: ReturnType<typeof setTimeout> }>()
let nextTimerId = 0

function dropTimer(id: number): void {
  const entry = timers.get(id)
  if (!entry) return
  timers.delete(id)
  clearTimeout(entry.timer)
  safeDisposeHandle(entry.callback)
}

function clearTimers(): void {
  for (const id of timers.keys()) dropTimer(id)
}

function fireTimer(owner: string, id: number, repeat: boolean): void {
  const entry = timers.get(id)
  if (!entry || init?.runId !== owner || !context || state.disposed || state.outcomeSent || revoked) return
  // A callback can cancel its own interval. Retain its handle through the call.
  const callback = entry.callback.dup()
  if (!repeat) dropTimer(id)
  try {
    const result = context.callFunction(callback, context.undefined)
    safeDisposeHandle(callback)
    if (result.error) {
      const message = describeGuestError(result.error)
      safeDisposeHandle(result.error)
      failFromErrorText(message, 'guest-error')
      return
    }
    safeDisposeHandle(result.value)
    pump()
  } catch {
    safeDisposeHandle(callback)
    sendFail('runtime-error', 'The guest timer could not run.')
  }
}

function installTimers(ctx: QuickJSContext): void {
  const factory = ctx.unwrapResult(ctx.evalCode(`((schedule, cancel) => {
    const register = repeat => (fn, delay = 0, ...args) => {
      if (typeof fn !== "function") throw new TypeError("Expected a timer callback")
      return schedule(() => fn(...args), +delay, repeat)
    }
    const clear = id => { if (typeof id === "number") cancel(id) }
    Object.defineProperties(globalThis, {
      setTimeout: {value: register(0)}, clearTimeout: {value: clear},
      setInterval: {value: register(1)}, clearInterval: {value: clear}
    })
  })`, 'ptc-timers.js', { type: 'global' }))
  const schedule = ctx.newFunction('schedule', (fn, delay, interval) => {
    const owner = init?.runId
    if (!owner || state.outcomeSent || revoked) throw Error('The PTC run is closed.')
    if (timers.size >= MAX_PENDING_TIMERS) throw Error('Too many pending timers.')
    const ms = ctx.getNumber(delay)
    if (!Number.isFinite(ms) || ms > 0x7fffffff) throw Error('Invalid timer delay.')
    const id = ++nextTimerId
    const repeat = ctx.getNumber(interval) === 1
    const fire = () => fireTimer(owner, id, repeat)
    const timeout = Math.max(1, Math.trunc(ms))
    timers.set(id, { callback: fn.dup(), timer: repeat ? setInterval(fire, timeout) : setTimeout(fire, timeout) })
    return ctx.newNumber(id)
  })
  const cancel = ctx.newFunction('cancel', id => dropTimer(ctx.getNumber(id)))
  try {
    ctx.unwrapResult(ctx.callFunction(factory, ctx.undefined, schedule, cancel)).dispose()
  } finally {
    factory.dispose()
    schedule.dispose()
    cancel.dispose()
  }
}

function safeDisposeHandle(handle: QuickJSHandle | null | undefined): void {
  if (handle === null || handle === undefined) return
  try {
    if (handle.alive) handle.dispose()
  } catch {
    // Cleanup is best-effort; runtime.dispose() still releases the whole heap.
  }
}

/** Replace lone surrogates and fit a guest-controlled message inside protocol limits. */
function sanitizeMessage(raw: unknown, maxLength: number, fallback: string): string {
  if (maxLength < 1) return ''
  let text = typeof raw === 'string' ? raw : fallback
  let wellFormed = ''
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const low = text.charCodeAt(index + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        wellFormed += text[index]! + text[index + 1]!
        index += 1
      } else {
        wellFormed += '\ufffd'
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      wellFormed += '\ufffd'
    } else {
      wellFormed += text[index]!
    }
  }
  if (wellFormed.length === 0) wellFormed = fallback
  const cap = Math.min(maxLength, MAX_ERROR_MESSAGE_LENGTH)
  if (wellFormed.length > cap) {
    let cut = wellFormed.slice(0, cap)
    const last = cut.charCodeAt(cut.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
    wellFormed = cut.length > 0 ? cut : '\ufffd'
  }
  return wellFormed
}

function postGuestFrame(frame: PtcGuestToHostFrame, wire?: string): boolean {
  if (init === null || limits === null) return false
  let text = wire
  if (text === undefined) {
    try {
      text = encodeFrame(frame, { direction: 'guest-to-host', limits })
    } catch {
      return false
    }
  }
  try {
    channel.postMessage({ kind: 'frame', runId: init.runId, frame: text })
    return true
  } catch {
    return false
  }
}

function disposeQuickJs(): void {
  if (state.disposed) return
  state.disposed = true
  clearTimers()
  for (const deferred of pendingCalls.values()) {
    try {
      deferred.dispose()
    } catch {
      // ignored, runtime disposal below
    }
  }
  pendingCalls.clear()
  for (const handle of ownedHandles) safeDisposeHandle(handle)
  ownedHandles.length = 0
  safeDisposeHandle(resultHandle)
  resultHandle = null
  safeDisposeHandle(jsonParse)
  safeDisposeHandle(jsonStringify)
  safeDisposeHandle(driver)
  driver = null
  jsonParse = null
  jsonStringify = null
  sendCallFn = null
  const currentContext = context
  const currentRuntime = runtime
  context = null
  runtime = null
  try {
    currentContext?.dispose()
  } catch {
    // Leaked guest handles (if any) do not prevent releasing the wasm heap.
  }
  try {
    currentRuntime?.dispose()
  } catch {
    // ignored during teardown
  }
}

function sendFail(code: string, rawMessage: unknown, fallback = 'Guest execution failed.'): void {
  if (state.outcomeSent) return
  state.outcomeSent = true
  const maxLength = limits?.maxStructuredStringLength ?? 1024
  const preferred = sanitizeMessage(rawMessage, maxLength, fallback)
  const candidates = preferred === fallback ? [fallback] : [preferred, fallback]
  let sent = false
  if (limits !== null && init !== null) {
    for (const message of candidates) {
      if (message.length === 0) continue
      try {
        const wire = encodeFrame(
          { protocol: 1, type: 'fail', error: { code, message } },
          { direction: 'guest-to-host', limits },
        )
        channel.postMessage({ kind: 'frame', runId: init.runId, frame: wire })
        sent = true
        break
      } catch {
        // Try the short fallback; tiny protocol limits may forbid any fail frame.
      }
    }
  }
  disposeQuickJs()
  if (!sent) {
    // The parent treats an exit without an outcome as a structured runtime failure.
    try {
      channel.close()
    } catch {
      // ignore
    }
  }
}

function sendComplete(wire: string): void {
  if (state.outcomeSent) return
  state.outcomeSent = true
  clearTimers()
  // Never carry an outstanding call or a pending microtask into a different
  // admission. A clean scope keeps only its guest VM and captured bindings.
  const keep = init?.language === 'scoped-typescript' && driver && !revoked &&
    pendingCalls.size === 0 && !runtime?.hasPendingJob()
  if (keep) {
    safeDisposeHandle(resultHandle)
    resultHandle = null
    for (const handle of ownedHandles) safeDisposeHandle(handle)
    ownedHandles.length = 0
    sendCallFn = null
  }
  try {
    if (keep) channel.postMessage({ kind: 'retained', runId: init!.runId })
    channel.postMessage({ kind: 'frame', runId: init!.runId, frame: wire })
  } catch {
    disposeQuickJs()
    channel.close()
    return
  }
  if (!keep) disposeQuickJs()
}

function handleErrorText(raw: string): { readonly code: string; readonly message: string } {
  const text = raw.length > 0 ? raw : 'Guest execution failed.'
  if (state.interruptReason === 'timeout' || /(^|\b)InternalError:\s*interrupted\b/.test(text)) {
    return { code: 'timeout', message: 'Guest execution exceeded the wall-time limit.' }
  }
  if (/out of memory/i.test(text)) {
    return { code: 'memory-limit', message: 'Guest execution exceeded the configured memory limit.' }
  }
  return { code: 'guest-error', message: text }
}

function failFromErrorText(raw: string, fallbackCode: string): void {
  if (state.outcomeSent || state.disposed) return
  if (fallbackCode === 'compile-error') {
    if (state.interruptReason === 'timeout' || /(^|\b)InternalError:\s*interrupted\b/.test(raw)) {
      sendFail('timeout', 'Guest execution exceeded the wall-time limit.')
      return
    }
    if (/out of memory/i.test(raw)) {
      sendFail('memory-limit', 'Guest execution exceeded the configured memory limit.')
      return
    }
    const syntax = /^\s*SyntaxError\b/.test(raw)
    sendFail(syntax ? 'compile-error' : 'guest-error', raw)
    return
  }
  if (fallbackCode === 'runtime-error') {
    sendFail('runtime-error', 'The guest runtime could not complete the run.')
    return
  }
  const mapped = handleErrorText(raw)
  sendFail(mapped.code, mapped.message)
}

function describeGuestError(handle: QuickJSHandle): string {
  if (context === null) return ''
  try {
    const dumped: unknown = context.dump(handle)
    if (typeof dumped === 'string') return dumped
    if (isPlainJsonRecord(dumped)) {
      const name = typeof dumped.name === 'string' ? dumped.name : 'Error'
      const message = typeof dumped.message === 'string' ? dumped.message : ''
      return message.length > 0 ? `${name}: ${message}` : name
    }
    return typeof dumped === 'undefined' ? '' : String(dumped)
  } catch {
    return ''
  }
}

function makeGuestError(code: string, message: string): QuickJSHandle | null {
  if (context === null) return null
  let handle: QuickJSHandle | null = null
  try {
    handle = context.newError({ name: 'PtcToolCallError', message })
    const codeHandle = context.newString(code)
    try {
      context.setProp(handle, 'code', codeHandle)
    } finally {
      codeHandle.dispose()
    }
    return handle
  } catch {
    safeDisposeHandle(handle)
    return null
  }
}

function rejectDeferred(deferred: QuickJSDeferredPromise, code: string, message: string): void {
  if (context === null || state.disposed) {
    try {
      deferred.dispose()
    } catch {
      // ignore
    }
    return
  }
  const safeMessage = sanitizeMessage(message, limits?.maxStructuredStringLength ?? 1024, 'Tool call failed.')
  const errorHandle = makeGuestError(code, safeMessage.length > 0 ? safeMessage : 'x')
  if (errorHandle === null) {
    try {
      deferred.reject()
    } catch {
      // ignore
    }
    return
  }
  try {
    deferred.reject(errorHandle)
  } finally {
    safeDisposeHandle(errorHandle)
  }
}

function resolveDeferred(deferred: QuickJSDeferredPromise, value: PtcJsonValue): void {
  if (context === null || jsonParse === null || state.disposed) {
    rejectDeferred(deferred, 'bridge-error', 'The guest runtime is no longer active.')
    return
  }
  let text: string
  try {
    const serialized = JSON.stringify(value)
    if (typeof serialized !== 'string') {
      rejectDeferred(deferred, 'invalid-result', 'Tool result is not valid structured JSON.')
      return
    }
    text = serialized
  } catch {
    rejectDeferred(deferred, 'invalid-result', 'Tool result is not valid structured JSON.')
    return
  }
  let textHandle: QuickJSHandle | null = null
  let parsed: { readonly value: QuickJSHandle } | { readonly error: QuickJSHandle } | null = null
  try {
    textHandle = context.newString(text)
    const result = context.callFunction(jsonParse, context.undefined, textHandle)
    if ('error' in result) {
      const errorHandle = result.error
      try {
        safeDisposeHandle(errorHandle)
      } finally {
        rejectDeferred(deferred, 'invalid-result', 'Tool result could not be delivered to the guest.')
      }
      return
    }
    parsed = { value: result.value }
    deferred.resolve(parsed.value)
  } catch {
    try {
      rejectDeferred(deferred, 'bridge-error', 'Tool result could not be delivered to the guest.')
    } catch {
      // ignore
    }
  } finally {
    safeDisposeHandle(textHandle)
    if (parsed !== null) safeDisposeHandle(parsed.value)
  }
}

function pump(): void {
  if (state.disposed || state.outcomeSent || context === null || runtime === null || resultHandle === null) return
  const currentContext = context
  const currentRuntime = runtime
  try {
    const step = currentRuntime.executePendingJobs(MAX_JOBS_PER_BATCH)
    const stepError = step.error
    if (stepError !== undefined) {
      const message = describeGuestError(stepError)
      safeDisposeHandle(stepError)
      failFromErrorText(message, 'guest-error')
      return
    }
    if ((step.value as number) >= MAX_JOBS_PER_BATCH && currentRuntime.hasPendingJob()) {
      setImmediate(pump)
    }
    if (state.disposed || state.outcomeSent) return
    const promise = currentContext.getPromiseState(resultHandle)
    if (promise.type === 'fulfilled') {
      finishFulfilled(promise.value)
    } else if (promise.type === 'rejected') {
      const message = describeGuestError(promise.error)
      safeDisposeHandle(promise.error)
      failFromErrorText(message, 'guest-error')
    }
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error)
    failFromErrorText(raw, 'guest-error')
  }
}

function finishFulfilled(valueHandle: QuickJSHandle): void {
  const currentContext = context
  if (currentContext === null || jsonStringify === null || limits === null) {
    safeDisposeHandle(valueHandle)
    sendFail('runtime-error', 'The guest runtime is no longer active.')
    return
  }
  let value: PtcJsonValue | null = null
  let failure: [code: string, message: string] | undefined
  try {
    if (currentContext.typeof(valueHandle) !== 'undefined') {
      const stringified = currentContext.callFunction(jsonStringify, currentContext.undefined, valueHandle)
      const stringifyError = stringified.error
      if (stringifyError !== undefined) {
        const message = describeGuestError(stringifyError)
        safeDisposeHandle(stringifyError)
        failure = ['invalid-result', `The guest result is not JSON-serializable: ${message}`]
        return
      }
      const stringHandle = stringified.value as QuickJSHandle
      try {
        if (currentContext.typeof(stringHandle) !== 'string') {
          failure = ['invalid-result', 'The guest result is not JSON-serializable.']
          return
        }
        const text = currentContext.getString(stringHandle)
        const byteLength = Buffer.byteLength(text, 'utf8')
        if (byteLength > limits.maxOutputBytes) {
          failure = ['output-limit', 'The guest result exceeds the configured maxOutputBytes.']
          return
        }
        try {
          value = JSON.parse(text) as PtcJsonValue
        } catch {
          failure = ['invalid-result', 'The guest result is not valid JSON.']
          return
        }
      } finally {
        safeDisposeHandle(stringHandle)
      }
    }
  } finally {
    safeDisposeHandle(valueHandle)
    // sendFail disposes the VM. Release both local handles before teardown.
    if (failure) sendFail(...failure)
  }
  if (state.disposed || state.outcomeSent || limits === null) return
  const candidate = { protocol: 1 as const, type: 'complete' as const, value }
  try {
    const wire = encodeFrame(candidate, { direction: 'guest-to-host', limits })
    sendComplete(wire)
  } catch (error) {
    if (error instanceof PtcValidationError && error.code === 'LIMIT_EXCEEDED') {
      sendFail('output-limit', 'The guest result exceeds the configured protocol output or frame limit.')
    } else {
      sendFail('invalid-result', 'The guest result is not valid structured JSON.')
    }
  }
}

function sendCallRequest(requestHandle: QuickJSHandle): QuickJSHandle {
  const currentContext = context
  if (currentContext === null || limits === null) throw new Error('Guest runtime is not initialized.')
  const deferred = currentContext.newPromise()
  try {
    if (revoked) {
      rejectDeferred(deferred, 'run-closed', 'The guest run is closed.')
      return deferred.handle
    }
    const dumped: unknown = currentContext.dump(requestHandle)
    if (!isPlainJsonRecord(dumped)) {
      rejectDeferred(deferred, 'invalid-arguments', 'sendCall expects a request object.')
      return deferred.handle
    }
    for (const key of Object.keys(dumped)) {
      if (key !== 'callId' && key !== 'tool' && key !== 'args') {
        rejectDeferred(deferred, 'invalid-arguments', `Unexpected sendCall request field: ${key}`)
        return deferred.handle
      }
    }
    const callId = dumped.callId
    const tool = dumped.tool
    if (typeof callId !== 'string' || !isCanonicalCallId(callId)) {
      rejectDeferred(deferred, 'invalid-arguments', 'sendCall request callId is not canonical.')
      return deferred.handle
    }
    if (typeof tool !== 'string' || !isCanonicalToolName(tool)) {
      rejectDeferred(deferred, 'invalid-arguments', 'sendCall request tool name is not canonical.')
      return deferred.handle
    }
    if (pendingCalls.has(callId)) {
      rejectDeferred(deferred, 'duplicate-call-id', 'callId is already pending in this run.')
      return deferred.handle
    }
    if (pendingCalls.size >= limits.maxCalls) {
      rejectDeferred(deferred, 'call-limit', 'Too many tool calls are pending in this run.')
      return deferred.handle
    }
    let frame: PtcGuestToHostFrame
    if (!Object.hasOwn(dumped, 'args') || dumped.args === undefined) {
      frame = { protocol: 1, type: 'call', callId, tool }
    } else {
      if (!isPlainJsonRecord(dumped.args)) {
        rejectDeferred(deferred, 'invalid-arguments', 'sendCall request args must be a plain object.')
        return deferred.handle
      }
      frame = { protocol: 1, type: 'call', callId, tool, args: dumped.args as PtcJsonObject }
    }
    let wire: string
    try {
      wire = encodeFrame(frame, { direction: 'guest-to-host', limits })
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'frame validation failed'
      rejectDeferred(deferred, 'invalid-arguments', `Tool call request was rejected: ${detail}`)
      return deferred.handle
    }
    pendingCalls.set(callId, deferred)
    if (!postGuestFrame(frame, wire)) {
      pendingCalls.delete(callId)
      rejectDeferred(deferred, 'bridge-error', 'The host supervisor is not reachable.')
    }
    return deferred.handle
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'request conversion failed'
    try {
      rejectDeferred(deferred, 'invalid-arguments', `Tool call request was rejected: ${detail}`)
    } catch {
      // ignore
    }
    return deferred.handle
  }
}

function applyCallResult(frame: PtcCallResultFrame): void {
  const deferred = pendingCalls.get(frame.callId)
  if (deferred === undefined) return // late, duplicated or unknown reply: ignored
  pendingCalls.delete(frame.callId)
  // The generated SDK's sendCall contract resolves with the authoritative
  // call-result frame (both success and typed error statuses).
  resolveDeferred(deferred, frame as unknown as PtcJsonValue)
  pump()
}

function receiveHostFrame(frame: PtcHostToGuestFrame): void {
  if (state.disposed || state.outcomeSent) return
  if (frame.type === 'call-result') {
    applyCallResult(frame)
    return
  }
  if (frame.type === 'cancel') {
    const deferred = pendingCalls.get(frame.callId)
    if (deferred !== undefined) {
      pendingCalls.delete(frame.callId)
      rejectDeferred(deferred, 'cancelled', 'Tool call was cancelled by the host.')
      pump()
    }
    return
  }
  if (frame.type === 'revoke') {
    revoked = true
    clearTimers()
    for (const [callId, deferred] of pendingCalls) {
      pendingCalls.delete(callId)
      rejectDeferred(deferred, 'run-closed', 'The host revoked this run.')
    }
    pump()
    return
  }
  sendFail('internal-error', 'Host sent an unexpected frame type.')
}

function initialize(): void {
  const parsedInit = parseInitData(workerData)
  init = parsedInit
  limits = parsedInit.limits
  void runGuest(parsedInit)
}

// Type erasure is the only host transformation. All values, formatting and calls
// remain in the bounded guest. No function constructed here executes on Node.
function typedProgram(source: string): string {
  const body = stripTypeScriptTypes(
    '(async function (tools, inspect, console) {\n"use strict";\n' + source + '\n})',
    { mode: 'strip' },
  )
  return [
    '(async function (tools) {',
    '  "use strict";',
    '  const output = [];',
    '  function inspect(...values) {',
    '    for (const value of values) {',
    '      let snapshot;',
    '      try { snapshot = JSON.stringify(value); } catch {}',
    '      output.push(snapshot === undefined ? String(value) : JSON.parse(snapshot));',
    '    }',
    '  }',
    '  const console = Object.freeze({ log: inspect, info: inspect, warn: inspect, error: inspect });',
    '  const value = await (' + body + ')(tools, inspect, console);',
    '  if (output.length) return output.length === 1 ? output[0] : output;',
    '  return value === undefined ? null : value;',
    '})',
  ].join('\n')
}

async function runGuest(parsedInit: QuickJsInitData): Promise<void> {
  try {
    softDeadlineAt = parsedInit.worker.softDeadlineAt
    if (!runtime || !context) {
      const QuickJS = await newQuickJSWASMModule(RELEASE_SYNC)
      if (state.outcomeSent) return
      runtime = QuickJS.newRuntime()
      runtime.setInterruptHandler(() => {
        if (Date.now() >= softDeadlineAt) {
          state.interruptReason = 'timeout'
          return true
        }
        return false
      })
      runtime.setMemoryLimit(parsedInit.worker.memoryLimitBytes)
      runtime.setMaxStackSize(parsedInit.worker.maxStackSizeBytes)
      context = runtime.newContext()
      installTimers(context)
      const jsonObject = context.getProp(context.global, 'JSON')
      try {
        jsonParse = context.getProp(jsonObject, 'parse')
        jsonStringify = context.getProp(jsonObject, 'stringify')
      } finally {
        jsonObject.dispose()
      }
      if (parsedInit.language === 'scoped-typescript') {
        const created = context.evalCode(scopeDriver, 'ptc-scope.js', { type: 'global' })
        if (created.error) {
          safeDisposeHandle(created.error)
          sendFail('runtime-error', 'The scoped TypeScript environment could not start.')
          return
        }
        driver = created.value
      }
    }
    const currentContext = context
    const owner = parsedInit.runId
    sendCallFn = currentContext.newFunction('sendCall', (request) => {
      if (init?.runId !== owner) throw new Error('This tool binding belongs to an earlier step. Use tools again.')
      return sendCallRequest(request)
    })
    ownedHandles.push(sendCallFn)

    const sdkResult = currentContext.evalCode(parsedInit.sdkSource, 'ptc-sdk.js', { type: 'global' })
    const sdkError = sdkResult.error
    if (sdkError !== undefined) {
      const message = describeGuestError(sdkError)
      safeDisposeHandle(sdkError)
      sendFail('runtime-error', `The generated tool SDK failed to initialize: ${message}`)
      return
    }
    const createTools = sdkResult.value as QuickJSHandle
    const toolsResult = currentContext.callFunction(createTools, currentContext.undefined, sendCallFn)
    safeDisposeHandle(createTools)
    const toolsError = toolsResult.error
    if (toolsError !== undefined) {
      const message = describeGuestError(toolsError)
      safeDisposeHandle(toolsError)
      sendFail('runtime-error', 'The generated tool SDK failed to initialize.')
      return
    }
    const toolsHandle = toolsResult.value as QuickJSHandle
    ownedHandles.push(toolsHandle)

    let wrapper: string
    try {
      if (parsedInit.language === 'scoped-typescript') {
        const program = compileScopedProgram(parsedInit.code, savedNames)
        wrapper = program.code
        savedNames = program.names
      } else {
        wrapper = parsedInit.language === 'typescript'
          ? typedProgram(parsedInit.code)
          : [
              '(function (tools) {',
              '  "use strict";',
              '  return (async function () {',
              parsedInit.code,
              '  })();',
              '})',
            ].join('\n')
      }
    } catch (cause) {
      sendFail('compile-error', cause instanceof Error ? cause.message : 'Invalid TypeScript program.')
      return
    }
    const wrapperResult = currentContext.evalCode(wrapper, 'ptc-guest.js', { type: 'global' })
    const wrapperError = wrapperResult.error
    if (wrapperError !== undefined) {
      const message = describeGuestError(wrapperError)
      safeDisposeHandle(wrapperError)
      failFromErrorText(message, 'compile-error')
      return
    }
    const wrapperFn = wrapperResult.value as QuickJSHandle
    const callResult = driver
      ? currentContext.callFunction(driver, currentContext.undefined, wrapperFn, toolsHandle)
      : currentContext.callFunction(wrapperFn, currentContext.undefined, toolsHandle)
    safeDisposeHandle(wrapperFn)
    const callError = callResult.error
    if (callError !== undefined) {
      const message = describeGuestError(callError)
      safeDisposeHandle(callError)
      failFromErrorText(message, 'guest-error')
      return
    }
    resultHandle = callResult.value as QuickJSHandle
    pump()
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error)
    failFromErrorText(raw, 'guest-error')
  }
}

channel.on('message', (raw: unknown) => {
  if (state.outcomeSent && !state.disposed && driver && isPlainJsonRecord(raw) && raw.kind === 'init') {
    try {
      const next = parseInitData(raw)
      if (next.language !== 'scoped-typescript' || next.runId === init?.runId)
        throw new Error('Invalid program owner.')
      init = next
      limits = next.limits
      state.outcomeSent = false
      state.interruptReason = null
      void runGuest(next)
    } catch {
      disposeQuickJs()
      channel.close()
    }
    return
  }
  if (state.disposed || state.outcomeSent || init === null || limits === null) return
  if (isPlainJsonRecord(raw) && raw.kind === 'deadline') {
    let envelope
    try {
      envelope = parseDeadlineEnvelope(raw, init.runId)
    } catch {
      sendFail('internal-error', 'Host supervisor sent an invalid deadline envelope.')
      return
    }
    // Host-authoritative deadline extension while the guest is idle waiting
    // for a host call result. Never move the soft deadline backwards.
    if (envelope.softDeadlineAt >= softDeadlineAt) softDeadlineAt = envelope.softDeadlineAt
    return
  }
  let envelope
  try {
    envelope = parseFrameEnvelope(raw, init.runId)
  } catch {
    sendFail('internal-error', 'Host supervisor sent an invalid envelope.')
    return
  }
  let frame
  try {
    frame = decodeFrame(envelope.frame, { direction: 'host-to-guest', limits })
  } catch {
    sendFail('internal-error', 'Host supervisor sent an invalid frame.')
    return
  }
  receiveHostFrame(frame as PtcHostToGuestFrame)
})

channel.on('error', () => {
  disposeQuickJs()
})

try {
  initialize()
} catch {
  sendFail('runtime-error', 'The guest runtime could not be initialized.')
}
