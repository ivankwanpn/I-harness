import { useCallback } from 'react'
import { useLanguage } from './ui-language.mjs'

// Adapt the presentation components to the same preference as the workbench.
// Static labels in their source are localized at the same call sites as Neo's.
export function useLocale(select) {
  const locale = useLanguage()
  return select({ locale })
}
export function useText() {
  const locale = useLanguage()
  return useCallback(
    (text, values = {}) =>
      text.replace(/\{(\w+)\}/g, (token, key) =>
        Object.hasOwn(values, key) && values[key] !== undefined ? String(values[key]) : token,
      ),
    [locale],
  )
}
