# @ih-neo/extension-catalog

Workspace operator selections for trusted, locally installed Neo bundles. Pass plain bundle metadata from the host and get an immutable snapshot of selected bundle IDs. The host supplies metadata, establishes trust and operator authority, persists preferences, and uses `@ih-neo/package-host` for mounting and disposal.

## Public API

| API | Behavior |
| --- | --- |
| `createExtensionCatalog(metadata)` | Validates the installed catalog and returns `inspect` and `change`. |
| `createExtensionPreferences(workspaceId)` | Creates empty, version-1 JSON preferences for a workspace. The initial revision is 0. |
| `catalog.inspect(preferences)` | Validates the workspace selection and returns `{ entries, snapshot }`. Every entry represents an available bundle. It includes `enabled`, `reason`, `requires`, `conflictsWith`, `disabledDependencies`, and `enabledConflicts`. |
| `catalog.change(preferences, operation)` | Evaluates an explicit `enable` or `disable`. Returns `applied` with proposed preferences and snapshot, `duplicate` with the originally accepted revision, or `rejected` with a structured reason. |
| `ExtensionCatalogError` | Thrown for invalid metadata or stored preferences. Inspect its `code`, `bundleId`, and `relatedBundleIds`. |

The host assigns stable, case-sensitive bundle IDs and marks every bundle as `core`, `required`, or `optional`. Core and required bundles are always enabled. Optional bundles default off. A protected bundle may depend only on other protected bundles. Unknown dependency and conflict references, dependency cycles, and conflicts among protected bundles fail catalog creation. A conflict declared by either bundle applies in both directions. IDs and lists use code-unit order, and the snapshot list expresses membership. Package-host controls mount order.

## Explicit dependencies and retries

```js
import { createExtensionCatalog, createExtensionPreferences } from '@ih-neo/extension-catalog'

const workspaceId = 'workspace-a'
const catalog = createExtensionCatalog([
  { id: 'neo-core', kind: 'core' },
  { id: 'format', kind: 'optional', requires: ['neo-core'] },
  { id: 'reports', kind: 'optional', requires: ['format'] },
])

const initial = createExtensionPreferences(workspaceId)
const reports = {
  workspaceId, operationId: 'reports-on', expectedRevision: 0,
  action: 'enable', bundleId: 'reports',
}
const blocked = catalog.change(initial, reports)
// blocked.reason.code === 'dependency-disabled'; relatedBundleIds contains 'format'.

// After the operator explicitly chooses to enable format:
const format = catalog.change(initial, {
  workspaceId, operationId: 'format-on', expectedRevision: 0,
  action: 'enable', bundleId: 'format',
})
if (format.kind !== 'applied') throw new Error(format.kind)
// The host commits format.preferences before retrying reports.
const retried = catalog.change(format.preferences, {
  ...reports, expectedRevision: format.snapshot.revision,
})
if (retried.kind !== 'applied') throw new Error(retried.kind)
console.log(retried.snapshot.bundleIds) // ['format', 'neo-core', 'reports']
```

Enable dependencies from the bottom of the chain up. When disabling, turn off enabled dependants first. For a conflict, the operator can explicitly disable the conflicting bundle if it is optional and has no enabled dependants, then retry. Rejections leave preferences untouched. Each applied operation advances the revision, including an explicit repeat of the current choice.

## Workspace and session lifecycle

Persist the full version-1 `ExtensionPreferences` object, which contains the ordered accepted operations. One history belongs to one workspace. Treat `applied` as a proposal and commit it only if the stored revision still equals `expectedRevision`. After a lost acknowledgement, reload and send the exact original operation, including its original revision. The same accepted operation ID and payload return `duplicate` even after later changes. Reusing an accepted ID with different content returns `operation-id-conflict`. A rejected ID is available for a revised retry after re-reading the workspace. Use a new ID for each new operator choice. The catalog evaluates metadata and preferences in memory. Storage, transport, and atomic commits belong to the host.

At session admission, retain the inspected or committed `ExtensionSnapshot` and use its `bundleIds` to select the host's registered bundle definitions. A running session keeps that snapshot for its lifetime. If the host can update installed definitions during a session, retain the selected definitions with the snapshot as well. Evaluate current workspace preferences when admitting the next session.

Restore preferences from host-owned JSON. The package checks the version, workspace IDs, unique operation IDs, contiguous revisions, and final selection against the supplied inventory. It does not replay historical dependency or conflict checks against today's metadata. An absent, previously disabled bundle is harmless. An absent enabled bundle or newly invalid selection fails inspection until the host reconciles the inventory and preferences. A change in host classification to core or required takes precedence over earlier operator selections. Use stable IDs across metadata changes. Only the host can reconcile changes that invalidate an existing selection.

## Pinned references

- **ZCode** records installed plugins separately from enablement settings and documents distinct listing, install, and enable commands with project scope. Neo takes installed inventory from trusted host metadata and records workspace choices by ID. [Plugin usage at a4b4445141eb7d3b3e99eada9292775383bfc44e](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/docs/usage/10-plugins.md)
- **OpenCode** combines project declarations with local plugin discovery, supports enable/disable directives, and protects policy-related built-ins. Neo uses explicit IDs and host-assigned protection for core and required bundles. [Plugin configuration at 3fed2773f14e5985c36dbfaacff08177ecf29a69](https://github.com/anomalyco/opencode/blob/3fed2773f14e5985c36dbfaacff08177ecf29a69/services/site/src/docs/content/plugins.mdx)
- **DSH** exposes registered settings on Plugins page bundle rows or bundle details. Neo supplies bundle-level entries and dependency diagnostics for a host-owned operator surface. [Plugin settings at 841f76d3c51966375ebed9b25512ebce4ac02079](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/upgrade-guide/v0.2.2-rc.3/settings-section-plugins-page/guide.md)

## Build and package

Run `npm run build`, `npm test`, and `npm pack` from the package directory with its development tools available. The archive exposes the Node 24 ESM entry and TypeScript declarations and has zero runtime dependencies.

An optional built-in may specify `defaultEnabled: true`. This is an installation default, not an operator action. An explicit workspace disable overrides it. Omitted defaults stay off.
