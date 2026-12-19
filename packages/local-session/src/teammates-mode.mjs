import { readFile } from 'node:fs/promises'
import { COMMIT_LOG_GENERATION, generationPath, scanCommitLog } from '@ih-neo/session-commit-log'
import { featureJournal } from './feature-journal.mjs'
import { boundFeatureJournal, inspectBoundHeader } from './bound-journal.mjs'
import { localFailure } from './resource.mjs'

export const TEAMMATES_MODE_JOURNAL_KIND = 'ih-neo/teammate-mode'

/**
 * Durable per-session-birth Team mode opt-in. Default off; only a human host
 * RPC may call set(). No model tool or teammate protocol command can change it.
 */
export function teammatesMode(storage, root, sessionId, birth, authorize, options) {
  if (!sessionId || !birth) throw new TypeError('teammatesMode requires sessionId and birth.')
  const header = { kind: TEAMMATES_MODE_JOURNAL_KIND, schema: 1, sessionId, birth }
  const stateRoot = options?.stateRoot
  const journal = stateRoot
    ? boundFeatureJournal(storage, root, birth, header, { stateRoot })
    : featureJournal(storage, root, birth, header)
  const disabled = () => ({ version: 1, sessionId, birth, enabled: false })
  const invalid = () => localFailure('TEAMMATES_MODE_INVALID', '隊友模式紀錄無效。')
  const decode = (row) => {
    if (!row || row.version !== 1 || row.sessionId !== sessionId || row.birth !== birth || typeof row.enabled !== 'boolean')
      throw invalid()
    return row
  }
  const current = (rows, value) => (rows.length ? decode(value(rows.at(-1))) : disabled())
  async function read() {
    return stateRoot ? journal.read(current) : readPassive()
  }
  // The board needs only inline mode metadata, never a retained snapshot or
  // sidecars. Validate the binding and all rows from the same generation.
  async function readPassive() {
    let bytes
    try {
      bytes = await readFile(generationPath(root, birth, COMMIT_LOG_GENERATION))
    } catch (cause) {
      if (cause?.code === 'ENOENT') return disabled()
      throw localFailure('TEAMMATES_MODE_INVALID', '隊友模式紀錄無法讀取。')
    }
    let scan
    try {
      scan = scanCommitLog(bytes)
    } catch {
      throw invalid()
    }
    const [first, ...rows] = scan.records
    if (scan.tornBytes || !first || first.entries.length || first.ops.length !== 1 || first.ops[0].kind !== 'header')
      throw invalid()
    const actual = first.ops[0].value
    if (stateRoot) await inspectBoundHeader(actual, header, birth, stateRoot)
    else if (actual.kind !== header.kind || actual.schema !== header.schema || actual.sessionId !== sessionId || actual.birth !== birth)
      throw invalid()
    let saved = disabled()
    for (const row of rows) {
      if (row.entries.length || row.ops.length !== 1 || row.ops[0].kind !== 'meta') throw invalid()
      const { patch } = row.ops[0]
      if (Object.keys(patch).length !== 1 || !Object.hasOwn(patch, 'value')) throw invalid()
      saved = decode(patch.value)
    }
    return saved
  }
  async function set(enabled) {
    if (typeof enabled !== 'boolean') throw localFailure('TEAMMATES_MODE_INVALID', '隊友模式只能是開啟或關閉。')
    let saved
    await journal.change((rows, value) => {
      const last = current(rows, value)
      if (last.enabled === enabled) {
        saved = last
        return undefined
      }
      saved = { version: 1, sessionId, birth, enabled }
      return saved
    }, authorize)
    return saved
  }
  return Object.freeze({ read, readPassive, set })
}
