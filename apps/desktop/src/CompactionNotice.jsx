import React from 'react'
import { CircleCheck, LoaderCircle } from 'lucide-react'
import { uiText } from './ui-language.mjs'

/** The transcript's live indicator while older history is being compacted. */
export function CompactionNotice({ status, done }) {
  if (!status && !done) return null
  return (
    <div className="neo-compaction-notice">
      <div
        className="neo-compaction-status"
        role="status"
        aria-live="polite"
        data-state={status ? 'running' : 'done'}
      >
        {status ? (
          <>
            <LoaderCircle className="neo-progress-running" size={14} aria-hidden="true" />
            <span>
              {status.background
                ? uiText('正在背景壓縮上下文…')
                : uiText('正在壓縮上下文…')}
            </span>
            {status.stopping && <small>{uiText('正在停止…')}</small>}
            {status.model && <small>{status.model}</small>}
          </>
        ) : (
          <>
            <CircleCheck size={14} aria-hidden="true" />
            <span>{done}</span>
          </>
        )}
      </div>
    </div>
  )
}
