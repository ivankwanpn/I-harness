import type { ExecutionConfirmation } from "./types.ts"
import type { PreparedRequestMeasurement } from "./projection.ts"

export interface GenerationRetry {
  mode: "off" | "normal" | "always"
  maxRetries: number
}

export interface GenerationCandidate {
  semanticId: string
  payloadId: string
  payloadKind: "http-json-body" | "sdk-command-estimate" | "audio-json-body"
}

export type GenerationIssue =
  | ExecutionConfirmation
  | {
      version: 1
      sendId: string
      semanticId: string
      payloadId: string
      payloadKind: "audio-json-body"
    }

export interface GenerationReservation {
  issue(confirmation: GenerationIssue): void
  settle(disposition: "unsent" | "unknown" | "completed" | "failed"): Promise<void>
}

export interface LocalGenerationInvocation {
  issue(): void
  settle(disposition: "unsent" | "completed" | "failed"): Promise<void>
}

declare const generationBrand: unique symbol

/**
 * A Neo-owned generation capability. Branding is a package-private WeakSet;
 * an object that merely has `signal` and `reserve` is not a generation control.
 */
export interface GenerationControl {
  readonly [generationBrand]: true
  readonly signal: AbortSignal
  reserve(candidate: GenerationCandidate): Promise<GenerationReservation>
  invokeLocal(identity: object): Promise<LocalGenerationInvocation>
}

const controls = new WeakSet<object>()
const errors = new WeakSet<object>()

export type GenerationErrorCode =
  | "GENERATION_UNSUPPORTED"
  | "GENERATION_EXHAUSTED"
  | "GENERATION_EXPIRED"
  | "GENERATION_CLOSED"
  | "GENERATION_UNCERTAIN"
  | "GENERATION_STALE"
  | "GENERATION_CLOCK_INVALID"
  | "GENERATION_CONFLICT"

export function generationError(code: GenerationErrorCode): Error {
  const error = Object.assign(new Error(code), { code })
  errors.add(error)
  return error
}

export function isGenerationError(error: unknown): error is Error {
  // WeakSet membership is the authority; instanceof would invoke a hostile
  // Proxy getPrototypeOf trap from a rejected fetch during error handling.
  return (
    error !== null &&
    (typeof error === "object" || typeof error === "function") &&
    errors.has(error)
  )
}

/** Only composition owners construct this capability; adapters consume it. */
export function createGenerationControl(options: {
  signal: AbortSignal
  reserve(candidate: GenerationCandidate): Promise<GenerationReservation>
  invokeLocal?(identity: object): Promise<LocalGenerationInvocation>
}): GenerationControl {
  const control = Object.freeze({
    signal: options.signal,
    reserve: options.reserve,
    invokeLocal:
      options.invokeLocal ??
      (async () => {
        throw generationError("GENERATION_UNSUPPORTED")
      }),
  }) as GenerationControl
  controls.add(control)
  return control
}

export function isGenerationControl(value: unknown): value is GenerationControl {
  return !!value && typeof value === "object" && controls.has(value)
}

export function generationCandidate(measurement: PreparedRequestMeasurement): GenerationCandidate {
  const semanticId = measurement.input.semanticIdentity?.semanticId
  const payload = measurement.payloadIdentity
  if (!semanticId || !payload) throw generationError("GENERATION_UNSUPPORTED")
  return Object.freeze({ semanticId, payloadId: payload.id, payloadKind: payload.kind })
}

export const NO_GENERATION_RETRY: GenerationRetry = Object.freeze({ mode: "off", maxRetries: 0 })

export function validGenerationRetry(value: unknown): value is GenerationRetry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  const data = value as Record<string, unknown>
  const keys = Object.keys(data)
  if (keys.length !== 2 || !keys.includes("mode") || !keys.includes("maxRetries")) return false
  const { mode, maxRetries } = data
  if (mode !== "off" && mode !== "normal" && mode !== "always") return false
  if (typeof maxRetries !== "number" || !Number.isSafeInteger(maxRetries) || maxRetries < 0) return false
  if (mode === "off" && maxRetries !== 0) return false
  return Number.isSafeInteger(2 * (maxRetries + 1) + 8)
}

export function freezeGenerationRetry(value: GenerationRetry): GenerationRetry {
  if (!validGenerationRetry(value)) throw generationError("GENERATION_UNSUPPORTED")
  return Object.freeze({ ...value })
}
