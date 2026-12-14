import {
  childOutcome,
  DelegationError,
  id,
  parentScope,
  readRefs,
  recoveredEvent,
  taskFor,
} from './contract.ts'
import type {
  ChildEvent,
  ChildOutcome,
  DelegatedSessions,
  DelegatedTask,
  DelegationOptions,
  JoinedChild,
} from './contract.ts'

export { delegationLimits, DelegationError } from './contract.ts'
export { prepareCodingTask, parseCodingEdits } from './coding.ts'
export type { CodingTaskInput, PreparedCodingTask, CodingEditRequest } from './coding.ts'
export type {
  ChildEvent,
  ChildExecution,
  ChildOutcome,
  ChildTaskPort,
  DelegatedSessions,
  DelegatedTask,
  DelegationOptions,
  DelegationParent,
  DelegationRequest,
  JoinedChild,
} from './contract.ts'

type Unconfirmed = { readonly status: 'unconfirmed'; readonly reported?: ChildOutcome }
type FinalEvent = JoinedChild | Extract<ChildEvent, { status: 'unconfirmed' }>

// A child can publish only opened, an optional stop request, and one final observation.
function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}

interface Entry {
  readonly opened: ChildEvent
  readonly controller: AbortController
  readonly firstChange: ReturnType<typeof pending<ChildEvent>>
  readonly final: ReturnType<typeof pending<FinalEvent>>
  current: ChildEvent
  quiescenceError?: unknown
}

function reserve(task: DelegatedTask): Entry {
  const opened = Object.freeze({ task, status: 'opened' as const, sequence: 1 })
  return {
    opened,
    current: opened,
    controller: new AbortController(),
    firstChange: pending<ChildEvent>(),
    final: pending<FinalEvent>(),
  }
}

function recordStop(entry: Entry): void {
  const event = Object.freeze({ task: entry.opened.task, status: 'stop-requested' as const, sequence: 2 })
  entry.current = event
  entry.firstChange.resolve(event)
}

function finish(entry: Entry, outcome: ChildOutcome | Unconfirmed): void {
  const event: FinalEvent = Object.freeze({
    ...outcome,
    task: entry.opened.task,
    sequence: entry.current.sequence + 1,
  })
  entry.current = event
  entry.firstChange.resolve(event)
  entry.final.resolve(event)
}

function sameSubmission(left: DelegatedTask, right: DelegatedTask): boolean {
  // Parent and child ID already matched the mounted entry. Read references are sorted.
  return (
    left.brief === right.brief &&
    left.purpose === right.purpose &&
    left.readRefs.length === right.readRefs.length &&
    left.readRefs.every((ref, i) => ref === right.readRefs[i])
  )
}

async function joined(entry: Entry): Promise<JoinedChild> {
  const event = await entry.final.promise
  if (event.status === 'unconfirmed') {
    throw new DelegationError('QUIESCENCE_UNCONFIRMED', 'The port could not confirm that the child stopped', {
      cause: entry.quiescenceError,
    })
  }
  return event
}

export function createDelegatedSessions(options: DelegationOptions): DelegatedSessions {
  const { parent: inputParent, readGrants, port, recovered = [] } = options
  const parent = parentScope(inputParent)
  const grants = new Set(readRefs(readGrants))
  if (typeof port?.run !== 'function') throw new TypeError('Expected a child task port with run()')
  const children = new Map<string, Entry>()

  if (!Array.isArray(recovered)) throw new TypeError('Expected the latest event for each recovered child')
  for (const saved of recovered) {
    const event = recoveredEvent(saved, parent, grants)
    if (children.has(event.task.childId)) throw new TypeError('Duplicate recovered child ID')
    const entry = reserve(event.task)
    children.set(event.task.childId, entry)
    if (event.status === 'stop-requested' || event.sequence === 3) recordStop(entry)
    if (event.status === 'opened' || event.status === 'stop-requested') {
      // A journal prefix reserves the ID but cannot prove the old worker has exited.
      finish(entry, { status: 'unconfirmed' })
    } else {
      finish(entry, event)
    }
  }

  function lookup(childId: string): Entry {
    const entry = children.get(id(childId, 'child ID'))
    if (!entry) throw new DelegationError('UNKNOWN_CHILD', 'Unknown delegated child in this parent session')
    return entry
  }

  async function run(entry: Entry): Promise<void> {
    const { signal } = entry.controller
    if (signal.aborted) {
      // Stopped between reservation and dispatch. No worker acquired this child.
      finish(entry, { status: 'cancelled' })
      return
    }

    let accepting = true
    let reported: ChildOutcome | undefined
    try {
      const lifetime = port.run(entry.opened.task, {
        signal,
        report(value) {
          if (!accepting || reported) return false
          reported = childOutcome(value)
          return true
        },
      })
      if (!lifetime || typeof lifetime.then !== 'function')
        throw new TypeError('Expected the worker lifetime promise')
      await lifetime
    } catch (cause) {
      accepting = false
      entry.quiescenceError = cause
      finish(entry, reported ? { status: 'unconfirmed', reported } : { status: 'unconfirmed' })
      entry.controller.abort()
      return
    }
    accepting = false
    finish(entry, reported ?? { status: 'lost' })
  }

  return {
    open(request) {
      const task = taskFor(request, parent, grants)
      const existing = children.get(task.childId)
      if (existing) {
        if (!sameSubmission(existing.opened.task, task)) {
          throw new DelegationError('CHILD_ID_CONFLICT', 'Child ID is reserved for a different delegation')
        }
        return existing.current
      }
      const entry = reserve(task)
      children.set(task.childId, entry)
      queueMicrotask(() => {
        void run(entry)
      })
      return entry.opened
    },
    query(childId) {
      return children.get(id(childId, 'child ID'))?.current
    },
    async stop(childId) {
      const entry = lookup(childId)
      if (entry.current.status === 'opened') {
        recordStop(entry)
        entry.controller.abort()
      }
      return joined(entry)
    },
    async join(childId) {
      return joined(lookup(childId))
    },
    async publish(childId, sink, afterSequence = 0) {
      const entry = lookup(childId)
      if (typeof sink !== 'function') throw new TypeError('Expected a child event sink')
      if (
        !Number.isSafeInteger(afterSequence) ||
        afterSequence < 0 ||
        afterSequence > entry.current.sequence
      ) {
        throw new RangeError('Invalid event cursor for this child')
      }
      if (entry.opened.sequence > afterSequence) await sink(entry.opened)
      const change = await entry.firstChange.promise
      if (change.sequence > afterSequence) await sink(change)
      if (change.status === 'stop-requested') {
        const last = await entry.final.promise
        if (last.sequence > afterSequence) await sink(last)
      }
    },
  }
}
