import { projectionFingerprint } from "./json.ts"
import type { ReasoningEffort } from "./types.ts"

const globalRoute = Object.freeze({ origin: "xai-api" as const, url: "https://api.x.ai" })
const usRoute = Object.freeze({ origin: "xai-us-api" as const, url: "https://us.api.x.ai" })

/** Match only documented HTTPS hosts and preserve the selected region. */
export function officialXaiRoute(baseUrl?: string) {
  const root = baseUrl?.replace(/\/(?:v1\/?)?$/, "")
  if (root === globalRoute.url) return globalRoute
  if (root === usRoute.url) return usRoute
  return undefined
}

const efforts: ReadonlyMap<string, readonly string[]> = new Map([
  ["grok-4.3", ["none", "low", "medium"]],
  ["grok-4.5", ["low", "medium", "high"]],
  ["grok-4.6", ["low", "medium", "high", "xhigh"]],
  ["grok-4.7", ["low", "medium", "high", "xhigh"]],
  ["grok-4.20-multi-agent", ["low", "medium", "high", "xhigh"]],
])

/** Map the harness maximum to the documented maximum on a known model. */
export function resolveXaiEffort(
  baseUrl: string | undefined,
  model: string,
  requested: ReasoningEffort | undefined,
  configured: unknown,
): ReasoningEffort | undefined {
  const allowed = officialXaiRoute(baseUrl) ? efforts.get(model) : undefined
  if (!allowed) return requested
  const maximum = allowed.at(-1) as ReasoningEffort
  const value =
    requested === "max" ? maximum : requested === "off" ? "none" : (requested ?? configured)
  if (typeof value === "string" && !allowed.includes(value)) {
    const message = `${model} supports reasoning efforts: ${allowed.join(", ")}.`
    throw Object.assign(new Error(message), {
      code: "INVALID_ARGUMENT",
      modelFailure: {
        code: "INVALID_ARGUMENT",
        reason: "unsupported-parameter",
        message,
      },
    })
  }
  return requested === "max" ? maximum : requested
}

export function isOfficialDeepSeekApi(baseUrl?: string): boolean {
  return /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/i.test(baseUrl ?? "")
}

export function deepSeekCallFingerprint(call: { id?: string; name: string; args: unknown }): string {
  return projectionFingerprint([call.id ?? null, call.name, call.args])
}

export function isOfficialOpenAIResponses(baseUrl: string | undefined): boolean {
  return baseUrl === undefined || /^https:\/\/api\.openai\.com(?:\/v1)?\/?$/.test(baseUrl)
}

/** Direct Anthropic API only: no custom host, path prefix, query or fragment. */
export function isOfficialAnthropicApi(baseUrl?: string): boolean {
  const value = baseUrl ?? "https://api.anthropic.com"
  try {
    const url = new URL(value)
    return url.origin === "https://api.anthropic.com" && /^\/?$/.test(url.pathname) && !url.search && !url.hash
  } catch {
    return false
  }
}

/** The endpoint used by the actual HTTP request and native replay. */
export function responsesEndpoint(baseUrl: string | undefined, subscription: boolean): string {
  if (subscription) return "https://chatgpt.com/backend-api/codex/responses"
  if (baseUrl === undefined || isOfficialOpenAIResponses(baseUrl))
    return "https://api.openai.com/v1/responses"
  const xai = officialXaiRoute(baseUrl)
  if (xai) return xai.url + "/v1/responses"
  if (isOfficialDeepSeekApi(baseUrl)) return "https://api.deepseek.com/v1/responses"
  const base = baseUrl.replace(/\/+$/, "")
  return base.endsWith("/v1") ? base + "/responses" : base + "/v1/responses"
}

/** Null means this new native record has no safe replay destination. Older
 * records have no field. Never persist URL credentials or queries. */
export function responsesEndpointFingerprint(endpoint: string, subscription: boolean): string | null {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return null
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return null
  return projectionFingerprint(["responses-endpoint-v1", subscription, url.origin, url.pathname])
}

/** Adapter fallback output budget for Messages when neither request nor route supplies max_tokens. */
export const ANTHROPIC_MAX_TOKENS_FALLBACK = 128_000
