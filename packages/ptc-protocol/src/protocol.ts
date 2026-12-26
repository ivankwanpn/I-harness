/**
 * Versioned, transport-neutral PTC wire protocol.
 *
 * This module owns only data contracts and runtime validation. It does not
 * transport frames, execute tools, sandbox a guest or enforce wall/CPU time.
 */
import {
  DEFAULT_DATA_LIMITS,
  PtcValidationError,
  cloneJsonValue,
  isPlainJsonRecord,
  jsonUtf8ByteLength,
  mergeDataLimits,
  type PtcDataLimits,
  type PtcJsonObject,
  type PtcJsonValue,
} from './json.ts'

export const PTC_PROTOCOL_VERSION = 1 as const

export interface PtcLimits extends PtcDataLimits {
  /** Maximum admitted call requests in one run, including later denied calls. */
  readonly maxCalls: number
  /** Maximum UTF-8 bytes of one encoded protocol frame. */
  readonly maxFrameBytes: number
}

export const DEFAULT_PTC_LIMITS: PtcLimits = Object.freeze({
  ...DEFAULT_DATA_LIMITS,
  maxCalls: 32,
  maxFrameBytes: 262144,
})

export type PtcLimitsOverrides = Partial<PtcLimits>

export function mergeLimits(overrides: PtcLimitsOverrides = {}): PtcLimits {
  if (!isPlainJsonRecord(overrides)) {
    throw new PtcValidationError('INVALID_LIMIT', 'limits must be a plain object')
  }
  const allowed = new Set([
    'maxCalls',
    'maxFrameBytes',
    'maxOutputBytes',
    'maxStructuredDepth',
    'maxStructuredKeys',
    'maxStructuredStringLength',
  ])
  for (const key of Object.keys(overrides)) {
    if (!allowed.has(key)) {
      throw new PtcValidationError('INVALID_LIMIT', `unknown limit: ${key}`)
    }
  }
  const positive = (value: unknown, name: string): number => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
      throw new PtcValidationError('INVALID_LIMIT', `${name} must be a positive safe integer`)
    }
    return value
  }
  const data = mergeDataLimits(overrides)
  return Object.freeze({
    ...data,
    maxCalls:
      overrides.maxCalls === undefined ? DEFAULT_PTC_LIMITS.maxCalls : positive(overrides.maxCalls, 'maxCalls'),
    maxFrameBytes:
      overrides.maxFrameBytes === undefined
        ? DEFAULT_PTC_LIMITS.maxFrameBytes
        : positive(overrides.maxFrameBytes, 'maxFrameBytes'),
  })
}

const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const CODE = /^[a-z][a-z0-9_-]{0,47}$/

export function isCanonicalToolName(value: unknown): value is string {
  return typeof value === 'string' && TOOL_NAME.test(value) && !isForbiddenName(value)
}

export function isCanonicalCallId(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER.test(value)
}

export function isCanonicalRunId(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER.test(value)
}

export function isCanonicalReason(value: unknown): value is string {
  return typeof value === 'string' && CODE.test(value)
}

export function isCanonicalErrorCode(value: unknown): value is string {
  return typeof value === 'string' && CODE.test(value)
}

export const FORBIDDEN_NAMES: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

export function isForbiddenName(value: string): boolean {
  return FORBIDDEN_NAMES.has(value)
}

export const TOOL_ERROR_CODES = Object.freeze([
  'unknown-tool',
  'invalid-arguments',
  'invalid-result',
  'denied',
  'authorization-failed',
  'tool-error',
  'cancelled',
  'run-closed',
  'call-limit',
  'duplicate-call-id',
  'invalid-frame',
  'internal-error',
] as const)
export type PtcToolErrorCode = (typeof TOOL_ERROR_CODES)[number]
const TOOL_ERROR_CODE_SET: ReadonlySet<string> = new Set(TOOL_ERROR_CODES)

export interface PtcErrorInfo {
  readonly code: string
  readonly message: string
}

export interface PtcToolErrorInfo {
  readonly code: PtcToolErrorCode
  readonly message: string
  /** Optional application code supplied by the host, separate from the wire category. */
  readonly toolCode?: string
}

export function isHostToolCode(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,95}$/.test(value)
}

// Guest -> host

export interface PtcReadyFrame {
  readonly protocol: 1
  readonly type: 'ready'
}

export interface PtcCallFrame {
  readonly protocol: 1
  readonly type: 'call'
  readonly callId: string
  readonly tool: string
  readonly args?: PtcJsonObject
}

export interface PtcCompleteFrame {
  readonly protocol: 1
  readonly type: 'complete'
  readonly value: PtcJsonValue
}

export interface PtcFailFrame {
  readonly protocol: 1
  readonly type: 'fail'
  readonly error: PtcErrorInfo
}

export type PtcGuestToHostFrame = PtcReadyFrame | PtcCallFrame | PtcCompleteFrame | PtcFailFrame

// Host -> guest

export interface PtcStartFrame {
  readonly protocol: 1
  readonly type: 'start'
  readonly runId: string
}

export interface PtcCallResultSuccessFrame {
  readonly protocol: 1
  readonly type: 'call-result'
  readonly callId: string
  readonly status: 'success'
  readonly value: PtcJsonValue
}

export interface PtcCallResultErrorFrame {
  readonly protocol: 1
  readonly type: 'call-result'
  readonly callId: string
  readonly status: 'error'
  readonly error: PtcToolErrorInfo
}

export type PtcCallResultFrame = PtcCallResultSuccessFrame | PtcCallResultErrorFrame

export interface PtcCancelFrame {
  readonly protocol: 1
  readonly type: 'cancel'
  readonly callId: string
  readonly reason: string
}

export interface PtcRevokeFrame {
  readonly protocol: 1
  readonly type: 'revoke'
  readonly reason: string
}

export type PtcHostToGuestFrame =
  | PtcStartFrame
  | PtcCallResultFrame
  | PtcCancelFrame
  | PtcRevokeFrame

export type PtcProtocolFrame = PtcGuestToHostFrame | PtcHostToGuestFrame
export type PtcFrameDirection = 'guest-to-host' | 'host-to-guest'

export interface PtcFrameValidationOptions {
  readonly direction?: PtcFrameDirection
  readonly limits?: PtcLimitsOverrides
}

const GUEST_TYPES: ReadonlySet<string> = new Set(['ready', 'call', 'complete', 'fail'])
const HOST_TYPES: ReadonlySet<string> = new Set(['start', 'call-result', 'cancel', 'revoke'])

const ALLOWED_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  ready: new Set(['protocol', 'type']),
  call: new Set(['protocol', 'type', 'callId', 'tool', 'args']),
  complete: new Set(['protocol', 'type', 'value']),
  fail: new Set(['protocol', 'type', 'error']),
  start: new Set(['protocol', 'type', 'runId']),
  'call-result': new Set(['protocol', 'type', 'callId', 'status', 'value', 'error']),
  cancel: new Set(['protocol', 'type', 'callId', 'reason']),
  revoke: new Set(['protocol', 'type', 'reason']),
}

function fail(message: string, path = '$'): never {
  throw new PtcValidationError('INVALID_FRAME', message, path)
}

function recordAt(value: unknown, path: string, label: string): Record<string, unknown> {
  if (!isPlainJsonRecord(value)) fail(`${label} must be an object`, path)
  return value
}

function checkKeys(record: Record<string, unknown>, type: string, path: string): void {
  const allowed = ALLOWED_KEYS[type]
  if (allowed === undefined) fail(`unknown frame type: ${type}`, `${path}.type`)
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) fail(`unknown field "${key}" on ${type} frame`, `${path}.${key}`)
  }
}

function textField(record: Record<string, unknown>, key: string, path: string): string {
  const value = record[key]
  if (typeof value !== 'string') fail(`${key} must be a string`, `${path}.${key}`)
  return value
}

function identifierField(record: Record<string, unknown>, key: string, path: string): string {
  const value = textField(record, key, path)
  if (!IDENTIFIER.test(value)) fail(`${key} is not a canonical identifier`, `${path}.${key}`)
  return value
}

function parseError(
  value: unknown,
  path: string,
  limits: PtcLimits,
  toolOnly: boolean,
): PtcErrorInfo | PtcToolErrorInfo {
  const record = recordAt(value, path, 'error')
  for (const key of Object.keys(record)) {
    if (key !== 'code' && key !== 'message' && !(toolOnly && key === 'toolCode'))
      fail(`unknown error field: ${key}`, `${path}.${key}`)
  }
  const code = textField(record, 'code', path)
  if (!CODE.test(code) || (toolOnly && !TOOL_ERROR_CODE_SET.has(code))) {
    fail('error code is not allowed', `${path}.code`)
  }
  const message = textField(record, 'message', path)
  if (message.length === 0) fail('error message must not be empty', `${path}.message`)
  if (message.length > limits.maxStructuredStringLength) {
    fail('error message exceeds maxStructuredStringLength', `${path}.message`)
  }
  if (Object.hasOwn(record, 'toolCode')) {
    if (!isHostToolCode(record.toolCode) || (code !== 'tool-error' && code !== 'denied'))
      fail('invalid host tool code', `${path}.toolCode`)
    return Object.freeze({ code, message, toolCode: record.toolCode }) as PtcToolErrorInfo
  }
  return Object.freeze({ code, message }) as PtcErrorInfo | PtcToolErrorInfo
}

function assertOutputBytes(value: PtcJsonValue, limits: PtcLimits, path: string): void {
  if (jsonUtf8ByteLength(value) > limits.maxOutputBytes) {
    throw new PtcValidationError('LIMIT_EXCEEDED', 'payload exceeds maxOutputBytes', path)
  }
}

/**
 * Validate and copy any PTC frame. Unknown fields, wrong types, an unsupported
 * protocol version and direction mismatches are rejected.
 */
export function parseProtocolFrame(
  input: unknown,
  options: PtcFrameValidationOptions = {},
): PtcProtocolFrame {
  const limits = mergeLimits(options.limits)
  const raw = cloneJsonValue(input, limits, false)
  if (jsonUtf8ByteLength(raw) > limits.maxFrameBytes) {
    throw new PtcValidationError('LIMIT_EXCEEDED', 'frame exceeds maxFrameBytes')
  }
  const root = recordAt(raw, '$', 'frame')
  if (root.protocol !== PTC_PROTOCOL_VERSION) {
    fail(`unsupported or missing protocol version (expected ${PTC_PROTOCOL_VERSION})`, '$.protocol')
  }
  const type = textField(root, 'type', '$')
  const isGuest = GUEST_TYPES.has(type)
  const isHost = HOST_TYPES.has(type)
  if (!isGuest && !isHost) fail(`unknown frame type: ${type}`, '$.type')
  if (options.direction === 'guest-to-host' && !isGuest) {
    fail(`frame "${type}" is not a guest-to-host frame`, '$.type')
  }
  if (options.direction === 'host-to-guest' && !isHost) {
    fail(`frame "${type}" is not a host-to-guest frame`, '$.type')
  }
  checkKeys(root, type, '$')

  switch (type) {
    case 'ready':
      return Object.freeze({ protocol: 1, type: 'ready' })
    case 'call': {
      const callId = identifierField(root, 'callId', '$')
      const tool = textField(root, 'tool', '$')
      if (!isCanonicalToolName(tool)) fail('tool is not a canonical tool name', '$.tool')
      if (root.args === undefined) return Object.freeze({ protocol: 1, type: 'call', callId, tool })
      if (!isPlainJsonRecord(root.args)) fail('args must be a JSON object', '$.args')
      const args = root.args as PtcJsonObject
      assertOutputBytes(args, limits, '$.args')
      return Object.freeze({ protocol: 1, type: 'call', callId, tool, args })
    }
    case 'complete': {
      if (!Object.hasOwn(root, 'value')) fail('complete requires value', '$.value')
      const value = root.value as PtcJsonValue
      assertOutputBytes(value, limits, '$.value')
      return Object.freeze({ protocol: 1, type: 'complete', value })
    }
    case 'fail': {
      const error = parseError(root.error, '$.error', limits, false)
      return Object.freeze({ protocol: 1, type: 'fail', error })
    }
    case 'start': {
      const runId = identifierField(root, 'runId', '$')
      return Object.freeze({ protocol: 1, type: 'start', runId })
    }
    case 'call-result': {
      const callId = identifierField(root, 'callId', '$')
      const status = textField(root, 'status', '$')
      if (status === 'success') {
        if (!Object.hasOwn(root, 'value')) fail('successful call-result requires value', '$.value')
        if (Object.hasOwn(root, 'error')) fail('successful call-result must not include error', '$.error')
        const value = root.value as PtcJsonValue
        assertOutputBytes(value, limits, '$.value')
        return Object.freeze({ protocol: 1, type: 'call-result', callId, status: 'success', value })
      }
      if (status === 'error') {
        if (Object.hasOwn(root, 'value')) fail('error call-result must not include value', '$.value')
        if (!Object.hasOwn(root, 'error')) fail('error call-result requires error', '$.error')
        const error = parseError(root.error, '$.error', limits, true) as PtcToolErrorInfo
        return Object.freeze({ protocol: 1, type: 'call-result', callId, status: 'error', error })
      }
      fail('call-result status must be "success" or "error"', '$.status')
      break
    }
    case 'cancel': {
      const callId = identifierField(root, 'callId', '$')
      const reason = textField(root, 'reason', '$')
      if (!CODE.test(reason)) fail('reason must be a canonical code', '$.reason')
      return Object.freeze({ protocol: 1, type: 'cancel', callId, reason })
    }
    case 'revoke': {
      const reason = textField(root, 'reason', '$')
      if (!CODE.test(reason)) fail('reason must be a canonical code', '$.reason')
      return Object.freeze({ protocol: 1, type: 'revoke', reason })
    }
  }
  fail(`unknown frame type: ${type}`, '$.type')
}

export function parseGuestFrame(
  input: unknown,
  options: Omit<PtcFrameValidationOptions, 'direction'> = {},
): PtcGuestToHostFrame {
  return parseProtocolFrame(input, { ...options, direction: 'guest-to-host' }) as PtcGuestToHostFrame
}

export function parseHostFrame(
  input: unknown,
  options: Omit<PtcFrameValidationOptions, 'direction'> = {},
): PtcHostToGuestFrame {
  return parseProtocolFrame(input, { ...options, direction: 'host-to-guest' }) as PtcHostToGuestFrame
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

/** Validate and serialize a frame. Oversize frames are rejected, never truncated. */
export function encodeFrame(frame: unknown, options: PtcFrameValidationOptions = {}): string {
  const validated = parseProtocolFrame(frame, options)
  return JSON.stringify(validated)
}

/**
 * Decode untrusted wire text/bytes. Invalid UTF-8, malformed JSON, oversize
 * frames and schema-invalid frames throw PtcValidationError.
 */
export function decodeFrame(
  wire: string | Uint8Array,
  options: PtcFrameValidationOptions = {},
): PtcProtocolFrame {
  const limits = mergeLimits(options.limits)
  let text: string
  if (typeof wire === 'string') {
    if (encoder.encode(wire).byteLength > limits.maxFrameBytes) {
      throw new PtcValidationError('LIMIT_EXCEEDED', 'frame exceeds maxFrameBytes')
    }
    text = wire
  } else if (wire instanceof Uint8Array) {
    if (wire.byteLength > limits.maxFrameBytes) {
      throw new PtcValidationError('LIMIT_EXCEEDED', 'frame exceeds maxFrameBytes')
    }
    try {
      text = decoder.decode(wire)
    } catch {
      throw new PtcValidationError('INVALID_JSON', 'frame is not valid UTF-8')
    }
  } else {
    throw new PtcValidationError('INVALID_JSON', 'frame must be text or UTF-8 bytes')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new PtcValidationError('INVALID_JSON', 'frame is not valid JSON')
  }
  return parseProtocolFrame(parsed, options)
}
