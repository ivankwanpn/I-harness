import { isDeepStrictEqual } from 'node:util'
import { resolveTeamRoles } from '@ih-neo/agent-roles'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'
import { routeProof, sameRoute } from './auto-summary-plan.mjs'

const invalid = () => localFailure('INVALID_ROLE_SETTING', '請核對角色名稱與模型選擇。')
const stale = () => localFailure('ROLE_DEFAULTS_CHANGED', '角色的模型設定已變更，請重新讀取。')
const validKey = (key) =>
  key === null ||
  (typeof key === 'string' &&
    key.trim() === key &&
    key.length > 0 &&
    key.length <= 128 &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(key) &&
    key !== '__proto__')
export const unverified = () =>
  localFailure('ROLE_ROUTE_CHANGED', '這個角色的連線無法核對。請重新確認模型和提供商。')

export async function checkedRoleModel(value, choices, resolveModel, signal) {
  const { member: resolved } = resolveTeamRoles({
    roles: { member: { description: 'Validate the selected role model.' } },
    overrides: { member: value },
    choices,
    signal,
  })
  const selection = { ...resolved.selection, protocol: resolved.protocol }
  const client = await resolveModel(resolved.selection, undefined, signal)
  try {
    const route = routeProof(client)
    if (!route || route.protocol !== resolved.protocol) throw unverified()
    return { selection, route }
  } finally {
    await client.dispose?.()
  }
}

// Preferences are workspace data owned by the operator. Plans and system prompts
// cannot modify them. Keep private route proofs separate from the public menu.
export function teamModelSettings({ storage, root, scope, authorize, teamChoices, resolveModel }) {
  const journal = featureJournal(storage, root, scope, { kind: 'ih-neo/role-models', schema: 1, scope })
  const read = () =>
    journal.read((rows, decode) => {
      const entries = new Map()
      for (const row of rows) {
        const { role, value } = decode(row)
        if (!validKey(role)) throw invalid()
        if (value === null) entries.delete(role)
        else {
          if (typeof value?.route?.fingerprint !== 'string' || !value?.selection?.model) throw invalid()
          entries.set(role, value)
        }
      }
      const shared = entries.get(null)?.selection
      const byRole = Object.fromEntries(
        [...entries].filter(([k]) => k !== null).map(([k, v]) => [k, v.selection]),
      )
      return { revision: rows.length, defaults: { ...(shared && { shared }), byRole }, pins: entries }
    })
  const settings = async () => {
    const { revision, defaults } = await read()
    return { revision, ...defaults }
  }
  async function checkedEdit(requested, current, effortOnly, signal) {
    if (requested === null) return null
    if (
      effortOnly &&
      (!current || requested.profile !== current.selection.profile || requested.model !== current.selection.model)
    )
      throw unverified()
    const choices = await teamChoices()
    const next = await checkedRoleModel(requested, choices, resolveModel, signal)
    if (!effortOnly) return next
    if (next.selection.protocol !== current.selection.protocol)
      throw localFailure('PROTOCOL_CHANGED', '角色模型的協議已變更，請重新選擇模型。')

    // The provider fingerprint can include effort. Compare the pin at its original effort.
    const original =
      next.selection.reasoningEffort === current.selection.reasoningEffort
        ? next
        : await checkedRoleModel(current.selection, choices, resolveModel, signal)
    if (!sameRoute(original.route, current.route)) throw unverified()
    return next
  }
  return {
    pins: read,
    read: settings,
    // A live child has no operator-authored batch definition. Resolve the
    // operator's current role pin, or inherit the lead when neither is set.
    // Compare the actual client, not a separate preflight that could go stale.
    async openMember(role, inherit, open) {
      if (!role || !validKey(role)) throw invalid()
      const { pins } = await read()
      const pin = pins.get(role) ?? pins.get(null)
      if (!pin) return open(inherit)
      const client = await open(pin.selection)
      if (sameRoute(routeProof(client), pin.route)) return client
      await client.dispose?.()
      throw unverified()
    },
    async save(revision, { role, selection, effortOnly = false }, signal = new AbortController().signal) {
      if (
        !Number.isSafeInteger(revision) ||
        revision < 0 ||
        !validKey(role) ||
        selection === undefined ||
        typeof effortOnly !== 'boolean' ||
        (effortOnly && selection === null)
      )
        throw invalid()
      const requested = structuredClone(selection)
      signal.throwIfAborted()
      const before = await read()
      if (before.revision !== revision) throw stale()
      const current = before.pins.get(role) ?? (effortOnly ? before.pins.get(null) : undefined)
      const value = await checkedEdit(requested, current, effortOnly, signal)
      await journal.change(
        (rows) => {
          // A sibling window can edit the defaults while we resolve the model, even for a no-op.
          if (rows.length !== revision) throw stale()
          if (!isDeepStrictEqual(current ?? null, value)) return { role, value }
        },
        async () => {
          await authorize()
          signal.throwIfAborted()
        },
      )
      return settings()
    },
  }
}
