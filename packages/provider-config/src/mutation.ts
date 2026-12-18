import { ProviderConfigValidationError } from "./errors.ts"
import {
  KNOWN_DEFAULT_MODEL_KEYS,
  KNOWN_LLM_ROOT_KEYS,
  KNOWN_MODEL_KEYS,
  KNOWN_PROVIDER_KEYS,
  KNOWN_VIDEO_AUDIO_KEYS,
  normalizeLlm,
  normalizeModelEntry,
  normalizeProviderConfigEntry,
} from "./normalize.ts"
import {
  INPUT_MODALITIES,
  MAX_TOKENS_FIELDS,
  PROVIDER_PROTOCOLS,
  REASONING_EFFORTS,
  type ProviderConfigLlm,
  type ProviderConfigOp,
  type ProviderModel,
} from "./types.ts"
import { cloneJson, copyOwn, hasOwn, isNonEmptyString, isPositiveInteger, isRecord, setOwn } from "./util.ts"

function invalid(message: string): never {
  throw new ProviderConfigValidationError(message)
}

// ---- schema (llm slice only; mirrors the legacy section schema) -----------

interface FieldSpec {
  type: "string" | "number" | "boolean" | "enum" | "array" | "object"
  enum?: readonly string[]
  validate?: (value: unknown) => string | undefined
  fields?: Record<string, FieldSpec>
  required?: readonly string[]
  items?: FieldSpec
}

function positiveInteger(value: unknown): string | undefined {
  return isPositiveInteger(value) ? undefined : "expected a positive integer"
}

const MODEL_FIELDS: Record<string, FieldSpec> = {
  id: { type: "string" },
  name: { type: "string" },
  contextWindow: { type: "number", validate: positiveInteger },
  inputTokenLimit: { type: "number", validate: positiveInteger },
  outputTokenLimit: { type: "number", validate: positiveInteger },
  maxTokens: { type: "number", validate: positiveInteger },
  protocol: { type: "enum", enum: PROVIDER_PROTOCOLS },
  inputModalities: { type: "array", items: { type: "enum", enum: INPUT_MODALITIES } },
}

const PROVIDER_FIELDS: Record<string, FieldSpec> = {
  apiKeyEnv: { type: "string" },
  oauthAccountId: { type: "string" },
  oauthProvider: { type: "enum", enum: ["openai-codex"] },
  baseURL: { type: "string" },
  modelsURL: { type: "string" },
  displayName: { type: "string" },
  catalog: { type: "string" },
  protocol: { type: "enum", enum: PROVIDER_PROTOCOLS },
  headers: { type: "object", items: { type: "string" } },
  inputModalities: { type: "array", items: { type: "enum", enum: INPUT_MODALITIES } },
  maxTokensField: { type: "enum", enum: MAX_TOKENS_FIELDS },
  usageInStream: { type: "boolean" },
  promptCache: {
    type: "object",
    fields: {
      mode: { type: "enum", enum: ["off", "automatic"] },
      retention: { type: "enum", enum: ["5m", "1h"] },
    },
    required: ["mode"],
  },
  nativeToolSearch: {
    type: "object",
    fields: {
      mode: { type: "enum", enum: ["hosted", "client", "anthropic-server-regex", "anthropic-server-bm25"] },
      models: { type: "array", items: { type: "string" } },
    },
    required: ["mode", "models"],
  },
  nativeProgrammatic: {
    type: "object",
    fields: {
      mode: { type: "enum", enum: ["openai-hosted", "anthropic-hosted-code-execution"] },
      models: { type: "array", items: { type: "string" } },
    },
    required: ["mode", "models"],
  },
  models: { type: "array", items: { type: "object", fields: MODEL_FIELDS, required: ["id"] } },
}

const LLM_SCHEMA: FieldSpec = {
  type: "object",
  fields: {
    videoAudio: {
      type: "object",
      fields: { provider: { type: "string" }, model: { type: "string" } },
      required: ["provider", "model"],
    },
    providers: {
      type: "object",
      items: { type: "object", fields: PROVIDER_FIELDS },
    },
    defaultModel: {
      type: "object",
      fields: {
        provider: { type: "string" },
        model: { type: "string" },
        reasoningEffort: { type: "enum", enum: REASONING_EFFORTS },
      },
    },
  },
}

function describeType(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  return typeof value
}

function validateValue(spec: FieldSpec, value: unknown, where: string): void {
  const custom = spec.validate?.(value)
  if (custom !== undefined) invalid(`${where}: ${custom}`)
  switch (spec.type) {
    case "string":
      if (typeof value !== "string" || value === "") {
        invalid(`${where}: expected non-empty string, got ${describeType(value)}`)
      }
      return
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        invalid(`${where}: expected finite number, got ${describeType(value)}`)
      }
      return
    case "boolean":
      if (typeof value !== "boolean") {
        invalid(`${where}: expected boolean, got ${describeType(value)}`)
      }
      return
    case "enum":
      if (typeof value !== "string" || !(spec.enum ?? []).includes(value)) {
        invalid(`${where}: expected one of [${(spec.enum ?? []).join(", ")}], got ${describeType(value)}`)
      }
      return
    case "array": {
      if (!Array.isArray(value)) {
        invalid(`${where}: expected array, got ${describeType(value)}`)
      }
      if (spec.items !== undefined) {
        value.forEach((entry, index) => validateValue(spec.items as FieldSpec, entry, `${where}[${index}]`))
      }
      return
    }
    case "object": {
      if (!isRecord(value)) {
        invalid(`${where}: expected object, got ${describeType(value)}`)
      }
      if (spec.fields !== undefined) {
        for (const [key, entry] of Object.entries(value)) {
          const child = hasOwn(spec.fields, key) ? spec.fields[key] : undefined
          if (child === undefined) invalid(`${where}.${key}: unknown field`)
          validateValue(child, entry, `${where}.${key}`)
        }
        for (const key of spec.required ?? []) {
          if (!hasOwn(value, key)) invalid(`${where}.${key}: required field`)
        }
      } else if (spec.items !== undefined) {
        for (const [key, entry] of Object.entries(value)) {
          validateValue(spec.items, entry, `${where}.${key}`)
        }
      }
      return
    }
  }
}

// ---- path ops --------------------------------------------------------------

type SectionContainer = Record<string, unknown> | unknown[]

function childSpecFor(containerSpec: FieldSpec, segment: string): FieldSpec {
  if (containerSpec.fields !== undefined && hasOwn(containerSpec.fields, segment)) {
    return containerSpec.fields[segment] as FieldSpec
  }
  if (containerSpec.items !== undefined) return containerSpec.items
  return invalid(`unknown field "${segment}"`)
}

function isArrayIndex(segment: string): boolean {
  return /^\d+$/.test(segment)
}

function setIn(parent: SectionContainer, key: string, value: unknown, where: string): void {
  if (Array.isArray(parent)) {
    if (!isArrayIndex(key)) invalid(`${where}: expected array index, got "${key}"`)
    const index = Number(key)
    if (index > parent.length) {
      invalid(`${where}: array index ${index} out of bounds (length ${parent.length})`)
    }
    parent[index] = cloneJson(value)
    return
  }
  setOwn(parent, key, cloneJson(value))
}

function unsetIn(parent: SectionContainer, key: string, where: string): boolean {
  if (Array.isArray(parent)) {
    if (!isArrayIndex(key)) invalid(`${where}: expected array index, got "${key}"`)
    const index = Number(key)
    if (index >= parent.length) return false
    parent.splice(index, 1)
    return true
  }
  if (!hasOwn(parent, key)) return false
  delete parent[key]
  return true
}

function locateParent(
  root: Record<string, unknown>,
  path: string[],
  create: boolean,
): { parent: SectionContainer; key: string; containerSpec: FieldSpec } | null {
  const label = `path "${path.join(".")}"`
  let container: SectionContainer = root
  let containerSpec: FieldSpec = LLM_SCHEMA
  for (let i = 0; i < path.length - 1; i += 1) {
    const segment = path[i] as string
    const childSpec = childSpecFor(containerSpec, segment)
    let next: unknown
    if (Array.isArray(container)) {
      if (!isArrayIndex(segment)) invalid(`${label}: expected array index, got "${segment}"`)
      const index = Number(segment)
      if (index >= container.length) {
        invalid(`${label}: array index ${index} out of bounds (length ${container.length})`)
      }
      next = container[index]
    } else {
      next = hasOwn(container, segment) ? container[segment] : undefined
    }
    if (next === undefined) {
      if (!create) return null
      const materialized: unknown = childSpec.type === "array" ? [] : childSpec.type === "object" ? {} : undefined
      if (materialized === undefined) {
        invalid(`${label}: cannot descend into ${childSpec.type} field "${segment}"`)
      }
      if (Array.isArray(container)) container[Number(segment)] = materialized
      else setOwn(container, segment, materialized)
      next = materialized
    }
    if (!isRecord(next) && !Array.isArray(next)) {
      invalid(`${label}: cannot descend into non-object at "${segment}"`)
    }
    container = next
    containerSpec = childSpec
  }
  return { parent: container, key: path[path.length - 1] as string, containerSpec }
}

function assertSafePath(path: string[]): void {
  if (
    path.length === 0 ||
    path.some(
      (segment) =>
        typeof segment !== "string" ||
        ["__proto__", "prototype", "constructor"].includes(segment),
    )
  ) {
    invalid("invalid mutation path")
  }
}

function applyOp(root: Record<string, unknown>, op: ProviderConfigOp): void {
  const label = `path "${op.path.join(".")}"`
  if (op.op === "set") {
    const target = locateParent(root, op.path, true)
    if (target === null) invalid(label)
    const keySpec = childSpecFor(target.containerSpec, target.key)
    const where = op.path.join(".")
    validateValue(keySpec, op.value, where)
    setIn(target.parent, target.key, op.value, where)
    return
  }
  const target = locateParent(root, op.path, false)
  if (target === null) return
  childSpecFor(target.containerSpec, target.key)
  unsetIn(target.parent, target.key, label)
}

// ---- unknown-field-preserving hydration and replacement -------------------

function reconcileModelsFromRaw(rawModels: unknown): unknown[] | undefined {
  if (!Array.isArray(rawModels)) return undefined
  const out: unknown[] = []
  for (const entry of rawModels) {
    const normalized = normalizeModelEntry(entry)
    // Invalid rows (missing/non-string id or non-record/non-string entries)
    // are dropped together with any unknown fields attached to that row.
    if (normalized === undefined) continue
    if (isRecord(entry)) {
      const model: Record<string, unknown> = {}
      copyOwn(model, entry, KNOWN_MODEL_KEYS)
      copyOwn(model, normalized as unknown as Record<string, unknown>)
      out.push(model)
    } else {
      out.push(cloneJson(normalized))
    }
  }
  return out.length > 0 ? out : undefined
}

/**
 * Reconcile one raw provider record: keep only normalized valid known fields,
 * preserve unknown provider fields and unknown fields on valid model rows, and
 * drop invalid known-only/dirty data. Returns undefined when no provider data
 * (neither valid known nor unknown fields) remains.
 */
function reconcileProviderRecord(rawVal: unknown): Record<string, unknown> | undefined {
  if (!isRecord(rawVal)) return undefined
  const normalized = normalizeProviderConfigEntry(rawVal)
  const out: Record<string, unknown> = {}
  copyOwn(out, rawVal, KNOWN_PROVIDER_KEYS)
  if (normalized !== undefined) {
    for (const [key, value] of Object.entries(normalized)) {
      if (key === "models") continue
      setOwn(out, key, cloneJson(value))
    }
  }
  const models = reconcileModelsFromRaw(rawVal.models)
  if (models !== undefined) setOwn(out, "models", models)
  return Object.keys(out).length > 0 ? out : undefined
}

function normalizedVideoAudio(raw: unknown): { provider: string; model: string } | undefined {
  if (isRecord(raw) && isNonEmptyString(raw.provider) && isNonEmptyString(raw.model)) {
    return { provider: raw.provider, model: raw.model }
  }
  return undefined
}

/**
 * Merge unknown videoAudio subfields from raw/input with the normalized known
 * provider/model pair. Known fields are stripped first so dirty known values do
 * not linger; the object disappears only when no subfields remain.
 */
function mergeVideoAudioFields(
  rawVideoAudio: unknown,
  inputVideoAudio: unknown,
  normalized: { provider: string; model: string } | undefined,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {}
  if (isRecord(rawVideoAudio)) copyOwn(out, rawVideoAudio, KNOWN_VIDEO_AUDIO_KEYS)
  if (isRecord(inputVideoAudio)) copyOwn(out, inputVideoAudio, KNOWN_VIDEO_AUDIO_KEYS)
  if (normalized !== undefined) {
    setOwn(out, "provider", normalized.provider)
    setOwn(out, "model", normalized.model)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Build a mutation base containing every normalized known value plus unknown
 * fields preserved from the raw document. Providers/models stay aligned with
 * `normalizeLlm(raw)` so schema paths and model indices remain compatible.
 */
export function hydrateLlm(rawLlm: unknown): Record<string, unknown> {
  const rawRoot = isRecord(rawLlm) ? rawLlm : {}
  const normalized = normalizeLlm(rawRoot)
  const out: Record<string, unknown> = {}
  copyOwn(out, rawRoot)

  const rawProviders = isRecord(rawRoot.providers) ? rawRoot.providers : {}
  const providers: Record<string, unknown> = {}
  for (const [id, rawVal] of Object.entries(rawProviders)) {
    const reconciled = reconcileProviderRecord(rawVal)
    if (reconciled !== undefined) setOwn(providers, id, reconciled)
  }
  setOwn(out, "providers", providers)

  const rawDefaultModel = isRecord(rawRoot.defaultModel) ? rawRoot.defaultModel : {}
  const defaultModel: Record<string, unknown> = {}
  copyOwn(defaultModel, rawDefaultModel, KNOWN_DEFAULT_MODEL_KEYS)
  copyOwn(defaultModel, normalized.defaultModel as unknown as Record<string, unknown>)
  setOwn(out, "defaultModel", defaultModel)

  const videoAudio = mergeVideoAudioFields(rawRoot.videoAudio, undefined, normalized.videoAudio)
  if (videoAudio !== undefined) setOwn(out, "videoAudio", videoAudio)
  else if (hasOwn(out, "videoAudio")) delete out.videoAudio
  return out
}

function mergeUnknownRecord(
  first: unknown,
  second: unknown,
  skip: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (isRecord(first)) copyOwn(out, first, skip)
  if (isRecord(second)) copyOwn(out, second, skip)
  return out
}

function modelQueues(rawModels: unknown): Map<string, Record<string, unknown>[]> {
  const queues = new Map<string, Record<string, unknown>[]>()
  if (!Array.isArray(rawModels)) return queues
  for (const entry of rawModels) {
    if (!isRecord(entry) || !isNonEmptyString(entry.id)) continue
    const list = queues.get(entry.id) ?? []
    list.push(entry)
    queues.set(entry.id, list)
  }
  return queues
}

function mergeModelsForSet(
  rawModels: unknown,
  inputModels: unknown,
  normalizedModels: ProviderModel[],
): unknown[] {
  const rawQueues = modelQueues(rawModels)
  const inputQueues = modelQueues(inputModels)
  const out: unknown[] = []
  for (const normalized of normalizedModels) {
    const rawMatch = rawQueues.get(normalized.id)?.shift()
    const inputMatch = inputQueues.get(normalized.id)?.shift()
    const model = mergeUnknownRecord(rawMatch, inputMatch, KNOWN_MODEL_KEYS)
    copyOwn(model, normalized as unknown as Record<string, unknown>)
    out.push(model)
  }
  return out
}

function mergeProviderForSet(
  rawVal: unknown,
  inputVal: unknown,
  normalized: NonNullable<ReturnType<typeof normalizeProviderConfigEntry>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (isRecord(rawVal)) copyOwn(out, rawVal, KNOWN_PROVIDER_KEYS)
  if (isRecord(inputVal)) copyOwn(out, inputVal, KNOWN_PROVIDER_KEYS)
  for (const [key, value] of Object.entries(normalized)) {
    if (key === "models") continue
    setOwn(out, key, cloneJson(value))
  }
  if (normalized.models !== undefined) {
    setOwn(
      out,
      "models",
      mergeModelsForSet(
        isRecord(rawVal) ? rawVal.models : undefined,
        isRecord(inputVal) ? inputVal.models : undefined,
        normalized.models,
      ),
    )
  }
  return out
}

/**
 * Replace the known `llm` section from normalized input while preserving
 * unknown fields already on disk and unknown fields supplied in the input.
 * Known providers absent from the input are removed; unknown-only provider
 * entries already on disk are retained.
 */
export function mergeLlmForSet(rawRootValue: unknown, inputRoot: Record<string, unknown>): Record<string, unknown> {
  const rawRoot = isRecord(rawRootValue) ? rawRootValue : {}
  const normalized: ProviderConfigLlm = normalizeLlm(inputRoot)
  const out: Record<string, unknown> = {}
  copyOwn(out, rawRoot)
  copyOwn(out, inputRoot, KNOWN_LLM_ROOT_KEYS)

  const rawProviders = isRecord(rawRoot.providers) ? rawRoot.providers : {}
  const inputProviders = isRecord(inputRoot.providers) ? inputRoot.providers : {}
  const providers: Record<string, unknown> = {}
  const handled = new Set<string>()

  for (const id of Object.keys(rawProviders)) {
    const rawVal = rawProviders[id]
    const normalizedProvider = hasOwn(normalized.providers, id) ? normalized.providers[id] : undefined
    const inputVal = hasOwn(inputProviders, id) ? inputProviders[id] : undefined
    if (normalizedProvider !== undefined) {
      setOwn(providers, id, mergeProviderForSet(rawVal, inputVal, normalizedProvider))
      handled.add(id)
    } else if (
      hasOwn(inputProviders, id) &&
      isRecord(inputVal) &&
      normalizeProviderConfigEntry(inputVal) === undefined
    ) {
      const merged = mergeUnknownRecord(rawVal, inputVal, KNOWN_PROVIDER_KEYS)
      if (Object.keys(merged).length > 0) setOwn(providers, id, merged)
      handled.add(id)
    } else if (isRecord(rawVal) && normalizeProviderConfigEntry(rawVal) === undefined) {
      const reconciled = reconcileProviderRecord(rawVal)
      if (reconciled !== undefined) setOwn(providers, id, reconciled)
      handled.add(id)
    }
  }
  for (const [id, normalizedProvider] of Object.entries(normalized.providers)) {
    if (handled.has(id)) continue
    const inputVal = hasOwn(inputProviders, id) ? inputProviders[id] : undefined
    setOwn(providers, id, mergeProviderForSet(rawProviders[id], inputVal, normalizedProvider))
    handled.add(id)
  }
  for (const [id, inputVal] of Object.entries(inputProviders)) {
    if (handled.has(id)) continue
    if (isRecord(inputVal) && normalizeProviderConfigEntry(inputVal) === undefined) {
      const merged = mergeUnknownRecord(undefined, inputVal, KNOWN_PROVIDER_KEYS)
      if (Object.keys(merged).length > 0) setOwn(providers, id, merged)
      handled.add(id)
    }
  }
  setOwn(out, "providers", providers)

  const rawDefaultModel = isRecord(rawRoot.defaultModel) ? rawRoot.defaultModel : {}
  const inputDefaultModel = isRecord(inputRoot.defaultModel) ? inputRoot.defaultModel : {}
  const defaultModel: Record<string, unknown> = {}
  copyOwn(defaultModel, rawDefaultModel, KNOWN_DEFAULT_MODEL_KEYS)
  copyOwn(defaultModel, inputDefaultModel, KNOWN_DEFAULT_MODEL_KEYS)
  copyOwn(defaultModel, normalized.defaultModel as unknown as Record<string, unknown>)
  setOwn(out, "defaultModel", defaultModel)

  const videoAudio = mergeVideoAudioFields(rawRoot.videoAudio, inputRoot.videoAudio, normalized.videoAudio)
  if (videoAudio !== undefined) setOwn(out, "videoAudio", videoAudio)
  else if (hasOwn(out, "videoAudio")) delete out.videoAudio
  return out
}

/**
 * Reconcile a hydrated llm object after path ops so writes contain only valid
 * known fields/rows plus preserved unknown fields. A dirty known value (for
 * example a model row whose id was unset or an invalid promptCache left on an
 * unknown-only provider) is removed, while legitimate unknown-only providers
 * and unknown fields on valid model rows survive.
 */
export function reconcileLlmAfterOps(target: Record<string, unknown>): void {
  if (isRecord(target.providers)) {
    const providers = target.providers
    for (const id of Object.keys(providers)) {
      const reconciled = reconcileProviderRecord(providers[id])
      if (reconciled === undefined) delete providers[id]
      else setOwn(providers, id, reconciled)
    }
  } else {
    setOwn(target, "providers", {})
  }

  if (isRecord(target.defaultModel)) {
    const defaultModel = target.defaultModel
    const normalized = normalizeLlm({ defaultModel }).defaultModel
    for (const key of KNOWN_DEFAULT_MODEL_KEYS) delete defaultModel[key]
    copyOwn(defaultModel, normalized as unknown as Record<string, unknown>)
    setOwn(target, "defaultModel", defaultModel)
  } else {
    setOwn(target, "defaultModel", { provider: "", model: "" })
  }

  if (hasOwn(target, "videoAudio")) {
    const rawVideoAudio = target.videoAudio
    const reconciled = mergeVideoAudioFields(
      rawVideoAudio,
      undefined,
      normalizedVideoAudio(rawVideoAudio),
    )
    if (reconciled === undefined) delete target.videoAudio
    else setOwn(target, "videoAudio", reconciled)
  }
}

function stableStringify(value: unknown): string {
  if (value === undefined) return JSON.stringify(null)
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  const keys = Object.keys(value).sort()
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`)
    .join(",")}}`
}

/**
 * Validate and apply legacy-compatible path ops to a hydrated llm object.
 * Mutates `target` (callers pass a clone). Returns touched provider ids.
 */
export function applyLlmOpsInPlace(
  target: Record<string, unknown>,
  rawOps: unknown,
  currentNormalized: ProviderConfigLlm,
): Set<string> {
  if (!Array.isArray(rawOps)) invalid("ops: expected array")
  const touched = new Set<string>()
  for (const candidate of rawOps) {
    if (!isRecord(candidate)) invalid("op: expected object")
    const op = candidate.op
    const path = candidate.path
    if (op !== "set" && op !== "unset") invalid(`op: expected "set" or "unset"`)
    if (!Array.isArray(path) || path.some((segment) => typeof segment !== "string")) {
      invalid("op path must be an array of strings")
    }
    const segments = path as string[]
    assertSafePath(segments)
    if (op === "set") applyOp(target, { op: "set", path: segments, value: candidate.value })
    else applyOp(target, { op: "unset", path: segments })
    if (segments[0] === "providers" && segments.length >= 2) touched.add(segments[1] as string)
  }
  if (isRecord(target.providers)) {
    const checkIds = new Set<string>([
      ...Object.keys(currentNormalized.providers),
      ...touched,
    ])
    for (const id of checkIds) {
      if (!hasOwn(target.providers, id)) continue
      const provider = target.providers[id]
      if (isRecord(provider) && hasOwn(provider, "promptCache")) {
        validateValue(
          PROVIDER_FIELDS.promptCache as FieldSpec,
          provider.promptCache,
          `providers.${id}.promptCache`,
        )
      }
      if (isRecord(provider) && hasOwn(provider, "nativeToolSearch")) {
        validateValue(
          PROVIDER_FIELDS.nativeToolSearch as FieldSpec,
          provider.nativeToolSearch,
          `providers.${id}.nativeToolSearch`,
        )
        const value = provider.nativeToolSearch as { mode: string; models: string[] }
        if (!value.models.length || new Set(value.models).size !== value.models.length)
          invalid(`providers.${id}.nativeToolSearch.models: expected non-empty unique model ids`)
      }
      if (isRecord(provider) && hasOwn(provider, "nativeProgrammatic")) {
        validateValue(
          PROVIDER_FIELDS.nativeProgrammatic as FieldSpec,
          provider.nativeProgrammatic,
          `providers.${id}.nativeProgrammatic`,
        )
        const value = provider.nativeProgrammatic as { mode: string; models: string[] }
        if (!value.models.length || new Set(value.models).size !== value.models.length)
          invalid(`providers.${id}.nativeProgrammatic.models: expected non-empty unique model ids`)
      }
    }
  }
  return touched
}

export function llmChanged(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  return stableStringify(before) !== stableStringify(after)
}

/** Remove one legacy `tui.providers.providers[id]` row while retaining other tui/pin data. */
export function dropLegacyTuiRow(
  rawDocument: Record<string, unknown>,
  id: string,
): { changed: false } | { changed: true; tui: Record<string, unknown> } {
  const tuiRaw = isRecord(rawDocument.tui) ? rawDocument.tui : undefined
  const pinRaw = tuiRaw !== undefined && isRecord(tuiRaw.providers) ? tuiRaw.providers : undefined
  const rowsRaw = pinRaw !== undefined && isRecord(pinRaw.providers) ? pinRaw.providers : undefined
  if (tuiRaw === undefined || pinRaw === undefined || rowsRaw === undefined || !hasOwn(rowsRaw, id)) {
    return { changed: false }
  }
  const tui = cloneJson(tuiRaw) as Record<string, unknown>
  const pin = tui.providers as Record<string, unknown>
  const rows = pin.providers as Record<string, unknown>
  delete rows[id]
  if (Object.keys(rows).length === 0) {
    const hasUnknownPinFields = Object.keys(pin).some(
      (key) => key !== "providers" && key !== "activeProviderId",
    )
    if (!hasUnknownPinFields) {
      delete tui.providers
    } else {
      // Keep unknown pin fields alive; without a rows map the legacy fallback is off.
      delete pin.providers
      if (pin.activeProviderId === id) pin.activeProviderId = ""
    }
  } else if (pin.activeProviderId === id) {
    pin.activeProviderId = ""
  }
  return { changed: true, tui }
}
