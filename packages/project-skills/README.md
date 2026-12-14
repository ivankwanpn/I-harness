# @ih-neo/project-skills

Discover project skill metadata from an authorized workspace or pinned Git proposal. Open one selection explicitly to retrieve its Markdown body.

```ts
import { discoverSkills, openSkill, type SkillSource } from '@ih-neo/project-skills'

async function readSelectedSkill(source: SkillSource, signal: AbortSignal) {
  const catalog = await discoverSkills(source, { directory: 'packages/api', signal })
  const selected = catalog.skills.find((skill) => skill.name === 'release')
  if (!selected) return
  return openSkill(catalog, selected.id, { invocation: 'manual', signal })
}
```

## Scope and metadata

- `directory` selects a workspace-relative directory using `/` separators. Its default is `.`. Discovery walks from that directory to the root of the supplied source, checking `.ih-neo/skills/<name>/SKILL.md` and then `.agents/skills/<name>/SKILL.md` at each scope. Each skill is an immediate child directory. Discovery reads only those collections through the injected adapter. Global, remote, flat Markdown, and recursive bundle discovery are outside these conventions.
- Lowercase ASCII names use letters, digits and single separating hyphens, up to 64 characters. YAML `name` must be a string matching the bundle directory. `description` is a required string, compacted to a single line of at most 1,024 characters. Quote values that YAML would otherwise interpret as numbers or booleans.
- UTF-8 files start with `---` YAML frontmatter, with optional BOM and either LF or CRLF. The `yaml@2.9.0` production dependency parses strict YAML 1.2 Core, including quoted scalars and block descriptions. Duplicate keys and parser warnings invalidate metadata. Only `name`, `description`, and boolean `disable-model-invocation` contribute to the catalog. These fields must be scalars. Aliases are never expanded.
- Discovery requests up to 1 KiB per page and stops as soon as it has a complete frontmatter block. A page that contains the closing delimiter may also contain the start of the body. The frontmatter including delimiters must fit in 16 KiB, and the entire file in 256 KiB. The catalog contains metadata and provenance. The nearest valid entry wins per name, with the Neo convention taking precedence within a scope. Winners are sorted by name and duplicate diagnostics point to the winner.

## Source and selection contracts

`SkillSource` combines one `SkillSourceIdentity` with `list(directory, signal)` and `read(path, offset, maxBytes, version, signal)`. A workspace uses `{ kind: 'workspace', root }`. A proposal uses `{ kind: 'proposal', root, revision }` and resolves both operations against its fixed revision. `root` is a stable, host-supplied identifier for the authorized root.

- Both methods receive literal, root-relative paths. For a workspace, the adapter enforces the authorized root and exact names, including case on case-insensitive filesystems, and rejects traversal through symbolic links or junctions. For a proposal, it accepts only the pinned tree's directories and regular blobs. The adapter applies the host's trust decision before exposing files. The package has no ambient filesystem, Git, or runtime access.
- `list` gives immediate `SkillSourceEntry` values of `{ name, kind: 'directory' | 'file' | 'other' }`. A missing collection returns `undefined`. Report links and other non-regular entries as `other` and use an exception for a blocked or failed listing.
- `read` returns a `SkillSourcePage` with exact `path`, starting byte `offset`, `version`, byte `totalBytes`, `content`, and `nextOffset` if more data remains. Each page must be strict UTF-8 at character boundaries, preserve the real bytes when encoded again, and honor `maxBytes`. A page may stop before the requested byte limit at a character boundary. Return `undefined` for a missing path. Use a stable version that changes when the workspace file changes or is replaced, or an immutable blob version for a proposal. Reject a version mismatch with `code: 'FILE_CHANGED'` or return the actual page/version so the package can detect it. The shapes map to Neo's existing paged read surface, while the adapter must also enforce the exact-name and link policy.
- `discoverSkills` returns `SkillCatalog` with `source`, `directory`, `skills`, and `diagnostics`. Each `ProjectSkill` has an opaque `id`, `name`, `description`, `manualOnly`, and `SkillProvenance` with source identity, scope, path, base directory, and file version. Retain the original catalog in the host and pass back the selected ID. IDs are scoped to one catalog and fresh discovery issues new IDs.
- `openSkill` returns `OpenedSkill`, which adds the complete Markdown `body` with its original whitespace and line endings. It uses the catalog's adapter and verifies the source, version, byte count, continuity and original header. The default invocation is `model`. A manual-only selection requires `invocation: 'manual'`, which the host supplies for a user-initiated action. The host should filter `manualOnly` when advertising model choices. This package returns text and provenance. The host handles whether and where to present that text, and authorizes any subsequent resource access independently.

## Diagnostics

| Code | Meaning |
| --- | --- |
| `SKILL_INVALID_METADATA` | Missing, malformed, oversized, or invalid frontmatter |
| `SKILL_INVALID_LIST` | Collection returned a malformed list or entry |
| `SKILL_SOURCE_UNAVAILABLE` | Collection or file access failed |
| `SKILL_INVALID_PAGE` | Page failed exact path, text, offset, or byte-count validation |
| `SKILL_CHANGED` | The selected file disappeared or its version, size, or header changed |
| `SKILL_TOO_LARGE` | File exceeds the complete-open size limit |
| `SKILL_DUPLICATE` | A higher-priority valid skill won; `winnerPath` identifies it |

Discovery collects candidate and collection failures in `diagnostics`. An unreadable higher-priority candidate can leave a readable lower-priority winner. Opening rejects with an error carrying a `SkillErrorCode` from the applicable read codes above or `SKILL_NOT_FOUND`, `SKILL_MANUAL_ONLY`, or `SKILL_SOURCE_CHANGED`. A source root or revision change aborts either operation. Both calls propagate cancellation and never return a partial body.

## Upstream decisions

- Pi provides required descriptions, bounded names and descriptions, metadata advertising, a manual invocation flag, and collision diagnostics. Neo requires the declared name to match the bundle and fetches only the bounded prefix for discovery. [Pi skill discovery and metadata formatting](https://github.com/earendil-works/pi/blob/06a466935536f8c9bcacb2d5efc0fc021be1bdff/packages/coding-agent/src/core/skills.ts)
- OpenCode checks ancestor project roots and opens one named skill on request. Neo stops at the injected root, and binds the selected ID to the catalog's source and file version. [OpenCode discovery](https://github.com/anomalyco/opencode/blob/733b2c627e5aec39cb33cc22373bdce33053ef2c/packages/opencode/src/skill/index.ts) · [OpenCode skill tool](https://github.com/anomalyco/opencode/blob/733b2c627e5aec39cb33cc22373bdce33053ef2c/packages/opencode/src/tool/skill.ts)
- DSH gives its project-native collection priority over `.agents/skills` and separates candidate listing from explicit body loading through a filesystem provider. Neo uses the native-first order per scope and the same adapter interface for workspace files and pinned proposals. [DSH filesystem skill provider](https://github.com/deepseek-ai/deepseek-harness/blob/f3803c96974ad4a94195fb97e5c637e9c2a3afe3/packages/skill/skill-filesystem/src/index.ts)

## Build

The source ESM entry is `src/index.ts`. The standalone build writes `dist/index.js` and declarations, which the packed export uses. Run `pnpm build` and `pnpm test` from this package after dependencies are installed. The only external production dependency is `yaml@2.9.0`, which has no runtime dependencies.
