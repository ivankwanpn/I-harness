export const codexCatalogVersion = '0.177.4'

export type CatalogProtocol =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'gemini'
  | 'bedrock'
  | 'openai-codex'

export interface CatalogTarget {
  readonly protocol: CatalogProtocol
  readonly baseURL?: string
  readonly modelsURL?: string
  readonly region?: string
}

function defaultBase(protocol: CatalogProtocol, region = 'us-east-1'): string | undefined {
  switch (protocol) {
    case 'openai-completions':
    case 'openai-responses':
      return 'https://api.openai.com'
    case 'anthropic-messages':
      return 'https://api.anthropic.com'
    case 'gemini':
      return 'https://generativelanguage.googleapis.com'
    case 'openai-codex':
      return 'https://chatgpt.com/backend-api/codex'
    case 'bedrock': {
      if (!/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(region)) return
      const domain = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com'
      return 'https://bedrock.' + region + '.' + domain
    }
  }
}

function endpoint(raw: string, base?: URL): URL | undefined {
  if (typeof raw !== 'string' || /[\\#\u0000-\u001f\u007f]/.test(raw)) return
  const value = raw.trim()
  if (!/^https?:\/\/[^/]/i.test(value) && !(base && /^\/(?!\/)/.test(value))) return
  const url = URL.parse(value, base?.href)
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return
  if (url.username || url.password || (base && url.origin !== base.origin)) return
  return url
}

const compatSuffixes = [
  '/api/claudecode',
  '/api/anthropic',
  '/apps/anthropic',
  '/api/coding',
  '/claudecode',
  '/anthropic',
  '/step_plan',
  '/coding',
  '/claude',
]

function compatiblePaths(path: string): string[] {
  const base = path.replace(/\/(?:chat\/completions|completions|responses|messages)$/, '')
  const version = /\/v\d+$/.exec(base)?.[0]
  const paths = [base + (version ? '/models' : '/v1/models')]
  if (version && version !== '/v1') paths.push(base + '/v1/models')

  // Match a compound suffix before its last segment, keeping the tenant prefix.
  const prefix = base.replace(/\/v1$/, '')
  const suffix = compatSuffixes.find((part) => prefix.endsWith(part))
  if (suffix) {
    const root = prefix.slice(0, -suffix.length)
    paths.push(root + '/v1/models', root + '/models')
    if (suffix === '/apps/anthropic') paths.push(root + '/compatible-mode/v1/models')
  }
  return paths
}

/** Ordered alternatives for a single provider. A rejected override never falls back to another URL. */
export function catalogTargets({ protocol, baseURL, modelsURL, region }: CatalogTarget): string[] {
  const fallback = defaultBase(protocol, region)
  if (!fallback) return []
  const url = endpoint(baseURL === undefined ? fallback : baseURL)
  if (!url) return []
  if (modelsURL !== undefined && typeof modelsURL !== 'string') return []
  if (modelsURL?.trim()) {
    const override = endpoint(modelsURL, url)
    return override ? [override.href] : []
  }

  const path = url.pathname.replace(/\/+$/, '')
  switch (protocol) {
    case 'gemini': {
      const base = path.replace(/\/models(?:\/[^/]+:(?:generateContent|streamGenerateContent))?$/, '')
      url.pathname = base.replace(/\/v1(?:beta)?$/, '') + '/v1beta/models'
      if (!url.searchParams.has('pageSize')) url.searchParams.set('pageSize', '1000')
      break
    }
    case 'bedrock':
      if (/^bedrock-runtime(?:-fips)?\..*\.amazonaws\.com(?:\.cn)?$/.test(url.hostname)) return []
      url.pathname = path.endsWith('/foundation-models') ? path : path + '/foundation-models'
      break
    case 'openai-codex': {
      let base = path.replace(/\/(?:models|responses)$/, '') || '/backend-api'
      if (base.endsWith('/backend-api')) base += '/codex'
      url.pathname = base + '/models'
      url.searchParams.set('client_version', codexCatalogVersion)
      break
    }
    case 'openai-completions':
    case 'openai-responses':
    case 'anthropic-messages': {
      const paths = path.endsWith('/models') ? [path] : compatiblePaths(path)
      return [
        ...new Set(
          paths.map((candidate) => {
            url.pathname = candidate
            return url.href
          }),
        ),
      ]
    }
    default:
      return []
  }
  return [url.href]
}

/** A cursor is an opaque query value. Never follow a URL supplied in a response. */
export function nextCatalogUrl(protocol: CatalogProtocol, url: string, next?: string): string | undefined {
  if (typeof next !== 'string' || !next.trim()) return
  const current = endpoint(url)
  if (!current) return
  let key: string
  if (protocol === 'gemini') key = 'pageToken'
  else if (protocol === 'anthropic-messages') {
    key = 'after_id'
    current.searchParams.delete('before_id')
  } else return
  if (current.searchParams.get(key) === next) return
  current.searchParams.set(key, next)
  return current.href
}
