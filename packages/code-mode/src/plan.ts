import { Buffer } from 'node:buffer'
import { isProxy } from 'node:util/types'

// A ceiling on the host's grants. Keep the data language closed even when a
// host accidentally registers another capability as read-only.
const inputs = {
  find_files: ['query', 'cursor', 'limit'],
  list_directory: ['path', 'offset', 'limit', 'revision'],
  search_text: ['pattern', 'regex', 'caseSensitive', 'glob', 'limit', 'cursor'],
  read_file: ['path', 'offset', 'maxBytes', 'version', 'revision', 'inline'],
  review_search: ['query', 'id', 'cursor', 'limit'],
  review_read: ['id', 'offset', 'maxBytes'],
}
export const toolCount = Object.keys(inputs).length
const required: Partial<Record<CodeModeToolName, string>> = {
  search_text: 'pattern',
  read_file: 'path',
  review_search: 'query',
  review_read: 'id',
}
const maxInputBytes = 65_536

export type CodeModeToolName = keyof typeof inputs
export type CodeModeValue = string | number | boolean | { readonly id: string; readonly offset: number }

export interface CodeModeReference {
  readonly $ref: string
  readonly path: readonly (string | number)[]
}

export interface CodeModeStep {
  readonly id: string
  readonly tool: CodeModeToolName
  readonly args: Readonly<Record<string, CodeModeValue | CodeModeReference>>
}

export interface CodeModePlan {
  readonly steps: readonly CodeModeStep[]
}

export interface CodeModeCall extends CodeModeStep {
  readonly args: Readonly<Record<string, CodeModeValue>>
}

type ErrorCode =
  | 'INVALID_HOST'
  | 'INVALID_PLAN'
  | 'STEP_LIMIT_EXCEEDED'
  | 'TOOL_NOT_ALLOWED'
  | 'INVALID_REFERENCE'
  | 'INVALID_ARGUMENTS'
  | 'REFERENCE_UNAVAILABLE'
  | 'INVALID_SIGNAL'
  | 'INVALID_RESULT'

export class CodeModeError extends Error {
  readonly code: ErrorCode
  readonly stepIndex?: number

  constructor(code: ErrorCode, stepIndex?: number) {
    super(code)
    this.name = 'CodeModeError'
    this.code = code
    if (stepIndex !== undefined) this.stepIndex = stepIndex
  }
}

function data(value: object, key: string, code: ErrorCode): unknown {
  const d = Object.getOwnPropertyDescriptor(value, key)
  if (!d?.enumerable || !Object.hasOwn(d, 'value') || d.value === undefined) throw new CodeModeError(code)
  return d.value
}

// Read only own JSON data properties. In particular, validating a plan must
// never execute a getter, an iterator, a proxy trap or a toJSON method.
export function fields(value: unknown, keys: readonly string[], code: ErrorCode): Record<string, unknown> {
  if (!value || typeof value !== 'object' || isProxy(value) || Array.isArray(value))
    throw new CodeModeError(code)
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) throw new CodeModeError(code)
  const copy = Object.create(null)
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !keys.includes(key)) throw new CodeModeError(code)
    copy[key] = data(value, key, code)
  }
  return copy
}

function plainArray(value: unknown): value is unknown[] {
  return !isProxy(value) && Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype
}

export function list(value: unknown, limit: number, code: ErrorCode): unknown[] {
  if (!plainArray(value) || value.length > limit || Reflect.ownKeys(value).length !== value.length + 1)
    throw new CodeModeError(code)
  return Array.from({ length: value.length }, (_, i) => data(value, String(i), code))
}

export function isToolName(name: unknown): name is CodeModeToolName {
  return typeof name === 'string' && Object.hasOwn(inputs, name)
}

function identifier(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name) &&
    name !== 'prototype' &&
    !Object.hasOwn(Object.prototype, name)
  )
}

function index(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0)
}

function reference(value: unknown, prior: Set<string>): CodeModeReference {
  const { $ref, path } = fields(value, ['$ref', 'path'], 'INVALID_REFERENCE')
  const parts = list(path, 16, 'INVALID_REFERENCE')
  if (
    typeof $ref !== 'string' ||
    !prior.has($ref) ||
    !parts.length ||
    !parts.every((part): part is string | number => identifier(part) || index(part))
  )
    throw new CodeModeError('INVALID_REFERENCE')
  return Object.freeze({ $ref, path: Object.freeze(parts) })
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && Buffer.byteLength(value) <= maxInputBytes
}

function literal(tool: CodeModeToolName, key: string, value: unknown): CodeModeValue {
  if (key === 'cursor' && tool === 'review_search') {
    const { id, offset } = fields(value, ['id', 'offset'], 'INVALID_ARGUMENTS')
    if (text(id) && index(offset)) return Object.freeze({ id, offset })
  } else if (key === 'offset' || key === 'maxBytes' || key === 'limit') {
    if (index(value)) return value
  } else if (key === 'regex' || key === 'caseSensitive' || key === 'inline') {
    if (typeof value === 'boolean') return value
  } else if (text(value)) return value
  throw new CodeModeError('INVALID_ARGUMENTS')
}

function stepOf(value: unknown, prior: Set<string>, allowed: ReadonlySet<CodeModeToolName>): CodeModeStep {
  const { id, tool, args } = fields(value, ['id', 'tool', 'args'], 'INVALID_PLAN')
  if (!identifier(id) || prior.has(id)) throw new CodeModeError('INVALID_PLAN')
  if (!isToolName(tool) || !allowed.has(tool)) throw new CodeModeError('TOOL_NOT_ALLOWED')
  const source = fields(args, inputs[tool], 'INVALID_ARGUMENTS')
  const key = required[tool]
  if (key && !Object.hasOwn(source, key)) throw new CodeModeError('INVALID_ARGUMENTS')
  const copy: Record<string, CodeModeValue | CodeModeReference> = {}
  for (const [field, arg] of Object.entries(source)) {
    copy[field] =
      arg && typeof arg === 'object' && !isProxy(arg) && Object.hasOwn(arg, '$ref')
        ? reference(arg, prior)
        : literal(tool, field, arg)
  }
  prior.add(id)
  return Object.freeze({ id, tool, args: Object.freeze(copy) })
}

export function preview(
  input: unknown,
  allowed: ReadonlySet<CodeModeToolName>,
  maxSteps?: number,
): CodeModePlan {
  const raw = fields(input, ['steps'], 'INVALID_PLAN').steps
  if (!plainArray(raw) || !raw.length) throw new CodeModeError('INVALID_PLAN')
  if (maxSteps !== undefined && raw.length > maxSteps)
    throw new CodeModeError('STEP_LIMIT_EXCEEDED', maxSteps)

  // Account for compact JSON as we validate. Never copy an untrusted array
  // or stringify an entire oversized plan before enforcing the byte budget.
  let bytes = Buffer.byteLength('{"steps":[]}')
  const prior = new Set<string>()
  const steps: CodeModeStep[] = []
  for (let i = 0; i < raw.length; i++) {
    try {
      const step = stepOf(data(raw, String(i), 'INVALID_PLAN'), prior, allowed)
      bytes += Buffer.byteLength(JSON.stringify(step)) + (i === 0 ? 0 : 1)
      if (bytes > maxInputBytes) throw new CodeModeError('INVALID_PLAN')
      steps.push(step)
    } catch (error) {
      if (error instanceof CodeModeError) throw new CodeModeError(error.code, i)
      throw error
    }
  }
  if (Reflect.ownKeys(raw).length !== raw.length + 1) throw new CodeModeError('INVALID_PLAN')
  return Object.freeze({ steps: Object.freeze(steps) })
}

// Only parsed original content is traversable. Never follow prototypes, parse
// a nested string as code or treat data returned by a tool as another reference.
function select(node: unknown, path: CodeModeReference['path']) {
  for (const part of path) {
    if (
      !node ||
      typeof node !== 'object' ||
      Array.isArray(node) !== (typeof part === 'number') ||
      !Object.hasOwn(node, part)
    )
      throw new CodeModeError('REFERENCE_UNAVAILABLE')
    node = (node as Record<string | number, unknown>)[part]
  }
  return node
}

function isReference(arg: CodeModeValue | CodeModeReference): arg is CodeModeReference {
  return typeof arg === 'object' && Object.hasOwn(arg, '$ref')
}

interface Selection {
  readonly ref: CodeModeReference
  readonly tool: CodeModeToolName
  readonly key: string
}

export function createResolver(plan: CodeModePlan, results: Readonly<Record<string, { content: string }>>) {
  const pending = new Map<string, Selection[]>()
  for (const step of plan.steps) {
    for (const [key, ref] of Object.entries(step.args)) {
      if (!isReference(ref)) continue
      const uses = pending.get(ref.$ref) ?? []
      uses.push({ ref, tool: step.tool, key })
      pending.set(ref.$ref, uses)
    }
  }

  // Decode a source once on demand. Retain only the requested scalar values
  // and small cursors, never the whole tree or a copy per dependent step.
  const selected = new Map<CodeModeReference, CodeModeValue | { code: ErrorCode }>()
  function read(ref: CodeModeReference): CodeModeValue {
    const uses = pending.get(ref.$ref)
    if (uses) {
      let source: unknown
      try {
        source = JSON.parse(results[ref.$ref]!.content)
      } catch {
        throw new CodeModeError('REFERENCE_UNAVAILABLE')
      }
      for (const use of uses) {
        try {
          selected.set(use.ref, literal(use.tool, use.key, select(source, use.ref.path)))
        } catch (error) {
          // A bad later selector must stop its own step, not the current one.
          if (!(error instanceof CodeModeError)) throw error
          selected.set(use.ref, { code: error.code })
        }
      }
      pending.delete(ref.$ref)
    }
    const value = selected.get(ref)!
    selected.delete(ref)
    if (typeof value === 'object' && 'code' in value) throw new CodeModeError(value.code)
    return value
  }

  return (step: CodeModeStep): CodeModeCall => {
    const args: Record<string, CodeModeValue> = {}
    for (const [key, arg] of Object.entries(step.args)) {
      args[key] = isReference(arg) ? read(arg) : arg
    }
    if (Buffer.byteLength(JSON.stringify(args)) > maxInputBytes) throw new CodeModeError('INVALID_ARGUMENTS')
    return Object.freeze({ id: step.id, tool: step.tool, args: Object.freeze(args) })
  }
}
