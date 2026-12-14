import type { DeepReadonly, SessionEventView } from './types.ts'
import { freezeJsonData } from './capture.ts'
import { pendingPayload } from '../events/input-contract.ts'
import { effectiveInputRoute, inputLifecycleRow } from '../input-lifecycle.ts'
import { isLegacyHumanSteer, type PendingInput } from '../inbox.ts'
import { canonicalJsonData } from '../serialization/json-data.ts'

/** Original admission ordinals/IDs plus only currently pending input payloads.
 * Live routing is staged on the same committed prefix as the claim. */
export function createManagedIntakeIndex(sessionId?: string, seedLength = 0) {
  const admissions = new Map<string, number>()
  const pending = new Set<string>()
  const records = new Map<string, Readonly<{ seq: number; inherited: boolean }>>()
  const cancellations = new Map<string, number>()
  const payloads = new Map<string, DeepReadonly<PendingInput>>()
  const ended = new Set<number>()
  const v2Ids = new Set<string>()
  let revision = 0, open: number | undefined
  const routing = (input: DeepReadonly<PendingInput>, turn: number | undefined, plus?: Set<number>) =>
    effectiveInputRoute(input.contract, input.delivery, sessionId, turn, seq => ended.has(seq) || !!plus?.has(seq))
  const isPending = (id: string) => {
    const input = payloads.get(id)
    return pending.has(id) && (!input || routing(input, open).state !== 'rejected')
  }
  return {
    admission(inputId: string) { return admissions.get(inputId) },
    everAdmitted(inputId: string) { return admissions.has(inputId) },
    isPending,
    currentTurn() { return sessionId && open !== undefined ? { sessionId, turnStartSeq: open } : undefined },
    record(inputId: string) { return records.get(inputId) },
    lastCancellationSeq(inputId: string) { return cancellations.get(inputId) },
    pending(fromSeq = 0) {
      return Object.freeze([...payloads.values()].flatMap(input => {
        const { state } = routing(input, open)
        return input.admittedSeq < fromSeq || state === 'rejected' ? [] : [Object.freeze({ ...input, state })]
      }))
    },
    lifecycle(fromSeq: number) {
      const rows = [...payloads.values()].filter(input => input.admittedSeq >= fromSeq).map(input => inputLifecycleRow(input, routing(input, open)))
      // Hydrate cancelled originals only on a display read; the index does not
      // keep their payloads or treat an older cancellation as a later receipt.
      const cancelled = [...cancellations].flatMap(([inputId, seq]) => {
        const ordinal = admissions.get(inputId)
        return ordinal !== undefined && ordinal >= fromSeq && seq > ordinal ? [{ inputId, ordinal }] : []
      })
      return { rows, cancelled }
    },
    releasePayloads() { payloads.clear() },
    stage(events: readonly SessionEventView[], validate = true) {
      const expected = revision, changed = new Map<string, boolean>(), nextAdmissions = new Map<string, number>()
      const nextRecords = new Map<string, Readonly<{ seq: number; inherited: boolean }>>()
      const nextPayloads = new Map<string, DeepReadonly<PendingInput> | undefined>(), nextCancellations = new Map<string, number>()
      const newlyEnded = new Set<number>()
      let turn = open
      const rawByOffset = new Set<number>(), newV2Ids = new Set<string>()
      for (const [offset, event] of events.entries()) {
        if (event.type === 'turn/start') { if ((event.seq ?? 0) >= seedLength) turn = event.seq; continue }
        if (event.type === 'turn/end') { if (turn !== undefined) newlyEnded.add(turn); turn = undefined; continue }
        if (event.type === 'agent/input/preparation' && event.op === 'started') {
          const input = nextPayloads.has(event.inputId) ? nextPayloads.get(event.inputId) : payloads.get(event.inputId)
          if (input && input.admittedSeq === event.admissionSeq && isLegacyHumanSteer(input))
            nextPayloads.set(event.inputId, Object.freeze({ ...input, reason: 'preparation-unconfirmed' }))
          continue
        }
        if (event.type === 'user/message' && validate && event.input && !event.internal && !rawByOffset.has(offset)) {
          if (v2Ids.has(event.input.inputId) || newV2Ids.has(event.input.inputId)) throw new TypeError('Admitted input message requires its atomic claim')
        }
        if (event.type !== 'agent/input/admitted' && event.type !== 'agent/input/promoted' && event.type !== 'agent/input/cancelled') continue
        const id = event.inputId, prior = changed.get(id) ?? pending.has(id)
        if (event.type === 'agent/input/admitted') {
          const input = pendingPayload(event)
          if (validate && (prior || !id || typeof event.text !== 'string' || !event.text
            || (event.version === 1 && !['queue', 'steer'].includes(event.delivery)) || !['user', 'system'].includes(event.intent)
            || (event.version === 2 && (admissions.has(id) || nextAdmissions.has(id))))) throw new TypeError('Invalid or duplicate input admission')
          if (validate && input.contract?.route.kind === 'next-step' && routing(input, turn, newlyEnded).state !== 'next-step') {
            throw new TypeError('Input target turn is not open in this session')
          }
          if (event.version === 2) newV2Ids.add(id)
          nextAdmissions.set(id, event.seq!)
          nextRecords.set(id, Object.freeze({ seq: event.seq!, inherited: event.provenance?.kind === 'inherited' }))
          nextPayloads.set(id, freezeJsonData(input))
          changed.set(id, true)
        } else {
          const input = nextPayloads.get(id) ?? payloads.get(id)
          const state = input ? routing(input, turn, newlyEnded).state : undefined
          if (validate && (!prior || state === 'rejected')) throw new TypeError('Input is not pending or its target turn ended')
          if (validate && event.type === 'agent/input/promoted' && input) {
            const startsTurn = events[offset + 1]?.type === 'turn/start'
            const legacy = !input.contract && input.intent === 'user' && input.delivery === 'steer'
            if (event.confirmedLegacy !== undefined && (event.confirmedLegacy !== true || !legacy)) throw new TypeError('Invalid legacy input confirmation')
            if (legacy && (!event.confirmedLegacy || !startsTurn)) throw new TypeError('Legacy steer input requires explicit confirmation')
            if (input.contract || legacy) {
              if (startsTurn ? turn !== undefined || state === 'next-step' : state !== 'next-step') {
                throw new TypeError('Input cannot be claimed at this turn boundary')
              }
              const rawOffset = offset + (startsTurn ? 2 : 1), message = events[rawOffset]
              if (message?.type !== 'user/message' || message.internal || message.text !== input.text
                || message.input?.inputId !== id || message.input.intent !== input.intent || message.images !== undefined
                || message.imageInputId !== (input.images?.length ? id : undefined)
                || canonicalJsonData(message.provenance ?? null) !== canonicalJsonData(input.provenance ?? null)
                || canonicalJsonData(message.input.provenance ?? null) !== canonicalJsonData(input.provenance ?? null)
                || canonicalJsonData(message.input.synthetic ?? null) !== canonicalJsonData(input.synthetic ?? null)) {
                throw new TypeError('Input claim must include the matching original user message')
              }
              // Only the original in-flight prepared group can finish. A fresh
              // bare confirmedLegacy marker cannot reclaim a spent admission.
              if (legacy && input.reason === 'preparation-unconfirmed' && (!message.inputPreparation || !events.some(e =>
                e.type === 'agent/input/preparation' && e.op === 'promoted' && e.inputId === id && e.admissionSeq === input.admittedSeq
                && e.rawMessageSeq === message.seq && e.preparationId === message.inputPreparation!.preparationId)))
                throw new TypeError('Legacy input preparation is unconfirmed')
              rawByOffset.add(rawOffset)
            }
          }
          changed.set(id, false)
          nextPayloads.set(id, undefined)
          if (event.type === 'agent/input/cancelled') nextCancellations.set(id, event.seq!)
        }
      }
      let installed = false
      return { commit() {
        if (installed) return
        if (revision !== expected) throw new TypeError('Stale managed intake suffix')
        for (const [id, seq] of nextAdmissions) admissions.set(id, seq)
        for (const [id, record] of nextRecords) records.set(id, record)
        for (const [id, seq] of nextCancellations) cancellations.set(id, seq)
        for (const [id, value] of changed) { if (value) pending.add(id); else pending.delete(id) }
        for (const [id, value] of nextPayloads) { if (value) payloads.set(id, value); else payloads.delete(id) }
        for (const seq of newlyEnded) ended.add(seq)
        for (const id of newV2Ids) v2Ids.add(id)
        open = turn
        revision++
        installed = true
      } }
    },
  }
}
