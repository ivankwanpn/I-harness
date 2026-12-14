import { Resources, untilAborted } from './scope.ts'

type Name<S extends object> = Extract<keyof S, string>
type MaybePromise<T> = T | Promise<T>
function completion() {
  let resolve!: () => void, reject!: (cause: unknown) => void
  const promise = new Promise<void>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
export interface PackageScope<S extends object = Record<string, unknown>> {
  readonly signal: AbortSignal
  get<K extends Name<S>>(dependency: K): S[K]
  onDispose(release: () => MaybePromise<void>): void
}
export type PackageDefinition<S extends object = Record<string, unknown>> = {
  [K in Name<S>]: {
    readonly id: K
    readonly requires?: readonly Name<S>[]
    mount(scope: PackageScope<S>): MaybePromise<S[K]>
  }
}[Name<S>]
export type PackagePhase = 'idle' | 'mounting' | 'mounted' | 'unmounting' | 'failed' | 'cleanup-failed'
export interface PackageState {
  readonly id: string
  readonly phase: PackagePhase
  readonly code?: string
  readonly causeCode?: string
  readonly dependency?: string
}
export class PackageError extends Error {
  readonly code: string
  readonly packageId: string
  readonly dependency?: string
  constructor(code: string, id: string, cause?: unknown, dependency?: string) {
    super(code + ' · ' + id + (dependency ? ' · ' + dependency : ''), { cause })
    this.name = 'PackageError'
    this.code = code
    this.packageId = id
    this.dependency = dependency
  }
}
const codeOf = (cause: unknown) => {
  const code = (cause as { code?: unknown })?.code
  return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,95}$/.test(code) ? code : undefined
}
function cleanupFailure(id: string, errors: unknown[], primary?: unknown) {
  return Object.assign(
    new AggregateError(
      primary === undefined ? errors : [primary, ...errors],
      'Package cleanup failed: ' + id,
      { cause: primary ?? errors[0] },
    ),
    { code: 'PACKAGE_CLEANUP_FAILED', packageId: id },
  )
}
interface Slot {
  resources: Resources
  activation: Promise<unknown>
  ready: Promise<unknown>
  retirement?: Promise<void>
}

/** A host selects trusted factories. Each mounted instance has its own lifetime and declared inputs. */
export function createPackageHost<S extends object = Record<string, unknown>>(
  definitions: readonly PackageDefinition<S>[],
  options: { onChange?: (state: PackageState) => void; signal?: AbortSignal } = {},
) {
  type Id = Name<S>
  const packages = new Map<Id, PackageDefinition<S>>(),
    states = new Map<Id, PackageState>(),
    live = new Map<Id, Slot>()
  let closed = false,
    closing: Promise<void> | undefined
  for (const spec of definitions) {
    if (
      !spec ||
      typeof spec.id !== 'string' ||
      !spec.id.trim() ||
      typeof spec.mount !== 'function' ||
      (spec.requires !== undefined &&
        (!Array.isArray(spec.requires) || spec.requires.some((id) => typeof id !== 'string' || !id.trim())))
    )
      throw new PackageError('INVALID_PACKAGE', spec?.id ?? 'unknown')
    if (packages.has(spec.id)) throw new PackageError('DUPLICATE_PACKAGE', spec.id)
    packages.set(spec.id, { ...spec, requires: [...new Set(spec.requires ?? [])] })
    states.set(spec.id, Object.freeze({ id: spec.id, phase: 'idle' }))
  }
  function mark(id: Id, phase: PackagePhase, error?: unknown, cause?: unknown, dependency?: string) {
    const state = Object.freeze({
      id,
      phase,
      ...(error !== undefined && { code: codeOf(error) }),
      ...(cause !== undefined && { causeCode: codeOf(cause) }),
      ...(dependency && { dependency }),
    })
    states.set(id, state)
    try {
      options.onChange?.(state)
    } catch {
      /* Observers cannot control ownership or settlement. */
    }
  }
  function order(ids: Iterable<Id>) {
    const chain = new Set<Id>(),
      ordered = new Set<Id>()
    function visit(id: Id, consumer: Id) {
      if (chain.has(id)) throw new PackageError('PACKAGE_DEPENDENCY_CYCLE', consumer, undefined, id)
      if (ordered.has(id)) return
      const def = packages.get(id)
      if (!def) throw new PackageError('PACKAGE_DEPENDENCY_MISSING', consumer, undefined, id)
      chain.add(id)
      for (const key of def.requires ?? []) visit(key, id)
      chain.delete(id)
      ordered.add(id)
    }
    for (const id of ids) visit(id, id)
    return [...ordered]
  }
  function start(id: Id): Promise<unknown> {
    if (closed) return Promise.reject(new PackageError('PACKAGE_HOST_CLOSED', id))
    const existing = live.get(id)
    if (existing)
      return existing.resources.controller.signal.aborted
        ? Promise.reject(new PackageError('PACKAGE_UNAVAILABLE', id))
        : existing.ready
    const spec = packages.get(id)!,
      resources = new Resources(),
      signal = resources.controller.signal
    const services = new Map<Id, unknown>(),
      scope: PackageScope<S> = {
        signal,
        onDispose: resources.onDispose,
        get<K extends Id>(key: K): S[K] {
          if (resources.disposed) throw new PackageError('PACKAGE_UNMOUNTED', id)
          if (!services.has(key)) throw new PackageError('PACKAGE_DEPENDENCY_UNDECLARED', id, undefined, key)
          return services.get(key) as S[K]
        },
      }
    const activation = Promise.resolve().then(async () => {
      signal.throwIfAborted()
      await Promise.all(
        (spec.requires ?? []).map(async (dep) => {
          let value
          try {
            value = await untilAborted(start(dep), signal)
          } catch (cause) {
            signal.throwIfAborted()
            throw new PackageError('PACKAGE_DEPENDENCY_FAILED', id, cause, dep)
          }
          services.set(dep, value)
        }),
      )
      signal.throwIfAborted()
      const service = await spec.mount(Object.freeze(scope))
      signal.throwIfAborted()
      return service
    })
    const slot: Slot = { resources, activation, ready: activation }
    slot.ready = activation
      .then((value) => {
        signal.throwIfAborted()
        mark(id, 'mounted')
        return value
      })
      .catch(async (primary) => {
        if (signal.aborted) throw signal.reason
        const error =
          primary instanceof PackageError ? primary : new PackageError('PACKAGE_MOUNT_FAILED', id, primary)
        resources.stop(error)
        const failures = await resources.drained()
        if (failures.length) {
          const failed = cleanupFailure(id, failures, error)
          mark(id, 'cleanup-failed', failed, failures[0])
          throw failed
        }
        if (live.get(id) === slot) live.delete(id)
        mark(id, 'failed', error, primary, error.dependency)
        throw error
      })
    // An owner can close before the original mount caller has reattached to its promise.
    void slot.ready.catch(() => {})
    live.set(id, slot)
    mark(id, 'mounting')
    return slot.ready
  }
  function mount<K extends Id>(id: K, signal?: AbortSignal): Promise<S[K]> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (closed) return Promise.reject(new PackageError('PACKAGE_HOST_CLOSED', id))
    try {
      order([id])
    } catch (error) {
      if (packages.has(id)) mark(id, 'failed', error, undefined, (error as PackageError).dependency)
      return Promise.reject(error)
    }
    const ready = start(id) as Promise<S[K]>
    return signal ? untilAborted(ready, signal) : ready
  }
  function retire(id: Id, slot: Slot): Promise<void> {
    if (slot.retirement) return slot.retirement
    const retry = states.get(id)?.phase === 'cleanup-failed'
    const ended = completion()
    slot.retirement = ended.promise
    mark(id, 'unmounting')
    slot.resources.stop(new PackageError('PACKAGE_UNMOUNTED', id), retry)
    // Start disposal before joining activation: a registered release may unblock initialization.
    void Promise.allSettled([slot.ready])
      .then(async () => {
        const errors = await slot.resources.drained()
        if (errors.length) {
          const error = cleanupFailure(id, errors)
          slot.retirement = undefined
          mark(id, 'cleanup-failed', error, errors[0])
          ended.reject(error)
          return
        }
        if (live.get(id) === slot) live.delete(id)
        mark(id, 'idle')
        ended.resolve()
      })
      .catch(ended.reject)
    return ended.promise
  }
  function inUse(id: Id) {
    for (const [peer] of live) if (packages.get(peer)?.requires?.includes(id)) return peer
  }
  function unmount(id: Id): Promise<void> {
    const slot = live.get(id)
    if (!slot) return Promise.resolve()
    const dependent = inUse(id)
    return dependent
      ? Promise.reject(new PackageError('PACKAGE_IN_USE', id, undefined, dependent))
      : retire(id, slot)
  }
  function close(): Promise<void> {
    if (closing) return closing
    closed = true
    options.signal?.removeEventListener('abort', abort)
    const done = completion()
    closing = done.promise
    void (async () => {
      const failures: unknown[] = []
      for (const id of order(live.keys()).reverse()) {
        const slot = live.get(id)
        if (!slot || inUse(id)) continue
        try {
          await retire(id, slot)
        } catch (cause) {
          failures.push(cause)
        }
      }
      if (failures.length) {
        closing = undefined
        done.reject(failures.length === 1 ? failures[0] : cleanupFailure('profile', failures))
      } else done.resolve()
    })().catch(done.reject)
    return done.promise
  }
  function abort() {
    void close().catch(() => {})
  }
  if (options.signal?.aborted) abort()
  else options.signal?.addEventListener('abort', abort, { once: true })
  return Object.freeze({
    mount,
    unmount,
    close,
    state: (id: Id) => states.get(id),
    states: () => [...states.values()],
  })
}
