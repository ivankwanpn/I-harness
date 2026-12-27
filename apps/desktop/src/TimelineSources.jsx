import React, { useLayoutEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { FileSearch, FileText, CircleAlert } from 'lucide-react'
import { groupActivities } from '../build/retained.mjs'
import { failureExplanation } from './failure-message.mjs'
import { TurnChangeCard, ToolReviewTargets } from './TurnChanges.jsx'
import { fileSelectionLabel, SelectionRegion } from './selection-draft.jsx'

// Pass the workbench components through the existing tool envelope. The
// separately bundled timeline must use the owning chat's review and draft.
export function recordedToolContext(row, sessionId) {
  if (!row.resultReceived || !row.outputLink?.ref) return
  const review = row.change || row.program || ['edit_file', 'create_file', 'apply_patch'].includes(row.name)
  return {
    sessionId, rowId: row.id, name: row.name, ...row.outputLink,
    ...(row.name === 'read_file' && !row.truncated && !row.isError && {
      fileLabel: range => fileSelectionLabel(JSON.parse(row.output), undefined, range),
    }),
    ...(review && { Review: ToolReviewTargets }), Selection: SelectionRegion,
  }
}

export function TurnIssue({ row }) {
  const partial = row.code === 'MODEL_TRUNCATED'
  const heading = row.goalReplyMissing ? row.title
    : row.blockedBeforeModel ? '這一步未送至模型'
    : partial ? '回答未完成'
    : row.automaticGoal ? '目標未能繼續' : '回合未完成'
  const message = failureExplanation(row.code)
  return (
    <section className="neo-operation-issue" aria-label={heading}>
      <header>
        <CircleAlert size={15} aria-hidden="true" />
        <strong>{heading}</strong>
      </header>
      {!row.automaticGoal && row.inputLabel && <span className="neo-issue-input">原訊息 · {row.inputLabel}</span>}
      {!row.goalReplyMissing && <p>{message ?? row.title}</p>}
      <details>
        <summary>查看錯誤詳情</summary>
        {row.goalReplyMissing && message && <span>{message}</span>}
        {row.code && <code>{row.code}</code>}
        {row.httpStatus && <code>HTTP {row.httpStatus}</code>}
        <span>
          {row.inputRevision ? '輸入 #' + row.inputRevision : '輸入 ' + row.inputId} · 紀錄 #{row.seqs[0]}
        </span>
        {row.detail && <span>{row.detail}</span>}
      </details>
    </section>
  )
}

/** Attach actions to the retained virtual list's public row IDs, including its grouped reads. */
export function useTimelineSources(container, rows, open, openOutput) {
  const references = useMemo(() => {
    const result = new Map()
    if (
      !rows.some(
        (r) => r.changes || r.label === 'turn/failed' || (open && r.source) || (openOutput && r.outputLink),
      )
    )
      return result
    for (const row of groupActivities(rows)) {
      let source = row.source,
        output = row.outputLink
      if (row.kind === 'activity-group') {
        let first,
          last,
          outputs = []
        for (const tool of row.rows) {
          if (tool.outputLink) outputs.push(tool.outputLink)
          const ref = tool.source
          if (!ref) continue
          if (!first || parseInt(ref.anchor, 10) < parseInt(first.anchor, 10)) first = ref
          if (!last || parseInt(ref.anchor, 10) > parseInt(last.anchor, 10)) last = ref
        }
        if (first)
          source = first === last ? first : { kind: 'group', from: first.anchor, anchor: last.anchor }
        if (outputs.length)
          output =
            outputs.length === 1
              ? outputs[0]
              : {
                  inputId: outputs.every((o) => o.inputId === outputs[0].inputId)
                    ? outputs[0].inputId
                    : undefined,
                }
      }
      const issue = row.label === 'turn/failed' ? row : undefined
      if (row.changes || issue || (source && open) || (output && openOutput))
        result.set(row.id, { source, output, issue, changes: row.changes })
    }
    return result
  }, [rows, open, openOutput])
  const [mounted, setMounted] = useState([])
  useLayoutEffect(() => {
    const surface = container.current?.querySelector('.timeline-inner')
    if (!surface || !references.size) {
      setMounted((current) => (current.length ? [] : current))
      return
    }
    const sync = () => {
      const visible = [...surface.children].filter((node) => references.has(node.dataset.rowId))
      setMounted((before) =>
        before.length === visible.length && before.every((n, i) => n === visible[i]) ? before : visible,
      )
    }
    const observer = new MutationObserver((changes) => {
      if (
        changes.some(
          (c) => c.target === surface || (c.type === 'attributes' && c.target.parentElement === surface),
        )
      )
        sync()
    })
    observer.observe(surface, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-row-id'],
    })
    sync()
    return () => observer.disconnect()
  }, [container, references])
  return mounted.map((node) => {
    const entry = references.get(node.dataset.rowId)
    if (!entry) return null
    const { source: ref, output } = entry
    const label =
      ref &&
      {
        turn: '查看本回合來源',
        group: '查看這組查閱來源',
        read: '開啟讀取來源',
        search: '查看搜尋命中',
        references: '查看符號引用',
      }[ref.kind]
    const outputLabel = output?.ref ? '查看完整輸出' : '查看此回合的工具輸出'
    return createPortal(
      <>
        {entry.issue && <TurnIssue row={entry.issue} />}
        {ref && open && (
          <button
            type="button"
            className={'neo-timeline-source' + (ref.kind === 'turn' ? '' : ' compact')}
            title={label}
            data-source-anchor={ref.anchor}
            onClick={() => open(ref)}
          >
            <FileSearch size={13} aria-hidden="true" />
            <span>{label}</span>
          </button>
        )}
        {output && openOutput && (
          <button
            type="button"
            className={'neo-timeline-output compact' + (ref ? ' with-source' : '')}
            title={outputLabel}
            aria-label={outputLabel}
            data-output-ref={output.ref}
            onClick={() => openOutput(output)}
          >
            <FileText size={13} aria-hidden="true" />
          </button>
        )}
        {entry.changes && <TurnChangeCard turn={entry.changes} />}
      </>,
      node,
      node.dataset.rowId,
    )
  })
}
