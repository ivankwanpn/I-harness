# @ih-neo/agent-preset

Prepare a single, explicitly chosen preset for a **new session**. This Node 24 ESM package works synchronously on data in memory. It has no runtime dependencies. The workspace entry is `src/index.ts`. The packed entry is `dist/index.js` with `dist/index.d.ts`.

```ts
import { parseAgentPreset, previewAgentPreset, selectAgentPreset } from '@ih-neo/agent-preset'

const request = parseAgentPreset({
  name: 'Review',
  instructions: 'Read the selected files.\nReport findings with line numbers.\n',
  model: { profile: 'team', model: 'demo', reasoningEffort: 'low' },
  tools: ['search_text', 'read_file', 'edit_file'],
})
const catalog = {
  models: [{ profile: 'team', model: 'demo', reasoningEfforts: ['low', 'medium'] }],
  allowedTools: ['read_file', 'search_text', 'list_directory'],
}
const preview = previewAgentPreset(request, catalog)
// Show preview.preset, preview.rejection, preview.allowedTools and preview.unavailableTools.
// Here edit_file is unavailable. Keep the frozen preview with the host.

// Once the user accepts the preview, pass the current catalog again.
const selected = selectAgentPreset(preview, catalog)
const { instructions, model, tools } = selected
// tools is ['read_file', 'search_text']. Use it to filter existing tools by exact name.
const saved = JSON.stringify(selected)
const reopened = previewAgentPreset(saved, catalog)
```

## Data and selection

- `parseAgentPreset(input)` accepts one JSON document or decoded plain record. The returned `AgentPreset` has a fixed field order and version `1` (also the default on input). `name` and `instructions` are required, nonblank strings. Instructions preserve spaces, tabs, newlines and literal placeholders exactly. No template expansion, timestamp, path, session ID or turn text is added.
- Optional `model` is a single `{ profile, model, reasoningEffort? }` record. Use `profile: null` for an existing direct route. Omitting `model` leaves the host's model choice unchanged. An explicit route must match both fields exactly. An effort must be advertised on that same route. No fallback or inferred effort is applied.
- Optional `tools` is a dense array of exact, case-sensitive names. Omitted and empty lists both select **zero tools**. Names are deduplicated and sorted by UTF-16 code units. Identifiers must be well-formed and have no control characters or surrounding whitespace. Tool names also exclude whitespace, `*` and `?`.
- `previewAgentPreset(input, catalog)` accepts the same input. Pass `{ models: directory.choices, allowedTools }` from the trusted host. Model rows supply `profile`, `model` and optional `reasoningEfforts`. Display metadata is ignored. Supply only tool names already selectable under the current host policy. The preview lists the exact intersection in `allowedTools` and every excluded request in `unavailableTools`. A single allowlist cannot distinguish missing tools from policy exclusions. A model rejection blocks selection even if some tools are available.
- `selectAgentPreset(preview, currentCatalog, signal?)` rechecks the request and both tool lists. It returns one complete, frozen `AgentPreset` or throws before returning any replacement. An unavailable tool is omitted only as shown in the confirmed preview. A change to the intersection in either direction requires another preview. For cancellation, discard the preview or pass an aborted `AbortSignal`.

Export the original normalized request with `JSON.stringify(preview.preset)`. For session replay save **`JSON.stringify(selected)`** so dropped tools stay dropped even if permissions later expand. Reopen it through preview and selection with fresh host data. All returned records and arrays are frozen snapshots. There is no active preset, global default or automatic restore.

## Host boundary

The host owns input provenance, size limits, user confirmation, persistence and atomic session creation. Keep the exact preview shown to the user and supply a fresh trusted catalog at confirmation. Never accept a catalog or confirmation from the preset. Use the selected instructions once as stable user guidance, the optional selected model as the route, and `selected.tools` as an upper bound on both tool exposure and dispatch. Keep all existing approval, sandbox and authorization checks, including after a later revocation. Do not fall back to all tools for an empty intersection.

The package performs no file discovery, I/O, registration, model calls, network access, command execution or policy changes. Extra preset fields, including credentials, endpoints, policy overrides and executors, are rejected at both record levels. Free text is preserved verbatim and may itself be sensitive. The host decides what may be shared or saved.

Handle `AgentPresetError.code` synchronously. Messages contain only the code.

| Code | Meaning |
| --- | --- |
| `INVALID_PRESET`, `DUPLICATE_FIELD`, `UNEXPECTED_FIELD`, `UNSUPPORTED_VERSION` | Bad JSON or record, duplicate JSON key, extra field, or unknown version. |
| `INVALID_NAME`, `INVALID_INSTRUCTIONS`, `INVALID_MODEL`, `INVALID_TOOLS` | Malformed data for the named part. |
| `INVALID_CATALOG`, `INVALID_PREVIEW`, `INVALID_SIGNAL` | Malformed host data, including ambiguous matching routes, a malformed preview or an invalid abort signal. |
| `MODEL_UNAVAILABLE`, `REASONING_EFFORT_UNAVAILABLE` | Returned as `preview.rejection` (otherwise `null`) and thrown on selection if still unavailable. |
| `PREVIEW_CHANGED`, `CANCELLED` | Review the current selection again, or leave the session untouched on cancellation. |

## Local design references

- Pi `8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2`, `packages/coding-agent/examples/extensions/preset.ts` lines 49–61, 122–170 and 388–436. Group literal instructions, model and tools. Prepare them together without per-turn hooks.
- DSH `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90`, `packages/preset/agent-preset-registry/src/index.ts` lines 247–254 and 404–420. Separate inspection from explicit pre-session selection. Keep the session lifecycle in the host.
- Codex `1df7f6d42bbd503a21da85e3af91d60e497921d3`, `codex-rs/core/src/agent/role.rs` lines 34–44 and 79–123. Project a bounded set of fields and only narrow existing capabilities.
