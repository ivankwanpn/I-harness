import { TEAMMATES_DEFAULT_LIMITS } from '@ih-neo/teammates'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'

// Operator preference, independent of the immutable team ledger and role bindings.
export function subagentCapacity(storage, root, scope, authorize) {
  const log = featureJournal(storage, root, scope, { kind: 'ih-neo/subagent-capacity', schema: 1, scope })
  function checked(n) {
    if (!Number.isSafeInteger(n) || n < 1)
      throw localFailure('SUBAGENT_CAPACITY_INVALID', '請輸入大於零的整數。')
    return n
  }
  return {
    read: () => log.read((rows, decode) => ({
      revision: rows.length,
      maxActiveSubagents: rows.length
        ? checked(decode(rows.at(-1)).maxActiveSubagents)
        : TEAMMATES_DEFAULT_LIMITS.maxMembers,
    })),
    async save(revision, maxActiveSubagents) {
      checked(maxActiveSubagents)
      if (!(await log.append(revision, { maxActiveSubagents }, authorize)))
        throw localFailure('SUBAGENT_CAPACITY_CHANGED', '子代理上限已有變更，請重新讀取。')
      return { revision: revision + 1, maxActiveSubagents }
    },
  }
}
