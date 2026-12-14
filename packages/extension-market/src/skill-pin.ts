import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { parseLocalPluginManifest } from './catalog.ts'
import { invalid, isObject } from './input.ts'
import { materializeReviewedLocalSkill } from './manifest.ts'
import type {
  Capability,
  DocumentProvenance,
  MarketplaceCatalog,
  PinnedDocument,
  PluginCatalog,
  PluginManifest,
  ReviewedSkill,
} from './types.ts'

type DocumentPin<T extends PluginCatalog | PluginManifest> = Pick<T, 'format' | 'name'> &
  Pick<DocumentProvenance, 'path' | 'sha256'> & { readonly version: string | null }

export interface MarketSkillPin {
  /** Stable local-session library key, independent of the reviewed version. */
  readonly id: string
  /** Identifies this exact review, including both metadata documents. */
  readonly pinSha256: string
  readonly scope: 'skill-text'
  readonly neoRuntime: 'unsupported'
  readonly source: string
  readonly revision: string
  readonly plugin: string
  readonly pluginVersion: string | null
  readonly catalog: DocumentPin<PluginCatalog>
  readonly manifest: DocumentPin<PluginManifest>
  readonly capabilities: readonly Capability[]
  readonly skill: string
  readonly description: string
  readonly path: string
  /** SHA-256 of the original SKILL.md bytes only. */
  readonly sha256: string
}

export type MarketSkillEvent =
  | {
      readonly type: 'install'
      readonly pin: MarketSkillPin
      readonly reviewedPinSha256: string
      readonly expectedPinSha256: string | null
    }
  | { readonly type: 'remove'; readonly id: string; readonly expectedPinSha256: string }

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

function documentPin<T extends PluginCatalog | PluginManifest>(doc: T | DocumentPin<T>): DocumentPin<T> {
  const { path, sha256 } = 'provenance' in doc ? doc.provenance : doc
  return { format: doc.format, name: doc.name, version: doc.version ?? null, path, sha256 }
}

function declaration({ declaredIn, field, label, neo }: Capability): Capability {
  return { declaredIn, field, ...(label === undefined ? {} : { label }), neo }
}

type PinInput = Omit<MarketSkillPin, 'id' | 'pinSha256' | 'scope' | 'neoRuntime' | 'catalog' | 'manifest'> & {
  readonly catalog: PluginCatalog | MarketSkillPin['catalog']
  readonly manifest: PluginManifest | MarketSkillPin['manifest']
}

// Use a fixed field order even if the journal has reordered JSON object keys.
function seal(input: PinInput): MarketSkillPin {
  const { source, revision, plugin, pluginVersion, skill, description, path, sha256: fileHash } = input
  // These three names exclude NUL in the existing source, plugin and skill parsers.
  const id = sha256([source, plugin, skill].join('\0'))
  const pin = {
    scope: 'skill-text',
    neoRuntime: 'unsupported',
    source,
    revision,
    plugin,
    pluginVersion,
    catalog: documentPin(input.catalog),
    manifest: documentPin(input.manifest),
    capabilities: input.capabilities.map(declaration),
    skill,
    description,
    path,
    sha256: fileHash,
  } as const
  return { id, pinSha256: sha256(JSON.stringify(['ih-neo/market-skill-pin/v1', pin])), ...pin }
}

/** Prepare a candidate for explicit review. No grant is made here. */
export function prepareMarketSkillPin(input: {
  readonly catalog: MarketplaceCatalog
  readonly plugin: string
  readonly manifest: PinnedDocument
  readonly skill: PinnedDocument
  readonly review: ReviewedSkill
}): MarketSkillPin {
  const { catalog, plugin } = input
  if (catalog.format === 'dsh-v1') invalid('$entry', 'DSH bundles are display only')
  const entry = catalog.entries.find((item) => item.name === plugin)
  if (!entry || entry.policy?.installation === 'NOT_AVAILABLE') {
    invalid('$entry', 'catalog entry is unavailable for skill import')
  }
  const manifest = parseLocalPluginManifest(catalog, plugin, input.manifest)
  const skill = materializeReviewedLocalSkill(manifest, input.skill, input.review)
  const { sourceId, revision, path, sha256 } = skill.provenance
  return seal({
    source: sourceId,
    revision,
    plugin,
    pluginVersion: entry.version ?? null,
    catalog,
    manifest,
    capabilities: [...entry.capabilities, ...manifest.capabilities],
    skill: skill.name,
    description: skill.description,
    path,
    sha256,
  })
}

function checkedPin(input: MarketSkillPin): MarketSkillPin {
  if (
    !input ||
    !isObject(input.catalog) ||
    !isObject(input.manifest) ||
    'provenance' in input.catalog ||
    'provenance' in input.manifest ||
    !Array.isArray(input.capabilities) ||
    !input.capabilities.every(isObject)
  ) {
    invalid('$pin', 'expected a market skill pin')
  }
  const pin = seal(input)
  if (!isDeepStrictEqual(input, pin)) invalid('$pin', 'market skill pin does not match its contents')
  return pin
}

function difference(left: readonly Capability[], right: readonly Capability[]): Capability[] {
  const counts = new Map<string, number>()
  for (const item of right) {
    const key = JSON.stringify(item)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return left.filter((item) => {
    const key = JSON.stringify(item)
    const count = counts.get(key) ?? 0
    if (count === 0) return true
    counts.set(key, count - 1)
    return false
  })
}

/** Compare reviews for the same library item, without changing the current grant. */
export function diffMarketSkillPins(current: MarketSkillPin | null, next: MarketSkillPin) {
  const before = current === null ? null : checkedPin(current)
  const after = checkedPin(next)
  if (before && before.id !== after.id) invalid('$pin.id', 'cannot compare different market skills')
  const kind = !before ? 'install' : before.pinSha256 === after.pinSha256 ? 'unchanged' : 'update'
  return {
    kind,
    expectedPinSha256: before?.pinSha256 ?? null,
    revisionChanged: before?.revision !== after.revision,
    catalogChanged: !isDeepStrictEqual(before?.catalog, after.catalog),
    manifestChanged: !isDeepStrictEqual(before?.manifest, after.manifest),
    versionChanged:
      before?.pluginVersion !== after.pluginVersion || before?.manifest.version !== after.manifest.version,
    pathChanged: before?.path !== after.path,
    contentChanged: before?.sha256 !== after.sha256,
    descriptionChanged: before?.description !== after.description,
    addedCapabilities: difference(after.capabilities, before?.capabilities ?? []),
    removedCapabilities: difference(before?.capabilities ?? [], after.capabilities),
  } as const
}

/** Fold one trusted workspace journal. Only explicitly reviewed text can become active. */
export function replayMarketSkillEvents(
  events: readonly MarketSkillEvent[],
): ReadonlyMap<string, MarketSkillPin> {
  const active = new Map<string, MarketSkillPin>()
  for (const event of events) {
    if (event?.type === 'install') {
      const pin = checkedPin(event.pin)
      if (event.reviewedPinSha256 !== pin.pinSha256) {
        invalid('$event.reviewedPinSha256', 'review does not match the proposed pin')
      }
      if ((active.get(pin.id)?.pinSha256 ?? null) !== event.expectedPinSha256) {
        invalid('$event.expectedPinSha256', 'installed skill changed before import')
      }
      active.set(pin.id, pin)
    } else if (event?.type === 'remove') {
      const old = active.get(event.id)
      if (!old || event.expectedPinSha256 !== old.pinSha256) {
        invalid('$event.expectedPinSha256', 'removal requires the currently installed pin')
      }
      active.delete(event.id)
    } else {
      invalid('$event.type', 'expected an explicit skill install or remove event')
    }
  }
  return active
}
