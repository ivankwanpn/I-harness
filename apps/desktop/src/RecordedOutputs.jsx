import { uiText } from './ui-language.mjs'
import React, { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, Copy, RefreshCw, Search } from 'lucide-react'
import { isUnconfirmedToolCode } from './unconfirmed-tool.mjs'
import { resultPreview, ToolResultContent } from './ToolResultContent.jsx'
import { fileSelectionLabel, SelectionRegion } from './selection-draft.jsx'

const source = (r) =>
  r.provenance === 'native'
    ? isUnconfirmedToolCode(r.errorCode) || r.errorCode === 'TOOL_TIMEOUT'
      ? '本會話保存的等候紀錄'
      : '本會話的原始回傳'
    : r.provenance === 'inherited-original'
      ? isUnconfirmedToolCode(r.errorCode) || r.errorCode === 'TOOL_TIMEOUT'
        ? '分支保存的等候紀錄'
        : '分支保存的原始回傳'
      : '分支保存的模型可見文字'
const status = (r) => isUnconfirmedToolCode(r.errorCode) ? uiText('結果未知') : (r.errorCode ?? uiText('已記錄'))
const nf = (n) => (Number.isSafeInteger(n) ? n.toLocaleString('zh-Hant') : '—')
const err = {
  unavailable: '這個會話沒有可核對的輸出參照。',
  'invalid-query': '查詢條件或文字位置無效。',
  'invalid-cursor': '分頁位置無效，請重新整理。',
  'stale-cursor': '清單起點已變更，請重新整理。',
}
function Highlight({ text, at, length }) {
  if (!(at >= 0 && at < text.length && length > 0)) return text
  return (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + length)}</mark>
      {text.slice(at + length)}
    </>
  )
}
export function RecordedOutputs({ bridge, view, initialRef, inputId }) {
  const id = view.sessionId,
    birth = view.birth,
    [readerId] = useState(() => crypto.randomUUID()),
    [filteredInput, setFilteredInput] = useState(inputId)
  const first = initialRef
    ? { kind: 'read', ref: initialRef, offset: 0 }
    : { kind: 'list', ...(inputId && { inputId }), limit: 12 }
  const [address, setAddress] = useState({ query: first }),
    [trail, setTrail] = useState(null),
    [result, setResult] = useState(null),
    [busy, setBusy] = useState(false),
    [problem, issue] = useState(''),
    [term, setTerm] = useState(''),
    [line, setLine] = useState(''),
    [copyNote, setCopyNote] = useState('')
  const serial = useRef(0),
    field = useRef(null)
  useEffect(
    () => () => {
      serial.current++
      void bridge.request('outputs/close', { sessionId: id, readerId }).catch(() => {})
    },
    [bridge, id, readerId],
  )
  useEffect(() => {
    const tag = ++serial.current
    setResult(null)
    issue('')
    setCopyNote('')
    if (!birth) {
      setBusy(false)
      return
    }
    setBusy(true)
    bridge
      .request('outputs/page', {
        sessionId: id,
        birth,
        readerId,
        query: address.query,
        ...(address.refresh && { refresh: true }),
      })
      .then(
        (x) => {
          if (tag !== serial.current) return
          if (x?.kind === 'unavailable') issue(err[x.reason] ?? err.unavailable)
          else if (x) setResult(x)
          else issue(err.unavailable)
        },
        (e) => {
          if (tag === serial.current) issue(e.message ?? err.unavailable)
        },
      )
      .finally(() => {
        if (tag === serial.current) setBusy(false)
      })
  }, [bridge, id, birth, readerId, address])
  function go(query, match) {
    setTrail((previous) => ({ address: { query: address.query, match: address.match }, previous }))
    setAddress({ query, match })
  }
  function back() {
    if (!trail) return
    setAddress(trail.address)
    setTrail(trail.previous)
  }
  function home() {
    setFilteredInput(undefined)
    setTrail(null)
    setTerm('')
    setLine('')
    setAddress({
      query: initialRef ? { kind: 'read', ref: initialRef, offset: 0 } : { kind: 'list', limit: 12 },
      refresh: true,
    })
  }
  function search(ev) {
    ev.preventDefault()
    const scope = initialRef ?? (result?.kind === 'read' ? result.record.ref : address.query.ref)
    if (term.length)
      go({
        kind: 'find',
        query: term,
        ...(scope && { ref: scope }),
        ...(!scope && filteredInput && { inputId: filteredInput }),
        limit: 12,
      })
    else
      go(
        scope
          ? { kind: 'read', ref: scope, offset: 0 }
          : { kind: 'list', ...(filteredInput && { inputId: filteredInput }), limit: 12 },
      )
  }
  async function copy(ref) {
    try {
      await navigator.clipboard.writeText(ref)
      setCopyNote('參照已複製。')
    } catch {
      setCopyNote('無法寫入剪貼簿，仍可選取參照複製。')
    }
  }
  const query = address.query,
    chosen = result?.kind === 'read' ? result.record : null
  const preview = chosen?.exact && !chosen.errorCode && !address.match && query.line === undefined &&
    result.offset === 0 && result.text.length === result.totalUnits
    ? resultPreview(chosen.tool, result.text) : null
  const reference = chosen && [chosen.tool, '#' + chosen.revision, uiText(source(chosen)), status(chosen), chosen.ref].join(' · ')
  const previewLabel = range => {
    const location = chosen.tool === 'read_file'
      ? fileSelectionLabel(JSON.parse(result.text), undefined, range)
      : uiText('預覽選取內容')
    return location + ' · ' + reference
  }
  return (
    <section className="neo-side-content neo-recorded-outputs" aria-label="工具輸出">
      <header>
        <h3>工具輸出</h3>
        <button
          type="button"
          className="neo-icon"
          aria-label="重新整理工具輸出"
          disabled={!birth || busy}
          onClick={() => {
            const { cursor, ...query } = address.query
            setTrail(null)
            setAddress({ query, refresh: true })
          }}
        >
          <RefreshCw size={15} />
        </button>
      </header>
      <form className="neo-output-search" onSubmit={search}>
        <Search size={15} aria-hidden="true" />
        <input
          ref={field}
          aria-label="搜尋已保存的輸出"
          placeholder="在已保存的文字中尋找"
          type="search"
          value={term}
          onChange={(e) => setTerm(e.target.value)}
        />
        <button type="submit" className="neo-action" disabled={!birth || busy}>
          尋找
        </button>
      </form>
      {!initialRef && (filteredInput || address.query.kind !== 'list') && (
        <button type="button" className="neo-action" onClick={home}>
          所有工具結果
        </button>
      )}
      {trail && (
        <button type="button" className="neo-action" onClick={back}>
          <ArrowLeft size={13} /> 返回上一頁
        </button>
      )}
      {!birth && <p>會話建立後可查閱已提交的工具結果。</p>}
      {busy && <p role="status">正在讀取已保存的紀錄…</p>}
      {problem && <p role="alert">{problem}</p>}
      {chosen && (
        <>
          <h4>
            {chosen.tool} <small>· {status(chosen)}</small>
          </h4>
          <p data-output-provenance>
            {source(chosen)} · 紀錄 {chosen.revision}
          </p>
          {isUnconfirmedToolCode(chosen.errorCode) && (
            <p role="note">這筆紀錄只表示等候已結束，未記錄操作是否已完成或撤銷。</p>
          )}
          {!chosen.exact && <p role="note">這份歷史保留了模型當時看到的文字，無法核對原始工具回傳。</p>}
          {preview && (
            <SelectionRegion sessionId={id} source={result} text={!preview.gitStatus && preview.text} label={previewLabel}>
              <ToolResultContent preview={preview} />
            </SelectionRegion>
          )}
          <details className="neo-output-proof">
            <summary>核對參照與完整文字</summary>
            <small>
              呼叫 <code>{chosen.callId}</code> · 來源會話 <code>{chosen.sourceSessionId}</code>
              {isUnconfirmedToolCode(chosen.errorCode) && <> · <code>{chosen.errorCode}</code></>}
            </small>
            <p>
              <code aria-label="輸出參照">{chosen.ref}</code>{' '}
              <button
                type="button"
                className="neo-icon"
                title="複製輸出參照"
                aria-label="複製輸出參照"
                onClick={() => copy(chosen.ref)}
              >
                <Copy size={13} />
              </button>
            </p>
            {copyNote && <small role="status">{copyNote}</small>}
            <p>
              {chosen.exact ? '完整回傳' : '所存文字'} {nf(result.fieldBytes)} bytes · SHA-256{' '}
              <code aria-label="完整文字 SHA-256">{result.fieldSha256}</code>
            </p>
            {chosen.resultAnchor && (
              <small>
                結果提交 <code>{chosen.resultAnchor}</code>
              </small>
            )}
          </details>
          <details key={chosen.ref + '/' + Boolean(preview)} className="neo-output-original" open={!preview}>
            <summary>原始資料</summary>
            <form
              className="neo-output-line"
              onSubmit={(e) => {
                e.preventDefault()
                const n = Number(line)
                if (Number.isSafeInteger(n) && n > 0) go({ kind: 'read', ref: chosen.ref, line: n })
              }}
            >
              <label>
                跳到回傳文字的行{' '}
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={line}
                  onChange={(e) => setLine(e.target.value)}
                  aria-label="回傳文字行號"
                />
              </label>
              <button type="submit" className="neo-action" disabled={!line}>
                前往
              </button>
            </form>
            <small>
              UTF-16 位置 {nf(result.offset)}–{nf(result.offset + result.text.length)} / {nf(result.totalUnits)}
            </small>
            <SelectionRegion sessionId={id} source={result} text={result.text}
              label={range => reference + ' · UTF-16 ' + (result.offset + range.start) + '–' + (result.offset + range.end)}>
              <pre tabIndex={0} aria-label="已保存的輸出文字">
                <Highlight
                  text={result.text}
                  at={address.match ? address.match.offset - result.offset : -1}
                  length={address.match?.length}
                />
              </pre>
            </SelectionRegion>
          </details>
          {result.nextOffset != null && (
            <button
              type="button"
              className="neo-action"
              onClick={() => go({ kind: 'read', ref: chosen.ref, offset: result.nextOffset })}
            >
              下一段文字 <ChevronRight size={13} />
            </button>
          )}
        </>
      )}
      {(result?.kind === 'list' || result?.kind === 'find') && (
        <>
          <h4>{result.kind === 'find' ? '符合的文字' : '已記錄的工具結果'}</h4>
          {!result.rows.length && <p>沒有符合條件的已保存輸出。</p>}
          <ul className="neo-output-rows">
            {result.rows.map((r) => (
              <li key={r.ref + '/' + (r.offset ?? '')}>
                <button
                  type="button"
                  className="neo-output-row"
                  data-output-ref={r.ref}
                  onClick={() =>
                    go(
                      { kind: 'read', ref: r.ref, offset: r.offset ?? 0 },
                      r.offset !== undefined ? { offset: r.offset, length: query.query.length } : undefined,
                    )
                  }
                >
                  <span>
                    <strong>{r.tool}</strong> · {status(r)}
                  </span>
                  <small>
                    {source(r)} · 紀錄 {r.revision}{' '}
                    {r.line && ' · ' + uiText('第 {line} 行', { line: r.line })}
                  </small>
                  {r.snippet !== undefined && (
                    <code>
                      <Highlight
                        text={r.snippet}
                        at={r.offset - r.snippetOffset}
                        length={query.query?.length}
                      />
                    </code>
                  )}
                </button>
              </li>
            ))}
          </ul>
          {result.nextCursor && (
            <button
              type="button"
              className="neo-action"
              onClick={() => go({ ...query, cursor: result.nextCursor })}
            >
              下一頁結果 <ChevronRight size={13} />
            </button>
          )}
        </>
      )}
    </section>
  )
}
