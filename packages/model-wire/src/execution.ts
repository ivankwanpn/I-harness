import { randomUUID } from "node:crypto"
import type { ExecutionConfirmation, LiveExecutionIdentity, PreparedStreamControl } from "./types.ts"
import type { PreparedRequestMeasurement } from "./projection.ts"
import type { PreparedValidation } from "./validation.ts"
import { assertPreparedValidation } from "./validation.ts"
import { throwIfAborted } from "./errors.ts"
import {
  generationCandidate,
  generationError,
  isGenerationControl,
  type GenerationReservation,
} from "./generation.ts"

const controlFailures = new WeakSet<object>()

export function isExecutionControlError(error: unknown): boolean {
  return !!error && typeof error === "object" && controlFailures.has(error)
}

export interface PreparedExecutionContext {
  confirm(identity?: LiveExecutionIdentity): void
  reserve(): Promise<(identity?: LiveExecutionIdentity) => void>
  settle(disposition: "unknown" | "completed" | "failed"): Promise<void>
}

export function sameExecutionIdentity(
  a: LiveExecutionIdentity | undefined,
  b: LiveExecutionIdentity | undefined,
): boolean {
  return (
    !!a &&
    !!b &&
    a.version === 1 &&
    b.version === 1 &&
    a.runtimeId === b.runtimeId &&
    a.bindingLifetimeId === b.bindingLifetimeId &&
    a.authEpoch === b.authEpoch &&
    a.scope === b.scope &&
    a.coldCompatible === false &&
    b.coldCompatible === false
  )
}

export function validExecutionIdentity(value: unknown): value is LiveExecutionIdentity {
  if (!value || typeof value !== "object") return false
  const identity = value as LiveExecutionIdentity
  return (
    identity.version === 1 &&
    identity.coldCompatible === false &&
    ["binding-credential", "managed-subscription"].includes(identity.scope) &&
    [identity.runtimeId, identity.bindingLifetimeId, identity.authEpoch].every(
      (part) => typeof part === "string" && part.length > 0 && part.length <= 256,
    )
  )
}

/**
 * Per-stream execution handoff for one prepared request. Confirmation,
 * execution-time validation and transport-issue notification happen in the
 * legacy order, immediately before the trusted transport is invoked.
 */
export function preparedExecution(
  measurement: PreparedRequestMeasurement,
  control: PreparedStreamControl,
  validation?: PreparedValidation,
): PreparedExecutionContext {
  let confirmed = false
  let reservation: GenerationReservation | undefined
  let reserved = false
  let issued = false
  let settled = false

  const confirm = (identity?: LiveExecutionIdentity) => {
    try {
      if (confirmed) throw new Error("Prepared execution already confirmed")
      if (control.generation && !reservation) throw generationError("GENERATION_UNSUPPORTED")
      throwIfAborted(control.signal)
      assertPreparedValidation({ measurement, validation })
      const semantic = measurement.input.semanticIdentity
      const payload = measurement.payloadIdentity
      const confirmation =
        semantic && payload
          ? Object.freeze({
              version: 1 as const,
              sendId: randomUUID(),
              semanticId: semantic.semanticId,
              payloadId: payload.id,
              payloadKind: payload.kind,
              ...(validExecutionIdentity(identity)
                ? { identity: Object.freeze({ ...identity }) }
                : {}),
            })
          : undefined
      if (confirmation) control.confirmExecution?.(confirmation)
      control.validateBeforeTransport?.()
      throwIfAborted(control.signal)
      if (reservation && confirmation) reservation.issue(confirmation)
      confirmed = true
      issued = true
      try {
        control.onTransportIssue?.()
      } catch {
        /* Liveness observers do not change handoff. */
      }
    } catch (error) {
      if (error && typeof error === "object") controlFailures.add(error)
      throw error
    }
  }

  return Object.freeze({
    confirm,
    async reserve() {
      if (reserved) throw generationError("GENERATION_STALE")
      reserved = true
      if (control.generation) {
        if (!isGenerationControl(control.generation)) throw generationError("GENERATION_UNSUPPORTED")
        reservation = await control.generation.reserve(generationCandidate(measurement))
      }
      return confirm
    },
    async settle(disposition: "unknown" | "completed" | "failed") {
      if (!reservation || settled) return
      settled = true
      await reservation.settle(issued ? disposition : "unsent")
    },
  })
}
