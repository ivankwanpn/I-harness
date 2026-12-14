export type MarketplaceFormat = 'claude-code' | 'codex' | 'dsh-v1'
export type ManifestFormat = 'claude-code' | 'codex' | 'agent-plugins'

export interface Snapshot {
  /** Host-defined, stable, credential-free source namespace. */
  readonly sourceId: string
  /** Full commit or SHA-256 snapshot digest, prefixed with git: or sha256:. */
  readonly revision: string
}

export interface PinnedDocument extends Snapshot {
  /** Canonical relative path within the host's pinned snapshot. */
  readonly path: string
  readonly bytes: Uint8Array
}

export interface DocumentProvenance extends Snapshot {
  readonly path: string
  readonly sha256: string
}

export type PluginSource =
  | { readonly kind: 'local'; readonly path: string; readonly revision: string }
  | {
      readonly kind: 'git'
      readonly locator: string
      readonly path?: string
      readonly ref?: string
      readonly revision?: string
    }
  | { readonly kind: 'npm'; readonly package: string; readonly version?: string; readonly registry?: string }
  | { readonly kind: 'archive'; readonly url: string; readonly sha256?: string }
  | { readonly kind: 'command' }

export interface Capability {
  readonly field: string
  readonly label?: string
  readonly declaredIn: 'catalog' | 'manifest'
  readonly neo: 'skill-review-required' | 'unsupported' | 'unknown'
}

export interface DisplayMetadata {
  readonly title: string
  readonly description?: string
  readonly version?: string
}

export interface CodexPolicy {
  readonly installation?: 'AVAILABLE' | 'INSTALLED_BY_DEFAULT' | 'NOT_AVAILABLE'
  readonly authentication?: 'ON_INSTALL' | 'ON_USE'
  readonly products?: readonly string[]
}

export interface PluginEntry extends DisplayMetadata {
  readonly name: string
  readonly category?: string
  readonly source: PluginSource
  readonly policy?: CodexPolicy
  readonly capabilities: readonly Capability[]
  readonly neoRuntime: 'unsupported'
}

export interface DshVersion {
  readonly version: string
  readonly publishTimestamp: number
  readonly source: Extract<PluginSource, { kind: 'npm' | 'git' }>
  /** Publisher-declared DSH requirement, carried as display text. */
  readonly dshEngine?: string
}

export interface DshEntry extends DisplayMetadata {
  readonly name: string
  readonly versions: readonly DshVersion[]
  readonly capabilities: readonly Capability[]
  readonly neoRuntime: 'incompatible-dsh-bundle'
}

interface CatalogBase extends DisplayMetadata {
  readonly name: string
  readonly provenance: DocumentProvenance
}

export interface PluginCatalog extends CatalogBase {
  readonly format: 'claude-code' | 'codex'
  readonly entries: readonly PluginEntry[]
  readonly rejectedEntries: readonly {
    readonly index: number
    readonly path: string
    readonly message: string
  }[]
}

export interface DshCatalog extends CatalogBase {
  readonly format: 'dsh-v1'
  readonly entries: readonly DshEntry[]
}

export type MarketplaceCatalog = PluginCatalog | DshCatalog

export interface PluginManifest extends DisplayMetadata {
  readonly format: ManifestFormat
  readonly name: string
  /** Snapshot-relative plugin directory, or "." for the snapshot root. */
  readonly packageRoot: string
  readonly provenance: DocumentProvenance
  readonly capabilities: readonly Capability[]
  readonly neoRuntime: 'unsupported'
}

export interface ReviewedSkill {
  readonly name: string
  readonly description: string
  /** SHA-256 of the exact skill bytes the host reviewed. */
  readonly sha256: string
}

export interface LocalSkillMetadata {
  readonly kind: 'reviewed-local-skill'
  readonly name: string
  readonly description: string
  readonly pluginName: string
  readonly packageRoot: string
  readonly relativePath: string
  readonly provenance: DocumentProvenance
  readonly neo: 'metadata-only'
}
