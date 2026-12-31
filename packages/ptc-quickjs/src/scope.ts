import type { Worker } from 'node:worker_threads'

/** A host-owned lease for one agent's in-memory guest. It cannot be re-created from JSON. */
export interface QuickJsPtcScope {
  /** Host snapshot only; never a promise that a binding exists. */
  status?(): 'retained' | 'cleared' | 'unknown'
  dispose(): Promise<void>
}

interface State {
  busy: boolean
  closed: boolean
  worker?: Worker
  limits?: string
  stopping?: Promise<void>
}
const scopes = new WeakMap<QuickJsPtcScope, State>()

function terminate(worker: Worker) {
  return worker.terminate().then(() => undefined, () => undefined)
}

export function createQuickJsPtcScope(): QuickJsPtcScope {
  const state: State = { busy: false, closed: false }
  const scope = Object.freeze({
    status(): 'retained' | 'cleared' | 'unknown' {
      if (state.closed) return 'cleared'
      if (state.busy || state.limits === undefined) return 'unknown'
      return state.worker ? 'retained' : 'cleared'
    },
    async dispose() {
      state.closed = true
      if (state.worker) {
        state.stopping = terminate(state.worker)
        delete state.worker
      }
      await state.stopping
    },
  })
  scopes.set(scope, state)
  return scope
}

// A lease contains only the bounded guest process. Tool handlers, permissions,
// result listeners and approval waits always belong to the individual run.
export function acquireScope(scope: QuickJsPtcScope, limits: string) {
  const state = scopes.get(scope)
  if (!state || state.closed) throw Error('PTC scope is unavailable')
  if (state.busy) throw Error('A PTC scope cannot run two programs at once')
  if (state.limits !== undefined && state.limits !== limits)
    throw Error('PTC worker limits changed. Start a new scope.')
  state.limits = limits
  state.busy = true
  const prior = state.worker
  return {
    prior,
    attach(worker: Worker) {
      if (worker !== prior) {
        state.worker = worker
        const forget = () => {
          if (state.worker === worker) delete state.worker
        }
        worker.once('exit', forget)
        worker.once('error', forget)
      }
    },
    release(keep: boolean) {
      state.busy = false
      if (!keep) delete state.worker
    },
  }
}
