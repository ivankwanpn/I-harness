import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'

export const TEAMMATES_MODE_JOURNAL_KIND = 'ih-neo/teammate-mode'

/**
 * Durable per-session-birth Team mode opt-in. Default off; only a human host
 * RPC may call set(). No model tool or teammate protocol command can change it.
 */
export function teammatesMode(storage, root, sessionId, birth, authorize) {
  if (!sessionId || !birth) throw new TypeError('teammatesMode requires sessionId and birth.')
  const header = { kind: TEAMMATES_MODE_JOURNAL_KIND, schema: 1, sessionId, birth }
  const journal = featureJournal(storage, root, birth, header)
  const decode = (row) => {
    if (!row || row.version !== 1 || row.sessionId !== sessionId || row.birth !== birth || typeof row.enabled !== 'boolean')
      throw localFailure('TEAMMATES_MODE_INVALID', '隊友模式紀錄無效。')
    return row
  }
  const current = (rows, value) => (rows.length ? decode(value(rows.at(-1))) : { version: 1, sessionId, birth, enabled: false })
  async function read() {
    return journal.read((rows, value) => current(rows, value))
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
  return Object.freeze({ read, set })
}
