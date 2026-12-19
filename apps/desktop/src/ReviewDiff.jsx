import React, { useState } from 'react'
import { WrapText } from 'lucide-react'
import { LightweightDiffPreview } from '../build/retained.mjs'

// Share the same line layout for directory, Git and proposed changes. Keeping
// wrapping in CSS preserves whitespace, diff syntax, numbering and copy text.
export function ReviewDiff({ text }) {
  const [wrap, setWrap] = useState(true)
  return (
    <div className="neo-review-lines" data-wrap={wrap}>
      <div className="neo-review-lines-actions">
        <button
          type="button"
          aria-label="自動換行"
          aria-pressed={wrap}
          title={wrap ? '保留原始行寬' : '自動換行'}
          onClick={() => setWrap((value) => !value)}
        >
          <WrapText size={13} aria-hidden="true" />
          自動換行
        </button>
      </div>
      <LightweightDiffPreview text={text} />
    </div>
  )
}
