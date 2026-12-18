import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { durablePublish } from '@ih-neo/fs-lock'
import { localFailure } from './resource.mjs'

export const STATE_ROOT_MANIFEST = '.ih-neo-state.json'
export const STATE_ROOT_KIND = 'ih-neo/state-root'
export const STATE_ROOT_SCHEMA = 1
const isId = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const invalid = () => localFailure('STATE_ROOT_INVALID', '無法核對狀態根身分。')
const validate = (value) => {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 3 ||
    value.kind !== STATE_ROOT_KIND ||
    value.schema !== STATE_ROOT_SCHEMA ||
    !isId(value.stateId)
  )
    throw invalid()
  return Object.freeze({ kind: STATE_ROOT_KIND, schema: STATE_ROOT_SCHEMA, stateId: value.stateId })
}

export const stateRootManifestPath = (stateRoot) => path.join(stateRoot, STATE_ROOT_MANIFEST)

/** Passive reader: never mkdir, create, repair or write. Missing means legacy root. */
export async function readStateRoot(stateRoot) {
  let text
  try {
    text = await readFile(stateRootManifestPath(stateRoot), 'utf8')
  } catch (cause) {
    if (cause?.code === 'ENOENT') return null
    throw cause
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw invalid()
  }
  return validate(parsed)
}

/**
 * Writable-only lazy identity. Each attempt writes a private temporary file,
 * flushes it with a strict handle fsync (failures propagate), then publishes it
 * to the manifest name through @ih-neo/fs-lock durablePublish with
 * `{replace:false}` (no-overwrite + platform durability barrier). Concurrent
 * losers observe EEXIST and converge by reading the first complete manifest;
 * an existing valid or invalid manifest is never replaced or repaired. Readers
 * never call this.
 */
export async function ensureStateRoot(stateRoot) {
  const existing = await readStateRoot(stateRoot)
  if (existing) return existing
  await mkdir(stateRoot, { recursive: true })
  const manifestPath = stateRootManifestPath(stateRoot)
  const value = {
    kind: STATE_ROOT_KIND,
    schema: STATE_ROOT_SCHEMA,
    stateId: randomBytes(32).toString('hex'),
  }
  const body = JSON.stringify(value) + '\n'
  for (let attempt = 0; attempt < 8; attempt++) {
    const temp = path.join(stateRoot, `.ih-neo-state.${randomBytes(8).toString('hex')}.tmp`)
    let handle
    try {
      handle = await open(temp, 'wx', 0o600)
      try {
        await handle.writeFile(body, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      handle = undefined
      await durablePublish(temp, manifestPath, { replace: false })
      // durablePublish leaves the temporary name behind on POSIX (link(2));
      // removing it is cleanup, not part of the published identity.
      await unlink(temp).catch(() => {})
      return validate(value)
    } catch (cause) {
      if (handle) await handle.close().catch(() => {})
      // Removing the unpublished temporary name is cleanup, not a durability
      // claim; the manifest itself is published only by durablePublish above.
      await unlink(temp).catch(() => {})
      if (cause?.code !== 'EEXIST') throw cause
      const found = await readStateRoot(stateRoot)
      if (found) return found
      // Another writer may be between exclusive create and completed write;
      // retry briefly without ever replacing or repairing its file.
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
  throw localFailure('STATE_ROOT_UNAVAILABLE', '無法建立狀態根身分。')
}
