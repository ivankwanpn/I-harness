export function choiceOf(binding) {
  if (!binding) return undefined
  const { profile, model, reasoningEffort } = binding
  return { profile, model, ...(reasoningEffort !== undefined && { reasoningEffort }) }
}

export const sameModel = (a, b) => Boolean(a && b && a.profile === b.profile && a.model === b.model)
export const sameSelection = (a, b) => sameModel(a, b) && a.reasoningEffort === b.reasoningEffort
export const sameProtocolModel = (a, b) =>
  sameModel(a, b) && (a.protocol == null || a.protocol === b.protocol)

export function providerText(route, routes) {
  const name = route?.providerLabel || route?.profile
  if (!name || !route.profile) return name
  const duplicate = routes.some((r) => r.profile !== route.profile && (r.providerLabel || r.profile) === name)
  return duplicate ? name + ' (' + route.profile + ')' : name
}
export const effortText = (value) =>
  ({ off: '停用思考', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' })[value] ??
  value ??
  '預設'
