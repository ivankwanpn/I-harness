import React, { useId, useMemo, useState } from 'react'
import { useText } from './retained-language.mjs'
import { languageOf, tokenizeLine } from './diff-highlight.mjs'
import { shellFailed, shellResult } from './shell-result.mjs'
import { resultPreview, ToolResultContent } from './ToolResultContent.jsx'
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
  Monitor,
  MessagesSquare,
  Paperclip,
  MousePointer2,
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
  ['cua_observe', ['查看應用程式', Monitor, 'query']],
  ['cua_control', ['操作應用程式', MousePointer2, 'action']],
  ['video_read', ['讀取影片', Film]],
  ['code_mode', ['批次讀取檔案', Files]],
  ['read_git_changes', ['檢閱 Git 變更', CodeXml, 'path']],
  ['run_code', ['執行 PTC 程式', CodeXml, 'description']],
  ['read_turn_evidence', ['讀取回合紀錄', FileText]],
  ['read_tool_result', ['讀取工具結果', FileText]],
  ['read_goal_evidence', ['讀取目標紀錄', ListChecks]],
  ['report_goal_round', ['回報目標進度', ListChecks]],
  ['list_project_tests', ['列出專案測試', ListChecks]],
  ['verify_tests', ['執行測試', ListChecks]],
  ['verify_types', ['檢查型別', CodeXml]],
  ['workspace_definition', ['尋找定義', FolderSearch, 'path']],
  ['workspace_calls', ['查看呼叫關係', FolderSearch, 'path']],
  ['find_related_code', ['查找相關程式碼', Search]],
  ['read_related_code', ['讀取相關程式碼', FileText]],
  ['model_work_sources', ['列出委派來源', Files]],
  ['list_connected_services', ['列出已連線服務', Plug]],
  ['create_source_workspace_file', ['新增來源檔案', PencilLine, 'path']],
  ['edit_source_workspace_file', ['編輯來源檔案', PencilLine, 'path']],
  ['team_task_create', ['建立共享任務', ListChecks, 'title']],
  ['team_task_update', ['更新共享任務', ListChecks, 'taskId']],
  ['team_task_list', ['查看共享任務', ListChecks]],
  ['team_task_get', ['讀取共享任務', ListChecks, 'taskId']],
  ['subagent', ['啟動子代理', Users, 'description']],
  ['list_agents', ['查看子代理', Users]],
  ['send_message', ['傳訊給子代理', Users, 'target']],
  ['wait_agent', ['等待子代理回報', Users]],
  ['interrupt_agent', ['中斷子代理工作', Users, 'target']],
  ['decide_role_model', ['評估角色換模', Users]],
  ['start_team', ['啟動唯讀分工', Users]],
  ['video_metadata', ['查看影片資訊', Film]],
  ['read_official_docs', ['查閱官方文件', FileText]],
  ['read_saved_output', ['讀取先前輸出', FileText]],
  ['read_session', ['讀取引用對話', MessagesSquare]],
  ['read_attachment', ['讀取附件', Paperclip]],
  ['read_todos', ['查看待辦', ListChecks]],
  ['read_session_goal', ['讀取會話目標', ListChecks]],
  ['get_goal', ['讀取會話目標', ListChecks]],
  ['create_goal', ['建立會話目標', ListChecks]],
  ['update_goal', ['更新會話目標', PencilLine]],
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
  ['tool_search', ['尋找工具', Wrench]],
  ['get_tool_details', ['檢視工具定義', Wrench]],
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
  ['run_command', ['執行終端指令', Terminal, 'command']],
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
  ['todo_write', ['更新待辦', ListChecks]],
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
  running: ['已轉入背景', Clock3],
  failed: ['執行失敗', CircleAlert],
  unknown: ['結果未知', CircleHelp],
  denied: ['已拒絕', Shield],
  partial: ['部分未完成', CircleAlert],
  incomplete: ['未完成', CircleAlert],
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

function exitText(result, exitCode, t) {
  return (
    t('結束碼') +
    ' ' +
    (typeof exitCode === 'number' ? exitCode : t('未知')) +
    (result?.signal ? ' · ' + result.signal : '')
  )
}

// The copied patch is plain unified diff text. EOL markers are display-only
// decorations on the rows and never enter the clipboard.
export function changeText(change) {
  const lines = [`--- a/${change.path}`, `+++ b/${change.path}`]
  for (const hunk of change.hunks) {
    lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`)
    for (const line of hunk.lines)
      lines.push((line.kind === 'add' ? '+' : line.kind === 'delete' ? '-' : ' ') + line.text)
  }
  return lines.join('\n') + '\n'
}

// One gutter of new-file (addition-side) line numbers. Context lines advance
// with the inserted lines; a deletion keeps the position where it sat in the
// new file instead of showing its old-file number.
export function changeRows(change) {
  const rows = []
  for (const hunk of change.hunks) {
    let newLine = hunk.newStart
    for (const line of hunk.lines) {
      const kind = line.kind === 'add' ? 'add' : line.kind === 'delete' ? 'delete' : 'context'
      const row = { kind, text: line.text, number: newLine }
      if (line.marker) row.marker = line.marker
      rows.push(row)
      if (kind !== 'delete') newLine++
    }
  }
  return rows
}

// A recorded command comes from the parsed tool arguments when they are a real
// object. A cut arguments preview stays a raw string and is never a command;
// the trusted, bounded recorded summary is the fallback and is marked partial.
export function recordedCommand(args, summary) {
  if (args && typeof args === 'object' && !Array.isArray(args) && typeof args.command === 'string')
    return { text: args.command, complete: true }
  if (typeof summary === 'string' && summary) return { text: summary, complete: false }
  return { text: '', complete: false }
}

// Stopped/timed-out/error outcomes keep their explicit state. Only a result
// that would otherwise be a plain success is refined into a background-job
// promotion receipt, so it can never borrow the completed check mark.
export function toolRowState({ resultReceived, isError, waitState, meta = {}, running = false }) {
  if (meta.notDispatched) return 'disabled'
  const waiting = waitState ?? meta.waitState
  if (waiting !== undefined && waiting !== null) return waiting
  if (isError) return 'failed'
  if (resultReceived) return running ? 'running' : 'success'
  return meta.closed ? 'interrupted' : meta.awaiting ? 'pending' : 'waiting'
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

function FileChange({ change, link }) {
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
        {link ?? <code title={change.path}>{change.path}</code>}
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
            <code>
              {row.text ? <Highlighted language={language} text={row.text} /> : null}
              {row.marker ? <span className="neo-recorded-diffmarker">{row.marker}</span> : null}
              {!row.text && !row.marker ? ' ' : null}
            </code>
          </div>
        ))}
      </div>
      {change.truncated && <p className="neo-recorded-diffnote">差異已截斷</p>}
    </section>
  )
}

function resultHeading(isError, waitState, meta) {
  const waiting = waitState ?? meta.waitState
  return isError || (waiting && waiting !== 'running' && waiting !== 'cancelled') ? '錯誤詳情' : '結果'
}

function OutputSelection({ context, title, text, children }) {
  const Region = context?.Selection
  if (!Region || !text) return children
  return (
    <Region sessionId={context.sessionId} source={context.ref} text={text}
      label={range => [context.name, '#' + context.revision, typeof title === 'function' ? title(range) : title, context.ref].join(' · ')}>
      {children}
    </Region>
  )
}

function OutputText({ meta, output, title }) {
  const text = display(output)
  return (
    <OutputSelection context={meta.context} text={output && text} title={title + (meta.truncated ? ' · 節錄' : '')}>
      <pre tabIndex={0}>{text}</pre>
    </OutputSelection>
  )
}

function ShellCard({
  context,
  command,
  commandComplete,
  result,
  output,
  resultReceived,
  truncated,
  status,
  Mark,
}) {
  const t = useText()
  const [copied, setCopied] = useState(false)
  const running = result?.status === 'running'
  const hasOutput = Boolean(result && (result.stdout || result.stderr))
  const copy = () => {
    if (!command) return
    const done = () => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    }
    // Copy only the command itself; stdout and stderr stay out of the clipboard.
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(command).then(done, () => {})
  }
  return (
    <section className="neo-recorded-shell" aria-label="Shell">
      <header>
        <span className="neo-recorded-shell-title">Shell</span>
        {result &&
          result.status !== 'running' &&
          (typeof result.exitCode === 'number' || result.exitCode === null || result.signal) && (
            <span className="neo-recorded-shell-exit">{exitText(result, result.exitCode, t)}</span>
          )}
        <button
          type="button"
          className="neo-recorded-copy"
          aria-label={t('複製指令')}
          title={
            command
              ? commandComplete
                ? t('複製指令')
                : t('複製摘要（非完整指令）')
              : t('沒有可複製的指令')
          }
          disabled={!command}
          onClick={copy}
        >
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        </button>
      </header>
      <pre
        className="neo-recorded-shell-command"
        data-command-complete={commandComplete}
        title={
          commandComplete
            ? undefined
            : command
              ? t('僅顯示指令摘要，非完整指令')
              : t('完整指令不在這筆預覽中')
        }
      >
        {commandComplete && (
          <span className="neo-recorded-shell-prompt" aria-hidden="true">
            ${' '}
          </span>
        )}
        {command}
      </pre>
      {!commandComplete && (
        <p className="neo-recorded-shell-empty neo-recorded-shell-command-note" role="note">
          {command
            ? t('僅顯示摘要（可能只有第一行且已截斷），非完整指令。')
            : t('完整指令不在這筆紀錄的預覽中。')}
        </p>
      )}
      {result ? (
        <>
          {['stdout', 'stderr'].map(stream => {
            if (!result[stream]) return null
            const label = stream === 'stdout' ? t('標準輸出') : t('標準錯誤')
            const title = [label, status, (truncated || running) && t('節錄')].filter(Boolean).join(' · ')
            return (
              <OutputSelection key={stream} context={context} text={result[stream]} title={title}>
                <pre tabIndex={0} className={'neo-recorded-shell-output' + (stream === 'stderr' ? ' neo-recorded-shell-stderr' : '')}
                  aria-label={label}>{result[stream]}</pre>
              </OutputSelection>
            )
          })}
          {!hasOutput && (
            <p className="neo-recorded-shell-empty">{running ? t('當時尚未收到輸出') : t('沒有輸出')}</p>
          )}
        </>
      ) : (
        resultReceived && output && (
          <OutputSelection context={context} text={output} title={status}>
            <pre tabIndex={0} className="neo-recorded-shell-output">{output}</pre>
          </OutputSelection>
        )
      )}
      <footer className="neo-recorded-shell-foot">
        {running && (
          <>
            {result.jobId && (
              <span className="neo-recorded-shell-job">
                {t('背景工作')} <code title={result.jobId}>{result.jobId}</code>
              </span>
            )}
            <span className="neo-recorded-shell-partial">
              {hasOutput
                ? t('收到結果當時已轉入背景；這裡只保留當時的部分輸出，最新狀態不會在此更新')
                : t('收到結果當時已轉入背景；當時尚未收到輸出，最新狀態不會在此更新')}
            </span>
          </>
        )}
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
                  {resultHeading(isError, waitState, meta)}
                  {meta.truncated ? ' · 節錄' : ''}
                </small>
              </div>
              <OutputText meta={meta} output={output} title={resultHeading(isError, waitState, meta)} />
            </>
          )}
        </>
      )}
    </details>
  )
}

const variants = new Map([
  ['read_saved_output/find', ['搜尋先前輸出', Search]],
  ['read_saved_output/list', ['列出先前輸出', Files]],
  ['update_goal/edit', ['修改目標', PencilLine]],
  ['update_goal/replace', ['取代目標', PencilLine]],
  ['update_goal/clear', ['清除目標', PencilLine]],
  ['update_goal/pause', ['暫停目標', Clock3]],
  ['update_goal/resume', ['恢復目標', ListChecks]],
  ['update_goal/complete', ['標記目標完成', ListChecks]],
  ['update_goal/blocked', ['標記目標受阻', CircleAlert]],
])

function programOperation({ tool, variant }) {
  return (variant && variants.get(tool + '/' + variant)) || names.get(tool) ||
    [/^[a-z][a-z0-9_]{0,63}$/.test(tool) ? tool : '工具呼叫', Wrench]
}

function ProgramActivity({ program, targets, context, status: programStatus }) {
  const t = useText()
  return (
    <section className="neo-program-activity">
      {program.total > 0 && (
        <>
          <div className="neo-program-heading">
            <span>{t('執行明細')}</span>
            <span>{t('{count} 次呼叫', { count: program.total })}</span>
          </div>
          <ol aria-label={t('執行明細')} tabIndex={0}>
            {program.rows.map(({ tool, variant, detail, index, state, exit }) => {
              const [label, Icon] = programOperation({ tool, variant })
              const [status, Mark] = states[state] ?? states.unknown
              const target = state === 'success' && targets?.find(t => t.index === index && t.tool === tool)
              return (
                <React.Fragment key={index}>
                  {index > 21 && index === program.total - 19 && (
                    <li className="neo-program-gap">{t('另有 {count} 項操作', { count: program.total - 40 })}</li>
                  )}
                  <li data-status={state} value={index}>
                    <Icon size={14} aria-hidden="true" />
                    <span className="neo-program-step" title={tool}>
                      <b>{label}</b>
                      {target?.link ?? (detail && <span title={detail}>{detail}</span>)}
                    </span>
                    <span className="neo-program-state">
                      <Mark size={12} aria-hidden="true" />{status}
                      {exit !== undefined && <span> · {exit}</span>}
                    </span>
                  </li>
                </React.Fragment>
              )
            })}
          </ol>
        </>
      )}
      {(program.text || !program.total) && (
        <OutputSelection context={context} text={program.text} title={programStatus + (program.excerpt ? t(' · 節錄') : '')}>
          <ToolResultContent preview={{ title: t('程式輸出'), text: program.text, excerpt: program.excerpt }} />
        </OutputSelection>
      )}
    </section>
  )
}

// Describe the observable operations, never try to interpret guest code or
// its printed output. A program is still one disclosure with one duration.
function programSummary(program, activity, description, t) {
  const groups = program?.groups ?? (activity?.tool ? [activity] : [])
  if (!groups.length) {
    const label = description || t('執行程式碼')
    return { Icon: CodeXml, title: label, description: label }
  }
  const labels = groups.map(group => {
    const [label] = programOperation(group)
    return group.count > 1 ? label + ' ×' + group.count : label
  })
  const [first, second, third] = labels
  const [, Icon, field] = programOperation(groups[0])
  // Even on a result-only history page, never promote a command line
  // into a collapsed row. It remains available in the disclosed steps.
  const single = program ? (program.total === 1 && program.rows[0]) : activity
  const detail = field === 'command' ? '' : single?.detail
  const purpose = description && ![first, detail].includes(description) ? description : ''
  const total = program?.total ?? 1
  const more = total - (groups[0].count ?? 1) - (groups[1]?.count ?? 0)
  const omitted = more - (groups[2]?.count ?? 0)
  const title = [
    activity?.index && t('最近派送'), ...labels, omitted > 0 && t('另有 {count} 項操作', { count: omitted }),
    detail, purpose,
  ].filter(Boolean).join(' · ')
  return { Icon, title, first, second, third, more, omitted, detail, description: purpose }
}

function ProgramSummary({ summary }) {
  const { first, second, third, more, omitted, detail, description, title } = summary
  return (
    <span className="neo-recorded-name neo-program-summary" title={title}>
      {first && <span className="neo-program-action">{first}</span>}
      {second && <span className="neo-program-second"> · {second}</span>}
      {third && <span className="neo-program-third"> · {third}</span>}
      {third && <span className="neo-program-more neo-program-compact"> +{more}</span>}
      {omitted > 0 && <span className="neo-program-more neo-program-wide"> +{omitted}</span>}
      {detail && <strong className="neo-program-target"> · {detail}</strong>}
      {description && <span className="neo-program-purpose">{first && ' · '}{description}</span>}
    </span>
  )
}

export function ToolActivity(props) {
  const context = props.envelope?.context
  const Review = context?.Review
  if (!Review) return <RecordedActivity {...props} />
  return (
    <Review context={context}>
      {targets => <RecordedActivity {...props} targets={targets} />}
    </Review>
  )
}

function RecordedActivity({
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
  targets,
}) {
  const id = useId()
  const t = useText()
  const [label, ToolIcon, field] = names.get(name) ?? [name, Wrench]
  const fieldValue = field && typeof args?.[field] === 'string' ? args[field] : null
  const raw = typeof recordedSummary === 'string' && recordedSummary ? recordedSummary : fieldValue
  const arg = field === 'command' && raw !== null ? commandLine(raw) : raw
  const commandInfo = field === 'command' ? recordedCommand(args, recordedSummary) : null
  const argTitle =
    typeof arg === 'string'
      ? commandInfo && !commandInfo.complete
        ? arg + ' · ' + t('僅顯示摘要，非完整指令')
        : arg !== raw
          ? arg + ' · ' + t('已省略部分內容，展開查看')
          : arg
      : undefined
  const shell = name === 'run_local_command' || name === 'run_command'
  const managedShell = name === 'run_command'
  const command = shell ? commandInfo.text : ''
  const shellOutput = shell && resultReceived ? shellResult(output) : undefined
  const failed = Boolean(isError) || shellFailed(shellOutput)
  const exitCode = typeof shellOutput?.exitCode === 'number' ? shellOutput.exitCode : undefined
  const truncated = meta.truncated === true || shellOutput?.truncated === true
  const isProgram = name === 'run_code'
  const program = isProgram && resultReceived ? meta.program : undefined
  const summary = isProgram && programSummary(program, !resultReceived && meta.activity, arg || program?.description, t)
  const Icon = summary ? summary.Icon : ToolIcon
  const preview = !program && expanded && resultReceived && !failed && !truncated && !waitState
    ? resultPreview(name, output) : null
  const outer = toolRowState({
    resultReceived,
    isError: failed,
    waitState,
    meta,
    running: shellOutput?.status === 'running',
  })
  const state = outer === 'success' && program?.state ? program.state : outer
  const [status, Mark] = states[state] ?? states.waiting
  const links = !program && state === 'success' && targets?.length ? targets : null
  // Keep the disclosure button mounted while verification is pending.
  const separate = meta.context?.Review && !program && state === 'success'
  const Summary = separate ? 'div' : 'button'
  const toggle = {
    type: 'button', 'aria-label': t('工具詳情 ') + (summary ? summary.title + ' · ' + status : name), 'aria-expanded': expanded,
    'aria-controls': expanded ? id : undefined, onClick: onToggle,
  }
  return (
    <div className="tool-activity neo-recorded-tool" data-tool={name} data-tool-state={state}>
      <Summary className="neo-recorded-summary" {...(separate ? { 'data-linked': true } : toggle)}>
        {separate ? <>
          <button className="neo-tool-toggle" {...toggle}>
            <Icon size={15} aria-hidden="true" />{label}
          </button>
          {links ? (
            <span className="neo-tool-review-files" data-expanded={expanded}>
              {links.slice(0, expanded ? undefined : 2).map(t => t.link)}
              {!expanded && links.length > 2 && <span>+{links.length - 2}</span>}
            </span>
          ) : arg && <span className="neo-recorded-name"><strong title={argTitle}>{arg}</strong></span>}
        </> : summary ? <>
          <Icon size={15} aria-hidden="true" />
          <ProgramSummary summary={summary} />
        </> : <>
          <Icon size={15} aria-hidden="true" />
          <span className="neo-recorded-name">
            {label}
            {arg && <strong title={argTitle}>{arg}</strong>}
          </span>
        </>}
        <span className="neo-recorded-status">
          {durationMs !== undefined && (
            <span
              className="neo-recorded-duration"
              title={t(
                '從送出工具請求到收到結果的時間，包含核准等待、同批前面呼叫的排隊時間與工具執行；不是單純的工具執行時間。',
              )}
            >
              {summary ? durationText(durationMs) : t('請求至結果 {duration}', { duration: durationText(durationMs) })}
            </span>
          )}
          {managedShell && shellOutput && shellOutput.status !== 'running' && (
            <span className="neo-recorded-exit">{exitText(shellOutput, exitCode, t)}</span>
          )}
          {managedShell && truncated && <span className="neo-recorded-exit">{t(' · 節錄')}</span>}
          <Mark size={13} aria-hidden="true" />
          {status}
        </span>
        <ChevronRight size={14} className="neo-recorded-arrow" aria-hidden="true" />
      </Summary>
      {expanded && (
        <div id={id} className="neo-recorded-details">
          {program ? (
            <>
              <ProgramActivity program={program} targets={targets} context={meta.context} status={status} />
              <RawDetails name={name} args={args} output={output} resultReceived={resultReceived}
                isError={failed} waitState={waitState} meta={meta} />
            </>
          ) : preview && !change ? (
            <>
              <OutputSelection context={meta.context} text={!preview.gitStatus && preview.text}
                title={meta.context?.fileLabel ?? preview.title}>
                <ToolResultContent preview={preview} />
              </OutputSelection>
              <RawDetails name={name} args={args} output={output} resultReceived={resultReceived}
                isError={failed} waitState={waitState} meta={meta} />
            </>
          ) : change ? (
            <>
              <FileChange change={change} link={links?.find(t => t.path === change.path)?.link} />
              <RawDetails
                name={name}
                args={args}
                output={output}
                resultReceived={resultReceived}
                isError={failed}
                waitState={waitState}
                meta={meta}
              />
            </>
          ) : shell ? (
            <>
              <ShellCard
                context={meta.context}
                command={command}
                commandComplete={commandInfo.complete}
                result={shellOutput}
                output={output}
                resultReceived={resultReceived}
                truncated={truncated}
                status={status}
                Mark={Mark}
              />
              <RawDetails
                name={name}
                args={args}
                output={output}
                resultReceived={resultReceived}
                isError={failed}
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
                      {resultHeading(failed, waitState, meta)}
                      {meta.truncated ? ' · 節錄' : ''}
                    </small>
                  </div>
                  <OutputText meta={meta} output={output} title={status} />
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
