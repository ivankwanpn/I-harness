import { useSyncExternalStore } from 'react'
import { languageFrom, label, languages, message } from '@ih-neo/ui-language'

export { languages }
export const preferenceKey = 'neo-ui-language-v1'

const setupLanguage = languageFrom(globalThis.window?.neo?.setupLanguage)
function read() {
  try {
    const saved = globalThis.localStorage?.getItem(preferenceKey)
    return saved ? languageFrom(saved) : setupLanguage
  } catch {
    return setupLanguage
  }
}

let current = read()
const tables = new Set(),
  listeners = new Set()
function subscribe(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export const locale = () => current
export const ui = (source) => label(current, source)
export const uiText = (source, values) => message(current, source, values)
export const searchNames = (source) => languages.map(({ id }) => label(id, source)).join(' ')
export const useLanguage = () => useSyncExternalStore(subscribe, locale, locale)

// Module-level display tables are replaced before React reads the new locale.
// No renderer reload, new session, IPC replay or media teardown is involved.
export function refreshLabels(update) {
  tables.add(update)
  return () => tables.delete(update)
}
function apply(language) {
  if (typeof document !== 'undefined') document.documentElement.lang = language
  if (language === current) return
  current = language
  for (const replace of tables) replace()
  for (const notify of listeners) notify()
}
export function initializeLanguage() {
  const onChange = (event) => {
    if (event.key === null || event.key === preferenceKey) apply(read())
  }
  apply(read())
  window.addEventListener('storage', onChange)
  return () => window.removeEventListener('storage', onChange)
}
export function setLanguage(language) {
  if (!languages.some(({ id }) => id === language)) throw Error('Unknown interface language')
  localStorage.setItem(preferenceKey, language)
  apply(language)
}
