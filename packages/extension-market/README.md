# @ih-neo/extension-market

An installable ESM package for displaying pinned plugin metadata and reviewing versioned skill text imports. It uses native TypeScript and has zero runtime dependencies. The host supplies the original bytes and owns UI, fetching, authorization, and persistence.

## Supported documents

| Format | Catalog path relative to the snapshot root | Manifest path relative to the plugin directory |
| --- | --- | --- |
| Claude Code | .claude-plugin/marketplace.json | .claude-plugin/plugin.json |
| Codex | .agents/plugins/marketplace.json, .agents/plugins/api_marketplace.json, or .claude-plugin/marketplace.json with the Codex catalog dialect | .codex-plugin/plugin.json, the legacy .claude-plugin/plugin.json, or the Agent Plugins 1.0.0 root plugin.json |
| DSH v1 | A custom .json index with format 1 | Discovery uses the index alone |

The official OpenAI curated catalog and OpenAI's separate community catalog both use the Codex catalog format. Their location, publisher, and availability policy carry no Neo runtime authority. The parser preserves supplied Codex policy data, including INSTALLED_BY_DEFAULT, and applies no default policies. [Codex package and marketplace docs](https://developers.openai.com/plugins/build/plugins#marketplace-metadata) · [Codex catalog reader](https://github.com/openai/codex/blob/main/codex-rs/core-plugins/src/marketplace.rs) · [Codex manifest reader](https://github.com/openai/codex/blob/main/codex-rs/core-plugins/src/manifest.rs) · [Agent Plugins 1.0.0 schema](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json)

Claude Code sources include marketplace-relative paths, bare names under metadata.pluginRoot, GitHub, Git URL/subdirectory, npm, archive, and a kind-only marker for command sources. Codex sources include its local object, legacy relative path string, Git URL/subdirectory, and npm. Source descriptors are display data. Git refs, package versions, and archive digests are publisher claims. An unpinned remote descriptor stays unpinned until the host acquires a pinned snapshot for an independent manifest parse. [Claude Code marketplace reference](https://code.claude.com/docs/en/plugins/marketplace-reference) · [Claude Code manifest reference](https://code.claude.com/docs/en/plugins/manifest-reference)

## Host API

```ts
import {
  parseLocalPluginManifest,
  parseMarketplace,
  parsePluginManifest,
  type PinnedDocument,
} from "@ih-neo/extension-market";

export function browse(catalogFile: PinnedDocument, localManifestFile: PinnedDocument) {
  const catalog = parseMarketplace("codex", catalogFile);
  // Example entry's source points to ./plugins/style-check.
  const manifest = parseLocalPluginManifest(catalog, "style-check", localManifestFile);
  return { catalog, manifest };
}

// For a manifest from a separate pinned snapshot, call parsePluginManifest(input).
```

- A PinnedDocument contains original UTF-8 bytes as a Uint8Array, a canonical snapshot-relative path, a stable sourceId, and revision in git:<full commit> or sha256:<snapshot digest> form. Git commits can use 40 or 64 hex digits. Use the same sourceId and revision for documents from one snapshot. The package returns a separate SHA-256 for each exact byte input. The host verifies source authenticity and snapshot membership. Snapshot pins are host attestations.
- parseMarketplace returns ordered display metadata and source descriptors. Claude and Codex retain valid siblings and report malformed rows in rejectedEntries with array indexes and field paths. The first valid entry with a given name wins. Invalid document roots and projected DSH field errors throw MarketParseError. Its path and detail are suitable for host diagnostics and omit offending values.
- parsePluginManifest returns metadata for the single supplied manifest. parseLocalPluginManifest additionally checks source ID, revision, and package directory against a local catalog entry. Codex binding also checks the manifest name. Claude permits the catalog and manifest names to differ. Both catalog and manifest expose their own declarations so the host can display their origins.
- Capability values describe explicit declarations. skill-review-required marks a skills declaration for independent review. unsupported marks known foreign behavior. unknown marks unknown extension namespaces and publisher capability labels. Whole Claude and Codex plugins have neoRuntime of unsupported. DSH entries have neoRuntime of incompatible-dsh-bundle.
- DSH v1 preserves publisher order and version order, uses English for localized display fields, and exposes each listed npm version or Git commit. The index title and host source ID supply catalog display and identity. The user-guide example permits omitted engines.dsh. Present values are carried as display text. [Pinned DSH user guide](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/user/guide/plugin-market.md) · [Pinned DSH format note](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/.agents/notes/implemented/feature/2026-10-02-plugin-market-index-format.md)

### Locating a plugin skill script

`pluginScriptLocation(entry: string, files: ReadonlySet<string>)` takes the exact snapshot-relative entry and the complete, immutable set of regular file names from the same Git tree. Use forward slashes. A match requires `[root/]skills/<skill>/scripts/<name>.mjs`, the same skill's `SKILL.md`, and exactly one of `.claude-plugin/plugin.json` or `.codex-plugin/plugin.json` directly under that root.

The result contains `packageRoot` (`.` at the snapshot root), `manifestPath`, `skillPath` and the original `entry`. All file paths remain relative to the snapshot. An existing ordinary script or a skill script without a matching manifest returns `null`. In the absence of a manifest, a regular file named `.codex-plugin` or `.claude-plugin` is harmless. Aliases of the full manifest path still trigger a conflict. The helper never searches parent directories.

The helper throws `MarketParseError` for an unsafe or missing entry, two matching manifests, or a matching manifest without the required skill document. It also rejects conflicting spellings or files occupying directories along the candidate paths. Case folding and Unicode normalization serve only to detect conflicts. The returned names preserve the exact Git spelling.

The helper checks names only. It reads no files, loads no scripts and grants no permissions. The host verifies the tree, checks the manifest bytes with `parsePluginManifest` and pins the complete plugin contents with `@ih-neo/plugin-registry`.

### Reviewed local skills

materializeReviewedLocalSkill takes a parsed manifest, original SKILL.md bytes and provenance, and a host review containing the name, description, and SHA-256 of those bytes. It checks the exact digest and requires skills/<name>/SKILL.md directly beneath the pinned plugin directory. It returns the reviewed display text and path with neo set to metadata-only. The host performs the review, verifies the bytes came from a contained regular file without symlink escapes, and controls any downstream use. The helper supports the standard directory shape and carries no skill body, frontmatter, or runtime binding.

### Pinning, reviewing updates and revoking imports

`prepareMarketSkillPin({ catalog, plugin, manifest, skill, review })` prepares a single `skill-text` candidate for the host's existing skill library. Pass the parsed catalog, the catalog entry name, two original `PinnedDocument` inputs and a `ReviewedSkill`. The function reuses `parseLocalPluginManifest` and `materializeReviewedLocalSkill`. It rejects DSH bundles, remote entries and Codex entries marked `NOT_AVAILABLE`. A standard local skill can be reviewed even when the manifest omits a skills declaration.

| Field on `MarketSkillPin` | Meaning |
| --- | --- |
| `id` | Existing library key, SHA-256 of the source ID, catalog entry name and skill name joined by NUL. It stays stable across updates. |
| `revision`, `pluginVersion`, `manifest.version` | Host snapshot pin and separate publisher claims for the entry and manifest. Absent version claims are `null`. |
| `catalog`, `manifest` | Format, name, version, relative path and exact document SHA-256. A Claude manifest can have a different name from the catalog entry. |
| `capabilities`, `neoRuntime` | Declarations retain their origin and review status. The whole plugin is unsupported. Hooks, MCP servers, commands and unknown labels receive no authority. |
| `path`, `sha256` | Snapshot-relative path and SHA-256 of the original SKILL.md bytes. Keep the reviewed body in host storage. |
| `pinSha256` | Digest of the versioned review record, binding the source, revision, plugin, documents, declarations, skill, file hash, description and scope. Even metadata-only changes require a fresh confirmation. |

`diffMarketSkillPins(currentOrNull, next)` reports `install`, `unchanged` or `update` for one library key. It reports revision, catalog, manifest, publisher version, path, file content and description changes separately, plus added and removed declarations. The host can show the two texts alongside this summary. A catalog refresh alone leaves the current pin intact.

```ts
import {
  diffMarketSkillPins, prepareMarketSkillPin, replayMarketSkillEvents,
  type MarketSkillEvent,
} from '@ih-neo/extension-market'

export function preview(events: readonly MarketSkillEvent[], input: Parameters<typeof prepareMarketSkillPin>[0]) {
  const pin = prepareMarketSkillPin(input)
  const current = replayMarketSkillEvents(events).get(pin.id) ?? null
  return { pin, diff: diffMarketSkillPins(current, pin) }
}

// Run inside the host's authorized journal change after explicit confirmation.
export function checkImport(
  events: readonly MarketSkillEvent[],
  fresh: Parameters<typeof prepareMarketSkillPin>[0],
  confirmed: { reviewedPinSha256: string, expectedPinSha256: string | null },
): MarketSkillEvent {
  const { reviewedPinSha256, expectedPinSha256 } = confirmed
  const event = { type: 'install', pin: prepareMarketSkillPin(fresh), reviewedPinSha256, expectedPinSha256 } as const
  replayMarketSkillEvents([...events, event])
  return event
}
```

1. In `market/preview`, show the exact skill text, pin and diff. Retain the displayed `pin.pinSha256` as `reviewedPinSha256` and `diff.expectedPinSha256` as the prior pin, initially `null`.
2. In `market/install`, recheck the pinned inputs against the preview. Carry both confirmed digests through the existing workspace authorization and journal change. Check the proposed event against the latest ordered rows before appending it alongside the host's text record. Skip unchanged imports.
3. For `market/installed` and `market/read-skill`, match the active pin by ID and pin digest before using the stored text. For `market/remove`, validate and append `{ type: 'remove', id, expectedPinSha256 }` with the pin digest shown at confirmation. Removal revokes the active import without deleting files.

Pass only trusted host events for one workspace to `replayMarketSkillEvents`. It returns a fresh map of active pins and throws `MarketParseError` for inconsistent pins, stale confirmations and unknown operations. Keep workspace identity, atomic writes, history and operator checks in the existing host journal. A digest identifies content and cannot authenticate an operator. Legacy rows with only a file digest lack the original review context. Preserve them in the host and require fresh review before granting a pin.

The design follows [DSH version and source selection](https://github.com/deepseek-ai/deepseek-harness/blob/741a7ae1a55f760398cf93ae3fd9dbd97cb07e90/docs/user/guide/plugin-market.md), [Codex marketplace policy and sources](https://github.com/openai/codex/blob/1df7f6d42bbd503a21da85e3af91d60e497921d3/codex-rs/core-plugins/src/marketplace.rs) and [ZCode component inspection](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/adapters/src/plugins/plugin-components.ts). Neo limits a market grant to the reviewed text.

## Scope limits

- The library performs UTF-8 decoding, JSON validation for the displayed projection, lexical path checks, and hashing. Input documents are limited to 16 MiB. Source URLs use credential-free web or supported Git forms. Local Git URLs, signed/query URLs, credentials, executable command strings, inline config payloads, and unknown top-level metadata are outside the display projection.
- Network access, file access, persistence, shell commands, eval, dynamic imports, plugin installation, activation, and any execution of hooks, agents, workflows, commands, skills, MCP/LSP servers, or extensions belong outside this library. Catalog names and declared policies grant no runtime permissions.
- There is no runtime emulation or exhaustive upstream schema validation. The package skips implicit/default disk discovery, overlay merging, dependency resolution, settings/TOML and hosted directory APIs, ZCode and Cursor dialects, and DSH icons, metrics, tags, bundle manifests, and engine-range evaluation.
- The pinned ZCode files were reviewed for the distinction between marketplace defaults, catalog display, and acquisition. ZCode's default registration, CDN merging, source acquisition, and install state are outside the package. [ZCode defaults](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/packages/shared/src/plugin-marketplaces.ts) · [ZCode marketplace adapter](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/adapters/src/plugins/marketplace.ts)

## Build, test, and install

Use Node 24 or later. With development dependencies available, run npm run build followed by npm test. npm pack builds and packages the ESM and declaration files in dist. Install the resulting tarball with npm install /path/to/ih-neo-extension-market-0.1.0-dev.0.tgz and import @ih-neo/extension-market from ESM.

Run `pnpm test --maxWorkers=1 --no-cache` for the package-only suite. The tests use in-memory synthetic documents and cover browsing, manifest association, malformed entries, inert declarations, exact byte identity, update diffs and journal replay through revocation.
