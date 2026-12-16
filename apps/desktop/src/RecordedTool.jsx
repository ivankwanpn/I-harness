import React, { useId, useMemo, useState } from 'react'
import { useText } from './retained-language.mjs'
import { languageOf, tokenizeLine } from './diff-highlight.mjs'
import { shellResult } from './shell-result.mjs'
import {
  Check,
  ChevronRight,
  CircleAlert,
  CircleHelp,
  Clock3,
  CodeXml,
  Copy,
  FileText,
  Film,
  Globe,
  Files,
  FolderSearch,
  ListChecks,
  PencilLine,
  Plug,
  Search,
  Shield,
  Terminal,
  Users,
  Wrench,
} from 'lucide-react'

// This component receives only captured projections. It has no tool or model
// service. The parent virtual list retains expanded state across unmounts.
const names = new Map([
  ['video_read', ['讀取影片', Film]],
  ['code_mode', ['批次讀取檔案', Files]],
  ['decide_role_model', ['評估角色換模', Users]],
  ['start_team', ['啟動唯讀分工', Users]],
  ['video_metadata', ['查看影片資訊', Film]],
  ['read_official_docs', ['查閱官方文件', FileText]],
  ['read_saved_output', ['讀取先前輸出', FileText]],
  ['read_todos', ['查看待辦', ListChecks]],
  ['read_session_goal', ['讀取會話目標', ListChecks]],
  ['read_project_notes', ['讀取專案筆記', FileText]],
  ['list_mcp_resources', ['列出 MCP 資源', Plug]],
  ['write_project_input', ['傳送程序輸入', Terminal]],
  ['find_files', ['尋找檔案', FolderSearch, 'query']],
  ['project_skills', ['查看專案技能', Files]],
  ['read_symbol_rename', ['查看重新命名預覽', FileText]],
  ['check_symbol_rename', ['核對重新命名結果', Check]],
  ['ask_user_questions', ['詢問使用者', Users]],
  ['web_search', ['搜尋網頁', Globe, 'query']],
  ['web_fetch', ['讀取網頁', Globe, 'url']],
  ['read_file', ['讀取檔案', FileText, 'path']],
  ['list_project_sources', ['列出專案來源', Files]],
  ['read_source_file', ['讀取來源檔案', FileText, 'path']],
  ['find_source_files', ['尋找來源檔案', FolderSearch, 'query']],
  ['search_source_text', ['搜尋來源文字', Search, 'pattern']],
  ['list_source_directory', ['列出來源目錄', Files, 'path']],
  ['create_source_file', ['新增來源檔案', PencilLine, 'path']],
  ['edit_source_file', ['編輯來源檔案', PencilLine, 'path']],
  ['apply_source_patch', ['套用來源變更', PencilLine]],
  ['read', ['讀取檔案', FileText, 'path']],
  ['list_dir', ['列出目錄', Files, 'path']],
  ['search_text', ['搜尋文字', Search, 'pattern']],
  ['find_tools', ['尋找工具', Wrench]],
  ['search_history', ['搜尋歷史', Search]],
  ['read_history', ['讀取歷史', FileText]],
  ['start_readonly_review', ['委派唯讀審閱', Users]],
  ['start_history_summary', ['整理歷史摘要', ListChecks]],
  ['apply_patch', ['套用變更', PencilLine]],
  ['edit_file', ['編輯檔案', PencilLine, 'path']],
  ['write_file', ['寫入檔案', PencilLine, 'path']],
  ['create_file', ['新增檔案', PencilLine, 'path']],
  ['edit_workspace_file', ['編輯檔案', PencilLine, 'path']],
  ['create_workspace_file', ['新增檔案', PencilLine, 'path']],
  ['list_directory', ['列出目錄', Files, 'path']],
  ['apply_symbol_rename', ['重新命名符號', PencilLine]],
  ['preview_symbol_rename', ['預覽符號改名', PencilLine, 'path']],
  ['read_job', ['查閱工作收據', ListChecks]],
  ['read_command_output', ['讀取指令輸出', Terminal]],
  ['start_project_command', ['執行專案指令', Terminal, 'entry']],
  ['start_project_shell', ['執行隔離指令', Terminal, 'command']],
  ['run_local_command', ['執行本機指令', Terminal, 'command']],
  ['check_local_command', ['查看本機指令', Terminal]],
  ['stop_local_command', ['停止本機指令', Terminal]],
  ['start_tests', ['啟動測試', ListChecks]],
  ['start_project_tests', ['執行專案測試', ListChecks]],
  ['start_typecheck', ['檢查型別', CodeXml]],
  ['find_references', ['尋找引用', FolderSearch]],
  ['read_references', ['讀取引用', FolderSearch]],
  ['start_mcp_call', ['呼叫 MCP 工具', Plug, 'tool']],
  ['read_mcp_resource', ['讀取 MCP 資源', Plug]],
  ['update_todos', ['更新待辦', ListChecks]],
])
export const toolLabel = (name) => names.get(name)?.[0] ?? name
const commandLimit = 160
// Command rows show what ran: the first line, whitespace collapsed, bounded.
function commandLine(value, limit = commandLimit) {
  const line = value
    .split(/\r?\n/)
    .map((row) => row.replace(/\s+/g, ' ').trim())
    .find(Boolean) ?? ''
  return line.length > limit ? line.slice(0, limit - 1) + '…' : line
}
const states = {
  success: ['已完成', Check],
  failed: ['執行失敗', CircleAlert],
  unknown: ['結果未知', CircleHelp],
  'timed-out': ['等待逾時', Clock3],
  cancelled: ['已取消', Clock3],
  waiting: ['等待結果', Clock3],
  disabled: ['未派送', Clock3],
  pending: ['等待核准', Shield],
  interrupted: ['未取得結果', CircleAlert],
}
function display(value) {
  if (value === undefined) return '無資料'
  if (typeof value !== 'string') return JSON.stringify(value, null, 2)
  if (!value) return '無文字輸出'
  if (value[0] === '{' || value[0] === '[') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2)
    } catch {}
  }
  return value
}

function durationText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return (ms / 1000).toFixed(1) + 's'
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return seconds + 's'
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest ? minutes + 'm ' + rest + 's' : minutes + 'm'
}

function changeText(change) {
  const lines = [`--- a/${change.path}`, `+++ b/${change.path}`]
  for (const hunk of change.hunks) {
    lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`)
    for (const line of hunk.lines)
      lines.push((line.kind === 'add' ? '+' : line.kind === 'delete' ? '-' : ' ') + line.text)
  }
  return lines.join('\n') + '\n'
}

function changeRows(change) {
  const rows = []
  for (const hunk of change.hunks) {
    let oldLine = hunk.oldStart,
      newLine = hunk.newStart
    for (const line of hunk.lines) {
      if (line.kind === 'add') rows.push({ kind: 'add', text: line.text, number: newLine++ })
      else if (line.kind === 'delete') rows.push({ kind: 'delete', text: line.text, number: oldLine++ })
      else {
        rows.push({ kind: 'context', text: line.text, number: oldLine })
        oldLine++
        newLine++
      }
    }
  }
  return rows
}

function Highlighted({ language, text }) {
  const tokens = useMemo(() => tokenizeLine(language, text), [language, text])
  return tokens.map((token, index) =>
    token.kind === 'plain' ? (
      token.text
    ) : (
      <span key={index} data-tone={token.kind}>
        {token.text}
      </span>
    ),
  )
}

function FileChange({ change }) {
  const [copied, setCopied] = useState(false)
  const rows = changeRows(change)
  const language = languageOf(change.path)
  const copy = () => {
    const done = () => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    }
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(changeText(change)).then(done, () => {})
  }
  return (
    <section className="neo-recorded-diff" aria-label={'檔案差異 ' + change.path}>
      <div className="neo-recorded-diffhead">
        <code title={change.path}>{change.path}</code>
        <span className="neo-recorded-diffstat">
          <b>+{change.added.toLocaleString()}</b>
          <em>−{change.deleted.toLocaleString()}</em>
        </span>
        <button type="button" className="neo-recorded-copy" aria-label="複製差異" title="複製差異" onClick={copy}>
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        </button>
      </div>
      <div className="neo-recorded-difffile" role="group" aria-label={change.path}>
        {rows.map((row, index) => (
          <div className="neo-recorded-diffrow" data-kind={row.kind} key={index}>
            <span className="neo-recorded-diffnum" aria-hidden="true">
              {row.number}
            </span>
            <code>{row.text ? <Highlighted language={language} text={row.text} /> : ' '}</code>
          </div>
        ))}
      </div>
      {change.truncated && <p className="neo-recorded-diffnote">差異已截斷</p>}
    </section>
  )
}

function ShellCard({ command, result, output, resultReceived, truncated, status, Mark }) {
  const t = useText()
  const [copied, setCopied] = useState(false)
  const copy = () => {
    const done = () => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    }
    const lines = ['$ ' + command]
    if (result) lines.push(...[result.stdout, result.stderr].filter(Boolean))
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(lines.join('\n')).then(done, () => {})
  }
  const hasOutput = Boolean(result && (result.stdout || result.stderr))
  return (
    <section className="neo-recorded-shell" aria-label="Shell">
      <header>
        <span className="neo-recorded-shell-title">Shell</span>
        {result && typeof result.exitCode === 'number' && (
          <span className="neo-recorded-shell-exit">
            {t('結束碼')} {result.exitCode}
          </span>
        )}
        <button type="button" className="neo-recorded-copy" aria-label="複製指令" title="複製指令" onClick={copy}>
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        </button>
      </header>
      <pre className="neo-recorded-shell-command">
        <span className="neo-recorded-shell-prompt" aria-hidden="true">
          ${' '}
        </span>
        {command}
      </pre>
      {result ? (
        <>
          {result.stdout ? (
            <pre className="neo-recorded-shell-output" aria-label={t('標準輸出')}>
              {result.stdout}
            </pre>
          ) : null}
          {result.stderr ? (
            <pre className="neo-recorded-shell-output neo-recorded-shell-stderr" aria-label={t('標準錯誤')}>
              {result.stderr}
            </pre>
          ) : null}
          {!hasOutput && <p className="neo-recorded-shell-empty">{t('沒有輸出')}</p>}
        </>
      ) : (
        resultReceived && output && <pre className="neo-recorded-shell-output">{output}</pre>
      )}
      <footer className="neo-recorded-shell-foot">
        {truncated && <span>{t(' · 節錄')}</span>}
        <span className="neo-recorded-shell-state">
          <Mark size={12} aria-hidden="true" />
          {status}
        </span>
      </footer>
    </section>
  )
}

function RawDetails({ name, args, output, resultReceived, isError, waitState, meta }) {
  const [open, setOpen] = useState(false)
  return (
    <details
      className="neo-recorded-raw"
      open={open}
      onToggle={(event) => {
        if (event.currentTarget.open !== open) setOpen(event.currentTarget.open)
      }}
    >
      <summary>原始資料</summary>
      {open && (
        <>
          <div>
            <small>工具參數</small>
            <code>{name}</code>
          </div>
          <pre>{display(args)}</pre>
          {resultReceived && (
            <>
              <div>
                <small>
                  {isError || waitState || meta.waitState ? '錯誤詳情' : '結果'}
                  {meta.truncated ? ' · 節錄' : ''}
                </small>
              </div>
              <pre>{display(output)}</pre>
            </>
          )}
        </>
      )}
    </details>
  )
}

export function ToolActivity({
  name,
  args,
  summary: recordedSummary,
  change,
  durationMs,
  output,
  envelope: meta = {},
  resultReceived,
  isError,
  waitState,
  expanded,
  onToggle,
}) {
  const id = useId()
  const t = useText()
  const state = meta.notDispatched
    ? 'disabled'
    : (waitState ??
      meta.waitState ??
      (isError
        ? 'failed'
        : resultReceived
          ? 'success'
          : meta.closed
            ? 'interrupted'
            : meta.awaiting
              ? 'pending'
              : 'waiting'))
  const [status, Mark] = states[state] ?? states.waiting
  const [label, Icon, field] = names.get(name) ?? [name, Wrench]
  const fieldValue = field && typeof args?.[field] === 'string' ? args[field] : null
  const raw = typeof recordedSummary === 'string' && recordedSummary ? recordedSummary : fieldValue
  const arg = field === 'command' && raw !== null ? commandLine(raw) : raw
  const expectUnknown = state === 'unknown'
  // run_local_command records { exitCode, stdout, stderr, truncated } as JSON;
  // the expanded row reads that recorded result as a shell transcript.
  const shell = name === 'run_local_command'
  const command = !shell
    ? ''
    : typeof args?.command === 'string'
      ? args.command
      : typeof args === 'string'
        ? args
        : typeof recordedSummary === 'string'
          ? recordedSummary
          : ''
  const shellOutput = shell && resultReceived ? shellResult(output) : undefined
  return (
    <div className="tool-activity neo-recorded-tool" data-tool-state={state}>
      <button
        type="button"
        aria-label={'工具詳情 ' + name}
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        onClick={onToggle}
        className="neo-recorded-summary"
      >
        <Icon size={15} aria-hidden="true" />
        <span className="neo-recorded-name">
          {label}
          {arg && <strong title={arg}>{arg}</strong>}
        </span>
        <span className="neo-recorded-status">
          {durationMs !== undefined && (
            <span className="neo-recorded-duration">
              {t('耗時 {duration}', { duration: durationText(durationMs) })}
            </span>
          )}
          <Mark size={13} aria-hidden="true" />
          {status}
        </span>
        <ChevronRight size={14} className="neo-recorded-arrow" aria-hidden="true" />
      </button>
      {expanded && (
        <div id={id} className="neo-recorded-details">
          {change ? (
            <>
              <FileChange change={change} />
              <RawDetails
                name={name}
                args={args}
                output={output}
                resultReceived={resultReceived}
                isError={isError}
                waitState={waitState}
                meta={meta}
              />
            </>
          ) : shell ? (
            <>
              <ShellCard
                command={command}
                result={shellOutput}
                output={output}
                resultReceived={resultReceived}
                truncated={meta.truncated === true || shellOutput?.truncated === true}
                status={status}
                Mark={Mark}
              />
              <RawDetails
                name={name}
                args={args}
                output={output}
                resultReceived={resultReceived}
                isError={isError}
                waitState={waitState}
                meta={meta}
              />
            </>
          ) : (
            <>
              <div>
                <small>工具參數</small>
                <code>{name}</code>
              </div>
              <pre>{display(args)}</pre>
              {resultReceived && (
                <>
                  <div>
                    <small>
                      {isError || waitState || meta.waitState ? '錯誤詳情' : '結果'}
                      {meta.truncated ? ' · 節錄' : ''}
                    </small>
                  </div>
                  <pre>{display(output)}</pre>
                </>
              )}
            </>
          )}
          {expectUnknown && <p>工具可能已生效。請核對結果，再決定後續操作。</p>}
          {meta.notDispatched && <p>前一項操作沒有可確認的結果，此呼叫未派送。</p>}
        </div>
      )}
    </div>
  )
}
