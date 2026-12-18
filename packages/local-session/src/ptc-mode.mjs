import { readFile } from 'node:fs/promises'
import { COMMIT_LOG_GENERATION, decodeCommit, generationPath } from '@ih-neo/session-commit-log'
import { featureJournal } from './feature-journal.mjs'
import { boundFeatureJournal } from './bound-journal.mjs'
import { localFailure } from './resource.mjs'

export const PTC_MODE_JOURNAL_KIND = 'ih-neo/ptc-mode'

/**
 * Durable per-session-birth PTC (programmatic tools, read-only) opt-in.
 * Default off; only a human host RPC may call set(). No model tool, tool
 * argument, plugin or guest program can change this journal. Enabling this
 * mode alone does not mount run_code: the host must also supply an explicit
 * localWorkspace `ptc` production configuration and gate callback.
 */
export function ptcMode(storage, root, sessionId, birth, authorize, options) {
  if (!sessionId || !birth) throw new TypeError('ptcMode requires sessionId and birth.')
  const header = { kind: PTC_MODE_JOURNAL_KIND, schema: 1, sessionId, birth }
  const journal = options?.stateRoot
    ? boundFeatureJournal(storage, root, birth, header, { stateRoot: options.stateRoot })
    : featureJournal(storage, root, birth, header)
  const decode = (row) => {
    if (!row || row.version !== 1 || row.sessionId !== sessionId || row.birth !== birth || typeof row.enabled !== 'boolean')
      throw localFailure('PTC_MODE_INVALID', '程式化工具模式紀錄無效。')
    return row
  }
  const current = (rows, value) => (rows.length ? decode(value(rows.at(-1))) : { version: 1, sessionId, birth, enabled: false })
  // Passive status read: never acquire a lease or create a journal directory
  // when the mode journal is absent. Header and meta rows are fully validated.
  async function read() {
    if (options?.stateRoot) {
      const decodeValue = (row) => {
        try {
          return decode(row)
        } catch {
          throw localFailure('PTC_MODE_INVALID', '程式化工具模式紀錄無效。')
        }
      }
      return journal.read((rows, value) =>
        rows.length ? decodeValue(value(rows.at(-1))) : { version: 1, sessionId, birth, enabled: false },
      )
    }
    let text
    try {
      text = await readFile(generationPath(root, birth, COMMIT_LOG_GENERATION), 'utf8')
    } catch (cause) {
      if (cause?.code === 'ENOENT') return { version: 1, sessionId, birth, enabled: false }
      throw localFailure('PTC_MODE_INVALID', '程式化工具模式紀錄無法讀取。')
    }
    try {
      if (!text.endsWith('\n')) throw new Error('torn journal')
      const records = text
        .slice(0, -1)
        .split('\n')
        .map((line) => decodeCommit(line))
      if (!records.length) throw new Error('empty journal')
      let previous
      let saved = { version: 1, sessionId, birth, enabled: false }
      records.forEach((record, index) => {
        if (record.seq !== index + 1 || record.prev !== (index === 0 ? '0'.repeat(64) : previous))
          throw new Error('broken journal chain')
        previous = record.digest
        if (index === 0) {
          const op = record.ops[0]
          if (record.entries.length || record.ops.length !== 1 || op?.kind !== 'header' || op.value?.kind !== header.kind || op.value?.schema !== header.schema || op.value?.sessionId !== sessionId || op.value?.birth !== birth)
            throw new Error('invalid header')
        } else {
          if (record.entries.length || record.ops.length !== 1 || record.ops[0]?.kind !== 'meta')
            throw new Error('invalid row')
          const patch = record.ops[0].patch
          if (!patch || Object.keys(patch).length !== 1 || !Object.hasOwn(patch, 'value')) throw new Error('invalid patch')
          saved = decode(patch.value)
        }
      })
      return saved
    } catch {
      throw localFailure('PTC_MODE_INVALID', '程式化工具模式紀錄無效。')
    }
  }
  async function set(enabled) {
    if (typeof enabled !== 'boolean') throw localFailure('PTC_MODE_INVALID', '程式化工具模式只能是開啟或關閉。')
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
