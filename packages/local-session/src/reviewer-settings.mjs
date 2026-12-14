import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'
export function reviewerSettings(storage, root, scope, authorize) {
  const journal = featureJournal(storage, root, scope, { kind: 'ih-neo/reviewer-choice', schema: 1, scope })
  return {
    read: () =>
      journal.read((rows, decode) => ({
        revision: rows.length,
        reviewer: rows.length ? decode(rows.at(-1)).reviewer : null,
      })),
    async save(revision, reviewer) {
      if (!(await journal.append(revision, { reviewer }, authorize)))
        throw localFailure('REVIEWER_CHANGED', '代審設定已變更，請重新整理。')
      return { revision: revision + 1, reviewer }
    },
  }
}
