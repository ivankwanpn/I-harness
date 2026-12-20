import React, { useState } from 'react'
import { WrapText } from 'lucide-react'
import { LightweightDiffPreview } from '../build/retained.mjs'

// In single-file views the path and revision already have their own labels.
// Keep the raw Git header available without forcing 80 hex digits into the
// reading column. Preserve headers for renames, mode changes and multi-file diffs.
function compactHeader(text) {
  if (!text?.startsWith('diff --git ') || text.includes('\ndiff --git ')) return
  const first = text.indexOf('\n@@ ')
  if (first < 0 || first > 4096) return
  const lines = text.slice(0, first).split('\n')
  if (lines.length !== 4 || !lines[1].startsWith('index ') ||
      !lines[2].startsWith('--- ') || !lines[3].startsWith('+++ ')) return
  return first + 1
}

// Share the same line layout for directory, Git and proposed changes. Keeping
// wrapping in CSS preserves whitespace, diff syntax, numbering and copy text.
export function ReviewDiff({ text }) {
  const [wrap, setWrap] = useState(true)
  const [raw, show] = useState(false)
  const offset = compactHeader(text)
  return (
    <div className="neo-review-lines" data-wrap={wrap}>
      <div className="neo-review-lines-actions">
        {offset && (
          <button type="button" aria-pressed={raw} onClick={() => show((value) => !value)}>
            Git 標頭
          </button>
        )}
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
      <LightweightDiffPreview text={offset && !raw ? text.slice(offset) : text} />
    </div>
  )
}
