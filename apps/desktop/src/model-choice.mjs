export function choiceOf(binding) {
  if (!binding) return undefined
  const { profile, model, reasoningEffort } = binding
  return { profile, model, ...(reasoningEffort !== undefined && { reasoningEffort }) }
}

export const sameModel = (a, b) => Boolean(a && b && a.profile === b.profile && a.model === b.model)
export const sameSelection = (a, b) => sameModel(a, b) && a.reasoningEffort === b.reasoningEffort
export const sameProtocolModel = (a, b) =>
  sameModel(a, b) && (a.protocol == null || a.protocol === b.protocol)

/** Whether a selection still names a catalog route (or the direct launch route). */
export function modelAvailable(choice, choices, launchChoice) {
  if (!choice) return false
  if (launchChoice?.profile === null && sameModel(launchChoice, choice)) return true
  return Boolean(choices?.some((item) => sameModel(item, choice)))
}

/** The remembered selection to clear once a loaded catalog no longer offers it. */
export function staleRememberedModel(preference, sessionId, choices, launchChoice) {
  if (!choices || preference?.sessionId !== sessionId || !preference.choice) return null
  return modelAvailable(preference.choice, choices, launchChoice) ? null : preference.choice
}

/** Remove a remembered choice only while it still names the stale selection. */
export function dropRememberedModel(storage, key, stale) {
  try {
    const remembered = JSON.parse(storage.getItem(key))
    if (!sameModel(remembered?.choice, stale)) return false
    storage.removeItem(key)
    return true
  } catch {
    return false
  }
}

export function providerText(route, routes) {
  const name = route?.providerLabel || route?.profile
  if (!name || !route.profile) return name
  const duplicate = routes.some((r) => r.profile !== route.profile && (r.providerLabel || r.profile) === name)
  return duplicate ? name + ' (' + route.profile + ')' : name
}
// A past session can be opened after its subscription has been disconnected.
// Never show the opaque account-derived key as a provider name.
export function recordedProviderText(selection, choices = [], subscriptionLabel = 'ChatGPT 訂閱') {
  if (!selection) return
  if (/^codex-sub-[0-9a-f]{16}$/.test(selection.profile)) return subscriptionLabel
  const route = choices?.find(item => sameProtocolModel(selection, item))
  return providerText(route, choices) || selection.profile
}
export const effortText = (value) =>
  ({ off: '停用思考', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' })[value] ??
  value ??
  '預設'
