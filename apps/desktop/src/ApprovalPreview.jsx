import React, { useMemo, useState } from 'react'
import { uiText } from './ui-language.mjs'

// Only interpret the arguments of known tools. These are proposed replacements,
// not receipts: there is no file snapshot, verified match or absolute line number.
const actions = new Map([
  ['create_workspace_file', 'create'],
  ['create_source_workspace_file', 'create'],
  ['edit_workspace_file', 'edit'],
  ['edit_source_workspace_file', 'edit'],
  ['create_file', 'create'],
  ['create_source_file', 'create'],
  ['edit_file', 'edit'],
  ['edit_source_file', 'edit'],
  ['apply_patch', 'patch'],
  ['apply_source_patch', 'patch'],
])
export const fileAction = (tool) => actions.get(tool)

const maxRows = 160
const maxColumns = 1000
const maxFiles = 64

export function UnavailablePreview() {
  return <p className="neo-preview-notice">無法產生預覽，請核對完整請求。</p>
}
function PartialPreview() {
  return <p className="neo-preview-notice">僅顯示部分內容。核准前請查看完整請求。</p>
}
// Large replacements can still be read as text, without decoding JSON or
// building thousands of diff rows. Mount the plain text only on demand.
function FullText({ label, text }) {
  const [open, setOpen] = useState(false)
  if (!text) return null
  return (
    <details className="neo-preview-full" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{label}</summary>
      {open && <pre dir="ltr" tabIndex={0} aria-label={label}>{text}</pre>}
    </details>
  )
}
function Version({ value, label }) {
  if (typeof value !== 'string' || !value) return null
  return (
    <small title={value} className="neo-preview-version">
      {label} <code>{value.length > 12 ? value.slice(0, 12) + '…' : value}</code>
    </small>
  )
}

function Row({ kind, text, highlight }) {
  const symbol = kind === 'add' ? '+' : kind === 'delete' ? '-' : ' '
  return (
    <div className="neo-recorded-diffrow" data-kind={kind}>
      <span className="neo-preview-sign">{symbol}</span>
      <code>
        {highlight ? (
          <>{text.slice(0, highlight[0])}<mark>{text.slice(...highlight)}</mark>{text.slice(highlight[1])}</>
        ) : text}
      </code>
    </div>
  )
}

// Skip common whole lines before bounding the preview, so a single changed
// operator is visible even if the request contains a long unchanged preamble.
function replacement(oldText, newText) {
  let start = 0, end = 0
  const length = Math.min(oldText.length, newText.length)
  while (start < length && oldText[start] === newText[start]) start++
  while (end < length - start && oldText.at(-1 - end) === newText.at(-1 - end)) end++
  // Never split a surrogate pair across the inline highlight.
  if (start && /[\uDC00-\uDFFF]/.test(oldText[start])) start--
  if (end && /[\uDC00-\uDFFF]/.test(oldText.at(-end))) end--
  const from = start ? oldText.lastIndexOf('\n', start - 1) + 1 : 0
  const boundary = (text) => text.length === end || text.at(-end - 1) === '\n'
  const next = oldText.indexOf('\n', oldText.length - end)
  const tail = boundary(oldText) && boundary(newText) ? end : next < 0 ? 0 : oldText.length - next - 1
  const blocks = [oldText, newText].map((text) => text.slice(from, text.length - tail))
  const single = blocks.every((text) => text && !text.slice(0, -1).includes('\n'))
  const showEol = blocks[0].match(/\r?\n$/)?.[0] !== blocks[1].match(/\r?\n$/)?.[0]
  const rows = []
  let partial = false
  for (const [side, block] of blocks.entries()) {
    const kind = side ? 'add' : 'delete'
    let count = 0
    for (const [line] of block.matchAll(/[^\n]*\n|[^\n]+/g)) {
      if (++count > maxRows) {
        partial = true
        break
      }
      const content = line.replace(/\r?\n$/, '')
      const left = single ? start - from : 0
      const right = Math.min(content.length, block.length - end + tail)
      const offset = content.length > maxColumns ? Math.max(0, left - 100) : 0
      const clipped = offset + maxColumns < content.length
      partial ||= offset > 0 || clipped
      const highlight = single && left < right && !clipped && !offset ? [left, right] : null
      const visible = (offset ? '…' : '') + content.slice(offset, offset + maxColumns) + (clipped ? '…' : '')
      const eol = line.endsWith('\r\n') ? '␍␊' : line.endsWith('\n') ? '␊' : ''
      const markEol = !content || (oldText && newText && (showEol || eol === '␍␊'))
      rows.push({ kind, text: visible + (markEol ? eol : ''), highlight })
    }
  }
  return { rows, partial, from, tail }
}

function Rows({ rows }) {
  return <div className="neo-preview-lines" dir="ltr">{rows.map((row, i) => <Row key={i} {...row} />)}</div>
}

function ReplacementPreview({ action, args }) {
  const { path, version } = args
  const oldText = action === 'create' ? '' : args.oldText
  const newText = action === 'create' ? args.content : args.newText
  const valid =
    typeof path === 'string' && path.length > 0 &&
    typeof oldText === 'string' && (action === 'create' || oldText.length > 0) &&
    typeof newText === 'string'
  const change = useMemo(
    () => valid && oldText !== newText ? replacement(oldText, newText) : null,
    [valid, oldText, newText],
  )
  return (
    <div className="neo-preview-file">
      <div className="neo-preview-path">
        <bdi>{typeof path === 'string' && path}</bdi>
        <Version label="檔案版本" value={version} />
      </div>
      {!valid ? <UnavailablePreview /> : !change ? (
        <p>{action === 'create' ? '建立空白檔案' : '替換前後的文字相同。'}</p>
      ) : (
        <>
          {change.partial && <PartialPreview />}
          <Rows rows={change.rows} />
          {!newText && <p>只刪除上述片段，保留檔案。</p>}
          {(change.from > 0 || change.tail > 0) && <p>已略去前後相同的行。</p>}
          {(change.partial || change.from > 0 || change.tail > 0) && (
            <>
              <FullText label="完整原文片段" text={oldText} />
              <FullText label={action === 'create' ? '完整新增內容' : '完整替換內容'} text={newText} />
            </>
          )}
        </>
      )}
    </div>
  )
}

// The proposal format uses @@ anchors, not unified diff line ranges. Keep
// the supplied context and +/- markers; never infer a deleted file's contents.
function patchFiles(input) {
  if (typeof input !== 'string' || input.length > maxRows * maxColumns) return null
  const lines = input.trim().split(/\r?\n/, maxRows * 4 + 1)
  if (lines.length > maxRows * 4 || lines.shift() !== '*** Begin Patch' || lines.pop() !== '*** End Patch') return null
  const files = []
  let file
  for (const line of lines) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line)
    if (header) {
      if (files.length >= maxFiles) return null
      file = { action: header[1], path: header[2], rows: [] }
      files.push(file)
    } else if (!file || file.action === 'Delete') return null
    else if (line.startsWith('*** Move to: ') && file.action === 'Update' && !file.rows.length && !file.move) {
      file.move = line.slice('*** Move to: '.length)
      if (!file.move) return null
    } else if (line.startsWith('+') || (file.action === 'Update' && line.startsWith('-'))) {
      file.rows.push({ kind: line[0] === '+' ? 'add' : 'delete', text: line.slice(1) })
    } else if (file.action === 'Update' && /^(?: |@@|\*\*\* End of File$|$)/.test(line)) {
      file.rows.push({ kind: 'context', text: line.startsWith(' ') ? line.slice(1) : line })
    } else return null
  }
  return files.length && files.every((f) => f.action !== 'Update' || f.move || f.rows.length) ? files : null
}

function PatchPreview({ input, versions }) {
  const files = useMemo(() => patchFiles(input), [input])
  if (!files) {
    const text = typeof input === 'string' ? input : ''
    const limit = 16000
    return (
      <>
        <UnavailablePreview />
        {text.length > limit && (
          <>
            <PartialPreview />
            <FullText label="完整修補內容" text={text} />
          </>
        )}
        {text && <pre className="neo-permission-command" dir="ltr">{text.slice(0, limit)}</pre>}
      </>
    )
  }
  const labels = { Add: '新增檔案', Update: '修改檔案', Delete: '刪除檔案' }
  return (
    <>
      <p>{uiText('一次核准全部 {count} 個檔案的變更。', { count: files.length })}</p>
      {files.map(({ action, path, move, rows }, i) => (
        <details className="neo-preview-file" key={i} open={i === 0}>
          <summary className="neo-preview-path">
            <span>{move ? '移動檔案' : labels[action]}</span>
            <bdi>{path}{move && <> → {move}</>}</bdi>
            <Version label="檔案版本" value={versions?.[path]} />
          </summary>
          {action === 'Delete' ? <p>將刪除整個檔案，請求中未附原文。</p>
            : !rows.length ? <p>{move ? '只移動檔案，不修改內容。' : '建立空白檔案'}</p>
              : <Rows rows={rows} />}
        </details>
      ))}
    </>
  )
}

export function ChangePreview({ action, args }) {
  return (
    <div className="neo-change-preview" role="group" aria-label="變更預覽">
      <Version label="提案版本" value={args.revision} />
      {action === 'patch' ? <PatchPreview input={args.input} versions={args.versions} />
        : <ReplacementPreview action={action} args={args} />}
    </div>
  )
}

export function TodoPreview({ todos }) {
  const labels = { pending: '待處理', in_progress: '進行中', completed: '已完成' }
  const validTodo = (todo) =>
    typeof todo?.content === 'string' &&
    todo.content.trim() &&
    typeof todo.status === 'string' &&
    Object.hasOwn(labels, todo.status)
  if (!Array.isArray(todos) || !todos.every(validTodo)) return <UnavailablePreview />
  if (!todos.length) return <p>會清空此會話的待辦清單，不會修改工作區檔案。</p>
  return (
    <>
      <p>以下清單會取代此會話的全部待辦，不會修改工作區檔案。</p>
      {(todos.length > maxRows || todos.some((todo) => todo.content.length > maxColumns)) && <PartialPreview />}
      <ol className="neo-preview-todos">
        {todos.slice(0, maxRows).map(({ status, content }, i) => (
          <li key={i} data-status={status}>
            <span>{labels[status]}</span>
            <bdi>{content.length > maxColumns ? content.slice(0, maxColumns) + '…' : content}</bdi>
          </li>
        ))}
      </ol>
    </>
  )
}
