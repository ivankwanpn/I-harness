import React, { useState, useEffect } from 'react'
import { GitBranch } from 'lucide-react'
import { uiText } from './ui-language.mjs'
import { useReviewRefresh } from './TurnChanges.jsx'
import { projectChangeCounts } from './project-activity.mjs'

// Only explicit snapshot hosts have a cumulative revision to inspect.
// Keep this link with the location, not among ongoing agent activities.
function useChanges(bridge, view) {
  const [result, set] = useState()
  const { epoch } = useReviewRefresh()
  const lastWrite =
    view.live?.changeRevision ?? view.records.findLast((r) => r.changeRevision)?.changeRevision
  const key = JSON.stringify([
    view.sessionId,
    view.birth,
    view.lastRenameRevision,
    view.lastProposalRevision,
    lastWrite,
    epoch,
    view.hasProjectSources,
    view.proposal,
  ])
  useEffect(() => {
    let current = true
    if (!view.birth || !view.proposal) return
    void bridge
      .request('review', {
        sessionId: view.sessionId,
        statistics: true,
        ...(view.hasProjectSources && view.proposal && { includeSources: true }),
      })
      .then(
        (value) => {
          if (current) set({ key, ...projectChangeCounts(value) })
        },
        () => {
          if (current) set(undefined)
        },
      )
    return () => {
      current = false
    }
  }, [bridge, key, view.sessionId, view.birth])
  return result?.key === key ? result : undefined
}

export function SnapshotLocation({ bridge, view, open }) {
  const changes = useChanges(bridge, view)
  const stats = changes?.statistics
  const { openRoot } = useReviewRefresh()
  return (
    <button type="button" className="neo-snapshot-label" onClick={() => {
      if (changes?.sourceId !== undefined) openRoot?.(changes.sourceId)
      open()
    }} title="變更只保留在提案中，工作區原檔不會自動更新。">
      <GitBranch size={13} aria-hidden="true" /> Git 提案
      {stats?.files > 0 && (
        <span className="neo-diff-stat">
          {uiText('{count} 個檔案', { count: stats.files })}{' '}
          <b>+{stats.insertions.toLocaleString()}</b> <em>−{stats.deletions.toLocaleString()}</em>
        </span>
      )}
    </button>
  )
}
