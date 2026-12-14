import connections from './messages/connections.json' with { type: 'json' }
import context from './messages/context.json' with { type: 'json' }
import workspace from './messages/workspace.json' with { type: 'json' }
import projects from './messages/projects.json' with { type: 'json' }
import conversation from './messages/conversation.json' with { type: 'json' }
import sessions from './messages/sessions.json' with { type: 'json' }
import permissions from './messages/permissions.json' with { type: 'json' }
import usage from './messages/usage.json' with { type: 'json' }
import diagnostics from './messages/diagnostics.json' with { type: 'json' }
import timeline from './messages/timeline.json' with { type: 'json' }
import common from './messages/common.json' with { type: 'json' }
import sessionErrors from './messages/sessionErrors.json' with { type: 'json' }
import serviceErrors from './messages/serviceErrors.json' with { type: 'json' }
import operationErrors from './messages/operationErrors.json' with { type: 'json' }
export const languages = Object.freeze([
  Object.freeze({ id: 'zh-Hant', label: '繁體中文' }),
  Object.freeze({ id: 'zh-Hans', label: '简体中文' }),
  Object.freeze({ id: 'en', label: 'English' }),
] as const)

export type Language = (typeof languages)[number]['id']
export function languageFrom(value: unknown): Language {
  if (typeof value !== 'string') return 'zh-Hant'
  const tag = value.trim().toLowerCase().replaceAll('_', '-')
  if (/^en(?:-|$)/.test(tag)) return 'en'
  if (/^zh-(?:hans|cn|sg)(?:-|$)/.test(tag)) return 'zh-Hans'
  return 'zh-Hant'
}

const labels = new Map<string, readonly string[]>()
const catalogs: readonly Record<string, string[]>[] = [
  connections,
  context,
  workspace,
  projects,
  conversation,
  sessions,
  permissions,
  usage,
  diagnostics,
  timeline,
  common,
  sessionErrors,
  serviceErrors,
  operationErrors,
]
for (const entries of catalogs) {
  for (const [source, pair] of Object.entries(entries)) {
    if (labels.has(source)) throw Error('Duplicate interface label: ' + source)
    labels.set(source, pair)
  }
}

/** Only authored UI labels belong here, never user messages, file contents or generated answers. */
export function hasLabel(source: string): boolean {
  return labels.has(source.trim().replace(/\s+/gu, ' '))
}
export function label(language: Language, source: string): string {
  if (language === 'zh-Hant') return source
  const trimmed = source.trim()
  const pair = labels.get(trimmed.replace(/\s+/gu, ' '))
  const translated = pair?.[language === 'en' ? 1 : 0]
  if (!translated) return source
  const start = source.indexOf(trimmed)
  const end = start + trimmed.length
  const text = start ? translated.trimStart() : translated
  return source.slice(0, start) + (end < source.length ? text.trimEnd() : text) + source.slice(end)
}

export function message(
  language: Language,
  source: string,
  values: Readonly<Record<string, unknown>>,
): string {
  return label(language, source).replace(
    /\{(\w+)(?:\|([^{}|]*)\|([^{}|]*))?\}/g,
    (token, key: string, one?: string, many?: string) => {
      if (!Object.hasOwn(values, key) || values[key] === undefined) return token
      const value = String(values[key])
      if (one !== undefined && many !== undefined) return value === '1' ? one : many
      return value
    },
  )
}
