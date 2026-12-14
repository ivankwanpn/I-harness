// Isolated worlds may preserve Error.message but drop custom own properties. Use this
// for presentation and invalidating previews only. Authorization remains with the host.
export function bridgeErrorCode(error) {
  return error?.code ?? /(?:^|Error: )([A-Z][A-Z0-9_]+)(?: · |$)/.exec(error?.message ?? '')?.[1]
}
