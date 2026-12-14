import { addAbortListener } from 'node:events'
import { isProxy } from 'node:util/types'

const outcomes = ['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'] as const
const waits = ['question/pending', 'approval/pending'] as const
const eventTypes = [...outcomes, ...waits]
type Wait = (typeof waits)[number]

export type HookEvent =
  | { readonly type: (typeof outcomes)[number]; readonly revision: number }
  | { readonly type: Wait }

export type HookHandler = (event: HookEvent, signal: AbortSignal) => void | Promise<void>

export interface HookGrant {
  readonly workspaceId: string
  readonly name: string
  readonly events: readonly HookEvent['type'][]
}

export interface SessionHookOptions {
  readonly workspaceId: string
  readonly afterRevision: number
  readonly handlers: Readonly<Record<string, HookHandler>>
  readonly grants: readonly HookGrant[]
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface HookResult {
  readonly name: string
  readonly status: 'completed' | 'failed' | 'cancelled' | 'timed-out'
}

export interface SessionHooks {
  /** Last observed commit in this generation, including unselected facts. */
  readonly revision: number
  committed(record: {
    readonly revision: number
    readonly fact: { readonly type: string }
  }): Promise<readonly HookResult[]>
  /** Supply both edges of a live human wait. Repeated active updates are coalesced. */
  pending(type: Wait, active: boolean): Promise<readonly HookResult[]>
  dispose(): void
}

type ErrorCode = 'INVALID_OPTIONS' | 'INVALID_GRANT' | 'WORKSPACE_MISMATCH' | 'UNKNOWN_HANDLER' | 'CANCELLED'

export class HookError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode) {
    super(code)
    this.name = 'HookError'
    this.code = code
  }
}

function plain(value: unknown): value is object {
  if (!value || typeof value !== 'object' || isProxy(value) || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

// Project core records without enumerating them or evaluating accessors.
function field(value: object, key: string): unknown {
  const entry = Object.getOwnPropertyDescriptor(value, key)
  return entry?.enumerable && Object.hasOwn(entry, 'value') ? entry.value : undefined
}

function fields(value: unknown, keys: string[], code: ErrorCode) {
  if (!plain(value)) throw new HookError(code)
  const data: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !keys.includes(key)) throw new HookError(code)
    data[key] = field(value, key)
    if (data[key] === undefined) throw new HookError(code)
  }
  return data
}

function list(value: unknown): unknown[] {
  if (
    isProxy(value) ||
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    Reflect.ownKeys(value).length !== value.length + 1
  )
    throw new HookError('INVALID_GRANT')
  const items = []
  for (let i = 0; i < value.length; i++) items.push(field(value, String(i)))
  return items
}

interface Registration {
  name: string
  handler: HookHandler
}

function select(workspaceId: string, handlers: object, grants: unknown) {
  const routes = new Map<HookEvent['type'], Registration[]>()
  const names = new Set<string>()
  for (const grant of list(grants)) {
    const data = fields(grant, ['workspaceId', 'name', 'events'], 'INVALID_GRANT')
    if (data.workspaceId !== workspaceId) throw new HookError('WORKSPACE_MISMATCH')
    const { name } = data
    if (typeof name !== 'string' || !/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(name) || names.has(name))
      throw new HookError('INVALID_GRANT')
    names.add(name)
    const handler = field(handlers, name)
    if (typeof handler !== 'function' || isProxy(handler)) throw new HookError('UNKNOWN_HANDLER')
    const events = list(data.events)
    if (!events.length || new Set(events).size !== events.length) throw new HookError('INVALID_GRANT')
    for (const event of events) {
      const type = eventTypes.find((key) => key === event)
      if (!type) throw new HookError('INVALID_GRANT')
      const registrations = routes.get(type) ?? []
      registrations.push({ name, handler: handler as HookHandler })
      routes.set(type, registrations)
    }
  }
  return routes
}

function configure(options: SessionHookOptions) {
  const {
    workspaceId,
    afterRevision,
    handlers,
    grants,
    signal,
    timeoutMs = 5000,
  } = fields(
    options,
    ['workspaceId', 'afterRevision', 'handlers', 'grants', 'signal', 'timeoutMs'],
    'INVALID_OPTIONS',
  )
  if (
    typeof workspaceId !== 'string' ||
    !workspaceId ||
    workspaceId.trim() !== workspaceId ||
    typeof afterRevision !== 'number' ||
    !Number.isSafeInteger(afterRevision) ||
    afterRevision < 0 ||
    typeof timeoutMs !== 'number' ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2_147_483_647 ||
    !plain(handlers) ||
    (signal !== undefined && (isProxy(signal) || !(signal instanceof AbortSignal)))
  )
    throw new HookError('INVALID_OPTIONS')
  if (signal?.aborted) throw new HookError('CANCELLED')

  return { afterRevision, routes: select(workspaceId, handlers, grants), signal, timeoutMs }
}

/** Bind one host-verified session generation to a snapshot of its workspace grants. */
export function createSessionHooks(options: SessionHookOptions): SessionHooks {
  const { afterRevision, routes, signal, timeoutMs } = configure(options)
  const waiting = new Set<Wait>()
  const running = new Set<{ type: HookEvent['type']; cancel(): void }>()
  let revision = afterRevision
  let closed = false
  const subscription = signal && addAbortListener(signal, dispose)

  function dispose() {
    if (closed) return
    closed = true
    subscription?.[Symbol.dispose]()
    routes.clear()
    waiting.clear()
    for (const call of running) call.cancel()
  }

  function clearWait(type: Wait) {
    if (!waiting.delete(type)) return
    for (const call of [...running]) if (call.type === type) call.cancel()
  }

  function invoke({ name, handler }: Registration, event: HookEvent) {
    const controller = new AbortController()
    const { promise, resolve } = Promise.withResolvers<HookResult>()
    const call = { type: event.type, cancel: () => finish('cancelled') }
    const timer = setTimeout(() => finish('timed-out'), timeoutMs)
    running.add(call)

    function finish(status: HookResult['status']) {
      if (!running.delete(call)) return
      clearTimeout(timer)
      resolve(Object.freeze({ name, status }))
      if (status === 'cancelled' || status === 'timed-out') controller.abort()
    }

    // Settle even an uncooperative promise on cancellation. Observe late rejections too.
    void Promise.resolve()
      .then(() => {
        if (!controller.signal.aborted) return handler(event, controller.signal)
      })
      .then(
        () => finish('completed'),
        () => finish('failed'),
      )
    return promise
  }

  function dispatch(event: HookEvent) {
    Object.freeze(event)
    return Promise.all((routes.get(event.type) ?? []).map((entry) => invoke(entry, event)))
  }

  const hooks: SessionHooks = {
    get revision() {
      return revision
    },
    async committed(record) {
      if (closed || !plain(record)) return []
      const next = field(record, 'revision')
      if (typeof next !== 'number' || !Number.isSafeInteger(next) || next <= revision) return []
      const fact = field(record, 'fact')
      if (!plain(fact)) return []
      const tag = field(fact, 'type')
      if (typeof tag !== 'string' || !tag) return []
      // Claim the receipt before any callback can re-enter or a read can overlap a live notice.
      revision = next
      const type = outcomes.find((key) => key === tag)
      if (!type) return []
      for (const wait of waits) clearWait(wait)
      return dispatch({ type, revision: next })
    },
    async pending(type, active) {
      if (closed || !waits.includes(type) || typeof active !== 'boolean') return []
      if (!active) {
        clearWait(type)
        return []
      }
      if (waiting.has(type)) return []
      waiting.add(type)
      return dispatch({ type })
    },
    dispose,
  }
  return Object.freeze(hooks)
}
