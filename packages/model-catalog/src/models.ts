import { mergeCatalog, type CatalogModel } from './merge.ts'
import { codexCatalogVersion, type CatalogProtocol } from './targets.ts'

export interface CatalogPage {
  readonly models: readonly CatalogModel[]
  readonly next?: string
}

type Row = Record<string, unknown>

function record(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function failed(row: Row): boolean {
  if (row.error || row.success === false || row.ok === false || row.__type !== undefined) return true
  if (Array.isArray(row.errors) ? row.errors.length > 0 : row.errors) return true
  return [row.type, row.object, row.status, row.statusCode, row.code].some((value) => {
    if (typeof value === 'number') return value >= 400
    if (typeof value !== 'string') return false
    return (
      Number(value) >= 400 ||
      /(?:^|_)(error|failed|failure|denied|forbidden|unauthorized)$/i.test(value.trim())
    )
  })
}

function text(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() && !/[\u0000-\u001f\u007f]/.test(value)) return value.trim()
  }
}

function tokens(...values: unknown[]): number | undefined {
  return values.find((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0)
}

function labels(values: unknown, effort = false): string[] | undefined {
  if (!Array.isArray(values)) return
  const items = new Set<string>()
  for (const item of values) {
    const label = text(effort && record(item) ? item.effort : item)
    if (label) items.add(effort ? label : label.toLowerCase())
  }
  if (items.size) return [...items]
}

function listedInCodex(row: Row): boolean {
  if (row.visibility !== 'list' || row.supported_in_api === false) return false
  if (row.available === false || row.is_available === false || row.enabled === false || row.disabled === true)
    return false
  if (
    row.allow_only_codex_cloud_agent_orchestrator === true ||
    row.allow_only_chatgpt_workspace_executor === true
  )
    return false
  const min = row.minimal_client_version
  if (min == null) return true
  return (
    typeof min === 'string' &&
    /^\d+\.\d+\.\d+$/.test(min) &&
    min.localeCompare(codexCatalogVersion, 'en', { numeric: true }) <= 0
  )
}

function entries(protocol: CatalogProtocol, page: Row): unknown[] | undefined {
  const { data, models, modelSummaries } = page
  switch (protocol) {
    case 'bedrock':
      return Array.isArray(modelSummaries) ? modelSummaries : undefined
    case 'openai-codex':
      if (Array.isArray(models)) return models
      if (record(models)) {
        return Object.entries(models).map(([id, value]) => (record(value) ? { id, ...value } : null))
      }
      if (Array.isArray(page.items)) return page.items
      return Array.isArray(data) ? data : undefined
    case 'gemini':
      if (Array.isArray(models)) return models
      return Array.isArray(data) ? data : undefined
    case 'openai-completions':
    case 'openai-responses':
    case 'anthropic-messages':
      if (Array.isArray(data)) return data
      // Some compatible models[] lists pair the public slug with an internal database ID.
      if (Array.isArray(models))
        return models.map((row) => (record(row) && text(row.slug) ? { ...row, id: row.slug } : row))
      return
  }
}

function modelId(protocol: CatalogProtocol, row: Row): string | undefined {
  if (protocol === 'bedrock') return text(row.modelId)
  if (protocol === 'openai-codex') return listedInCodex(row) ? text(row.slug, row.id, row.model) : undefined
  const name = text(row.name)
  if (protocol === 'gemini') {
    const methods = row.supportedGenerationMethods
    if (
      Array.isArray(methods) &&
      methods.length &&
      !methods.includes('generateContent') &&
      !methods.includes('streamGenerateContent')
    )
      return
    return text(text(row.id, row.slug, name)?.replace(/^models\//, ''))
  }
  const types = row.supported_endpoint_types
  if (
    Array.isArray(types) &&
    ['image-generation', 'openai-video', 'embeddings', 'jina-rerank'].includes(types[0])
  )
    return
  return text(row.id, row.slug, name?.startsWith('models/') ? name.slice(7) : undefined)
}

function supported(value: unknown): boolean {
  return record(value) && value.supported === true
}

function normalize(protocol: CatalogProtocol, row: unknown): CatalogModel | undefined {
  if (!record(row) || failed(row)) return
  if (row.object !== undefined && row.object !== 'model') return
  const id = modelId(protocol, row)
  if (!id) return
  const label = text(row.name)
  const name =
    text(
      row.display_name,
      row.displayName,
      row.modelName,
      label?.startsWith('models/') ? undefined : label,
    ) ?? id
  const contextWindow = tokens(
    row.context_window,
    row.contextWindow,
    row.context_length,
    row.max_input_tokens,
    row.inputTokenLimit,
    row.max_context_window,
  )
  // mergeCatalog checks this explicit limit against all defaults for the same ID.
  const maximumContextWindow = protocol === 'openai-codex' ? tokens(row.max_context_window) : undefined
  const architecture = record(row.architecture) ? row.architecture : undefined
  let inputModalities = labels(row.input_modalities ?? row.inputModalities ?? architecture?.input_modalities)
  let reasoningEfforts = labels(
    row.supported_reasoning_levels ??
      row.reasoningEfforts ??
      row.supported_reasoning_efforts ??
      row.reasoning_efforts,
    true,
  )

  if (protocol === 'anthropic-messages' && record(row.capabilities)) {
    const { image_input, pdf_input, effort } = row.capabilities
    if (!inputModalities && (record(image_input) || record(pdf_input))) {
      inputModalities = ['text']
      if (supported(image_input)) inputModalities.push('image')
      if (supported(pdf_input)) inputModalities.push('pdf')
    }
    if (!reasoningEfforts && record(effort) && effort.supported !== false) {
      const levels = ['low', 'medium', 'high', 'xhigh', 'max'].filter((level) => supported(effort[level]))
      if (levels.length) reasoningEfforts = levels
    }
  }
  return {
    id,
    name,
    ...(contextWindow && { contextWindow }),
    ...(maximumContextWindow && { maximumContextWindow }),
    ...(inputModalities && { inputModalities }),
    ...(reasoningEfforts && { reasoningEfforts }),
  }
}

/** Decode a single JSON response. Page cursors are independent of any rejected rows. */
export function parseCatalogPage(protocol: CatalogProtocol, json: unknown): CatalogPage {
  const page = protocol === 'openai-codex' && Array.isArray(json) ? { models: json } : json
  if (!record(page) || failed(page)) return { models: [] }
  const rows = entries(protocol, page)
  if (!rows) return { models: [] }
  const models: CatalogModel[] = []
  for (const row of rows) {
    const model = normalize(protocol, row)
    if (model) models.push(model)
  }
  let next: string | undefined
  if (protocol === 'gemini' && typeof page.nextPageToken === 'string' && page.nextPageToken.trim())
    next = page.nextPageToken
  if (protocol === 'anthropic-messages' && page.has_more === true) next = text(page.last_id)
  return { models: mergeCatalog([], models), ...(next && { next }) }
}
