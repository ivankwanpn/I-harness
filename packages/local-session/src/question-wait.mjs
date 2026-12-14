import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'
export const defaultQuestionIdleMinutes = 10
export function questionWaitPreferences(storage, root, scope, authorize) {
  const log = featureJournal(storage, root, scope, { kind: 'ih-neo/question-wait', schema: 1, scope })
  const valid = (v) => [null, 1, 5, 10, 30, 60].includes(v)
  const read = () =>
    log.read((rows, decode) => {
      const idleMinutes = rows.length ? decode(rows.at(-1)).idleMinutes : defaultQuestionIdleMinutes
      if (!valid(idleMinutes)) throw localFailure('QUESTION_WAIT_INVALID', '無法核對問題等待時間。')
      return { revision: rows.length, idleMinutes }
    })
  async function save(revision, idleMinutes) {
    if (!valid(idleMinutes)) throw localFailure('QUESTION_WAIT_INVALID', '請選擇有效的問題等待時間。')
    if (!(await log.append(revision, { idleMinutes }, authorize)))
      throw localFailure('QUESTION_WAIT_CHANGED', '設定已有變更，請重新整理。')
    return { revision: revision + 1, idleMinutes }
  }
  return { read, save }
}
