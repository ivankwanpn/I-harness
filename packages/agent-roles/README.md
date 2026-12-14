# @ih-neo/agent-roles

Resolve a host-selected set of roles against a current model directory. This synchronous Node 24 ESM package has no runtime dependencies. It starts no agents and does no I/O. The workspace entry is `src/index.ts`. The packed entry is `dist/index.js` with `dist/index.d.ts`.

```ts
import { resolveTeamRoles } from '@ih-neo/agent-roles'

const roles = {
  author: {
    name: 'Guide author',
    description: 'Fix the example in the selected guide.',
    handoff: 'Return the result in the format requested by the parent.',
  },
  peer: { name: 'Peer reviewer', description: 'Check the updated example.' },
}
// The host supplies the approved plan's role permissions separately from user text.
const accessByRole = { author: 'propose', peer: 'review' } as const
const leader = { profile: null, model: 'text', reasoningEffort: 'low' }
const choices = [
  { profile: null, model: 'text', protocol: 'openai-compatible', reasoningEfforts: ['low'] },
  { profile: 'second', model: 'text', protocol: 'anthropic-messages', reasoningEfforts: ['high'] },
]
const defaults = {
  shared: { profile: null, model: 'text' },
  byRole: { peer: { profile: 'second', model: 'text', reasoningEffort: 'high' } },
}
const team = resolveTeamRoles({ roles, accessByRole, leader, choices, defaults })

// author uses the shared model without the leader's effort. peer uses its role default.
const { author, peer } = team
if (author?.access !== 'proposal-only' || peer?.access !== 'read-only') throw new Error('Unexpected access')
const { selection, protocol } = author
const instructions = [author.promptPrefix, 'Use the supplied edit format.'].join('\n\n')
```

## Contract

- `resolveTeamRoles({ roles?, accessByRole?, leader?, defaults?, overrides?, choices?, signal? })` returns a frozen, null-prototype record keyed by the configured role IDs. Omit `roles` or pass `{}` to select nothing, even with model defaults.
- Each `roles[id]` is `{ name?, description, handoff? }`. The display name defaults to the ID. The default handoff asks for the result in the format requested by the parent. Users can customize this nonblank text. It is used literally, with no template expansion. IDs are case-sensitive and exclude `__proto__`.
- `exampleTeamRoles` provides optional definitions for `coordinator`, `architect`, `implementer`, `test_engineer`, `reviewer` and `diagnostician`. Use any subset, replace their text, or supply entirely different roles. No role, model, provider or workflow is selected by default.
- Each resolved entry contains `role` (ID), `name`, `description`, `handoff`, `access`, `promptPrefix`, `selection`, `protocol`, `selectionSource` and `inherited`. The prefix combines the role text and limits. Add it only to that role's instructions. It contains no directory fields.
- Pass plain records and dense arrays. Omit unset fields. Only directory rows may include extra fields. Accessors for input fields, proxies and fields that try to grant capabilities are rejected. A failure returns no partial team.

## Model selection

The optional `defaults` accepts `{ shared?: RoleModel, byRole?: Record<string, RoleModel> }`. For each configured ID, the first supplied entry wins. The readonly `selectionSource` records which entry won, even if several specify the same model.

| Priority | Entry | `selectionSource` | `inherited` |
| --- | --- | --- | --- |
| 1 | `overrides[id]` | `'override'` | `false` |
| 2 | `defaults.byRole[id]` | `'role'` | `false` |
| 3 | `defaults.shared` | `'shared'` | `false` |
| 4 | `leader` (foreground) | `'leader'` | `true` |

`defaults.byRole` can retain custom roles outside the current team. Only selected entries are checked against the directory. Keys in `overrides` and `accessByRole` must match configured role IDs. A coordinator override affects only that role.

Each `RoleModel` supplies a complete `{ profile: string | null, model: string, protocol?: string, reasoningEffort?: string }`. An omitted effort stays unset, even on the same model. No protocol or effort is copied from a lower priority entry. Supply `leader` if any role needs it. A missing, invalid or incompatible selection fails the whole request without trying another entry.

Supply current authorized `choices` with `profile`, `model`, `protocol`, optional `reasoningEfforts` and optional `available`. Exactly one row must match the profile and model, case-sensitively. `null` as the profile selects a direct connection. A null protocol or `available: false` makes the row unusable. A recorded protocol must match. An explicit effort must appear on that exact row. Role text, model names and pricing never establish support.

## Host permissions

The host supplies `accessByRole?: Readonly<Record<string, RolePermission>>` independently of user-defined instructions. Match each key to the role ID. **Every omitted entry defaults to read-only**, including `implementer`. Names, descriptions, handoffs and model overrides confer no permissions. Keep the host in control of the top-level options when loading user settings.

| `RolePermission` | Resolved `access` | Scope in `promptPrefix` |
| --- | --- | --- |
| `read` or omitted | `read-only` | Use only parent-approved evidence. |
| `propose` | `proposal-only` | Suggest edits only within the parent-approved scope. Never apply changes. |
| `review` | `read-only` | Report a verdict on the supplied work. |
| `diagnose` | `read-only` | Explain the failure using the supplied evidence. |

With `@ih-neo/agent-team`, pass the approved plan's `roles` map as `accessByRole` for the corresponding IDs. This resolver's `roles` map holds the user-facing definitions. The example above uses the same `author` and `peer` as the team plan. For a scheduler supporting only `read`, `propose` and `review`, keep diagnostic tasks under `read` and use `diagnose` here for read-only guidance.

## Reopen and cancel

To keep a prior route across a foreground change, save the resolved selection with its protocol. Supply them together as an override against a fresh directory. The optional `protocol` check cannot disambiguate duplicates. The returned `selection` keeps the host's three-field shape.

```ts
const saved = JSON.stringify({ ...selection, protocol })
const reopened = resolveTeamRoles({
  roles: { author: roles.author },
  overrides: { author: JSON.parse(saved) },
  choices, // Refresh from the host on reopen.
})
// No current grant was supplied. reopened.author is read-only.
```

Pass an `AbortSignal` to refuse an already cancelled request. The resolver holds no state or listeners. The host owns cancellation after resolution, persistence, scope checks and the final check of the bound connection and protocol before dispatch. A profile ID alone cannot detect a changed endpoint.

## Authority and failures

Resolve each dispatch with current host permissions. A saved route carries no grant. The host must restrict the supplied evidence, enforce access on every operation, validate proposals against approved files and versions, and decide whether to apply them. The package grants no tools, writes, command execution, approvals or delegation. Keep credentials and private data out of role text and identifiers.

Handle `AgentRoleError.code` synchronously. The message is the code alone. `role` identifies the affected configured ID when known.

| Code | Cause |
| --- | --- |
| `INVALID_REQUEST`, `INVALID_ROLE`, `UNKNOWN_ROLE` | Bad options, malformed role definition or an unknown ID in `accessByRole` or `overrides`. |
| `INVALID_ACCESS` | Malformed permission map or unsupported permission value. |
| `INVALID_MODEL`, `INVALID_CATALOG` | Malformed model maps, missing or malformed selection, or invalid directory data. |
| `MODEL_UNAVAILABLE`, `AMBIGUOUS_MODEL`, `PROTOCOL_CHANGED` | Missing or unavailable route, duplicate pair, or recorded protocol mismatch. |
| `REASONING_EFFORT_UNAVAILABLE` | The matched route does not advertise this effort. |
| `INVALID_SIGNAL`, `CANCELLED` | Invalid signal or cancellation before resolution. |

## Local references

- Codex v0.177.4 `50c90d2e9294930c2a5ee77eb106498f1e2a096e`, `codex-rs/core/src/agent/child_config.rs` lines 254–288 and 350–394. Check spawn defaults and reasoning effort against model capabilities. See also `codex-rs/core/src/agent/role.rs` lines 77–123 for bounded role overrides.
- OpenCode `7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385`, `packages/core/src/tool/plugin/subagent.ts` lines 133–149 and `packages/core/src/model.ts` lines 103–129. Prefer an explicit model over the agent model and then the parent. Validate the requested variant on the selected provider and model.
- DSH `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90`, `packages/subagent/tool-subagent/src/model-selection.ts` lines 46–65 and 126–150, and `packages/subagent/subagent/src/model-selection.ts` lines 13–51. Reject ambiguous pairs, replace explicit selections as a unit and keep the recorded route for reopening.
