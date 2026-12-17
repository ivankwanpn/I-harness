import type {
  GenerationPolicy,
  ModelLimits,
  NumericEvidence,
} from "./evidence.ts"
import type { ProviderModelContext, ProviderProfile } from "./types.ts"

export interface ModelCard {
  contextWindow?: number
  maxOutputTokens?: number
}

export interface ModelCatalogRow {
  modelId: string
  aliases: string[]
  card: ModelCard
}

export interface ModelCatalogFamilySource {
  family: string
  source: string
}

export interface ModelCatalogProvenance {
  generatedAt: string
  families: ModelCatalogFamilySource[]
}

interface CatalogFamily {
  source: string
  models: Record<string, { contextWindow?: number; maxOutputTokens?: number; aliases?: string[] }>
}

// Ported from the legacy provider ownership snapshot (`model-catalog.json`,
// generatedAt 2026-09-19). Values, aliases and provenance strings are kept
// verbatim so binding fingerprints and context evidence remain comparable.
const FAMILIES: Record<string, CatalogFamily> = {
  deepseek: {
    source:
      "DeepSeek API docs — the v4 line: 1,048,576 context / 384,000 max output. The retired names are still callable and are served by the SAME model, so they are aliases of deepseek-flash here rather than rows of their own.",
    models: {
      "deepseek-flash": {
        contextWindow: 1048576,
        maxOutputTokens: 384000,
        aliases: ["deepseek-v4-flash", "deepseek-v4-flash-vision-exp"],
      },
      "deepseek-v4-pro": { contextWindow: 1048576, maxOutputTokens: 384000 },
    },
  },
  gemini: {
    source:
      "Google AI docs — Gemini 2.5 series: 1,048,576 context / 65,536 max output; Gemini 1.5 Pro: 2,097,152 context / 8,192 max output.",
    models: {
      "gemini-2.5-pro": { contextWindow: 1048576, maxOutputTokens: 65536 },
      "gemini-2.5-flash": { contextWindow: 1048576, maxOutputTokens: 65536 },
      "gemini-1.5-pro": { contextWindow: 2097152, maxOutputTokens: 8192 },
    },
  },
  bedrock: {
    source:
      "Anthropic Claude 3.5 family docs — 200,000 context / 8,192 max output, for anthropic.claude-3-5-sonnet-20241022 and anthropic.claude-3-5-haiku-20241022.",
    models: {
      "anthropic.claude-3-5-sonnet-20241022": { contextWindow: 200000, maxOutputTokens: 8192 },
      "anthropic.claude-3-5-haiku-20241022": { contextWindow: 200000, maxOutputTokens: 8192 },
    },
  },
}

const GENERATED_AT = "2026-09-19"

function buildCatalog(): {
  lookup: Record<string, Record<string, ModelCard>>
  rows: Record<string, ModelCatalogRow[]>
  provenance: ModelCatalogProvenance
} {
  const lookup: Record<string, Record<string, ModelCard>> = {}
  const rows: Record<string, ModelCatalogRow[]> = {}
  const provenance: ModelCatalogProvenance = { generatedAt: GENERATED_AT, families: [] }
  for (const [family, body] of Object.entries(FAMILIES)) {
    const familyLookup: Record<string, ModelCard> = {}
    const familyRows: ModelCatalogRow[] = []
    for (const [modelId, raw] of Object.entries(body.models)) {
      const card: ModelCard = {
        ...(raw.contextWindow !== undefined ? { contextWindow: raw.contextWindow } : {}),
        ...(raw.maxOutputTokens !== undefined ? { maxOutputTokens: raw.maxOutputTokens } : {}),
      }
      familyLookup[modelId] = card
      for (const alias of raw.aliases ?? []) familyLookup[alias] = card
      familyRows.push({ modelId, aliases: [...(raw.aliases ?? [])], card })
    }
    lookup[family] = familyLookup
    rows[family] = familyRows
    provenance.families.push({ family, source: body.source })
  }
  return { lookup, rows, provenance }
}

const CATALOG = buildCatalog()

export function resolveModelCard(family: string, modelId: string): ModelCard | undefined {
  const card = CATALOG.lookup[family]?.[modelId]
  return card === undefined ? undefined : { ...card }
}

export function resolveModelCatalogProvenance(): ModelCatalogProvenance {
  return {
    generatedAt: CATALOG.provenance.generatedAt,
    families: CATALOG.provenance.families.map((entry) => ({ ...entry })),
  }
}

export function listModelCatalogFamily(family: string): ModelCatalogRow[] {
  const rows = CATALOG.rows[family]
  if (rows === undefined) return []
  return rows.map((row) => ({
    modelId: row.modelId,
    aliases: [...row.aliases],
    card: { ...row.card },
  }))
}

export function resolveModelContext(
  profile: ProviderProfile,
  modelId: string,
): ProviderModelContext {
  const override = profile.modelContexts?.[modelId]
  const contextWindow = override?.contextWindow ?? profile.contextWindow
  const maxContextWindow = override?.maxContextWindow ?? profile.maxContextWindow
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxContextWindow !== undefined ? { maxContextWindow } : {}),
  }
}

function numeric(
  value: number | undefined,
  origin: NumericEvidence["origin"],
  sourceId: string,
): NumericEvidence | undefined {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("model budget evidence must be a positive safe integer")
  }
  if (sourceId.length > 256 || !/^[a-zA-Z0-9:._-]+$/.test(sourceId)) {
    throw new Error("invalid model budget source ID")
  }
  return { value, origin, sourceId }
}

export interface EffectiveContextInput {
  profile: ProviderProfile
  modelId: string
  userModel?: {
    contextWindow?: number
    inputTokenLimit?: number
    outputTokenLimit?: number
    maxTokens?: number
  }
}

export interface EffectiveModelContext {
  contextWindow?: number
  maxContextWindow?: number
  maxOutputTokens?: number
}

export interface ResolvedModelContextEvidence extends EffectiveModelContext {
  readonly limits: ModelLimits
  readonly generation: GenerationPolicy
}

/** One per-field resolution; a stored row does not authenticate human intent. */
export function resolveEffectiveModelContextEvidence(
  input: EffectiveContextInput,
): ResolvedModelContextEvidence | undefined {
  const { profile, modelId, userModel } = input
  const override = profile.modelContexts?.[modelId]
  const family = profile.catalog ?? profile.name
  const card = resolveModelCard(family, modelId)
  const revision = card ? resolveModelCatalogProvenance().generatedAt : undefined
  const catalogSource = `catalog:${family}:${revision}`
  const contextTokens =
    userModel?.contextWindow !== undefined
      ? numeric(userModel.contextWindow, "configured-model-row", "settings-model-row-v1")
      : override?.contextWindow !== undefined
        ? numeric(override.contextWindow, "profile-model", "profile-model-v1")
        : profile.contextWindow !== undefined
          ? numeric(profile.contextWindow, "profile", "profile-v1")
          : numeric(card?.contextWindow, "catalog", catalogSource)
  const contextCeilingTokens =
    override?.maxContextWindow !== undefined
      ? numeric(override.maxContextWindow, "profile-model", "profile-model-v1")
      : numeric(profile.maxContextWindow, "profile", "profile-v1")
  const inputTokens = numeric(
    userModel?.inputTokenLimit,
    "configured-model-row",
    "settings-model-row-v1",
  )
  const outputTokens =
    numeric(userModel?.outputTokenLimit, "configured-model-row", "settings-model-row-v1") ??
    numeric(card?.maxOutputTokens, "catalog", catalogSource)
  const configured = numeric(userModel?.maxTokens, "configured-model-row", "settings-model-row-v1")
  const outputCap = configured
  const limits: ModelLimits = {
    ...(contextTokens ? { contextTokens } : {}),
    ...(contextCeilingTokens ? { contextCeilingTokens } : {}),
    ...(inputTokens ? { inputTokens } : {}),
    ...(outputTokens ? { outputTokens } : {}),
  }
  if (!contextTokens && !contextCeilingTokens && !inputTokens && !outputCap && !outputTokens) {
    return undefined
  }
  return {
    ...(contextTokens !== undefined ? { contextWindow: contextTokens.value } : {}),
    ...(contextCeilingTokens !== undefined
      ? { maxContextWindow: contextCeilingTokens.value }
      : {}),
    ...(configured ? { maxOutputTokens: configured.value } : {}),
    limits,
    generation: {
      origin: configured
        ? "configured"
        : card?.maxOutputTokens
          ? "legacy-catalog-default"
          : "unspecified",
      ...(outputCap ? { outputCap } : {}),
    },
  }
}
