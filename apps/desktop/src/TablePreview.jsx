import React, { memo, useMemo } from 'react'
import { delimitedTable } from './delimited-table.mjs'
import { uiText, useLanguage } from './ui-language.mjs'
import './table-preview.css'

// The surrounding article owns scrolling, search and selection. Keep its
// only text nodes the actual fields, including the first record.
const Table = memo(function Table({ rows }) {
  const sticky = rows[0].every(value => value.length <= 96 && !/[\r\n]/.test(value))
  return (
    <table className="neo-table-preview" data-sticky={sticky}>
      <thead>
        <tr>{rows[0].map((value, i) => <th key={i} scope="col" dir="auto">{value}</th>)}</tr>
      </thead>
      <tbody>
        {rows.slice(1).map((row, i) => (
          <tr key={i}>{row.map((value, j) => <td key={j} dir="auto">{value}</td>)}</tr>
        ))}
      </tbody>
    </table>
  )
})

export function TablePreview({ file, showSource }) {
  useLanguage()
  const { rows, error } = useMemo(() => delimitedTable(file), [file])
  if (rows) return <Table rows={rows} />
  return (
    <p className="neo-table-fallback" role="status">
      {error === 'limit' ? uiText('這份表格超出預覽上限。') :
        error === 'empty' ? uiText('表格沒有內容。') : uiText('無法判讀這份表格。')}
      <button type="button" className="neo-action" onClick={showSource}>{uiText('檢視原始碼')}</button>
    </p>
  )
}
