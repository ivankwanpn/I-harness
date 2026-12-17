import { cloneJson, hasOwn, isRecord, setOwn } from "./util.ts"

const COMMENT_LINE = /^\s*(\/\/|#|\/\*|\*|\*\/)/
const BLOCK_START = /^\s*\/\*/
const BLOCK_END = /\*\//

interface AnchoredLine {
  text: string
  /** Index of the next structural line in the stripped document. */
  anchor: number
  /** Stable identity so repeated identical comment lines are all preserved. */
  index: number
}

/**
 * Split raw text into structural JSON lines and full-line comment/blank extras
 * anchored to the next structural line.
 */
function splitRawLines(raw: string): { structural: string[]; extras: AnchoredLine[] } {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n")
  const structural: string[] = []
  const extras: AnchoredLine[] = []
  let inBlock = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (inBlock) {
      extras.push({ text: line, anchor: structural.length, index: extras.length })
      if (BLOCK_END.test(trimmed)) inBlock = false
      continue
    }
    if (BLOCK_START.test(trimmed)) {
      extras.push({ text: line, anchor: structural.length, index: extras.length })
      if (!BLOCK_END.test(trimmed.slice(trimmed.indexOf("/*") + 2))) inBlock = true
      continue
    }
    if (COMMENT_LINE.test(trimmed) || trimmed === "") {
      extras.push({ text: line, anchor: structural.length, index: extras.length })
      continue
    }
    structural.push(line)
  }
  return { structural, extras }
}

/**
 * Comment-tolerant parse for settings documents. Only full-line comments
 * (`//`, `#`, `/* ... *\/`, `*`) and blank lines are stripped; the remaining
 * text must be a JSON object.
 */
export function parseDocumentTolerant(raw: string): Record<string, unknown> {
  const { structural } = splitRawLines(raw)
  const parsed = JSON.parse(structural.join("\n")) as unknown
  if (!isRecord(parsed)) throw new Error("settings document is not an object")
  return parsed
}

/** Deep-merge plain objects (patch wins per key); arrays and scalars are replaced. */
function mergeRawLayers(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(base)) setOwn(out, key, cloneJson(value))
  for (const [key, value] of Object.entries(patch)) {
    const prior = hasOwn(out, key) ? out[key] : undefined
    setOwn(out, key, isRecord(prior) && isRecord(value) ? mergeRawLayers(prior, value) : cloneJson(value))
  }
  return out
}

/**
 * Rewrite a comment-bearing JSON document while keeping full-line comments
 * anchored where the canonical structural layout is unchanged. Documents with
 * a different layout degrade to placing leading/trailing blocks around the
 * canonical serialization and appending interior comments deterministically;
 * every comment line is retained once. Throws before producing text when the
 * comment-stripped document is not a valid JSON object.
 */
export function patchJsonDocumentKeepingComments(
  raw: string,
  patch: Record<string, unknown>,
  replaceKeys: readonly string[] = [],
): string {
  const { structural, extras } = splitRawLines(raw)
  const baseDoc = parseDocumentTolerant(raw)
  const merged = mergeRawLayers(baseDoc, patch)
  for (const key of replaceKeys) {
    if (!hasOwn(patch, key)) continue
    if (patch[key] === undefined) delete merged[key]
    else setOwn(merged, key, cloneJson(patch[key]))
  }
  const oldLines = JSON.stringify(baseDoc, null, 2).split("\n")
  const newLines = JSON.stringify(merged, null, 2).split("\n")

  const canonical =
    structural.length === oldLines.length && structural.every((line, i) => line === oldLines[i])
  if (!canonical) {
    const leading = extras.filter((e) => e.anchor === 0)
    const trailing = extras.filter((e) => e.anchor === structural.length)
    const interior = extras.filter((e) => e.anchor !== 0 && e.anchor !== structural.length)
    return [
      ...leading.map((e) => e.text),
      ...newLines,
      ...interior.map((e) => e.text),
      ...trailing.map((e) => e.text),
    ].join("\n")
  }

  if (newLines.length === oldLines.length) {
    const out: string[] = []
    for (let k = 0; k < newLines.length; k += 1) {
      for (const extra of extras) if (extra.anchor === k) out.push(extra.text)
      out.push(newLines[k] as string)
    }
    for (const extra of extras) if (extra.anchor === structural.length) out.push(extra.text)
    return out.join("\n")
  }

  const out: string[] = []
  const placed = new Set<number>()
  for (const extra of extras) {
    if (extra.anchor === 0) {
      out.push(extra.text)
      placed.add(extra.index)
    }
  }
  for (const line of newLines) {
    const oldIdx = oldLines.indexOf(line)
    if (oldIdx !== -1) {
      for (const extra of extras) {
        if (extra.anchor === oldIdx && !placed.has(extra.index)) {
          out.push(extra.text)
          placed.add(extra.index)
        }
      }
    }
    out.push(line)
  }
  for (const extra of extras) if (!placed.has(extra.index)) out.push(extra.text)
  return out.join("\n")
}

/** Read valid non-negative integer counters from the additive `_revision` key. */
export function loadRevisionMeta(raw: unknown): Record<string, number> {
  if (!isRecord(raw) || !isRecord(raw._revision)) return {}
  const out: Record<string, number> = {}
  for (const [name, value] of Object.entries(raw._revision)) {
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) setOwn(out, name, value)
  }
  return out
}

export function serializeDocument(doc: Record<string, unknown>): string {
  return JSON.stringify(doc, null, 2)
}
