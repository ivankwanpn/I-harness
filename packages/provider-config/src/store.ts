import { createHash } from "node:crypto"
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { writeFileAtomic } from "@ih-neo/private-files"
import {
  loadRevisionMeta,
  parseDocumentTolerant,
  patchJsonDocumentKeepingComments,
  serializeDocument,
} from "./document.ts"
import { ProviderConfigConflictError, ProviderConfigReadError, ProviderConfigValidationError } from "./errors.ts"
import {
  applyLlmOpsInPlace,
  dropLegacyTuiRow,
  hydrateLlm,
  llmChanged,
  mergeLlmForSet,
  reconcileLlmAfterOps,
} from "./mutation.ts"
import {
  emptyLlm,
  legacyTuiPinFromDocument,
  normalizeLlm,
  normalizeLlmWithLegacy,
} from "./normalize.ts"
import type {
  ProviderConfigLlm,
  ProviderConfigLlmInput,
  ProviderConfigMutationOptions,
  ProviderConfigObservation,
  ProviderConfigOp,
  ProviderConfigPathOptions,
  ProviderConfigSetOptions,
  ProviderConfigSnapshot,
  ProviderConfigSourceStamp,
  ProviderConfigStoreOptions,
} from "./types.ts"
import { cloneJson, isRecord, setOwn } from "./util.ts"

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex")
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : undefined
}

function isMissingCode(code: string | undefined): boolean {
  return code === "ENOENT" || code === "ENOTDIR"
}

/**
 * Resolve `settings.json` with legacy precedence: explicit `path` wins, then
 * `configDir`, then `env.IH_CONFIG_DIR` (nullish, so an empty string is kept
 * exactly like the legacy resolver), then `<homeDir>/.i-harness` where
 * `homeDir` defaults to the current OS user's home.
 */
export function resolveSettingsPath(options: ProviderConfigPathOptions = {}): string {
  if (options.path !== undefined) return resolve(options.path)
  const env = options.env ?? process.env
  const configDir =
    options.configDir ?? env.IH_CONFIG_DIR ?? join(options.homeDir ?? homedir(), ".i-harness")
  return resolve(join(configDir, "settings.json"))
}

// ---- per-file in-process transaction queue (shared by all store instances) --

const writeQueues = new Map<string, Promise<void>>()

function queueKey(documentPath: string): string {
  const resolved = resolve(documentPath)
  try {
    const existing = realpathSync.native(resolved)
    return process.platform === "win32" ? existing.toLowerCase() : existing
  } catch {
    // An absent or inaccessible destination falls back to its resolvable parent.
  }
  let parent = dirname(resolved)
  const tail = [basename(resolved)]
  for (;;) {
    try {
      const canonical = join(realpathSync.native(parent), ...tail)
      return process.platform === "win32" ? canonical.toLowerCase() : canonical
    } catch (error) {
      const above = dirname(parent)
      if (!isMissingCode(errnoCode(error)) || parent === above) break
      tail.unshift(basename(parent))
      parent = above
    }
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function serializeWrite<T>(documentPath: string, work: () => Promise<T>): Promise<T> {
  const key = queueKey(documentPath)
  const previous = writeQueues.get(key) ?? Promise.resolve()
  const next = previous.then(work, work)
  const tail = next.then(
    () => undefined,
    () => undefined,
  )
  writeQueues.set(key, tail)
  void tail.then(() => {
    if (writeQueues.get(key) === tail) writeQueues.delete(key)
  })
  return next
}

// ---- document observation --------------------------------------------------

interface StrictPresent {
  kind: "present"
  text: string
  raw: Record<string, unknown>
  sha256: string
  revision: Record<string, number>
}

type StrictObservation = StrictPresent | { kind: "missing" }

function presentSnapshot(raw: Record<string, unknown>, sha256: string): ProviderConfigSnapshot {
  const canonicalLlm = normalizeLlm(raw.llm)
  const llm = normalizeLlmWithLegacy(raw.llm, legacyTuiPinFromDocument(raw))
  const revision = loadRevisionMeta(raw).llm ?? 0
  return {
    llm,
    canonicalLlm,
    revision,
    stamp: { kind: "present", sha256 },
  }
}

function defaultSnapshot(stamp: ProviderConfigSourceStamp): ProviderConfigSnapshot {
  return {
    llm: emptyLlm(),
    canonicalLlm: emptyLlm(),
    revision: 0,
    stamp,
  }
}

function parseStrict(bytes: Buffer): Record<string, unknown> {
  try {
    return parseDocumentTolerant(bytes.toString("utf8"))
  } catch (error) {
    throw new ProviderConfigReadError("invalid settings: expected a valid document object", {
      cause: error,
    })
  }
}

async function readStrict(documentPath: string): Promise<StrictObservation> {
  let bytes: Buffer
  try {
    bytes = await readFile(documentPath)
  } catch (error) {
    if (isMissingCode(errnoCode(error))) return { kind: "missing" }
    throw new ProviderConfigReadError("invalid settings: cannot read document", { cause: error })
  }
  const raw = parseStrict(bytes)
  return {
    kind: "present",
    text: bytes.toString("utf8"),
    raw,
    sha256: sha256Hex(bytes),
    revision: loadRevisionMeta(raw),
  }
}

function captureRevisionOption(options: ProviderConfigMutationOptions | undefined): number | undefined {
  const expected = options?.expectedRevision
  if (expected === undefined) return undefined
  if (typeof expected !== "number" || !Number.isInteger(expected) || expected < 0) {
    throw new ProviderConfigValidationError("expectedRevision: expected a non-negative integer")
  }
  return expected
}

function checkGuard(expected: number | undefined, actual: number): void {
  if (expected !== undefined && expected !== actual) {
    throw new ProviderConfigConflictError(expected, actual)
  }
}

function captureStampOption(
  options: ProviderConfigMutationOptions | undefined,
): ProviderConfigSourceStamp | undefined {
  const stamp = options?.expectedStamp
  if (stamp === undefined) return undefined
  if (
    !isRecord(stamp) ||
    !(
      (stamp.kind === "present" && typeof stamp.sha256 === "string") ||
      stamp.kind === "missing" ||
      (stamp.kind === "unreadable" && typeof stamp.code === "string")
    )
  ) {
    throw new ProviderConfigValidationError("expectedStamp: expected a source stamp object")
  }
  return structuredClone(stamp) as ProviderConfigSourceStamp
}

function sameStamp(left: ProviderConfigSourceStamp, right: ProviderConfigSourceStamp): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === "present" && right.kind === "present") return left.sha256 === right.sha256
  if (left.kind === "unreadable" && right.kind === "unreadable") return left.code === right.code
  return true
}

function checkExpected(
  expected: number | undefined,
  expectedStamp: ProviderConfigSourceStamp | undefined,
  actual: number,
  actualStamp: ProviderConfigSourceStamp,
): void {
  checkGuard(expected, actual)
  if (expectedStamp !== undefined && !sameStamp(expectedStamp, actualStamp)) {
    throw new ProviderConfigConflictError(expected ?? actual, actual)
  }
}

/**
 * Stateless transactional store over the `llm` slice of one settings.json.
 * Every mutation re-reads the file inside a per-file queue shared by all store
 * instances in this process, applies its change, verifies the source bytes did
 * not change during staging, then publishes atomically.
 */
export class ProviderConfigStore {
  readonly path: string
  private readonly write: (destination: string, text: string) => Promise<void>

  constructor(options: ProviderConfigStoreOptions = {}) {
    this.path = resolveSettingsPath(options)
    this.write = options.writeDocument ?? ((destination, text) => writeFileAtomic(destination, text))
  }

  /**
   * Tolerant read matching legacy `SettingsStore.load()`: missing, corrupt or
   * unreadable documents degrade to normalized defaults and never write.
   */
  load(): Promise<ProviderConfigSnapshot> {
    return serializeWrite(this.path, async () => {
      let bytes: Buffer
      try {
        bytes = await readFile(this.path)
      } catch (error) {
        const code = errnoCode(error)
        if (isMissingCode(code)) return defaultSnapshot({ kind: "missing" })
        return defaultSnapshot({ kind: "unreadable", code: code ?? "UNKNOWN" })
      }
      const hash = sha256Hex(bytes)
      let raw: Record<string, unknown> | undefined
      try {
        raw = parseDocumentTolerant(bytes.toString("utf8"))
      } catch {
        raw = undefined
      }
      if (raw === undefined) return defaultSnapshot({ kind: "present", sha256: hash })
      return presentSnapshot(raw, hash)
    })
  }

  /**
   * Strict observed read matching legacy `SettingsStore.loadObserved()`:
   * missing is a typed result; unreadable or corrupt documents reject with
   * `ProviderConfigReadError`. Never writes.
   */
  readObserved(): Promise<ProviderConfigObservation> {
    return serializeWrite(this.path, async () => {
      const observed = await readStrict(this.path)
      if (observed.kind === "missing") {
        return {
          kind: "missing",
          snapshot: defaultSnapshot({ kind: "missing" }),
          stamp: { kind: "missing" },
        }
      }
      return {
        kind: "loaded",
        snapshot: presentSnapshot(observed.raw, observed.sha256),
        stamp: { kind: "present", sha256: observed.sha256 },
      }
    })
  }

  /**
   * Replace the known `llm` section (legacy `store.set({ llm }, guard)`).
   * Unknown fields on disk survive; successful writes always advance
   * `_revision.llm` by one, even when the known content is unchanged.
   */
  async setLlm(input: ProviderConfigLlmInput, options: ProviderConfigSetOptions = {}): Promise<ProviderConfigSnapshot> {
    let captured: Record<string, unknown>
    try {
      const copy: unknown = structuredClone(input)
      if (!isRecord(copy)) throw new Error("not an object")
      captured = copy
    } catch (error) {
      throw new ProviderConfigValidationError(`llm: expected object, got ${input === null ? "null" : typeof input}`)
    }
    const expected = captureRevisionOption(options)
    const expectedStamp = captureStampOption(options)
    return serializeWrite(this.path, async () => {
      const observed = await readStrict(this.path)
      const baseDoc = observed.kind === "present" ? observed.raw : {}
      const baseRevision = observed.kind === "present" ? observed.revision : {}
      const actual = baseRevision.llm ?? 0
      checkExpected(
        expected,
        expectedStamp,
        actual,
        observed.kind === "present" ? { kind: "present", sha256: observed.sha256 } : { kind: "missing" },
      )

      const nextLlm = mergeLlmForSet(baseDoc.llm, captured)
      const nextRevision: Record<string, number> = { ...baseRevision, llm: actual + 1 }
      const nextDoc: Record<string, unknown> = cloneJson(baseDoc)
      setOwn(nextDoc, "llm", nextLlm)
      setOwn(nextDoc, "_revision", nextRevision)
      const text =
        observed.kind === "present"
          ? patchJsonDocumentKeepingComments(
              observed.text,
              { llm: nextLlm, _revision: nextRevision },
              ["llm", "_revision"],
            )
          : serializeDocument(nextDoc)

      await this.commit(observed, actual, text)
      return presentSnapshot(nextDoc, sha256Hex(Buffer.from(text, "utf8")))
    })
  }

  /**
   * Apply schema-validated path ops to the `llm` slice under a revision guard
   * (legacy `mutateSection("llm", ops, store, expectedRevision)`). No-op ops
   * neither write nor advance the revision.
   */
  async mutateLlm(
    ops: ProviderConfigOp[],
    options: ProviderConfigMutationOptions = {},
  ): Promise<ProviderConfigSnapshot> {
    let captured: unknown
    try {
      captured = structuredClone(ops)
    } catch {
      throw new ProviderConfigValidationError("ops: expected cloneable array")
    }
    const expected = captureRevisionOption(options)
    const expectedStamp = captureStampOption(options)
    return serializeWrite(this.path, async () => {
      const observed = await readStrict(this.path)
      const baseDoc = observed.kind === "present" ? observed.raw : {}
      const baseRevision = observed.kind === "present" ? observed.revision : {}
      const actual = baseRevision.llm ?? 0
      checkExpected(
        expected,
        expectedStamp,
        actual,
        observed.kind === "present" ? { kind: "present", sha256: observed.sha256 } : { kind: "missing" },
      )

      const canonicalBefore = normalizeLlm(baseDoc.llm)
      const hydrated = hydrateLlm(baseDoc.llm)
      const nextLlm = cloneJson(hydrated)
      applyLlmOpsInPlace(nextLlm, captured, canonicalBefore)
      reconcileLlmAfterOps(nextLlm)
      if (!llmChanged(hydrated, nextLlm)) {
        if (observed.kind === "present") return presentSnapshot(observed.raw, observed.sha256)
        return defaultSnapshot({ kind: "missing" })
      }

      const nextRevision: Record<string, number> = { ...baseRevision, llm: actual + 1 }
      const nextDoc: Record<string, unknown> = cloneJson(baseDoc)
      setOwn(nextDoc, "llm", nextLlm)
      setOwn(nextDoc, "_revision", nextRevision)
      const text =
        observed.kind === "present"
          ? patchJsonDocumentKeepingComments(
              observed.text,
              { llm: nextLlm, _revision: nextRevision },
              ["llm", "_revision"],
            )
          : serializeDocument(nextDoc)

      await this.commit(observed, actual, text)
      return presentSnapshot(nextDoc, sha256Hex(Buffer.from(text, "utf8")))
    })
  }

  /**
   * Remove one legacy `tui.providers` row (the nested pin at
   * `tui.providers.providers[id]`). Other rows, unknown row fields, other tui
   * branches and unknown pin fields are retained. A removed row is a
   * revision-visible llm change in Neo (advances `_revision.llm`), and an
   * optional revision guard gives the removal CAS semantics. Missing rows are
   * a no-op after the guard check.
   */
  async dropLegacyTuiProvider(
    id: string,
    options: ProviderConfigMutationOptions = {},
  ): Promise<ProviderConfigSnapshot> {
    if (typeof id !== "string" || id === "") {
      throw new ProviderConfigValidationError("provider id: expected non-empty string")
    }
    const expected = captureRevisionOption(options)
    const expectedStamp = captureStampOption(options)
    return serializeWrite(this.path, async () => {
      const observed = await readStrict(this.path)
      const baseDoc = observed.kind === "present" ? observed.raw : {}
      const baseRevision = observed.kind === "present" ? observed.revision : {}
      const actual = baseRevision.llm ?? 0
      checkExpected(
        expected,
        expectedStamp,
        actual,
        observed.kind === "present" ? { kind: "present", sha256: observed.sha256 } : { kind: "missing" },
      )
      const result = dropLegacyTuiRow(baseDoc, id)
      if (!result.changed) {
        if (observed.kind === "present") return presentSnapshot(observed.raw, observed.sha256)
        return defaultSnapshot({ kind: "missing" })
      }
      const nextRevision: Record<string, number> = { ...baseRevision, llm: actual + 1 }
      const nextDoc: Record<string, unknown> = cloneJson(baseDoc)
      setOwn(nextDoc, "tui", result.tui)
      setOwn(nextDoc, "_revision", nextRevision)
      const text =
        observed.kind === "present"
          ? patchJsonDocumentKeepingComments(
              observed.text,
              { tui: result.tui, _revision: nextRevision },
              ["tui", "_revision"],
            )
          : serializeDocument(nextDoc)
      await this.commit(observed, actual, text)
      return presentSnapshot(nextDoc, sha256Hex(Buffer.from(text, "utf8")))
    })
  }

  /**
   * Detect a foreign change between the staged base read and publication.
   * This narrows the race like legacy writeSettingsDocument; it is not a
   * filesystem CAS, so cross-process writers must also hold their file lease.
   */
  private async commit(observed: StrictObservation, baseRevision: number, text: string): Promise<void> {
    let currentBytes: Buffer
    try {
      currentBytes = await readFile(this.path)
    } catch (error) {
      const code = errnoCode(error)
      if (isMissingCode(code)) {
        if (observed.kind === "missing") {
          await this.write(this.path, text)
          return
        }
        throw new ProviderConfigConflictError(baseRevision, 0)
      }
      throw new ProviderConfigReadError("invalid settings: cannot read document", { cause: error })
    }
    if (observed.kind === "missing") {
      const currentRaw = parseStrict(currentBytes)
      throw new ProviderConfigConflictError(0, loadRevisionMeta(currentRaw).llm ?? 0)
    }
    if (sha256Hex(currentBytes) !== observed.sha256) {
      const currentRaw = parseStrict(currentBytes)
      throw new ProviderConfigConflictError(baseRevision, loadRevisionMeta(currentRaw).llm ?? 0)
    }
    await this.write(this.path, text)
  }

  /** Snapshot the current effective llm without mutating (tolerant `load`). */
  snapshot(): Promise<ProviderConfigSnapshot> {
    return this.load()
  }
}

/** Create a Neo provider-config store over the selected settings document. */
export function createProviderConfig(options: ProviderConfigStoreOptions = {}): ProviderConfigStore {
  return new ProviderConfigStore(options)
}

/** Alias with an explicit noun matching the returned store. */
export function createProviderConfigStore(options: ProviderConfigStoreOptions = {}): ProviderConfigStore {
  return new ProviderConfigStore(options)
}

/** Re-exported normalized view type for convenience in consumer code. */
export type { ProviderConfigLlm }
