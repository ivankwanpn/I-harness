import { INPUT_CONTRACT_FORMAT_VERSION } from './types.ts'

/** An immutable bootstrap may retain the header from before the input-format
 * upgrade. This only admits the exact new format plus its migration fact;
 * all other immutable header fields and original birth frames still match. */
export function hasInputFormatMigration(original: number, live: { formatVersion?: unknown; formatMigration?: unknown }): boolean {
  if (live.formatVersion !== INPUT_CONTRACT_FORMAT_VERSION || !Number.isSafeInteger(original) || original < 1 || original >= INPUT_CONTRACT_FORMAT_VERSION) return false
  const fact = live.formatMigration as { from?: unknown; to?: unknown } | undefined
  return !!fact && typeof fact === 'object' && Object.keys(fact).length === 2
    && fact.to === INPUT_CONTRACT_FORMAT_VERSION
    && (fact.from === original || (fact.from === 14 && [11, 12, 13].includes(original)))
}
