import { createHash, randomUUID } from 'node:crypto'
import type { ModelRequest } from '@ih-neo/contracts'

export type ActiveContextReset = 'stateless' | 'request-scope'

type Scope = Readonly<{ sessionId: string; turnId: string; isSubagent?: boolean }>
type Flight = {
  epoch: number | undefined
  scope?: Scope
  recentCalls?: string
  retired?: true
}
type Turn = {
  active?: Flight
  businessScope?: Scope
  candidates: Map<number | undefined, WeakRef<Flight>>
}
type SignalRouting = { turns: Map<string, Turn>; legacy?: Turn }

export function protocolError(code: string): Error {
  return Object.assign(new Error(code), { code })
}

const hash = (value: unknown) =>
  'neo_' + createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 48)

export function activeContextRouting(
  reset: ActiveContextReset | undefined,
  cache?: { readonly namespace: string; readonly disabled?: boolean; readonly isSubagent?: boolean },
) {
  const signals = new WeakMap<AbortSignal, SignalRouting>()
  const scope = (sessionId: string): Scope =>
    Object.freeze({
      sessionId,
      turnId: randomUUID(),
      ...(cache?.isSubagent && { isSubagent: true }),
    })

  return (request: ModelRequest) => {
    const { activeContext, activeContextEpoch: epoch, sessionId, inputId, start } = request
    const signal = request.turnSignal ?? request.signal
    if (epoch !== undefined) {
      if (!Number.isSafeInteger(epoch) || epoch < 1) throw protocolError('MODEL_ACTIVE_CONTEXT_EPOCH_INVALID')
      if (reset !== 'stateless' && reset !== 'request-scope')
        throw protocolError('MODEL_ACTIVE_CONTEXT_RESET_UNSUPPORTED')
    }
    if (epoch === undefined && activeContext !== undefined) {
      if (activeContext.mode === 'detached') throw protocolError('MODEL_ACTIVE_CONTEXT_EPOCH_INVALID')
      if (reset !== 'stateless') throw protocolError('MODEL_ACTIVE_CONTEXT_RESET_UNSUPPORTED')
    }
    const purpose = request.purpose ?? 'turn'
    const identity = JSON.stringify([sessionId, purpose, inputId, start])
    let routing = signals.get(signal)
    if (!routing) signals.set(signal, (routing = { turns: new Map() }))
    const state = routing
    let turn = state.turns.get(identity)
    if (!turn) state.turns.set(identity, (turn = { candidates: new Map() }))
    const owner = turn
    function checkEpoch() {
      const previous = owner.active?.epoch
      if (previous !== undefined && (epoch === undefined || epoch < previous))
        throw protocolError('MODEL_ACTIVE_CONTEXT_EPOCH_STALE')
    }
    checkEpoch()

    const active = owner.active?.epoch === epoch ? owner.active : undefined
    const firstEpochStep = epoch !== undefined && !active
    const localProjection =
      reset === 'stateless' && (activeContext?.mode === 'outputs' || activeContext?.mode === 'exchanges')
    if (firstEpochStep && request.continuation !== undefined) {
      throw protocolError('MODEL_CONTINUATION_MISMATCH')
    }
    if (firstEpochStep && !localProjection) {
      const boundary = request.historyMessageCount ?? 0
      if (
        !Number.isSafeInteger(boundary) ||
        boundary < 0 ||
        boundary > request.messages.length ||
        request.messages
          .slice(boundary)
          .some(
            (message) =>
              message.role === 'tool' || (message.role === 'assistant' && message.toolCalls?.length),
          )
      ) {
        throw protocolError('MODEL_ACTIVE_CONTEXT_WINDOW_INVALID')
      }
    }

    const thread = cache?.namespace ? hash(['thread/v1', cache.namespace, sessionId, purpose]) : undefined
    let flight = active ?? owner.candidates.get(epoch)?.deref()
    if (!flight) {
      // Scope allocation during prepare is speculative. Only dispatch installs the owner.
      const scopedReset = epoch !== undefined && reset === 'request-scope'
      const requestScope = scopedReset
        ? scope(hash(['context/v1', thread, randomUUID()]))
        : thread
          ? (owner.businessScope ??= scope(thread))
          : undefined
      owner.candidates.set(epoch, new WeakRef((flight = { epoch, scope: requestScope })))
    }
    const selected = flight
    return {
      flight: selected,
      // A local projection may keep complete portable tool exchanges and the existing wire scope.
      needsResetEvidence:
        firstEpochStep ||
        (reset === 'stateless' && activeContext !== undefined && request.continuation === undefined),
      active: () => owner.active === selected,
      dispatch() {
        checkEpoch()
        if (selected.retired) throw protocolError('MODEL_ACTIVE_CONTEXT_EPOCH_STALE')
        if (owner.active === selected) return
        if (epoch === undefined && state.legacy !== owner) {
          // A caller reusing a signal for another legacy turn gets a fresh turn scope.
          const previous = state.legacy
          if (previous?.active && previous.active.epoch === undefined) {
            previous.active.retired = true
            delete previous.active
            delete previous.businessScope
          }
          state.legacy = owner
        }
        owner.active = selected
        for (const candidate of owner.candidates.keys()) {
          if (candidate === epoch || candidate === undefined || (epoch !== undefined && candidate < epoch))
            owner.candidates.delete(candidate)
        }
      },
      wire: {
        ...(selected.scope && { sessionId: selected.scope.sessionId, requestScope: selected.scope }),
        ...(thread && { promptCache: { key: thread, ...(cache?.disabled && { mode: 'off' as const }) } }),
      },
    }
  }
}
